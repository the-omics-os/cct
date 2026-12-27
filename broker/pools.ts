// Pools and their members. Only this file writes memberships.
import { DAY_MS } from "../shared/constants.ts";
import { all, get, iso, now, run, touch, tx } from "./db.ts";
import { ENDING_KEYS, isOnline } from "./presence.ts";

const RESTORABLE_MS = 30 * DAY_MS;

export const openPools = (peerId: string): number => get<{ count: number }>(
  `SELECT COUNT(*) AS count FROM pool_members m JOIN pools p ON p.id = m.pool_id
   WHERE m.peer_id = ? AND m.status = 'active' AND p.status = 'active'`, peerId)!.count;

/** IDs of the open pools with an online member or without members. The others sleep, and lists for everybody leave them out. */
export function poolsInUse(): string[] {
  const rows = all<{ id: string; peer_id: string | null }>(
    `SELECT p.id, m.peer_id FROM pools p LEFT JOIN pool_members m ON m.pool_id = p.id AND m.status = 'active'
     WHERE p.status = 'active' ORDER BY p.created_at`);
  return [...new Set(rows.filter(({ peer_id }) => peer_id === null || isOnline(peer_id)).map(({ id }) => id))];
}

// --- Memberships; call these inside tx() ---

/** Makes a peer an active member. False: it is one already. */
export function addMember(poolId: string, peerId: string, role: "creator" | "member" = "member"): boolean {
  const added = run(`INSERT INTO pool_members (pool_id, peer_id, role, status, joined_at) VALUES (?, ?, ?, 'active', ?)
    ON CONFLICT(pool_id, peer_id) DO UPDATE SET status = 'active', joined_at = excluded.joined_at, left_at = NULL, removed_by = NULL
    WHERE status <> 'active'`, poolId, peerId, role, iso());
  if (added) touch(peerId);
  return !!added;
}

/** Ends a membership, and the pool with its last one. False: the peer was no member. `removedBy` is empty if it left by itself. */
export function endMembership(peerId: string, poolId: string, { at = iso(), removedBy = null }: { at?: string; removedBy?: string | null } = {}): boolean {
  if (!run("UPDATE pool_members SET status = 'left', left_at = ?, removed_by = ? WHERE pool_id = ? AND peer_id = ? AND status = 'active'",
    at, removedBy, poolId, peerId)) return false;
  run(`UPDATE pools SET status = 'archived' WHERE id = ?
    AND NOT EXISTS (SELECT 1 FROM pool_members m WHERE m.pool_id = pools.id AND m.status = 'active')`, poolId);
  touch(peerId);
  return true;
}

// A broker of 0.2.x ends the memberships of a session when that closes, and gives them the time of its death. So does this broker for a
// peer that cannot come back, which then sometimes does. Pools whose name was given to a new one have ended for good.
const RESTORE = `UPDATE pool_members SET status = 'active', left_at = NULL WHERE status = 'left' AND removed_by IS NULL
  AND pool_id IN (SELECT id FROM pools WHERE substr(name, -(length(id) + 1)) <> '~' || id)`;
const REOPEN = `UPDATE pools SET status = 'active' WHERE status = 'archived'
  AND EXISTS (SELECT 1 FROM pool_members m WHERE m.pool_id = pools.id AND m.status = 'active')`;

/** Gives a returning peer the memberships back that ended with it. */
export function restoreMemberships(peerId: string, diedAt: string): void {
  if (!run(`${RESTORE} AND peer_id = ? AND left_at = ?`, peerId, diedAt)) return;
  run(REOPEN);
  touch(peerId);
}

/** The same at every start for all peers that can come back, so that nobody takes the name of such a pool before its member returns. */
export function restoreAllMemberships(): void {
  const lasting = ENDING_KEYS.map((prefix) => `p.session_key NOT LIKE '${prefix}%'`).join(" AND ");
  tx(() => {
    run(`${RESTORE} AND left_at = (SELECT died_at FROM peers p WHERE p.id = pool_members.peer_id AND p.status = 'dead'
      AND p.session_key IS NOT NULL AND ${lasting} AND p.died_at >= ?)`, iso(now() - RESTORABLE_MS));
    run(REOPEN);
  });
}
