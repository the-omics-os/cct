// Work that no request asks for.
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as pause } from "node:timers/promises";
import {
  DAY_MS, FLAGS_DIR, KEEP_AFTER_MIGRATION_MS, KEEP_ENDED_PEERS_MS, KEEP_IDLE_PEERS_MS, KEEP_READ_MESSAGES_MS,
} from "../shared/constants.ts";
import { AWAY_AFTER_MS } from "../shared/message-rules.ts";
import { notices } from "../shared/message-text.ts";
import { all, get, iso, meta, now, run, tx } from "./db.ts";
import { logError } from "./log.ts";
import { insertMessage } from "./messages.ts";
import { type PeerRow, findPeer, storeOffline } from "./peers.ts";
import { endMembership } from "./pools.ts";
import { awakeNow, awayMs, canReturn, isOnline, stateOf } from "./presence.ts";

const HOUR_MS = 3_600_000;
const FIRST_CLEAN_MS = HOUR_MS, CLEAN_EVERY_MS = 6 * HOUR_MS;
const SLICE = 100;
/** An unread message that is younger than this keeps the identity to which it was sent. */
const KEEP_FOR_MAIL_MS = 7 * DAY_MS, KEEP_SILENT_SERVICES_MS = 7 * DAY_MS;

let nextClean = FIRST_CLEAN_MS;

/** Every 30 s. */
export function housekeep(): void {
  // Who went offline without a goodbye.
  for (const peer of all<PeerRow>("SELECT * FROM peers WHERE status = 'active'")) if (!isOnline(peer.id)) storeOffline(peer);
  reportAway();
  if (awakeNow() < nextClean) return;
  nextClean = awakeNow() + CLEAN_EVERY_MS;
  void clean().catch((error) => logError(error, "clean"));
}

/** Who was away at the last look, with the `last_seen` of that time. */
const looked = new Map<string, string>();

/**
 * Tells senders once that the recipient of a message is away and has not read it. Broadcasts are never reported. `bounced_at` is already
 * set where the answer to the send said that the recipient is offline, so until a peer returns, one look at its unread messages is enough.
 */
function reportAway(): void {
  const away = all<PeerRow>("SELECT * FROM peers").filter((peer) => awayMs(peer) >= AWAY_AFTER_MS && looked.get(peer.id) !== peer.last_seen);
  // Peer by peer, because the index begins with the peer: a look at all unread messages would hold up requests.
  const due = away.flatMap((recipient) =>
    all<{ message_id: number; from_id: string }>(
      `SELECT r.message_id, m.from_id FROM message_recipients r JOIN messages m ON m.id = r.message_id
       WHERE r.peer_id = ? AND r.read_at IS NULL AND r.bounced_at IS NULL AND m.to_id IS NOT NULL AND m.from_id NOT IN ('system', 'cli')`, recipient.id)
      .map((message) => ({ ...message, recipient })));
  if (due.length) tx(() => {
    for (const { message_id, from_id, recipient } of due) {
      run("UPDATE message_recipients SET bounced_at = ? WHERE message_id = ? AND peer_id = ?", iso(), message_id, recipient.id);
      const sender = findPeer(from_id);
      if (!sender || stateOf(sender) === "gone") continue; // Nobody would read it.
      const body = notices.bounce(message_id, recipient, canReturn(recipient.session_key) ? awayMs(recipient) : null);
      insertMessage({ pool_id: null, from_id: "system", from_name: null, body, msg_type: "bounce", to_id: from_id }, [from_id]);
    }
  });
  for (const { id, last_seen } of away) looked.set(id, last_seen);
}

/** Deletes what is old enough, in small transactions, so that requests are answered in between. */
export async function clean(): Promise<void> {
  const before = (ms: number) => iso(now() - ms);
  // For some time after the migration a broker of 0.2.10 has to find everything as it was.
  if ((meta("migrated_at") ?? "") > before(KEEP_AFTER_MIGRATION_MS)) return;

  for (const { id, session_key } of all<PeerRow>("SELECT * FROM peers WHERE last_seen < ? ORDER BY last_seen", before(KEEP_ENDED_PEERS_MS))) {
    // Read again: the peer may have come back since the list was made, or the computer may have slept for days.
    const peer = findPeer(id);
    if (!peer || isOnline(id) || canReturn(session_key) && (peer.last_seen >= before(KEEP_IDLE_PEERS_MS) || awaited(id, before(KEEP_FOR_MAIL_MS)))) continue;
    if ((meta("identities_kept_until") ?? "") > iso()) break;
    deletePeer(id);
    await pause();
  }

  // IDs grow with time, so the first young message ends the walk.
  for (let last = 0, rows: { id: number; created_at: string }[]; ; last = rows[rows.length - 1].id) {
    rows = all("SELECT id, created_at FROM messages WHERE id > ? ORDER BY id LIMIT ?", last, SLICE);
    const old = rows.filter(({ created_at }) => created_at < before(KEEP_READ_MESSAGES_MS));
    if (!old.length) break;
    tx(() => {
      for (const { id } of old) run("DELETE FROM messages WHERE id = ? AND NOT EXISTS (SELECT 1 FROM message_recipients WHERE message_id = messages.id AND read_at IS NULL)", id);
    });
    await pause();
  }

  tx(() => {
    run("DELETE FROM pools WHERE status = 'archived' AND created_at < ? AND NOT EXISTS (SELECT 1 FROM messages WHERE pool_id = pools.id)", before(KEEP_READ_MESSAGES_MS));
    run("DELETE FROM peer_connections WHERE last_seen < ?", before(DAY_MS));
    run("DELETE FROM services WHERE last_health < ?", before(KEEP_SILENT_SERVICES_MS));
  });
}

/** Is there an unread message for this peer alone that is younger than `since`? One from before 0.3.0 says so only if it is direct. */
const awaited = (peerId: string, since: string): boolean => !!get(
  `SELECT 1 FROM message_recipients r JOIN messages m ON m.id = r.message_id
   WHERE r.peer_id = ? AND r.read_at IS NULL AND (m.to_id IS NOT NULL OR m.pool_id IS NULL) AND m.created_at >= ? LIMIT 1`, peerId, since);

function deletePeer(id: string): void {
  tx(() => {
    for (const { pool_id } of all<{ pool_id: string }>("SELECT pool_id FROM pool_members WHERE peer_id = ? AND status = 'active'", id)) endMembership(id, pool_id);
    run("DELETE FROM peers WHERE id = ?", id);
  });
  for (const name of readdirSync(FLAGS_DIR)) if (name.startsWith(`${id}.`)) rmSync(join(FLAGS_DIR, name), { force: true });
}
