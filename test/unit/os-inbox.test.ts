// The files between the os server and its extension (shared/os-inbox.ts): what a feed holds, its limits, and which receipts count.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  OS_INBOX_BODY_BYTES, OS_INBOX_MAX_BYTES, OS_INBOX_MAX_OFFERED, OS_RECEIPT_MAX_IDS, buildOsInboxSnapshot, parseOsInboxReceipt,
} from "../../shared/os-inbox.ts";
import type { InboxMessage } from "../../shared/types.ts";

const binding = { peerId: "peer", sessionId: "session", producer: "producer" };
const dm = (message_id: number, body = `body ${message_id}`, over: Partial<InboxMessage> = {}): InboxMessage => ({
  message_id, pool_id: null, pool_name: null, from_id: "sender", from_name: "Sender", from_cwd: null, from_branch: null, body, created_at: "now",
  msg_type: "chat", to_id: "peer", to_you: true, reply_to: null, urgency: "now", ...over,
});
const inPool = (id: number, body?: string, over: Partial<InboxMessage> = {}) => dm(id, body, { pool_id: "p1", pool_name: "billing", ...over });
const build = (messages: InboxMessage[], { offered = new Set<number>(), held = 0, notices = 0 } = {}) => {
  const direct = messages.filter(({ pool_id }) => pool_id === null).length;
  return buildOsInboxSnapshot(binding, true, messages, offered, { direct, pool: messages.length - direct, notices }, held);
};
const ids = (messages: InboxMessage[]) => messages.map(({ message_id }) => message_id);

test("pool messages stand in a field of their own, because an extension of 0.2.x refuses a feed with one in `messages`", () => {
  const feed = build([inPool(1), dm(2), inPool(3), dm(4)], { notices: 2 });
  assert.deepEqual(ids(feed.messages), [2, 4]);
  assert.deepEqual(ids(feed.poolMessages), [1, 3]);
  assert.equal(feed.remainingDm, 0);
  assert.equal(feed.poolCount, 4, "0.2.x announces this number, so it counts what is in poolMessages, and notices");
  assert.equal(feed.notices, 2);
});
test("notices and service messages never get into the feed", () => {
  const feed = build([dm(1), dm(2, "x", { from_id: "system", msg_type: "pool_offline" }), inPool(3, "x", { msg_type: "service_event" })]);
  assert.deepEqual([ids(feed.messages), ids(feed.poolMessages)], [[1], []]);
});
test("20 messages of both kinds together, the oldest first, direct ones before those of pools", () => {
  const many = Array.from({ length: 40 }, (_, i) => (i % 4 ? inPool(40 - i) : dm(40 - i)));
  const feed = build(many);
  assert.deepEqual(ids(feed.messages), [4, 8, 12, 16, 20, 24, 28, 32, 36, 40]);
  assert.deepEqual(ids(feed.poolMessages), [1, 2, 3, 5, 6, 7, 9, 10, 11, 13]);
  const direct = build([...Array.from({ length: 25 }, (_, i) => dm(i + 10)), inPool(1)]);
  assert.deepEqual([direct.messages.length, direct.remainingDm, direct.poolMessages.length], [20, 5, 0]);
});
test("the feed says if a message that may start a run stands behind those that fit in", () => {
  const next = Array.from({ length: 20 }, (_, i) => inPool(i + 1, undefined, { urgency: "next" }));
  assert.equal(build(next).startsLater, false);
  assert.equal(build([...next, inPool(21, undefined, { urgency: "next" }), inPool(22, undefined, { urgency: null })]).startsLater, false);
  assert.equal(build([...next, inPool(21)]).startsLater, true);
  assert.equal(build([...next.slice(1), inPool(21)]).startsLater, false, "it is in the feed itself");
  assert.equal(build([dm(1, "x".repeat(60_000), { urgency: "next" }), dm(2, "x".repeat(20_000))]).startsLater, true, "also behind few large ones");
});
test("a body that never fits is named for a direct message, counted as held for a pool, and hides nothing behind it", () => {
  const large = "x".repeat(OS_INBOX_BODY_BYTES);
  const feed = build([dm(1, large), dm(2), inPool(3, large), inPool(4)], { held: 5 });
  assert.deepEqual([ids(feed.messages), ids(feed.poolMessages)], [[2], [4]]);
  assert.match(feed.blocked!, /oversized DM IDs: 1;/);
  assert.equal(feed.held, 6);
  assert.equal(feed.remainingDm, 1);
});
test("bodies of both kinds share 64 KiB, and the file stays within its limit", () => {
  const feed = build([dm(1, "é".repeat(20_000)), dm(2, "x".repeat(30_000)), inPool(3, "y".repeat(20_000)), inPool(4, "z".repeat(10_000)), inPool(5)]);
  assert.deepEqual([ids(feed.messages), ids(feed.poolMessages)], [[1], [3, 5]]);
  const quotes = build(Array.from({ length: 25 }, (_, i) => dm(i + 1, `"\n`.repeat(2_000))));
  assert.ok(Buffer.byteLength(JSON.stringify(quotes)) <= OS_INBOX_MAX_BYTES);
});
test("a server that waits for too many receipts offers nothing new", () => {
  const offered = new Set(Array.from({ length: OS_INBOX_MAX_OFFERED }, (_, i) => i + 1));
  const feed = build([dm(1), dm(9_999), inPool(9_998)], { offered });
  assert.deepEqual([ids(feed.messages), ids(feed.poolMessages)], [[1], []]);
  assert.match(feed.blocked!, /backpressure/);
});
test("only a receipt of this feed with whole, single IDs counts", () => {
  const receipt = (over: object = {}) => JSON.stringify({ version: 1, ...binding, consumed: [1, 2], ...over });
  assert.deepEqual(parseOsInboxReceipt(receipt(), binding)?.consumed, [1, 2]);
  const many = Array.from({ length: OS_RECEIPT_MAX_IDS + 1 }, (_, i) => i + 1);
  for (const bad of ["{", "null", "[]", receipt({ version: 2 }), receipt({ peerId: "other" }), receipt({ sessionId: "other" }), receipt({ producer: "other" }),
    receipt({ consumed: [] }), receipt({ consumed: [1, 1] }), receipt({ consumed: [-1] }), receipt({ consumed: [1.5] }), receipt({ consumed: ["1"] }),
    receipt({ consumed: [Number.MAX_SAFE_INTEGER + 1] }), receipt({ consumed: many }), receipt({ more: 1 }), `${receipt()}${" ".repeat(16_385)}`]) {
    assert.equal(parseOsInboxReceipt(bad, binding), null, bad.slice(0, 120));
  }
});
