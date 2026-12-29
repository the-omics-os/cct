// What stands in front of a conversation decides whether the prompt cache of a session is hit: tool list, instructions and hook commands.
// They are the same bytes for every session of a kind, and never change while it runs. A change costs each resumed session its cache
// once, so it is noted in a golden file and in the changelog:
//
//   node --import tsx test/cache/surface.test.ts --write
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOOKS } from "../../shared/hook-table.ts";
import { check, finish } from "../harness/check.ts";
import { claude } from "../harness/claude-hooks.ts";
import { REPO, until } from "../harness/env.ts";
import { hookCommand } from "../harness/hooks.ts";
import { type Agent, type AgentOptions, sandbox, type Sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";

const FIXTURES = join(REPO, "test/fixtures/surface");
/** Kinds of sessions: how they are started, and the largest size of tools and instructions together. */
const KINDS: Record<string, { o: AgentOptions; wake?: boolean; limit: number }> = {
  "claude": { o: { runtime: "claude" }, wake: true, limit: 3_200 },
  "claude-without-wake": { o: { runtime: "claude" }, limit: 3_200 },
  "codex": { o: { runtime: "codex" }, limit: 3_200 },
  "grok": { o: { runtime: "grok" }, limit: 3_200 },
  "os": { o: { runtime: "os" }, limit: 2_700 },
};
const bytes = (a: Agent) => JSON.stringify([a.instructions, a.tools]);
/** The command of the grok monitor names the folder of the package, or its link in CCT_DIR. */
const plain = (text: string) => text.replaceAll(REPO, "<dir>");

/** `cct install` has written the wake hook into the user's settings. */
function install(box: Sandbox): void {
  writeFileSync(join(box.dir, "install.json"), JSON.stringify({ runtimes: { claude: { stop_in: [join(box.env.HOME, ".claude/settings.json")] } } }));
}
const first = await sandbox(), second = await sandbox();   // two users, folders, brokers and ports
for (const box of [first, second]) { await box.startBroker(); }

console.log("--- The same for every session of a kind, known, and small");
for (const [name, { o, wake, limit }] of Object.entries(KINDS)) {
  if (wake) for (const box of [first, second]) install(box);
  else for (const box of [first, second]) writeFileSync(join(box.dir, "install.json"), "{}");
  const one = await first.agent(`${name}-1`, o), two = await second.agent(`${name}-2`, { ...o, env: { ...o.env, CCT_PEER_NAME: "another-name", TZ: "Asia/Tokyo" } });
  check(`${name}: two identities, folders and brokers, the same bytes`, bytes(one) === bytes(two));
  check(`${name}: no ID, name, folder or address in it`, ![one.id, first.root, first.env.CCT_PORT, "another-name"].some((text) => bytes(one).includes(text) || bytes(two).includes(text)));

  const golden = join(FIXTURES, `${name}.json`), hooks = HOOKS.filter(({ runtime }) => runtime === one.runtime);
  const text = `${JSON.stringify({ instructions: plain(one.instructions).split("\n"), tools: one.tools, hooks: hooks.map((row) => ({ ...row, command: hookCommand(row, "<dir>") })) }, null, 2)}\n`;
  if (process.argv[2] === "--write") { mkdirSync(FIXTURES, { recursive: true }); writeFileSync(golden, text); }
  check(`${name}: as in ${golden.slice(REPO.length + 1)}`, existsSync(golden) && readFileSync(golden, "utf8") === text, "If the change is wanted, write the file again and add a line to CHANGELOG.md: every resumed session misses its prompt cache once.");

  const size = Buffer.byteLength(plain(one.instructions)) + Buffer.byteLength(JSON.stringify(one.tools));
  check(`${name}: ${size} bytes, at most ${limit}`, size <= limit);
  check(`${name}: instructions under 2,048 characters, the first 512 end after a whole line`, one.instructions.length < 2_048 && one.instructions.lastIndexOf("\n", 512) > 200);
  await one.stop();
  await two.stop();
}
{
  // The first text a session gets for the new version has to be announced to people.
  const git = (...args: string[]) => execFileSync("git", ["-C", REPO, ...args], { encoding: "utf8" });
  const { version } = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")), tag = git("describe", "--tags", "--abbrev=0", "--match", "v*").trim();
  const section = readFileSync(join(REPO, "CHANGELOG.md"), "utf8").split(/^## /m).find((part) => part.startsWith(version)) ?? "";
  const changed = git("diff", "--name-only", tag, "--", FIXTURES).trim() || git("ls-files", "--others", FIXTURES).trim();
  check(`the changelog names a change since ${tag}`, tag === `v${version}` || !changed || /prompt[- ]cache/i.test(section), changed);
}

console.log("--- It stays the same while the session lives");
{
  for (const box of [first]) install(box);
  const a = await claude(first, "life", { env: { CCT_WAIT_TICK: "1" } }), b = await first.agent("other"), { agent } = a, before = bytes(agent);
  const again = async () => JSON.stringify([agent.instructions, (await agent.rpc("tools/list")).tools]);
  const same = async (after: string) => check(after, await again() === before);
  await surface.send(b, agent.id, "tok-1-end");
  await same("after a new message");
  await surface.create(b, "team");
  await surface.join(agent, "team");
  await same("after a change of membership");
  await first.stopBroker("SIGKILL");
  await first.startBroker();
  await until("connected again", async () => (await surface.send(b, agent.id, "tok-2-end")).ok);
  await same("after a restart of the broker");
  await a.sessionStart("clear");
  await until("the new key is used", async () => (await agent.identify()) === agent.id);
  await same("after /clear");
  const other = b.key;
  await b.stop();
  await a.sessionStart("clear", other);
  await until("the other identity", async () => (await agent.identify()) === b.id, 12_000);
  await same("after a key that belongs to another peer");
  check("the program is never told to read the list again", !agent.notices.some(({ method }) => method === "notifications/tools/list_changed"));
  await agent.stop();
  await agent.start();
  check("after the server was started again", bytes(agent) === before);
}
await first.close();
await second.close();
finish();
