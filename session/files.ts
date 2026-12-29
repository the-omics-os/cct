// The files through which hooks, waiters, status lines and other servers of this session learn what this one knows.
// Every file is written under a temporary name and renamed, so nobody reads half a line. A write that fails, for example on
// a full disk, is tried again at the next change and stops nothing.
import {
  chmodSync, closeSync, constants, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, writeSync,
} from "node:fs";
import { join } from "node:path";
import type { InboxState, Runtime } from "../runtimes/types.ts";
import { CCT_DIR, DAY_MS, FIRED_DIR, FLAGS_DIR, PIDMAP_DIR, SESSIONS_DIR } from "../shared/constants.ts";
import { isPoolName } from "../shared/message-rules.ts";
import { type UnreadEntry, formatUnreadFlag } from "../shared/unread-flag.ts";
import { alive } from "./host.ts";

const KEEP_MS = 30 * DAY_MS;
/** Hooks of 0.2.x and the footer of os ignore a flag that is older than 30 s. */
const FLAG_RENEW_MS = 10_000;
const LABEL_MAX = 5;

export const read = (path: string): string => {
  try { return readFileSync(path, "utf8").trim(); } catch { return ""; }
};
/** What a hook noted: the first line. After it can stand the rest of a longer old text, see put() in hook-common.sh. */
export const note = (path: string): string => read(path).split("\n", 1)[0].trim();
/** Time of the last change, 0 without the file. */
export const changedAt = (path: string): number => {
  try { return statSync(path).mtimeMs; } catch { return 0; }
};
const names = (folder: string): string[] => {
  try { return readdirSync(folder); } catch { return []; }
};
export const remove = (path: string): void => {
  try { rmSync(path, { force: true }); } catch {}
};
export function put(path: string, text: string): boolean {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, `${text}\n`, { mode: 0o600 });
    renameSync(temporary, path);
    return true;
  } catch {
    remove(temporary);
    return false;
  }
}

/** State files of the other servers that live. `key`: first part of the name. */
export function* otherStates(own = process.pid, living = alive): Generator<{ key: string; pid: string; path: string }> {
  for (const name of names(SESSIONS_DIR)) {
    const [key, pid, kind] = name.split(".");
    if (kind === "state" && Number(pid) !== own && living(Number(pid))) yield { key, pid, path: join(SESSIONS_DIR, name) };
  }
}

/** Pools whose name is not good for a purpose get their ID as name. */
const named = (entries: readonly UnreadEntry[], good: (name: string) => boolean): UnreadEntry[] =>
  entries.map((entry) => ({ ...entry, pool_name: entry.pool_id === null || good(entry.pool_name ?? "") ? entry.pool_name : entry.pool_id }));

/** The IDs in a line of a `.handed` file, if it is about this peer. */
function idsFor(peerId: string, line: string): number[] {
  const [, peer, ids = ""] = line.split("|");
  return peer === peerId ? ids.split(",").map(Number).filter(Boolean) : [];
}

