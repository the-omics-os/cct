// Identities: who a session is, under which keys it comes back, and what is stored when it goes.
import { randomBytes } from "node:crypto";
import { BAD_SECRET, PEER_ID_LENGTH, PEER_NOT_FOUND, PEER_SECRET_LENGTH } from "../shared/constants.ts";
import type { Peer, PeerEntry, PeerRef, RegisterResponse } from "../shared/types.ts";
import { PROTOCOL, VERSION } from "../shared/version.ts";
import { Refused, all, get, iso, run, tx } from "./db.ts";
import { type Body, type Call, optional, required, sameSecret } from "./http.ts";
import { log, logError } from "./log.ts";
import { endMembership, endTime, restoreMemberships } from "./pools.ts";
import { type Lease, canReturn, connections, dropConnection, isOnline, signOfLife, stateOf, waker } from "./presence.ts";

/** `status` is only stored for a broker of 0.2.10 after a rollback. Nothing here reads it to find out who is online. */
export type PeerRow = Peer & { died_at: string | null; client_version: string | null };

const hex = (length: number) => randomBytes(length).toString("hex").slice(0, length);

export const findPeer = (id: string): PeerRow | undefined => get<PeerRow>("SELECT * FROM peers WHERE id = ?", id);

/** The peer that calls, by its ID and secret. Servers of 0.2.x react to both texts, so nothing else may be answered with them. */
export function auth(body: Body): PeerRow {
  const peer = findPeer(required(body, "peer_id", "string"));
  if (!peer) throw new Refused("peer_not_found", PEER_NOT_FOUND);
  if (!sameSecret(body.peer_secret, peer.secret)) throw new Refused("bad_secret", BAD_SECRET);
  return peer;
}

/** The command line as a caller. It proves itself with the token instead of a secret. */
export const CLI = { id: "cli", name: "cli" } as const;

/** For calls that the command line may make too. Without a valid token "cli" is an unknown peer. */
export function authOrCli(body: Body, call: Call): PeerRow | typeof CLI {
  return body.peer_id === CLI.id && call.trusted ? CLI : auth(body);
}

export function peerRef(peer: PeerRow): PeerRef {
  const { id, name, runtime, last_seen } = peer;
  return { id, name, runtime, state: isOnline(id) ? "online" : "offline", last_seen, waker: waker(id) };
}

// --- Keys ---

/** The peer that a session key leads to. A second row with the same key, for example from a rollback, never takes it over. */
function ownerOf(runtime: string, key: string): PeerRow | undefined {
  return get<PeerRow>("SELECT p.* FROM peer_keys k JOIN peers p ON p.id = k.peer_id WHERE k.runtime = ? AND k.session_key = ?", runtime, key)
    ?? get<PeerRow>("SELECT * FROM peers WHERE runtime = ? AND session_key = ? ORDER BY status = 'active' DESC, registered_at DESC LIMIT 1", runtime, key);
}

/** Adds a key to a peer. peers.session_key keeps the one used last: a broker of 0.2.10 knows no other. */
function addKey(peer: PeerRow, key: string): void {
  for (const each of [peer.session_key, key]) {
    if (canReturn(each)) run("INSERT OR IGNORE INTO peer_keys (runtime, session_key, peer_id, added_at) VALUES (?, ?, ?, ?)", peer.runtime, each, peer.id, iso());
  }
  if (canReturn(key) || !peer.session_key) run("UPDATE peers SET session_key = ? WHERE id = ?", key, peer.id);
}

// --- Registration ---

/**
 * Codex and os start several servers of 0.2.x in one host process, and one of them may know only the process, not the session. These
 * share one identity, but two sessions with keys of their own never do.
 */
function adoptable(runtime: string, hostPid: number | undefined, hostStart: string | undefined, key: string | null): PeerRow | undefined {
  if (!hostPid || runtime !== "codex" && runtime !== "os") return undefined;
  return all<PeerRow>(
    "SELECT * FROM peers WHERE runtime = ? AND host_pid = ? AND host_pid_start IS ? AND client_version IS NULL ORDER BY registered_at",
    runtime, hostPid, hostStart ?? null,
  ).find((peer) => isOnline(peer.id) && !(canReturn(peer.session_key) && canReturn(key)));
}

