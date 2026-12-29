// --- Database row types (match SQLite schema exactly) ---

export interface Peer {
  id: string;
  name: string;
  secret: string;
  pid: number;
  pid_start: string;
  runtime: string;
  session_key: string | null;
  host_pid: number | null;
  host_pid_start: string | null;
  cwd: string;
  git_root: string | null;
  git_branch: string | null;
  summary: string;
  status: "active" | "dead";
  registered_at: string;
  last_seen: string;
}

export interface Pool {
  id: string;
  name: string;
  purpose: string;
  status: "active" | "archived";
  created_by: string;
  created_at: string;
}

export interface PoolMember {
  pool_id: string;
  peer_id: string;
  role: "creator" | "admin" | "member";
  status: "active" | "invited" | "left";
  joined_at: string;
  left_at: string | null;
}

export interface Message {
  id: number;
  pool_id: string | null;
  from_id: string;
  body: string;
  msg_type: "chat" | "system" | "join" | "leave";
  seq: number;
  created_at: string;
}

export interface MessageRecipient {
  message_id: number;
  peer_id: string;
  read_at: string | null;
}

// --- Broker response envelope ---

export interface BrokerResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
}

// --- Request types ---

export interface RegisterRequest {
  pid: number;
  pid_start: string;
  runtime?: "claude" | "codex" | "os" | "opencode" | "grok";
  session_key?: string;
  host_pid?: number;
  host_pid_start?: string;
  cwd: string;
  name?: string;
  name_is_explicit?: boolean;
  git_root?: string;
  git_branch?: string;
}

export interface RegisterResponse {
  id: string;
  secret: string;
  name: string;
  // Absent on brokers older than 0.3.0.
  resumed?: boolean;
  /** The last earlier connection of this peer came from a client older than 0.3.0. */
  was_old?: true;
  broker_version?: string;
  protocol?: number;
}

export interface HeartbeatRequest {
  peer_id: string;
  peer_secret: string;
  pid?: number;
  pid_start?: string;
}

export interface UnregisterRequest {
  peer_id: string;
  peer_secret: string;
  pid?: number;
  pid_start?: string;
}

export interface SetSummaryRequest {
  peer_id: string;
  peer_secret: string;
  summary: string;
}

export interface ListPeersRequest {
  peer_id?: string;
}

export interface PeerInfo {
  id: string;
  name: string;
  pid: number;
  cwd: string;
  git_root: string | null;
  git_branch: string | null;
  summary: string;
  status: string;
  registered_at: string;
  last_seen: string;
  /** Live MCP connections sharing this logical peer (codex parent + fork/subagent
   *  threads each hold their own). Absent on pre-connection-tracking brokers. */
  connections?: number;
  pools: { pool_id: string; pool_name: string; role: string }[];
}

// --- Pool request/response types ---

export interface PoolCreateRequest {
  peer_id: string;
  peer_secret: string;
  name: string;
  purpose?: string;
}

export interface PoolCreateResponse {
  pool_id: string;
  name: string;
  /** ID of the ended pool that had this name before. */
  replaced?: string;
}

export interface PoolJoinRequest {
  peer_id: string;
  peer_secret: string;
  pool_name: string;
}

export interface PoolLeaveRequest {
  peer_id: string;
  peer_secret: string;
  pool_name: string;
}

export interface PoolInviteRequest {
  peer_id: string;
  peer_secret: string;
  target_peer_id: string;
  pool_name: string;
}

export interface PoolListRequest {
  peer_id?: string;
}

export interface PoolMembersRequest {
  pool_name: string;
}

export interface PoolStatusRequest {
  pool_name: string;
}

export interface PoolInfo {
  id: string;
  name: string;
  purpose: string;
  status: string;
  created_by: string;
  created_at: string;
  members: { peer_id: string; peer_name: string; role: string; status: string }[];
}

export interface PoolStatusResponse {
  id: string;
  name: string;
  purpose: string;
  status: string;
  created_by: string;
  created_at: string;
  members: { peer_id: string; peer_name: string; role: string; status: string }[];
  recent_message_count: number;
}

// --- Message request/response types ---

export interface MessageSendRequest {
  peer_id: string;
  peer_secret: string;
  pool_name?: string;
  to_peer_id?: string;
  body: string;
  msg_type?: string;
}

export interface MessageCheckRequest {
  peer_id: string;
  peer_secret: string;
}

export interface MessageCheckResponse {
  messages: PollMessage[];
  unread: UnreadCountResponse;
  busy_peers: BusyPeerInfo[];
}

