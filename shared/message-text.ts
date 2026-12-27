// Every text about messages and pools that an agent or a user reads. Pure functions, no I/O.
// A line that starts with ">" was written by a peer, every other line by CCT. So peer text never gets into a
// CCT line unquoted, and no character that can look like a line break survives.
import {
  LINE_BREAK, MAX_BODY_BYTES, MAX_CLAIMS, MAX_TASK_BYTES, SHOW_MAX, isPoolName, suggestPoolName,
} from "./message-rules.ts";
import type {
  ClaimResponse, Context, ErrorCode, InboxMessage, InboxResponse, InviteResponse, LeaveResponse, MessageHistory, PeerEntry, PeerRef,
  PoolCreateResponse, PoolEntry, PoolHistory, SendResponse, Service, UnreadCountResponse,
} from "./types.ts";

const PEER_NAME = /^[A-Za-z0-9._-]{1,40}$/;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
/** Messages in one answer of /pool/history. */
const HISTORY_ROWS = 20;
const HISTORY_BYTES = 1_000;
const CONTEXT_BODY_BYTES = 500;
const CONTEXT_BYTES = 4_000;

// --- Parts ---

/** 12s, 17m, 3h or 2d, rounded down. */
export function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000)) || 0;
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3_600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

export function age(time: string, now = Date.now()): string {
  return duration(now - Date.parse(time));
}

/** name/id, or only the ID if the name could be mistaken for something else. */
export function peerLabel(id: string, name: string | null | undefined): string {
  return id !== "cli" && name && PEER_NAME.test(name) ? `${name}/${id}` : id;
}

/** @name, or @id if the name breaks the rule for pool names. */
export function poolLabel(name: string | null, id?: string | null): string {
  return isPoolName(name) ? `@${name}` : id ? `@${id}` : quoted(name ?? "", 64);
}

/** At most `max` of the items, then "+N more". */
export function listed(items: readonly string[], max = 5): string {
  return items.length > max ? `${items.slice(0, max).join(", ")}, +${items.length - max} more` : items.join(", ");
}

/** The part of a text from byte `from` on, at most `max` bytes, never cut inside a character. */
function part(text: string, from: number, max: number): { text: string; end: number; size: number } {
  const bytes = Buffer.from(text);
  const boundary = (at: number) => {
    at = Math.min(Math.max(at, 0), bytes.length);
    while (at < bytes.length && (bytes[at] & 0xc0) === 0x80) at--;
    return at;
  };
  const start = boundary(from), end = boundary(start + max);
  return { text: bytes.toString("utf8", start, end), end, size: bytes.length };
}

function oneLine(text: string, maxBytes: number): string {
  return part(text.replace(LINE_BREAK, " ").replace(/\t/g, " ").replace(CONTROL, "").trim(), 0, maxBytes).text;
}

