// Facts about processes and the project folder. A PID alone can name another process later, so start times count too.
import { execFile, spawnSync } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import { basename } from "node:path";
import type { HostProcess } from "../runtimes/types.ts";

const MAX_STEPS = 12;

export interface Ancestor { pid: number; name: string; tty: string }

const ps = (pid: number, fields: string[], env = process.env): string =>
  spawnSync("ps", ["-ww", ...fields.flatMap((field) => ["-o", `${field}=`]), "-p", String(pid)], { encoding: "utf8", env }).stdout?.trim() ?? "";

/** Node 24 on Linux calls every process MainThread. Then the first word of the command counts. */
const program = (pid: number, comm: string): string => (comm.endsWith("MainThread") ? commandLine(pid).split(/\s/, 1)[0] : comm);

/** The processes above this one, nearest first. */
export function ancestors(): Ancestor[] {
  const found: Ancestor[] = [];
  for (let pid = process.ppid; pid > 1 && found.length < MAX_STEPS;) {
    // `comm` comes last: anywhere else macOS cuts it after 16 characters.
    const match = /^(\d+)\s+(\S+)\s+(.+)$/.exec(ps(pid, ["ppid", "tty", "comm"]));
    if (!match) break;
    found.push({ pid, tty: match[2], name: basename(program(pid, match[3])) });
    pid = Number(match[1]);
  }
  return found;
}

export function alive(pid: number): boolean {
  if (!(pid > 0)) return false;   // 0 would mean the own process group
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export const hasTerminal = (tty: string): boolean => !["", "-", "?", "??"].includes(tty);

/**
 * Was the program started for one answer? wait.sh tests the same: a word --print, or a group of short flags with p. `ps` shows no quotes, and a
 * prompt may say `mkdir -p`. It begins at the first word that is neither an option nor a path and does not follow an option.
 */
export function isOneShot(command: string): boolean {
  const words = command.split(/\s+/), prompt = words.findIndex((word, i) => i > 0 && !/^[-/]/.test(word) && !words[i - 1].startsWith("-"));
  return words.includes("--print") || words.slice(0, prompt < 0 ? undefined : prompt).some((word) => /^-[A-Za-z]*p[A-Za-z]*$/.test(word));
}

export const commandLine = (pid: number): string => ps(pid, ["command"]);
/** Path of the program, or only its name. */
export const programPath = (pid: number): string => program(pid, ps(pid, ["comm"]));

/** The folder that a process runs in, undefined if the system does not tell. */
export function folderOf(pid: number): string | undefined {
  try { return readlinkSync(`/proc/${pid}/cwd`); } catch {}
  // A program may pass on a PATH without the folder that has lsof on macOS.
  const env = { ...process.env, PATH: `${process.env.PATH ?? ""}:/usr/sbin` };
  const { stdout } = spawnSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { encoding: "utf8", env, timeout: 2_000 });
  return /^n(\/.*)$/m.exec(stdout ?? "")?.[1];
}

// --- Start times ---

/** Clock ticks between the start of the computer and that of the process; "" where there is no /proc. */
function startTicks(pid: number): string {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "";
  } catch {
    return "";
  }
}

/** In the form of 0.2.x. A broker of that version compares the text and takes a session with another form for dead. */
export function pidStart(pid: number): string {
  return startTicks(pid) || ps(pid, ["lstart"]).replace(/\s+/g, "_") || String(Date.now());
}

/** Start time in ms, 0 if it is not known. */
export function startedAt(pid: number): number {
  const ticks = startTicks(pid);
  if (ticks) return (Number(/^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1] ?? 0) + Number(ticks) / 100) * 1_000;
  return Date.parse(`${ps(pid, ["lstart"], { ...process.env, LC_ALL: "C", TZ: "UTC" })} UTC`) || 0;
}

export const hostProcess = (pid: number, tty: string): HostProcess => ({ pid, tty, pidStart: pidStart(pid), startedAt: startedAt(pid) });

// --- Project ---

export async function gitInfo(cwd: string): Promise<{ git_root?: string; git_branch?: string }> {
  const git = (...args: string[]) => new Promise<string | undefined>((resolve) => {
    execFile("git", args, { cwd, timeout: 2_000 }, (error, stdout) => resolve(error ? undefined : stdout.trim() || undefined));
  });
  const [git_root, git_branch] = await Promise.all([git("rev-parse", "--show-toplevel"), git("rev-parse", "--abbrev-ref", "HEAD")]);
  return { git_root, git_branch };
}
