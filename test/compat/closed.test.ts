// test: cases v0.2.4; v0.2.10
// M18: sessions that were closed before the swap, among them the last member of a pool, and are resumed after it, some still as old
// versions and some updated: same ID, pools and unread mail. Until they return nobody can take the name of their pool.
import { check, finish } from "../harness/check.ts";
import { codex } from "../harness/codex-host.ts";
import { type Agent, sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";
import { exportRef } from "../harness/versions.ts";
import { cct, REPO, same, whoami } from "./helpers.ts";

const OLD = exportRef(process.argv[2] ?? "v0.2.10"), CHAT = "0199aaaa-0000-7000-8000-00000000000c";
const box = await sandbox({ broker: OLD, server: OLD });
await box.startBroker();
const lead = await box.agent("lead");
const members = ["stays-old", "updated", "alone-old", "alone-updated"];
const sessions: Record<string, Agent> = {};
for (const key of members) sessions[key] = await box.agent(key);
const chat = await box.agent(CHAT, { runtime: "codex" });
await surface.create(lead, "team");
for (const agent of [sessions["stays-old"], sessions.updated, chat]) await surface.join(agent, "team");
await surface.create(sessions["alone-old"], "solo-old");
await surface.create(sessions["alone-updated"], "solo-updated");
const before: Record<string, { id: string }> = {};
for (const [key, agent] of [...Object.entries(sessions), [CHAT, chat] as const]) {
  before[key] = await whoami(agent);
  await surface.check(agent);
  await surface.send(lead, agent.id, `tok-${Object.keys(before).length}-end`);
}
const token = (key: string) => Object.keys(before).indexOf(key) + 1;
for (const agent of [...Object.values(sessions), chat]) { await agent.stop(); await agent.host.quit(); }
const poolNames = async () => (await lead.tool("cct_list_pools")) as string;
check("the old broker has ended the pools of those that were alone", !(await poolNames()).includes("solo-"), await poolNames());

check("cct restart", (await cct(box, REPO, ["restart"])).code === 0);
const taken = await lead.tool("cct_create_pool", { name: "solo-old" });
check("nobody takes the name before the member returns", /already exists|exists/i.test(taken), taken);

const checkReturn = async (key: string, agent: Agent, pool: string) => {
  same(`${key}: the same ID`, await agent.identify(), before[key].id);
  const got = await surface.check(agent);
  check(`${key}: the unread message`, got.tokens.includes(token(key)), got.text);
  const sent = await surface.send(agent, `@${pool}`, "tok-20-end");
  check(`${key}: a member of @${pool}`, pool.startsWith("solo") ? !/not a member|not found|ended|archived/i.test(sent.text) : sent.ok, sent.text);
};
await checkReturn("stays-old", await box.agent("stays-old"), "team");
await checkReturn("alone-old", await box.agent("alone-old"), "solo-old");
await checkReturn("updated", await box.agent("updated", { repo: REPO }), "team");
await checkReturn("alone-updated", await box.agent("alone-updated", { repo: REPO }), "solo-updated");
const resumed = await codex(box, CHAT, { repo: REPO });
await resumed.prompt("work");
await checkReturn(CHAT, resumed.agent, "team");
await box.close();
finish();