export function register(body: Body, { version }: Call): RegisterResponse {
  const pid = required(body, "pid", "integer"), pidStart = required(body, "pid_start", "string"), cwd = required(body, "cwd", "string");
  const runtime = optional(body, "runtime", "string") || "claude", key = optional(body, "session_key", "string") || null;
  const hostPid = optional(body, "host_pid", "integer"), hostStart = optional(body, "host_pid_start", "string");
  const name = optional(body, "name", "string"), explicit = optional(body, "name_is_explicit", "boolean");
  const git = [optional(body, "git_root", "string") ?? null, optional(body, "git_branch", "string") ?? null];
  const answer = tx(() => {
    const time = iso();
    const known = (key ? ownerOf(runtime, key) : undefined) ?? (version === null ? adoptable(runtime, hostPid, hostStart, key) : undefined);
    let peer = known;
    if (peer) revive(peer);
    else {
      const id = hex(PEER_ID_LENGTH);
      run(`INSERT INTO peers (id, name, secret, pid, pid_start, runtime, cwd, registered_at, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, name || `peer-${id}`, hex(PEER_SECRET_LENGTH), pid, pidStart, runtime, cwd, time, time);
      peer = findPeer(id)!;
    }
    if (known && explicit && name) peer.name = name;
    run(`UPDATE peers SET name = ?, pid = ?, pid_start = ?, host_pid = ?, host_pid_start = ?, cwd = ?, git_root = ?, git_branch = ?, last_seen = ?, client_version = ?
      WHERE id = ?`, peer.name, pid, pidStart, hostPid ?? null, hostStart ?? null, cwd, ...git, time, version, peer.id);
    if (key) addKey(peer, key);
    run(`INSERT INTO peer_connections (peer_id, pid, pid_start, host_pid, host_pid_start, registered_at, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(peer_id, pid, pid_start) DO UPDATE SET last_seen = excluded.last_seen`, peer.id, pid, pidStart, hostPid ?? null, hostStart ?? null, time, time);
    const wasOld = known && known.client_version === null && version !== null;
    return { id: peer.id, secret: peer.secret, name: peer.name, resumed: !!known, ...(wasOld ? { was_old: true as const } : {}) };
  });
  signOfLife(answer.id, pid, pidStart, version);
  log("info", "register", { peer: answer.id, name: answer.name, runtime, version: version ?? "old", resumed: String(answer.resumed) });
  return { ...answer, broker_version: VERSION, protocol: PROTOCOL };
}

/** A session went on under a new key. Its peer keeps the old ones, so that both conversations lead back to it. */
export function rekey(body: Body, { version }: Call): { id: string; name: string; added: boolean } {
  const peer = auth(body), key = required(body, "session_key", "string");
  if (!canReturn(key)) throw new Refused("bad_request", `"session_key" must be a key that can come back`);
  comeBack(peer, ...connectionOf(body, peer), version);
  return tx(() => {
    const owner = ownerOf(peer.runtime, key);
    if (owner && owner.id !== peer.id) {
      throw new Refused("key_in_use", `this session belongs to peer ${owner.name}/${owner.id}`, { id: owner.id, name: owner.name });
    }
    addKey(peer, key);
    return { id: peer.id, name: peer.name, added: !owner };
  });
}

// --- Coming and going ---

/** The connection that a call names. Without one it is the newest that is alive, or else the one that registered last. */
function connectionOf(body: Body, peer: PeerRow): [pid: number, pidStart: string] {
  const newest = connections(peer.id).at(-1);
  return [optional(body, "pid", "integer") ?? newest?.pid ?? peer.pid, optional(body, "pid_start", "string") ?? newest?.pidStart ?? peer.pid_start];
}

function revive(peer: PeerRow): void {
  if (peer.status === "active") return;
  tx(() => {
    run("UPDATE peers SET status = 'active', died_at = NULL WHERE id = ?", peer.id);
    if (peer.died_at) restoreMemberships(peer.id, peer.died_at);
  });
}

/** Any sign of life with the right secret brings a peer back, with the memberships that ended together with it. */
export function comeBack(peer: PeerRow, pid: number, pidStart: string, version: string | null): Lease {
  // On a full disk the peer is online all the same, and its next sign of life tries this again.
  try { revive(peer); } catch (error) { logError(error, "revive"); }
  return signOfLife(peer.id, pid, pidStart, version);
}

/** Never refused for a known peer: a server of 0.2.x without a session key would exit. */
export function heartbeat(body: Body, { version }: Call): { acknowledged: true } {
  const peer = auth(body);
  comeBack(peer, ...connectionOf(body, peer), version);
  return { acknowledged: true };
}

export function unregister(body: Body): { unregistered: boolean; connections_remaining: number } {
  const peer = auth(body), [pid, pidStart] = connectionOf(body, peer);
  run("DELETE FROM peer_connections WHERE peer_id = ? AND pid = ? AND pid_start = ?", peer.id, pid, pidStart);
  const connections_remaining = dropConnection(peer.id, pid, pidStart);
  if (!connections_remaining) storeOffline(peer);
  return { unregistered: !connections_remaining, connections_remaining };
}

/**
 * Stores that a peer is offline, in the form that a broker of 0.2.10 understands after a rollback. Its memberships stay, unless it
 * cannot come back.
 */
export function storeOffline(peer: PeerRow): void {
  const time = endTime();
  const stored = tx(() => {
    if (!run("UPDATE peers SET status = 'dead', died_at = ? WHERE id = ? AND status = 'active'", time, peer.id)) return false;
    // A broker of 0.2.10 would send notices about its unread broadcasts otherwise, sweep after sweep.
    run(`UPDATE message_recipients SET bounced_at = ? WHERE peer_id = ? AND read_at IS NULL AND bounced_at IS NULL
      AND EXISTS (SELECT 1 FROM messages m WHERE m.id = message_id AND m.pool_id IS NOT NULL AND m.to_id IS NULL)`, time, peer.id);
    if (!canReturn(peer.session_key)) {
      const pools = all<{ pool_id: string }>("SELECT pool_id FROM pool_members WHERE peer_id = ? AND status = 'active'", peer.id);
      for (const { pool_id } of pools) endMembership(peer.id, pool_id, { at: time });
    }
    return true;
  });
  if (stored) log("info", "dead", { peer: peer.id, name: peer.name });
}

// --- What others see ---

export function setSummary(body: Body): { updated: true } {
  run("UPDATE peers SET summary = ? WHERE id = ?", required(body, "summary", "string"), auth(body).id);
  return { updated: true };
}

/** Everybody who is online, and those who share an open pool with the caller; for the command line all who are in an open pool. */
export function listPeers(body: Body, call: Call): { peers: PeerEntry[] } {
  const me = authOrCli(body, call);
  const pools = new Map<string, { id: string; name: string }[]>();
  for (const { peer_id, ...pool } of all<{ peer_id: string; id: string; name: string }>(
    `SELECT m.peer_id, p.id, p.name FROM pool_members m JOIN pools p ON p.id = m.pool_id
     WHERE m.status = 'active' AND p.status = 'active' ORDER BY p.name`)) {
    const list = pools.get(peer_id);
    if (list) list.push(pool);
    else pools.set(peer_id, [pool]);
  }
  const poolsOf = (id: string) => pools.get(id) ?? [];
  const mine = new Set(poolsOf(me.id).map(({ id }) => id));
  const entries = all<PeerRow>("SELECT * FROM peers ORDER BY last_seen DESC")
    .filter((peer) => {
      const state = stateOf(peer);
      return state === "online" || state === "offline" && poolsOf(peer.id).some(({ id }) => me === CLI || mine.has(id));
    })
    .map((peer) => ({
      ...peerRef(peer), cwd: peer.cwd, git_branch: peer.git_branch, summary: peer.summary, pools: poolsOf(peer.id).map(({ name }) => name),
    }));
  return { peers: [...entries.filter(({ state }) => state === "online"), ...entries.filter(({ state }) => state === "offline")] };
}
