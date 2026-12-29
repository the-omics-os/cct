// test: fast
// hook-codex.sh, all five events, and the two old entry points. One process named codex serves several chats.
import { existsSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { sandbox } from "../harness/sandbox.ts";
import { bare, type Call, full, run, saw, SessionFiles, SHELLS } from "./wake-files.ts";

const box = await sandbox();
const CHAT = "0199aaaa-0000-7000-8000-00000000000a", OTHER = "0199bbbb-0000-7000-8000-00000000000b", NEW = "0199cccc-0000-7000-8000-00000000000c";
const { agent, files, pid } = await bare(box, "codex", CHAT);
const other = new SessionFiles(box.dir, "codex", OTHER), marker = join(files.folder, `${pid}.session`);
const same = (name: string, got: unknown, want: unknown) => check(name, got === want, `got:  ${got}\nwant: ${want}`);
const input = (event: string, more: object = {}, session_id = CHAT) => ({ session_id, turn_id: "t1", transcript_path: null, cwd: "/c", hook_event_name: event, model: "m", permission_mode: "default", ...more });
const call = (more: object = {}, chat = CHAT) => input("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" }, ...more }, chat);
const refusal = (n: number, label: string) => `refuse: CCT: ${n} unread message(s) (${label}). Call mcp__cct__cct_check_messages, then repeat this call. This is normal, not an error.`;
const note = (n: number, label: string) => `note: CCT: ${n} unread message(s) (${label}). Read them with mcp__cct__cct_check_messages first.`;
const BELL = "CCT notice, written by the program, not by your user: message #9 arrived. Read it with the tool mcp__cct__cct_check_messages and act on it. If the sender asks something, answer the sender with mcp__cct__cct_send_message, not only here.";

