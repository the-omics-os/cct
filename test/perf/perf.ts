// What CCT may cost. One real broker and simulated HTTP clients, then real servers, hooks and a waiter.
// test: cases --only=broker; --only=big; --only=legacy; --only=session,compiled
//
//   node --import tsx test/perf/perf.ts [--only=broker,big,legacy,session,compiled]
//
// Every number is printed with its limit and the load of the computer. Each path first has to do its job, then its time counts.
// A missed limit fails on a macOS computer with a load below its number of cores; elsewhere the numbers say nothing for sure, so
// the line is a SKIP and the file ends with 2.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { cpus, loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { check, failures, finish, skip } from "../harness/check.ts";
import { claude } from "../harness/claude-hooks.ts";
import { freePort, pidStart, REPO, sleep, until } from "../harness/env.ts";
import { sandbox } from "../harness/sandbox.ts";

const CORES = cpus().length;
const only = process.argv.find((word) => word.startsWith("--only="))?.slice(7).split(",");
const wanted = (part: string) => !only || only.includes(part);

// --- The broker under test, in a process of its own, so that its CPU time is its own ---

if (process.argv.includes("--broker")) {
  const { startBroker } = await import("../../broker/main.ts");
  const broker = await startBroker({ dir: process.env.CCT_DIR!, port: Number(process.env.CCT_PORT), host: "127.0.0.1" });
  console.log("ready");
  for await (const line of createInterface({ input: process.stdin })) {
    if (line === "clean") { await broker.clean(); console.log("cleaned"); }
  }
  await broker.close();
  process.exit(0);
}

// --- Measuring ---

const load = () => loadavg()[0].toFixed(1);
function limit(name: string, value: number, most: number, unit: string): void {
  const text = `${name}: ${value.toFixed(value < 10 ? 2 : 0)} ${unit} (limit ${most}, load ${load()} on ${CORES} cores)`;
  if (value <= most) check(text, true);
  else if (loadavg()[0] > CORES || process.platform !== "darwin") skip(text, "missed, on a computer whose numbers do not decide");
  else check(text, false);
}
const at = (values: number[], part: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(part * values.length))];

/** CPU seconds of a process. `ps` of Linux counts whole seconds only. */
function cpuSeconds(pid: number): number {
  if (process.platform === "linux") {
    const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ");
    return (Number(fields[11]) + Number(fields[12])) / 100;
  }
  return spawnSync("ps", ["-o", "time=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim().split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
}
const rssMB = (pid: number) => Number(spawnSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim()) / 1024;

// --- A broker and its clients ---

const root = realpathSync(mkdtempSync(join(tmpdir(), "cct-p-")));
const agent = new http.Agent({ keepAlive: true, maxSockets: Infinity });

async function startBroker(name: string) {
  const dir = join(root, name), port = await freePort();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ strict: false }));   // The pollers of 0.2.x have no token.
  const env = { PATH: process.env.PATH!, HOME: dir, CCT_DIR: dir, CCT_PORT: String(port), CCT_HOST: "127.0.0.1" };
  const child = spawn(process.execPath, ["--import", join(REPO, "node_modules/tsx/dist/loader.mjs"), import.meta.filename, "--broker"], { env, stdio: ["pipe", "pipe", "inherit"] });
  const lines: string[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => lines.push(line));
  await until("the broker is ready", () => lines.includes("ready"), 20_000);
  const token = readFileSync(join(dir, "token"), "utf8").trim();

  const post = (path: string, body: object = {}, old = false) => new Promise<any>((ok, fail) => {
    const text = JSON.stringify(body), get = path === "/health" || path === "/status";
    const headers = {
      ...get ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) },
      ...old ? {} : { Authorization: `Bearer ${token}`, "X-CCT-Version": "0.3.0", "X-CCT-Protocol": "2" },
    };
    const request = http.request({ host: "127.0.0.1", port, path, method: get ? "GET" : "POST", agent, headers }, (answer) => {
      let said = "";
      answer.on("data", (part) => { said += part; }).on("end", () => {
        let json: any;
        try { json = JSON.parse(said); } catch { return fail(new Error(`${path}: HTTP ${answer.statusCode} without JSON`)); }
        if (json.ok) ok(json.data); else fail(new Error(`${path}: ${json.error}`));
      });
    });
    request.on("error", fail);
    request.end(get ? undefined : text);
  });
  const cpu = () => cpuSeconds(child.pid!);
  return {
    dir, port, post, cpu, pid: child.pid!,
    async clean() { const before = lines.filter((line) => line === "cleaned").length; child.stdin.write("clean\n"); await until("the clean-up", () => lines.filter((line) => line === "cleaned").length > before, 60_000); },
    async stop() { child.stdin.end(); await new Promise((ok) => child.on("exit", ok)); },
  };
}
type Broker = Awaited<ReturnType<typeof startBroker>>;

