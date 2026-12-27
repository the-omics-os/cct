// The connection to the broker: one request waits there until something changes for this peer. Its answers drive the files for hooks and
// waiters. The server never ends because of the broker, for not every agent program would start it again.
import type { InboxState, Link, Runtime, Wake } from "../runtimes/types.ts";
import { type BrokerClient, BrokerUnreachable, type CallOptions, retryDelay } from "../shared/client.ts";
import { OLD_BROKER_CHECK_MS, PEER_NOT_FOUND, POLL_INTERVAL_MS } from "../shared/constants.ts";
import { reviveBroker } from "../shared/ensure-broker.ts";
import { wakes } from "../shared/message-rules.ts";
import type { Answer, PostEndpoints, WaitResponse } from "../shared/types.ts";
import type { SessionFiles } from "./files.ts";
import { Identity, type Me, Refused } from "./identity.ts";
import { Inbox } from "./inbox.ts";
import { OldBroker } from "./old-broker.ts";
import { serial } from "./serial.ts";

/** How long a tool call waits for the registration. */
const READY_MS = 10_000;
/** The runtime often tells the conversation within this time after the start; later every 5 s is enough. */
const EAGER_MS = 5_000;
const LOOK_MS = 5_000;
const BUSY_BROKER_MS = 15_000;

const NOTHING: InboxState = { items: [], unread: { total: 0, by_pool: [] }, notices: 0, pools: 0, blockId: 0, wakeId: 0 };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Ends when the job does, or after `ms`. */
function within(ms: number, job: Promise<unknown>): Promise<unknown> {
  let timer: NodeJS.Timeout;
  return Promise.race([job, new Promise((resolve) => { timer = setTimeout(resolve, ms); })]).finally(() => clearTimeout(timer));
}

/** What went wrong before a call was made. Of the call itself nothing was written. */
const before = (error: unknown) => (error instanceof BrokerUnreachable ? new BrokerUnreachable(error.message, { ...error, written: false }) : error);

/** Does the broker say that it does not know the caller? An address without a match has the same code, but another text. */
const isLost = (answer: Answer<unknown>): boolean => !answer.ok
  && (answer.code === "bad_secret" || [PEER_NOT_FOUND, `${PEER_NOT_FOUND} or not active`].includes(answer.error));

/** The request of a call without the fields that name the caller. */
type Without<R> = R extends unknown ? Omit<R, "peer_id" | "peer_secret"> : never;
type Fields<P extends keyof PostEndpoints> = Without<PostEndpoints[P][0]>;

export class Loop {
  readonly identity: Identity;
  readonly inbox: Inbox;
  /** Jobs that hand messages over, confirm them or write what is left. */
  readonly queue = serial();
  /** As of the last answer. */
  state = NOTHING;
  /** Set while the old calls are used, and why. */
  polling: { why: string; next: number } | null = null;
  /** The last request failed. */
  away: Error | null = null;

  private readonly old: OldBroker;
  private readonly began = Date.now();
  private stopped = false;
  private cursor: string | undefined;
  private parked: AbortController | undefined;
  /** Counts what makes an answer that is still on its way outdated. */
  private epoch = 0;
  /** IDs in the last answer; undefined after a start or a change of identity. */
  private known: Set<number> | undefined;
  private wake: Wake;
  private nudge = () => {};

  constructor(readonly client: BrokerClient, readonly runtime: Runtime, readonly files: SessionFiles) {
    this.identity = new Identity(client, runtime, (before) => this.changed(before));
    this.inbox = new Inbox(this);
    this.old = new OldBroker(client);
    this.wake = runtime.wake();
    this.files.write(null, this.state);
  }

  // --- Calls ---

  /** A call as this peer. If the broker does not know it any more, it registers again and repeats the call once. */
  async call<P extends keyof PostEndpoints>(path: P, fields: Fields<P>, options?: CallOptions): Promise<Answer<PostEndpoints[P][1]>> {
    for (let repeated = false; ; repeated = true) {
      const me = this.identity.me ?? await this.ready(), request = { peer_id: me.id, peer_secret: me.secret, ...fields as object } as any;
      const answer: Answer<any> = await (!this.identity.modern ? this.old.post(path, request)
        : path === "/message/send" ? this.client.send(request, options) : this.client.post(path, request, options));
      if (this.away) this.nudge();
      if (repeated || !isLost(answer)) return answer;
      await this.identity.again(me).catch((error) => { throw before(error); });
    }
  }

