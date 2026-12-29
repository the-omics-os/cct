#!/usr/bin/env node
// Rehearses the upgrade and a rollback on a copy of a database: the new broker migrates the copy, then the old one reopens it.
//
//   node rehearse-upgrade.mjs --db <database file or data folder> --new <package folder> --old <package folder> [--port <n>]
//
// The source is only read. Everything else happens in a temporary folder with its own HOME and port, which is removed at the end.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const LIVE_PORT = 7888;
/** One sweep of a broker of 0.2.x comes every 30 s. */
const SWEEP_MS = 35_000;
const USAGE = "usage: node rehearse-upgrade.mjs --db <database file or data folder> --new <package> --old <package> [--port <n>]";

class Failed extends Error {}
const fail = (text) => { throw new Failed(text); };

function options(args) {
  const found = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = /^--(db|new|old|port)$/.exec(args[i])?.[1];
    if (!name || args[i + 1] === undefined) fail(USAGE);
    found[name] = args[i + 1];
  }
  if (!found.db || !found.new || !found.old) fail(USAGE);
  return found;
}

const identity = (path) => { const file = statSync(path, { throwIfNoEntry: false }); return file && `${file.dev}:${file.ino}`; };

/** The database file to copy. The data folder in use is refused, and so is its database: a backup beside it is fine. */
function sourceOf(given) {
  const path = resolve(given);
  if (!existsSync(path)) fail(`no such file or folder: ${path}`);
  const folder = statSync(path).isDirectory(), file = folder ? join(path, "cct.db") : path;
  for (const real of [join(homedir(), ".cct"), process.env.CCT_DIR].filter(Boolean)) {
    if (folder && identity(path) === identity(real)) fail(`${path} is the data folder in use. Give a copy of it, or a backup of its database.`);
    if (identity(file) !== undefined && identity(file) === identity(join(real, "cct.db"))) fail(`${file} is the database in use. Give a backup of it.`);
  }
  if (!existsSync(file)) fail(`no database: ${file}`);
  return file;
}

function copy(source, target) {
  // Without a WAL the file is complete. Then nobody else has it open, and SQLite must not put files of its own beside it.
  const file = pathToFileURL(source);
  if (!existsSync(`${source}-wal`)) file.searchParams.set("immutable", "1");
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 5000");
    intact(db);
    // Unlike a copy of the file, this holds what is still in the WAL.
    db.prepare("VACUUM INTO ?").run(target);
  } catch (error) {
    fail(`the database is damaged or unreadable: ${error.message}`);
  } finally {
    db?.close();
  }
}

function intact(db) {
  const problems = db.prepare("PRAGMA integrity_check").all().map((row) => row.integrity_check);
  if (problems.join() !== "ok") throw new Error(`integrity_check: ${problems.slice(0, 3).join("; ")}`);
}

const free = (port) => new Promise((ok) => {
  const probe = createServer().once("error", () => ok(false));
  probe.listen(port, "127.0.0.1", () => probe.close(() => ok(true)));
});

async function choosePort(wanted) {
  const live = [LIVE_PORT, Number(process.env.CCT_PORT)];
  if (wanted !== undefined) {
    const port = Number(wanted);
    if (!(port > 1023 && port < 65_536)) fail(USAGE);
    if (live.includes(port)) fail(`port ${port} is the port of the live broker`);
    if (!(await free(port))) fail(`port ${port} is taken`);
    return port;
  }
  for (let i = 0; i < 100; i++) {
    const port = 18_000 + Math.floor(Math.random() * 10_000);
    if (!live.includes(port) && await free(port)) return port;
  }
  return fail("no free port from 18000");
}

/** Arguments for `node`: a release runs its bundle, a checkout or a release before 0.3.0 its sources. */
function brokerOf(folder) {
  const root = resolve(folder), built = join(root, "dist", "broker.js"), source = join(root, "broker.ts");
  if (existsSync(built) && !existsSync(join(root, ".git"))) return [built];
  if (!existsSync(source)) fail(`no broker in ${root}`);
  const loader = createRequire(join(root, "package.json")).resolve("tsx");
  return ["--import", pathToFileURL(loader).href, source];
}

