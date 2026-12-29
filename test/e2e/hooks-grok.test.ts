// test: fast
// hook-grok.sh and the status line of grok. The hook gets its event from GROK_HOOK_EVENT.
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { REPO } from "../harness/env.ts";
import { sandbox } from "../harness/sandbox.ts";
import { bare, type Call, full, run, saw, SHELLS } from "./wake-files.ts";

const box = await sandbox();
const { agent, files, pid } = await bare(box, "grok", "grok-session");
const same = (name: string, got: unknown, want: unknown) => check(name, got === want, `got:  ${got}\nwant: ${want}`);
const HINT = `CCT: no monitor runs, so a message cannot wake you when you are idle. Start one: monitor tool, persistent true, command: bash "${REPO}/wait.sh" --follow.`;
const note = (n: number, label: string) => `CCT: ${n} unread message(s) (${label}). Read them with cct_check_messages, then go on.`;
const held = (n: number, label: string) => `refuse: CCT: ${n} unread message(s) (${label}). Read them with cct_check_messages before you finish.`;
mkdirSync(join(box.dir, "pidmaps"));
const pidmap = join(box.dir, "pidmaps", `grok_${pid}_Sat_Dec_27`);
writeFileSync(pidmap, "abcd1234|grok-qupb|grok-session\n");

