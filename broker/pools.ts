// Pools, their members and claimed tasks. Only this file writes memberships.
import { randomBytes } from "node:crypto";
import { DAY_MS, PEER_ID_LENGTH } from "../shared/constants.ts";
import { AWAY_AFTER_MS, MAX_CLAIMS, NAME_FREE_AFTER_MS, isPoolName, isTaskName, taskKey } from "../shared/message-rules.ts";
import { notices, refusals, takeoverText } from "../shared/message-text.ts";
import type {
  Claim, ClaimResponse, Context, InviteResponse, InviteTarget, LeaveResponse, MemberRef, Pool, PoolCreateResponse, PoolEntry,
} from "../shared/types.ts";
import { peerNamed, peersNamed, poolFor } from "./address.ts";
import { Refused, all, get, iso, now, run, touch, tx } from "./db.ts";
import { type Body, type Call, optional, required } from "./http.ts";
import { broadcasts, deliver, notify } from "./messages.ts";
import { CLI, type PeerRow, auth, authOrCli, findPeer, peerRef } from "./peers.ts";
import { ENDING_KEYS, awayMs, isOnline, stateOf } from "./presence.ts";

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

/** Active members in the order in which they joined. One that has ended for good is left out already before its membership is. */
export const membersOf = (poolId: string): (PeerRow & { role: "creator" | "member" })[] => all<PeerRow & { role: "creator" | "member" }>(
  `SELECT p.*, m.role FROM pool_members m JOIN peers p ON p.id = m.peer_id WHERE m.pool_id = ? AND m.status = 'active' ORDER BY m.joined_at, m.rowid`, poolId)
  .filter((member) => stateOf(member) !== "gone");

export const isMember = (poolId: string, peerId: string): boolean =>
  !!get("SELECT 1 FROM pool_members WHERE pool_id = ? AND peer_id = ? AND status = 'active'", poolId, peerId);

export const openPools = (peerId: string): number => get<{ count: number }>(
  `SELECT COUNT(*) AS count FROM pool_members m JOIN pools p ON p.id = m.pool_id
   WHERE m.peer_id = ? AND m.status = 'active' AND p.status = 'active'`, peerId)!.count;

/** The open pools of a peer. */
export const poolsOf = (peerId: string): PoolRow[] => all<PoolRow>(
  `SELECT p.* FROM pool_members m JOIN pools p ON p.id = m.pool_id
   WHERE m.peer_id = ? AND m.status = 'active' AND p.status = 'active' ORDER BY p.created_at`, peerId);

/** The open pools with an online member or without members. The others sleep, and lists for everybody leave them out. */
export function poolsInUse(): PoolRow[] {
  const rows = all<PoolRow & { member: string | null }>(
    `SELECT p.*, m.peer_id AS member FROM pools p LEFT JOIN pool_members m ON m.pool_id = p.id AND m.status = 'active'
     WHERE p.status = 'active' ORDER BY p.created_at`);
  return [...new Map(rows.filter(({ member }) => member === null || isOnline(member)).map(({ member, ...pool }) => [pool.id, pool])).values()];
}

/** For lists. The history shows no notices, so none is the last message. */
const lastMessageAt = (poolId: string): string | null => get<{ created_at: string }>(
  "SELECT created_at FROM messages WHERE pool_id = ? AND from_id <> 'system' ORDER BY seq DESC LIMIT 1", poolId)?.created_at ?? null;

const memberRefs = (poolId: string): MemberRef[] => membersOf(poolId).map((member) => ({ ...peerRef(member), role: member.role }));

const claimsOf = (poolId: string): Claim[] => all(
  `SELECT c.task, c.owner_id, p.name AS owner_name, c.claimed_at, c.done_at FROM pool_claims c LEFT JOIN peers p ON p.id = c.owner_id
   WHERE c.pool_id = ? ORDER BY c.claimed_at, c.rowid`, poolId);

/** What a member needs to know to take part. */
const contextOf = ({ id, name, purpose }: PoolRow, me: string): Context =>
  ({ pool_id: id, name, purpose, members: memberRefs(id), claims: claimsOf(id), ...broadcasts(id, me) });

