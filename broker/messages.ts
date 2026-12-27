// Messages and who has to read them. Only this file writes recipients and read marks.
import { blocks } from "../shared/message-rules.ts";
import type { MessageReadRequest, Urgency, WaitItem } from "../shared/types.ts";
import { all, get, iso, run, touch } from "./db.ts";
import { isOnline } from "./presence.ts";

/**
 * SQL condition for a message `m`: it went to a whole pool. A pool message without a sender name and with exactly one recipient
 * came from a broker of 0.2.x and may have been meant for that one alone, so it does not count.
 */
export const IS_BROADCAST = `(m.pool_id IS NOT NULL AND m.msg_type = 'chat' AND m.to_id IS NULL
  AND (m.from_name IS NOT NULL OR (SELECT COUNT(*) FROM message_recipients x WHERE x.message_id = m.id) <> 1))`;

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
  const time = iso();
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

/** Unread messages that may refuse a tool call, by pool. Notices do not count. */
export function countUnread(messages: readonly Unread[]): { total: number; by_pool: { pool_id: string | null; pool_name: string | null; count: number }[] } {
  const by_pool = new Map<string | null, { pool_id: string | null; pool_name: string | null; count: number }>();
  let total = 0;
  for (const message of messages) {
    if (!blocks(message)) continue;
    total++;
    const entry = by_pool.get(message.pool_id);
    if (entry) entry.count++;
    else by_pool.set(message.pool_id, { pool_id: message.pool_id, pool_name: message.pool_name, count: 1 });
  }
  return { total, by_pool: [...by_pool.values()] };
}