export interface StaleRecipientInfo {
  peer_id: string;
  peer_name: string;
  last_seen: string;
  age_seconds: number;
}

export interface MessageSendResponse {
  message_id: number;
  seq: number;
  recipient_count: number;
  stale_recipients?: StaleRecipientInfo[];
}

export interface MessagePollRequest {
  peer_id: string;
}

export interface PollMessage {
  message_id: number;
  pool_id: string | null;
  pool_name: string | null;
  from_id: string;
  from_name: string;
  from_cwd: string | null;
  from_branch: string | null;
  from_summary: string | null;
  body: string;
  msg_type: string;
  seq: number;
  created_at: string;
}

export interface MessageReadRequest {
  peer_id: string;
  peer_secret: string;
  message_ids: number[];
  /** Also marks this peer's unread broadcasts of these pools, up to `last_id`. */
  aside?: { pool_id: string; last_id: number }[];
}

export interface UnreadCountRequest {
  peer_id: string;
}

export interface UnreadCountResponse {
  total: number;
  by_pool: { pool_id: string | null; pool_name: string | null; count: number }[];
}

// --- Release consensus types ---

export interface ReleaseProposal {
  id: string;
  pool_id: string;
  target_peer_id: string;
  proposed_by: string;
  reason: string;
  quorum_rule: "unanimous" | "majority";
  status: "open" | "approved" | "rejected" | "expired";
  created_at: string;
  resolved_at: string | null;
}

export interface ReleaseVote {
  release_id: string;
  voter_peer_id: string;
  vote: "yes" | "no";
  cast_at: string;
}

export interface ProposeReleaseRequest {
  peer_id: string;
  peer_secret: string;
  pool_name: string;
  target_peer_id: string;
  reason?: string;
}

export interface ProposeReleaseResponse {
  release_id: string;
  quorum_rule: string;
  members_count: number;
}

export interface VoteReleaseRequest {
  peer_id: string;
  peer_secret: string;
  release_id: string;
  vote: "yes" | "no";
}

export interface VoteReleaseResponse {
  voted: boolean;
  status: string;
  yes_count: number;
  no_count: number;
  quorum_needed: number;
}

export interface ReleaseStatusRequest {
  pool_name: string;
  peer_id?: string;
}

export interface ReleaseStatusResponse {
  proposals: {
    id: string;
    target_peer_name: string;
    target_peer_id: string;
    proposed_by_name: string;
    reason: string;
    status: string;
    quorum_rule: string;
    yes_count: number;
    no_count: number;
    quorum_needed: number;
    created_at: string;
  }[];
}

// --- Busy signaling types (deprecated — use pool throttle) ---

/** @deprecated Use SetPoolIdleRequest */
export interface SetBusyRequest {
  peer_id: string;
  peer_secret: string;
  pool_name: string;
  minutes: number;
  reason?: string;
}

/** @deprecated Use ClearPoolIdleRequest */
export interface SetReadyRequest {
  peer_id: string;
  peer_secret: string;
  pool_name: string;
}

/** @deprecated Use PoolThrottleInfo */
export interface BusyPeerInfo {
  peer_id: string;
  peer_name: string;
  busy_until: string;
  busy_reason: string;
}

// --- Pool throttle types ---

export interface SetPoolIdleRequest {
  peer_id: string;
  peer_secret: string;
  pool_name: string;
  minutes: number;
  reason?: string;
  force?: boolean;
}

export interface SetPoolIdleResponse {
  approved: boolean;
  idle_until?: string;
  reason?: string;
  activity?: {
    recent_chat_count: number;
    recent_distinct_senders: string[];
    window_minutes: number;
    unread_from_others: number;
  };
}

export interface ClearPoolIdleRequest {
  peer_id: string;
  peer_secret: string;
  pool_name: string;
}

export interface PoolThrottleInfo {
  pool_id: string;
  pool_name: string;
  set_by_peer_id: string;
  set_by_peer_name: string;
  idle_until: string;
  reason: string;
}

// --- Health ---

export interface HealthResponse {
  status: "ok";
  peers: number;
  pools: number;
  // Absent on brokers older than 0.3.0.
  service?: "cct-broker";
  version?: string;
  protocol?: number;
  pid?: number;
  schema?: number;
  auth?: "open" | "strict" | "lan";
}

// --- Protocol 2 (0.3.0) ---
// The types above stay as long as clients and brokers of 0.2.x are supported.

export type Urgency = "now" | "next";

