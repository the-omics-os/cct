// What the simulated programs share: the hook table of the package under test, running its rows, and the rules for wakes.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Env, Run } from "./host.ts";
import type { Agent } from "./sandbox.ts";

/** The shape of a row in shared/hook-table.ts. `timeout` in seconds. */
export interface HookRow {
  runtime: "claude" | "codex" | "grok"; event: string; matcher?: string;
  script: string; args?: readonly string[]; timeout: number; asyncRewake?: boolean;
}

// What the installer of 0.2.x writes; those versions have no table.
const OLD: HookRow[] = [
  { runtime: "claude", event: "PreToolUse", matcher: "", script: "hook.sh", timeout: 60 },
  { runtime: "codex", event: "SessionStart", matcher: "startup|resume", script: "session-start-codex.sh", timeout: 1 },
  { runtime: "codex", event: "UserPromptSubmit", script: "prompt-codex.sh", timeout: 1 },
  { runtime: "codex", event: "PreToolUse", matcher: ".*", script: "hook-codex.sh", timeout: 1 },
  { runtime: "grok", event: "PreToolUse", script: "hook-grok.sh", timeout: 3 },
  { runtime: "grok", event: "Stop", script: "hook-grok.sh", timeout: 3 },
];

/** The rows of a package, read from its own table. A table whose scripts do not exist yet does not count. */
export async function hookRows(root: string): Promise<HookRow[]> {
  const there = (rows: readonly HookRow[]) => rows.filter((row) => existsSync(join(root, row.script)));
  const table = join(root, "shared/hook-table.ts");
  if (existsSync(table)) {
    const { HOOKS } = await import(pathToFileURL(table).href) as { HOOKS: readonly HookRow[] };
    if (there(HOOKS).length === HOOKS.length) return [...HOOKS];
  }
  return there(OLD);
}

/** The command line that an installer writes for a row; the programs run it through a shell. */
export const hookCommand = (row: HookRow, dir: string) => [`/bin/bash "${dir}/${row.script}"`, ...row.args ?? []].join(" ");

export interface HookAnswer { refused?: string; context?: string }

/** One simulated session: the running hooks of an agent. */
export class HookRunner {
  readonly background: { run: Run; row: HookRow; began: number }[] = [];
  /** What follows the JSON on standard input. A hook must work with "" too: test both. */
  ending: "\n" | "" = "\n";
  /** `dir`: the folder in the command lines; `<CCT_DIR>/current` after an installation. */
  constructor(readonly agent: Agent, readonly rows: HookRow[], readonly dir = agent.root) {}

  violation(text: string): void { this.agent.box.violations.push(`${this.agent.key}: ${text}`); }

  /** Runs the foreground rows of an event and returns what they said, `background` gets the runs of the others. */
  async fire(runtime: HookRow["runtime"], event: string, input: object, o: { tool?: string; env?: Env; onBackground?(row: HookRow, run: Run): void } = {}): Promise<HookAnswer> {
    const answer: HookAnswer = {};
    const rows = this.rows.filter((row) => row.runtime === runtime && row.event === event
      && (o.tool === undefined || !row.matcher || new RegExp(`^(?:${row.matcher})$`).test(o.tool)));
    await Promise.all(rows.map(async (row) => {
      // bash hands over to a single command, as /bin/sh does on macOS, so $PPID and signals are those of the program. dash on Linux
      // stays in between; the tests of the hooks run that case by itself.
      const run = this.agent.run(["/bin/bash", "-c", hookCommand(row, this.dir)], { input: JSON.stringify(input) + this.ending, env: o.env, limit: Math.min(row.timeout * 1000, 2 ** 31 - 1) });
      if (row.asyncRewake && o.onBackground) { this.background.push({ run, row, began: Date.now() }); o.onBackground(row, run); return; }
      const { code, signal, stdout, stderr } = await run.done;
      if (code !== 0 || signal || stderr) this.violation(`${row.script} at ${event}: exit ${code} ${signal ?? ""} ${stderr}`);
      if (!stdout) return;
      let said: any;
      try { said = JSON.parse(stdout); } catch { this.violation(`${row.script} at ${event} printed no JSON: ${stdout}`); return; }
      const more = said.hookSpecificOutput;
      if (said.decision === "block" || more?.permissionDecision === "deny") answer.refused = more?.permissionDecisionReason ?? said.reason;
      if (more?.additionalContext) answer.context = [answer.context, more.additionalContext].filter(Boolean).join("\n");
    }));
    return answer;
  }
}

export interface Wake { line: string; id: number; at: number; busy: boolean }

/** The rules that no wake may break. `repeat`: this ID may come again, because its turn ended with an API error. */
export function wakeRule(wakes: Wake[], next: Wake, repeat: boolean): string | undefined {
  if (!repeat && wakes.some((wake) => wake.line === next.line)) return `the same wake line twice: ${next.line}`;
  if (!repeat && next.id && wakes.some((wake) => wake.id === next.id)) return `two wakes for message #${next.id}`;
  const last = [...wakes.slice(-7), next];
  if (last.length === 8 && last.every((wake, i) => !i || wake.at - last[i - 1].at < 5_000)) return "8 wakes, each within 5 s of the one before";
}
export const wakeOf = (line: string, busy: boolean): Wake => ({ line, id: Number(/#(\d+)/.exec(line)?.[1] ?? 0), at: Date.now(), busy });
