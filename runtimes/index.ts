// Which agent program started this server, and its adapter.
import { type Ancestor, ancestors, hostProcess } from "../session/host.ts";
import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import { grok } from "./grok.ts";
import { os } from "./os.ts";
import { type HostProcess, RUNTIMES, type Runtime, type RuntimeName } from "./types.ts";

const ADAPTERS: Record<RuntimeName, (host: HostProcess) => Runtime> = { claude, codex, grok, os };

const named = (name: string | undefined): RuntimeName | undefined => RUNTIMES.find((runtime) => runtime === name);

/**
 * The nearest program above counts more than the environment, which a program passes on to those that it starts: Claude in a
 * shell of os also has AI_AGENT=os.
 */
export function detect(env: NodeJS.ProcessEnv, above: readonly Ancestor[]): RuntimeName {
  return named(env.CCT_RUNTIME) ?? above.map(({ name }) => named(name)).find(Boolean)
    ?? (env.CODEX_HOME ? "codex" : env.AI_AGENT === "os" ? "os" : "claude");
}

/** The adapter for this process. */
export function adapter(): Runtime {
  const above = ancestors(), runtime = detect(process.env, above);
  const host = above.find(({ name }) => name === runtime) ?? above[0];
  return ADAPTERS[runtime](hostProcess(host?.pid ?? process.ppid, host?.tty ?? ""));
}
