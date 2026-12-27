// The clock of the harness: the broker's idea of "now" follows the test.
import { check, finish } from "../harness/check.ts";
import { clockBroker } from "../harness/clock.ts";
import { pidStart } from "../harness/env.ts";
import { request } from "../harness/http.ts";

const broker = await clockBroker(), pid = process.pid, pid_start = pidStart();
const post = async (path: string, body: object) => (await request(broker.url + path, { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json;
const register = async (name: string) => (await post("/register", { pid, pid_start, cwd: "/tmp/clock", runtime: "claude", session_key: `clock-${name}`, name, name_is_explicit: true })).data;
const online = async () => ((await post("/list-peers", {})).data as { id: string; summary: string }[]).filter((peer) => !peer.summary?.startsWith("[OFFLINE")).map((peer) => peer.id);

const a = await register("a"), b = await register("b");
broker.clock.advance(30_000);
broker.housekeep();
check("two sessions are online after 30 s", (await online()).length === 2);
broker.clock.advance(30_000);
await post("/heartbeat", { peer_id: a.id, peer_secret: a.secret, pid, pid_start });
broker.housekeep();
const left = await online();
check("after 60 s only the one with a sign of life is", left.length === 1 && left[0] === a.id, `${left} of ${a.id}, ${b.id}`);
await broker.close();
check("the clock is gone after close()", Math.abs(Date.now() - (performance.timeOrigin + performance.now())) < 2_000);
finish();