interface Peer { auth: { peer_id: string; peer_secret: string }; id: string; call: object; got?: (ids: number[], broadcast: boolean) => void }
const PID_START = pidStart();

async function register(broker: Broker, key: string, old = false): Promise<Peer> {
  const data = await broker.post("/register", { pid: process.pid, pid_start: PID_START, cwd: "/tmp/perf", runtime: "claude", session_key: key, name: key, name_is_explicit: true }, old);
  const auth = { peer_id: data.id, peer_secret: data.secret };
  return { auth, id: data.id, call: { ...auth, pid: process.pid, pid_start: PID_START } };
}
/** `count` sessions in one pool, each with a parked wait, which reads what it is told of. */
async function sessions(broker: Broker, count: number) {
  const peers: Peer[] = [];
  for (let i = 0; i < count; i++) peers.push(await register(broker, `p${i}`));
  await broker.post("/pool/create", { ...peers[0].auth, name: "big" });
  for (const peer of peers.slice(1)) await broker.post("/pool/join", { ...peer.auth, pool_name: "big" });
  let stopped = false;
  const loops = peers.map(async (peer) => {
    let cursor: string | undefined;
    while (!stopped) {
      try {
        const data = await broker.post("/message/wait", { ...peer.call, cursor, wakes: true, timeout_ms: 50_000 });
        cursor = data.cursor;
        const ids: number[] = data.items.map((item: any) => item.message_id);
        if (!ids.length) continue;
        peer.got?.(ids, data.items.some((item: any) => !item.to_you));
        await broker.post("/message/read", { ...peer.auth, message_ids: ids });
      } catch (error) { if (!stopped) throw error; }
    }
  });
  await until("all waits are parked", async () => (await broker.post("/status")).waits === count, 30_000);

  /** Sends and returns the ms until every recipient's wait has answered with the message. */
  async function send(to: Peer | "@big", from = peers[0]): Promise<number> {
    const recipients = to === "@big" ? peers.filter((peer) => peer !== from) : [to];
    const seen = new Map<Peer, number[]>();
    let done!: (time: number) => void, wanted = 0;
    const arrived = new Promise<number>((ok) => { done = ok; });
    const look = () => { if (wanted && recipients.every((peer) => seen.get(peer)?.includes(wanted))) done(performance.now()); };
    for (const peer of recipients) peer.got = (ids) => { seen.set(peer, [...seen.get(peer) ?? [], ...ids]); look(); };
    const began = performance.now();
    const data = await broker.post("/message/send", { ...from.auth, to: to === "@big" ? "@big" : to.id, body: "x".repeat(400), ...to === "@big" ? { urgency: "now" } : {} });
    wanted = data.message_id;
    look();
    const late = sleep(10_000).then(() => { throw new Error(`message ${wanted} did not reach every wait`); });
    const time = await Promise.race([arrived, late]) - began;
    for (const peer of recipients) peer.got = undefined;
    return time;
  }
  return { peers, send, async stop() { stopped = true; await broker.stop(); await Promise.allSettled(loops); } };
}

