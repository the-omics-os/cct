// test: fast
// Every simulated program with the real broker, server and hooks or extension: a message reaches a busy session, and the next
// prompt, once and with its text. Each silent check has a speaking one on the same session.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { claude } from "../harness/claude-hooks.ts";
import { codex } from "../harness/codex-host.ts";
import { until } from "../harness/env.ts";
import { grok } from "../harness/grok-host.ts";
import { os } from "../harness/os-host.ts";
import { sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";

const box = await sandbox();
await box.startBroker();
const sender = await box.agent("sender");
let n = 0;
const send = async (to: string) => { const body = `tok-${++n}-end`; const { ok, text } = await surface.send(sender, to, body); if (!ok) throw new Error(text); return n; };
const refusal = /1 unread message\(s\)/;

{
  const a = await claude(box, "claude-1");
  await a.prompt("work");
  check("claude, busy: silent without mail", !(await a.tool("Bash")).refused);
  const sent = await send(a.agent.id);
  const { refused } = await until("the hook refuses a call", async () => { const call = await a.tool("Bash"); return call.refused ? call : null; });
  check("claude, busy: the hook refuses a call and names the count", refusal.test(refused!), refused);
  const { text } = await a.tool("mcp__cct__cct_check_messages");
  check("claude: the check returns the message", text!.includes(`tok-${sent}-end`), text);
  check("claude: silent again after the check", !(await a.tool("Bash")).refused);
  await a.stop();
  await a.agent.host.quit();
}
{
  const a = await codex(box, "01a2b54a-2cab-7bc2-8e7f-89a64d6febb4");
  await a.prompt("work");
  check("codex, busy: silent without mail", !(await a.tool("shell")).refused);
  let sent = await send(a.agent.id);
  const { refused } = await until("the hook refuses a call", async () => { const call = await a.tool("shell"); return call.refused ? call : null; });
  check("codex, busy: the hook refuses a call and names the count", refusal.test(refused!), refused);
  check("codex: the check returns the message", (await a.tool("mcp__cct__cct_check_messages")).text!.includes(`tok-${sent}-end`));
  await a.stop();
  sent = await send(a.agent.id);
  const { context } = await until("the prompt carries a note", async () => { const answer = await a.prompt("go on"); return refusal.test(answer.context ?? "") ? answer : null; });
  check("codex, next prompt: the note names the check tool", /cct_check_messages/.test(context!), context);
  check("codex: the check returns the second message", (await a.tool("mcp__cct__cct_check_messages")).text!.includes(`tok-${sent}-end`));
  await a.agent.host.quit();
}
{
  const a = await grok(box, "grok-1");
  a.startMonitor();
  await a.prompt("work");
  await until("the monitor is known", async () => !(await a.tool("run_terminal_command")).context);
  check("grok, busy: silent without mail", !(await a.tool("run_terminal_command")).context);
  // A message is announced once. The monitor collects for a second, so hooks that run in that second come first.
  const told = () => until("the session has the message", () => Number(readFileSync(join(box.dir, "sessions", `${a.agent.host.pid}.${a.agent.serverPid}.state`), "utf8").split("|")[4]) > 0);
  let sent = await send(a.agent.id);
  await told();
  check("grok, busy: the hook adds one note", refusal.test((await a.tool("run_terminal_command")).context ?? "") && !(await a.tool("run_terminal_command")).context);
  check("grok: the check returns the message", (await a.tool("cct__cct_check_messages")).text!.includes(`tok-${sent}-end`));
  sent = await send(a.agent.id);
  await told();
  const held = await a.stop();
  check("grok: the end of the turn is held once", refusal.test(held.refused ?? ""), held.refused);
  check("grok: the check returns the second message", (await a.tool("cct__cct_check_messages")).text!.includes(`tok-${sent}-end`));
  check("grok: then the turn ends", !(await a.stop()).refused);
  let woken = "";
  a.onWake = async () => { woken = (await a.tool("cct__cct_check_messages")).text!; };
  sent = await send(a.agent.id);
  await until("the monitor starts a turn", () => a.wakes.length === 1);
  await a.settled();
  check("grok, idle: the monitor wakes it and the check returns the message", woken.includes(`tok-${sent}-end`), woken);
  await a.agent.host.quit();
}
{
  const a = await os(box, "os-session-1");
  await until("the footer shows the peer", () => a.footer.includes(a.agent.id) || /os-/.test(a.footer));
  check("os, idle: no run without mail", a.requests.length === 0);
  let sent = await send(a.agent.id);
  await until("a run with the message", () => a.requests.length === 1);
  check("os, idle: the message starts one run and stands in its context", a.requests[0].trigger === "extension" && a.requests[0].text.includes(`tok-${sent}-end`), a.requests[0].text);
  await until("the run ends and the message counts as read", () => a.settledRuns === 1 && !/DM/.test(a.footer));
  a.model({ stopReason: "stop", hold: true });
  a.prompt("work");
  await until("the user's run", () => a.requests.length === 2);
  sent = await send(a.agent.id);
  await until("the message is offered to the extension", () => /DM/.test(a.footer));
  a.release();
  await until("the run ends", () => a.settledRuns === 2);
  check("os, busy: the running session gets the message at its next boundary", a.requests.length === 3 && a.requests[2].trigger === "user" && a.requests[2].text.includes(`tok-${sent}-end`), JSON.stringify(a.requests.at(-1)));
  await until("the broker has it as read", async () => (await box.post("/message/unread-count", { peer_id: a.agent.id })).data?.total === 0);
  check("os: the receipt reached the broker", true);
}
await box.close();
finish();
