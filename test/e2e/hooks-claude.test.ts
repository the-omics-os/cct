// test: fast
// hook.sh: PreToolUse, UserPromptSubmit and Interrupt of Claude Code, as children of a host process named claude.
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { sandbox } from "../harness/sandbox.ts";
import { bare, type Call, full, run, saw, SHELLS } from "./wake-files.ts";

const box = await sandbox();
const { agent, files, pid } = await bare(box, "claude", "session-1");
const same = (name: string, got: unknown, want: unknown) => check(name, got === want, `got:  ${got}\nwant: ${want}`);
// The fields that Claude Code 2.1.358 sends, in its order.
const input = (event: string, more: object = {}) => ({ session_id: "s1", transcript_path: "/t#5/x.jsonl", cwd: "/c #9/\"tool_name\"", prompt_id: "p1", permission_mode: "auto", effort: { level: "medium" }, hook_event_name: event, ...more });
const call = (more: object = {}) => input("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_1", ...more });
const refusal = (n: number, label: string) => `refuse: CCT: ${n} unread message(s) (${label}). Call cct_check_messages, then repeat this call. This is normal, not an error.`;
const note = (n: number, label: string) => `note: CCT: ${n} unread message(s) (${label}). Read them with cct_check_messages first.`;

let id = 0;
for (const shell of SHELLS) {
  const hook = async (what: object | string, o: Call = {}) => saw(await run(agent, "hook.sh", what, { shell, ...o }));
  const at = (text: string) => `${shell}: ${text}`;
  files.write("told", "");
  files.read();

  same(at("nothing unread: silent"), await hook(call()), "pass");
  files.deliver({ id: ++id }, { id: ++id, pool: "billing" });
  same(at("mail refuses a call, with count and sources"), await hook(call()), refusal(2, "DM:1,billing:1"));
  same(at("  noted before it was said, readable by the user alone"), `${files.text("told")} ${files.mode("told")}`, `${id} 600`);
  same(at("  a message refuses only one call"), await hook(call()), "pass");
  files.deliver({ id: ++id, pool: "billing", urgency: "next" });
  same(at("a newer one refuses again, also with urgency next"), await hook(call()), refusal(3, "DM:1,billing:2"));

  for (const tool_name of ["ToolSearch", "mcp__cct__cct_check_messages", "mcp__cct__cct_send_message", "mcp__cct__cct"]) {
    files.write("told", "");
    same(at(`${tool_name} is never refused and leaves the news`), `${await hook(call({ tool_name }))} ${files.text("told")}`, "pass ");
  }
  same(at("a subagent is not refused"), await hook(input("PreToolUse", { agent_id: "a1", agent_type: "Explore", tool_name: "Bash", tool_input: {} })), "pass");
  same(at("a call of 20 KB passes"), await hook(call({ tool_input: { command: "x".repeat(20_000) } })), "pass");
  same(at("  and the next short one is refused"), await hook(input("PreToolUse", { agent_id: null, tool_name: "Bash", tool_input: {} })), refusal(3, "DM:1,billing:2"));
  const long = JSON.stringify(call({ tool_input: { command: "" } }));
  for (const [size, want] of [[2_047, refusal(3, "DM:1,billing:2")], [2_048, "pass"]] as const) {
    files.write("told", "");
    same(at(`input of ${size} characters`), await hook(long.replace('"command":""', `"command":"${"x".repeat(size - long.length)}"`), {}), want);
  }

  // Bash 3.2 reads 2,048 bytes, not characters. If the rest of the input counted as nothing, Claude Code would write into a closed pipe.
  files.write("told", "");
  same(at("2,048 bytes in fewer characters are a long call too"), await hook(call({ tool_input: { command: "ü".repeat(1_100) } }), { env: { LC_ALL: "C.UTF-8" } }), "pass");
  same(at("  a short one is refused as ever"), await hook(call({ tool_input: { command: "ü".repeat(100) } }), { env: { LC_ALL: "C.UTF-8" } }), refusal(3, "DM:1,billing:2"));

  for (const [name, text] of [["no final newline", JSON.stringify(call())], ["over several lines", JSON.stringify(call({ tool_input: { tool_name: "mcp__cct__cct" } }), null, 2) + "\n"]]) {
    files.write("told", "");
    same(at(`input with ${name}`), await hook(text), refusal(3, "DM:1,billing:2"));
  }
  for (const text of ["", "\n", "not json", "{}", "[1", JSON.stringify(input("PostToolUse", { tool_name: "Bash" }))]) same(at(`input ${JSON.stringify(text.slice(0, 20))}`), await hook(text), "pass");

  // The state file: which one counts, and what it may hold.
  files.write("told", "");
  const line = files.line();
  files.publish(line);
  same(at("state file without a final newline"), await hook(call()), refusal(3, "DM:1,billing:2"));
  files.write("told", "");
  files.publish("1|claude|abcd1234|7|1|7|1|DM:1\n");
  same(at("state file with 8 fields"), await hook(call()), refusal(1, "DM:1"));
  files.write("told", "");
  const evil = `1|claude|abcd1234|${id}|1|${id}|1|a"b\\c$(touch ${box.work}/x)\`touch ${box.work}/x\`;'\t:1|0|0\n`;
  files.publish(evil);
  same(at("a hostile label stays text in valid JSON"), await hook(call()), refusal(1, `a"b\\c$(touch ${box.work}/x)\`touch ${box.work}/x\`;' :1`));
  same(at("  and nothing in it runs"), readdirSync(box.work).join(), "");
  files.write("told", "");
  for (const text of ["", "\n", "|", "1|claude", "2|claude|abcd1234|7|1|7|1|DM:1|0|0\n", "1|claude|abcd1234|7||7|1|DM:1\n", "1|claude|abcd1234|x[$(touch x)]|1|7|1|DM:1\n"]) {
    files.publish(text);
    same(at(`damaged state file ${JSON.stringify(text.slice(0, 40))}`), await hook(call()), "pass");
  }
  files.publish("1|claude|abcd1234|7|1|7|1|DM:1\n");
  same(at("  and it works again afterwards"), await hook(call()), refusal(1, "DM:1"));
  files.write("told", "");
  files.publish();
  const dead = files.path("999999.state"), other = join(files.folder, `${pid + 100_000}.${process.pid}.state`);
  files.end();
  for (const path of [dead, other]) writeFileSync(path, "1|claude|abcd1234|9|1|9|1|DM:1|0|0\n");
  same(at("a dead server's file and another session's mail"), await hook(call()), "pass");
  files.publish("1|claude|abcd1234|0|0|0|1||0|0\n");
  utimesSync(files.state, 1e9, 1e9);
  same(at("the dead file does not count though it is newer"), await hook(call()), "pass");
  files.publish();
  same(at("  with a living server beside it"), await hook(call()), refusal(3, "DM:1,billing:2"));

  // Two living servers, for example while one is replaced: the newer file counts, whatever its name.
  const second = files.path(`${process.ppid}.state`);
  for (const [mine, other, want] of [[1e9, 2e9, refusal(1, "DM:9")], [2e9, 1e9, refusal(3, "DM:1,billing:2")]] as const) {
    files.write("told", "");
    writeFileSync(second, `1|claude|abcd1234|${id}|1|${id}|1|DM:9|0|0\n`);
    utimesSync(files.state, mine, mine);
    utimesSync(second, other, other);
    same(at(`two living servers, the ${mine < other ? "second" : "first"} file is newer`), await hook(call()), want);
  }
  rmSync(second);

  // A program between Claude Code and the hook.
  files.write("told", "");
  const one = `"${shell}" "${agent.root}/hook.sh"; true`;
  const under = async (command: string, env: Record<string, string> = {}) => saw(await agent.run(["/bin/sh", "-c", command], { input: JSON.stringify(call()), env }).done);
  const below = (env: Record<string, string>) => under(`/bin/sh -c '${one}'; true`, env);
  same(at("below one shell without CLAUDE_PID"), await under(one), process.platform === "linux" ? refusal(3, "DM:1,billing:2") : "pass");
  files.write("told", "");
  same(at("below two shells without CLAUDE_PID"), await below({}), "pass");
  same(at("below two shells with CLAUDE_PID"), await below({ CLAUDE_PID: String(pid) }), refusal(3, "DM:1,billing:2"));
  // A Claude without CCT that an agent started in its shell can inherit the variable.
  files.write("told", "");
  files.write("session", "s2|startup\n");
  same(at("  which names a Claude with another session: its mail is not ours"), `${await below({ CLAUDE_PID: String(pid) })}|${files.text("told")}`, "pass|");
  files.write("session", "s1|resume\n");
  same(at("  or one with this session"), await below({ CLAUDE_PID: String(pid) }), refusal(3, "DM:1,billing:2"));
  rmSync(files.path("session"));
  files.write("told", "");
  same(at("run by grok: silent"), await hook(call(), { env: { GROK_HOOK_EVENT: "pre_tool_use" } }), "pass");
  same(at("  the same without grok speaks"), await hook(call()), refusal(3, "DM:1,billing:2"));

  // The next prompt of the user.
  files.deliver({ id: ++id });
  same(at("a prompt gets a note"), await hook(input("UserPromptSubmit", { prompt: "go on" })), note(4, "DM:2,billing:2"));
  same(at("  once, and the tool hook is silent then"), `${await hook(input("UserPromptSubmit", { prompt: "go on" }))} ${await hook(call())}`, "pass pass");
  files.deliver({ id: ++id });
  same(at("  a long prompt gets it too"), await hook(input("UserPromptSubmit", { prompt: "x".repeat(200_000) })), note(5, "DM:3,billing:2"));

  // Esc.
  same(at("Esc sets the hold"), `${await hook(input("Interrupt", { source: "user" }))} ${files.text("hold")} ${files.mode("hold")}`, "pass esc 600");
  same(at("  a background result leaves it"), `${await hook(input("UserPromptSubmit", { prompt: "<task-notification>\n<summary>x" }))} ${files.text("hold")}`, "pass esc");
  same(at("  a prompt of the user ends it and announces again"), `${await hook(input("UserPromptSubmit", { prompt: "about <task-notification>" }))} |${files.text("hold")}|`, `${note(5, "DM:3,billing:2")} ||`);
  same(at("  once"), await hook(input("UserPromptSubmit", { prompt: "x" })), "pass");
  files.write("again", `${id}|1\n`);
  same(at("after an API error a prompt announces again"), `${await hook(input("UserPromptSubmit", { prompt: "x" }))} |${files.text("again")}|`, `${note(5, "DM:3,billing:2")} ||`);
  files.end();
  files.write("hold", "esc\n");
  same(at("without a server a prompt ends the hold too"), `${await hook(input("UserPromptSubmit", { prompt: "x" }))} |${files.text("hold")}|`, "pass ||");
  await hook(input("Interrupt"));
  same(at("  and Esc sets none"), files.text("hold"), "");

  // A full disk: nothing is said, because it could not be noted and would come at every call.
  files.publish();
  for (const told of ["", String(id - 1)]) {
    files.write("told", told);
    same(at(`full disk, ${told ? "announced before" : "nothing announced yet"}: no call is refused, no prompt gets a note`),
      [saw(await full(agent, "hook.sh", call(), { shell })), saw(await full(agent, "hook.sh", call(), { shell })), saw(await full(agent, "hook.sh", input("UserPromptSubmit", { prompt: "x" }), { shell }))].join(), "pass,pass,pass");
  }
  same(at("  then space again"), await hook(call()), refusal(5, "DM:3,billing:2"));

  // A session of 0.2.x whose PID was used before: the newer pidmap counts, whatever its name.
  files.end();
  for (const name of ["pidmaps", "flags"]) { rmSync(join(box.dir, name), { recursive: true, force: true }); mkdirSync(join(box.dir, name)); }
  for (const [peer, count] of [["aaaa0000", 1], ["bbbb0000", 2]] as const) writeFileSync(join(box.dir, "flags", `${peer}.unread`), `${count}|DM:${count}|${Date.now()}`);
  for (const [a, b, count] of [[1e9, 2e9, 2], [2e9, 1e9, 1]] as const) {
    for (const [peer, time] of [["aaaa0000", a], ["bbbb0000", b]] as const) { const path = join(box.dir, "pidmaps", `${pid}_${peer}`); writeFileSync(path, `${peer}|name`); utimesSync(path, time, time); }
    same(at(`two pidmaps of one PID, the ${count === 1 ? "first" : "second"} is newer`), await hook(call()), refusal(count, `DM:${count}`));
  }
  rmSync(join(box.dir, "pidmaps"), { recursive: true });
}

for (const event of ["PreToolUse", "UserPromptSubmit", "Interrupt"]) check(`fired/claude.${event}`, existsSync(join(box.dir, "fired", `claude.${event}`)));
const mark = join(box.dir, "fired/claude.PreToolUse");
utimesSync(mark, 1e9, 1e9);
await run(agent, "hook.sh", call());
check("a later call renews its time", Date.now() - statSync(mark).mtimeMs < 5_000 && statSync(mark).size === 0);
await run(agent, "hook.sh", input("Pre.Tool"));
check("an event name with other signs than letters leaves no mark", !readdirSync(join(box.dir, "fired")).some((name) => name.includes("Pre.Tool")));
const bareEnv = { CCT_DIR: join(box.root, "none") };
same("no CCT folder: silent", saw(await run(agent, "hook.sh", call(), { env: bareEnv })), "pass");
await box.close();
finish();
