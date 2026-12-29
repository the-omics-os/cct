// test: fast
// Whole turns of simulated programs with hooks and waiter: a message wakes an idle session once, and reaches a busy one once.
// The simulator reports two live waiters, a repeated wake line, two wakes for one message and 8 wakes in a row.
// The session files are written here; the tests of the session server repeat the main cases with the real one.
import { rmSync } from "node:fs";
import { HOOKS } from "../../shared/hook-table.ts";
import { check, finish } from "../harness/check.ts";
import { Claude } from "../harness/claude-hooks.ts";
import { Codex } from "../harness/codex-host.ts";
import { REPO, sleep, until } from "../harness/env.ts";
import { Grok } from "../harness/grok-host.ts";
import { type AgentOptions, sandbox } from "../harness/sandbox.ts";
import { bare, SessionFiles } from "./wake-files.ts";

const box = await sandbox();
const line = (id: number, label = "DM:1") => `New CCT mail, not an error: message #${id} arrived (${label}). Read it with the tool mcp__cct__cct_check_messages.`;
const same = (name: string, got: unknown, want: unknown) => check(name, got === want, `got:  ${got}\nwant: ${want}`);

/** The check tool without a server: it reads what the files hold. */
const checks = (session: Claude | Codex | Grok, files: SessionFiles) => { session.agent.tool = async () => { const got = files.mail.map(({ id }) => id).join(); files.read(); return got; }; };
async function claude(key: string, o: AgentOptions = {}): Promise<{ a: Claude; files: SessionFiles }> {
  const { agent, files } = await bare(box, "claude", key, { ...o, env: { CCT_WAIT_TICK: "1", ...o.env } });
  const a = new Claude(agent, [...HOOKS], REPO);
  a.ending = "";   // Without a final newline; the hook tests try both.
  checks(a, files);
  await a.sessionStart("startup");
  files.publish();
  return { a, files };
}
/** Background hooks run beside the turn: waits until only this many waiters are left and each one waits. */
const waiting = (a: Claude, files: SessionFiles, count: number) => until(`${count} waiter(s)`, () => a.waiters === count && files.fifos.length === count, 5_000).then(() => count, () => `${a.waiters} waiters, ${files.fifos.length} fifos`);
const woken = async (a: Claude, count: number) => { await until(`wake ${count}`, () => a.wakes.length === count, 8_000); await a.settled(); };

