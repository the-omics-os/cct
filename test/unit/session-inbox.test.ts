// Handing over and acknowledging (session/inbox.ts): a message counts as read 5 s after its answer was written, and what may not have
// reached the agent comes again.
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { DEAD, FakeBroker, file, files, runtime, session, settle, until, write } from "./session-helpers.ts";
const { Tools } = await import("../../session/tools.ts");

const never = new AbortController().signal;
const host = String(process.ppid);
let open: Awaited<ReturnType<typeof session>>[] = [];
async function start(broker = new FakeBroker(), adapter = runtime()) {
  const self = await session(broker, adapter);
  open.push(self);
  return { broker, self, inbox: self.loop.inbox, me: self.id! };
}
const tick = async (ms: number) => { mock.timers.tick(ms); await settle(); };
const clock = () => mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
afterEach(async () => { mock.timers.reset(); for (const self of open) await self.stop(); open = []; });

test("a message is read 5 s after the answer was written, not before", async () => {
  const { broker, inbox, me } = await start();
  const id = broker.message(me);
  clock();
  assert.match(await inbox.check(1, never), /^you: peer0001\/test-\w+\n1 message\(s\)\.\n#1 ann/);
  await tick(60_000);
  assert.deepEqual(broker.read, [], "the answer was not written yet");
  inbox.written(1);
  await tick(4_900);
  assert.deepEqual(broker.read, []);
  await tick(200);
  assert.deepEqual(broker.read, [id]);
  assert.deepEqual(files(".handed"), []);
});

test("the state file no longer names a message before the answer goes out, and its ID is on disk", async () => {
  const { broker, inbox, self, me } = await start();
  broker.message(me);
  await until("announced", () => self.state[3] === "1");
  await inbox.check(1, never);
  assert.deepEqual(self.state.slice(3, 6), ["0", "0", "0"]);
  assert.equal(file(`${process.pid}.handed`), `1|${me}|1`);
});

test("two checks at once and a check before the acknowledgement never hand out a message twice", async () => {
  const { broker, inbox, me } = await start();
  broker.message(me);
  const [first, second] = await Promise.all([inbox.check(1, never), inbox.check(2, never)]);
  assert.match(first, /text 1/);
  assert.match(second, /No unread messages/);
  broker.message(me);
  const third = await inbox.check(3, never);
  assert.match(third, /text 2/);
  assert.doesNotMatch(third, /text 1/);
  assert.deepEqual(broker.paths("/message/inbox").at(-1), { peer_id: me, peer_secret: "s", exclude_ids: [1], limit: 40, max_bytes: 20_000 });
});

test("an answer of the broker from before a check does not announce again what the check handed over", async () => {
  const { broker, inbox, self, me } = await start();
  broker.message(me);
  await until("announced", () => self.state[3] === "1");
  write(`${host}.told`, "2");
  broker.faults.set("/message/inbox", () => { broker.faults.clear(); broker.message(me); });   // answers the parked request
  assert.match(await inbox.check(1, never), /text 1[^]*text 2/);
  await settle();
  assert.deepEqual([self.state[3], file(`${host}.told`)], ["0", "2"]);
});

test("a call that is cancelled while it runs hands nothing over", async () => {
  const { broker, inbox, me } = await start();
  broker.message(me);
  const call = new AbortController();
  broker.faults.set("/message/inbox", () => { call.abort(); });
  assert.equal(await inbox.check(1, call.signal), "");
  broker.faults.clear();
  assert.deepEqual(inbox.handed(), []);
  assert.doesNotMatch(await inbox.check(2, never), /shown again/);
});

test("a cancel after the answer: unread again at once, announced again, marked as shown", async () => {
  const { broker, inbox, self, me } = await start();
  broker.message(me);
  await until("announced", () => self.state[3] === "1");
  write(`${host}.told`, "1");   // a hook has announced it
  await inbox.check(1, never);
  clock();
  inbox.written(1);
  await tick(3_000);
  inbox.cancelled(1);
  await settle();
  assert.equal(self.state[3], "1", "without any time passing");
  assert.equal(file(`${host}.told`), "none", "the hook may announce it again");
  await tick(60_000);
  assert.deepEqual(broker.read, []);
  assert.match(await inbox.check(2, never), /shown again/);
});

test("a cancel after the 5 s changes nothing", async () => {
  const { broker, inbox, me } = await start();
  broker.message(me);
  broker.faults.set("/message/read", FakeBroker.unreachable());
  clock();
  await inbox.check(1, never);
  inbox.written(1);
  await tick(5_100);
  inbox.cancelled(1);
  await settle();
  assert.deepEqual(inbox.handed(), [1]);
});

test("an acknowledgement that fails is repeated after the next answer of the broker", async () => {
  const { broker, inbox, me } = await start();
  broker.message(me);
  broker.faults.set("/message/read", () => ({ ok: false, error: "x", code: "internal" }));
  clock();
  await inbox.check(1, never);
  inbox.written(1);
  await tick(5_100);
  assert.deepEqual(broker.read, []);
  assert.deepEqual(inbox.handed(), [1], "still left out of the next check");
  broker.faults.clear();
  broker.change();
  await until("read", () => broker.read.includes(1));
});

test("the end of the process leaves what is not settled unread", async () => {
  const { broker, inbox, self, me } = await start();
  broker.message(me);
  clock();
  await inbox.check(1, never);
  inbox.written(1);
  await self.stop();
  await tick(60_000);
  assert.deepEqual(broker.read, []);
  assert.equal(file(`${process.pid}.handed`), `1|${me}|1`, "for the next server");
});

test("a server takes over what ended servers of its peer left, and leaves other files alone", async () => {
  const broker = new FakeBroker();
  broker.keys.set("one", "peer0001");
  write(`${DEAD}.handed`, "1|peer0001|1,2");
  write(`${DEAD + 1}.handed`, "1|peer0009|3");
  write(`${process.ppid}.handed`, "1|peer0001|4");
  const { inbox, me } = await start(broker);
  assert.equal(file(`${DEAD}.handed`), "none");
  assert.equal(file(`${DEAD + 1}.handed`), "1|peer0009|3");
  assert.equal(file(`${process.ppid}.handed`), "1|peer0001|4", "its server lives");
  assert.equal(file(`${process.pid}.handed`), "1|peer0001|1,2", "a second death loses nothing");
  for (const id of [1, 4]) broker.message(me, { message_id: id });
  const text = await inbox.check(1, never);
  assert.match(text, /#1 [^\n]*shown again/);
  assert.match(text, /#4 [^\n]*shown again/, "it was handed over in another window, which has it");
  for (const name of [`${DEAD + 1}.handed`, `${process.ppid}.handed`]) write(name, "");
});

test("a change of identity drops what was handed over; it stays unread for the old one", async () => {
  const { broker, inbox, self, me } = await start();
  broker.message(me);
  clock();
  await inbox.check(1, never);
  inbox.written(1);
  self.adapter.now = { id: "two", cleared: false };
  await self.loop.identity.follow();
  assert.deepEqual(inbox.handed(), []);
  await tick(10_000);
  assert.deepEqual(broker.read, []);
  self.adapter.now = { id: "one", cleared: false };
  await self.loop.identity.follow();
  assert.match(await inbox.check(2, never), /shown again/);
});

test("what was handed over before a change of identity is still marked after the end of this server", async () => {
  const { broker, inbox, self, me } = await start();
  broker.message(me);
  await inbox.check(1, never);
  self.adapter.now = { id: "two", cleared: false };
  await self.loop.identity.follow();
  broker.message(self.id!);
  await inbox.check(2, never);
  await self.stop();
  open = [];
  write(`${DEAD}.handed`, file(`${process.pid}.handed`));   // as if that process had ended
  const next = await start(broker);
  assert.equal(next.me, me);
  assert.match(await next.inbox.check(1, never), /#1 [^\n]*shown again/);
  assert.equal(file(`${DEAD}.handed`), "1|peer0002|2", "the rest is for a server of the other one");
  write(`${DEAD}.handed`, "");
});

test("an identity that changes during a check gets its own mail", async () => {
  const { broker, inbox, self, me } = await start();
  broker.message(me);
  let once = true;
  broker.faults.set("/message/inbox", async () => {
    if (!once) return;
    once = false;
    self.adapter.now = { id: "two", cleared: false };
    await self.loop.identity.follow();
  });
  const text = await inbox.check(1, never);
  assert.match(text, /^you: peer0002/);
  assert.match(text, /No unread messages/);
});

test("an invitation brings what there is to know about the pool, if anything was said there", async () => {
  const { broker, inbox, me } = await start();
  const member = { id: "aaaaaaaa", name: "ann", runtime: "claude", state: "online", last_seen: "", waker: true, role: "creator" };
  broker.context = { pool_id: "p1", name: "pool-p1", purpose: "fix it", members: [member], claims: [], total: 1, recent: [] };
  broker.message(me, { msg_type: "pool_invite", pool_id: "p1", body: "You were added to pool pool-p1 by ann/aaaaaaaa." });
  assert.match(await inbox.check(1, never), /You were added to pool[^]*Purpose: "fix it"/);
  broker.context.total = 0;
  broker.message(me, { msg_type: "pool_invite", pool_id: "p1" });
  assert.doesNotMatch(await inbox.check(2, never), /Purpose/);
  broker.faults.set("/pool/context", FakeBroker.unreachable());
  broker.message(me, { msg_type: "pool_invite", pool_id: "p1", body: "again" });
  assert.match(await inbox.check(3, never), /again/);
});

test("a subagent gets no mail and acknowledges nothing", async () => {
  const { broker, self, me } = await start(new FakeBroker(), runtime({ onCall: (meta) => (meta.sub ? "subagent" : "main") }));
  const tools = new Tools(self.loop, () => {}), call = (_meta: object) => tools.call("cct_check_messages", {}, { requestId: 1, signal: never, _meta: _meta as any });
  assert.match((await call({ sub: true })).content[0].text, /^you: peer0001\/test-\w+\nNo unread messages\.$/);
  broker.message(me);
  await until("announced", () => self.state[3] === "1");
  assert.equal((await call({ sub: true })).content[0].text, "Mail is read by the main agent; 1 unread. Tell it.");
  assert.deepEqual(broker.paths("/message/inbox"), []);
  broker.faults.set("/message/wait", async () => { await new Promise((resolve) => setTimeout(resolve, 50)); FakeBroker.unreachable()(); });
  const failed = await call({ sub: true });
  assert.ok(failed.isError && /is not reachable/.test(failed.content[0].text), failed.content[0].text);
  broker.faults.clear();
  assert.match((await call({})).content[0].text, /text 1/);
});
