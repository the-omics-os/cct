// Messages and who has to read them. Only this file writes recipients and read marks.
import { MAX_REQUEST_BYTES } from "../shared/constants.ts";
import { MAX_BODY_BYTES, PAGE_BYTES, PAGE_ROWS, blocks, setAside, takePage, urgencyFor } from "../shared/message-rules.ts";
import { type notices, refusals } from "../shared/message-text.ts";
import type {
  InboxMessage, InboxResponse, MessageHistory, MessageReadRequest, PeerRef, PoolHistory, SendResponse, Urgency, WaitItem,
} from "../shared/types.ts";
import { type Target, peerWithId, targetOf } from "./address.ts";
import { Refused, all, crashPoint, get, iso, run, touch, tx } from "./db.ts";
import { type Body, type Call, messageIds, optional, required } from "./http.ts";
import { CLI, type PeerRow, auth, authOrCli, peerRef } from "./peers.ts";
import { findPool, isMember, membersOf, messageTime } from "./pools.ts";
import { isOnline } from "./presence.ts";

/** Most IDs that a client may leave out, or mark as read in one call. */
export const MAX_EXCLUDED = 500;
const MAX_READ = 1_000;
/** Messages in one answer of the history, and in the context of a pool. */
const HISTORY_ROWS = 20, RECENT_ROWS = 10;

/**
 * SQL condition for a message `m`: it went to a whole pool. A pool message without a sender name came from a broker of 0.2.x and may
 * have been meant for one member alone. So it needs two recipients to count; that one member can have been deleted since.
 */
const IS_BROADCAST = `(m.pool_id IS NOT NULL AND m.msg_type = 'chat' AND m.to_id IS NULL
  AND (m.from_name IS NOT NULL OR (SELECT COUNT(*) FROM message_recipients x WHERE x.message_id = m.id) > 1))`;

/**
 * SQL condition: :me sent or got the message `m`, or it went to the whole of a pool in which :me is. The command line sees every message.
 * With :former it is enough that :me was in the pool at that time or later.
 */
const READABLE = `(:me IN ('cli', m.from_id) OR EXISTS (SELECT 1 FROM message_recipients r WHERE r.message_id = m.id AND r.peer_id = :me)
  OR ${IS_BROADCAST} AND EXISTS (SELECT 1 FROM pool_members x WHERE x.pool_id = m.pool_id AND x.peer_id = :me
    AND (x.status = 'active' OR :former AND m.created_at <= x.left_at)))`;

export interface NewMessage {
  pool_id: string | null;
  /** Peer ID, "cli" or "system". */
  from_id: string;
  from_name: string | null;
  body: string;
  msg_type: string;
  /** Recipient of a direct or directed message; null for a broadcast. */
  to_id: string | null;
  reply_to?: number;
  urgency?: Urgency | null;
  client_key?: string;
}

/** Stores a message for its recipients and answers their waits after the commit. Call it inside tx(). */
export function insertMessage(message: NewMessage, recipientIds: readonly string[]): { message_id: number; seq: number } {
  const time = messageTime(message.pool_id);
  const row = get<{ message_id: number; seq: number }>(
    `INSERT INTO messages (pool_id, from_id, from_name, body, msg_type, to_id, reply_to, urgency, client_key, created_at, seq)
     VALUES (:pool_id, :from_id, :from_name, :body, :msg_type, :to_id, :reply_to, :urgency, :client_key, :time,
       (SELECT COALESCE(MAX(seq), 0) + 1 FROM messages WHERE pool_id IS :pool_id))
     RETURNING id AS message_id, seq`,
    { ...message, reply_to: message.reply_to ?? null, urgency: message.urgency ?? null, client_key: message.client_key ?? null, time })!;
  for (const id of recipientIds) {
    // The sender learns from the answer who is offline, so no notice about it has to follow.
    run("INSERT INTO message_recipients (message_id, peer_id, bounced_at) VALUES (?, ?, ?)", row.message_id, id, isOnline(id) ? null : time);
    touch(id);
  }
  return row;
}

/** Tells one peer something as the broker. A notice stops no tool call and starts nobody. Call it inside tx(). */
export function notify(peerId: string, kind: keyof typeof notices, body: string, poolId: string | null = null): void {
  insertMessage({ pool_id: poolId, from_id: "system", from_name: null, body, msg_type: kind, to_id: peerId }, [peerId]);
}

