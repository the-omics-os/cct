// Handing messages to the agent, and telling the broker that they are read. A message counts as read 5 s after the answer that holds it
// was written, unless the program cancelled the call or closed the connection by then. So nothing is lost: a message that may not have
// reached the agent is handed out again, marked as shown before.
import { SETTLE_MS } from "../shared/constants.ts";
import { PAGE_BYTES, PAGE_ROWS } from "../shared/message-rules.ts";
import { checkText, contextText } from "../shared/message-text.ts";
import type { InboxMessage, MessageReadRequest } from "../shared/types.ts";
import { type Me, Refused } from "./identity.ts";
import type { Loop } from "./loop.ts";

type RequestId = string | number;
interface Batch {
  ids: number[];
  aside: NonNullable<MessageReadRequest["aside"]>;
  timer?: NodeJS.Timeout;
  /** The time is over, so the agent has it. The broker may not know yet. */
  settled: boolean;
}

/** The broker takes no more IDs in `exclude_ids`. */
const MAX_EXCLUDED = 500;
const settleMs = Number(process.env.CCT_TEST_SETTLE_MS || SETTLE_MS);

export class Inbox {
  /** What was handed over and is not confirmed, by the request that asked for it. */
  private readonly batches = new Map<RequestId, Batch>();
  /** IDs that were shown to a peer and are not read, by peer: this session can come back to an earlier conversation. */
  private readonly shown = new Map<string, Set<number>>();

  constructor(private readonly loop: Loop) {}

  /** IDs that the agent has, but that are still unread for the broker. */
  handed(): number[] {
    return [...this.batches.values()].flatMap(({ ids }) => ids).slice(-MAX_EXCLUDED);
  }

  /** The next messages as text. They belong to the request: see written() and cancelled(). */
  check(request: RequestId, signal: AbortSignal): Promise<string> {
    return this.loop.queue(async () => {
      for (;;) {
        const me = await this.loop.ready();
        const answer = await this.loop.call("/message/inbox", { exclude_ids: this.handed(), limit: PAGE_ROWS, max_bytes: PAGE_BYTES });
        if (!answer.ok) throw new Refused(answer);
        const { messages, set_aside } = answer.data;
        const contexts = await this.contexts(messages, me);
        if (signal.aborted) return "";
        // The session went on to another conversation meanwhile, which must not see the mail of this one.
        if (this.loop.identity.me !== me) continue;
        const text = checkText(me, answer.data, { again: new Set([...this.shownTo(me), ...this.loop.files.handedElsewhere(me.id)]) });
        if (messages.length) {
          this.batches.set(request, { ids: messages.map(({ message_id }) => message_id), aside: set_aside.map(({ pool_id, last_id }) => ({ pool_id, last_id })), settled: false });
          this.note(me);
          // Before the answer, so that the next hook does not announce what is in it.
          await this.loop.refresh();
        }
        return [text, ...contexts].join("\n");
      }
    });
  }

  /** Whoever was added to a pool gets what it has to know about it, unless nothing was said there yet. */
  private async contexts(messages: InboxMessage[], me: Me): Promise<string[]> {
    const pools = new Set(messages.filter(({ msg_type, pool_id }) => msg_type === "pool_invite" && pool_id).map(({ pool_id }) => pool_id!));
    const texts: string[] = [];
    for (const pool_name of pools) {
      try {
        const context = await this.loop.call("/pool/context", { pool_name });
        if (context.ok && context.data.total > 0) texts.push(contextText(context.data, me.id));
      } catch {} // The messages matter more.
    }
    return texts;
  }

  /** The answer to a request was written. */
  written(request: RequestId): void {
    const batch = this.batches.get(request);
    if (batch) batch.timer = setTimeout(() => { batch.settled = true; void this.loop.queue(() => this.confirm()).catch(() => {}); }, settleMs);
  }

  /** The program dropped the request, before or after the answer. After the time limit this says nothing any more. */
  cancelled(request: RequestId): void {
    const batch = this.batches.get(request);
    if (!batch || batch.settled) return;
    clearTimeout(batch.timer);
    this.batches.delete(request);
    void this.loop.queue(() => this.loop.refresh()).catch(() => {});
  }

  /** Tells the broker what the agent has read. What fails is tried again after the next answer of the broker. */
  async confirm(): Promise<void> {
    for (const [request, batch] of this.batches) {
      if (!batch.settled) continue;
      const answer = await this.loop.call("/message/read", { message_ids: batch.ids, aside: batch.aside });
      // An identity that changed meanwhile has dropped the batch.
      if (!answer.ok || this.batches.get(request) !== batch) return;
      this.batches.delete(request);
      const me = this.loop.identity.me!, shown = this.shownTo(me);
      for (const id of batch.ids) shown.delete(id);
      this.note(me);
    }
  }

  /** This session has another identity now, or none. Batches stay unread for the old one. */
  reset(me: Me | null): void {
    this.stop();
    this.batches.clear();
    if (!me) return;
    for (const id of this.loop.files.takeHanded(me.id)) this.shownTo(me).add(id);
    this.note(me);
  }
  /** The process ends: what is not settled stays unread. */
  stop(): void {
    for (const { timer } of this.batches.values()) clearTimeout(timer);
  }

  private shownTo(me: Me): Set<number> {
    let ids = this.shown.get(me.id);
    if (!ids) this.shown.set(me.id, ids = new Set());
    return ids;
  }
  private note(me: Me): void {
    const shown = this.shownTo(me);
    for (const id of this.handed()) shown.add(id);
    this.loop.files.noteHanded(this.shown);
  }
}