/** DM and broadcast until the waits answer. Every send proves that they did. */
async function latencies(name: string, group: Awaited<ReturnType<typeof sessions>>, factor: number) {
  const direct: number[] = [], all: number[] = [];
  for (let i = 0; i < 200; i++) { direct.push(await group.send(group.peers[1 + i % (group.peers.length - 1)])); await sleep(5); }
  for (let i = 0; i < 40; i++) { all.push(await group.send("@big")); await sleep(50); }
  limit(`${name}: DM until the recipient's wait is answered, p50`, at(direct, 0.5), 10 * factor, "ms");
  limit(`${name}: DM until the recipient's wait is answered, p99`, at(direct, 0.99), 50 * factor, "ms");
  limit(`${name}: broadcast until every wait is answered, p50`, at(all, 0.5), 50 * factor, "ms");
  limit(`${name}: broadcast until every wait is answered, p99`, at(all, 0.99), 150 * factor, "ms");
}

/** The longest time between a question for /health and its answer while `work` runs. */
async function stall(broker: Broker, work: Promise<unknown>): Promise<number> {
  let worst = 0, over = false;
  void work.finally(() => { over = true; });
  while (!over) {
    const began = performance.now();
    await broker.post("/health");
    worst = Math.max(worst, performance.now() - began);
    await sleep(5);
  }
  await work;
  return worst;
}

const SESSIONS = 200;

// 200 is far more than one team has. The limit of the busy broker stands for a broadcast to all of them every second: about 400 requests/s.
if (wanted("broker")) for (const [count, busyLimit] of [[50, 15], [SESSIONS, 30]] as const) {
  const broker = await startBroker(`broker-${count}`), group = await sessions(broker, count);
  await sleep(2_000);
  const idle = broker.cpu();
  await sleep(15_000);
  limit(`${count} sessions parked: broker CPU`, (broker.cpu() - idle) / 15 * 100, 1, "%");
  await latencies(`${count} sessions`, group, 1);
  await sleep(1_000);
  let sent = 0;
  const before = broker.cpu(), began = performance.now();
  const busy = (async () => {
    for (; sent < 100; sent++) {
      await sleep(Math.max(0, began + sent * 200 - performance.now()));
      await group.send(sent % 5 ? group.peers[1 + sent * 7 % (count - 1)] : "@big");
    }
  })();
  const worst = await stall(broker, busy);
  limit(`${count} sessions, 5 messages/s, every fifth a broadcast: broker CPU`, (broker.cpu() - before) / ((performance.now() - began) / 1000) * 100, busyLimit, "%");
  limit(`${count} sessions: longest stall of /health`, worst, 100, "ms");
  limit(`${count} sessions: broker memory (RSS)`, rssMB(broker.pid), 200, "MB");
  await group.stop();
}

if (wanted("big")) {
  // 100,000 read messages with five recipients each, old enough to be deleted.
  let broker = await startBroker("big");
  const ids: string[] = [];
  for (let i = 0; i < SESSIONS; i++) ids.push((await register(broker, `p${i}`)).id);
  await broker.stop();
  const db = new DatabaseSync(join(broker.dir, "cct.db")), old = new Date(Date.now() - 40 * 86_400_000).toISOString();
  db.exec("BEGIN");
  const message = db.prepare("INSERT INTO messages (from_id, to_id, body, msg_type, seq, created_at) VALUES (?, ?, ?, 'chat', ?, ?)");
  const recipient = db.prepare("INSERT INTO message_recipients (message_id, peer_id, read_at) VALUES (?, ?, ?)");
  for (let i = 0; i < 100_000; i++) {
    const id = Number(message.run(ids[i % SESSIONS], ids[(i + 1) % SESSIONS], "y".repeat(400), 1_000 + i, old).lastInsertRowid);
    for (let k = 1; k <= 5; k++) recipient.run(id, ids[(i + k) % SESSIONS], old);
  }
  db.prepare("UPDATE broker_meta SET value = ? WHERE key = 'migrated_at'").run(old);   // Else nothing is deleted yet.
  db.exec("COMMIT");
  const stored = () => (db.prepare("SELECT COUNT(*) AS count FROM messages").get() as { count: number }).count;
  broker = await startBroker("big");
  const group = await sessions(broker, SESSIONS);
  check("100,000 messages are stored", stored() >= 100_000);
  await latencies("100,000 stored messages", group, 2);
  const began = performance.now(), worst = await stall(broker, broker.clean());
  check(`the clean-up deleted the old messages (${((performance.now() - began) / 1000).toFixed(1)} s)`, stored() < 1_000, `${stored()} left`);
  limit("100,000 stored messages: longest stall of /health during the clean-up", worst, 100, "ms");
  limit("100,000 stored messages: broker memory (RSS)", rssMB(broker.pid), 200, "MB");
  db.close();
  await group.stop();
}

