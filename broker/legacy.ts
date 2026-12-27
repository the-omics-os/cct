// What sessions and commands of 0.2.4 to 0.2.10 call and newer ones do not, answered in the form that they expect. Nothing else
// imports this file: without the call in main.ts their support ends.
import { LINE_BREAK, blocks } from "../shared/message-rules.ts";
import { THROTTLE_REMOVED, VOTES_REMOVED, refusals } from "../shared/message-text.ts";
import type { MessageSendResponse, PeerInfo, PollMessage, PoolInfo, PoolStatusResponse, UnreadCountResponse } from "../shared/types.ts";
import { type Target, peerWithId, poolFor } from "./address.ts";
import { Refused, all, get, iso, now, tx } from "./db.ts";
import { type Body, type Route, type Routes, optional, required, requireToken } from "./http.ts";
import { countUnread, deliver, textOf, unread } from "./messages.ts";
import { CLI, type PeerRow, auth } from "./peers.ts";
import { type PoolRow, createPool, findPool, inviteTo, membersOf, poolsInUse } from "./pools.ts";
import { connections, isOnline, stateOf } from "./presence.ts";

const MAX_OFFLINE = 30, MAX_STALE = 5;

// --- Lists ---

/**
 * Everybody who is online, then some who are offline. An old client looks for the beginning of a name in this list: without the offline
 * "api" its message would go to "api-2". So those come first, whatever their number, one for each name.
 */
function listPeers(): PeerInfo[] {
  const pools = new Map<string, PeerInfo["pools"]>();
  for (const { peer_id, ...pool } of all<PeerInfo["pools"][number] & { peer_id: string }>(
    `SELECT m.peer_id, m.pool_id, p.name AS pool_name, m.role FROM pool_members m JOIN pools p ON p.id = m.pool_id
     WHERE m.status = 'active' AND p.status = 'active'`)) pools.set(peer_id, [...pools.get(peer_id) ?? [], pool]);
  const peers = all<PeerRow>("SELECT * FROM peers ORDER BY last_seen DESC");
  const online = peers.filter(({ id }) => isOnline(id)), taken = new Set(online.map(({ name }) => name));
  const similar: PeerRow[] = [], others: PeerRow[] = [];
  for (const peer of peers) {
    if (stateOf(peer) !== "offline" || taken.has(peer.name)) continue;
    if (online.some(({ name }) => name.startsWith(peer.name))) {
      similar.push(peer);
      taken.add(peer.name);
    } else if (pools.has(peer.id)) others.push(peer);
  }
  const entry = ({ id, name, pid, cwd, git_root, git_branch, summary, registered_at, last_seen }: PeerRow, note = ""): PeerInfo => ({
    id, name, pid, cwd, git_root, git_branch, summary: note + summary, status: "active", registered_at, last_seen,
    connections: connections(id).length, pools: pools.get(id) ?? [],
  });
  return [...online.map((peer) => entry(peer)), ...[...similar, ...others.slice(0, MAX_OFFLINE)]
    .map((peer) => entry(peer, `[OFFLINE since ${peer.last_seen}; messages are stored until it returns] `))];
}

const poolInfo = (pool: PoolRow): PoolInfo =>
  ({ ...pool, members: membersOf(pool.id).map(({ id, name, role }) => ({ pool_id: pool.id, peer_id: id, peer_name: name, role, status: "active" })) });

function listPools(body: Body): PoolInfo[] {
  const peerId = optional(body, "peer_id", "string");
  const ids = peerId ? all<{ pool_id: string }>("SELECT pool_id FROM pool_members WHERE peer_id = ? AND status = 'active'", peerId).map(({ pool_id }) => pool_id) : poolsInUse();
  return ids.map((id) => findPool(id)!).filter(({ status }) => status === "active").map(poolInfo);
}

function poolStatus(body: Body): PoolStatusResponse {
  const name = required(body, "pool_name", "string"), pool = findPool(name);
  if (!pool) throw new Refused("pool_not_found", refusals.pool_not_found(name));
  const { count } = get<{ count: number }>("SELECT COUNT(*) AS count FROM messages WHERE pool_id = ? AND created_at > ?", pool.id, iso(now() - 3_600_000))!;
  return { ...poolInfo(pool), recent_message_count: count };
}

// --- Messages ---

