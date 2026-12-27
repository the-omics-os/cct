// What the installers of all runtimes share.
import { chmodSync, existsSync, mkdirSync, readlinkSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { CCT_DIR, CONFIG_PATH, FIRED_DIR, INSTALL_PATH, SESSIONS_DIR, readConfig } from "../../shared/constants.ts";
import { HOOKS, type HookRow } from "../../shared/hook-table.ts";
import { HOOK_LINK, PKG_ROOT } from "../../shared/paths.ts";
import { atomicEdit, changes, ownedScript, plan, apply, readText, type Edit } from "../files.ts";
import { jsonEdit, readJson } from "../json-edit.ts";

export type Runtime = "claude" | "codex" | "os" | "grok";

export interface Context {
  install: boolean;
  project: boolean;
  dev: boolean;
  dryRun: boolean;
  /** Folder that hook and status line commands name. */
  dir: string;
  selected: readonly Runtime[];
}

export type Notes = (string | false | undefined)[];

/** What one runtime wants changed. Everything is read and transformed before the first write. */
export interface Change {
  edits: Edit[];
  /** Printed after the edits; a function sees what planning them found. */
  notes: Notes | ((hooksChanged: boolean) => Notes);
  /** The edit that holds the hook definitions, to see whether they changed. */
  hooks?: Edit;
  /** For a file that holds more than hooks: did planning change them? */
  hooksDiffer?: () => boolean;
  /** Claude: the settings file that gets or loses the wake hook. */
  settings?: string;
}

export const rowsOf = (runtime: HookRow["runtime"]) => HOOKS.filter((row) => row.runtime === runtime);

export const hookCommand = (dir: string, row: HookRow) =>
  [`/bin/bash "${join(dir, row.script)}"`, ...(row.args ?? [])].join(" ");

/** Claude and grok: replaces every hook of ours, in every event, by the rows. Equal hooks are left where they are. */
export function setJsonHooks(value: Record<string, any>, rows: readonly HookRow[], dir: string): void {
  const wanted = rows.map((row) => ({
    event: row.event,
    matcher: row.matcher,
    hook: { type: "command", command: hookCommand(dir, row), timeout: row.timeout, ...(row.asyncRewake ? { asyncRewake: true } : {}) },
  }));
  const ours = (hook: any) => ownedScript(hook?.command) !== undefined;
  const present = Object.entries<any>(value.hooks ?? {}).flatMap(([event, list]) =>
    (Array.isArray(list) ? list : []).flatMap((item) =>
      (item?.hooks ?? []).filter(ours).map((hook: any) => ({ event, matcher: item.matcher, hook }))));
  const order = (all: typeof wanted) => all.map((x) => JSON.stringify([x.event, x.matcher ?? null, x.hook.command])).sort();
  const byOrder = (all: typeof wanted) => [...all].sort((a, b) => order([a])[0].localeCompare(order([b])[0]));
  if (isDeepStrictEqual(byOrder(present), byOrder(wanted))) return;

  if (present.length) {
    for (const [event, list] of Object.entries<any>(value.hooks)) {
      if (!Array.isArray(list)) continue;
      let removed = false;
      const kept = list.flatMap((item) => {
        if (!Array.isArray(item?.hooks) || !item.hooks.some(ours)) return [item];
        removed = true;
        const hooks = item.hooks.filter((hook: any) => !ours(hook));
        return hooks.length ? [{ ...item, hooks }] : [];
      });
      if (!removed) continue;
      if (kept.length) value.hooks[event] = kept;
      else delete value.hooks[event];
    }
    if (!Object.keys(value.hooks).length) delete value.hooks;
  }
  for (const { event, matcher, hook } of wanted) {
    value.hooks ??= {};
    (value.hooks[event] ??= []).push({ ...(matcher === undefined ? {} : { matcher }), hooks: [hook] });
  }
}

export const DEFAULT_URL = "http://127.0.0.1:7888";

/**
 * Sessions read config.json themselves, and a copy in a runtime's settings goes stale. A copy is removed;
 * another value is somebody's intent: it is kept and reported.
 */
export function withoutCopies(env: Record<string, string>, path: string, notes: Notes, defaultUrl?: string): Record<string, string> {
  const config = readConfig(), next = { ...env };
  for (const [name, stored] of [["CCT_BROKER", config.broker], ["CCT_TOKEN", config.token]] as const) {
    if (next[name] === undefined) continue;
    if (next[name] === stored || (name === "CCT_BROKER" && next[name] === defaultUrl)) delete next[name];
    else notes.push(`Kept ${name} in ${path}: it differs from config.json and wins over it.`);
  }
  return next;
}

/** Does an MCP entry start a CCT server? */
export const runsServer = (entry: any): boolean => Array.isArray(entry?.args)
  && entry.args.some((arg: unknown) => typeof arg === "string" && /(^|\/)server\.(ts|js)$/.test(arg));

/** A foreign program under our name is replaced, but never silently. */
export function reportForeign(previous: any, path: string, notes: Notes): void {
  if (!previous || runsServer(previous)) return;
  notes.push(`Replaced the "cct" entry of ${path}, which named another program: ${JSON.stringify({ ...previous, env: undefined })}`);
}

// --- Files of CCT itself ---

export interface InstallState {
  schema: 1;
  roots: string[];
  runtimes: Record<string, { root: string; dev: boolean; hooks_changed_at: string | null; stop_in?: string[] }>;
}

export function prepareFolders(): void {
  for (const dir of [CCT_DIR, SESSIONS_DIR, FIRED_DIR]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  // It can hold a token, and 0.2.x wrote it readable for everybody.
  if (existsSync(CONFIG_PATH)) chmodSync(CONFIG_PATH, 0o600);
}

/** Hook commands name this link, so that they, and Codex's approval of them, survive an update. */
export function pointHookLink(): void {
  try {
    if (readlinkSync(HOOK_LINK) === PKG_ROOT) return;
  } catch {}
  const temporary = `${HOOK_LINK}.tmp-${process.pid}`;
  try { unlinkSync(temporary); } catch {}
  symlinkSync(PKG_ROOT, temporary);
  renameSync(temporary, HOOK_LINK);
}

export function record(context: Context, runtime: Runtime, change: Change, hooksChanged: boolean): void {
  if (!context.install && !existsSync(INSTALL_PATH)) return;
  atomicEdit(jsonEdit(INSTALL_PATH, (value) => {
    const state = value as InstallState;
    state.schema = 1;
    state.roots ??= [];
    state.runtimes ??= {};
    if (context.install) {
      if (!state.roots.includes(PKG_ROOT)) state.roots.push(PKG_ROOT);
      const previous = state.runtimes[runtime];
      state.runtimes[runtime] = {
        root: PKG_ROOT,
        dev: context.dev,
        hooks_changed_at: hooksChanged ? new Date().toISOString() : previous?.hooks_changed_at ?? null,
        ...(change.settings ? { stop_in: [...new Set([...(previous?.stop_in ?? []), change.settings])] } : {}),
      };
    } else if (change.settings) {
      const claude = state.runtimes[runtime];
      if (!claude) return;
      claude.stop_in = (claude.stop_in ?? []).filter((path) => path !== change.settings);
      if (!claude.stop_in.length) delete state.runtimes[runtime];
    } else {
      delete state.runtimes[runtime];
    }
  }, 0o600));
}

export const jsonAt = (path: string) => readJson(path, readText(path));

// --- Running a change ---

const secrets = () => {
  const { token, lan_token } = readConfig();
  return [token, lan_token, process.env.CCT_TOKEN].filter(Boolean) as string[];
};

function masked(line: string): string {
  let out = line.replace(/((?:CCT_TOKEN|lan_token|"token")"?\s*[:=]\s*")[^"]*"/g, '$1<token>"');
  for (const token of secrets()) out = out.replaceAll(token, "<token>");
  return out;
}

/** The lines that differ. Equal lines at both ends are cut first, so large files stay cheap. */
function difference(before: string, after: string): string[] {
  let a = before.split("\n"), b = after.split("\n");
  let start = 0, end = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  a = a.slice(start, a.length - end);
  b = b.slice(start, b.length - end);
  const common = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) common[i][j] = a[i] === b[j] ? common[i + 1][j + 1] + 1 : Math.max(common[i + 1][j], common[i][j + 1]);
  }
  const lines: string[] = [];
  for (let i = 0, j = 0; i < a.length || j < b.length;) {
    if (i < a.length && j < b.length && a[i] === b[j]) { i++; j++; }
    else if (j >= b.length || (i < a.length && common[i + 1][j] >= common[i][j + 1])) lines.push(`- ${a[i++]}`);
    else lines.push(`+ ${b[j++]}`);
  }
  return lines;
}

/** Returns whether the hook definitions changed. */
export function carryOut(context: Context, change: Change): boolean {
  const planned = change.edits.map((edit) => ({ edit, ...plan(edit) }));
  let hooksChanged = false;
  for (const item of planned) {
    if (context.dryRun) {
      if (!changes(item)) continue;
      console.log(`Would ${item.after === null ? "remove" : "change"} ${item.path}`);
      for (const line of difference(item.before ?? "", item.after ?? "")) console.log(`  ${masked(line)}`);
      continue;
    }
    const written = apply(item);
    if (written) console.log(`${item.after === null ? "Removed" : "Updated"} ${item.path}`);
    if (written && item.edit === change.hooks) hooksChanged = change.hooksDiffer?.() ?? true;
  }
  return hooksChanged;
}
