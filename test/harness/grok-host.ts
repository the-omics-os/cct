// A simulated grok session around a real server and the real hooks: notes before tool calls, the gate at the end of a turn, the monitor.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Run } from "./host.ts";
import { type HookAnswer, HookRunner, hookRows, type Wake, wakeOf, wakeRule } from "./hooks.ts";
import type { Agent, AgentOptions, Sandbox } from "./sandbox.ts";

export interface GrokOptions extends AgentOptions { dir?: string }

export class Grok extends HookRunner {
  busy = false;
  monitor?: Run;
  /** Lines of the monitor; each one starts a turn when the session is idle. */
  readonly wakes: Wake[] = [];
  onWake: (line: string) => Promise<unknown> = () => this.tool("cct__cct_check_messages");
  private lines: string[] = [];
  private turn: Promise<void> = Promise.resolve();

  /** grok also loads the hooks of Claude Code; with GROK_HOOK_EVENT set they must say nothing. */
  private async send(event: "pre_tool_use" | "stop", fields: object, tool?: string): Promise<HookAnswer> {
    const input = { hookEventName: event, sessionId: this.agent.key, cwd: this.agent.box.work, ...fields };
    const name = event === "stop" ? "Stop" : "PreToolUse", o = { tool, env: { GROK_HOOK_EVENT: event } };
    const [answer, foreign] = await Promise.all([this.fire("grok", name, input, o), this.fire("claude", name, input, o)]);
    if (foreign.refused || foreign.context) this.violation(`a Claude hook spoke under grok: ${foreign.refused ?? foreign.context}`);
    return answer;
  }

  async prompt(_text: string): Promise<void> { this.busy = true; }
  /** `context`: the note of a hook. A tool of CCT (`cct__...`) then really runs. */
  async tool(name: string, args: object = {}): Promise<HookAnswer & { text?: string }> {
    const answer = await this.send("pre_tool_use", { toolName: name, toolInput: args }, name);
    const mine = /^cct__(.+)$/.exec(name)?.[1];
    return { ...answer, text: mine ? await this.agent.tool(mine, args) : undefined };
  }
  /** The turn ends, unless the hook holds it: then `refused` is the reason, the turn goes on and the next stop() is final. */
  async stop(): Promise<HookAnswer> {
    const answer = await this.send("stop", { reason: "end_turn", stopHookActive: this.holding });
    if (answer.refused && this.holding) this.violation("the end of a turn was held twice");
    this.holding = !!answer.refused;
    if (!answer.refused) { this.busy = false; if (this.lines.length) this.startWakeTurn(); }
    return answer;
  }
  private holding = false;

  /** What the agent does with the monitor tool, persistent: true. */
  startMonitor(): void {
    const old = join(this.dir, "monitor-grok.sh");
    const command = existsSync(old) && !existsSync(join(this.agent.env.CCT_DIR, "sessions")) ? `bash "${old}" ${this.agent.id}` : `bash "${this.dir}/wait.sh" --follow`;
    let rest = "";
    // bash as in HookRunner: ending the run has to reach the monitor.
    this.monitor = this.agent.run(["/bin/bash", "-c", command], { output: (name, text) => {
      if (name !== "stdout") return;
      const lines = (rest + text).split("\n");
      rest = lines.pop()!;
      for (const line of lines.filter(Boolean)) this.wake(line);
    } });
  }
  private wake(line: string): void {
    const wake = wakeOf(line, this.busy), broken = wake.id ? wakeRule(this.wakes, wake, false) : undefined;   // Lines of 0.2.x hold no number and may repeat.
    if (broken) this.violation(broken);
    this.wakes.push(wake);
    this.lines.push(line);
    if (!this.busy) this.startWakeTurn();
  }
  private startWakeTurn(): void {
    const line = this.lines.shift()!;
    this.busy = true;
    this.turn = (async () => { await this.onWake(line); while (this.busy && (await this.stop()).refused); })();
  }
  async settled(): Promise<void> { for (let turn; turn !== this.turn;) { turn = this.turn; await turn; } }
}

export async function grok(box: Sandbox, key: string, o: GrokOptions = {}): Promise<Grok> {
  const agent: Agent = await box.agent(key, { ...o, runtime: "grok" });
  return new Grok(agent, await hookRows(agent.root), o.dir);
}
