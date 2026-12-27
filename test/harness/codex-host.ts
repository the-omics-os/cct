// A simulated Codex chat around a real server and the real hooks, with `codex queue`.
//
//   const a = await codex(box, "0199...");             // the chat ID; the server learns it from _meta of the first tool call
//   await a.prompt("work"); await a.tool("shell"); await a.stop();
//   await until("the doorbell", () => a.doorbells.length === 1); await a.settled();
//
// `<root>/bin/codex` stands first in PATH (guard.mjs). It notes `queue` calls in <root>/codex-queue, and codexMode() tells it to work,
// to fail or to hang. As the real program does, a queued line starts a turn when the chat is idle, waits for the end of the running turn,
// and is held after Esc until the user writes.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type HookAnswer, HookRunner, hookRows, type Wake, wakeOf, wakeRule } from "./hooks.ts";
import type { Agent, AgentOptions, Sandbox } from "./sandbox.ts";

export interface CodexOptions extends AgentOptions {
  dir?: string;
  /** `false`: the user has not approved the hooks, so none runs. */
  hooks?: boolean;
  /** Fields that this version of Codex does not send in `_meta`. */
  omit?: ("threadId" | "sessionId" | "turn_trigger")[];
  /** This server belongs to a subagent of the chat, with a thread of its own. */
  thread?: string;
}

export const codexMode = (box: Sandbox, mode: "ok" | "fail" | "hang") => writeFileSync(join(box.root, "codex-mode"), mode);
/** The arguments of every `codex queue` call in this sandbox. */
export function codexQueue(box: Sandbox): { mode: string; argv: string[] }[] {
  try { return readFileSync(join(box.root, "codex-queue"), "utf8").trim().split("\n").map((line) => JSON.parse(line)); } catch { return []; }
}

export class Codex extends HookRunner {
  busy = false;
  private held = false;
  private started = false;
  private trigger: "user" | "queue" = "user";
  /** Lines that `codex queue` accepted for this chat. */
  readonly doorbells: Wake[] = [];
  onWake: (line: string) => Promise<unknown> = () => this.tool("mcp__cct__cct_check_messages");
  private queued: string[] = [];
  private seen = 0;
  private turn: Promise<void> = Promise.resolve();

  constructor(agent: Agent, rows: ConstructorParameters<typeof HookRunner>[1], private options: CodexOptions) {
    super(agent, options.hooks === false ? [] : rows, options.dir);
    agent.meta = () => this.meta();
    setInterval(() => this.look(), 100).unref();
  }
  private meta(): object {
    const session = this.agent.key, thread = this.options.thread ?? session, omit = new Set<string>(this.options.omit);
    const turn = { session_id: session, thread_id: thread, turn_trigger: this.trigger, codex_version: this.options.clientInfo?.version ?? "0.177.4" };
    const all = { threadId: thread, sessionId: session, "x-codex-turn-metadata": Object.fromEntries(Object.entries(turn).filter(([name]) => !omit.has(name))) };
    return Object.fromEntries(Object.entries(all).filter(([name]) => !omit.has(name)));
  }

  private look(): void {
    const calls = codexQueue(this.agent.box);
    for (const { mode, argv } of calls.slice(this.seen)) {
      const field = (name: string) => argv[argv.indexOf(name) + 1];
      if (mode !== "ok" || field("--thread") !== this.agent.key) continue;
      const wake = wakeOf(field("--message"), this.busy), broken = wakeRule(this.doorbells, wake, false);
      if (broken) this.violation(broken);
      this.doorbells.push(wake);
      this.queued.push(wake.line);
    }
    this.seen = calls.length;
    if (!this.busy && !this.held && this.queued.length && this.agent.alive) this.startQueuedTurn();
  }
  private startQueuedTurn(): void {
    const line = this.queued.shift()!;
    this.busy = true;
    this.turn = (async () => {
      this.trigger = "queue";
      await this.submit(line);
      await this.onWake(line);
      if (this.busy) await this.stop();
    })();
  }
  async settled(): Promise<void> { for (let turn; turn !== this.turn;) { turn = this.turn; await turn; } }

  private send(event: string, fields: object, tool?: string): Promise<HookAnswer> {
    return this.fire("codex", event, { session_id: this.agent.key, cwd: this.agent.box.work, hook_event_name: event, model: "gpt-6-luna", ...fields }, { tool });
  }
  private async submit(text: string): Promise<HookAnswer> {
    if (!this.started) { this.started = true; await this.send("SessionStart", { source: "startup" }); }   // At the first turn, not when the window opens.
    return this.send("UserPromptSubmit", { prompt: text });
  }

  prompt(text: string): Promise<HookAnswer> { this.busy = true; this.held = false; this.trigger = "user"; return this.submit(text); }
  async tool(name: string, args: object = {}, fields: object = {}): Promise<HookAnswer & { text?: string }> {
    const answer = await this.send("PreToolUse", { ...fields, tool_name: name, tool_input: args }, name);
    const mine = /^mcp__cct__(.+)$/.exec(name)?.[1];
    if (mine && answer.refused) this.violation(`a CCT tool was refused: ${answer.refused}`);
    return { ...answer, text: mine ? await this.agent.tool(mine, args) : undefined };
  }
  async stop(): Promise<void> { await this.send("Stop", { stop_hook_active: false }); this.busy = false; }
  async esc(): Promise<void> { this.agent.cancelOpen(); await this.send("Interrupt", {}); this.busy = false; this.held = true; }
}

export async function codex(box: Sandbox, chat: string, o: CodexOptions = {}): Promise<Codex> {
  const agent = box.prepare(chat, { ...o, runtime: "codex", identify: false });
  const session = new Codex(agent, await hookRows(agent.root), o);
  await agent.start();
  if (o.identify !== false) await agent.identify();
  return session;
}