function send(from: PeerRow | typeof CLI, body: Body): MessageSendResponse {
  const text = textOf(body), type = optional(body, "msg_type", "string"), poolName = optional(body, "pool_name", "string"), peerId = optional(body, "to_peer_id", "string");
  if (!poolName && !peerId) throw new Refused("bad_request", refusals.bad_request);
  return tx(() => {
    const target: Target = { pool: poolName ? poolFor(poolName, from.id) : null, peer: null };
    if (peerId) target.peer = peerWithId(peerId, target.pool);
    const { message_id, seq, recipients } = deliver(from, target, { body: text, msg_type: type === "service_event" ? type : "chat" });
    const offline = recipients.filter(({ state }) => state === "offline").sort((a, b) => b.last_seen.localeCompare(a.last_seen));
    const stale = offline.slice(0, MAX_STALE).map(({ id, name, last_seen }) =>
      ({ peer_id: id, peer_name: name, last_seen, age_seconds: Math.round((now() - Date.parse(last_seen)) / 1000) }));
    // An old server takes the difference of the two numbers for those who are online, so members it is not told about do not count.
    return { message_id, seq, recipient_count: recipients.length - offline.length + stale.length, ...(stale.length ? { stale_recipients: stale } : {}) };
  });
}

/** Notices that the last peek of a peer returned. */
const shown = new Map<string, Set<number>>();
/** The newest message when the first old session asked. Which of those before it the last broker had returned is not known. */
let inherited: number | undefined;

/** Old servers print a body as it is. So a line in it that looks like the header of another message gets a mark. */
const FORGED_HEADER = new RegExp(`(${LINE_BREAK.source})(?=\\[DM\\] |\\[pool:)`, "g");

/** The whole inbox. */
function peek(body: Body): { messages: PollMessage[]; unread: UnreadCountResponse; busy_peers: []; pool_throttles: [] } {
  const { id } = auth(body), waiting = unread(id);
  shown.set(id, new Set(waiting.filter((message) => !blocks(message)).map(({ message_id }) => message_id)));
  const messages = all<PollMessage>(
    `SELECT m.id AS message_id, m.pool_id, p.name AS pool_name, m.from_id, COALESCE(m.from_name, s.name) AS from_name, s.cwd AS from_cwd,
       s.git_branch AS from_branch, s.summary AS from_summary, m.body, m.msg_type, m.seq, m.created_at
     FROM message_recipients r JOIN messages m ON m.id = r.message_id LEFT JOIN pools p ON p.id = m.pool_id LEFT JOIN peers s ON s.id = m.from_id
     WHERE r.peer_id = ? AND r.read_at IS NULL ORDER BY m.id`, id)
    .map((message) => ({ ...message, body: message.body.replace(FORGED_HEADER, "$1> ") }));
  return { messages, unread: countUnread(waiting), busy_peers: [], pool_throttles: [] };
}

/**
 * What may refuse a tool call. Some old servers take from this number all messages that their last check returned, until the next check
 * confirms them. So the notices among them have to count too, or each would hide a new message.
 */
function unreadCount(body: Body): UnreadCountResponse {
  const id = required(body, "peer_id", "string"), notices = shown.get(id);
  const newest = inherited ??= get<{ id: number | null }>("SELECT MAX(id) AS id FROM messages")!.id ?? 0;
  return countUnread(unread(id), (message) => blocks(message) || (notices ? notices.has(message.message_id) : message.message_id <= newest));
}

// --- Pools ---

function inviteOne(by: PeerRow | typeof CLI, body: Body): { invited: true; pool_id: string } {
  return tx(() => {
    const pool = poolFor(required(body, "pool_name", "string"), by.id);
    inviteTo(pool, peerWithId(required(body, "target_peer_id", "string")), by);
    return { invited: true, pool_id: pool.id };
  });
}

const refuse = (text: string) => (): never => { throw new Refused("gone", text); };

/** Adds the calls of 0.2.x to the table. Where both generations use a path, the fields of the request tell which one it is. */
export function withLegacy(routes: Routes): Routes {
  const open = (run: Route["run"]): Route => ({ access: "open", run });
  const [newSend, newInvite] = [routes["POST /message/send"], routes["POST /pool/invite"]] as [Route, Route];
  return {
    ...routes,
    "POST /message/send": open((body, call) => {
      if (body.to === undefined) return send(auth(body), body);
      requireToken(call);
      return newSend.run(body, call);
    }),
    "POST /pool/invite": open((body, call) => (body.target_peer_id === undefined ? newInvite.run(body, call) : inviteOne(auth(body), body))),
    "POST /list-peers": open(listPeers),
    "POST /pool/list": open(listPools),
    "POST /pool/status": open(poolStatus),
    "POST /message/peek": open(peek),
    "POST /message/unread-count": open(unreadCount),
    "POST /pool/create-cli": open((body) => createPool(CLI, body)),
    "POST /pool/invite-cli": open((body) => inviteOne(CLI, body)),
    "POST /message/send-cli": open((body) => send(CLI, body)),
    "POST /pool/propose-release": open(refuse(VOTES_REMOVED)),
    "POST /pool/vote-release": open(refuse(VOTES_REMOVED)),
    "POST /pool/release-status": open(() => ({ proposals: [] })),
    "POST /pool/set-idle": open(refuse(THROTTLE_REMOVED)),
    "POST /pool/clear-idle": open(refuse(THROTTLE_REMOVED)),
  };
}
