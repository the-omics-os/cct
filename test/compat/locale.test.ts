// M13: the broker runs with another time zone and language than the sessions, and no old session is taken for gone. 40 real seconds
// count as 80 for the broker: the heartbeats of 0.2.x, every 15 s, then stay inside its lease of 45 s.
// Beside them sessions of other machines, whose process numbers mean nothing here or belong to a program of this one.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { clockBroker } from "../harness/clock.ts";
import { sleep } from "../harness/env.ts";
import { sandbox } from "../harness/sandbox.ts";
import { exportRef } from "../harness/versions.ts";
import { newSession, oldSession } from "./helpers.ts";

const box = await sandbox();
writeFileSync(join(box.dir, "config.json"), '{"strict": false}');   // As on an upgraded database.
Object.assign(process.env, { TZ: "Asia/Tokyo", LC_ALL: "de_DE.UTF-8" });
const broker = await clockBroker({ dir: box.dir });
Object.assign(box.env, { CCT_PORT: String(broker.port), CCT_BROKER: broker.url });

const old = [await box.agent("a", { repo: exportRef("v0.2.4") }), await box.agent("b", { repo: exportRef("v0.2.10") })];
const gone = await box.agent("gone", { repo: exportRef("v0.2.10") });
const goneId = gone.id;
await gone.stop("SIGKILL");
const DEAD = 999_983, shared = { host_pid: DEAD, host_pid_start: "x", runtime: "codex" };
const far = [
  await oldSession(box, "old-dead", { pid: DEAD }), await oldSession(box, "old-here", { pid_start: "x" }), await newSession(box, "dead", { pid: DEAD }),
  await newSession(box, "host-here", { host_pid: process.pid, host_pid_start: "x" }), await newSession(box, "sibling-a", shared), await newSession(box, "sibling-b", shared),
];
const online = async () => new Set((await box.post("/peer/list", { peer_id: "cli" })).data.peers.filter((peer: any) => peer.state === "online").map((peer: any) => peer.id));
const lost: string[] = [];
const began = broker.clock.now();
for (let i = 0; i < 39; i++) {
  await sleep(1_000);
  broker.clock.advance(1_000);
  if (i % 5 === 4) {
    for (const session of far) await session.post("/heartbeat", session.connection);
    broker.housekeep();
    const now = await online(), after = `after ${Math.round((broker.clock.now() - began) / 1000)} s`;
    for (const agent of old) if (!now.has(agent.id)) lost.push(`${agent.key} ${after}`);
    for (const session of far) if (!now.has(session.id)) lost.push(`${session.key} ${after}`);
  }
}
check("75 s of the broker's time passed", broker.clock.now() - began >= 75_000);
check("no old session was offline, and none of another machine", !lost.length, lost.join(", "));
check("one that was killed is, so the clock did run", !(await online()).has(goneId));
await box.close();
await broker.close();
finish();