/** Tests match these codes, not the texts. */
export type ErrorCode =
  | "peer_not_found" | "bad_secret" | "peer_ambiguous" | "key_in_use" | "key_reused" | "bad_request" | "too_many_waits"
  | "origin" | "proxy" | "host" | "unauthorized" | "not_found" | "gone" | "content_type" | "too_large" | "bad_json" | "internal"
  | "bad_pool_name" | "pool_exists" | "pool_not_found" | "pool_ended" | "not_a_member" | "target_not_a_member" | "removed"
  | "creator_only" | "urgency_required" | "bad_reply_to" | "reply_no_target" | "to_self" | "empty" | "bad_task"
  | "too_many_claims" | "not_owner" | "not_claimed";

export interface ErrorDetails {
  /** `peer_not_found`, `peer_ambiguous`: at most five, newest first. */
  candidates?: PeerRef[];
  /** `key_in_use`: the owner of the key. */
  id?: string;
  name?: string;
}

/** Every answer of the broker. `code` is missing where a broker of 0.2.x sent an error without a known meaning. */
export type Answer<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; code?: ErrorCode; details?: ErrorDetails };

/** `peer_id: "cli"` is the command line. It needs a valid token and no secret. */
export interface Caller {
  peer_id: string;
  peer_secret?: string;
}

export interface PeerRef {
  id: string;
  name: string;
  runtime: string;
  state: "online" | "offline";
  last_seen: string;
  /** Can this agent be started while it is idle? null: online, but all its connections are older than 0.3.0. */
  waker: boolean | null;
}

export interface PeerEntry extends PeerRef {
  cwd: string;
  git_branch: string | null;
  summary: string;
  pools: string[];
}

export interface MemberRef extends PeerRef {
  role: "creator" | "member";
}

export interface InboxMessage {
  message_id: number;
  pool_id: string | null;
  pool_name: string | null;
  from_id: string;
  /** Name at sending time; null if unknown. */
  from_name: string | null;
  from_cwd: string | null;
  from_branch: string | null;
  body: string;
  created_at: string;
  msg_type: string;
  /** Recipient of a direct or directed message. Messages from before 0.3.0 have none. */
  to_id: string | null;
  to_you: boolean;
  reply_to: number | null;
  /** null: a notice, or the sender is older than 0.3.0. */
  urgency: Urgency | null;
}

export interface WaitRequest extends Caller {
  pid: number;
  pid_start: string;
  cursor?: string;
  timeout_ms?: number;
  wakes?: boolean;
  exclude_ids?: number[];
}

export type WaitItem = Pick<InboxMessage, "message_id" | "pool_id" | "from_id" | "to_id" | "msg_type" | "urgency" | "to_you">;

export interface WaitResponse {
  changed: boolean;
  cursor: string;
  /** Number of open pools of this peer. */
  pools: number;
  unread: UnreadCountResponse;
  notices: number;
  items: WaitItem[];
}

export interface SetAside {
  pool_id: string;
  pool_name: string | null;
  count: number;
  first_id: number;
  last_id: number;
}

export interface InboxResponse {
  messages: InboxMessage[];
  waiting: number;
  set_aside: SetAside[];
}

export interface SendRequest extends Caller {
  /** Always present: that tells this call from the one of 0.2.x. "" means the sender of `reply_to`. */
  to: string;
  body: string;
  reply_to?: number;
  urgency?: Urgency;
  client_key?: string;
}

export interface SendResponse {
  message_id: number;
  pool: { id: string; name: string } | null;
  urgency: Urgency | null;
  recipients: PeerRef[];
  duplicate?: true;
}

export interface Claim {
  task: string;
  owner_id: string;
  owner_name: string | null;
  claimed_at: string;
  done_at: string | null;
}

export interface Context {
  pool_id: string;
  name: string;
  purpose: string;
  members: MemberRef[];
  claims: Claim[];
  total: number;
  /** The last broadcasts, ten at most, oldest first. */
  recent: InboxMessage[];
}

export interface InviteTarget {
  query: string;
  id?: string;
  name?: string;
  result: "added" | "already" | "not_found" | "ambiguous";
  state?: "online" | "offline";
  last_seen?: string;
}

export interface InviteResponse {
  members: number;
  targets: InviteTarget[];
}

/** Answer of leave, remove and close. `members` was counted before the call. */
export interface LeaveResponse {
  freed_claims: string[];
  members: number;
}

export interface ClaimResponse extends Claim {
  claimed: boolean;
  new: boolean;
  owner_state: "online" | "offline";
  /** null: the owner no longer exists. */
  owner_last_seen: string | null;
  takeover_allowed: boolean;
  others: Pick<Claim, "task" | "owner_id" | "owner_name">[];
}

