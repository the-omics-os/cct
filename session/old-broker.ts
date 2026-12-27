// A broker of 0.2.4 to 0.2.10 behind the calls of protocol 2, at polling speed. Whatever it does not know is left out or refused.
// Only loop.ts and runtimes/os.ts use this file, so a later release can delete it.
import type { BrokerClient } from "../shared/client.ts";
import { HEARTBEAT_INTERVAL_MS, OLD_BROKER_CHECK_MS } from "../shared/constants.ts";
import { PAGE_BYTES, PAGE_ROWS, blocks, takePage } from "../shared/message-rules.ts";
import { peerLabel, refusals } from "../shared/message-text.ts";
import type {
  Answer, Context, InboxMessage, InboxResponse, InviteResponse, InviteTarget, PeerEntry, PeerInfo, PeerRef, PollMessage, PoolEntry, PoolInfo,
  SendResponse, WaitItem, WaitResponse,
} from "../shared/types.ts";
import { NEEDS_NEW_BROKER } from "./texts.ts";

type Request = { peer_id: string; peer_secret?: string } & Record<string, any>;
type Result<T> = Promise<Answer<T>>;

const ok = <T>(data: T): Answer<T> => ({ ok: true, data });
const refuse = (error: string): Answer<never> => ({ ok: false, error });
const online = (id: string, name: string): PeerRef => ({ id, name, runtime: "", state: "online", last_seen: "", waker: null });

export class OldBroker {
  private beat = 0;
  private counted = -1;
  private pools = { count: 0, at: 0 };
  /** What each call of protocol 2 becomes. Every other call goes out as it is. */
  private readonly calls: Record<string, (request: Request) => Result<unknown>> = {
    "/message/wait": (request) => this.wait(request),
    "/message/inbox": (request) => this.inbox(request),
    "/message/send": (request) => this.send(request),
    "/peer/list": () => this.peerList(),
    "/pool/info": (request) => this.poolInfo(request),
    "/pool/context": (request) => this.context(request.pool_name),
    "/pool/join": (request) => this.join(request),
    "/pool/invite": (request) => this.invite(request),
    "/pool/leave": async (request) => {
      const left = await this.client.postOld("/pool/leave", request as any);
      return left.ok ? ok({ freed_claims: [], members: 0 }) : left;
    },
    ...Object.fromEntries(["/pool/claim", "/pool/unclaim", "/pool/history", "/pool/close", "/pool/remove"].map((path) => [path, async () => refuse(NEEDS_NEW_BROKER)])),
  };

  constructor(private readonly client: BrokerClient) {}

  post(path: string, request: Request): Result<any> {
    const call = this.calls[path];
    return call ? call(request) : this.client.postOld(path as any, request as any);
  }

  // --- Messages ---

  /** The state at once. Also keeps the peer alive, because this broker sees no waits. */
  private async wait({ peer_id, peer_secret, pid, pid_start, exclude_ids = [] }: Request): Result<WaitResponse> {
    const now = Date.now();
    if (now - this.beat >= HEARTBEAT_INTERVAL_MS) {
      const beat = await this.client.post("/heartbeat", { peer_id, peer_secret: peer_secret!, pid, pid_start });
      if (!beat.ok) return beat;
      this.beat = now;
    }
    if (now - this.pools.at >= OLD_BROKER_CHECK_MS) {
      const pools = await this.client.postOld("/pool/list", { peer_id });
      if (pools.ok) this.pools = { count: pools.data.length, at: now };
    }
    const count = await this.client.postOld("/message/unread-count", { peer_id });
    if (!count.ok) return count;
    let messages: PollMessage[] = [];
    if (count.data.total || count.data.total !== this.counted) {
      const inbox = await this.unread(peer_id, peer_secret, exclude_ids);
      if (!inbox.ok) return inbox;
      messages = inbox.data;
    }
    this.counted = count.data.total;
    const items = messages.map((message): WaitItem => ({ ...addressed(message), message_id: message.message_id, pool_id: message.pool_id, from_id: message.from_id, msg_type: message.msg_type }));
    const chat = messages.filter(blocks), by_pool = new Map<string | null, { pool_id: string | null; pool_name: string | null; count: number }>();
    for (const { pool_id, pool_name } of chat) {
      const entry = by_pool.get(pool_id);
      if (entry) entry.count++;
      else by_pool.set(pool_id, { pool_id, pool_name, count: 1 });
    }
    return ok({
      changed: true, cursor: "", pools: this.pools.count, unread: { total: chat.length, by_pool: [...by_pool.values()] },
      notices: messages.length - chat.length, items: items.filter(blocks),
    });
  }

  private async unread(peer_id: string, peer_secret: string | undefined, exclude: number[]): Result<PollMessage[]> {
    const inbox = await this.client.postOld("/message/peek", { peer_id, peer_secret: peer_secret! });
    if (!inbox.ok) return inbox;
    const left = new Set(exclude);
    // This broker sorts by a number that starts again in each pool.
    return ok(inbox.data.messages.filter(({ message_id }) => !left.has(message_id)).sort((a, b) => a.message_id - b.message_id));
  }

  private async inbox({ peer_id, peer_secret, exclude_ids = [], limit = PAGE_ROWS, max_bytes = PAGE_BYTES }: Request): Result<InboxResponse> {
    const unread = await this.unread(peer_id, peer_secret, exclude_ids);
    if (!unread.ok) return unread;
    const { page, waiting } = takePage(unread.data, limit, max_bytes);
    const messages = page.map(({ from_summary, seq, ...message }): InboxMessage => ({ ...message, ...addressed(message), reply_to: null }));
    return ok({ messages, waiting, set_aside: [] });
  }

