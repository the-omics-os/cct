// A simulated os session: the real server and the real CCT extension in one fake host process named "os" (os-sim.mjs), with a model that
// the test plays. Message bodies reach the model through the extension, so `requests` shows what an agent would have read.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO, until } from "./env.ts";
import type { Agent, AgentOptions, Sandbox } from "./sandbox.ts";

export interface OsOptions extends AgentOptions { extension?: string }
export interface OsRequest { trigger: "user" | "extension"; text: string }
export interface OsModel { stopReason: "stop" | "toolUse" | "error"; errorMessage?: string; hold?: boolean }

export class Os {
  /** One entry per model request: who started the run, and the complete text in its context. */
  readonly requests: OsRequest[] = [];
  /** Runs that ended. */
  settledRuns = 0;
  footer = "";
  readonly notes: string[] = [];
  ready = false;
  constructor(readonly agent: Agent) {
    agent.host.onOs = (message) => {
      if (message.event === "ready") this.ready = true;
      if (message.event === "status" && message.key === "cct") this.footer = message.value ?? "";
      if (message.event === "notify") this.notes.push(message.text);
      if (message.event === "settled") this.settledRuns++;
      if (message.event === "request") this.requests.push({ trigger: message.trigger, text: message.messages.map((part: any) => typeof part.content === "string" ? part.content : "").join("\n") });
    };
  }
  private call(call: string, value?: unknown): void { this.agent.host.say({ kind: "os", call, value }); }
  prompt(text: string): void { this.call("prompt", text); }
  /** How the model answers from now on; `hold` keeps the turn open until release() or esc(). */
  model(value: OsModel): void { this.call("model", value); }
  release(): void { this.call("release"); }
  esc(): void { this.call("esc"); }
  command(name: string, args = ""): void { this.call("command", { name, args }); }
}

export async function os(box: Sandbox, key: string, o: OsOptions = {}): Promise<Os> {
  const agent = box.prepare(key, { ...o, runtime: "os" });
  await agent.startHost();
  const session = new Os(agent);
  agent.host.say({ kind: "os", session: key, extension: pathToFileURL(o.extension ?? join(agent.root, "os-extension.ts")).href, loader: pathToFileURL(join(REPO, "node_modules/tsx/dist/esm/api/index.mjs")).href });
  await until("the os extension", () => session.ready);
  await agent.start();
  return session;
}
