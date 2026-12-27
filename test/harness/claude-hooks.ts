// A simulated Claude Code session around a real server and the real hooks: turns, tool calls, Esc, /clear, /resume, wakes.
//
//   const a = await claude(box, "session-1");
//   await a.prompt("work"); const { refused } = await a.tool("Bash"); await a.stop();   // now idle, a waiter waits
//   await until("a wake", () => a.wakes.length === 1); await a.settled();               // the wake turn ran onWake() and stopped
//
// Hook inputs, the order of events and the text of a wake prompt follow recordings of Claude Code 2.1.358. It reports a violation, which makes
// box.close() fail, for two live waiters, a repeated wake, 8 wakes in a row and a hook that fails or prints no JSON.
import { randomUUID } from "node:crypto";
import { sleep } from "./env.ts";
import { type HookAnswer, HookRunner, hookRows, type Wake, wakeOf, wakeRule } from "./hooks.ts";
import type { Agent, AgentOptions, Sandbox } from "./sandbox.ts";

export interface ClaudeOptions extends AgentOptions { source?: "startup" | "resume"; dir?: string }

export class Claude extends HookRunner {
  /** The session ID that hooks get; it changes with /clear, /resume and /branch, while the environment of the server keeps the first. */
  session: string;
  busy = false;
  readonly wakes: Wake[] = [];
  /** The work of a turn that a wake started. The turn then ends with stop(), unless this function ended it otherwise. */
  onWake: (line: string) => Promise<unknown> = () => this.tool("mcp__cct__cct_check_messages");
  private lines: string[] = [];
  private failed = new Set<number>();
  private since = 0;
  private turn: Promise<void> = Promise.resolve();

  constructor(agent: Agent, rows: ConstructorParameters<typeof HookRunner>[1], dir?: string) { super(agent, rows, dir); this.session = agent.key; }

  private send(event: string, fields: object, tool?: string): Promise<HookAnswer> {
    const input = { session_id: this.session, transcript_path: `${this.agent.env.HOME}/.claude/projects/work/${this.session}.jsonl`, cwd: this.agent.box.work, permission_mode: "auto", hook_event_name: event, ...fields };
    // Claude Code names itself to its hooks. A hook needs that where /bin/sh stays in between, as dash on Linux does.
    return this.fire("claude", event, input, { tool, env: { CLAUDE_PID: String(this.agent.host.pid) }, onBackground: (_row, run) => void this.watch(event, run) });
  }

  private async watch(event: string, run: { done: Promise<{ code: number; signal: string | null; stderr: string }>; ended: boolean }): Promise<void> {
    const grace = (Number(this.agent.env.CCT_WAIT_TICK ?? 5) + 2) * 1000;
    setTimeout(() => {   // Of two waiters that started together one leaves at its next look.
      const live = this.background.filter((entry) => !entry.run.ended && Date.now() - entry.began >= grace);
      if (live.length > 1) this.violation(`${live.length} live waiters`);
    }, grace + 50).unref();
    const { code, signal, stderr } = await run.done;
    if (code === 2) return this.wake(stderr.trim());
    if (code !== 0 && !signal) this.violation(`the waiter of ${event} ended with ${code} ${stderr}`);   // A signal comes from the end of the program or the test.
  }

  private wake(line: string): void {
    const wake = wakeOf(line, this.busy);
    const broken = wakeRule(this.wakes.slice(this.since), wake, this.failed.delete(wake.id));
    if (broken) this.violation(broken);
    this.wakes.push(wake);
    this.lines.push(line);
    if (!this.busy) this.startWakeTurn();
  }
  private startWakeTurn(): void {
    const line = this.lines.shift()!;
    this.busy = true;
    this.turn = (async () => {
      await this.send("UserPromptSubmit", { prompt: `<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "Stop": ${line}\n\n</system-reminder>` });
      await this.onWake(line);
      if (this.busy) await this.stop();
    })();
  }

  /**
   * Earlier wakes may come again. SessionStart does this by itself; a test calls it where only it knows that a message comes back:
   * a check that was cancelled, a restored database.
   */
  announceAgain(): void { this.since = this.wakes.length; }

  /** Waits until no wake turn runs. */
  async settled(): Promise<void> { for (let turn; turn !== this.turn;) { turn = this.turn; await turn; } }

  /** The user writes. `context` is what hooks add to the prompt. */
  prompt(text: string): Promise<HookAnswer> { this.busy = true; return this.send("UserPromptSubmit", { prompt: text }); }

  /** A tool call with its hook. A tool of CCT then really runs: `text`. `lines`: wake lines that Claude gets at this tool boundary. */
  async tool(name: string, args: object = {}, fields: object = {}): Promise<HookAnswer & { text?: string; lines: string[] }> {
    const answer = await this.send("PreToolUse", { ...fields, tool_name: name, tool_input: args, tool_use_id: `toolu_${randomUUID().slice(0, 8)}` }, name);
    const mine = /^mcp__cct__(.+)$/.exec(name)?.[1];
    if (mine && answer.refused) this.violation(`a CCT tool was refused: ${answer.refused}`);
    const text = mine ? await this.agent.tool(mine, args) : undefined;
    return { ...answer, text, lines: this.lines.splice(0) };
  }

  private async end(event: "Stop" | "StopFailure", fields: object): Promise<void> {
    await this.send(event, fields);
    this.busy = false;
    if (this.lines.length) this.startWakeTurn();   // It arrived after the last tool boundary.
  }
  /** The turn ends. */
  stop(): Promise<void> { return this.end("Stop", { stop_hook_active: false, last_assistant_message: "done" }); }
  /** The turn ends with an API error. */
  stopFailure(): Promise<void> {
    const last = this.wakes.at(-1);
    if (last) this.failed.add(last.id);
    return this.end("StopFailure", { error: "overloaded" });
  }
  /** The user stops the turn: no Stop event, a running call is cancelled. */
  async esc(): Promise<void> {
    this.agent.cancelOpen();
    await this.send("Interrupt", { source: "user" });
    this.busy = false;
  }

  /** SessionStart as the program sends it: `clear`, `resume`, `fork` with a new session ID in the running window, `compact` with the old one. */
  async sessionStart(source: "startup" | "resume" | "clear" | "fork" | "compact", session = source === "clear" || source === "fork" ? randomUUID() : this.session): Promise<void> {
    this.session = session;
    if (source !== "startup") this.announceAgain();
    await this.send("SessionStart", { source, model: "claude-haiku-5-5" });
  }
  /** The program was closed or killed: a new process with `--resume <session>`. In a program that still runs only the server starts again. */
  async resume(session = this.session): Promise<void> {
    if (!this.agent.host.alive) {
      this.agent.env.CLAUDE_CODE_SESSION_ID = session;
      this.busy = false;
      await this.agent.startHost();
      await this.sessionStart("resume", session);
      await sleep(200);
    }
    await this.agent.start();
  }
  get waiters(): number { return this.background.filter((entry) => !entry.run.ended).length; }
}

/** Starts the program, its SessionStart hooks and 0.2 s later the server, as Claude Code does. */
export async function claude(box: Sandbox, key: string, o: ClaudeOptions = {}): Promise<Claude> {
  const agent = box.prepare(key, { ...o, runtime: "claude" });
  const session = new Claude(agent, await hookRows(agent.root), o.dir);
  await agent.startHost();
  await session.sessionStart(o.source ?? "startup");
  await sleep(200);
  await agent.start();
  return session;
}
