import { blocks, wakes } from "./message-rules.ts";
import type { InboxMessage } from "./types.ts";

// Private, derived file channel. SQLite remains authoritative; publication is
// NOT acknowledgement. No durable store, broker fence or exactly-once promise.
export const OS_INBOX_MAX_BYTES = 128 * 1024;
export const OS_INBOX_BODY_BYTES = 64 * 1024;
export const OS_INBOX_MAX_ROWS = 20;
export const OS_INBOX_MAX_OFFERED = 2048;
export const OS_RECEIPT_MAX_IDS = 256;
export const OS_RECEIPT_MAX_BYTES = 16 * 1024;

export interface OsInboxBinding {
  peerId: string;
  sessionId: string;
  producer: string;
}
/** Unread messages that nobody was given yet: direct ones, chat messages of pools, notices. */
export interface OsUnread { direct: number; pool: number; notices: number }
export interface OsInboxSnapshot extends OsInboxBinding {
  version: 1;
  timestamp: number;
  localBroker: boolean;
  /** Direct messages only: an extension of 0.2.x rejects the whole feed if it finds another one here. */
  messages: InboxMessage[];
  remainingDm: number;
  /** Unread pool messages and notices, those in `poolMessages` included: an extension of 0.2.x does not know that field. */
  poolCount: number;
  blocked?: string;
  /** Since 0.3.0. */
  poolMessages: InboxMessage[];
  /** What only a check shows: notices, and pool messages that never come through this feed. */
  notices: number;
  held: number;
  /** A message that may start a run did not fit in. Those before it have to go first, although they may start none themselves. */
  startsLater: boolean;
}
export interface OsInboxReceipt extends OsInboxBinding {
  version: 1;
  consumed: number[];
}
export const isAutomaticDm = (m: InboxMessage): boolean => blocks(m) && m.pool_id === null && m.pool_name === null;

export function parseOsInboxReceipt(raw: string, binding: OsInboxBinding): OsInboxReceipt | null {
  if (Buffer.byteLength(raw) > OS_RECEIPT_MAX_BYTES) return null;
  try {
    const r = JSON.parse(raw);
    if (!r || typeof r !== "object" || Array.isArray(r) || r.version !== 1 ||
        Object.keys(r).sort().join(",") !== "consumed,peerId,producer,sessionId,version" ||
        r.peerId !== binding.peerId || r.sessionId !== binding.sessionId || r.producer !== binding.producer ||
        !Array.isArray(r.consumed) || r.consumed.length === 0 || r.consumed.length > OS_RECEIPT_MAX_IDS ||
        !r.consumed.every((id: unknown) => Number.isSafeInteger(id) && Number(id) > 0) ||
        new Set(r.consumed).size !== r.consumed.length) return null;
    return r as OsInboxReceipt;
  } catch { return null; }
}

/** `held`: chat messages of pools that the caller keeps back for a check. */
export function buildOsInboxSnapshot(
  binding: OsInboxBinding, localBroker: boolean, messages: InboxMessage[], offered: ReadonlySet<number>, unread: OsUnread, held = 0,
): OsInboxSnapshot {
  const sorted = messages.filter(blocks).sort((a, b) => a.message_id - b.message_id);
  // Direct messages first: an extension of 0.2.x never takes a pool message, so those would fill the feed for ever.
  const eligible = [...sorted.filter(isAutomaticDm), ...sorted.filter((m) => m.pool_id !== null)];
  const snapshot: OsInboxSnapshot = {
    version: 1, ...binding, timestamp: Date.now(), localBroker, messages: [],
    remainingDm: 0, poolCount: unread.pool + unread.notices, poolMessages: [], notices: unread.notices, held, startsLater: false,
  };
  const oversized: number[] = [];
  let oversizedCount = 0;
  let bytes = 0;
  let newOffers = 0;
  let backpressure = false;
  // Leave room for bounded diagnostics. Oversized rows do not hide later messages.
  const baseBytes = Buffer.byteLength(JSON.stringify(snapshot)) + 4096;
  let rowBytes = 0;
  for (const m of eligible) {
    if (!Number.isSafeInteger(m.message_id) || m.message_id <= 0 || typeof m.body !== "string") continue;
    const bodyBytes = Buffer.byteLength(JSON.stringify(m.body));
    const serializedBytes = Buffer.byteLength(JSON.stringify(m)) + 1;
    if (bodyBytes > OS_INBOX_BODY_BYTES || baseBytes + serializedBytes > OS_INBOX_MAX_BYTES) {
      if (m.pool_id !== null) { snapshot.held++; continue; }
      oversizedCount++;
      if (oversized.length < 100) oversized.push(m.message_id);
      continue;
    }
    if (snapshot.messages.length + snapshot.poolMessages.length >= OS_INBOX_MAX_ROWS || bytes + bodyBytes > OS_INBOX_BODY_BYTES ||
        baseBytes + rowBytes + serializedBytes > OS_INBOX_MAX_BYTES) {
      snapshot.startsLater ||= wakes(m, "os");
      continue;
    }
    if (!offered.has(m.message_id) && offered.size + newOffers >= OS_INBOX_MAX_OFFERED) {
      backpressure = true;
      continue;
    }
    (m.pool_id === null ? snapshot.messages : snapshot.poolMessages).push(m);
    if (!offered.has(m.message_id)) newOffers++;
    bytes += bodyBytes;
    rowBytes += serializedBytes;
  }
  snapshot.remainingDm = Math.max(0, unread.direct - snapshot.messages.length);
  const reasons: string[] = [];
  if (oversizedCount) reasons.push(`oversized DM IDs: ${oversized.join(",")}${oversizedCount > oversized.length ? ` (+${oversizedCount - oversized.length} more)` : ""}; use manual check`);
  if (backpressure) reasons.push(`offered-ID backpressure (${OS_INBOX_MAX_OFFERED}); receipt or manual check required`);
  if (reasons.length) snapshot.blocked = reasons.join("; ");
  if (Buffer.byteLength(JSON.stringify(snapshot)) > OS_INBOX_MAX_BYTES) throw new Error("Inbox snapshot exceeds private channel bound");
  return snapshot;
}