// --- Memberships; call these inside tx() ---

let lastEnd = 0;
/** Now, but after the last ending also within the same millisecond. If the clock was set back, the new time is taken. */
function afterLastEnd(): number {
  const time = now();
  return time > lastEnd || time < lastEnd - 1_000 ? time : lastEnd + 1;
}

/**
 * The time of leaving, of closing a pool or of the end of a peer. It is never the same twice, because a membership that ended at exactly
 * the time of its peer comes back with it.
 */
export const endTime = (): string => iso(lastEnd = afterLastEnd());

/**
 * The time of a new message. A former member may read up to the time it left, and nothing that was sent after it. When the clock was set
 * back, the time it left can lie ahead, so that is set back too. Except where a membership ended with its peer: the same time brings it back.
 */
export function messageTime(poolId: string | null): string {
  const time = iso(afterLastEnd());
  if (poolId) run(`UPDATE pool_members SET left_at = ? WHERE pool_id = ? AND status = 'left' AND left_at >= ?
    AND left_at IS NOT (SELECT died_at FROM peers p WHERE p.id = pool_members.peer_id)`, iso(Date.parse(time) - 1), poolId, time);
  return time;
}

/** Makes a peer an active member, also a creator that had left: since then every member manages the pool. False: it is a member already. */
export function addMember(poolId: string, peerId: string, role: "creator" | "member" = "member"): boolean {
  const added = run(`INSERT INTO pool_members (pool_id, peer_id, role, status, joined_at) VALUES (?, ?, ?, 'active', ?)
    ON CONFLICT(pool_id, peer_id) DO UPDATE SET status = 'active', role = excluded.role, joined_at = excluded.joined_at, left_at = NULL, removed_by = NULL
    WHERE status <> 'active'`, poolId, peerId, role, iso());
  if (added) touch(peerId);
  return !!added;
}

/**
 * Ends a membership, and the pool with its last one. The open claims of that member are free again; it returns their names, or undefined
 * if the peer was no member. `removedBy` is empty if it left by itself.
 */
export function endMembership(peerId: string, poolId: string, { at = endTime(), removedBy = null }: { at?: string; removedBy?: string | null } = {}): string[] | undefined {
  if (!run("UPDATE pool_members SET status = 'left', left_at = ?, removed_by = ? WHERE pool_id = ? AND peer_id = ? AND status = 'active'",
    at, removedBy, poolId, peerId)) return undefined;
  run(`UPDATE pools SET status = 'archived' WHERE id = ?
    AND NOT EXISTS (SELECT 1 FROM pool_members m WHERE m.pool_id = pools.id AND m.status = 'active')`, poolId);
  touch(peerId);
  return all<{ task: string }>("DELETE FROM pool_claims WHERE pool_id = ? AND owner_id = ? AND done_at IS NULL RETURNING task", poolId, peerId).map(({ task }) => task);
}

/**
 * Ends a pool with all its memberships. A row that ended together with its peer is written again, because only that one would be restored.
 * One that ended before keeps its time: that is how far a former member may read.
 */
function endPool(poolId: string): void {
  for (const { id } of membersOf(poolId)) touch(id);
  run(`UPDATE pool_members SET status = 'left', left_at = :time WHERE pool_id = :pool AND (status = 'active'
    OR left_at = (SELECT died_at FROM peers p WHERE p.id = pool_members.peer_id))`, { time: endTime(), pool: poolId });
  run("UPDATE pools SET status = 'archived' WHERE id = ?", poolId);
}

