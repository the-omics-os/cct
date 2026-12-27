// Pools and their members. Only this file writes memberships.
import { randomBytes } from "node:crypto";
import { DAY_MS, PEER_ID_LENGTH } from "../shared/constants.ts";
import { NAME_FREE_AFTER_MS, isPoolName } from "../shared/message-rules.ts";
import { notices, refusals } from "../shared/message-text.ts";
import type { InviteResponse, InviteTarget, LeaveResponse, Pool, PoolCreateResponse } from "../shared/types.ts";
import { peersNamed, poolFor } from "./address.ts";
import { Refused, all, get, iso, now, run, touch, tx } from "./db.ts";
import { type Body, type Call, optional, required } from "./http.ts";
import { insertMessage } from "./messages.ts";
import { CLI, type PeerRow, auth, authOrCli, peerRef } from "./peers.ts";
import { ENDING_KEYS, isOnline } from "./presence.ts";

const RESTORABLE_MS = 30 * DAY_MS;
const MAX_INVITES = 20;

export type PoolRow = Pool & { metadata: string };

// --- Questions ---

/** A pool by its ID or name, also an ended one. The ID wins, so nobody can take it over with a pool of that name. */
export const findPool = (text: string): PoolRow | undefined =>
  get<PoolRow>("SELECT * FROM pools WHERE id = :text OR name = :text ORDER BY id = :text DESC", { text });

export function openPool(text: string): PoolRow {
  const pool = findPool(text);
  if (!pool) throw new Refused("pool_not_found", refusals.pool_not_found(text));
  if (pool.status !== "active") throw new Refused("pool_ended", refusals.pool_ended(pool.name));
  return pool;
}

/** Active members in the order in which they joined. */
export const membersOf = (poolId: string): (PeerRow & { role: "creator" | "member" })[] => all(
  `SELECT p.*, m.role FROM pool_members m JOIN peers p ON p.id = m.peer_id WHERE m.pool_id = ? AND m.status = 'active' ORDER BY m.joined_at`, poolId);

export const isMember = (poolId: string, peerId: string): boolean =>
  !!get("SELECT 1 FROM pool_members WHERE pool_id = ? AND peer_id = ? AND status = 'active'", poolId, peerId);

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

