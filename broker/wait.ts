// POST /message/wait: the broker answers when something changes for a peer. That is how a message reaches a session at once.
import type { ServerResponse } from "node:http";
import { HOLD_DEFAULT_MS, HOLD_MAX_MS, MAX_WAITS_PER_PEER, MAX_WAITS_TOTAL } from "../shared/constants.ts";
import { blocks } from "../shared/message-rules.ts";
import type { WaitResponse } from "../shared/types.ts";
import { Refused, afterCommit, crashPoint, get } from "./db.ts";
import { type Body, type Call, messageIds, optional, required } from "./http.ts";
import { countUnread, unread } from "./messages.ts";
import { auth, comeBack } from "./peers.ts";
import { openPools } from "./pools.ts";
import { endWait } from "./presence.ts";

const MAX_ITEMS = 100, MAX_EXCLUDED = 500;

/**
 * Names the state of a peer. IDs only grow and recipients are written only together with their message, so for the same highest
 * unread ID the unread messages can only become fewer: the number and that ID stand for exactly one set.
 */
export function cursorOf(peerId: string): string {
  const { count, last } = get<{ count: number; last: number }>(
    "SELECT COUNT(*) AS count, COALESCE(MAX(message_id), 0) AS last FROM message_recipients WHERE peer_id = ? AND read_at IS NULL", peerId)!;
  return `1.${count}.${last}.${openPools(peerId)}`;
}

interface Waiter {
  cursor: string;
  /** true: something changed, false: the time is over, undefined: the client has gone. */
  end(changed?: boolean): void;
}
const waiters = new Map<string, Set<Waiter>>();
let parked = 0;
export const openWaits = (): number => parked;

afterCommit((peerIds) => {
  for (const id of peerIds) {
    const waiting = waiters.get(id);
    if (!waiting) continue;
    const cursor = cursorOf(id);
    for (const waiter of [...waiting]) if (waiter.cursor !== cursor) waiter.end(true);
  }
});

function park(peerId: string, cursor: string, ms: number, res: ServerResponse): Promise<boolean | undefined> {
  return new Promise((resolve) => {
    const waiting = waiters.get(peerId) ?? new Set();
    const waiter: Waiter = {
      cursor,
      end(changed) {
        // A late close of the connection must not end a wait twice: by then the map may hold a new set for this peer.
        if (!waiting.delete(waiter)) return;
        if (!waiting.size) waiters.delete(peerId);
        parked--;
        clearTimeout(timer);
        res.off("close", gone);
        resolve(changed);
      },
    };
    const gone = () => waiter.end();
    const timer = setTimeout(() => waiter.end(false), ms);
    // On the response: a connection that serves many requests would collect listeners.
    res.once("close", gone);
    waiters.set(peerId, waiting.add(waiter));
    parked++;
  });
}

export async function wait(body: Body, call: Call): Promise<WaitResponse | undefined> {
  const peer = auth(body), pid = required(body, "pid", "integer"), pidStart = required(body, "pid_start", "string");
  const cursor = optional(body, "cursor", "string"), wakes = optional(body, "wakes", "boolean") ?? false;
  const exclude = messageIds(body, "exclude_ids", MAX_EXCLUDED);
  const ms = Math.min(Math.max(optional(body, "timeout_ms", "integer") ?? HOLD_DEFAULT_MS, 0), HOLD_MAX_MS);
  const answer = (changed: boolean): WaitResponse => {
    const messages = unread(peer.id, exclude), items = messages.filter(blocks);
    return {
      changed,
      cursor: cursorOf(peer.id),
      pools: openPools(peer.id),
      unread: countUnread(items),
      notices: messages.length - items.length,
      items: items.slice(-MAX_ITEMS).map(({ pool_name, broadcast, ...item }) => item),
    };
  };
  const lease = comeBack(peer, pid, pidStart, call.version);
  lease.wakes = wakes;
  if (cursor !== cursorOf(peer.id)) return answer(true);
  if (!ms) return answer(false);
  if (call.res.destroyed) return undefined;
  if ((waiters.get(peer.id)?.size ?? 0) >= MAX_WAITS_PER_PEER || parked >= MAX_WAITS_TOTAL) {
    throw new Refused("too_many_waits", "too many open waits for this peer", undefined, 429);
  }
  lease.waits++;
  const changed = await park(peer.id, cursor, ms, call.res);
  endWait(peer.id, lease);
  if (changed === undefined) return undefined;
  if (changed) crashPoint("wait-before-reply");
  return answer(changed);
}
