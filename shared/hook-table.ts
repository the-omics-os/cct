// The hooks CCT installs. Installers, doctor and tests read this table and repeat none of it.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { INSTALL_PATH } from "./constants.ts";

export interface HookRow {
  runtime: "claude" | "codex" | "grok";
  event: string;
  matcher?: string;
  script: string;
  args?: readonly string[];
  /** Seconds. */
  timeout: number;
  asyncRewake?: boolean;
}

// 14 days: the waiter runs beside an idle session. A JavaScript timer above 24.8 days would fire at once.
const WAKE = { script: "wait.sh", args: ["--hook"], asyncRewake: true, timeout: 1_209_600 } as const;

export const HOOKS: readonly HookRow[] = [
  { runtime: "claude", event: "PreToolUse", matcher: "", script: "hook.sh", timeout: 5 },
  { runtime: "claude", event: "UserPromptSubmit", script: "hook.sh", timeout: 5 },
  { runtime: "claude", event: "Interrupt", script: "hook.sh", timeout: 5 },
  { runtime: "claude", event: "Stop", ...WAKE },
  { runtime: "claude", event: "StopFailure", ...WAKE },
  { runtime: "claude", event: "SessionStart", ...WAKE },
  // Codex skips a changed hook until the user approves it. One script for all events keeps these lines stable.
  { runtime: "codex", event: "SessionStart", script: "hook-codex.sh", timeout: 5 },
  { runtime: "codex", event: "UserPromptSubmit", script: "hook-codex.sh", timeout: 5 },
  { runtime: "codex", event: "PreToolUse", matcher: ".*", script: "hook-codex.sh", timeout: 5 },
  { runtime: "codex", event: "Stop", script: "hook-codex.sh", timeout: 5 },
  { runtime: "codex", event: "Interrupt", script: "hook-codex.sh", timeout: 3 }, // Codex allows no more
  { runtime: "grok", event: "PreToolUse", script: "hook-grok.sh", timeout: 5 },
  { runtime: "grok", event: "Stop", script: "hook-grok.sh", timeout: 5 },
];

/** Did `cct install` write the wake hook into settings that a Claude session in `cwd` loads? */
export function claudeWakeInstalled(cwd: string): boolean {
  let files: unknown;
  try {
    files = JSON.parse(readFileSync(INSTALL_PATH, "utf-8")).runtimes.claude.stop_in;
  } catch {}
  if (!Array.isArray(files)) return false;
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (files.includes(join(dir, ".claude", "settings.json"))) return true;
    if (dir === dirname(dir)) return files.includes(join(homedir(), ".claude", "settings.json"));
  }
}
