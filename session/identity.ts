// Who this session is for the broker. One conversation is one identity for ever: a restart, /clear and a resume lead back to it, and
// a session that goes on with another conversation becomes another identity.
import { randomBytes } from "node:crypto";
import type { Runtime } from "../runtimes/types.ts";
import { type BrokerClient, BrokerUnreachable } from "../shared/client.ts";
import { generateSummary } from "../shared/summarize.ts";
import type { Answer } from "../shared/types.ts";
import { PROTOCOL } from "../shared/version.ts";
import { gitInfo, pidStart } from "./host.ts";
import { type Serial, serial } from "./serial.ts";

/** As registered. A new registration makes a new object, also for the same ID. */
export interface Me { id: string; name: string; secret: string }

/** The broker answered, but with an error. */
export class Refused extends Error {
  constructor(readonly answer: Answer<unknown> & { ok: false }) { super(answer.error); }
}

const UNREGISTER_MS = 300;

export class Identity {
  /** null: not registered, and nobody can reach this session. */
  me: Me | null = null;
  /** The broker speaks protocol 2. One of 0.2.x knows a single key per identity. */
  modern = true;
  /** The last earlier connection of this peer came from a version before 0.3.0. */
  wasOld = false;

  /** The conversation: null as long as it is not known, "" if there will be no ID. */
  private chat: string | null = null;
  /** The key that the broker accepted last for this identity, or the first one. */
  private key = "";
  /** Newer IDs of the same conversation that the broker does not know yet, oldest first. */
  private later: string[] = [];
  /** An identity that this session gave up. */
  private old: Me | null = null;
  private name = "";
  private readonly pidStart = pidStart(process.pid);
  private readonly cwd: string;
  private git: ReturnType<typeof gitInfo> | undefined;
  private readonly inTurn: Serial = serial();
  private next: Promise<void> | undefined;

  /** `changed` runs after each change of `me` or of the chat, before anything else can use the new one. */
  constructor(private readonly client: BrokerClient, private readonly runtime: Runtime, private readonly changed: (before: Me | null) => void) {
    this.cwd = runtime.cwd ?? process.cwd();
  }

  get chatId(): string { return this.chat ?? ""; }
  get process(): { pid: number; pid_start: string } { return { pid: process.pid, pid_start: this.pidStart }; }
  get auth(): { peer_id: string; peer_secret: string } { return { peer_id: this.me!.id, peer_secret: this.me!.secret }; }

  /**
   * Does what the runtime says about the conversation. Rejects if the session has to register and cannot. Whoever asks before the next
   * step has begun shares it: with a broker that gives no answer the steps would pile up, and a tool call would wait for all of them.
   */
  follow(): Promise<void> {
    return this.next ??= this.inTurn(() => { this.next = undefined; return this.step(); });
  }

  /** The broker no longer knows `lost`: registers again with the same key, which leads back to the same identity. */
  again(lost: Me): Promise<void> {
    return this.inTurn(async () => { if (this.me === lost) await this.register(); });
  }

  /** The runtime gives no ID. Returns false if the conversation is known. */
  goWithoutChat(): boolean {
    if (this.chat !== null) return false;
    this.enter("");
    return true;
  }

  private async step(): Promise<void> {
    const chat = this.runtime.chat();
    if (!chat && this.chat) return this.leave();
    if (chat && chat.id !== this.chat) {
      if (chat.cleared && this.chat) {
        this.later.push(chat.id);
        this.chat = chat.id;
        this.changed(this.me);
      } else this.enter(chat.id);
    }
    if (this.chat === null) return;
    if (!this.me) await this.register();
    if (this.modern) await this.rekey();
  }

  private enter(chat: string): void {
    const left = this.chat;
    this.chat = chat;
    this.later = [];
    this.switchTo(chat ? this.runtime.sessionKey(chat) : `once:${randomBytes(16).toString("hex")}`);
    if (left) this.runtime.left?.(left);
  }
  /** Until the registration this session has no identity. The old one must not be used for the new conversation. */
  private switchTo(key: string): void {
    this.key = key;
    this.name = process.env.CCT_PEER_NAME || `${this.runtime.namePrefix}-${Math.random().toString(36).slice(2, 6)}`;
    const before = this.me;
    this.old ??= before;
    this.me = null;
    this.changed(before);
  }

  /** The chat was only guessed, and another server serves it. */
  private async leave(): Promise<void> {
    const left = this.chat!;
    this.chat = null;
    this.later = [];
    this.switchTo("");
    this.runtime.left?.(left);
    await this.goodbye();
  }

  private async register(): Promise<void> {
    this.git ??= gitInfo(this.cwd);
    const answer = await this.client.post("/register", {
      ...this.process,
      runtime: this.runtime.name,
      session_key: this.key,
      ...(this.runtime.sharedHost ? {} : { host_pid: this.runtime.host.pid, host_pid_start: this.runtime.host.pidStart }),
      cwd: this.cwd,
      name: this.name,
      name_is_explicit: Boolean(process.env.CCT_PEER_NAME),
      ...await this.git,
    });
    if (!answer.ok) throw new Refused(answer);
    const { id, name, secret, resumed, was_old, protocol = 1 } = answer.data, before = this.me;
    this.modern = protocol >= PROTOCOL;
    this.wasOld ||= !!was_old;
    this.me = { id, name, secret };
    this.changed(before);
    if (!resumed && before?.id !== id) void this.describe(this.auth);
    await this.goodbye();
  }

  /** The first summary of a new peer, until its agent writes one. */
  private async describe(auth: { peer_id: string; peer_secret: string }): Promise<void> {
    try { await this.client.post("/set-summary", { ...auth, summary: await generateSummary(this.cwd) }); } catch {}
  }

  /** The identity that was given up goes offline and keeps its mail, name and pools. If this fails, that happens 45 s later. */
  private async goodbye(): Promise<void> {
    const { old, me } = this;
    this.old = null;
    if (old && old.id !== me?.id) await this.unregister(old);
  }

  /** Sends the keys that came from /clear. What gets no answer is sent again in 5 s. */
  private async rekey(): Promise<void> {
    while (this.me && this.later.length) {
      const key = this.runtime.sessionKey(this.later[0]);
      let answer;
      try {
        answer = await this.client.post("/peer/rekey", { ...this.auth, session_key: key });
      } catch (error) {
        if (error instanceof BrokerUnreachable) return;
        throw error;
      }
      if (answer.ok) this.key = key;
      else if (answer.code === "key_in_use") {
        this.switchTo(key);
        this.later.shift();
        await this.register();
        continue;
      } else return;
      this.later.shift();
    }
  }

  /** Returns true if no other process holds the peer. */
  async unregister(peer = this.me, timeoutMs?: number): Promise<boolean> {
    if (!peer) return false;
    try {
      const answer = await this.client.post("/unregister", { peer_id: peer.id, peer_secret: peer.secret, ...this.process }, { timeoutMs });
      return answer.ok && answer.data.unregistered;
    } catch {
      return false;
    }
  }
  /** At the end of the process. It must not wait: the agent program kills it soon. */
  stop(): Promise<boolean> { return this.unregister(this.me, UNREGISTER_MS); }
}
