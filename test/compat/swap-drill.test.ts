// test: cases v0.2.4 a; v0.2.4 b; v0.2.10 a; v0.2.10 b
// 20 warm swaps in all, while old sessions start at random times: the new broker holds the port every time, and the median time
// without an answer stays under 150 ms. A session of 0.2.x that starts in the gap may end, for it does not try again.
import { check, finish } from "../harness/check.ts";
import { sleep } from "../harness/env.ts";
import { sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";
import { exportRef } from "../harness/versions.ts";
import { cct, REPO } from "./helpers.ts";

const OLD = exportRef(process.argv[2] ?? "v0.2.10"), SWAPS = 5;
const box = await sandbox({ broker: OLD, server: OLD });
await box.startBroker();
const steady = await box.agent("steady");
const outages: number[] = [], holders: unknown[] = [], report: string[] = [];
let started = 0, ended = 0;

for (let i = 0; i < SWAPS; i++) {
  const late = box.prepare(`late-${i}`, { identify: false });
  await late.startHost();
  const [swap] = await Promise.all([
    cct(box, REPO, ["restart"]),
    sleep(Math.random() * 900).then(() => late.start()).then(async () => { started++; await late.identify(); }).catch(() => { ended++; }),
  ]);
  outages.push(Number(/No answer for (\d+) ms/.exec(swap.all)?.[1] ?? NaN));
  holders.push((await box.post("/health", {}, { method: "GET" })).data.protocol);
  report.push(swap.all.trim());
  await late.stop().catch(() => {});
  await box.stopBroker();
  await box.startBroker({ repo: OLD });
}
check(`the new broker holds the port after all ${SWAPS} swaps`, holders.every((protocol) => protocol === 2), `${holders}\n${report.join("\n")}`);
const median = [...outages].sort((a, b) => a - b)[Math.floor(SWAPS / 2)];
check("median time without an answer under 150 ms", median < 150, `${outages}`);
console.log(`     outages ${outages.join(", ")} ms; ${started} sessions started during a swap, ${ended} ended`);
check("the session that was there all the time lives on", steady.alive && (await surface.check(steady)).text !== "");
await box.close();
finish();
