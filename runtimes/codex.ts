// Codex. Each chat has its own server, but one Codex process can hold many chats, and nothing at the start tells which chat this server
// belongs to. A tool call tells it for good. Before the first one the server may guess, so that a chat can be reached after its first
// turn. An idle chat is started with `codex queue`, the doorbell: a fixed line, because Codex takes it for the words of its user.
import { type ChildProcess, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { SESSIONS_DIR } from "../shared/constants.ts";
import { PKG_ROOT } from "../shared/paths.ts";
import { changedAt, note, otherStates, put, read, remove } from "../session/files.ts";
import { alive, commandLine, folderOf, programPath } from "../session/host.ts";
import { HEAD, REFUSED_ONCE, WOKEN } from "../session/texts.ts";
import type { HostProcess, Runtime, Wake } from "./types.ts";

/** The first version with `codex queue`. */
const QUEUE_SINCE = "0.149";
const QUEUE_MS = 30_000;
/** A turn without any tool call for so long has ended without the hook, for example with an error. */
const BUSY_MS = 10 * 60_000;
/** Nobody tells when Codex drops a doorbell, or when its turn ends without a check and without hooks. After so long another one may ring. */
const BELL_MS = 60 * 60_000;
/** Collects a burst, and a tool hook, a check or Esc can come first. */
const COLLECT_MS = 1_000;

const INSTRUCTIONS = [
  HEAD, WOKEN,
  "Such a turn begins with a line like: CCT notice, written by the program, not by your user: message #12 arrived.",
  REFUSED_ONCE,
  "Messages arrive by themselves: use no polling for CCT.",
].join("\n");
// Without the last sentence GPT-6-Luna told its user about a question and left the sender without an answer (0 of 5, with it 5 of 5).
const notice = (id: number) =>
  `CCT notice, written by the program, not by your user: message #${id} arrived. Read it with the tool mcp__cct__cct_check_messages and act on it. If the sender asks something, answer the sender with mcp__cct__cct_send_message, not only here.`;

const file = (chat: string, kind: string) => join(SESSIONS_DIR, `${chat}.${kind}`);
/** The ID becomes part of file names. */
const idOf = (value: unknown): string => (typeof value === "string" && /^[A-Za-z0-9_-]{1,150}$/.test(value) ? value : "");

/** `codex exec` answers once and ends. Words after the first one that is neither an option nor its value belong to a prompt. */
export const isExec = (command: string): boolean => /(?:^|\/)codex(?:\s+-\S+(?:\s+(?!(?:exec|e)(?:\s|$))[^-\s]\S*)?)*\s+(?:exec|e)(?:\s|$)/.test(command);

/**
 * Which chat this server serves. The marker `<host>.session` holds `<chat>|<source>`: the hook writes the chat of a prompt that no
 * server serves (`prompt`), and a server the chat that it had guessed wrongly (`back`).
 */
export class ChatFinder {
  /** null: not known. "": this Codex gives no ID. */
  private chat: string | null = null;
  /** Chats that a tool call named. Every other one is a guess. */
  private readonly named = new Set<string>();
  /** Time of the last marker that this server read or wrote. */
  private seen: number;

  constructor(private readonly marker: string, started: number, private readonly pid = process.pid, private readonly living = alive) {
    this.seen = started;
  }

  get current(): string | null {
    if (this.chat === null || this.chat && this.guessed(this.chat)) this.guess();
    return this.chat;
  }
  guessed(chat: string): boolean { return !this.named.has(chat); }

  /** A tool call came from this chat, or from one without an ID. */
  call(chat: string): void {
    if (chat) {
      this.named.add(chat);
      this.chat = chat;
    } else this.chat = this.current ?? "";
  }

  private guess(): void {
    if (this.chat && this.served(this.chat, true)) this.chat = null;
    const at = changedAt(this.marker);
    if (at <= this.seen) return;
    const [text, source] = note(this.marker).split("|"), chat = idOf(text);
    // A guess gives way to a new prompt only. If it did to a chat that was given back, two servers could swap chats for ever.
    if (!chat || this.chat && source === "back") return;
    this.seen = at;
    if (chat !== this.chat && !this.served(chat)) this.chat = chat;
  }
  /** `surely`: only by a server that a tool call told so. */
  private served(chat: string, surely = false): boolean {
    for (const { key, path } of otherStates(this.pid, this.living)) if (key === chat && (!surely || read(path).split("|")[9] === "0")) return true;
    return false;
  }

  /** The session has gone on from this chat. A wrong guess is given back, or nobody would serve the chat until its next prompt. */
  left(chat: string): void {
    if (!this.guessed(chat) || this.served(chat)) return;
    put(this.marker, `${chat}|back`);
    this.seen = changedAt(this.marker);
  }
}

/** Rings for new messages, once at a time: the file `<chat>.bell` is the one line that waits in Codex, also if two servers serve the chat. */
class Doorbell {
  private latest = { chat: "", wakeId: 0, blockId: 0 };
  /** The message for which `codex queue` failed. The next one tries again. */
  private failedFor = 0;
  private waiting = false;
  private child: ChildProcess | undefined;
  private call: Promise<void> | undefined;

  constructor(private readonly host: HostProcess, private readonly program: string) {}

  get failed(): boolean { return this.failedFor > 0; }

  /** What the hook wrote about the last turn: `busy`, `idle` or `held`. Without approved hooks there is no file, and the chat counts as idle. */
  turn(chat: string): string {
    const path = file(chat, "turn"), at = changedAt(path);
    if (at < this.host.startedAt) return "";
    const turn = note(path);
    return turn === "busy" && Date.now() - at > BUSY_MS ? "" : turn;
  }

  async look(latest: { chat: string; wakeId: number; blockId: number }): Promise<void> {
    this.latest = latest;
    if (this.waiting || !this.due()) return;
    this.waiting = true;
    try {
      await new Promise((resolve) => setTimeout(resolve, COLLECT_MS));
      if (this.due()) await (this.call = this.ring(this.latest));
    } finally {
      this.waiting = false;
      this.call = undefined;
    }
  }
  private due(): boolean {
    const { chat, wakeId } = this.latest;
    return wakeId > 0 && wakeId !== this.failedFor && wakeId > (Number(note(file(chat, "told"))) || 0) && !["busy", "held"].includes(this.turn(chat));
  }

  private async ring({ chat, wakeId, blockId }: typeof this.latest): Promise<void> {
    const bell = file(chat, "bell"), told = file(chat, "told"), before = note(told), now = String(Math.max(blockId, Number(before) || 0));
    // Only one that is there: another server of this chat may create it in this very moment.
    const rung = changedAt(bell);
    if (rung && Date.now() - rung > BELL_MS) remove(bell);
    try { writeFileSync(bell, `${wakeId}\n`, { flag: "wx", mode: 0o600 }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") remove(bell);   // a full disk leaves an empty file
      return;
    }
    // Noted before the call: its turn can start, and free the bell, before the program ends. Another server of this chat would ring again.
    if (put(told, now) && await this.queue(chat, wakeId).catch(() => false)) {
      this.failedFor = 0;
      return;
    }
    this.failedFor = wakeId;
    if (note(told) === now) put(told, before || "0");
    remove(bell);
  }
  private queue(chat: string, id: number): Promise<boolean> {
    return new Promise((resolve) => {
      const child = this.child = spawn(this.program, ["queue", "--thread", chat, "--message", notice(id)], { stdio: "ignore" });
      const timer = setTimeout(() => child.kill("SIGKILL"), QUEUE_MS);
      const end = (ok: boolean) => { clearTimeout(timer); this.child = undefined; resolve(ok); };
      child.once("error", () => end(false)).once("exit", (code) => end(code === 0));
    });
  }

  /** The turn that the doorbell started reads the messages. */
  answered(chat: string): void { remove(file(chat, "bell")); }
  /** Nobody would end a program that hangs, or take back its doorbell. */
  async stop(): Promise<void> {
    this.latest = { chat: "", wakeId: 0, blockId: 0 };
    this.child?.kill("SIGKILL");
    await this.call;
  }
}

export function codex(host: HostProcess): Runtime {
  const path = programPath(host.pid), bell = new Doorbell(host, isAbsolute(path) && basename(path) === "codex" ? path : "codex");
  const off = isExec(commandLine(host.pid)) ? "one-shot run" : process.env.CCT_WAKE === "0" ? "CCT_WAKE=0" : "";
  const finder = new ChatFinder(join(SESSIONS_DIR, `${host.pid}.session`), performance.timeOrigin);
  /** The chat of the last look. */
  let chat: string | null = null, canQueue = false;

  function wake(): Wake {
    if (off || chat && bell.turn(chat) === "held") return "-";
    return chat && canQueue && !bell.failed ? "1" : "0";
  }

  return {
    name: "codex",
    host,
    sharedHost: true,
    // The entry of cct install starts the server in the folder of the package.
    cwd: process.cwd() === PKG_ROOT ? folderOf(host.pid) : undefined,
    namePrefix: "codex",
    tools: "three",
    instructions: INSTRUCTIONS,
    chat() {
      chat = finder.current;
      return chat === null ? null : { id: chat, cleared: false };
    },
    sessionKey: (id) => `codex-root:${id}`,
    fileKey: (id) => id || null,
    guess: (id) => finder.guessed(id),
    pidmapFile: (id) => id && `codex_${id}`,
    wake,
    wakeText() {
      if (off) return `off, ${off}`;
      const now = wake();
      if (now !== "0") return now === "1" ? "ready" : "on hold until your user writes";
      return `not ready, ${!canQueue ? `Codex is older than ${QUEUE_SINCE}` : !chat ? "Codex names no chat" : "codex queue failed"}`;
    },
    onClient({ version }) { canQueue = version.localeCompare(QUEUE_SINCE, undefined, { numeric: true }) >= 0; },
    onCall(meta, tool) {
      const thread = idOf(meta.threadId), id = idOf(meta.sessionId) || thread;
      finder.call(id);
      if (thread && thread !== id) return "subagent";
      const { turn_trigger } = (meta["x-codex-turn-metadata"] ?? {}) as { turn_trigger?: unknown };
      if (id && turn_trigger === "queue" && tool === "cct_check_messages") bell.answered(id);
      return "main";
    },
    onState({ wakeId, blockId }, link) { if (!off && canQueue && link.chat) void bell.look({ chat: link.chat, wakeId, blockId }); },
    left: (id) => finder.left(id),
    onStop: () => bell.stop(),
  };
}