  /** Registered, and for the conversation that runs now. A tool call can come before the program tells its session or before a broker runs. */
  async ready(): Promise<Me> {
    let problem: unknown = new BrokerUnreachable(`no answer from ${this.client.url}`);
    for (let end = Date.now() + READY_MS; ;) {
      let done = false;
      await within(end - Date.now(), this.identity.follow().then(() => { done = true; }, (error) => { problem = error; }));
      // Until the end of the step this may still be the peer of the last conversation.
      if (done && this.identity.me) return this.identity.me;
      if (this.stopped) throw new Error("the session ends");
      if (Date.now() >= end) {
        if (!this.identity.goWithoutChat()) throw before(problem);
        end += READY_MS;
      }
      await sleep(100);
    }
  }

  // --- The loop ---

  async run(): Promise<void> {
    for (let failures = 0; !this.stopped;) {
      try {
        await this.identity.follow();
        if (this.stopped) return;
        if (!this.identity.me) {
          await this.pause(Date.now() - this.began < EAGER_MS ? 100 : LOOK_MS);
          continue;
        }
        const epoch = this.epoch, state = this.polling ? await this.poll() : await this.wait();
        if (!state) {
          await this.queue(async () => {}); // A refresh that ended the request also gets the next cursor.
          continue;
        }
        this.away = null;
        failures = 0;
        await this.queue(async () => {
          if (epoch === this.epoch) await this.publish(state);
          await this.inbox.confirm();
        });
        if (this.polling) await this.pause(POLL_INTERVAL_MS);
      } catch (error) {
        if (this.stopped) return;
        this.away = error as Error;
        // The broker may be another one when it comes back.
        if (this.polling) this.polling.next = 0;
        if (error instanceof BrokerUnreachable && error.refused && await reviveBroker(this.client).catch(() => false)) continue;
        await this.pause(retryDelay(failures++));
      }
    }
  }

