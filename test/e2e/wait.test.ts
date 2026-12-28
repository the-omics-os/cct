// wait.sh in its three forms, as a child of the agent program, with session files written here. Cases run side by side, each with
// a host process of its own.
import { existsSync, mkdirSync, copyFileSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { check, finish, skip } from "../harness/check.ts";
import { REPO, type Runtime, sleep, until } from "../harness/env.ts";
import type { Done, Run } from "../harness/host.ts";
import type { AgentOptions } from "../harness/sandbox.ts";
import { sandbox } from "../harness/sandbox.ts";
import { type Bare, bare, type Call, full, run, saw, SessionFiles, SHELLS } from "./wake-files.ts";

const box = await sandbox();
const USAGE = "64||usage: cct wait [--max <seconds>]", QUIET = "0||";
const line = (id: number, tool = "mcp__cct__cct_check_messages", label = "DM:1") => `New CCT mail, not an error: message #${id} arrived (${label}). Read it with the tool ${tool}.`;
const wake = (id: number, label?: string) => `2||${line(id, undefined, label)}`;
const out = ({ code, signal, stdout, stderr }: Done) => `${signal ?? code}|${stdout.trimEnd()}|${stderr.trimEnd()}`;

class Case {
  constructor(readonly name: string, readonly a: Bare, readonly shell: string) {}
  get files(): SessionFiles { return this.a.files; }
  same(what: string, got: unknown, want: unknown): void { check(`${this.name}: ${what}`, got === want, `got:  ${got}\nwant: ${want}`); }
  start(args: string[], input: string, o: Call = {}): Run {
    return this.a.agent.run([o.shell ?? this.shell, join(REPO, "wait.sh"), ...args], { input, env: { CCT_WAIT_TICK: "1", ...o.env } });
  }
  input(event: string, more: object = {}): object { return { session_id: "s1", transcript_path: "/t#5", cwd: "/c", hook_event_name: event, ...more }; }
  /** The waiter that Claude Code starts at an event, once it waits. */
  async waiter(event = "Stop", more: object = {}, env = {}): Promise<Run> {
    const run = this.start(["--hook"], JSON.stringify(this.input(event, more)), { env });
    await until("the waiter waits or ends", () => run.ended || this.files.text("waiter") === String(run.pid) && this.files.fifos.length);
    return run;
  }
  /** A run of `--hook` that should end by itself. */
  async ends(event: string, more: object = {}, env = {}): Promise<string> {
    const run = this.start(["--hook"], JSON.stringify(this.input(event, more)), { env });
    return this.end(run, 3_000);
  }
  /** How a run ended. One that should have ended long ago is stopped, so that a broken rule shows as such and not as a time limit. */
  async end(run: Run, ms = 9_000): Promise<string> {
    const how = await this.after(run, ms);
    if (how === "waits") run.end();
    return how;
  }
  /** `waits`, or how it ended within this time. */
  async after(run: Run, ms: number): Promise<string> { return Promise.race([run.done.then(out), sleep(ms).then(() => "waits")]); }
  async stop(run: Run): Promise<string> { run.end(); return out(await run.done); }
  hook = async (event: string, more: object = {}) => saw(await run(this.a.agent, "hook.sh", this.input(event, event === "PreToolUse" ? { tool_name: "Bash", tool_input: {}, ...more } : more)));
}

const cases: [string, (t: Case) => Promise<unknown>, (AgentOptions & { runtime?: Runtime; quiet?: boolean })?][] = [
  ["a message while idle", async (t) => {
    const w = await t.waiter();
    t.same("one waiter file with its PID, one fifo, both private", `${t.files.text("waiter") === String(w.pid)} ${t.files.fifos} ${t.files.mode("waiter")} ${t.files.mode(`${w.pid}.fifo`)}`, `true ${t.a.pid}.${w.pid}.fifo 600 600`);
    const began = performance.now();
    t.files.deliver({ id: 7 });
    t.same("ends with 2 and the line on stderr", await t.end(w), wake(7));
    const ms = performance.now() - began;
    check(`${t.name}: within 1 to 3 s, though nobody looks for 5 s`, ms >= 900 && ms < 3_000, `${ms} ms`);
    t.same("noted, fifo gone, waiter file stays", `${t.files.text("told")} ${t.files.fifos.length} ${existsSync(t.files.path("waiter"))}`, "7 0 true");
    t.same("the tool hook is silent for it", await t.hook("PreToolUse"), "pass");
    check(`${t.name}: fired/claude.Stop`, existsSync(join(box.dir, "fired/claude.Stop")));
  }, { env: { CCT_WAIT_TICK: "5" } }],

  ["urgency and news", async (t) => {
    const w = await t.waiter();
    t.files.deliver({ id: 7, urgency: "next" });
    t.same("urgency next: the tool hook tells, the waiter does not", `${(await t.hook("PreToolUse")).slice(0, 18)} ${await t.after(w, 1_800)}`, "refuse: CCT: 1 unr waits");
    t.files.deliver({ id: 8, notice: true });
    t.same("a notice wakes nobody and refuses nothing", `${await t.hook("PreToolUse")} ${await t.after(w, 1_800)}`, "pass waits");
    t.files.deliver({ id: 9, pool: "billing", urgency: "now" });
    t.same("a newer message wakes, with the unread mail in the label", await t.end(w), wake(9, "DM:1,billing:1"));
    const v = await t.waiter();
    t.same("the next Stop with this mail still unread: silent", await t.after(v, 2_500), "waits");
    t.files.deliver({ id: 10 });
    t.same("then a newer one", await t.end(v), wake(10, "DM:2,billing:1"));
  }],

  ["a burst", async (t) => {
    const w = await t.waiter();
    for (let id = 1; id <= 8; id++) { t.files.deliver({ id, pool: `pool-${id}`, urgency: "now" }); await sleep(60); }
    t.same("one wake for all, at most 5 names", await t.end(w), wake(8, "pool-1:1,pool-2:1,pool-3:1,pool-4:1,pool-5:1,+3"));
    t.same("noted as one", t.files.text("told"), "8");
  }],

  ["somebody else tells within the second", async (t) => {
    // `cct wait` in the same turn: it notes the first message at once, and the second one when its own second is over.
    const w = await t.waiter();
    t.files.deliver({ id: 7 });
    await sleep(400);
    t.files.write("told", "7\n");
    t.files.deliver({ id: 8 });
    await sleep(900);
    t.files.write("told", "8\n");
    t.same("no wake, neither for the first message nor for the second", await t.after(w, 1_800), "waits");
    t.files.deliver({ id: 9 });
    t.same("the next one wakes", await t.end(w), wake(9, "DM:3"));
  }],

  ["a check within the second", async (t) => {
    const w = await t.waiter();
    t.files.deliver({ id: 7 });
    await sleep(300);
    t.files.read();
    t.same("no wake", await t.after(w, 1_800), "waits");
    t.files.comeBack({ id: 7 });
    t.same("a cancelled check: the message comes back and wakes", await t.end(w), wake(7));
  }],

  ["Esc", async (t) => {
    const w = await t.waiter();
    await t.hook("Interrupt", { source: "user" });
    t.files.deliver({ id: 7 });
    t.same("no wake", await t.after(w, 2_500), "waits");
    await t.hook("UserPromptSubmit", { prompt: "<task-notification>\n<summary>x" });
    t.same("nor after another background result", await t.after(w, 1_500), "waits");
    t.same("the user writes: told in the prompt", await t.hook("UserPromptSubmit", { prompt: "go on" }), "note: CCT: 1 unread message(s) (DM:1). Read them with cct_check_messages first.");
    t.same("and not again by the waiter", await t.after(w, 1_800), "waits");
    t.files.deliver({ id: 8 });
    t.same("the next message wakes", await t.end(w), wake(8, "DM:2"));
    const v = await t.waiter();
    t.files.deliver({ id: 9 });
    await sleep(300);
    await t.hook("Interrupt", { source: "user" });
    t.same("Esc within the second after a message: no wake", await t.after(v, 1_800), "waits");
  }],

  ["API errors", async (t) => {
    const env = { CCT_WAIT_AGAIN: "2 3 4" };
    const w = await t.waiter();
    t.files.deliver({ id: 7 });
    await w.done;
    for (const [n, seconds] of [[1, 2], [2, 3], [3, 4]]) {
      const v = await t.waiter("StopFailure", {}, env);
      t.same(`time ${n}: the same message again after ${seconds} s, not before`, `${await t.after(v, seconds * 1_000 - 600)} ${t.files.text("again")} ${await t.end(v)}`, `waits 7|${n} ${wake(7)}`);
    }
    const v = await t.waiter("StopFailure", {}, env);
    t.same("after the third time never again", `${await t.after(v, 5_500)} ${t.files.text("again")}`, "waits 7|4");
    t.files.deliver({ id: 8 });
    t.same("a newer message wakes at once", await t.end(v), wake(8, "DM:2"));
    const u = await t.waiter("StopFailure", {}, env);
    t.same("counted from 1 again", t.files.text("again"), "8|1");
    t.same("the user writes: told in the prompt", `${(await t.hook("UserPromptSubmit", { prompt: "go" })).slice(0, 14)}|${t.files.text("again")}`, "note: CCT: 2 u|");
    t.same("then the waiter is silent", await t.after(u, 3_000), "waits");
  }],

  ["an API error while a waiter waits", async (t) => {
    const env = { CCT_WAIT_AGAIN: "1 1 1" };
    t.files.deliver({ id: 7 });
    t.same("a message that nobody has told yet is no repetition", `${await t.ends("StopFailure", {}, env)} ${t.files.text("again")}`, `${wake(7)} undefined`);
    const w = await t.waiter("Stop", {}, env);
    t.same("the second one leaves", await t.ends("StopFailure", {}, env), QUIET);
    t.same("and the first repeats the message", await t.end(w), wake(7));
    const v = await t.waiter("Stop", {}, env);
    t.same("a turn that ends well: no repetition", `${await t.after(v, 2_500)}|${t.files.text("again")}`, "waits|");
    t.files.read();
    await t.ends("StopFailure", {}, env);
    t.same("an error without mail counts nothing", t.files.text("again"), "");
  }],

  ["three at the same moment", async (t) => {
    const all = [0, 1, 2].map(() => t.start(["--hook"], JSON.stringify(t.input("Stop"))));
    await until("two leave", () => all.filter((w) => w.ended).length === 2, 5_000);
    t.files.deliver({ id: 7 });
    t.same("one wakes, the others are silent", (await Promise.all(all.map(async (w) => await t.end(w)))).sort().join("\n"), [QUIET, QUIET, wake(7)].join("\n"));
    t.same("no fifo is left", t.files.fifos.length, 0);
  }],

  ["another PID in the waiter file", async (t) => {
    // Of two that start at the same moment both write it, and the later one stays.
    const w = await t.waiter();
    t.files.write("waiter", `${process.pid}\n`);
    t.files.deliver({ id: 7 });
    t.same("the earlier one leaves without a word", await t.end(w), QUIET);
    const v = t.start(["--hook"], JSON.stringify(t.input("Stop")));
    await until("it has seen the message", () => t.files.text("waiter") === String(v.pid));
    await sleep(300);
    t.files.write("waiter", `${process.pid}\n`);
    t.same("also in the second after a message", await t.end(v), QUIET);
    t.same("and notes nothing", t.files.text("told"), undefined);
  }],

  ["who is not woken", async (t) => {
    t.files.deliver({ id: 7 });
    for (const entry of ["sdk-cli", "", "claude-vscode", "claude-desktop"]) t.same(`entry point "${entry}"`, await t.ends("Stop", {}, { CLAUDE_CODE_ENTRYPOINT: entry }), QUIET);
    t.same("run by grok", await t.ends("Stop", {}, { GROK_HOOK_EVENT: "stop" }), QUIET);
    t.same("CCT_WAKE=0", await t.ends("Stop", {}, { CCT_WAKE: "0" }), QUIET);
    for (const event of ["PreToolUse", "SubagentStop", "../x"]) t.same(`event ${event}`, await t.ends(event), QUIET);
    t.same("no waiter file, no fifo", `${t.files.text("waiter")} ${t.files.fifos.length}`, "undefined 0");
    t.same("a long answer of the agent does not disturb", await t.ends("Stop", { last_assistant_message: "x".repeat(300_000) }), wake(7));
  }],
  ["arguments of an interactive claude", async (t) => {
    t.files.deliver({ id: 7 });
    t.same("wakes", await t.ends("Stop", {}, { COLUMNS: "20" }), wake(7));
  }, { args: ["--model", "haiku", "--permission-mode", "plan", "-c", "--append-system-prompt", "a-p -x9p"] }],
  ["an interactive claude that was started with a prompt", async (t) => {
    t.files.deliver({ id: 7 });
    t.same("words of the prompt are no options: wakes", await t.ends("Stop"), wake(7));
  }, { args: ["--model", "haiku", "Create the folders with mkdir -p, then: find . -type f -empty"] }],
  ...[["-p", "hello"], ["-cp", "hello"], ["--model", "haiku", "--print", "hello"]].map((args): typeof cases[number] => [`claude ${args.join(" ")}, started by an agent`, async (t) => {
    t.files.deliver({ id: 7 });
    t.same("silent, also with a narrow terminal", `${await t.ends("SessionStart", { source: "resume" })} ${await t.ends("Stop", {}, { COLUMNS: "20" })}`, `${QUIET} ${QUIET}`);
  }, { args }]),
  ["no terminal and no -p", async (t) => {
    t.files.deliver({ id: 7 });
    t.same("silent", await t.ends("Stop"), QUIET);
  }, { args: ["--output-format", "stream-json", "--input-format", "stream-json"], tty: false }],

  ["the start of a session", async (t) => {
    for (const source of ["startup", "fork"]) t.same(`${source}: no waiter, the session is noted`, `${await t.ends("SessionStart", { source })} ${t.files.text("session")}`, `${QUIET} s1|${source}`);
    const w = await t.waiter("SessionStart", { source: "resume" });
    t.same("resume, before the server is up: waits", `${await t.after(w, 1_300)} ${t.files.text("session")} ${t.files.mode("session")}`, "waits s1|resume 600");
    t.files.peer = "-";
    t.files.wake = "0";
    t.files.publish();
    t.same("  the server is not registered yet", await t.after(w, 1_300), "waits");
    Object.assign(t.files, { peer: "abcd1234", wake: "1" });
    t.files.deliver({ id: 7 });
    t.same("  it comes with waiting mail", await t.end(w), wake(7));
    for (const source of ["startup", "resume", "fork"]) {
      t.files.write("hold", "esc\n");
      const run = source === "resume" ? await t.waiter("SessionStart", { source }) : null;
      if (!run) await t.ends("SessionStart", { source });
      t.same(`${source}: the hold ends, what was told stays`, `${t.files.text("hold")}|${t.files.text("told")}`, "|7");
      if (run) await t.stop(run);
    }
    t.files.write("session", "");
    await t.ends("SessionStart", { source: "startup", session_id: "../x" });
    t.same("a session ID with a path is not noted", t.files.text("session"), "");
  }, { quiet: true }],

  ["/clear", async (t) => {
    const w = await t.waiter();
    t.same("no second waiter, the new session is noted", `${await t.ends("SessionStart", { source: "clear", session_id: "s2" })} ${t.files.text("session")} ${w.ended}`, `${QUIET} s2|clear false`);
    t.files.deliver({ id: 7 });
    t.same("the first one wakes the new conversation", await t.end(w), wake(7));
    await t.hook("Interrupt");
    const v = await t.waiter("SessionStart", { source: "clear", session_id: "s3" });
    t.same("Esc in a wake turn, then /clear: this one waits, and tells the new conversation what is unread", await t.end(v), wake(7));
  }],

  ["compaction", async (t) => {
    t.files.deliver({ id: 7 });
    t.files.write("hold", "esc\n");
    t.same("announced once", `${(await t.hook("PreToolUse")).slice(0, 6)} ${await t.hook("PreToolUse")}`, "refuse pass");
    t.same("no waiter, session file and hold untouched", `${await t.ends("SessionStart", { source: "compact" })} ${t.files.text("session")} ${t.files.text("hold")}`, `${QUIET} undefined esc`);
    t.same("announced again, once", `${(await t.hook("PreToolUse")).slice(0, 6)} ${await t.hook("PreToolUse")}`, "refuse pass");
  }],

  ["the server goes", async (t) => {
    const w = await t.waiter();
    t.files.end();
    t.same("the waiter stays for the next one", await t.after(w, 1_500), "waits");
    t.files.server = process.ppid;
    t.files.deliver({ id: 7 });
    t.same("which it follows", await t.end(w), wake(7));
    const v = await t.waiter("Stop", {}, { CCT_WAIT_GRACE: "2" });
    t.files.end();
    t.same("none comes: a silent end, and the waiter file is gone", `${await t.end(v)} ${t.files.text("waiter")}`, `${QUIET} undefined`);
    t.same("Stop without a state file, a server of 0.2.x", `${await t.ends("Stop")} ${await t.ends("StopFailure")} ${t.files.text("waiter")}`, `${QUIET} ${QUIET} undefined`);
  }],

  ["the end of a waiter", async (t) => {
    const w = await t.waiter("Stop", {}, { CCT_WAIT_LIMIT: "2" });
    t.same("its own limit: silent, and the waiter file is gone", `${await t.end(w)} ${t.files.text("waiter")} ${t.files.fifos.length}`, `${QUIET} undefined 0`);
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
      const v = await t.waiter("Stop", {}, { CCT_WAIT_TICK: "5" }), began = performance.now();
      v.end(signal);
      t.same(`${signal}: 0, at once, no fifo`, `${await t.end(v)} ${performance.now() - began < 2_000} ${t.files.fifos.length}`, `${QUIET} true 0`);
    }
  }],
  ["signals at the end of a tick", async (t) => {
    // Bash 3.2 lost control when the alarm of its `read -t` met a trap that ended the script: one in eight spun for ever or was killed.
    let stuck = 0, good = 0;
    for (let round = 0; round < 3; round++) await Promise.all(Array.from({ length: 8 }, async (_, i) => {
      const w = t.start(["--max", "8"], ""), fifo = () => t.files.path(`${w.pid}.fifo`);
      await until("it waits", () => w.pid && existsSync(fifo()));
      await sleep(1_000 + i * 1.5 - (Date.now() - statSync(fifo()).birthtimeMs));
      for (const signal of ["SIGHUP", "SIGTERM"] as const) try { process.kill(w.pid, signal); } catch { /* It has ended. */ }
      let how = await t.after(w, 1_500);
      if (how === "waits") { w.end(); how = await t.after(w, 9_000); }   // The alarm came first and the signal was lost. About one in a hundred
      // then hears no signal any more, but goes on as before: it ends at its limit, or with the agent program.
      if (how === "waits") { stuck++; w.end("SIGKILL"); } else if (how.startsWith("0|")) good++;
    }));
    check(`${t.name}: none is stuck, ${good} of 24 end with 0`, !stuck && good >= 20, `${stuck} stuck`);
  }],
  ["SIGKILL of the agent program", async (t) => {
    // Its waiter is in a session of its own, so that no signal of the closed terminal reaches it.
    const perl = ["perl", "-e", "use POSIX; POSIX::setsid(); exec @ARGV"];
    const run = t.a.agent.run([...perl, t.shell, join(REPO, "wait.sh"), "--hook"], { input: JSON.stringify(t.input("Stop")), env: { CCT_WAIT_TICK: "5" } });
    await until("the waiter waits", () => t.files.fifos.length === 1);
    box.record(run.pid);
    process.kill(t.a.pid, "SIGKILL");
    const there = () => spawnSync("ps", ["-o", "pid=", "-p", String(run.pid)], { encoding: "utf8" }).stdout.trim();
    check(`${t.name}: the waiter lives on first`, there());
    await until("the waiter ends", () => !there(), 10_000).catch(() => {});
    t.same("and is gone within 10 s, with its fifo", `${there()}|${t.files.fifos.length}`, "|0");
  }],

  ["cct wait", async (t) => {
    const short = "cct_check_messages", w = await t.waiter();
    t.same("--max without a message, beside the waiter: 3", await t.end(t.start(["--max", "2"], "")), "3|CCT: no message within 2 s.|");
    const p = t.start(["--max", "09"], "");
    await sleep(500);
    t.files.deliver({ id: 7, urgency: "next" });
    t.same("ends at a message, also with urgency next: 0, the line on stdout", await t.end(p), `0|${line(7, short)}|`);
    t.same("the waiter still waits, the tool hook is silent", `${await t.hook("PreToolUse")} ${w.ended}`, "pass false");
    t.same("a message that waits already: at once, also without --max", await t.end(t.start([], "")), `0|${line(7, short)}|`);
    t.files.read();
    t.same("--max 0", await t.end(t.start(["--max", "0"], "")), "3|CCT: no message within 0 s.|");
    const q = t.start(["--max", "9"], "");
    await sleep(400);
    t.files.deliver({ id: 10 });
    await sleep(500);
    t.same("noted at once, before the second in which it collects more", t.files.text("told"), "10");
    const delivered = performance.now();
    t.files.deliver({ id: 11 });
    t.same("a burst: one line", await t.end(q), `0|${line(11, short, "DM:2")}|`);
    // It speaks half a second before the waiter would. If the computer stood still that long, the agent hears of the message twice.
    const stalled = performance.now() - delivered > 950, silent = "  and the waiter of the last Stop stays silent", how = await t.after(w, 2_500);
    if (stalled && how !== "waits") skip(`${t.name}: ${silent}`, "the computer stood still");
    else t.same(silent, how, "waits");
    await t.stop(w);
    t.files.write("told", "");
    const killed = t.start(["--max", "9"], "");
    await until("it has noted the message", () => t.files.text("told") === "11", 5_000);
    t.same("a signal in that second: it said nothing, so the tool hook does", `${await t.stop(killed)} ${(await t.hook("PreToolUse")).slice(0, 18)}`, "0|| refuse: CCT: 2 unr");
    for (const args of [["--foo"], ["--max"], ["--max", "x"], ["7"], ["--follow"]]) t.same(`${args.join(" ")}: 64`, await t.end(t.start(args, "")), USAGE);
    t.files.read();
    const before = t.files.fifos.length, g = t.start([], "", { env: { CCT_WAIT_GRACE: "2" } });
    await until("it waits", () => t.files.fifos.length > before);
    t.files.end();
    t.same("the server goes: 1", await t.end(g), "1|CCT: the CCT server of this session is gone. Messages arrive again after it is reconnected.|");
    t.same("no session: 1", await t.end(t.start([], "")), '1|CCT: this shell belongs to no CCT session. Call cct with action "status", then try again.|');
    const half = join(box.root, "half");
    mkdirSync(half, { recursive: true });
    copyFileSync(join(REPO, "wait.sh"), join(half, "wait.sh"));
    t.same("half an installation never starts a turn", (await t.a.agent.run([t.shell, join(half, "wait.sh"), "--hook"], { input: JSON.stringify(t.input("Stop")) }).done).code, 1);
  }],
  ["cct wait in a Codex shell", async (t) => {
    t.files.deliver({ id: 7 });
    const deep = (env = {}) => t.a.agent.run(["/bin/sh", "-c", `/bin/sh -c '"${t.shell}" "${REPO}/wait.sh" --max 3; exit $?'; exit $?`], { env: { CCT_WAIT_TICK: "1", ...env } }).done;
    t.same("the chat is $CODEX_THREAD_ID", out(await deep({ CODEX_THREAD_ID: String(t.files.key) })), `0|${line(7, "cct_check_messages")}|`);
    t.same("without it no session", (await deep()).code, 1);
  }, { runtime: "codex" }],

  ["the monitor of grok", async (t) => {
    let text = "";
    // The limit is only for the waiter of a hook, which Claude Code would end.
    const w = t.a.agent.run([t.shell, join(REPO, "wait.sh"), "--follow"], { env: { CCT_WAIT_TICK: "1", CCT_WAIT_LIMIT: "1" }, output: (name, more) => { if (name === "stdout") text += more; } });
    await until("it waits", () => t.files.fifos.length);
    t.same("a second one leaves", await t.end(t.start(["--follow"], "")), "0|CCT: a monitor already runs.|");
    t.files.deliver({ id: 7 });
    await until("the first line", () => text.includes("#7"), 5_000);
    t.files.deliver({ id: 8, urgency: "next" }, { id: 9 });
    await until("the second line", () => text.includes("#9"), 5_000);
    await sleep(1_500);
    t.same("one line per new message, and it goes on", `${text} ${w.ended}`, `${line(7, "cct_check_messages")}\n${line(9, "cct_check_messages", "DM:3")}\n false`);
    await t.stop(w);
    const below = t.a.agent.run(["/bin/sh", "-c", `"${t.shell}" "${join(REPO, "wait.sh")}" --follow; true`], { env: { CCT_WAIT_TICK: "1" } });
    await until("one below a shell waits", () => t.files.fifos.length);
    process.kill(below.pid, "SIGTERM");
    await until("it ends with that shell, so that a new one can start", () => !t.files.fifos.length, 5_000);
    t.files.wake = "-";
    t.files.publish();
    t.same("a one-shot run needs none", await t.end(t.start(["--follow"], "")), "0|CCT: this run needs no monitor.|");
  }, { runtime: "grok" }],

  ["a full disk", async (t) => {
    t.files.deliver({ id: 7 });
    for (const event of ["Stop", "StopFailure"]) {
      t.files.write("told", "");
      t.files.write("waiter", "1\n");
      t.same(`${event}: the waiter gives up, no turn starts`, out(await full(t.a.agent, "wait.sh", t.input(event), { shell: t.shell, args: ["--hook"], env: { CCT_WAIT_TICK: "1" } })), QUIET);
    }
    t.same("cct wait still answers", out(await full(t.a.agent, "wait.sh", {}, { shell: t.shell, args: ["--max", "3"], env: { CCT_WAIT_TICK: "1" } })), `0|${line(7, "cct_check_messages")}|`);
    // The disk fills up while a waiter waits: a folder in its place makes the marker unwritable.
    rmSync(t.files.path("told"));
    mkdirSync(t.files.path("told"));
    t.same("an announcement that cannot be noted starts no turn", await t.ends("Stop"), QUIET);
    rmSync(t.files.path("told"), { recursive: true });
    t.same("then space again", await t.ends("Stop"), wake(7));
  }],

  ["no fifo", async (t) => {
    // As in a sandbox: `mkfifo` does not work, so the waiter looks every second.
    const bin = join(box.root, "nofifo");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "mkfifo"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const p = t.start(["--max", "9"], "", { env: { PATH: `${bin}:${box.env.PATH}`, CCT_WAIT_TICK: "9" } });
    await sleep(500);
    t.same("it runs without one", `${p.ended} ${t.files.fifos.length}`, "false 0");
    t.files.deliver({ id: 7 });
    const began = performance.now();
    t.same("and answers", `${await t.end(p)} ${performance.now() - began < 4_000}`, `0|${line(7, "cct_check_messages")}| true`);
  }],

  ["folders with spaces and signs", async (t) => {
    const root = join(box.root, `a b's $x [${t.a.pid}]*`), files = new SessionFiles(join(root, "c d"), "claude", t.a.pid);
    for (const name of ["hook.sh", "wait.sh", "hook-common.sh"]) copyFileSync(join(REPO, name), join(root, name));
    files.deliver({ id: 7 });
    const go = async (script: string, event: string, ...args: string[]) => t.a.agent.run([t.shell, join(root, script), ...args], { input: JSON.stringify(t.input(event, { tool_name: "Bash" })), env: { CCT_DIR: join(root, "c d"), CCT_WAIT_TICK: "1" } }).done;
    t.same("the tool hook", saw(await go("hook.sh", "PreToolUse")).slice(0, 18), "refuse: CCT: 1 unr");
    files.write("told", "");
    t.same("the waiter, which leaves no fifo", `${out(await go("wait.sh", "Stop", "--hook"))} ${files.fifos.length}`, `${wake(7)} 0`);
    t.same("cct wait", out(await go("wait.sh", "Stop")), `0|${line(7, "cct_check_messages")}|`);
    rmSync(root, { recursive: true });
  }],

  ["the script is replaced", async (t) => {
    const dir = join(box.root, `copy${t.a.pid}`);
    mkdirSync(dir);
    for (const name of ["wait.sh", "hook-common.sh"]) copyFileSync(join(REPO, name), join(dir, name));
    const w = t.a.agent.run([t.shell, join(dir, "wait.sh"), "--hook"], { input: JSON.stringify(t.input("Stop")), env: { CCT_WAIT_TICK: "1" } });
    await until("it waits", () => t.files.fifos.length);
    writeFileSync(join(dir, "wait.sh"), readFileSync(join(dir, "wait.sh"), "utf8").replace(/./g, "x"));
    unlinkSync(join(dir, "hook-common.sh"));
    t.files.deliver({ id: 7 });
    t.same("while a waiter runs", await t.end(w), wake(7));
    rmSync(dir, { recursive: true });
  }],
];

// The hook commands name /bin/bash, so every case runs in it. A newer bash runs the forms that a person or grok starts, and a few more.
const again = ["a message while idle", "Esc", "API errors", "the end of a waiter", "cct wait", "the monitor of grok", "a full disk", "no fifo"];
const queue = [...cases.map((one) => [SHELLS[0], one] as const), ...SHELLS.slice(1).flatMap((shell) => cases.filter(([name]) => again.includes(name)).map((one) => [shell, one] as const))]
  .sort(([, [a]], [, [b]]) => Number(b === "API errors") - Number(a === "API errors"));   // The longest ones first.
await Promise.all(Array.from({ length: 6 }, async () => {
  for (let next; (next = queue.shift());) {
    const [shell, [name, test, { runtime = "claude", quiet = false, ...o } = {}]] = next;
    const t = new Case(shell === SHELLS[0] ? name : `${name} (${shell})`, await bare(box, runtime, `key-${queue.length}`, o), shell);
    if (!quiet) t.files.publish();
    try { await test(t); } catch (error) { check(`${t.name}: ${(error as Error).message}`, false, (error as Error).stack); }
    await t.a.agent.host.quit();
  }
}));
await box.close();
finish();
