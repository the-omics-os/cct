// Every write to a configuration file, and the rule that says which entries are ours.
import {
  closeSync, copyFileSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, renameSync, statSync, unlinkSync, writeFileSync, chmodSync, chownSync, existsSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { INSTALL_PATH } from "../shared/constants.ts";
import { HOOK_LINK } from "../shared/paths.ts";

const KEEP_BACKUPS = 5;
const ATTEMPTS = 3;

/** An error whose message is all the user needs. */
export class Fail extends Error {}

/** `transform` gets null for a missing file; a result of null removes the file. */
export interface Edit {
  path: string;
  transform(text: string | null): string | null;
  /** Mode of the file if it has to be another than the present one. */
  mode?: number;
}

export interface Planned extends Edit {
  target: string;
  before: string | null;
  after: string | null;
}

/** The file that a write to `path` changes: links are followed, also to files that do not exist yet. */
export function writeTarget(path: string, depth = 0): string {
  if (depth > 64) throw new Fail(`Cannot safely resolve config path: ${path}`);
  const absolute = resolve(path);
  try {
    if (lstatSync(absolute).isSymbolicLink()) return writeTarget(resolve(dirname(absolute), readlinkSync(absolute)), depth + 1);
    return realpathSync(absolute);
  } catch (error: any) {
    if (error.code !== "ENOENT") throw error;
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(writeTarget(parent, depth + 1), basename(absolute));
  }
}

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function readText(path: string): string | null {
  try {
    return UTF8.decode(readFileSync(path));
  } catch (error: any) {
    if (error.code === "ENOENT") return null;
    // Read with replacement characters, it would be written back damaged.
    if (error.code === "ERR_ENCODING_INVALID_ENCODED_DATA") throw new Fail(`${path} is not valid UTF-8; nothing changed.`);
    throw error;
  }
}

export function plan(edit: Edit): Planned {
  const target = writeTarget(edit.path);
  const before = readText(target);
  return { ...edit, target, before, after: edit.transform(before) };
}

export const changes = (planned: Planned) => planned.after !== planned.before;

function backup(target: string): void {
  const folder = dirname(target), prefix = `${basename(target)}.cct-`;
  for (let time = Date.now(); ; time++) {
    const stamp = new Date(time).toISOString().replace(/[-:]/g, "").replace("T", "-").replace(".", "-").slice(0, -1);
    try {
      copyFileSync(target, join(folder, `${prefix}${stamp}.bak`), constants.COPYFILE_EXCL);
      break;
    } catch (error: any) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  const all = readdirSync(folder).filter((name) => name.startsWith(prefix) && name.endsWith(".bak")).sort();
  for (const name of all.slice(0, -KEEP_BACKUPS)) unlinkSync(join(folder, name));
}

/** `beforeRename` exists for tests of the moment between writing and replacing. */
export function apply(planned: Planned, { beforeRename }: { beforeRename?: () => void } = {}): boolean {
  let { before, after } = planned;
  const { target, path, transform, mode } = planned;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    if (after === before) return false;
    if (before !== null) backup(target);
    mkdirSync(dirname(target), { recursive: true });
    const temporary = `${target}.cct-tmp-${process.pid}`;
    try {
      if (after !== null) {
        const present = before === null ? undefined : statSync(target);
        const fileMode = mode ?? (present ? present.mode & 0o777 : 0o600);
        const file = openSync(temporary, "w", fileMode);
        try {
          writeFileSync(file, after); // writeSync may stop halfway on a full disk without an error
          fsyncSync(file);
        } finally {
          closeSync(file);
        }
        chmodSync(temporary, fileMode); // the umask applies to open
        // On macOS "sudo cct install" edits the files of the user, who must stay their owner.
        if (present && process.getuid?.() === 0) chownSync(temporary, present.uid, present.gid);
      }
      beforeRename?.();
      const current = readText(target);
      if (current !== before) {
        before = current;
        after = transform(current);
        continue;
      }
      if (after === null) unlinkSync(target);
      else renameSync(temporary, target);
      try {
        const folder = openSync(dirname(target), "r");
        try { fsyncSync(folder); } finally { closeSync(folder); }
      } catch {}
      return true;
    } finally {
      try { unlinkSync(temporary); } catch {}
    }
  }
  throw new Fail(`${path} is being changed by another program. Close it and run the command again.`);
}

export const atomicEdit = (edit: Edit, options?: { beforeRename?: () => void }) => apply(plan(edit), options);

// --- Ownership ---

export const HOOK_SCRIPTS = [
  "hook.sh", "hook-codex.sh", "hook-grok.sh", "wait.sh", "prompt-codex.sh", "session-start-codex.sh", "statusline-grok.sh",
] as const;

function installedRoots(): string[] {
  try {
    const { roots } = JSON.parse(readFileSync(INSTALL_PATH, "utf-8"));
    return Array.isArray(roots) ? roots : [];
  } catch {
    return [];
  }
}

function packageName(folder: string): string | undefined {
  for (let dir = folder; ; dir = dirname(dir)) {
    const text = (() => { try { return readFileSync(join(dir, "package.json"), "utf-8"); } catch { return null; } })();
    if (text !== null) {
      try { return JSON.parse(text).name; } catch { return undefined; }
    }
    if (dir === dirname(dir)) return undefined;
  }
}

/** Is this one of CCT's files? A name alone is not enough: other tools have a hook.sh too. */
export function isOwnedFile(path: string, names: readonly string[]): boolean {
  if (!isAbsolute(path) || !names.includes(basename(path))) return false;
  const folder = dirname(path);
  const root = basename(folder) === "dist" ? dirname(folder) : folder;
  if (folder === HOOK_LINK || installedRoots().includes(root)) return true;
  const owner = packageName(folder);
  if (owner === "@omicsos/cct") return true;
  // The name of a folder only speaks for a deleted installation, not for a program of somebody else that is still there.
  if (owner !== undefined && owner !== "cct" && existsSync(path)) return false;
  return folder.split(sep).some((part) => part === "cct" || part.startsWith("cct-")) || root.endsWith(join("@omicsos", "cct"));
}

export const expandHome = (path: string) => path.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, homedir());

/** The script that a hook command runs, if it is one of ours. */
export function ownedScript(command: unknown): string | undefined {
  if (typeof command !== "string") return;
  const words = [...command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2] ?? match[3]);
  if (/^(\/(usr\/)?bin\/)?(ba)?sh$/.test(words[0] ?? "")) words.shift();
  // 0.2.x wrote Codex hooks without quotes, also when the path has spaces.
  const whole = /\s\//.test(command) ? "" : command;
  return [words[0] ?? "", whole].map((path) => expandHome(path)).find((path) => isOwnedFile(path, HOOK_SCRIPTS));
}