  private pause(ms: number): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.nudge = () => { clearTimeout(timer); resolve(); };
    });
  }

  private ask(cursor: string | undefined, options: CallOptions, timeout_ms?: number): Promise<Answer<WaitResponse>> {
    const request = { ...this.identity.auth, ...this.identity.process, exclude_ids: this.inbox.handed() };
    if (this.polling) return this.old.post("/message/wait", request);
    return this.client.post("/message/wait", { ...request, cursor, wakes: this.wake === "1", ...(timeout_ms === undefined ? {} : { timeout_ms }) }, options);
  }

  /** The state after the next change, or undefined if it has to be asked again. */
  private async wait(): Promise<InboxState | undefined> {
    if (!this.identity.modern) return this.startPolling("", OLD_BROKER_CHECK_MS);
    const parked = this.parked = new AbortController(), epoch = this.epoch;
    let answer: Answer<WaitResponse>;
    try {
      // After an error a short answer tells that the broker is back.
      answer = await this.ask(this.cursor, { signal: parked.signal }, this.away ? 0 : undefined);
    } catch (error) {
      if (parked.signal.aborted) return undefined;
      throw error;
    }
    if (answer.ok) {
      if (epoch === this.epoch) this.cursor = answer.data.cursor;
      return this.stateOf(answer.data);
    }
    if (answer.code === "not_found") {
      this.identity.modern = false;
      return this.startPolling("", OLD_BROKER_CHECK_MS);
    }
    if (answer.code === "unauthorized") return this.startPolling(answer.error, OLD_BROKER_CHECK_MS);
    if (answer.code === "too_many_waits") return this.startPolling(answer.error, BUSY_BROKER_MS);
    return this.failed(answer);
  }

  private async poll(): Promise<InboxState | undefined> {
    if (Date.now() >= this.polling!.next) {
      const health = await this.client.get("/health");
      if (health.ok && (health.data.protocol ?? 1) >= 2) {
        this.identity.modern = true;
        this.polling = null;
        this.cursor = undefined;
        return undefined;
      }
      this.polling!.next = Date.now() + OLD_BROKER_CHECK_MS;
    }
    const answer = await this.ask(undefined, {});
    return answer.ok ? this.stateOf(answer.data) : this.failed(answer);
  }
  private startPolling(why: string, ms: number): undefined {
    this.polling = { why, next: Date.now() + ms };
  }

  private async failed(answer: Answer<unknown> & { ok: false }): Promise<undefined> {
    const { me } = this.identity;
    if (!isLost(answer) || !me) throw new Refused(answer);
    this.cursor = undefined;
    await this.identity.again(me);
    await this.pause(retryDelay(0)); // In case the broker forgets it at once again.
  }

  private stateOf({ items, unread, notices, pools }: WaitResponse): InboxState {
    const highest = (list: typeof items) => list.reduce((id, item) => Math.max(id, item.message_id), 0);
    return { items, unread, notices, pools, blockId: highest(items), wakeId: highest(items.filter((item) => wakes(item, this.runtime.name))) };
  }

  /**
   * What was handed over or came back is not known to the parked request. Asks for the state at once and writes it. Runs in the queue.
   * If this fails, the loop asks again, without a cursor; the result says why.
   */
  async refresh(): Promise<Error | undefined> {
    this.epoch++;
    this.cursor = undefined;
    this.parked?.abort();
    const epoch = this.epoch;
    try {
      const answer = await this.ask(undefined, { timeoutMs: this.client.remote ? 10_000 : 5_000 }, 0);
      if (!answer.ok) return this.stale(new Refused(answer));
      if (epoch !== this.epoch) return;
      this.cursor = answer.data.cursor;
      await this.publish(this.stateOf(answer.data));
    } catch (error) { return this.stale(error as Error); }
  }
  /** The adapter must know what a check has handed over also when the broker is away, or it would deliver that a second time. */
  private async stale(problem: Error): Promise<Error> {
    await this.tell();
    return problem;
  }

  private async publish(state: InboxState): Promise<void> {
    const { known } = this;
    if (known && state.items.some(({ message_id }) => !known.has(message_id) && message_id <= this.files.toldId())) this.files.forgetTold();
    this.known = new Set(state.items.map(({ message_id }) => message_id));
    this.state = state;
    await this.tell();
    this.write();
  }
  private async tell(): Promise<void> {
    try { await this.runtime.onState?.(this.state, this.link()); } catch (error) { console.error(`CCT: ${(error as Error).stack}`); }
  }
  private link(): Link { return { client: this.client, peer: this.identity.me, chat: this.identity.chatId, handed: this.inbox.handed() }; }
  private write(): void { this.files.write(this.identity.me, this.state); }

  private changed(before: Me | null): void {
    const { me } = this.identity;
    this.files.chat = this.identity.chatId;
    if (before?.id !== me?.id) {
      this.epoch++;
      this.cursor = undefined;
      this.known = undefined;
      this.state = NOTHING;
      this.parked?.abort();
      this.inbox.reset(me);
      if (before) {
        this.files.forgetHostTold();
        this.files.forgetFlag(before.id);
      }
    }
    if (me) this.files.writePidmap(me);
    this.write();
  }

  // --- Every 5 s ---

  /** Looks at what changes without the broker. */
  look(): void {
    const wake = this.runtime.wake();
    if (wake !== this.wake) {
      this.wake = wake;
      this.parked?.abort();
    }
    this.write();
    void this.queue(() => this.tell());
    void this.identity.follow().catch(() => {}); // The loop meets the same problem and waits for its end.
  }

  /** Nothing is lost, whenever this stops: what is not confirmed stays unread. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.files.close();
    this.inbox.stop();
    this.parked?.abort();
    this.nudge();
    await this.runtime.onStop?.(this.link());
    const { me } = this.identity;
    if (me && await this.identity.stop()) this.files.forgetPeer(me.id);
  }
}
