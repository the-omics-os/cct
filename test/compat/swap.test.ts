// test: cases v0.2.4 v0.2.4 0; v0.2.4 v0.2.4 2; v0.2.10 v0.2.10 0; v0.2.10 v0.2.10 2; v0.2.10 v0.2.10 20; v0.2.8 v0.2.8 0; 018b41a v0.2.4 0
// M4 and M12: the broker under running sessions of an old version is replaced, without a gap (`cct restart`) or with one of some
// seconds, and tools are called meanwhile. No session ends, and IDs, names, pools and unread mail stay. Arguments: server, broker, gap.
import { check, finish } from "../harness/check.ts";
import { sleep } from "../harness/env.ts";
import { sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";
import { exportRef } from "../harness/versions.ts";
import { VERSION } from "../../shared/version.ts";
import { cct, REPO, same, whoami } from "./helpers.ts";

const [REF = "v0.2.10", BROKER = REF, GAP = "0"] = process.argv.slice(2);
const box = await sandbox({ broker: exportRef(BROKER), server: exportRef(REF) });
await box.startBroker();

const lead = await box.agent("lead"), dev = await box.agent("dev"), mate = await box.agent("mate");
const all = [lead, dev, mate], before = await Promise.all(all.map(whoami));
await surface.create(lead, "team");
for (const agent of [dev, mate]) await surface.join(agent, "team");
for (const agent of all) await surface.check(agent);
await surface.send(lead, dev.id, "tok-1-end");

const during: string[] = [];
let swapping = true;
const calls = (async () => {
  while (swapping) {
    during.push(await mate.tool("cct_list_peers"), (await surface.send(lead, mate.id, "tok-9-end")).text);
    await sleep(200);
  }
})();
if (GAP === "0") {
  const swap = await cct(box, REPO, ["restart"]);
  check("cct restart replaces the old broker", swap.code === 0 && /^Broker 0\.2\.x \(PID \d+\) stopped\. Broker started \([\d.]+, port \d+\)\. No answer for \d+ ms\.$/m.test(swap.all) && swap.all.includes(`started (${VERSION},`), swap.all);
} else {
  const stop = await cct(box, REPO, ["kill"]);
  await sleep(Number(GAP) * 1000);
  const start = await cct(box, REPO, ["start"]);
  check(`cct kill, ${GAP} s, cct start`, stop.code === 0 && start.code === 0 && start.all.includes(`Broker started (${VERSION}`), stop.all + start.all);
}
swapping = false;
await calls;
if (GAP !== "0") check("calls in the gap answer with an error text, not with silence", during.some((text) => /fetch failed|ECONNREFUSED|not running|Error|Failed/i.test(text)), during.slice(0, 4).join("\n"));

const health = (await box.post("/health", {}, { method: "GET" })).data;
same("the new broker holds the port", health.protocol, 2);
await sleep(16_000);   // One heartbeat of every old server: an answer that it takes for a loss would end it now.
check("no old session ended", all.every((agent) => agent.alive));
same("IDs and names stay", JSON.stringify(await Promise.all(all.map(whoami))), JSON.stringify(before));
const members = (await lead.tool("cct_list_pools")).split("\n").find((line) => line.startsWith("- team:")) ?? "";
check("the pool keeps its members", before.every(({ name }) => members.includes(name)), members);
const waiting = await surface.check(dev);
check("the unread message is delivered", waiting.tokens.includes(1), waiting.text);
await surface.check(mate);
const sent = await surface.send(dev, "@team", "tok-2-end");
check("sending works again", sent.ok, sent.text);
const arrived = [await surface.check(lead), await surface.check(mate)];
check("  and arrives", arrived.every((got) => got.tokens.includes(2)), arrived.map((got) => got.text).join("\n---\n"));
await box.close();
finish();