const inJson = (name: string): boolean => !/["\\\u0000-\u001f]/.test(name);

/** `DM:2,billing:1`. This line reaches the agent, so names have to follow the rule for names. */
function label(entries: readonly UnreadEntry[]): string {
  const all = formatUnreadFlag(named(entries, isPoolName)).split("|")[1].split(",");
  return all.length > LABEL_MAX ? [...all.slice(0, LABEL_MAX), `+${all.length - LABEL_MAX}`].join(",") : all.join(",");
}

export class SessionFiles {
  /** The conversation that the session serves now. Not the newest one that the adapter knows: until the switch, state and peer belong to the old one. */
  chat = "";
  private closed = false;
  private state = { path: "", line: "" };
  private flag = { path: "", text: "", at: 0 };
  private pidmap = "";

  constructor(private readonly runtime: Runtime) {
    for (const folder of [CCT_DIR, SESSIONS_DIR, FIRED_DIR, PIDMAP_DIR, FLAGS_DIR]) {
      try {
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        if ((statSync(folder).mode & 0o777) !== 0o700) chmodSync(folder, 0o700);
      } catch {}
    }
  }

  private get key(): string | null { return this.runtime.fileKey(this.chat); }
  private told(): string | null {
    const { key } = this;
    return key && join(SESSIONS_DIR, `${key}.told`);
  }
  /** Highest message ID that a hook, a waiter or a doorbell has announced. */
  toldId(): number {
    const path = this.told();
    return path ? Number(note(path)) || 0 : 0;
  }
  /** Older messages are unread again, and nobody would announce them. */
  forgetTold(): void {
    const path = this.told();
    if (path) remove(path);
  }
  /** After a change of identity. A mark that is named by the chat still belongs to that chat. */
  forgetHostTold(): void {
    if (this.key === String(this.runtime.host.pid)) this.forgetTold();
  }

  /** Writes what changed, and wakes the waiters of this session if the state did. `peer`: null before the registration. */
  write(peer: { id: string } | null, state: InboxState): void {
    if (this.closed) return;
    const { key } = this, path = key ? join(SESSIONS_DIR, `${key}.${process.pid}.state`) : "";
    const line = [
      1, this.runtime.name, peer?.id ?? "-", state.blockId, state.unread.total, state.wakeId, this.runtime.wake(),
      label(state.unread.by_pool), state.pools, this.runtime.guess?.(this.chat) ? 1 : 0,
    ].join("|");
    if (path !== this.state.path || line !== this.state.line) {
      const written = !path || put(path, line);
      if (this.state.path && this.state.path !== path) remove(this.state.path);
      this.state = { path, line: written ? line : "" };
      if (key && written) this.wakeWaiters(key);
    }
    if (peer) this.writeFlag(peer.id, state);
  }

  private wakeWaiters(key: string): void {
    for (const name of names(SESSIONS_DIR)) {
      if (!name.startsWith(`${key}.`) || !name.endsWith(".fifo")) continue;
      try {
        // Not blocking: it fails if nobody reads.
        const fifo = openSync(join(SESSIONS_DIR, name), constants.O_WRONLY | constants.O_NONBLOCK);
        try { writeSync(fifo, "w\n"); } finally { closeSync(fifo); }
      } catch {}
    }
  }

  /** Hooks of 0.2.x put this line into their JSON as it is. */
  private writeFlag(peerId: string, { unread }: InboxState): void {
    const path = join(FLAGS_DIR, `${peerId}.unread`), now = Date.now(), line = formatUnreadFlag(named(unread.by_pool, inJson), now);
    const text = line.slice(0, line.lastIndexOf("|"));
    if (path === this.flag.path && text === this.flag.text && (!unread.total && !this.runtime.renewsFlag || now - this.flag.at < FLAG_RENEW_MS)) return;
    this.flag = { path, text: put(path, line) ? text : "", at: now };
  }

  /** Tells hooks and commands of 0.2.x who this session is. */
  writePidmap(peer: { id: string; name: string }): void {
    if (this.closed) return;
    const { chat } = this, name = this.runtime.pidmapFile(chat), path = name ? join(PIDMAP_DIR, name) : "";
    if (this.pidmap && this.pidmap !== path) remove(this.pidmap);
    this.pidmap = path;
    if (path) put(path, [peer.id, peer.name, ...this.runtime.pidmapExtra ? [this.runtime.pidmapExtra(chat)] : []].join("|"));
  }
  forgetFlag(peerId: string): void { remove(join(FLAGS_DIR, `${peerId}.unread`)); }

  /** From here on nothing is written. A session without a state file is announced nothing. */
  close(): void {
    this.closed = true;
    if (this.state.path) remove(this.state.path);
  }
  /** No other process holds this identity any more. */
  forgetPeer(peerId: string): void {
    if (this.pidmap) remove(this.pidmap);
    this.forgetFlag(peerId);
  }

  /** First part of the state file of another living server of this peer. */
  twin(peerId: string): string | undefined {
    for (const { key, pid, path } of otherStates()) if (read(path).split("|")[2] === peerId) return key === String(Number(key)) ? key : pid;
  }

  // --- IDs that were handed over and are not confirmed ---

  private readonly handed = join(SESSIONS_DIR, `${process.pid}.handed`);
  /**
   * The next server of a peer marks these messages as shown again if this one ends before they are read. One line for each peer, because
   * a session can go on to another conversation.
   */
  noteHanded(shown: ReadonlyMap<string, ReadonlySet<number>>): void {
    const lines = [...shown].filter(([, ids]) => ids.size).map(([peerId, ids]) => `1|${peerId}|${[...ids].join(",")}`);
    if (lines.length) put(this.handed, lines.join("\n"));
    else remove(this.handed);
  }
  /** The files of other servers. */
  private *othersHanded(): Generator<{ pid: number; path: string; lines: string[] }> {
    for (const name of names(SESSIONS_DIR)) {
      const [pid, kind] = name.split("."), path = join(SESSIONS_DIR, name);
      if (kind === "handed" && Number(pid) !== process.pid) yield { pid: Number(pid), path, lines: read(path).split("\n") };
    }
  }
  /** What another window of this session has been given. One message can start both, and the second must not take it for a new one. */
  handedElsewhere(peerId: string): number[] {
    return [...this.othersHanded()].flatMap(({ lines }) => lines.flatMap((line) => idsFor(peerId, line)));
  }
  /** What servers of this peer left when they ended. */
  takeHanded(peerId: string): number[] {
    const found: number[] = [];
    for (const { pid, path, lines } of this.othersHanded()) {
      const rest = lines.filter((line) => line.split("|")[1] !== peerId);
      if (alive(pid) || rest.length === lines.length) continue;
      found.push(...lines.flatMap((line) => idsFor(peerId, line)));
      if (rest.length) put(path, rest.join("\n"));
      else remove(path);
    }
    return found;
  }

  // --- At the start ---

  /** Deletes what ended processes left, also an earlier one with the PID of this server or of its host. Starts no program. */
  clean(): void {
    const stale = (path: string) => Date.now() - changedAt(path) > KEEP_MS;
    const { host } = this.runtime;
    const gone = (pid: number, path: string) => !alive(pid) || pid === host.pid && changedAt(path) < host.startedAt;
    for (const name of names(SESSIONS_DIR)) {
      const path = join(SESSIONS_DIR, name), parts = name.split("."), [key, kind] = parts, owner = Number(parts.at(-2));
      if (parts.length > 2 ? owner === process.pid || !alive(owner)          // <key>.<server or waiter>.state, .fifo; <any>.<writer>.tmp
        : kind === "handed" ? owner === process.pid || stale(path)           // the server of its peer reads it first
        : key === String(Number(key)) ? gone(Number(key), path) : stale(path)) remove(path);   // by host, or by chat
    }
    for (const name of names(PIDMAP_DIR)) {
      const path = join(PIDMAP_DIR, name), pid = /^(?:[a-z]+_)?(\d+)_./.exec(name)?.[1] ?? /^[a-z]+_mcp_(\d+)$/.exec(name)?.[1];
      if (!pid || !gone(Number(pid), path)) continue;
      const [peerId] = read(path).split("|");
      remove(path);
      if (/^[0-9a-f]{8}$/.test(peerId)) this.forgetFlag(peerId);
    }
  }
}