  private async send({ peer_id, peer_secret, to, body, reply_to }: Request): Result<SendResponse> {
    if (!to) return refuse(reply_to ? refusals.reply_no_target(reply_to) : refusals.bad_request);
    const [peers, pools] = await Promise.all([this.client.postOld("/list-peers", {}), this.client.postOld("/pool/list", {})]);
    if (!peers.ok) return peers;
    if (!pools.ok) return pools;
    const text = String(to).slice(1), slash = text.indexOf("/");
    const broadcast = to.startsWith("@") && (slash < 0 || pools.data.some(({ name }) => name === text));
    const pool_name = to.startsWith("@") ? broadcast ? text : text.slice(0, slash) : undefined;
    const pool = pools.data.find(({ name }) => name === pool_name), inPool = (peer: PeerInfo) => peer.pools.some((each) => each.pool_id === pool?.id);
    let recipients: PeerRef[], to_peer_id: string | undefined;
    if (broadcast) recipients = peers.data.filter((peer) => peer.id !== peer_id && inPool(peer)).map(({ id, name }) => online(id, name));
    else {
      const query = pool_name === undefined ? to : text.slice(slash + 1), found = named(peers.data, query, pool && inPool);
      if (found.length !== 1) return refuse(found.length ? refusals.peer_ambiguous(query, found.length) : refusals.peer_not_found(query));
      if (found[0].id === peer_id) return refuse(refusals.to_self);
      to_peer_id = found[0].id;
      recipients = [online(found[0].id, found[0].name)];
    }
    const sent = await this.client.postOld("/message/send", { peer_id, peer_secret: peer_secret!, body, ...(pool_name === undefined ? {} : { pool_name }), ...(to_peer_id ? { to_peer_id } : {}) });
    return sent.ok ? ok({ message_id: sent.data.message_id, pool: pool ? { id: pool.id, name: pool.name } : null, urgency: null, recipients }) : sent;
  }

  // --- Peers and pools ---

  private async peerList(): Result<{ peers: PeerEntry[] }> {
    const peers = await this.client.postOld("/list-peers", {});
    return peers.ok ? ok({ peers: peers.data.map(({ id, name, cwd, git_branch, summary, last_seen, pools }) =>
      ({ ...online(id, name), last_seen, cwd, git_branch, summary, pools: pools.map(({ pool_name }) => pool_name) })) }) : peers;
  }

  private async poolInfo({ peer_id, scope }: Request): Result<{ pools: PoolEntry[] }> {
    const pools = await this.client.postOld("/pool/list", scope === "all" ? {} : { peer_id });
    return pools.ok ? ok({ pools: pools.data.map(({ id, name, purpose, created_by, created_at, members }) =>
      ({ id, name, purpose, created_by, created_at, last_message_at: null, members: membersOf(members), my_claims: [] })) }) : pools;
  }

  private async context(pool_name: string): Result<Context> {
    const pool = await this.client.postOld("/pool/status", { pool_name });
    return pool.ok ? ok({ pool_id: pool.data.id, name: pool.data.name, purpose: pool.data.purpose, members: membersOf(pool.data.members), claims: [], total: 0, recent: [] }) : pool;
  }

  private async join(request: Request): Result<Context & { already: boolean }> {
    const joined = await this.client.postOld("/pool/join", request as any), already = !joined.ok && joined.error === "already a member";
    if (!joined.ok && !already) return joined;
    const context = await this.context(request.pool_name);
    return context.ok ? ok({ ...context.data, already }) : context;
  }

  private async invite({ peer_id, peer_secret, pool_name, peers: queries }: Request): Result<InviteResponse> {
    const peers = await this.client.postOld("/list-peers", {}), targets: InviteTarget[] = [];
    if (!peers.ok) return peers;
    for (const query of queries as string[]) {
      const found = named(peers.data, query);
      if (found.length !== 1) { targets.push({ query, result: found.length ? "ambiguous" : "not_found" }); continue; }
      const [{ id, name }] = found;
      const invited = await this.client.postOld("/pool/invite", { peer_id, peer_secret: peer_secret!, pool_name, target_peer_id: id }), already = !invited.ok && invited.error === "target is already a member";
      if (!invited.ok && !already) return invited;
      targets.push({ query, id, name, result: already ? "already" : "added", state: "online" });
    }
    return ok({ members: 0, targets });
  }
}

/** This broker does not say to whom a pool message was directed, and knows no urgency. */
const addressed = ({ pool_id }: { pool_id: string | null }) => ({ to_id: null, to_you: pool_id === null, urgency: null });

const membersOf = (members: PoolInfo["members"]): PoolEntry["members"] =>
  members.map(({ peer_id, peer_name, role }) => ({ ...online(peer_id, peer_name), role: role === "creator" ? "creator" : "member" }));

/** The same rules as in the new broker: the ID, both ID and name, or the exact name. Never a similar one. */
function named(peers: PeerInfo[], text: string, among: (peer: PeerInfo) => boolean = () => true): PeerInfo[] {
  const exact = peers.filter((peer) => among(peer) && (peer.id === text || text === `${peer.id}/${peer.name}` || text === peerLabel(peer.id, peer.name)));
  return exact.length ? exact : peers.filter((peer) => among(peer) && peer.name === text);
}