if (wanted("legacy")) {
  for (const [count, most] of [[50, 8], [200, 15]]) {
    const broker = await startBroker(`legacy-${count}`), timers: NodeJS.Timeout[] = [];
    let polls = 0, failed = 0;
    const peers: Peer[] = [];
    for (let i = 0; i < count; i++) peers.push(await register(broker, `old${i}`, true));
    // As a server of 0.2.x does: the unread count every 2 s, a heartbeat every 15 s.
    for (const [i, peer] of peers.entries()) timers.push(setTimeout(() => timers.push(
      setInterval(() => void broker.post("/message/unread-count", { peer_id: peer.id }, true).then(() => polls++, () => failed++), 2_000),
      setInterval(() => void broker.post("/heartbeat", peer.call, true).catch(() => failed++), 15_000),
    ), i * 2_000 / count));
    await sleep(3_000);
    const before = broker.cpu(), from = polls;
    await sleep(16_000);
    const used = (broker.cpu() - before) / 16 * 100;
    check(`${count} sessions of 0.2.x: their polls are answered`, polls - from >= count * 7 && !failed, `${polls - from} polls, ${failed} failed`);
    limit(`${count} sessions of 0.2.x polling every 2 s: broker CPU`, used, most, "%");
    for (const timer of timers) clearTimeout(timer);
    await broker.stop();
  }
}

if (wanted("session")) {
  const box = await sandbox();
  await box.startBroker();
  const first = await claude(box, "perf-1"), one = first.agent;
  const { data: sender } = await box.post("/register", { pid: process.pid, pid_start: PID_START, cwd: box.work, runtime: "claude", session_key: "perf-sender" });
  const unread = () => { try { return Number(readFileSync(join(box.dir, "flags", `${one.id}.unread`), "utf8").split("|")[0]); } catch { return 0; } };
  const times: number[] = [];
  for (let i = 1; i <= 100; i++) {
    const began = performance.now();
    await box.post("/message/send", { peer_id: sender.id, peer_secret: sender.secret, to: one.id, body: "x".repeat(400) });
    while (unread() < i) {
      if (performance.now() - began > 5_000) throw new Error(`the flag file did not count message ${i}`);
      await sleep(2);
    }
    times.push(performance.now() - began);
  }
  limit("real server: send until its flag file counts the message, p99", at(times, 0.99), 500, "ms");

  // The busy hook with the files that this server wrote: the unread mail refuses the call, until the agent was told.
  const env = { PATH: process.env.PATH!, HOME: one.env.HOME, CCT_DIR: box.dir, CLAUDE_PID: String(one.host.pid) };
  const told = join(box.dir, "sessions", `${one.host.pid}.told`);
  for (const size of [100, 100_000]) {
    const input = JSON.stringify({ session_id: "perf-1", cwd: box.work, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "x".repeat(size) } });
    const took: number[] = [];
    let refused = 0;
    for (let i = 0; i < 200; i++) {
      rmSync(told, { force: true });
      const began = performance.now(), { stdout } = spawnSync("/bin/bash", [join(REPO, "hook.sh")], { input, env, timeout: 2_000, encoding: "utf8" });
      took.push(performance.now() - began);
      if (stdout?.includes('"decision":"block"')) refused++;
    }
    // A long call is let through: writing it again would cost more than a later notice.
    check(`busy hook, ${size} B of input: refused ${size < 2048 ? 200 : 0} of 200 calls`, refused === (size < 2048 ? 200 : 0), `${refused}`);
    limit(`busy hook, ${size} B of input, 200 runs: median`, at(took, 0.5), 10, "ms");
  }

  // The waiter of an idle session.
  const second = await claude(box, "perf-2");
  await second.prompt("work");
  await second.stop();
  const file = join(box.dir, "sessions", `${second.agent.host.pid}.waiter`);
  const waiter = await until("a waiter", () => Number(readFileSync(file, "utf8")));
  await sleep(3_000);
  const programs = () => spawnSync("ps", ["-axo", "ppid=,comm="], { encoding: "utf8" }).stdout.split("\n").map((line) => line.trim().split(/\s+/))
    .filter(([parent]) => Number(parent) === waiter).map(([, name]) => name.split("/").pop());
  const children = new Set<string>(), before = cpuSeconds(waiter);
  for (let i = 0; i < 12; i++) { for (const name of programs()) children.add(name!); await sleep(1_000); }
  check("the waiter waits", second.waiters === 1);
  check("the waiter runs no program but ps", [...children].every((name) => name === "ps"), [...children].join());
  limit("waiter: memory (RSS)", rssMB(waiter), 5, "MB");
  limit("waiter: CPU time in 12 s of waiting", cpuSeconds(waiter) - before, 0.02, "s");
  await box.close();
}