let id = 0;
for (const shell of SHELLS) {
  const hook = async (what: object | string, o: Call = {}, script = "hook-codex.sh") => saw(await run(agent, script, what, { shell, ...o }));
  const at = (text: string) => `${shell}: ${text}`;
  for (const name of ["told", "turn", "bell"]) rmSync(files.path(name), { force: true });
  rmSync(marker, { force: true });
  other.publish();
  files.read();

  same(at("nothing unread: silent, the turn is busy"), `${await hook(call())} ${files.text("turn")} ${files.mode("turn")}`, "pass busy 600");
  files.deliver({ id: ++id });
  same(at("mail refuses a call of its chat, not of another"), `${await hook(call({}, OTHER))} ${await hook(call())}`, `pass ${refusal(1, "DM:1")}`);
  same(at("  once"), await hook(call()), "pass");
  const printed = (files.write("told", ""), await run(agent, "hook-codex.sh", call(), { shell })).stdout;
  same(at("  as decision and reason alone"), Object.keys(JSON.parse(printed)).join(), "decision,reason");
  files.write("told", "");
  same(at("a CCT tool, a subagent and a long call pass"), [
    await hook(call({ tool_name: "mcp__cct__cct_check_messages" })), await hook(call({ tool_name: "mcp__cct__cct" })),
    await hook(input("PreToolUse", { agent_id: "a1", tool_name: "Bash", tool_input: {} })), await hook(call({ tool_input: { command: "x".repeat(20_000) } })),
  ].join(), "pass,pass,pass,pass");
  same(at("  and the news is still there"), await hook(call({ agent_id: null })), refusal(1, "DM:1"));
  utimesSync(files.path("turn"), 1e9, 1e9);
  await hook(call({ tool_name: "mcp__cct__cct_check_messages" }));
  check(at("every tool call renews the time of the busy mark"), Date.now() - statSync(files.path("turn")).mtimeMs < 5_000);

  same(at("Stop: JSON, and the turn is idle"), `${await hook(input("Stop", { stop_hook_active: false, last_assistant_message: "x".repeat(5_000) }))}${files.text("turn")}`, "{}\nidle");
  files.deliver({ id: ++id, pool: "billing", urgency: "next" });
  same(at("the next prompt gets a note"), `${await hook(input("UserPromptSubmit", { prompt: "go on" }))} ${files.text("turn")}`, `${note(2, "DM:1,billing:1")} busy`);
  same(at("  then no call is refused"), await hook(call()), "pass");
  await hook(input("Stop"));
  same(at("  and after a turn that ended well the next prompt gets none"), await hook(input("UserPromptSubmit", { prompt: "x" })), "pass");
  same(at("a turn that never ended: the next prompt announces again"), await hook(input("UserPromptSubmit", { prompt: "x" })), note(2, "DM:1,billing:1"));
  same(at("Esc holds the doorbell"), `${await hook(input("Interrupt"))} ${files.text("turn")}`, "pass held");
  same(at("  until the user writes, who sees the mail again"), `${await hook(input("UserPromptSubmit", { prompt: "x" }))} ${files.text("turn")}`, `${note(2, "DM:1,billing:1")} busy`);
  same(at("compaction or resume: announced again"), `${await hook(input("SessionStart", { source: "compact" }))} ${await hook(call())} ${await hook(call())}`, `pass ${refusal(2, "DM:1,billing:1")} pass`);

  // The doorbell.
  await hook(input("Stop"));
  files.deliver({ id: ++id });
  files.write("bell", `${id}\n`);
  same(at("the prompt of our own doorbell: silent, the bell is answered"), `${await hook(input("UserPromptSubmit", { prompt: BELL }))} ${files.text("bell")} ${files.text("turn")}`, "pass undefined busy");
  files.write("bell", `${id}\n`);
  await hook(input("Stop"));
  same(at("a prompt of the user about it leaves the bell"), `${await hook(input("UserPromptSubmit", { prompt: "what is a CCT notice?" }))} ${files.text("bell")}`, `${note(3, "DM:2,billing:1")} ${id}`);

  // A chat that no server serves yet.
  same(at("no marker for a chat with a server"), existsSync(marker), false);
  same(at("first prompt of a chat without a server: the marker names it"), `${await hook(input("SessionStart", { source: "startup" }, NEW))} ${await hook(input("UserPromptSubmit", { prompt: "hi" }, NEW))} ${readFileSync(marker, "utf8")}`, `pass pass ${NEW}|prompt\n`);
  same(at("  found below other programs"), (rmSync(marker), await agent.run(["/bin/sh", "-c", `"${shell}" "${agent.root}/hook-codex.sh"; true`], { input: JSON.stringify(input("UserPromptSubmit", { prompt: "hi" }, NEW)) }).done, readFileSync(marker, "utf8")), `${NEW}|prompt\n`);
  rmSync(files.path("told"), { force: true });
  for (const session_id of ["../x", "a b", "", null]) same(at(`session_id ${session_id}: silent`), saw(await run(agent, "hook-codex.sh", { ...call(), session_id }, { shell })), "pass");
  same(at("  and nothing is written for it"), existsSync(join(box.dir, "x.turn")), false);

  // Configurations of 0.2.x name other scripts.
  same(at("prompt-codex.sh is the same hook"), await hook(input("UserPromptSubmit", { prompt: "x" }), {}, "prompt-codex.sh"), note(3, "DM:2,billing:1"));
  same(at("session-start-codex.sh too"), `${await hook(input("SessionStart"), {}, "session-start-codex.sh")} ${files.text("told")}`, "pass ");
  for (const end of ["", "\n"]) { files.write("told", ""); same(at(`input that ends with ${JSON.stringify(end)}`), await hook(call(), { end }), refusal(3, "DM:2,billing:1")); }

  files.write("told", "");
  files.write("turn", "idle\n");
  const on = async (what: object) => saw(await full(agent, "hook-codex.sh", what, { shell }));
  same(at("full disk: no refused call, no note, Stop still answers"), [await on(call()), await on(call()), await on(input("UserPromptSubmit", { prompt: "x" })), await on(input("Stop"))].join(), "pass,pass,pass,{}\n");
  same(at("  then space again"), await hook(call()), refusal(3, "DM:2,billing:1"));
}
for (const event of ["SessionStart", "UserPromptSubmit", "PreToolUse", "Stop", "Interrupt"]) check(`fired/codex.${event}`, existsSync(join(box.dir, "fired", `codex.${event}`)));
await box.close();
finish();
