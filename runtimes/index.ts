// Which agent program started this server, and its adapter.
import { type Ancestor, ancestors, hostProcess } from "../session/host.ts";
import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import { grok } from "./grok.ts";
import { type HostProcess, RUNTIMES, type Runtime, type RuntimeName } from "./types.ts";

/** A program without an entry is still served by old-server.ts. */
const ADAPTERS: Partial<Record<RuntimeName, (host: HostProcess) => Runtime>> = { claude, codex, grok };

const named = (name: string | undefined): RuntimeName | undefined => RUNTIMES.find((runtime) => runtime === name);

/**
 * The nearest program above counts more than the environment, which a program passes on to those that it starts: Claude in a
 * shell of os also has AI_AGENT=os.
 */
export function detect(env: NodeJS.ProcessEnv, above: readonly Ancestor[]): RuntimeName {
  return named(env.CCT_RUNTIME) ?? above.map(({ name }) => named(name)).find(Boolean)
    ?? (env.CODEX_HOME ? "codex" : env.AI_AGENT === "os" ? "os" : "claude");
}

/** The adapter for this process, or the name of a program that has none. */
export function adapter(): Runtime | RuntimeName {
  const above = ancestors(), runtime = detect(process.env, above), create = ADAPTERS[runtime];
  if (!create) return runtime;
  const host = above.find(({ name }) => name === runtime) ?? above[0];
  return create(hostProcess(host?.pid ?? process.ppid, host?.tty ?? ""));
}