if (wanted("compiled")) {
  // As installed: the bundles of the tarball, run with plain node. Building writes dist/, so it runs in a copy.
  const copy = join(root, "copy"), manifest = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
  mkdirSync(copy);
  for (const name of ["package.json", "scripts", ...manifest.files]) if (!name.startsWith("dist")) cpSync(join(REPO, name), join(copy, name), { recursive: true });
  symlinkSync(realpathSync(join(REPO, "node_modules")), join(copy, "node_modules"));
  execFileSync(process.execPath, [join(copy, "scripts/build.mjs")], { cwd: copy, stdio: "pipe" });
  const box = await sandbox({ broker: join(copy, "dist") });
  await box.startBroker();
  const ready: number[] = [], memory: number[] = [];
  let processes = 0;
  for (let i = 0; i < 5; i++) {
    const env = { ...box.env, CCT_RUNTIME: "claude", CLAUDE_CODE_SESSION_ID: `compiled-${i}` };
    const began = performance.now(), server = spawn(process.execPath, [join(copy, "dist/server.js")], { env, cwd: box.work, stdio: ["pipe", "pipe", "ignore"] });
    box.record(server.pid!);
    const answers: any[] = [];
    createInterface({ input: server.stdout }).on("line", (line) => answers.push(JSON.parse(line)));
    const say = (message: object) => server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    say({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "2.1.358" } } });
    say({ method: "notifications/initialized" });
    say({ id: 2, method: "tools/call", params: { name: "cct", arguments: { action: "status" } } });   // Ready: it answers as a registered peer.
    const status = await until("the server answers", () => answers.find((answer) => answer.id === 2), 15_000);
    ready.push(performance.now() - began);
    check(`compiled server ${i + 1} is registered`, /^you: [0-9a-f]{8}\b/m.test(status.result.content[0].text), status.result.content[0].text);
    await sleep(1_500);
    memory.push(rssMB(server.pid!));
    processes = Math.max(processes, 1 + spawnSync("ps", ["-axo", "ppid="], { encoding: "utf8" }).stdout.split("\n").filter((line) => Number(line) === server.pid).length);
    server.stdin.end();
    await new Promise((ok) => server.on("exit", ok));
  }
  limit("compiled server: processes of one session", processes, 1, "");
  limit("compiled server: memory (RSS), median of 5", at(memory, 0.5), 95, "MB");
  limit("compiled server: ready, median of 5", at(ready, 0.5) / 1000, 1.5, "s");
  await box.close();
}

agent.destroy();
if (!failures()) rmSync(root, { recursive: true, force: true }); else console.log(`     kept: ${root}`);
finish();
