// Everything CCT adds to a conversation costs tokens and stays in it (K5). So each text comes once per new state, however often the hooks
// run, and in the same bytes for the same state.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { type Claude, claude } from "../harness/claude-hooks.ts";
import { REPO, sleep, until } from "../harness/env.ts";
import { sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";
import { exportRef } from "../harness/versions.ts";

const same = (name: string, got: unknown, want: unknown) => check(name, got === want, `got:  ${got}\nwant: ${want}`);
const box = await sandbox();
await box.startBroker();
writeFileSync(join(box.dir, "install.json"), JSON.stringify({ runtimes: { claude: { stop_in: [join(box.env.HOME, ".claude/settings.json")] } } }));
const sender = await box.agent("sender");
const start = async (key: string) => { const a = await claude(box, key, { env: { CCT_WAIT_TICK: "1" } }); a.onWake = async () => {}; return a; };
/** What the hooks said in some turns, one entry per text. */
async function turns(a: Claude, count: number): Promise<string[]> {
  const said: string[] = [];
  for (let i = 0; i < count; i++) {
    said.push((await a.prompt("work")).context ?? "");
    const { refused, lines } = await a.tool("Bash");
    said.push(refused ?? "", ...lines, (await a.tool("Read")).refused ?? "");
    await a.stop();
  }
  return said.filter(Boolean);
}

const a = await start("a"), b = await start("b");
const quiet = [...await turns(a, 20), ...await turns(b, 1)];
same("no mail: 20 prompts, calls and stops add nothing", quiet.length + a.wakes.length, 0);

const first = await Promise.all([a, b].map(async (session) => {
  await session.prompt("work");
  await surface.send(sender, session.agent.id, "tok-1-end");
  let refused: string | undefined;
  await until("announced", async () => (refused = (await session.tool("Bash")).refused), 5_000);
  await session.stop();
  return refused;
}));
same("the same state, the same bytes in two sessions", first[0], first[1]);
same("one unread message: 20 more prompts, calls and stops add nothing", (await turns(a, 20)).join("\n"), "");
await sleep(1_500);
same("  and start no turn", a.wakes.length, 0);

const texts = new Set<string>();
for (let i = 0; i < 20; i++) texts.add((await a.agent.tool("cct_check_messages")).replace(/, \d+s ago/, ""));
same("20 checks: the message once, then one line that never changes", texts.size, 2);
await a.agent.host.quit();
await b.agent.host.quit();
await box.close();

console.log("--- A session that had a cron job of 0.2.x");
{
  const OLD = exportRef("v0.2.10"), late = await sandbox({ broker: OLD, server: OLD });
  await late.startBroker();
  const before = await late.agent("c");
  await before.host.quit();
  await late.stopBroker();
  await late.startBroker({ repo: REPO });
  for (const name of ["sessions", "fired"]) mkdirSync(join(late.dir, name), { recursive: true, mode: 0o700 });   // as the installer does
  const c = await claude(late, "c", { repo: REPO, source: "resume", env: { CCT_WAIT_TICK: "1" } });
  same("the same identity", c.agent.id, before.id);
  const line = "CCT 0.3 needs no cron. If a cron job calls cct_check_messages, delete it (CronList, CronDelete).", checks: string[] = [];
  const ask = async () => { checks.push(await c.agent.tool("cct_check_messages")); };
  await until("the waiter of the resumed session runs", () => c.waiters === 1);
  await sleep(300);
  for (let i = 0; i < 20; i++) await ask();
  same("the line about cron comes once, at the end of a check", checks.filter((text) => text.endsWith(`\n${line}`)).length, 1);
  check("  the first one", checks[0].endsWith(line));
  await c.agent.host.quit();
  await late.close();
}
finish();