let running;
let work;

async function startBroker(argv, env, url, ms) {
  const child = spawn(process.execPath, argv, { env, cwd: env.HOME, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => { output = (output + data).slice(-4_000); });
  running = child;
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    if (child.exitCode !== null || child.signalCode !== null) break;
    try {
      const { data } = await (await fetch(`${url}/health`, { headers: { Connection: "close" }, signal: AbortSignal.timeout(2_000) })).json();
      if (data?.status === "ok") return data;
    } catch { /* Not yet. */ }
  }
  return fail(`the broker did not start: ${output.trim()}`);
}

async function stopBroker() {
  const child = running;
  running = undefined;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const ended = new Promise((ok) => child.once("exit", ok));
  child.kill("SIGTERM");
  const late = setTimeout(() => child.kill("SIGKILL"), 10_000);
  await ended;
  clearTimeout(late);
}

function withDatabase(path, use, readOnly = true) {
  const db = new DatabaseSync(path, { readOnly });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return use(db);
  } finally {
    db.close();
  }
}

const snapshot = (path) => withDatabase(path, (db) => {
  const set = (sql) => new Set(db.prepare(sql).all().map((row) => Object.values(row).join(" ")));
  return {
    peers: set("SELECT id, name FROM peers"),
    pools: new Map(db.prepare("SELECT id, name, status FROM pools").all().map((pool) => [pool.id, pool])),
    memberships: set("SELECT pool_id, peer_id FROM pool_members WHERE status = 'active'"),
    unread: set("SELECT message_id, peer_id FROM message_recipients WHERE read_at IS NULL"),
  };
});

const minus = (a, b) => [...a].filter((entry) => !b.has(entry));

/** Throws if something differs. `after` may hold more: restored memberships and reopened pools, nothing else. */
function compare(who, before, after, { restore, unreadExtra = () => false }) {
  const same = (what, lost, added) => {
    if (lost.length || added.length) fail(`${who} changed the ${what}: ${lost.length} lost (${lost.slice(0, 3).join(", ")}), ${added.length} new (${added.slice(0, 3).join(", ")})`);
  };
  same("peers", minus(before.peers, after.peers), minus(after.peers, before.peers));
  same("pools", minus(new Set(before.pools.keys()), after.pools), minus(new Set(after.pools.keys()), before.pools));
  for (const [id, pool] of before.pools) {
    const now = after.pools.get(id);
    if (now.name !== pool.name || now.status !== pool.status && !(restore && now.status === "active")) {
      fail(`${who} changed pool ${pool.name}: ${pool.status} to ${now.name} ${now.status}`);
    }
  }
  same("memberships", minus(before.memberships, after.memberships), restore ? [] : minus(after.memberships, before.memberships));
  same("unread messages", minus(before.unread, after.unread), minus(after.unread, before.unread).filter((entry) => !unreadExtra(entry)));
}

/** One message from the command line to a session that exists only for this, read back. Returns the ID of that session. */
async function sendOne(url, dir) {
  const token = readFileSync(join(dir, "token"), "utf8").trim();
  const post = async (path, body) => {
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "X-CCT-Version": "0.3.0", "X-CCT-Protocol": "2", Connection: "close" };
    const answer = await (await fetch(url + path, { method: "POST", headers, body: JSON.stringify(body) })).json();
    if (!answer.ok) fail(`${path}: ${answer.error}`);
    return answer.data;
  };
  const connection = { pid: process.pid, pid_start: "rehearsal" };
  const me = await post("/register", { ...connection, cwd: dir, name: "rehearsal", session_key: `once:${"0".repeat(32)}` });
  const auth = { peer_id: me.id, peer_secret: me.secret };
  const { message_id } = await post("/message/send", { peer_id: "cli", to: me.id, body: "rehearsal" });
  const { messages } = await post("/message/inbox", auth);
  if (messages.length !== 1 || messages[0].message_id !== message_id || messages[0].body !== "rehearsal") fail("the message did not arrive");
  await post("/message/read", { ...auth, message_ids: [message_id] });
  await post("/unregister", { ...auth, ...connection });
  return me.id;
}