/** Marks messages of a peer as read, and its broadcasts of the pools in `aside` up to an ID. Call it inside tx(). Returns their number. */
export function markRead(peerId: string, messageIds: readonly number[], aside: NonNullable<MessageReadRequest["aside"]> = []): number {
  const time = iso();
  let marked = 0;
  for (const id of messageIds) {
    marked += run("UPDATE message_recipients SET read_at = ? WHERE message_id = ? AND peer_id = ? AND read_at IS NULL", time, id, peerId);
  }
  for (const { pool_id, last_id } of aside) {
    marked += run(`UPDATE message_recipients SET read_at = ? WHERE peer_id = ? AND read_at IS NULL AND message_id <= ? AND EXISTS (
      SELECT 1 FROM messages m WHERE m.id = message_recipients.message_id AND m.pool_id = ? AND ${IS_BROADCAST})`, time, peerId, last_id, pool_id);
  }
  if (marked) touch(peerId);
  return marked;
}

export interface Unread extends WaitItem {
  pool_name: string | null;
  broadcast: boolean;
}

/**
 * The unread messages of a peer in ID order, without their bodies. `exclude` are those that its client has handed over but not yet
 * confirmed. Broadcasts of the same pool below an excluded one are left out too: they were set aside when that one was shown.
 */
export function unread(peerId: string, exclude: readonly number[] = []): Unread[] {
  // A direct message from before 0.3.0 does not say to whom it went, but only its recipient has it unread.
  const rows = all<Omit<Unread, "to_you" | "broadcast"> & { broadcast: number }>(
    `SELECT m.id AS message_id, m.pool_id, p.name AS pool_name, m.from_id, m.msg_type, m.urgency, ${IS_BROADCAST} AS broadcast,
       CASE WHEN m.pool_id IS NULL THEN r.peer_id ELSE m.to_id END AS to_id
     FROM message_recipients r JOIN messages m ON m.id = r.message_id LEFT JOIN pools p ON p.id = m.pool_id
     WHERE r.peer_id = ? AND r.read_at IS NULL ORDER BY m.id`, peerId);
  const handed = new Set(exclude), last = new Map<string | null, number>();
  for (const { message_id, pool_id, broadcast } of rows) if (broadcast && handed.has(message_id)) last.set(pool_id, message_id);
  return rows
    .filter(({ message_id, pool_id, broadcast }) => !handed.has(message_id) && !(broadcast && message_id < (last.get(pool_id) ?? 0)))
    .map((row) => ({ ...row, broadcast: !!row.broadcast, to_you: row.to_id === peerId }));
}

/** Unread messages by pool. Notices do not count, because they never refuse a tool call. */
export function countUnread(messages: readonly Unread[], counts: (message: Unread) => boolean = blocks): { total: number; by_pool: { pool_id: string | null; pool_name: string | null; count: number }[] } {
  const by_pool = new Map<string | null, { pool_id: string | null; pool_name: string | null; count: number }>();
  let total = 0;
  for (const message of messages) {
    if (!counts(message)) continue;
    total++;
    const entry = by_pool.get(message.pool_id);
    if (entry) entry.count++;
    else by_pool.set(message.pool_id, { pool_id: message.pool_id, pool_name: message.pool_name, count: 1 });
  }
  return { total, by_pool: [...by_pool.values()] };
}

/**
 * Messages in the form that agents read. `rest` is what follows the tables: `m` is the message, `me` the reader. A direct message from
 * before 0.3.0 names its recipient only in message_recipients, and its sender only by the name that this one has today.
 */
function listMessages(me: string, rest: string, params: Record<string, string | number>): InboxMessage[] {
  return all<Omit<InboxMessage, "to_you">>(
    `SELECT m.id AS message_id, m.pool_id, p.name AS pool_name, m.from_id, COALESCE(m.from_name, s.name) AS from_name, s.cwd AS from_cwd,
       s.git_branch AS from_branch, m.body, m.created_at, m.msg_type, m.reply_to, m.urgency,
       CASE WHEN m.pool_id IS NULL AND m.to_id IS NULL THEN (SELECT peer_id FROM message_recipients r WHERE r.message_id = m.id) ELSE m.to_id END AS to_id
     FROM messages m LEFT JOIN pools p ON p.id = m.pool_id LEFT JOIN peers s ON s.id = m.from_id ${rest}`, params)
    .map((message) => ({ ...message, to_you: message.to_id === me }));
}

/** The last messages for which `where` is true, oldest first. */
const lastMessages = (me: string, where: string, params: Record<string, string | number>, limit: number): InboxMessage[] =>
  listMessages(me, `WHERE ${where} ORDER BY m.id DESC LIMIT :limit`, { ...params, limit }).reverse();

// --- Send ---

