// Turns the text that a sender wrote into a pool or a peer. It must name one exactly: nothing is ever sent to a similar name.
import { refusals } from "../shared/message-text.ts";
import { Refused, all } from "./db.ts";
import { type PeerRow, findPeer, peerRef } from "./peers.ts";
import { type PoolRow, findPool, isMember, openPool } from "./pools.ts";
import { isOnline, stateOf } from "./presence.ts";

const MAX_CANDIDATES = 5;

/** Peers for an SQL condition that can get a message; with a pool, only its members. */
const reachable = (condition: string, text: string, pool?: PoolRow): PeerRow[] => all<PeerRow>(`SELECT * FROM peers WHERE ${condition}`, { text })
  .filter((peer) => stateOf(peer) !== "gone" && (!pool || isMember(pool.id, peer.id)));
const newest = (peers: PeerRow[]) => peers.sort((a, b) => b.last_seen.localeCompare(a.last_seen)).slice(0, MAX_CANDIDATES).map(peerRef);

/** The peers that a text names: by ID, by both ID and name, by the name of somebody online, by that of somebody offline. More than one: it is ambiguous. */
export function peersNamed(text: string, pool?: PoolRow): PeerRow[] {
  const found = reachable("id = :text OR name = :text OR id || '/' || name = :text OR name || '/' || id = :text", text, pool);
  const named = found.filter(({ name }) => name === text);
  return [
    found.filter(({ id }) => id === text),
    found.filter(({ name }) => name !== text),
    named.filter(({ id }) => isOnline(id)),
  ].find((peers) => peers.length) ?? named;
}

/** The one peer that a text names; with a pool, among its members. */
export function peerNamed(text: string, pool?: PoolRow): PeerRow {
  const found = peersNamed(text, pool);
  if (found.length === 1) return found[0];
  if (found.length) throw new Refused("peer_ambiguous", refusals.peer_ambiguous(text, found.length), { candidates: newest(found) });
  const [outside] = pool ? peersNamed(text) : [];
  if (pool && outside) throw new Refused("target_not_a_member", refusals.target_not_a_member(outside, pool.name));
  const similar = text.length < 3 ? [] : reachable("substr(name, 1, length(:text)) = :text OR substr(id, 1, length(:text)) = :text", text, pool);
  throw new Refused("peer_not_found", refusals.peer_not_found(text), { candidates: newest(similar) });
}

/** The peer with this ID and no other, for replies and old clients. With a pool it has to be a member. */
export function peerWithId(id: string, pool?: PoolRow | null): PeerRow {
  const peer = findPeer(id);
  if (!peer || stateOf(peer) === "gone") throw new Refused("peer_not_found", refusals.peer_not_found(id));
  if (pool && !isMember(pool.id, id)) throw new Refused("target_not_a_member", refusals.target_not_a_member(peer, pool.name));
  return peer;
}

/** Where a message goes: to one peer, to one member of a pool, or without a peer to the whole pool. */
export interface Target { pool: PoolRow | null; peer: PeerRow | null }

/** An open pool that the sender may write to. */
export function poolFor(text: string, senderId: string): PoolRow {
  const pool = openPool(text);
  if (senderId !== "cli" && !isMember(pool.id, senderId)) throw new Refused("not_a_member", refusals.not_a_member(pool.name));
  return pool;
}

/** `@pool`, `@pool/peer` or a peer. */
export function targetOf(to: string, senderId: string): Target {
  if (!to.startsWith("@")) return { pool: null, peer: peerNamed(to) };
  const text = to.slice(1), slash = text.indexOf("/");
  // Pools of 0.2.x can have a slash in their name.
  if (slash < 0 || findPool(text)?.status === "active") return { pool: poolFor(text, senderId), peer: null };
  const pool = poolFor(text.slice(0, slash), senderId);
  return { pool, peer: peerNamed(text.slice(slash + 1), pool) };
}