/**
 * No session talks to the rehearsal. So each one is stored as offline, the way the new broker does it for a session that went away;
 * a sweep of the old broker would otherwise judge them by process numbers of a moment ago.
 */
const storeOffline = (path) => withDatabase(path, (db) => {
  const time = new Date().toISOString();
  db.prepare(`UPDATE message_recipients SET bounced_at = ? WHERE read_at IS NULL AND bounced_at IS NULL
    AND peer_id IN (SELECT id FROM peers WHERE status = 'active')
    AND EXISTS (SELECT 1 FROM messages m WHERE m.id = message_id AND m.pool_id IS NOT NULL AND m.to_id IS NULL)`).run(time);
  db.prepare("UPDATE peers SET status = 'dead', died_at = ? WHERE status = 'active'").run(time);
}, false);

const without = (state, peer) => ({
  peers: new Set([...state.peers].filter((entry) => !entry.startsWith(`${peer} `))), pools: state.pools, memberships: state.memberships,
  unread: new Set([...state.unread].filter((entry) => !entry.endsWith(` ${peer}`))),
});

async function rehearse(args) {
  const given = options(args), source = sourceOf(given.db), next = brokerOf(given.new), old = brokerOf(given.old);
  const port = await choosePort(given.port), url = `http://127.0.0.1:${port}`;
  work = realpathSync(mkdtempSync(join(tmpdir(), "cct-rehearsal-")));
  const home = join(work, "home"), dir = join(home, ".cct"), database = join(dir, "cct.db");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  copy(source, database);
  // Nothing of the user's CCT settings reaches the brokers.
  const env = { HOME: home, CCT_DIR: dir, CCT_PORT: String(port), CCT_HOST: "127.0.0.1", PATH: process.env.PATH, TMPDIR: tmpdir() };
  const before = snapshot(database);

  await startBroker(next, env, url, 300_000);
  const upgraded = snapshot(database);
  compare("the new broker", before, upgraded, { restore: true });
  const rehearsal = await sendOne(url, dir);
  await stopBroker();
  let migration = 0;
  try { migration = Number(/event=migrate .*\bms=(\d+)/.exec(readFileSync(join(dir, "broker.log"), "utf8"))?.[1] ?? 0); } catch { /* No log. */ }
  storeOffline(database);

  const stored = without(snapshot(database), rehearsal);
  await startBroker(old, env, url, 60_000);
  await sleep(SWEEP_MS);
  if (running.exitCode !== null) fail("the old broker ended during its sweep");
  await stopBroker();
  // It may tell the sender of an unread direct message once that the recipient is offline.
  const notice = (entry) => withDatabase(database, (db) => db.prepare("SELECT from_id, msg_type FROM messages WHERE id = ?").get(Number(entry.split(" ")[0])));
  compare("the old broker", stored, without(snapshot(database), rehearsal), {
    restore: false, unreadExtra: (entry) => { const { from_id, msg_type } = notice(entry); return from_id === "system" && msg_type === "bounce"; },
  });
  withDatabase(database, intact);

  const restored = minus(upgraded.memberships, before.memberships).length;
  return `rehearsal ok: ${before.peers.size} peers, ${before.pools.size} pools, ${upgraded.memberships.size} memberships (${restored} restored), `
    + `${before.unread.size} unread; migration ${migration} ms; old broker reopened it without changes`;
}

const clean = () => {
  running?.kill("SIGKILL");
  if (work) rmSync(work, { recursive: true, force: true });
};
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => { clean(); process.exit(130); });

let code = 0;
try {
  console.log(await rehearse(process.argv.slice(2)));
} catch (error) {
  console.error(`rehearsal failed: ${error instanceof Failed ? error.message : error.stack}`);
  code = 1;
}
await stopBroker();
clean();
process.exit(code);
