// Rules for pools and messages that broker, sessions and command line share. Pure functions, no I/O.
import type { InboxMessage, SetAside, Urgency } from "./types.ts";

export const MAX_BODY_BYTES = 65_536;
/** One check result: most messages, most bytes, most bytes of one body. */
export const PAGE_ROWS = 40;
export const PAGE_BYTES = 20_000;
export const SHOW_MAX = 16_000;
/** With more unread broadcasts than this in one pool, all but the newest ASIDE_KEEP are set aside. */
export const ASIDE_OVER = 50;
export const ASIDE_KEEP = 30;
/** Time offline after which senders get a notice and claims can be taken over. */
export const AWAY_AFTER_MS = 300_000;
/** The name of a pool without online members is free again after this time without a message. */
export const NAME_FREE_AFTER_MS = 7 * 86_400_000;
export const MAX_CLAIMS = 200;
export const MAX_TASK_BYTES = 80;

const POOL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function isPoolName(name: unknown): name is string {
  return typeof name === "string" && POOL_NAME.test(name);
}

/** The valid pool name that is closest to a refused one. */
export function suggestPoolName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 64).replace(/-+$/, "") || "feature-login";
}

export function isTaskName(task: unknown): task is string {
  return typeof task === "string" && task.trim() !== "" && Buffer.byteLength(task.trim()) <= MAX_TASK_BYTES;
}

/** Two names with the same key are the same task: "Login page" and "login_page". */
export function taskKey(task: string): string {
  return task.trim().toLowerCase().replace(/[\s_-]+/g, "-");
}

/** May this message refuse a tool call? Notices and service messages never do. */
export function blocks(item: Pick<InboxMessage, "msg_type" | "from_id">): boolean {
  return item.msg_type === "chat" && item.from_id !== "system";
}

/** May this message start an idle agent? os keeps its old rule for pool messages without urgency. */
export function wakes(item: Pick<InboxMessage, "msg_type" | "from_id" | "pool_id" | "urgency">, runtime: string): boolean {
  return blocks(item) && item.urgency !== "next" && !(runtime === "os" && item.pool_id != null && item.urgency == null);
}

/** Urgency of a new message. null: refuse it, because a broadcast of an agent has no default. */
export function urgencyFor(given: Urgency | undefined, broadcast: boolean, fromId: string): Urgency | null {
  return given ?? (broadcast && fromId !== "cli" ? null : "now");
}

/** Splits the unread messages of one agent, in ID order, into what it is shown and the old broadcasts it is only told about. */
export function setAside<T extends Pick<InboxMessage, "message_id" | "pool_id" | "pool_name"> & { broadcast: boolean }>(
  unread: readonly T[],
): { rest: T[]; set_aside: SetAside[] } {
  const pools = new Map<string, T[]>();
  for (const message of unread) {
    if (!message.broadcast || message.pool_id === null) continue;
    const list = pools.get(message.pool_id);
    if (list) list.push(message);
    else pools.set(message.pool_id, [message]);
  }
  const hidden = new Set<T>();
  const set_aside: SetAside[] = [];
  for (const [pool_id, list] of pools) {
    if (list.length <= ASIDE_OVER) continue;
    const old = list.slice(0, -ASIDE_KEEP);
    for (const message of old) hidden.add(message);
    set_aside.push({ pool_id, pool_name: old[0].pool_name, count: old.length, first_id: old[0].message_id, last_id: old[old.length - 1].message_id });
  }
  return { rest: unread.filter((message) => !hidden.has(message)), set_aside };
}

/** Everything a terminal or a model may treat as a line break. */
export const LINE_BREAK = /\r\n|[\r\n\v\f\u0085\u2028\u2029]/g;

/** At least the bytes a message takes in a check result: what is shown of the body, the quote marks and the longest header. */
function shownBytes(body: string): number {
  return Math.min(Buffer.byteLength(body), SHOW_MAX) + 2 * (body.match(LINE_BREAK)?.length ?? 0) + 200;
}

/** The first page of messages in ID order. It always holds at least one, however large. */
export function takePage<T extends Pick<InboxMessage, "body">>(messages: readonly T[], rows = PAGE_ROWS, bytes = PAGE_BYTES): { page: T[]; waiting: number } {
  let used = 200, count = 0; // the two lines above the messages, and the one about a cut
  for (const { body } of messages) {
    used += shownBytes(body);
    if (count && (count === rows || used > bytes)) break;
    count++;
  }
  return { page: messages.slice(0, count), waiting: messages.length - count };
}
