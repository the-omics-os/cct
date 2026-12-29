// Old versions run in the harness, old and new together, and the harness sees a known defect: the hook of 0.2.10 never spoke.
import { check, finish } from "../harness/check.ts";
import { claude } from "../harness/claude-hooks.ts";
import { until } from "../harness/env.ts";
import { sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";
import { exportRef } from "../harness/versions.ts";

const old = exportRef("v0.2.10");
const box = await sandbox({ broker: old });
await box.startBroker();
const a = await claude(box, "a"), now = await claude(box, "now", { repo: import.meta.dirname.replace(/\/test\/e2e$/, "") });
await surface.create(a.agent, "p");
await surface.join(now.agent, "p");
for (const ref of ["v0.2.4", "v0.2.5", "v0.2.8"]) {
  const agent = await box.agent(ref, { repo: exportRef(ref) });
  await surface.join(agent, "p");
  const sent = await surface.send(agent, "@p", "tok-1-end"), dm = await surface.send(now.agent, agent.id, "tok-2-end");
  const got = await surface.check(agent);
  check(`${ref}: sends to a pool and reads a direct message`, sent.ok && dm.ok && got.tokens.includes(2), sent.text + dm.text + got.text);
  await agent.host.quit();
}
for (const session of [a, now]) {
  const got = await surface.check(session.agent);
  check(`${session === a ? "v0.2.10" : "this version"}: got all three pool messages`, got.tokens.length === 3, got.text);
  await surface.check(session.agent);
}
await surface.send(now.agent, a.agent.id, "tok-3-end");
await surface.send(a.agent, now.agent.id, "tok-4-end");
await until("the hook of this version speaks", async () => (await now.tool("Bash")).refused);
check("the hook of 0.2.10 says nothing about the message that its server announced", !(await a.tool("Bash")).refused);
check("although the message is there", (await surface.check(a.agent)).tokens.includes(3));
await box.close();
finish();
