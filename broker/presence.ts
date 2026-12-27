// Who is online. Every connection of a peer has a lease in memory that its signs of life renew: register, rekey, heartbeat, and the
// start and end of a wait. No process is ever looked at: behind a proxy or on another machine a PID says nothing.
import {
  AWAKE_STEP_MS, KEEP_AFTER_ABSENCE_MS, LONG_ABSENCE_MS, ONLINE_LEASE_MS, START_SEED_MS,
} from "../shared/constants.ts";
import type { Peer } from "../shared/types.ts";
import { all, get, iso, now, run, setMeta, tx } from "./db.ts";
import { logError } from "./log.ts";

const LOOK_MS = 5_000;
/** Signs of life are written to the database at most this often per peer. */
const STORE_MS = 10_000;

export interface Lease {
  readonly pid: number;
  readonly pidStart: string;
  lastSign: number;
  /** Open waits. As long as there is one, the connection is alive. */
  waits: number;
  /** What the latest wait said: this session can be started while it is idle. */
  wakes: boolean;
  /** Version of the client in its latest sign of life. null: older than 0.3.0. */
  version: string | null;
}

interface Presence { lastSign: number; stored: number; leases: Map<string, Lease> }
const peers = new Map<string, Presence>();

// --- Awake clock ---

let looked = 0, awake = 0;

/** Time since the start without sleep: one step between two looks counts for at most 10 s, so a sleeping computer takes nobody offline. */
export function awakeNow(): number {
  const step = now() - looked;
  looked += step;
  if (step > LONG_ABSENCE_MS) keepIdentities();
  return awake += Math.min(Math.max(step, 0), AWAKE_STEP_MS);
}

/** After a long absence every identity looks old, so none may be deleted for some days. */
function keepIdentities(): void {
  try { setMeta("identities_kept_until", iso(now() + KEEP_AFTER_ABSENCE_MS)); } catch (error) { logError(error, "keep-identities"); }
}

/**
 * Starts the clock. The connections that the last broker knew at its end count as online for one lease: they need some
 * seconds to come back.
 */
export function startPresence(): NodeJS.Timeout {
  looked = now();
  const { newest } = get<{ newest: string | null }>("SELECT MAX(last_seen) AS newest FROM peers")!;
  if (newest) {
    if (now() - Date.parse(newest) > LONG_ABSENCE_MS) keepIdentities();
    const rows = all<{ peer_id: string; pid: number; pid_start: string; client_version: string | null }>(
      `SELECT c.peer_id, c.pid, c.pid_start, p.client_version FROM peer_connections c JOIN peers p ON p.id = c.peer_id
       WHERE c.last_seen >= ? ORDER BY c.registered_at`, iso(Date.parse(newest) - START_SEED_MS));
    for (const { peer_id, pid, pid_start, client_version } of rows) {
      lease(presence(peer_id), pid, pid_start, client_version);
    }
  }
  return setInterval(awakeNow, LOOK_MS).unref();
}

// --- Leases ---

function presence(peerId: string): Presence {
  let peer = peers.get(peerId);
  if (!peer) peers.set(peerId, peer = { lastSign: awakeNow(), stored: -Infinity, leases: new Map() });
  return peer;
}

function lease(peer: Presence, pid: number, pidStart: string, version: string | null): Lease {
  const key = `${pid}:${pidStart}`;
  let found = peer.leases.get(key);
  if (!found) peer.leases.set(key, found = { pid, pidStart, lastSign: awakeNow(), waits: 0, wakes: false, version });
  return found;
}

const isLive = (lease: Lease): boolean => lease.waits > 0 || awakeNow() - lease.lastSign <= ONLINE_LEASE_MS;

/** The living connections of a peer, the newest last. */
export function connections(peerId: string): Lease[] {
  return [...peers.get(peerId)?.leases.values() ?? []].filter(isLive);
}

export const isOnline = (peerId: string): boolean => connections(peerId).length > 0;
export const onlineIds = (): string[] => [...peers.keys()].filter(isOnline);

/** A sign of life of one connection. */
export function signOfLife(peerId: string, pid: number, pidStart: string, version: string | null): Lease {
  const peer = presence(peerId), current = lease(peer, pid, pidStart, version);
  current.version = version;
  current.lastSign = peer.lastSign = awakeNow();
  if (peer.lastSign - peer.stored >= STORE_MS) {
    peer.stored = peer.lastSign;
    for (const [key, other] of peer.leases) if (!isLive(other)) peer.leases.delete(key);
    // Presence itself is in memory. A database that cannot be written must take nobody offline.
    try { store(peerId, [...peer.leases.values()]); } catch {}
  }
  return current;
}

function store(peerId: string, leases: Lease[]): void {
  const time = iso();
  tx(() => {
    run("UPDATE peers SET last_seen = ? WHERE id = ?", time, peerId);
    for (const { pid, pidStart } of leases) {
      run(`INSERT INTO peer_connections (peer_id, pid, pid_start, registered_at, last_seen) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(peer_id, pid, pid_start) DO UPDATE SET last_seen = excluded.last_seen`, peerId, pid, pidStart, time, time);
    }
  });
}

/** The end of a wait is a sign of life too, unless the connection was unregistered in the meantime. */
export function endWait(peerId: string, lease: Lease): void {
  lease.waits--;
  if ([...peers.get(peerId)?.leases.values() ?? []].includes(lease)) signOfLife(peerId, lease.pid, lease.pidStart, lease.version);
}

/** The connection says goodbye. Returns how many others of the peer are alive. */
export function dropConnection(peerId: string, pid: number, pidStart: string): number {
  peers.get(peerId)?.leases.delete(`${pid}:${pidStart}`);
  return connections(peerId).length;
}

// --- Questions about a peer ---

/** Session keys that end with their process. A peer with such a key, or without one, cannot come back. */
export const ENDING_KEYS = ["codex-host:", "os-host:", "grok-host:", "once:"] as const;

export function canReturn(sessionKey: string | null): sessionKey is string {
  return !!sessionKey && !ENDING_KEYS.some((prefix) => sessionKey.startsWith(prefix));
}

/** "gone": not online, and nobody can come back under this identity. Such a peer is neither listed nor addressable. */
export function stateOf(peer: Pick<Peer, "id" | "session_key">): "online" | "offline" | "gone" {
  return isOnline(peer.id) ? "online" : canReturn(peer.session_key) ? "offline" : "gone";
}

/** Can this agent be started while it is idle? null: online, but only with connections that are older than 0.3.0. */
export function waker(peerId: string): boolean | null {
  const live = connections(peerId);
  return live.length && live.every(({ version }) => version === null) ? null : live.some(({ wakes }) => wakes);
}

/** 0 while the peer is online, else the time since its last sign of life: awake time, or wall time if this broker never saw the peer. */
export function awayMs(peer: Pick<Peer, "id" | "last_seen">): number {
  const known = peers.get(peer.id);
  if (!known) return Math.max(0, now() - Date.parse(peer.last_seen));
  return isOnline(peer.id) ? 0 : awakeNow() - known.lastSign;
}
