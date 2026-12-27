// Work that no request asks for.
import { all } from "./db.ts";
import { type PeerRow, storeOffline } from "./peers.ts";
import { isOnline } from "./presence.ts";

/** Every 30 s: stores who went offline without a goodbye. */
export function housekeep(): void {
  for (const peer of all<PeerRow>("SELECT * FROM peers WHERE status = 'active'")) if (!isOnline(peer.id)) storeOffline(peer);
}