/** Peer-written text inside a CCT line: one line, limited, in JSON quotes. */
export function quoted(text: string, maxBytes: number): string {
  return JSON.stringify(oneLine(text, maxBytes));
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const task = (name: string) => quoted(name, MAX_TASK_BYTES);
const tasks = (names: readonly string[]) => listed(names.map(task), 20);
const offline = (peer: { state?: string; last_seen?: string }, now: number) =>
  peer.state === "offline" && peer.last_seen ? ` (offline ${age(peer.last_seen, now)})` : "";
/** ` Label: "text"`, or nothing without a text. 300 bytes are enough for one line. */
const labelled = (label: string, text: string | undefined) => (text?.trim() ? ` ${label}: ${quoted(text, 300)}` : "");

// --- Messages ---

function quoteBody(body: string): string {
  return body.replace(LINE_BREAK, "\n").replace(CONTROL, "").split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n");
}

function header(message: InboxMessage, me: string, when: string): string {
  const pool = message.pool_id == null ? "" : poolLabel(message.pool_name, message.pool_id);
  // Direct messages from before 0.3.0 do not say whom they went to.
  const unknown = pool ? "" : message.from_id === me || me === "cli" ? "another agent" : "you";
  const to = message.to_id === me ? "you" : message.to_id ?? unknown;
  const target = to && pool ? `${to} in ${pool}` : to || pool;
  return `#${message.message_id} ${peerLabel(message.from_id, message.from_name)} to ${target}, ${when}${message.reply_to ? `, re #${message.reply_to}` : ""}`;
}

/** Quoted body from byte `offset` on, and how to get the rest if it is cut. */
function bodyText(message: InboxMessage, max: number, offset = 0): string {
  const shown = part(message.body, offset, max);
  const rest = shown.end < shown.size
    ? `\n[cut: ${shown.end} of ${shown.size} bytes. Rest: cct action="history" id=${message.message_id} offset=${shown.end}]` : "";
  return quoteBody(shown.text) + rest;
}

const noticeText = (message: InboxMessage, when: string, max: number) => `#${message.message_id} CCT, ${when}: ${oneLine(message.body, max)}`;

/** One message with its header. The body is cut after `max` bytes. */
export function messageText(message: InboxMessage, me: string, max = SHOW_MAX, now = Date.now(), again = false): string {
  const when = `${age(message.created_at, now)} ago`;
  if (message.from_id === "system") return noticeText(message, when, max);
  return `${header(message, me, when)}${again ? ", shown again" : ""}\n${bodyText(message, max)}`;
}

/** Result of a check. `again` holds the IDs that were handed to this agent before and not confirmed. */
export function checkText(
  me: { id: string; name: string },
  { messages, waiting, set_aside }: InboxResponse,
  { again = new Set(), now = Date.now() }: { again?: ReadonlySet<number>; now?: number } = {},
): string {
  const lines = [`you: ${me.id}${PEER_NAME.test(me.name) ? `/${me.name}` : ""}`];
  if (!messages.length) return `${lines[0]}\nNo unread messages.`;
  lines.push(waiting ? `${count(messages.length, "message")}, ${waiting} more waiting: call cct_check_messages again.` : `${messages.length} message(s).`);
  for (const aside of set_aside) {
    lines.push(`Not shown: ${aside.count} older broadcasts in ${poolLabel(aside.pool_name, aside.pool_id)}, #${aside.first_id} to #${aside.last_id}. They count as read. `
      + `To read them: cct action="history" pool="${isPoolName(aside.pool_name) ? aside.pool_name : aside.pool_id}" before=${aside.last_id + 1}`);
  }
  for (const message of messages) lines.push(messageText(message, me.id, SHOW_MAX, now, again.has(message.message_id)));
  return lines.join("\n");
}

/** What a member has to know about a pool: after a join, for `pools` with a name, and after an invite. */
export function contextText(context: Context, me: string, now = Date.now()): string {
  const members = context.members.map((member) => {
    const notes = [
      ...(member.role === "creator" ? ["creator"] : []),
      ...(member.id === me ? ["you"] : []),
      ...(member.state === "offline" ? [`offline ${age(member.last_seen, now)}`] : []),
    ];
    return peerLabel(member.id, member.name) + (notes.length ? ` (${notes.join(", ")})` : "");
  });
  const open = context.claims.filter((claim) => !claim.done_at);
  const done = context.claims.filter((claim) => claim.done_at).sort((a, b) => b.done_at!.localeCompare(a.done_at!)).slice(0, 10);
  const lines = [
    `${poolLabel(context.name, context.pool_id)}.${context.purpose.trim() ? ` Purpose: ${quoted(context.purpose, 500)}` : ""}`,
    `Members (${members.length}): ${listed(members, 20)}`,
  ];
  if (open.length) lines.push(`Claimed: ${listed(open.map((claim) => `${task(claim.task)} by ${peerLabel(claim.owner_id, claim.owner_name)}`), 20)}`);
  if (done.length) lines.push(`Done: ${tasks(done.map((claim) => claim.task))}`);

  const earlier: string[] = [];
  let bytes = 0;
  for (const message of [...context.recent].reverse()) {
    const text = messageText(message, me, CONTEXT_BODY_BYTES, now);
    bytes += Buffer.byteLength(text) + 1;
    if (bytes > CONTEXT_BYTES) break;
    earlier.unshift(text);
  }
  if (earlier.length) lines.push(`Earlier messages, for background only (${earlier.length} of ${context.total}):`, ...earlier);
  return lines.join("\n");
}

/** The line that os puts before the sender line of a pool message. */
export function osPoolLine(message: InboxMessage): string {
  const pool = isPoolName(message.pool_name) ? message.pool_name : message.pool_id;
  return `Pool "${pool}", to ${message.to_you ? "you" : "all members"}${message.reply_to ? `, reply to #${message.reply_to}` : ""}.`;
}

// --- Notices, written by the broker as sender "system"; the keys are their msg_type ---

type Named = { id: string; name: string | null };
const plainPool = (pool: Named) => (isPoolName(pool.name) ? pool.name : pool.id);
const label = (peer: Named) => peerLabel(peer.id, peer.name);

export const notices = {
  pool_invite: (pool: Named & { purpose: string }, by: Named) =>
    `You were added to pool ${plainPool(pool)} by ${label(by)}.${labelled("Purpose", pool.purpose)}`,
  pool_removed: (pool: Named, by: Named, reason?: string) =>
    `You were removed from pool ${plainPool(pool)} by ${label(by)}.${labelled("Reason", reason)}`,
  pool_closed: (pool: Named, by: Named, reason?: string) =>
    `Pool ${plainPool(pool)} was closed by ${label(by)}.${labelled("Reason", reason)}`,
  /** `awayMs` null: the recipient cannot come back. */
  bounce: (messageId: number, to: Named, awayMs: number | null) => awayMs === null
    ? `Not delivered: #${messageId} to ${label(to)}. That session has ended.`
    : `Still unread: #${messageId} to ${label(to)}, offline for ${duration(awayMs)}. It gets the message when it returns.`,
};

/** Chat message from the new owner of a claim to the previous one. */
export function takeoverText(taskName: string): string {
  return `I took over the claim ${task(taskName)} because you were offline. Do not continue it without asking me.`;
}

// --- Results of the tools; the keys are the actions ---

const freed = (whose: string, names: readonly string[]) => (names.length ? ` ${whose} open claims are free again: ${tasks(names)}.` : "");

function poolLines(pools: readonly PoolEntry[], now: number): string {
  const active = (pool: PoolEntry) => Date.parse(pool.last_message_at ?? pool.created_at);
  const sorted = [...pools].sort((a, b) => active(b) - active(a));
  const lines = sorted.slice(0, 10).map((pool) => {
    const online = pool.members.filter((member) => member.state === "online").length;
    const last = pool.last_message_at ? `last message ${age(pool.last_message_at, now)} ago` : "no messages";
    return `${poolLabel(pool.name, pool.id)}: ${count(pool.members.length, "member")}, ${online} online, ${last}.${pool.purpose.trim() ? ` ${quoted(pool.purpose, 300)}` : ""}`;
  });
  const older = sorted.slice(10).map((pool) => plainPool(pool));
  if (older.length) lines.push(`+${older.length} older: ${older.slice(0, 20).join(", ")}${older.length > 20 ? ", ..." : ""}`);
  return lines.join("\n");
}

export const results = {
  /** `to` as the caller wrote it: only so a broadcast differs from a message to one member. A pool with an old name is shown by ID. */
  send(to: string, sent: SendResponse, now = Date.now()): string {
    const { pool, recipients } = sent;
    const name = (peer: PeerRef) => peerLabel(peer.id, peer.name);
    let text = `Sent #${sent.message_id} to ${pool && (to === `@${pool.name}` || to === `@${pool.id}`)
      ? `${poolLabel(pool.name, pool.id)}: ${count(recipients.length, "member")}. ${sent.urgency === "next" ? "Idle members read it at their next turn." : "Idle members are started."}`
      : `${listed(recipients.map(name))}.`}`;
    const away = recipients.filter((peer) => peer.state === "offline");
    if (away.length) text += ` Offline: ${listed(away.map((peer) => `${name(peer)} (${age(peer.last_seen, now)})`))}. They get it when they return.`;
    const deaf = sent.urgency === "now" ? recipients.filter((peer) => peer.state === "online" && peer.waker === false) : [];
    if (deaf.length) text += ` No wake-up is ready for ${listed(deaf.map(name))}; it may read this only at its next tool call or prompt.`;
    return text;
  },

  /** With invited peers, the text of `invite` follows on the next line. */
  create(pool: PoolCreateResponse): string {
    return `Created ${poolLabel(pool.name, pool.pool_id)}.${pool.replaced ? ` The earlier pool is kept as "${pool.name}~${pool.replaced}".` : ""}`;
  },

  invite(pool: string, { targets }: InviteResponse, now = Date.now()): string {
    const peers = (result: string) => targets.filter((target) => target.result === result)
      .map((target) => peerLabel(target.id ?? target.query, target.name) + (result === "added" ? offline(target, now) : ""));
    const queries = (result: string) => targets.filter((target) => target.result === result).map((target) => quoted(target.query, 80)).join(", ");
    const added = peers("added"), already = peers("already"), missing = queries("not_found"), ambiguous = queries("ambiguous");
    return [
      added.length && `Added to ${poolLabel(pool)}: ${listed(added)}.`,
      already.length && `Already in: ${listed(already)}.`,
      missing && `Not found: ${missing}.`,
      ambiguous && `Several have this name, use an ID: ${ambiguous}.`,
      added.length && "They see it with their next message.",
    ].filter(Boolean).join(" ");
  },

  join(context: Context & { already: boolean }, me: string, now = Date.now()): string {
    return `${context.already ? "You are already a member." : "Joined."}\n${contextText(context, me, now)}`;
  },

  leave: (pool: string, left: LeaveResponse) => `Left ${poolLabel(pool)}.${freed("Your", left.freed_claims)}`,
  remove: (pool: string, left: LeaveResponse & { peer: Named }) => `Removed ${label(left.peer)} from ${poolLabel(pool)}.${freed("Its", left.freed_claims)}`,
  close: (pool: string, left: LeaveResponse) => `Closed ${poolLabel(pool)} (${count(left.members, "member")}).`,

  claim(claim: ClaimResponse, now = Date.now()): string {
    const name = task(claim.task), owner = peerLabel(claim.owner_id, claim.owner_name);
    if (claim.claimed) {
      const others = claim.others.map((other) => `${task(other.task)} by ${peerLabel(other.owner_id, other.owner_name)}`);
      return `${claim.new ? "Claimed" : "You already hold"} ${name}.${others.length ? ` Other open claims: ${listed(others, 20)}.` : ""}`;
    }
    if (claim.done_at) return `Not claimed: ${name} was finished by ${owner} ${age(claim.done_at, now)} ago. Use takeover=true to do it again.`;
    const away = claim.owner_last_seen ? ` for ${age(claim.owner_last_seen, now)}` : "";
    return `Not claimed: ${name} belongs to ${owner} since ${age(claim.claimed_at, now)}.${claim.takeover_allowed ? ` It is offline${away}; use takeover=true to take it.` : ""}`;
  },

  unclaim: (claim: { task: string; done: boolean }) => `${task(claim.task)} is ${claim.done ? "done" : "free again"}.`,

  /** `query` holds the fields of the call. The answer tells which of the three kinds of history it is. */
  history(
    query: { pool?: string; before?: number; offset?: number },
    answer: PoolHistory | MessageHistory | { messages: InboxMessage[] },
    me: string,
    now = Date.now(),
  ): string {
    if ("message" in answer) return oneMessageText(answer, me, query.offset ?? 0, now);
    const { messages } = answer;
    const range = messages.length ? `#${messages[0].message_id} to #${messages[messages.length - 1].message_id}` : "";
    const shown = messages.map((message) => messageText(message, me, HISTORY_BYTES, now));
    if (!("total" in answer)) return range ? [`Direct messages, ${range}.`, ...shown].join("\n") : "No direct messages.";
    const pool = messages.length ? poolLabel(messages[0].pool_name, messages[0].pool_id) : poolLabel(query.pool ?? "");
    if (!range) return `No messages in ${pool}${query.before ? ` before #${query.before}` : ""}.`;
    // The total counts the whole pool, so on later pages only a full page tells that there may be more.
    const older = query.before ? messages.length >= HISTORY_ROWS : answer.total > messages.length;
    return [`${pool}, ${range} (${messages.length} of ${answer.total}).${older ? ` Older: before=${messages[0].message_id}.` : ""}`, ...shown].join("\n");
  },

  pools: (pools: readonly PoolEntry[], now = Date.now()) => poolLines(pools, now) || "No open pools.",

  peers(peers: readonly PeerEntry[], me: string, now = Date.now()): string {
    if (!peers.length) return "No active peers.";
    const lines = peers.map((peer) => {
      const name = PEER_NAME.test(peer.name) ? `${peer.name} ` : "";
      const pools = peer.pools.length ? ` pools:[${peer.pools.map((pool) => (isPoolName(pool) ? pool : quoted(pool, 64))).join(", ")}]` : "";
      return `- ${name}${peer.id === me ? "(you) " : ""}[${peer.id}]${peer.state === "offline" ? ` offline ${age(peer.last_seen, now)}` : ""}`
        + ` cwd:${oneLine(peer.cwd, 300)} branch:${oneLine(peer.git_branch ?? "?", 100)}${pools}\n  summary: ${peer.summary.trim() ? quoted(peer.summary, 500) : "(none)"}`;
    });
    return `${peers.length} peer(s):\n\n${lines.join("\n")}`;
  },

  summary: "Summary updated.",

  services(services: readonly Service[]): string {
    if (!services.length) return "No registered services.";
    const lines = services.map((service) => `- ${oneLine(service.name, 100)} [${oneLine(service.id, 100)}] type:${oneLine(service.type, 100)}`
      + ` url:${oneLine(service.url ?? "n/a", 300)} status:${oneLine(service.status, 100)}${service.metadata !== "{}" ? ` metadata:${oneLine(service.metadata, 1_000)}` : ""}`);
    return `${services.length} service(s):\n\n${lines.join("\n")}`;
  },

  terminate: (reason: string) => `Terminating session: ${quoted(reason, 300)}`,

  /** `lines` are those of the session: delivery, wake-up, versions. */
  status(
    me: { id: string; name: string; runtime: string },
    pools: readonly PoolEntry[],
    unread: UnreadCountResponse,
    lines: readonly string[],
    now = Date.now(),
  ): string {
    const claims = pools.flatMap((pool) => pool.my_claims.map((name) => `${task(name)} in ${poolLabel(pool.name, pool.id)}`));
    const counts = unread.by_pool.map((entry) => `${entry.pool_id === null ? "DM" : poolLabel(entry.pool_name, entry.pool_id)}:${entry.count}`);
    return [
      `you: ${me.id}${PEER_NAME.test(me.name) ? `/${me.name}` : ""} runtime=${me.runtime}`,
      poolLines(pools, now) || "You are in no pool.",
      ...(claims.length ? [`Your open claims: ${listed(claims, 20)}`] : []),
      `unread: ${unread.total}${counts.length ? ` (${counts.join(", ")})` : ""}`,
      ...lines,
    ].join("\n");
  },
};

function oneMessageText({ message, recipients }: MessageHistory, me: string, offset: number, now: number): string {
  const read = recipients.filter((peer) => peer.read_at).map(label);
  const unread = recipients.filter((peer) => !peer.read_at).map((peer) => label(peer) + offline(peer, now));
  const text = message.from_id === "system" ? noticeText(message, message.created_at, SHOW_MAX)
    : `${header(message, me, message.created_at)}\n${bodyText(message, SHOW_MAX, offset)}`;
  return `${text}\n`
    + `Read by ${read.length} of ${recipients.length}${read.length ? `: ${listed(read)}` : ""}.${unread.length ? ` Not yet: ${listed(unread)}.` : ""}`;
}

// --- Refusals; the keys are the error codes ---

const poolQuote = (name: string) => quoted(name, 80);

export const refusals = {
  bad_pool_name: (name: string) => `Pool names are 1 to 64 characters: letters, digits, ".", "_" and "-". Try "${suggestPoolName(name)}".`,
  pool_exists: (name: string, members: number, online: number) =>
    `Pool ${poolQuote(name)} already exists (${count(members, "member")}, ${online} online). Join it, or choose another name such as ${poolQuote(`${name.slice(0, 62)}-2`)}.`,
  pool_not_found: (name: string) => `No open pool is named ${poolQuote(name)}.`,
  pool_ended: (name: string) => `Pool ${poolQuote(name)} has ended. Create a pool with this name to start a new one.`,
  not_a_member: (pool: string) => `You are not a member of ${poolQuote(pool)}. Join it first.`,
  target_not_a_member: (peer: Named, pool: string) =>
    `${label(peer)} is not a member of ${poolQuote(pool)}. Invite it, or send a DM to "${label(peer)}".`,
  removed: (pool: string) => `You were removed from ${poolQuote(pool)}. A member must invite you again.`,
  creator_only: (creator: Named) => `Only the creator ${label(creator)} can do this. Ask it, or ask your user.`,
  urgency_required: `A message to a whole pool needs urgency: "now" starts every idle member, "next" lets them read it at their next turn. Nothing was sent.`,
  bad_reply_to: (messageId: number) => `#${messageId} is not a message you sent or received.`,
  reply_no_target: (messageId: number) => `#${messageId} has no single sender to answer. Pass "to".`,
  to_self: "You cannot send a message to yourself.",
  /** Of a send without a destination. Other calls name their own field. */
  bad_request: `"to" or "reply_to" is required.`,
  empty: "message body is required",
  too_large: (bytes: number) => `message is ${bytes} bytes; the limit is ${MAX_BODY_BYTES}. Write it to a file and send the path.`,
  bad_task: `A task name has 1 to ${MAX_TASK_BYTES} bytes.`,
  too_many_claims: `This pool has ${MAX_CLAIMS} claims. Unclaim old ones first.`,
  not_owner: (taskName: string, owner: Named) => `${task(taskName)} belongs to ${label(owner)}.`,
  not_claimed: (taskName: string) => `${task(taskName)} is not claimed.`,
  peer_not_found: (query: string) => `no peer has the name or ID ${quoted(query, 80)}`,
  peer_ambiguous: (query: string, matches: number) => `${quoted(query, 80)} names ${matches} peers; use an ID`,
} satisfies Partial<Record<ErrorCode, string | ((...args: never[]) => string)>>;

/** Answers to calls of 0.2.x that no longer exist. The old server puts "Failed: " in front. */
export const VOTES_REMOVED = "Release votes were removed in CCT 0.3.0. Send the peer a message that its work is done; it can leave the pool itself.";
export const THROTTLE_REMOVED = "The idle throttle was removed in CCT 0.3.0. Nothing to do: keep your polling as it is.";
