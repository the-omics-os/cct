// GET /health, GET /status and the registry of external services.
import { check, finish } from "../harness/check.ts";
import { until } from "../harness/env.ts";
import { testBroker } from "./broker-helpers.ts";

const broker = await testBroker();
const { all, iso, run, tx } = await import("../../broker/db.ts");
const { addMember } = await import("../../broker/pools.ts");
const pool = (id: string, ...members: string[]) => tx(() => {
  run("INSERT INTO pools (id, name, created_by, created_at) VALUES (?, ?, 'x', ?)", id, `pool-${id}`, iso());
  for (const member of members) addMember(id, member);
});
const health = async () => (await broker.get("/health", { old: true })).data;
const status = async () => (await broker.get("/status")).data;

const gone = await broker.session("gone"), old = await broker.session("both", {}, { old: true }), next = await broker.session("both", { cwd: "/new" }), alone = await broker.session("alone", {}, { version: "9.9.9" });
pool("sleeping", gone.id);
pool("awake", gone.id, next.id);
pool("empty");
await gone.unregister();
{
  const data = await health();
  check("/health has the fields of the interface", Object.keys(data).sort().join() === "auth,peers,pid,pools,protocol,schema,service,status,version"
    && data.status === "ok" && data.service === "cct-broker" && data.protocol === 2 && data.schema === 1 && data.pid === process.pid && data.auth === "open", JSON.stringify(data));
  check("it counts online peers, and open pools with an online member or without members", data.peers === 2 && data.pools === 2, JSON.stringify(data));
}
{
  const { cursor } = await alone.wait({ wakes: true });
  const wait = alone.wait({ cursor, wakes: true, timeout_ms: 5_000 });
  const data = await until("a wait is open", async () => { const answer = await status(); return answer.waits === 1 && answer; });
  const session = (id: string) => data.sessions.find((each: any) => each.id === id);
  check("/status adds what a check of the installation needs", data.waits === 1 && Date.parse(data.started_at) > 0 && Date.parse(data.migrated_at) > 0 && data.db_bytes > 4_096 && data.backups.length === 0 && data.last_error === null, JSON.stringify(data));
  check("sessions are the online peers", data.sessions.length === 2 && !session(gone.id));
  check("one old connection makes a session old; the PID is that of the newest", session(next.id).client_version === null && session(next.id).connections === 2 && session(next.id).pid === next.pid && session(next.id).cwd === "/new", JSON.stringify(session(next.id)));
  check("a new one shows version and waker", session(alone.id).client_version === "9.9.9" && session(alone.id).waker === true && session(alone.id).connections === 1);
  await old.unregister();
  check("without the old connection it is new", (await status()).sessions.find((each: any) => each.id === next.id).client_version === "0.3.0");
  const before = all("SELECT * FROM peers");
  await status();
  check("/status only reads", JSON.stringify(all("SELECT * FROM peers")) === JSON.stringify(before));
  await alone.unregister();
  await broker.close().then(() => wait.catch(() => null));
}
finish();