export interface PoolHistory {
  messages: InboxMessage[];
  total: number;
}

export interface MessageHistory {
  /** With the whole body; the reader applies the offset. */
  message: InboxMessage;
  recipients: { id: string; name: string | null; read_at: string | null; state: "online" | "offline"; last_seen: string }[];
}

export interface PoolEntry {
  id: string;
  name: string;
  purpose: string;
  created_by: string;
  created_at: string;
  last_message_at: string | null;
  members: MemberRef[];
  my_claims: string[];
}

export interface StatusResponse extends HealthResponse {
  started_at: string;
  migrated_at: string | null;
  db_bytes: number;
  backups: string[];
  waits: number;
  sessions: {
    id: string;
    name: string;
    runtime: string;
    cwd: string;
    pid: number;
    /** null: older than 0.3.0. */
    client_version: string | null;
    waker: boolean | null;
    connections: number;
  }[];
  last_error: string | null;
}

export interface Service {
  id: string;
  name: string;
  type: string;
  url: string | null;
  status: string;
  metadata: string;
  registered_by: string | null;
  registered_at: string;
  last_health: string;
}

type PoolCall = Caller & { pool_name: string };

/** GET path: data of the answer. */
export interface GetEndpoints {
  "/health": HealthResponse;
  "/status": StatusResponse;
  "/services": Service[];
}

/** POST path: [request, data of the answer]. */
export interface PostEndpoints {
  "/register": [RegisterRequest, RegisterResponse];
  "/peer/rekey": [Caller & { session_key: string }, { id: string; name: string; added: boolean }];
  "/heartbeat": [HeartbeatRequest, { acknowledged: boolean }];
  "/unregister": [UnregisterRequest, { unregistered: boolean; connections_remaining: number }];
  "/set-summary": [SetSummaryRequest, { updated: boolean }];
  "/peer/list": [Caller, { peers: PeerEntry[] }];
  "/message/wait": [WaitRequest, WaitResponse];
  "/message/inbox": [Caller & { exclude_ids?: number[]; limit?: number; max_bytes?: number }, InboxResponse];
  "/message/read": [MessageReadRequest, { marked_read: number }];
  "/message/send": [SendRequest, SendResponse];
  "/message/history": [{ pool_name?: string; before_id?: number; limit?: number }, InboxMessage[]];
  "/pool/create": [Caller & { name: string; purpose?: string }, PoolCreateResponse];
  "/pool/join": [PoolCall, Context & { already: boolean }];
  "/pool/context": [PoolCall, Context];
  "/pool/invite": [PoolCall & { peers: string[] }, InviteResponse];
  "/pool/leave": [PoolCall, LeaveResponse];
  "/pool/remove": [PoolCall & { peer: string; reason?: string }, LeaveResponse & { peer: { id: string; name: string } }];
  "/pool/close": [PoolCall & { reason?: string }, LeaveResponse];
  "/pool/claim": [PoolCall & { task: string; takeover?: boolean }, ClaimResponse];
  "/pool/unclaim": [PoolCall & { task: string; done?: boolean }, { task: string; done: boolean }];
  "/pool/history": [
    Caller & ({ pool_name: string; before?: number } | { message_id: number; offset?: number } | {}),
    PoolHistory | MessageHistory | { messages: InboxMessage[] },
  ];
  "/pool/info": [Caller & { scope?: "mine" | "all" }, { pools: PoolEntry[] }];
}

/** The calls a new client makes to a broker of 0.2.x where they differ from the table above. */
export interface OldPostEndpoints {
  "/list-peers": [ListPeersRequest, PeerInfo[]];
  "/message/unread-count": [UnreadCountRequest, UnreadCountResponse];
  "/message/peek": [MessageCheckRequest, { messages: PollMessage[]; unread: UnreadCountResponse }];
  "/message/send": [MessageSendRequest, MessageSendResponse];
  "/message/send-cli": [{ pool_name?: string; to_peer_id?: string; body: string }, MessageSendResponse];
  "/pool/list": [PoolListRequest, PoolInfo[]];
  "/pool/status": [PoolStatusRequest, PoolStatusResponse];
  "/pool/join": [PoolJoinRequest, unknown];
  "/pool/invite": [PoolInviteRequest, unknown];
  "/pool/leave": [PoolLeaveRequest, unknown];
  "/pool/create-cli": [{ name: string; purpose?: string }, PoolCreateResponse];
  "/pool/invite-cli": [{ pool_name: string; target_peer_id: string }, unknown];
}
