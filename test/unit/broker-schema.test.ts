// The database of a real 0.2.10 broker under the new one: backup, migration, restored memberships, and back again.
import fs, { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { check, finish } from "../harness/check.ts";
import { REPO, sleep } from "../harness/env.ts";
import { sandbox } from "../harness/sandbox.ts";
import { exportRef } from "../harness/versions.ts";

const OLD = exportRef("v0.2.10"), box = await sandbox();
const sql = <T = any>(text: string, ...values: any[]): T[] => {
  const db = new DatabaseSync(join(box.dir, "cct.db"));
  try { return db.prepare(text).all(...values) as T[]; } finally { db.close(); }
};
const old = { old: true };
let pid = 100;
const register = async (key: string | null, runtime = "claude") => {
  const connection = { pid: process.pid, pid_start: String(++pid) };
  const { data } = await box.post("/register", { ...connection, cwd: "/", runtime, session_key: key, name: key ?? "guest" }, old);
  return { id: data.id as string, auth: { peer_id: data.id, peer_secret: data.secret }, connection };
};
type Session = Awaited<ReturnType<typeof register>>;
const pool = async (name: string, ...members: Session[]) => {
  const { data } = await box.post("/pool/create", { ...members[0].auth, name }, old);
  for (const { auth } of members.slice(1)) await box.post("/pool/join", { ...auth, pool_name: name }, old);
  return data.pool_id as string;
};
const close = ({ auth, connection }: Session) => box.post("/unregister", { ...auth, ...connection }, old);
const membership = (id: string, peer: Session) => sql("SELECT status FROM pool_members WHERE pool_id = ? AND peer_id = ?", id, peer.id)[0].status;
const poolStatus = (id: string) => sql("SELECT status FROM pools WHERE id = ?", id)[0].status;
const version = () => sql("PRAGMA user_version")[0].user_version;
const backups = () => existsSync(join(box.dir, "backups")) ? readdirSync(join(box.dir, "backups")) : [];

await box.startBroker({ repo: OLD });
const [open, closed, guest, aged, renamed] = [await register("open"), await register("closed"), await register("codex-host:1", "codex"), await register("aged"), await register("renamed")];
const [team, lone, left, guests, ancient, given] = [await pool("team", open, closed), await pool("lone", closed), await pool("left", open, closed), await pool("guests", guest), await pool("ancient", aged), await pool("given", renamed)];
await box.post("/message/send", { ...open.auth, to_peer_id: closed.id, body: "for later" }, old);
await box.post("/pool/leave", { ...closed.auth, pool_name: "left" }, old);
await sleep(5);   // Only the time tells who left a pool from whose membership ended with the session, so it must not be the same millisecond.
for (const peer of [closed, guest, aged, renamed]) await close(peer);
check("0.2.10 has ended the memberships and the empty pools", membership(team, closed) === "left" && poolStatus(lone) === "archived");
await box.stopBroker("SIGKILL");   // What it wrote is partly only in the WAL.
const longAgo = new Date(Date.now() - 31 * 86_400_000).toISOString();
sql("UPDATE peers SET died_at = ? WHERE id = ?", longAgo, aged.id);
sql("UPDATE pool_members SET left_at = ? WHERE peer_id = ?", longAgo, aged.id);
sql("UPDATE pools SET name = 'given~' || id WHERE id = ?", given);
cpSync(box.dir, join(box.root, "before"), { recursive: true });

console.log("--- Killed inside the migration");
const died = await box.startBroker({ repo: REPO, env: { CCT_TEST_CRASH: "migrate" } }).then(() => false, () => true);
check("the database is as it was", died && version() === 0 && !sql("SELECT name FROM sqlite_master WHERE name = 'broker_meta'").length);
const first = backups();
check("a backup exists, only for this account", first.length === 1 && /^cct-schema0-\d{4}-\d\d-\d\dT[\d-]+Z\.db$/.test(first[0])
  && (statSync(join(box.dir, "backups", first[0])).mode & 0o777) === 0o600 && (statSync(join(box.dir, "backups")).mode & 0o777) === 0o700, first.join());
const copy = new DatabaseSync(join(box.dir, "backups", first[0]));
check("it is complete", copy.prepare("PRAGMA integrity_check").get()!.integrity_check === "ok" && copy.prepare("SELECT body FROM messages WHERE msg_type = 'chat'").get()!.body === "for later");
copy.close();

console.log("--- Migration");
await box.startBroker({ repo: REPO });
const health = (await box.post("/health", {}, { method: "GET" })).data;
check("schema 1, one more backup, the first one is still there", version() === 1 && health.schema === 1 && backups().length === 2 && backups()[0] === first[0]);
check("an upgraded broker is not strict", health.auth === "open" && !sql("SELECT 1 FROM broker_meta WHERE key = 'strict'").length);
check("the time of the migration is kept", Math.abs(Date.parse(sql("SELECT value FROM broker_meta WHERE key = 'migrated_at'")[0].value) - Date.now()) < 60_000);
check("the database is private now", (statSync(join(box.dir, "cct.db")).mode & 0o777) === 0o600);
const columns = (table: string) => sql(`PRAGMA table_info(${table})`).map(({ name }) => name).join();
check("every new column and table is there", columns("messages").endsWith("to_id,from_name,reply_to,urgency,client_key") && columns("peers").endsWith("client_version") && columns("pool_members").endsWith("removed_by")
  && columns("peer_keys") === "runtime,session_key,peer_id,added_at" && columns("pool_claims") === "pool_id,task_key,task,owner_id,claimed_at,done_at");
check("no old table got a unique index or a trigger", !sql("SELECT name FROM sqlite_master WHERE (type = 'trigger' OR type = 'index' AND sql LIKE '%UNIQUE%')").length);

console.log("--- Memberships that 0.2.10 ended");
check("a closed session is a member again", membership(team, closed) === "active" && membership(lone, closed) === "active");
check("its empty pool is open again", poolStatus(lone) === "active");
check("a pool that it left stays left", membership(left, closed) === "left");
check("a session that cannot come back stays out", membership(guests, guest) === "left" && poolStatus(guests) === "archived");
check("so does one that ended more than 30 days ago", membership(ancient, aged) === "left" && poolStatus(ancient) === "archived");
check("a pool whose name was given away stays closed", membership(given, renamed) === "left" && poolStatus(given) === "archived");

console.log("--- Second start, 0.2.10 again, and forward");
await box.stopBroker();
await box.startBroker({ repo: REPO });
check("the second start migrates nothing", backups().length === 2);
await box.stopBroker();
await box.startBroker({ repo: OLD });
const back = await register("closed");
check("0.2.10 works with the database", back.id === closed.id && (await box.post("/message/peek", back.auth, old)).data.messages.some((message: any) => message.body === "for later"));
await close(back);
check("and ends the memberships again", membership(team, closed) === "left");
await box.stopBroker();
sql("PRAGMA user_version = 7");
await box.startBroker({ repo: REPO });
check("the next new broker gives them back", membership(team, closed) === "active" && backups().length === 2);
check("a newer schema is accepted and logged", (await box.post("/health", {}, { method: "GET" })).data.schema === 7 && / warn event=schema-newer schema=7 known=1\n/.test(readFileSync(join(box.dir, "broker.log"), "utf8")));
await box.stopBroker();

console.log("--- A database of 0.2.4");
cpSync(box.dir, join(box.root, "after"), { recursive: true });
fs.rmSync(box.dir, { recursive: true });
mkdirSync(box.dir, { mode: 0o700 });
await box.startBroker({ repo: exportRef("v0.2.4") });
const ancestor = await register("ancestor");
await box.stopBroker("SIGKILL");
await box.startBroker({ repo: REPO });
check("gets the columns that came later, and keeps its sessions", columns("message_recipients").includes("bounced_at") && (await register("ancestor")).id === ancestor.id);
await box.close({ keep: true });

console.log("--- No room for the backup");
{
  const dir = join(box.root, "before");
  Object.assign(process.env, { CCT_DIR: dir, HOME: box.root });
  const store = await import("../../broker/db.ts"), { migrate, schemaVersion } = await import("../../broker/schema.ts");
  store.openDb(join(dir, "cct.db"));
  const failure = () => { try { migrate(); return ""; } catch (error) { return (error as Error).message; } };
  const real = fs.statfsSync;
  fs.statfsSync = ((path: string) => ({ ...real(path), bavail: 1_000, bsize: 4_096 })) as unknown as typeof real;
  syncBuiltinESMExports();
  const message = failure(), need = Number(/need (\d+) bytes$/.exec(message)?.[1]);
  check("too little space is found before anything is written", message.startsWith("not enough disk space to back up the database: need ") && need > 50_000_000 && need < 60_000_000 && schemaVersion() === 0 && !existsSync(join(dir, "backups")), message);
  fs.statfsSync = real;
  syncBuiltinESMExports();
  writeFileSync(join(dir, "backups"), "");
  const failed = failure();
  check("a failed backup changes nothing", failed.startsWith("backup failed, nothing changed: ") && schemaVersion() === 0, failed);
  store.db.close();
}
fs.rmSync(box.root, { recursive: true, force: true });
finish();
