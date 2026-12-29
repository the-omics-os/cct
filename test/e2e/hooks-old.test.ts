// The new hooks for a running session of 0.2.x, whose server writes only pidmap and flag. The files come from the real old servers.
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { HOOKS } from "../../shared/hook-table.ts";
import { check, finish } from "../harness/check.ts";
import { Claude } from "../harness/claude-hooks.ts";
import { Codex } from "../harness/codex-host.ts";
import { REPO, sleep, until } from "../harness/env.ts";
import { hookRows } from "../harness/hooks.ts";
import { type Sandbox, sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";
import { exportRef } from "../harness/versions.ts";

async function talk(box: Sandbox, name: string, a: Claude | Codex, sender: Awaited<ReturnType<Sandbox["agent"]>>, round: number): Promise<void> {
  const send = async (body: string) => { const { ok, text } = await surface.send(sender, a.agent.id, body); if (!ok) throw new Error(text); };
  const refused = () => until("a refused call", async () => (await a.tool("Bash")).refused);
  await a.prompt("work");
  check(`${name}: silent without mail`, !(await a.tool("Bash")).refused);
  await send(`tok-${round}1-end`);
  const first = await refused();
  check(`${name}: a message refuses a call`, first.startsWith("CCT: 1 unread message(s) (DM:1). Call "), first);
  await sleep(2_500);   // The old server renews its flag every 2 s.
  check(`${name}: and only one`, !(await a.tool("Bash")).refused);
  check(`${name}: the check returns it`, (await a.tool("mcp__cct__cct_check_messages")).text!.includes(`tok-${round}1-end`));
  await a.tool("mcp__cct__cct_check_messages");   // Its cron job does this every minute; only then the old server counts new mail again.
  await send(`tok-${round}2-end`);
  const second = await refused();   // The flag has the same text as for the first message.
  check(`${name}: the next message refuses again`, second === first, second);
  check(`${name}: the check returns that too`, (await a.tool("mcp__cct__cct_check_messages")).text!.includes(`tok-${round}2-end`));
  await a.stop();
}

await Promise.all(["v0.2.4", "v0.2.10"].map(async (version) => {
  const old = exportRef(version), box = await sandbox({ broker: old });
  await box.startBroker();
  const sender = await box.agent("sender");
  /** `table`: the hook entries of 0.3.0, else those that the old installer wrote. Both run the new scripts. */
  const start = async (runtime: "claude" | "codex", key: string, table: boolean) => {
    const agent = box.prepare(key, { runtime }), rows = table ? [...HOOKS] : await hookRows(old);
    const session = runtime === "claude" ? new Claude(agent, rows, REPO) : new Codex(agent, rows, { dir: REPO });
    await agent.start();
    if (session instanceof Claude) await session.sessionStart("startup");
    return session;
  };
  const claude = await start("claude", "claude-1", false), codex = await start("codex", "0199aaaa-0000-7000-8000-00000000000a", false);
  check(`${version}: such a session has no state file`, !existsSync(join(box.dir, "sessions")));
  await Promise.all([talk(box, `${version} claude, old entries`, claude, sender, 1), talk(box, `${version} codex, old entries`, codex, sender, 2)]);

  for (const name of ["sessions", "fired"]) mkdirSync(join(box.dir, name), { mode: 0o700 });   // `cct install` of 0.3.0 while the old server runs
  const claude2 = await start("claude", "claude-2", true) as Claude, codex2 = await start("codex", "0199bbbb-0000-7000-8000-00000000000b", true);
  await Promise.all([talk(box, `${version} claude, new entries`, claude2, sender, 3), talk(box, `${version} codex, new entries`, codex2, sender, 4)]);
  await until("the waiter leaves", () => claude2.waiters === 0, 3_000).catch(() => {});
  check(`${version}: no waiter stays, and nothing woke the session`, claude2.waiters === 0 && !claude2.wakes.length && !readdirSync(join(box.dir, "sessions")).some((name) => name.endsWith(".fifo")));

  for (const a of [claude2, codex2]) await a.agent.tool("cct_check_messages");
  // Between two turns: Claude gets nothing in its prompt, as before; Codex gets the note.
  await surface.send(sender, claude2.agent.id, "tok-5-end");
  await surface.send(sender, codex2.agent.id, "tok-6-end");
  const { context } = await until("a note in the prompt", async () => { const answer = await codex2.prompt("x"); return answer.context ? answer : null; });
  check(`${version} codex: the next prompt gets a note`, context === "CCT: 1 unread message(s) (DM:1). Read them with mcp__cct__cct_check_messages first.", context);
  check(`${version} claude: the next prompt gets none`, !(await claude2.prompt("x")).context);
  check(`${version} claude: the first tool call is refused`, !!(await until("a refused call", async () => (await claude2.tool("Bash")).refused)));
  await box.close();
}));
finish();
