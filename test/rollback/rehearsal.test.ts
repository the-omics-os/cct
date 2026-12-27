// test: cases synthetic; damaged; refusals
// E.4: scripts/rehearse-upgrade.mjs on a database with 200,000 messages made by 0.2.10, on a damaged copy, and against what it must
// refuse. It leaves no process and no file, and the source is as it was.
import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { check, finish } from "../harness/check.ts";
import { freePort } from "../harness/env.ts";
import { sandbox } from "../harness/sandbox.ts";
import { exportRef } from "../harness/versions.ts";
import { oldSession, REPO, shell } from "../compat/helpers.ts";

const WHAT = process.argv[2] ?? "synthetic", OLD = exportRef("v0.2.10"), MESSAGES = WHAT === "synthetic" ? 200_000 : 2_000;
const box = await sandbox();
const temporary = join(box.root, "tmp");
mkdirSync(temporary);
await box.startBroker({ repo: OLD });
const lead = await oldSession(box, "lead"), dev = await oldSession(box, "dev"), closed = await oldSession(box, "closed");
await lead.post("/pool/create", { name: "team" });
for (const session of [dev, closed]) await session.post("/pool/join", { pool_name: "team" });
await closed.post("/pool/create", { name: "alone" });
await lead.post("/message/send", { to_peer_id: closed.id, body: "for later" });
await closed.close();
await box.stopBroker();

const data = join(box.root, "copy of the data folder"), source = join(data, "cct.db");
mkdirSync(data);
{
  const db = new DatabaseSync(join(box.dir, "cct.db"));
  const pool = db.prepare("SELECT id FROM pools WHERE name = 'team'").get()!.id as string;
  const message = db.prepare("INSERT INTO messages (pool_id, from_id, body, msg_type, seq, created_at) VALUES (?, ?, ?, 'chat', ?, ?)");
  const recipient = db.prepare("INSERT INTO message_recipients (message_id, peer_id, read_at) VALUES (?, ?, ?)");
  const at = new Date().toISOString();
  db.exec("BEGIN");
  for (let i = 0; i < MESSAGES; i++) {
    const { lastInsertRowid } = message.run(pool, lead.id, `synthetic message ${i} ${"x".repeat(80)}`, 100 + i, at);
    recipient.run(lastInsertRowid, dev.id, i % 1000 ? at : null);
  }
  db.exec("COMMIT");
  db.prepare("VACUUM INTO ?").run(source);
  db.close();
}
const hash = () => createHash("sha256").update(readFileSync(source)).digest("hex");

const rehearse = (args: string[], env: Record<string, string> = {}) => {
  const run = spawnSync(process.execPath, [join(REPO, "scripts/rehearse-upgrade.mjs"), ...args], { env: shell(box, { TMPDIR: temporary, ...env }), cwd: box.work, encoding: "utf8", timeout: 55_000 });
  return { code: run.status, out: run.stdout, err: run.stderr };
};
const nothingLeft = () => {
  const files = readdirSync(temporary).filter((name) => name.startsWith("cct-rehearsal-"));
  const processes = spawnSync("ps", ["-axo", "command="], { encoding: "utf8" }).stdout.split("\n").filter((line) => line.includes(temporary));
  check("  no process and no file is left", !files.length && !processes.length, `${files} ${processes}`);
};
const standard = async (given = source) => ["--db", given, "--new", REPO, "--old", OLD, "--port", String(await freePort())];

if (WHAT === "synthetic") {
  const before = hash();
  const db = new DatabaseSync(source, { readOnly: true });
  const unread = db.prepare("SELECT COUNT(*) c FROM message_recipients WHERE read_at IS NULL").get()!.c;
  check("the source has the messages", db.prepare("SELECT COUNT(*) c FROM messages").get()!.c as number > MESSAGES);
  db.close();
  const done = rehearse(await standard());
  check(`rehearsal of ${MESSAGES} messages`, done.code === 0, `${done.out}${done.err}`);
  console.log(`     ${done.out.trim()}`);
  check("it prints what the runbook expects", new RegExp(`^rehearsal ok: 3 peers, 2 pools, 4 memberships \\(2 restored\\), ${unread} unread; migration \\d+ ms; old broker reopened it without changes$`, "m").test(done.out), done.out);
  check("the source is as it was", hash() === before);
  nothingLeft();
}

if (WHAT === "damaged") {
  const size = statSync(source).size, fd = openSync(source, "r+");
  writeSync(fd, Buffer.alloc(8192, 0x5a), 0, 8192, Math.floor(size / 2 / 4096) * 4096);
  closeSync(fd);
  const done = rehearse(await standard());
  check("a damaged copy is reported", done.code === 1 && /^rehearsal failed: the database is damaged/m.test(done.err), `${done.code} ${done.out}${done.err}`);
  nothingLeft();
}

if (WHAT === "refusals") {
  const refused = async (name: string, args: string[], text: RegExp, env: Record<string, string> = {}) => {
    const done = rehearse(args, env);
    check(name, done.code === 1 && text.test(done.err), `${done.code} ${done.out}${done.err}`);
  };
  await refused("the data folder in use", await standard(join(box.env.HOME, ".cct")), /data folder in use/);
  await refused("the database in use", await standard(join(box.dir, "cct.db")), /database in use/);
  await refused("the folder that CCT_DIR names", await standard(data), /data folder in use/, { CCT_DIR: data });
  await refused("the live port", ["--db", source, "--new", REPO, "--old", OLD, "--port", "7888"], /port of the live broker/);
  await refused("a source that is not there", await standard(join(data, "nothing.db")), /no such file/);
  await refused("a missing argument", ["--db", source], /usage:/);
  nothingLeft();
  // As a broker leaves it. SQLite puts two files of its own beside such a database, also if it only reads.
  const db = new DatabaseSync(source);
  db.exec("PRAGMA journal_mode = WAL");
  db.close();
  const done = rehearse(await standard(data));
  check("a copy of a data folder is taken", done.code === 0 && done.out.startsWith("rehearsal ok:"), `${done.out}${done.err}`);
  check("  nothing is put into it", readdirSync(data).join() === "cct.db", readdirSync(data).join());
  nothingLeft();
}
await box.close();
finish();
