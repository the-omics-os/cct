// The rollback as it is typed: `cct kill` of 0.3.0, then `start` of 0.2.10, while sessions of both versions run. The new sessions do not
// bring the new broker back, they poll and can still be woken. One sweep of 0.2.10 later everybody is in the pool. Then forward again.
import { spawnSync } from "node:child_process";
import { check, finish } from "../harness/check.ts";
import { claude } from "../harness/claude-hooks.ts";
import { sleep, until } from "../harness/env.ts";
import { sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";
import { exportRef } from "../harness/versions.ts";
import { cct, REPO, same, sql } from "../compat/helpers.ts";

const OLD = exportRef("v0.2.10"), box = await sandbox({ broker: OLD, server: OLD });
const listening = () => spawnSync("lsof", ["-nP", `-iTCP:${box.env.CCT_PORT}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
const members = () => sql(box.dir, "SELECT peer_id FROM pool_members WHERE status = 'active' ORDER BY 1").map(({ peer_id }) => peer_id).join();
await box.startBroker();
const old = await box.agent("old");
await surface.create(old, "team");
check("cct restart", (await cct(box, REPO, ["restart"])).code === 0);
const window = await claude(box, "window", { repo: REPO, env: { CCT_WAIT_TICK: "1", CCT_TEST_SETTLE_MS: "300" } }), neo = window.agent;
const away = await box.agent("away", { repo: REPO }), woken: number[] = [];
window.onWake = async () => { woken.push(...(await surface.check(neo)).tokens); };
for (const agent of [neo, away]) await surface.join(agent, "team");
await away.stop();
await surface.send(neo, away.id, "tok-1-end");
await window.prompt("work");
await window.stop();
const before = members(), everybody = [old.id, neo.id, away.id].sort().join();
same("three members, one of them offline", before, everybody);

console.log("--- Rollback");
const kill = await cct(box, REPO, ["kill"]);
await sleep(3_000);
check("cct kill: no session brings the broker back", kill.code === 0 && !listening().length, kill.all);
const start = await cct(box, OLD, ["start"]);
check("start of 0.2.10", start.code === 0 && start.all.includes("Broker started on localhost.") && !(await box.post("/health", {}, { method: "GET", old: true })).data.protocol, start.all);
const status = async (when: string) => {
  const { code, all } = await cct(box, OLD, ["status"]);
  check(`status of 0.2.10 ${when}: the pool and both sessions`, code === 0 && all.includes("team") && all.includes(old.id) && all.includes(neo.id), all);
};
await until("the new session polls", async () => (await neo.tool("cct", { action: "status" })).includes("\ndelivery: polling every 2 s, "), 15_000)
  .then(() => check("the new session polls", true), (error) => check("the new session polls", false, error.message));
await status("at once");
await surface.send(old, neo.id, "tok-2-end");
await until("a wake", () => woken.includes(2), 12_000).catch(() => {});
await window.settled();
same("a message starts one turn of its idle session", woken.join(), "2");
// Its sweep comes every 30 s and compares process numbers and start times. Whom it takes for gone is back some seconds later, and it
// deletes what it told the pool, but the number of that message is used up.
const number = () => sql(box.dir, "SELECT seq FROM sqlite_sequence WHERE name = 'messages'")[0].seq, last = number();
await sleep(31_000);
await status("after a sweep");
same("the same members", members(), everybody);
same("and nobody was gone in between", number(), last);
same("the message for the one that is away still waits", sql(box.dir, "SELECT COUNT(*) c FROM message_recipients WHERE peer_id = ? AND read_at IS NULL", away.id)[0].c, 1);

console.log("--- Forward again");
check("cct restart", (await cct(box, REPO, ["restart"])).code === 0);
const id = away.id;
await away.start();
check("the one that was away returns with its ID and its message", away.id === id && (await surface.check(away)).tokens.join() === "1");
same("the same members", members(), everybody);
await box.close();
finish();
