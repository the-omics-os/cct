// Dead-peer message retention (reboot 2026-12-02). Runs the real broker.ts
// in-process against a private HOME/CCT_DIR/port; never touches ~/.cct or a
// live broker. The 30s stale sweep is captured and run on demand.
// Run: npm run test:dead-peer
//
// Contract: a peer's death never consumes its unread messages. The sender is
// told once, truthfully; a session-keyed revive then receives the messages.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const home = mkdtempSync(join(tmpdir(), "cct-retention-"));
const listener = createServer();
await new Promise<void>((ok) => listener.listen(0, "127.0.0.1", ok));
const port = (listener.address() as { port: number }).port;
await new Promise<void>((ok) => listener.close(() => ok()));
const broker = `http://127.0.0.1:${port}`;
Object.assign(process.env, { HOME: home, CCT_DIR: join(home, ".cct"), CCT_PORT: String(port), CCT_HOST: "127.0.0.1", CCT_BROKER: broker, CCT_TOKEN: "" });

const { DB_PATH, STALE_CHECK_INTERVAL_MS } = await import("../shared/constants.ts");
if (!DB_PATH.startsWith(home)) throw new Error(`refusing to run against ${DB_PATH}`);
let sweep: (() => void) | undefined;
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
  if (ms === STALE_CHECK_INTERVAL_MS && !sweep) { sweep = fn; return realSetInterval(() => undefined, 2 ** 30).unref(); }
  return realSetInterval(fn, ms, ...rest);
}) as typeof setInterval;
await import("../broker.ts");
globalThis.setInterval = realSetInterval;
if (!sweep) throw new Error("stale sweep not captured");
const runSweep = sweep;

let failures = 0;
function check(label: string, ok: boolean, detail: string) {
  console.log(`  ${ok ? "PASS" : "FAIL"}: ${label} (${detail})`);
  if (!ok) failures++;
}
async function post(path: string, body: object): Promise<any> {
  const response = await fetch(broker + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const json = await response.json();
  if (!json.ok) throw new Error(`${path}: ${json.error}`);
  return json.data;
}

const PID_START = "1";
type Peer = { id: string; secret: string; name: string };
const auth = (p: Peer) => ({ peer_id: p.id, peer_secret: p.secret });
async function register(name: string, key?: string): Promise<Peer> {
  const d = await post("/register", { pid: process.pid, pid_start: PID_START, runtime: "os", session_key: key, cwd: "/tmp/retention", name, name_is_explicit: true });
  return { id: d.id, secret: d.secret, name: d.name };
}
const db = new DatabaseSync(DB_PATH);
async function dm(from: Peer, to: Peer, body: string): Promise<number> {
  return (await post("/message/send", { ...auth(from), to_peer_id: to.id, body })).message_id;
}
function kill(victims: Peer[], survivors: Peer[]) {
  const fresh = new Date().toISOString(), old = new Date(Date.now() - 60_000).toISOString();
  for (const s of survivors) db.prepare("UPDATE peers SET last_seen = ? WHERE id = ?").run(fresh, s.id);
  for (const v of victims) db.prepare("UPDATE peers SET last_seen = ? WHERE id = ?").run(old, v.id);
  // The bounce waits 30s after send; age the messages instead of sleeping.
  db.prepare("UPDATE messages SET created_at = ? WHERE from_id != 'system'").run(new Date(Date.now() - 120_000).toISOString());
  runSweep();
}
const readAt = (msg: number, peer: Peer) =>
  (db.prepare("SELECT read_at FROM message_recipients WHERE message_id = ? AND peer_id = ?").get(msg, peer.id) as { read_at: string | null }).read_at;
const bounces = async (p: Peer) =>
  ((await post("/message/peek", auth(p))).messages as any[]).filter((m) => m.msg_type === "bounce").map((m) => m.body as string);

const started = Date.now();
try {
  console.log("=== death keeps unread DMs; revive delivers them ===");
  const sender = await register("sender");
  const keyed = await register("keyed", "os:retention-keyed");
  const ephemeral = await register("ephemeral");
  const m1 = await dm(sender, keyed, "first");
  const m2 = await dm(sender, keyed, "second");
  const m3 = await dm(sender, ephemeral, "third");
  kill([keyed, ephemeral], [sender]);

  check("death leaves read_at NULL", [readAt(m1, keyed), readAt(m2, keyed), readAt(m3, ephemeral)].every((r) => r === null), `m1..m3 read_at ${readAt(m1, keyed)}, ${readAt(m2, keyed)}, ${readAt(m3, ephemeral)}`);
  const first = await bounces(sender);
  check("sender gets exactly one notice", first.length === 1, `${first.length} notices`);
  check("notice says keyed peer's messages are queued", /keyed \(2 msgs; queued, delivered if it reconnects\)/.test(first[0] ?? ""), first[0] ?? "none");
  check("notice says keyless peer cannot reconnect", /ephemeral \(1 msg; cannot reconnect, will not be delivered\)/.test(first[0] ?? ""), first[0] ?? "none");
  check("notice drops 'will NOT respond'", !/will NOT respond|UNDELIVERED/.test(first[0] ?? ""), "old wording absent");

  runSweep();
  runSweep();
  check("later sweeps do not bounce again", (await bounces(sender)).length === 1, `${(await bounces(sender)).length} notices`);

  const revived = await register("keyed", "os:retention-keyed");
  check("revive reclaims the same id", revived.id === keyed.id, revived.id);
  const ids = ((await post("/message/peek", auth(revived))).messages as any[]).map((m) => m.message_id);
  check("revived peer peeks both queued DMs", ids.includes(m1) && ids.includes(m2), `ids ${ids.join(",")}`);
  const count = await post("/message/unread-count", { peer_id: revived.id });
  check("revived peer's unread count (flag source) includes them", count.total >= 2, `total ${count.total}`);
  await post("/message/read", { ...auth(revived), message_ids: [m1, m2] });
  check("normal read still acknowledges", readAt(m1, keyed) !== null && readAt(m2, keyed) !== null, "read_at set");

  console.log("=== dead sender: no notice, messages still kept ===");
  const gone = await register("gone-sender");
  const target = await register("target", "os:retention-target");
  const m4 = await dm(gone, target, "fourth");
  kill([gone, target], [sender]);
  check("no notice to a dead sender", (await bounces(gone)).length === 0, "none");
  check("message to dead recipient kept unread", readAt(m4, target) === null, `read_at ${readAt(m4, target)}`);
  const bounced = (db.prepare("SELECT bounced_at FROM message_recipients WHERE message_id = ? AND peer_id = ?").get(m4, target.id) as { bounced_at: string | null }).bounced_at;
  check("dead-sender path still marks bounced_at", bounced !== null, `bounced_at ${bounced}`);
} catch (error) {
  console.log(`  FAIL: harness error: ${(error as Error).message}`);
  failures++;
}
console.log(`${failures ? "FAIL" : "PASS"} dead-peer retention: ${failures} failing assertion(s) in ${((Date.now() - started) / 1000).toFixed(1)}s`);
db.close();
rmSync(home, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