let id = 0;
for (const shell of SHELLS) {
  const at = (text: string) => `${shell}: ${text}`;
  const event = (name: string, what: object, o: Call = {}) => run(agent, "hook-grok.sh", { hookEventName: name, sessionId: "grok-session", ...what }, { shell, ...o, env: { GROK_HOOK_EVENT: name } });
  const call = async (toolName = "run_terminal_command", o: Call = {}) => saw(await event("pre_tool_use", { toolName, toolInput: { toolName: "cct__x" } }, o));
  const stop = async (what: object = {}) => saw(await event("stop", { reason: "end_turn", stopHookActive: false, lastAssistantMessage: 'said "stopHookActive":true', ...what }));
  const row = async (session = "grok-session", o: Call = {}) => (await run(agent, "statusline-grok.sh", { cwd: "/x", session_id: session }, { shell, ...o })).stdout.replace(/\u001b\[[\d;]*m/g, "");
  for (const name of ["told", "asked"]) rmSync(files.path(name), { force: true });
  Object.assign(files, { wake: "0", pools: 0, mail: [] });
  files.publish();

  same(at("no pool and no mail: silent"), await call(), "pass");
  same(at("  and the status line shows wake off"), await row(), "CCT grok-qupb · wake off\n");
  files.pools = 1;
  files.deliver({ id: ++id });
  same(at("mail without a monitor: hint and note"), await call(), `note: ${HINT} ${note(1, "DM:1")}`);
  same(at("  both once, also at the end of the turn"), `${await call()} ${await stop()}`, "pass pass");
  files.deliver({ id: ++id, pool: "billing" });
  same(at("newer mail: only the note"), await call(), `note: ${note(2, "DM:1,billing:1")}`);
  files.wake = "1";
  files.deliver({ id: ++id });
  same(at("status line: unread and wake on"), await row(), "CCT grok-qupb · ✉ DM(2) @billing(1) · wake on\n");
  same(at("a CCT tool, the end of the session and a turn that was held already: silent"), [await call("cct__cct_check_messages"), await call("cct__cct"), await stop({ reason: "shutdown" }), await stop({ stopHookActive: true })].join(), "pass,pass,pass,pass");
  same(at("the end of the turn is held once"), `${await stop()} ${await stop()}`, `${held(3, "DM:2,billing:1")} pass`);
  files.deliver({ id: ++id });
  for (const end of ["", "\n"]) { files.write("told", ""); same(at(`input that ends with ${JSON.stringify(end)}`), await call("bash", { end }), `note: ${note(4, "DM:3,billing:1")}`); }
  files.write("told", "");
  same(at("an unknown event is silent"), saw(await event("post_tool_use", { toolName: "bash" })), "pass");
  const deep = async (levels: number) => { let command = `"${shell}" "${REPO}/hook-grok.sh"`; for (let i = 1; i < levels; i++) command = `/bin/sh -c '${command.replaceAll("'", "'\\''")}; true'`; return saw(await agent.run(["/bin/sh", "-c", `${command}; true`], { input: JSON.stringify({ toolName: "bash" }), env: { GROK_HOOK_EVENT: "pre_tool_use" } }).done); };
  same(at("a runner between grok and the hook"), await deep(1), `note: ${note(4, "DM:3,billing:1")}`);
  files.write("told", "");
  same(at("  more than four processes: silent"), await deep(4), "pass");
  // Another grok that this one started: it has no server, and the mail above is not its own.
  const inner = `const { stdout } = require("child_process").spawnSync(process.argv[1], [process.argv[2]], { input: "{\\"toolName\\":\\"bash\\"}" }); process.stdout.write(stdout)`;
  same(at("a grok without a server below another grok: silent"), saw(await agent.run(["grok", "-e", inner, shell, join(REPO, "hook-grok.sh")], { env: { GROK_HOOK_EVENT: "pre_tool_use" } }).done), "pass");
  files.publish(files.line().replace("|grok|", "|claude|"));
  same(at("the mail of another program above is not grok's"), await call(), "pass");
  files.publish(`1|grok|abcd1234|${id}|3|${id}|1|DM:1,a\\033"b:2,+3|1|0\n`);
  same(at("a hostile label stays text"), `${await call()} ${await row()}`, `note: ${note(3, 'DM:1,a\\033"b:2,+3')} CCT grok-qupb · ✉ DM(1) @a\\033"b(2) +3 · wake on\n`);
  files.write("told", "");
  same(at("full disk: silent"), saw(await full(agent, "hook-grok.sh", { toolName: "bash" }, { shell, env: { GROK_HOOK_EVENT: "pre_tool_use" } })), "pass");
  files.wake = "-";
  files.write("asked", "");
  files.read();
  same(at("a one-shot run gets no hint"), await call(), "pass");

  same(at("status line of a session without a peer"), await row("other-session"), "");
  for (const session of ["", "../x", 'a"b']) same(at(`  of session ${JSON.stringify(session)}`), await row(session), "");
  const killed = [1_000_000, 999_999].map((gone) => join(box.dir, "pidmaps", `grok_${gone}_Sat`));   // Before and after the living one.
  for (const path of killed) { writeFileSync(path, "ffff0000|grok-old|grok-session"); utimesSync(path, 2e9, 2e9); }
  same(at("status line beside the pidmaps of a killed grok"), await row(), "CCT grok-qupb · wake off\n");
  for (const path of killed) rmSync(path);

  // A server that writes only pidmap and flag. The flag has no message number.
  files.end();
  const flags = join(box.dir, "flags"), flag = (text: string) => writeFileSync(join(flags, "abcd1234.unread"), text);
  rmSync(flags, { recursive: true, force: true });
  mkdirSync(flags);
  flag(`2|DM:1,a"b\t:1|${Date.now()}`);
  same(at("old files: a note, once, and no hint"), `${await call()} ${await call()} ${await stop()}`, `note: ${note(2, 'DM:1,a"b :1')} pass pass`);
  same(at("  in the status line too, without a word on waking"), await row(), "CCT grok-qupb · ✉ DM(1) @a\"b(1)\n");
  flag(`3|DM:3|${Date.now()}`);
  same(at("  another flag holds the end of the turn"), await stop(), held(3, "DM:3"));
  flag(`0||${Date.now()}`);
  same(at("  nothing unread: silent"), `${await call()} ${await row()}`, "pass CCT grok-qupb\n");
  flag(`3|DM:3|${Date.now()}`);
  same(at("  the same flag for new mail speaks again"), await call(), `note: ${note(3, "DM:3")}`);
  await call("cct__cct_check_messages");
  same(at("  also when nothing ran between the check and the new mail"), await call(), `note: ${note(3, "DM:3")}`);
  flag(`4|DM:4|${Date.now() - 40_000}`);
  same(at("  a flag older than 30 s is ignored"), `${await call()} ${await row()}`, "pass CCT grok-qupb\n");
}
for (const event of ["PreToolUse", "Stop"]) check(`fired/grok.${event}`, existsSync(join(box.dir, "fired", `grok.${event}`)));
check("no other event leaves a mark", !existsSync(join(box.dir, "fired/grok.post_tool_use")));
await box.close();
finish();