function readable(id: number, me: string, former: boolean): InboxMessage {
  const [message] = listMessages(me, `WHERE m.id = :id AND ${READABLE}`, { id, me, former: Number(former) });
  if (!message) throw new Refused("bad_reply_to", refusals.bad_reply_to(id));
  return message;
}

/** Where a reply without a destination goes: to the other side of the original, in its pool if both are still members. */
function replyTarget({ message_id, from_id, to_id, pool_id }: InboxMessage, me: string): Target {
  const other = from_id === me ? to_id : from_id;
  if (!other || other === "system" || other === CLI.id) throw new Refused("reply_no_target", refusals.reply_no_target(message_id));
  const pool = pool_id ? findPool(pool_id) : undefined;
  const together = pool?.status === "active" && isMember(pool.id, other) && (me === CLI.id || isMember(pool.id, me));
  return { pool: together ? pool : null, peer: peerWithId(other) };
}

/**
 * The text of a message in the form in which it is stored, so that a repeated send finds the same text. Without zero characters: node reads
 * a stored text only up to the first one. Half of a surrogate pair becomes U+FFFD. The limit is also that of old senders.
 */
export function textOf(body: Body): string {
  const bytes = Buffer.from((optional(body, "body", "string") ?? "").replaceAll("\0", ""));
  if (!bytes.length) throw new Refused("empty", refusals.empty);
  if (bytes.length > MAX_BODY_BYTES) throw new Refused("too_large", refusals.too_large(bytes.length));
  return bytes.toString();
}

/** Stores a message for its target. Who sends to a pool gets no copy. Call it inside tx(). */
export function deliver(
  from: PeerRow | typeof CLI, { pool, peer }: Target, message: Pick<NewMessage, "body" | "msg_type" | "reply_to" | "urgency" | "client_key">,
): { message_id: number; seq: number; recipients: PeerRef[] } {
  const recipients = peer ? [peer] : membersOf(pool!.id).filter(({ id }) => id !== from.id);
  const stored = insertMessage({ ...message, pool_id: pool?.id ?? null, from_id: from.id, from_name: from.name, to_id: peer?.id ?? null }, recipients.map(({ id }) => id));
  return { ...stored, recipients: recipients.map(peerRef) };
}

export function send(body: Body, call: Call): SendResponse {
  const me = authOrCli(body, call), text = textOf(body), to = required(body, "to", "string");
  const reply_to = optional(body, "reply_to", "integer"), given = optional(body, "urgency", "string"), client_key = optional(body, "client_key", "string");
  if (given !== undefined && given !== "now" && given !== "next") throw new Refused("bad_request", `"urgency" must be "now" or "next"`);
  if (client_key !== undefined && (!client_key || client_key.length > 64)) throw new Refused("bad_request", `"client_key" must have 1 to 64 characters`);
  const answer = tx((): SendResponse => {
    const earlier = client_key && get<{ id: number; body: string; pool_id: string | null; urgency: Urgency | null }>(
      "SELECT id, body, pool_id, urgency FROM messages WHERE from_id = ? AND client_key = ?", me.id, client_key);
    if (earlier) {
      if (earlier.body !== text) throw new Refused("key_reused", "client_key was already used for another message");
      const pool = earlier.pool_id ? findPool(earlier.pool_id) : undefined;
      const recipients = all<PeerRow>("SELECT p.* FROM message_recipients r JOIN peers p ON p.id = r.peer_id WHERE r.message_id = ?", earlier.id);
      return { message_id: earlier.id, pool: pool ? { id: pool.id, name: pool.name } : null, urgency: earlier.urgency, recipients: recipients.map(peerRef), duplicate: true };
    }
    if (!to && reply_to === undefined) throw new Refused("bad_request", refusals.bad_request);
    const original = reply_to === undefined ? undefined : readable(reply_to, me.id, false);
    const target = original && !to ? replyTarget(original, me.id) : targetOf(to, me.id), { pool, peer } = target;
    if (peer?.id === me.id) throw new Refused("to_self", refusals.to_self);
    const urgency = urgencyFor(given, !peer, me.id);
    if (!urgency) throw new Refused("urgency_required", refusals.urgency_required);
    const { message_id, recipients } = deliver(me, target, { body: text, msg_type: "chat", reply_to, urgency, client_key });
    return { message_id, pool: pool && { id: pool.id, name: pool.name }, urgency, recipients };
  });
  crashPoint("send-after-commit");
  return answer;
}

// --- Read ---

const between = (value: number, least: number, most: number) => Math.min(Math.max(value, least), most);