// A broker of 0.2.x ends the memberships of a session when that closes, and gives them the time of its death. So does this broker for a
// peer that cannot come back, which then sometimes does. No removal has that time: with it, `removed_by` is only what an invite by a
// broker of 0.2.x left there. Pools whose name was given to a new one have ended for good.
const RESTORE = `UPDATE pool_members SET status = 'active', left_at = NULL, removed_by = NULL WHERE status = 'left'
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
    // Nor does that broker know claims. Whoever left a pool there still holds them, and nobody else could get them.
    run(`DELETE FROM pool_claims WHERE done_at IS NULL AND pool_id IN (SELECT id FROM pools WHERE status = 'active')
      AND NOT EXISTS (SELECT 1 FROM pool_members m WHERE m.pool_id = pool_claims.pool_id AND m.peer_id = owner_id AND m.status = 'active')`);
  });
}

// --- Calls ---

const poolOf = (body: Body): PoolRow => openPool(required(body, "pool_name", "string"));

/** For what only a manager may do: that is the creator, every member once the creator has left, and the command line. */
function managedPool(body: Body, by: string): PoolRow {
  const pool = poolFor(required(body, "pool_name", "string"), by), creators = membersOf(pool.id).filter(({ role }) => role === "creator");
  if (by !== CLI.id && creators.length && !creators.some(({ id }) => id === by)) throw new Refused("creator_only", refusals.creator_only(creators[0]));
  return pool;
}

/** Nobody is online, and the last message, or without one the pool itself, is a week old. Then somebody else may have the name. */
function sleeps(pool: PoolRow, members: PeerRow[]): boolean {
  // Notices count here: a pool to which somebody was invited yesterday is in use.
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

export function poolJoin(body: Body): Context & { already: boolean } {
  const me = auth(body);
  return tx(() => {
    const pool = poolOf(body);
    const left = get<{ removed_by: string | null }>("SELECT removed_by FROM pool_members WHERE pool_id = ? AND peer_id = ? AND status = 'left'", pool.id, me.id);
    if (left?.removed_by) throw new Refused("removed", refusals.removed(pool.name));
    const already = !addMember(pool.id, me.id);
    return { ...contextOf(pool, me.id), already };
  });
}

export function poolContext(body: Body, call: Call): Context {
  const me = authOrCli(body, call).id;
  return contextOf(poolFor(required(body, "pool_name", "string"), me), me);
}

export function poolInfo(body: Body, call: Call): { pools: PoolEntry[] } {
  const me = authOrCli(body, call).id, scope = optional(body, "scope", "string") ?? "mine";
  if (scope !== "mine" && scope !== "all") throw new Refused("bad_request", `"scope" must be "mine" or "all"`);
  return { pools: (scope === "all" ? poolsInUse() : poolsOf(me)).map(({ id, name, purpose, created_by, created_at }) => ({
    id, name, purpose, created_by, created_at, last_message_at: lastMessageAt(id), members: memberRefs(id),
    my_claims: claimsOf(id).filter(({ owner_id, done_at }) => owner_id === me && !done_at).map(({ task }) => task),
  })) };
}

export function poolLeave(body: Body): LeaveResponse {
  const me = auth(body);
  return tx(() => {
    const pool = poolFor(required(body, "pool_name", "string"), me.id), members = membersOf(pool.id).length;
    return { freed_claims: endMembership(me.id, pool.id)!, members };
  });
}

/** Whoever is removed gets a notice and cannot join again. Who names itself just leaves. */
export function poolRemove(body: Body, call: Call): LeaveResponse & { peer: { id: string; name: string } } {
  const by = authOrCli(body, call), reason = optional(body, "reason", "string");
  return tx(() => {
    const pool = managedPool(body, by.id), members = membersOf(pool.id).length, { id, name } = peerNamed(required(body, "peer", "string"), pool);
    const freed_claims = endMembership(id, pool.id, { removedBy: id === by.id ? null : by.id })!;
    if (id !== by.id) notify(id, "pool_removed", notices.pool_removed(pool, by, reason), pool.id);
    return { freed_claims, members, peer: { id, name } };
  });
}

/** The claims stay as they are: nobody sees them any more. */
export function poolClose(body: Body, call: Call): LeaveResponse {
  const by = authOrCli(body, call), reason = optional(body, "reason", "string");
  return tx(() => {
    const pool = managedPool(body, by.id), members = membersOf(pool.id);
    endPool(pool.id);
    for (const { id } of members) if (id !== by.id) notify(id, "pool_closed", notices.pool_closed(pool, by, reason), pool.id);
    return { freed_claims: [], members: members.length };
  });
}

/** The target is a member at once, also if it is offline, and gets one notice. False: it is a member already. Call it inside tx(). */
export function inviteTo(pool: PoolRow, target: PeerRow, by: PeerRow | typeof CLI): boolean {
  if (!addMember(pool.id, target.id)) return false;
  notify(target.id, "pool_invite", notices.pool_invite(pool, by), pool.id);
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

// --- Claims: a name in a pool with one owner, so that no two members do the same work ---

type ClaimRow = Omit<Claim, "owner_name">;
const claimOf = (poolId: string, task: string): ClaimRow | undefined =>
  get<ClaimRow>("SELECT task, owner_id, claimed_at, done_at FROM pool_claims WHERE pool_id = ? AND task_key = ?", poolId, taskKey(task));

/** In a full pool a new claim takes the place of the task that was finished first: only its owner could unclaim that. False: none is finished. */
const dropOldestDone = (poolId: string): boolean => !!run(
  "DELETE FROM pool_claims WHERE rowid = (SELECT rowid FROM pool_claims WHERE pool_id = ? AND done_at IS NOT NULL ORDER BY done_at, rowid LIMIT 1)", poolId);

function taskOf(body: Body): string {
  if (!isTaskName(body.task)) throw new Refused("bad_task", refusals.bad_task);
  return body.task.trim();
}

/** Nobody is told about a claim, except the owner of an open one that is taken over. */
export function poolClaim(body: Body): ClaimResponse {
  const me = auth(body), task = taskOf(body), takeover = optional(body, "takeover", "boolean") ?? false;
  return tx(() => {
    const pool = poolFor(required(body, "pool_name", "string"), me.id), others = claimsOf(pool.id), old = claimOf(pool.id, task);
    const owner = old && findPeer(old.owner_id), mine = !!old && old.owner_id === me.id && !old.done_at;
    const free = !!old && !mine && (!!old.done_at || !owner || awayMs(owner) >= AWAY_AFTER_MS), taken = !old || takeover && free;
    if (!old && others.length >= MAX_CLAIMS && !dropOldestDone(pool.id)) throw new Refused("too_many_claims", refusals.too_many_claims);
    if (taken) {
      run(`INSERT INTO pool_claims (pool_id, task_key, task, owner_id, claimed_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(pool_id, task_key) DO UPDATE SET owner_id = excluded.owner_id, claimed_at = excluded.claimed_at, done_at = NULL`,
        pool.id, taskKey(task), task, me.id, iso());
      if (owner && !old!.done_at) deliver(me, { pool, peer: owner }, { body: takeoverText(old!.task), msg_type: "chat", urgency: "now" });
    }
    const claim = claimOf(pool.id, task)!, holder = findPeer(claim.owner_id);
    return {
      ...claim, claimed: taken || mine, new: taken, takeover_allowed: free && !taken,
      owner_name: holder?.name ?? null, owner_state: holder && isOnline(holder.id) ? "online" : "offline", owner_last_seen: holder?.last_seen ?? null,
      others: others.filter((other) => !other.done_at && other.task !== claim.task).map(({ task, owner_id, owner_name }) => ({ task, owner_id, owner_name })),
    };
  });
}

/** Gives a task back, or marks it as done: then it is not given out again. */
export function poolUnclaim(body: Body): { task: string; done: boolean } {
  const me = auth(body), task = taskOf(body), done = optional(body, "done", "boolean") ?? false;
  return tx(() => {
    const pool = poolFor(required(body, "pool_name", "string"), me.id), claim = claimOf(pool.id, task);
    if (!claim) throw new Refused("not_claimed", refusals.not_claimed(task));
    if (claim.owner_id !== me.id) throw new Refused("not_owner", refusals.not_owner(claim.task, { id: claim.owner_id, name: findPeer(claim.owner_id)?.name ?? null }));
    if (done) run("UPDATE pool_claims SET done_at = COALESCE(done_at, ?) WHERE pool_id = ? AND task_key = ?", iso(), pool.id, taskKey(task));
    else run("DELETE FROM pool_claims WHERE pool_id = ? AND task_key = ?", pool.id, taskKey(task));
    return { task: claim.task, done };
  });
}