/** Makes a peer an active member, also a creator that had left: since then every member manages the pool. False: it is a member already. */
export function addMember(poolId: string, peerId: string, role: "creator" | "member" = "member"): boolean {
  const added = run(`INSERT INTO pool_members (pool_id, peer_id, role, status, joined_at) VALUES (?, ?, ?, 'active', ?)
    ON CONFLICT(pool_id, peer_id) DO UPDATE SET status = 'active', role = excluded.role, joined_at = excluded.joined_at, left_at = NULL, removed_by = NULL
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

/**
 * Ends a pool with all its memberships. A row that ended together with its peer is written again, because only that one would be restored.
 * One that ended before keeps its time: that is how far a former member may read.
 */
function endPool(poolId: string): void {
  for (const { id } of membersOf(poolId)) touch(id);
  run(`UPDATE pool_members SET status = 'left', left_at = :time WHERE pool_id = :pool AND (status = 'active'
    OR left_at = (SELECT died_at FROM peers p WHERE p.id = pool_members.peer_id))`, { time: iso(), pool: poolId });
  run("UPDATE pools SET status = 'archived' WHERE id = ?", poolId);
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

// --- Calls ---

const poolOf = (body: Body): PoolRow => openPool(required(body, "pool_name", "string"));

/** Nobody is online, and the last message, or without one the pool itself, is a week old. Then somebody else may have the name. */
function sleeps(pool: PoolRow, members: PeerRow[]): boolean {
  const last = get<{ created_at: string }>("SELECT created_at FROM messages WHERE pool_id = ? ORDER BY seq DESC LIMIT 1", pool.id)?.created_at ?? pool.created_at;
  return !members.some(({ id }) => isOnline(id)) && now() - Date.parse(last) >= NAME_FREE_AFTER_MS;
}

export function createPool(by: PeerRow | typeof CLI, body: Body): PoolCreateResponse {
  const name = required(body, "name", "string"), purpose = optional(body, "purpose", "string") ?? "";
  if (!isPoolName(name)) throw new Refused("bad_pool_name", refusals.bad_pool_name(name));
  return tx(() => {
    const old = get<PoolRow>("SELECT * FROM pools WHERE name = ?", name);
    if (old) {
      const members = membersOf(old.id);
      if (old.status === "active" && !sleeps(old, members)) {
        throw new Refused("pool_exists", refusals.pool_exists(name, members.length, members.filter(({ id }) => isOnline(id)).length));
      }
      // The old team keeps its pool under another name, so that the new one shares nothing with it.
      endPool(old.id);
      run("UPDATE pools SET name = name || '~' || id WHERE id = ?", old.id);
    }
    const id = randomBytes(PEER_ID_LENGTH / 2).toString("hex");
    run("INSERT INTO pools (id, name, purpose, created_by, created_at) VALUES (?, ?, ?, ?, ?)", id, name, purpose, by.id, iso());
    if (by !== CLI) addMember(id, by.id, "creator");
    return { pool_id: id, name, ...(old ? { replaced: old.id } : {}) };
  });
}
export const poolCreate = (body: Body, call: Call): PoolCreateResponse => createPool(authOrCli(body, call), body);

export function poolJoin(body: Body): { pool_id: string; name: string; purpose: string; already: boolean } {
  const me = auth(body);
  return tx(() => {
    const { id, name, purpose } = poolOf(body);
    const left = get<{ removed_by: string | null }>("SELECT removed_by FROM pool_members WHERE pool_id = ? AND peer_id = ? AND status = 'left'", id, me.id);
    if (left?.removed_by) throw new Refused("removed", refusals.removed(name));
    return { pool_id: id, name, purpose, already: !addMember(id, me.id) };
  });
}

export function poolLeave(body: Body): LeaveResponse {
  const me = auth(body);
  return tx(() => {
    const pool = poolOf(body), members = membersOf(pool.id).length;
    if (!endMembership(me.id, pool.id)) throw new Refused("not_a_member", refusals.not_a_member(pool.name));
    return { freed_claims: [], members };
  });
}

/** The target is a member at once, also if it is offline, and gets one notice. False: it is a member already. Call it inside tx(). */
export function inviteTo(pool: PoolRow, target: PeerRow, by: PeerRow | typeof CLI): boolean {
  if (!addMember(pool.id, target.id)) return false;
  insertMessage({ pool_id: pool.id, from_id: "system", from_name: null, body: notices.pool_invite(pool, by), msg_type: "pool_invite", to_id: target.id }, [target.id]);
  return true;
}

export function poolInvite(body: Body, call: Call): InviteResponse {
  const by = authOrCli(body, call), { peers } = body;
  if (!Array.isArray(peers) || !peers.length || peers.length > MAX_INVITES || !peers.every((text) => typeof text === "string")) {
    throw new Refused("bad_request", `"peers" must be a list of 1 to ${MAX_INVITES} names or IDs`);
  }
  return tx(() => {
    const pool = poolFor(required(body, "pool_name", "string"), by.id);
    const targets = peers.map((query): InviteTarget => {
      const found = peersNamed(query);
      if (found.length !== 1) return { query, result: found.length ? "ambiguous" : "not_found" };
      const { id, name, state, last_seen } = peerRef(found[0]);
      return { query, id, name, result: inviteTo(pool, found[0], by) ? "added" : "already", state, last_seen };
    });
    return { members: membersOf(pool.id).length, targets };
  });
}

/** For external programs that keep data of their own with a pool. */
export function poolMetadata(body: Body): { updated: true } {
  auth(body);
  run("UPDATE pools SET metadata = ? WHERE id = ?", optional(body, "metadata", "string") ?? "{}", poolOf(body).id);
  return { updated: true };
}