/** The oldest unread messages, as many as fit into one answer. Changes nothing: the client says what it handed over with /message/read. */
export function inbox(body: Body): InboxResponse {
  const me = auth(body), limit = between(optional(body, "limit", "integer") ?? PAGE_ROWS, 1, 200), bytes = optional(body, "max_bytes", "integer") ?? PAGE_BYTES;
  const { rest, set_aside } = setAside(unread(me.id, messageIds(body, "exclude_ids", MAX_EXCLUDED)));
  const { page } = takePage(rest.slice(0, limit).flatMap(({ message_id }) => listMessages(me.id, "WHERE m.id = :id", { id: message_id })), limit, bytes);
  return { messages: page, waiting: rest.length - page.length, set_aside };
}

export function read(body: Body, { version }: Call): { marked_read: number } {
  const me = auth(body), aside = (body.aside ?? []) as NonNullable<MessageReadRequest["aside"]>;
  // A server of 0.2.x gets its whole inbox in one answer and confirms it in one call. Refused, it would show it again for ever.
  const ids = messageIds(body, "message_ids", version === null ? MAX_REQUEST_BYTES : MAX_READ);
  if (!Array.isArray(aside) || !aside.every((entry) => typeof entry?.pool_id === "string" && Number.isSafeInteger(entry.last_id))) {
    throw new Refused("bad_request", `"aside" must be a list of {"pool_id", "last_id"}`);
  }
  return tx(() => {
    const marked_read = markRead(me.id, ids, aside);
    crashPoint("ack-before-commit");
    return { marked_read };
  });
}

/** For `cct messages`: the latest messages of all pools and peers, or of one pool, also of an ended one. */
export function messageLog(body: Body): InboxMessage[] {
  const name = optional(body, "pool_name", "string"), pool = name ? findPool(name) : undefined;
  if (name && !pool) throw new Refused("pool_not_found", refusals.pool_not_found(name));
  const before = optional(body, "before_id", "integer") ?? Number.MAX_SAFE_INTEGER, limit = between(optional(body, "limit", "integer") ?? 50, 1, 500);
  return lastMessages(CLI.id, "m.id < :before AND (:pool = '' OR m.pool_id = :pool)", { before, pool: pool?.id ?? "" }, limit);
}

/** What a new member learns of the past: the last messages to the whole pool, and how many there are. */
export function broadcasts(poolId: string, me: string): { total: number; recent: InboxMessage[] } {
  const where = `m.pool_id = :pool AND ${IS_BROADCAST}`;
  const { total } = get<{ total: number }>(`SELECT COUNT(*) AS total FROM messages m WHERE ${where}`, { pool: poolId })!;
  return { total, recent: lastMessages(me, where, { pool: poolId }, RECENT_ROWS) };
}

/** One message with its readers, a page of a pool, or the last direct messages of the caller. Notices are in no list. */
export function history(body: Body, call: Call): PoolHistory | MessageHistory | { messages: InboxMessage[] } {
  const me = authOrCli(body, call).id, id = optional(body, "message_id", "integer"), name = optional(body, "pool_name", "string");
  if (id !== undefined) {
    const message = readable(id, me, true);
    const recipients = all<PeerRow & { read_at: string | null }>(
      "SELECT p.*, r.read_at FROM message_recipients r JOIN peers p ON p.id = r.peer_id WHERE r.message_id = ? ORDER BY p.name", id);
    return { message, recipients: recipients.map(({ read_at, ...peer }) => {
      const { id, name, state, last_seen } = peerRef(peer);
      return { id, name, read_at, state, last_seen };
    }) };
  }
  if (name === undefined) {
    return { messages: lastMessages(me, `m.pool_id IS NULL AND m.from_id <> 'system' AND (m.from_id = :me
      OR EXISTS (SELECT 1 FROM message_recipients r WHERE r.message_id = m.id AND r.peer_id = :me))`, { me }, HISTORY_ROWS) };
  }
  const pool = findPool(name), before = optional(body, "before", "integer") ?? Number.MAX_SAFE_INTEGER;
  if (!pool) throw new Refused("pool_not_found", refusals.pool_not_found(name));
  if (me !== CLI.id && !get("SELECT 1 FROM pool_members WHERE pool_id = ? AND peer_id = ?", pool.id, me)) {
    throw new Refused("not_a_member", refusals.not_a_member(pool.name));
  }
  const where = `m.pool_id = :pool AND m.from_id <> 'system' AND ${READABLE}`, params = { pool: pool.id, me, former: 1 };
  const { total } = get<{ total: number }>(`SELECT COUNT(*) AS total FROM messages m WHERE ${where}`, params)!;
  return { messages: lastMessages(me, `${where} AND m.id < :before`, { ...params, before }, HISTORY_ROWS), total };
}
