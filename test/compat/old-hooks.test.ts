// test: cases v0.2.10; 018b41a
// The hook scripts of an old version, as they stay installed until `cct install`, with the files of a new server. The Claude hook of
// 0.2.10 never spoke, because its server wrote no final newline; now it refuses every call until the inbox is read, as it was meant to.
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { Claude } from "../harness/claude-hooks.ts";
import { Codex } from "../harness/codex-host.ts";
import { until } from "../harness/env.ts";
import { hookRows } from "../harness/hooks.ts";
import { sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";
import { exportRef } from "../harness/versions.ts";
import { REPO } from "./helpers.ts";

const OLD = exportRef(process.argv[2] ?? "v0.2.10"), rows = await hookRows(OLD);
const box = await sandbox();
await box.startBroker({ repo: OLD });
// 0.2.x takes any name for a pool.
const before = await box.agent("before", { repo: OLD }), NAME = `a "quoted", name|1`;
await surface.create(before, NAME);
await box.stopBroker();
await box.startBroker({ repo: REPO });

const reasonOf = (text: string): string => { try { return JSON.parse(text).reason; } catch { return ""; } };

// close() fails if a hook prints something that is no JSON, writes to stderr or ends with another code than 0.
for (const session of [new Claude(box.prepare("window"), rows, OLD), new Codex(box.prepare("0199cccc-0000-7000-8000-00000000000d", { runtime: "codex" }), rows, { dir: OLD })]) {
  const { agent } = session, name = agent.runtime;
  await agent.start();
  await session.prompt("work");
  check(`${name}: silent without mail`, !(await session.tool("Bash")).refused);
  await surface.send(before, agent.id, "tok-1-end");
  const refused = await until("a refused call", async () => (await session.tool("Bash")).refused, 8_000).catch((error) => error.message);
  check(`${name}: a message refuses a call`, /^CCT: 1 unread message\(s\) in DM:1\. Call (mcp__cct__)?cct_check_messages to read them\./.test(refused), refused);
  check(`${name}: and the next one, until it is read`, (await session.tool("Bash")).refused === refused);
  check(`${name}: a CCT tool passes and returns it`, (await session.tool("mcp__cct__cct_check_messages")).text!.includes("tok-1-end"));
  check(`${name}: then calls pass again`, !(await session.tool("Bash")).refused);
  await surface.join(agent, NAME);
  await surface.send(before, `@${NAME}`, "tok-2-end");
  const script = join(OLD, name === "claude" ? "hook.sh" : "hook-codex.sh"), call = `${JSON.stringify({ session_id: agent.key, tool_name: "Bash" })}\n`;
  const said = await until("a refusal", async () => (await agent.hook(script, call)).stdout, 8_000).catch((error) => error.message);
  // Such a name breaks the JSON of the old hook, so the flag file holds the ID of the pool.
  check(`${name}: valid JSON for any name of a pool`, / in [0-9a-f]{8}:1\./.test(reasonOf(said)), said);
}
await box.close();
finish();