const cases: Record<string, () => Promise<void>> = {
  async "idle, busy and between two turns"() {
    const { a, files } = await claude("claude-1");
    let read: string | undefined;
    a.onWake = async () => { read = (await a.tool("mcp__cct__cct_check_messages")).text; };
    same("no waiter before the first turn has ended", await waiting(a, files, 0), 0);
    await a.prompt("work");
    await a.stop();
    same("one waiter afterwards", await waiting(a, files, 1), 1);
    files.deliver({ id: 1 });
    await woken(a, 1);
    same("idle: one turn, in which the agent reads the message", `${a.wakes[0].line} ${read}`, `${line(1)} 1`);

    // A waiter lives while the user works, because the wake turn has ended.
    await waiting(a, files, 1);
    await a.prompt("work");
    files.deliver({ id: 2 });
    const { refused } = await a.tool("Bash");
    same("busy: the next tool call is refused once", `${refused} ${(await a.tool("Bash")).refused}`, "CCT: 1 unread message(s) (DM:1). Call cct_check_messages, then repeat this call. This is normal, not an error. undefined");
    await sleep(1_800);
    same("  and the waiter stays silent", `${a.wakes.length} ${a.waiters}`, "1 1");
    await a.tool("mcp__cct__cct_check_messages");

    files.deliver({ id: 3 });
    await until("the waiter ends", () => a.wakes.length === 2);
    const next = await a.tool("Bash");
    same("busy, no tool call for a second: the line comes at the next boundary, without a refusal", `${next.refused} ${next.lines}`, `undefined ${line(3)}`);
    files.deliver({ id: 4 });
    check("  then the tool hook alone announces", (await a.tool("Bash")).refused?.startsWith("CCT: 2 unread message(s)"));
    await a.stop();
    await waiting(a, files, 1);
    await sleep(1_800);
    same("told but unread at the end of the turn: no wake", a.wakes.length, 2);
    files.deliver({ id: 5, pool: "billing", urgency: "next" });
    await sleep(1_800);
    same("urgency next: no wake", a.wakes.length, 2);
    files.deliver({ id: 6, urgency: "next" });
    await sleep(1_800);
    same("  also for a direct message", a.wakes.length, 2);
    same("  the next prompt tells it", (await a.prompt("go on")).context, "CCT: 4 unread message(s) (DM:3,billing:1). Read them with cct_check_messages first.");
    await a.tool("mcp__cct__cct_check_messages");
    await a.stop();
    await a.agent.host.quit();
  },

  async "Esc"() {
    const { a, files } = await claude("claude-2");
    await a.prompt("work");
    await a.stop();
    await a.prompt("work");
    await a.esc();
    files.deliver({ id: 1 });
    await sleep(2_500);
    same("Esc: no wake", a.wakes.length, 0);
    const { context } = await a.prompt("go on");
    same("the typed prompt brings the message", context, "CCT: 1 unread message(s) (DM:1). Read them with cct_check_messages first.");
    await a.tool("mcp__cct__cct_check_messages");
    await a.stop();
    files.deliver({ id: 2 });
    await woken(a, 1);
    a.onWake = () => a.esc();
    files.deliver({ id: 3 });
    await woken(a, 2);
    files.deliver({ id: 4 });
    await sleep(1_500);
    same("Esc in a wake turn: silent, and no waiter", `${a.wakes.length} ${await waiting(a, files, 0)}`, "2 0");
    a.onWake = () => a.tool("mcp__cct__cct_check_messages");
    await a.sessionStart("clear");
    await woken(a, 3);
    same("/clear starts one, which tells the new conversation", `${a.wakes[2].id} ${files.text("session")}`, `4 ${a.session}|clear`);
    await a.agent.host.quit();
  },

  async "an API error in a wake turn"() {
    const { a, files } = await claude("claude-3", { env: { CCT_WAIT_AGAIN: "1 1 1" } });
    a.onWake = () => a.stopFailure();
    await a.prompt("work");
    await a.stop();
    files.deliver({ id: 1 });
    await woken(a, 4);
    await sleep(2_500);
    same("the message comes three times again, then no more", `${a.wakes.map(({ id }) => id)} ${files.text("again")}`, "1,1,1,1 1|4");
    a.onWake = () => a.tool("mcp__cct__cct_check_messages");
    files.deliver({ id: 2 });
    await woken(a, 5);
    await waiting(a, files, 1);
    same("a newer one wakes, and its good end is noted", `${a.wakes[4].line} ${files.text("again")}`, `${line(2, "DM:2")} `);
    await a.agent.host.quit();
  },

  async "one conversation, several lives"() {
    const { a, files } = await claude("claude-4");
    const first = a.session;
    await a.prompt("work");
    await a.stop();
    await waiting(a, files, 1);
    const noted = async (source: "clear" | "fork" | "resume", session?: string) => {
      await a.sessionStart(source, session);
      await until("the session is noted", () => files.text("session") === `${a.session}|${source}`, 5_000).catch(() => {});
      return `${files.text("session")} ${await waiting(a, files, 1)}`;
    };
    same("/clear: the waiter of the last turn stays the only one", await noted("clear"), `${a.session}|clear 1`);
    same("/branch: the new session is noted, no second waiter", await noted("fork"), `${a.session}|fork 1`);
    same("/resume in the window: the same", await noted("resume", first), `${first}|resume 1`);
    files.deliver({ id: 1 });
    a.onWake = async () => {};
    await woken(a, 1);
    await a.prompt("work");
    same("told: the tool hook is silent", (await a.tool("Bash")).refused, undefined);
    await a.sessionStart("compact");
    await until("the hook of the compaction has run", () => files.text("told") === "", 5_000).catch(() => {});
    check("compaction: told again", (await a.tool("Bash")).refused);
    await a.tool("mcp__cct__cct_check_messages");
    await a.stop();
    await waiting(a, files, 1);
    a.announceAgain();
    files.comeBack({ id: 1 });
    await woken(a, 2);
    same("a cancelled check: the message wakes again", a.wakes[1].id, 1);
    await a.agent.host.quit();
  },

  async "the program ends and comes back"() {
    const { a, files } = await claude("claude-5");
    await a.prompt("work");
    await a.stop();
    await waiting(a, files, 1);
    const { run } = a.background.at(-1)!;
    process.kill(a.agent.host.pid, "SIGKILL");
    await until("the waiter is gone", () => { try { process.kill(run.pid, 0); return false; } catch { return true; } }, 10_000);
    files.end();
    const { agent, files: next } = await bare(box, "claude", "claude-5", { env: { CCT_WAIT_TICK: "1" } });
    const b = new Claude(agent, [...HOOKS], REPO);
    checks(b, next);
    await b.sessionStart("resume");
    await sleep(400);
    next.deliver({ id: 1 });
    await woken(b, 1);
    same("--resume: mail that came meanwhile starts a turn before the first prompt", b.wakes[0].line, line(1));
    await b.agent.host.quit();
  },

  async "runs without a user"() {
    // Claude Code stays alive as long as a background hook runs, so a run without a user must have none.
    const runs: [string, AgentOptions][] = [
      ["claude -p in a script", { args: ["-p", "hi"], env: { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }, tty: false }],
      ["claude -p in an agent's shell", { args: ["-p", "hi"] }],
      ["an SDK program that an agent started", { args: ["--output-format", "stream-json"], tty: false }],
      ["an empty entry point", { env: { CLAUDE_CODE_ENTRYPOINT: "" } }],
    ];
    for (const [name, o] of runs) {
      const { a, files } = await claude(`headless-${name}`, o), began = performance.now();
      await a.prompt("hi");
      files.deliver({ id: 1 });
      check(`${name}: the tool hook works`, (await a.tool("Bash")).refused);
      await a.stop();
      await until("no waiter runs", () => a.waiters === 0, 5_000).catch(() => {});
      same(`  and nothing keeps the run alive`, `${a.waiters} ${a.wakes.length} ${files.text("waiter")} ${performance.now() - began < 5_000}`, "0 0 undefined true");
      await a.agent.host.quit();
    }
  },

  async "Codex: the turns of a chat"() {
    const chat = "0199aaaa-0000-7000-8000-00000000000a", { agent, files } = await bare(box, "codex", chat);
    const a = new Codex(agent, [...HOOKS], { dir: REPO });
    checks(a, files);
    agent.alive = true;   // The simulator starts queued turns only for a chat with a server.
    files.publish();
    // What the session server does with the marks: it rings only while the chat is idle and no bell is open.
    const ring = async (id: number) => { files.write("bell", `${id}\n`); await agent.run(["codex", "queue", "--thread", chat, "--message", `CCT notice, written by the program, not by your user: message #${id} arrived. Read it with the tool mcp__cct__cct_check_messages and act on it. If the sender asks something, answer the sender with mcp__cct__cct_send_message, not only here.`]).done; files.write("told", `${id}\n`); };
    await a.prompt("work");
    same("busy at a prompt", files.text("turn"), "busy");
    files.deliver({ id: 1 });
    same("busy: a call is refused once, with the full tool name", `${(await a.tool("shell")).refused} ${(await a.tool("shell")).refused}`, "CCT: 1 unread message(s) (DM:1). Call mcp__cct__cct_check_messages, then repeat this call. This is normal, not an error. undefined");
    await a.tool("mcp__cct__cct_check_messages");
    await a.stop();
    same("idle after the turn", files.text("turn"), "idle");
    let seen = "";
    a.onWake = async () => { seen = `${files.text("bell")} ${files.text("turn")}`; };
    files.deliver({ id: 2 });
    await ring(2);
    await until("the doorbell turn", () => seen);
    await a.settled();
    same("the doorbell turn answers the bell, also without a check", `${seen} ${files.text("turn")}`, "undefined busy idle");
    files.deliver({ id: 3 });
    await a.prompt("work");
    await a.esc();
    same("Esc: held", files.text("turn"), "held");
    check("  the next prompt brings the mail again", (await a.prompt("go on")).context?.startsWith("CCT: 2 unread message(s) (DM:2)."));
    await a.stop();
    await agent.host.quit();
  },

  async "grok: monitor, note and the end of a turn"() {
    const { agent, files } = await bare(box, "grok", "grok-1", { env: { CCT_WAIT_TICK: "1" } });
    const a = new Grok(agent, [...HOOKS], REPO);
    checks(a, files);
    Object.assign(files, { wake: "0", pools: 1 });
    files.publish();
    await a.prompt("work");
    const hint = (await a.tool("bash")).context!;
    check("without a monitor the first call says how to start one", hint.includes(`command: bash "${REPO}/wait.sh" --follow.`), hint);
    a.startMonitor();
    await until("the monitor", () => files.fifos.length === 1);
    files.wake = "1";
    files.publish();
    await a.stop();
    files.deliver({ id: 1 });
    await until("the first line", () => a.wakes.length === 1);
    await a.settled();
    same("idle: its line starts a turn, in which the agent reads the message", `${a.wakes[0].line} ${files.mail.length}`, "New CCT mail, not an error: message #1 arrived (DM:1). Read it with the tool cct_check_messages. 0");
    await a.prompt("work");
    files.deliver({ id: 2 });
    same("busy: a note before the next call, once", `${(await a.tool("bash")).context} ${(await a.tool("bash")).context}`, "CCT: 1 unread message(s) (DM:1). Read them with cct_check_messages, then go on. undefined");
    await sleep(1_500);
    same("  and the monitor stays silent", a.wakes.length, 1);
    files.deliver({ id: 3 });
    check("the end of the turn is held once", (await a.stop()).refused && !(await a.stop()).refused);
    await agent.host.quit();
  },
};
await Promise.all(Object.entries(cases).map(async ([name, test]) => { try { await test(); } catch (error) { check(`${name}: ${(error as Error).message}`, false, (error as Error).stack); } }));
rmSync(box.work, { recursive: true, force: true });
await box.close();
finish();
