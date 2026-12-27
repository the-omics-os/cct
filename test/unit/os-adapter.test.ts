// The adapter of os (runtimes/os.ts): which session a server serves, and the files it exchanges with the extension. The broker is a script.
import { after, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { InboxState, Link, Runtime } from "../../runtimes/types.ts";
import type { InboxMessage } from "../../shared/types.ts";
import { wakes } from "../../shared/message-rules.ts";
import { DEAD, settle, until } from "./session-helpers.ts";
process.env.CCT_OS_INBOX_BODY = "1";
const { os } = await import("../../runtimes/os.ts");
const { pidStart } = await import("../../session/host.ts");
const { BrokerUnreachable } = await import("../../shared/client.ts");
const { takePage } = await import("../../shared/message-rules.ts");

const dir = process.env.CCT_DIR!, pidmaps = join(dir, "pidmaps"), flags = join(dir, "flags"), HOST = process.ppid;
const marker = join(pidmaps, `os_session_${HOST}`), pidmap = join(pidmaps, "os_s1");
const text = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").trim() : "");
const adapters: Runtime[] = [];
const create = (startedAt = 0) => { const made = os({ pid: HOST, pidStart: "start", startedAt, tty: "" }); adapters.push(made); return made; };

const message = (message_id: number, over: Partial<InboxMessage> = {}): InboxMessage => ({
  message_id, pool_id: null, pool_name: null, from_id: "aaaaaaaa", from_name: "ann", from_cwd: null, from_branch: null, body: `text ${message_id}`,
  created_at: "2027-01-15T08:00:00.000Z", msg_type: "chat", to_id: "peer0001", to_you: true, reply_to: null, urgency: "now", ...over,
});
const inPool = (id: number, over: Partial<InboxMessage> = {}) => message(id, { pool_id: "p1", pool_name: "billing", ...over });
const notice = (id: number) => inPool(id, { from_id: "system", msg_type: "pool_offline" });

/** A session with the adapter of os in it, without the loop. */
class Session {
  readonly runtime = create();
  unread: InboxMessage[] = [];
  handed: number[] = [];
  peer: Link["peer"] = { id: "peer0001", name: "os-abcd", secret: "s" };
  chat = "s1";
  readonly calls: { path: string; body: any }[] = [];
  read: number[][] = [];
  /** Answers instead of the broker. */
  fault: ((path: string, body: any) => unknown) | undefined;
  readonly client = {
    url: "http://fake", remote: false,
    post: async (path: string, body: any) => {
      this.calls.push({ path, body });
      const answer = await this.fault?.(path, body);
      if (answer) return answer;
      if (path === "/message/read") {
        this.read.push(body.message_ids);
        this.unread = this.unread.filter(({ message_id }) => !body.message_ids.includes(message_id));
        return { ok: true, data: { marked_read: body.message_ids.length } };
      }
      const { page, waiting } = takePage(this.unread.filter(({ message_id }) => !body.exclude_ids.includes(message_id)), body.limit, body.max_bytes);
      return { ok: true, data: { messages: page, waiting, set_aside: [] } };
    },
    postOld: async (path: string, body: any) => { this.calls.push({ path, body }); return { ok: true, data: { messages: this.unread.map((each) => ({ ...each, from_summary: null, seq: 1 })) } }; },
  };
  constructor() { this.writePidmap(); }
  writePidmap(): void { writeFileSync(join(pidmaps, `os_${this.chat}`), `${this.peer!.id}|${this.peer!.name}|${this.runtime.pidmapExtra!(this.chat)}\n`); }
  get link(): Link { return { client: this.client as any, peer: this.peer, chat: this.chat, handed: this.handed }; }
  private state(): InboxState {
    const open = this.unread.filter(({ message_id }) => !this.handed.includes(message_id)), chat = open.filter(({ from_id }) => from_id !== "system");
    const pools = new Map<string | null, number>();
    for (const { pool_id } of chat) pools.set(pool_id, (pools.get(pool_id) ?? 0) + 1);
    return { items: chat.slice(-100), unread: { total: chat.length, by_pool: [...pools].map(([pool_id, count]) => ({ pool_id, pool_name: pool_id && "billing", count })) },
      notices: open.length - chat.length, pools: 1, blockId: 0, wakeId: chat.filter((each) => wakes(each, "os")).at(-1)?.message_id ?? 0 };
  }
  /** What the loop does after an answer of the broker and every 5 s. */
  tell(): void { assert.equal(this.runtime.onState!(this.state(), this.link), undefined, "onState holds up checks, so it must not wait"); }
  async told(): Promise<void> { this.tell(); await settle(); }
  path(kind: string, peer = this.peer!.id): string { return join(flags, `${peer}.os-${kind}`); }
  get feed(): any { return JSON.parse(readFileSync(this.path("inbox"), "utf8")); }
  get notify(): any { return JSON.parse(readFileSync(this.path("notify"), "utf8")); }
  get ids(): number[][] { return [this.feed.messages, this.feed.poolMessages].map((list: InboxMessage[]) => list.map(({ message_id }) => message_id)); }
  get producer(): string { return this.runtime.pidmapExtra!("").split("|")[0]; }
  private stamp = 1_000;
  receipt(consumed: number[], over: object = {}): void {
    writeFileSync(this.path("receipt"), JSON.stringify({ version: 1, peerId: this.peer!.id, sessionId: this.chat, producer: this.producer, consumed, ...over }));
    utimesSync(this.path("receipt"), ++this.stamp, this.stamp);   // Two files of one ms are different ones.
  }
}
beforeEach(() => {
  for (const { onStop } of adapters.splice(0)) void onStop!({} as Link);
  mock.timers.reset();
  for (const folder of [pidmaps, flags]) { rmSync(folder, { recursive: true, force: true }); mkdirSync(folder, { recursive: true }); }
  for (const name of ["CCT_OS_AUTO_WAKE", "CCT_OS_AUTO_WAKE_REMOTE", "CCT_BROKER", "AI_AGENT"]) delete process.env[name];
  mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_800_000_000_000 });
});
after(() => { mock.timers.reset(); for (const { onStop } of adapters) void onStop!({} as Link); });

// --- The session ---

test("the session ID comes from the marker of the extension, and stays when the marker goes", () => {
  const runtime = create();
  assert.equal(runtime.chat(), null);
  writeFileSync(marker, "s1");
  assert.deepEqual(runtime.chat(), { id: "s1", cleared: false });
  rmSync(marker);
  assert.equal(runtime.chat()?.id, "s1", "the program goes on to another session, and this one keeps its identity until then");
  writeFileSync(marker, "../s2");
  assert.equal(runtime.chat()?.id, "s1");
  writeFileSync(marker, "s2");
  assert.equal(runtime.chat()?.id, "s2");
});
test("a marker that is older than the program belongs to an earlier process with this PID", () => {
  const runtime = create(Date.parse("2020-01-01"));
  writeFileSync(marker, "s1");
  utimesSync(marker, new Date("2019-01-01"), new Date("2019-01-01"));
  assert.equal(runtime.chat(), null);
});
test("names in files and at the broker", () => {
  const runtime = create();
  assert.equal(runtime.sessionKey("s1"), "os:s1");
  assert.equal(runtime.fileKey("s1"), String(HOST));
  assert.equal(runtime.pidmapFile("s1"), "os_s1");
  assert.ok(!runtime.pidmapFile(""));
  assert.match(runtime.pidmapExtra!("s1"), new RegExp(`^${process.pid}-[0-9a-f-]{36}\\|${pidStart(process.pid)}$`));
  assert.deepEqual([runtime.tools, runtime.renewsFlag, runtime.namePrefix], ["two", true, "os"]);
});
test("wake: `-` if switched off, `0` only if the server knows that the host lacks the permission for a remote broker", () => {
  assert.deepEqual([create().wake(), create().wakeText()], ["1", "ready"]);
  process.env.CCT_BROKER = "http://10.0.0.5:7888";
  assert.equal(create().wake(), "1", "nobody knows what the host has");
  process.env.AI_AGENT = "os";
  assert.equal(create().wake(), "0");
  assert.match(create().wakeText(), /^not ready, /);
  process.env.CCT_OS_AUTO_WAKE_REMOTE = "1";
  assert.equal(create().wake(), "1");
  process.env.CCT_OS_AUTO_WAKE = "0";
  assert.deepEqual([create().wake(), create().wakeText()], ["-", "off, CCT_OS_AUTO_WAKE=0"]);
});

// --- The feed ---

test("a change is fetched once, in the background, and the file is private", async () => {
  const s = new Session();
  s.unread = [message(1), inPool(2), notice(3)];
  s.tell();
  assert.deepEqual(s.ids, [[], []], "onState returns before the broker has answered");
  await settle();
  assert.equal(s.calls.length, 1);
  assert.deepEqual(s.ids, [[1], [2]]);
  assert.deepEqual([s.feed.remainingDm, s.feed.poolCount, s.feed.notices, s.feed.held, s.feed.localBroker, s.feed.sessionId], [0, 2, 1, 0, true, "s1"]);
  assert.equal(s.feed.producer, s.producer);
  assert.equal(statSync(s.path("inbox")).mode & 0o777, 0o600);
  assert.deepEqual([s.notify.count, s.notify.maxId, s.notify.maxDmId, s.notify.readGeneration], [3, 2, 1, 0]);
  for (let i = 0; i < 3; i++) await s.told();
  assert.equal(s.calls.length, 1, "nothing has changed");
});
test("the extension refuses a feed after 30 s, so an unchanged one is written again without a call", async () => {
  const s = new Session();
  s.unread = [message(1)];
  await s.told();
  const { timestamp } = s.feed;
  mock.timers.tick(5_000);
  await s.told();
  assert.equal(s.feed.timestamp, timestamp);
  mock.timers.tick(5_000);
  await s.told();
  assert.equal(s.feed.timestamp, timestamp + 10_000);
  assert.equal(s.notify.timestamp, timestamp + 10_000);
  assert.equal(s.calls.length, 1);
});
test("what a check hands over leaves the feed before the answer goes out, and raises the generation", async () => {
  const s = new Session();
  s.unread = [message(1), message(2)];
  await s.told();
  s.handed = [1, 2];
  s.unread.push(message(3));
  let answer = () => {};
  s.fault = () => new Promise((resolve) => { answer = () => resolve(undefined); });
  s.tell();
  assert.deepEqual(s.ids, [[], []], "at once, while the call is on its way");
  assert.equal(s.notify.readGeneration, 1);
  await settle();
  answer();
  await settle();
  assert.deepEqual(s.ids, [[3], []]);
  assert.deepEqual(s.calls.at(-1)!.body.exclude_ids, [1, 2]);
  s.handed = [];   // confirmed
  s.unread = [message(3)];
  await s.told();
  assert.equal(s.notify.readGeneration, 1);
});
test("notices and pool messages cannot hide a direct message that came later", async () => {
  const s = new Session();
  s.unread = [...Array.from({ length: 150 }, (_, i) => notice(i + 1)), ...Array.from({ length: 80 }, (_, i) => inPool(i + 200)), message(900)];
  await s.told();
  assert.deepEqual(s.feed.messages.map(({ message_id }: InboxMessage) => message_id), [900]);
  assert.equal(s.feed.poolMessages.length, 19);
  assert.ok(s.calls.length <= 3);
});
test("a message that may start a run is found behind any number of others", async () => {
  const s = new Session(), next = Array.from({ length: 150 }, (_, i) => inPool(i + 1, { urgency: "next" }));
  s.unread = next;
  await s.told();
  assert.deepEqual([s.calls.length, s.feed.poolMessages.length, s.feed.startsLater], [1, 20, false]);
  s.unread = [...next, inPool(151)];
  await s.told();
  assert.deepEqual([s.calls.length, s.feed.poolMessages.at(-1).message_id, s.feed.startsLater], [3, 20, true], "the order stays");
});
test("what a check has handed over does not come back when it is confirmed, also if no call was answered since", async () => {
  const s = new Session();
  s.unread = [message(1), message(2)];
  await s.told();
  s.fault = () => { throw new BrokerUnreachable("no broker"); };
  s.handed = [1];
  await s.told();
  s.handed = [];   // confirmed
  s.unread = [message(2)];
  s.tell();
  assert.deepEqual(s.ids, [[2], []]);
});
test("old broadcasts that the broker set aside wait for a check and are counted until then", async () => {
  const s = new Session(), old = Array.from({ length: 60 }, (_, i) => inPool(i + 1));
  s.unread = old;
  s.fault = (path, { exclude_ids }) => {
    if (path !== "/message/inbox") return;
    const gone = exclude_ids.includes(30) ? 30 : 0;   // An excluded broadcast also hides the older ones of its pool.
    const page = s.unread.filter(({ message_id }) => message_id > 30 && !exclude_ids.includes(message_id));
    return { ok: true, data: { messages: page, waiting: 0, set_aside: gone ? [] : [{ pool_id: "p1", pool_name: "billing", first_id: 1, last_id: 30, count: 30 }] } };
  };
  await s.told();
  assert.deepEqual([s.feed.poolMessages[0].message_id, s.feed.poolMessages.length, s.feed.held], [31, 20, 30]);
  s.unread = [...old, inPool(61)];
  await s.told();
  assert.ok(s.calls.at(-1)!.body.exclude_ids.includes(30));
  assert.equal(s.feed.held, 30);
  s.unread = [inPool(61)];
  await s.told();
  assert.equal(s.feed.held, 0, "read somewhere else");
});
test("the extension learns from both files that the broker is remote", async () => {
  const s = new Session();
  s.client.remote = true;
  await s.told();
  assert.deepEqual([s.feed.localBroker, s.notify.localBroker], [false, false]);
});
test("no answer: what is known stays in the feed, and the next look asks again", async () => {
  const s = new Session();
  s.unread = [message(1)];
  await s.told();
  s.unread.push(message(2));
  s.fault = () => { throw new BrokerUnreachable("no broker"); };
  await s.told();
  assert.deepEqual([s.ids, s.feed.remainingDm], [[[1], []], 1]);
  s.fault = undefined;
  await s.told();
  assert.deepEqual(s.ids, [[1, 2], []]);
});
for (const code of ["not_found", "unauthorized"]) test(`${code}: the old call gives the messages, from a broker of 0.2.x or without a token`, async () => {
  const s = new Session();
  s.unread = [message(1), inPool(2)];
  s.fault = (path) => (path === "/message/inbox" ? { ok: false, error: code, code } : undefined);
  await s.told();
  assert.equal(s.calls.at(-1)!.path, "/message/peek");
  assert.deepEqual(s.ids, [[1], [2]]);
});
test("without CCT_OS_INBOX_BODY no body is written, only the counts", async () => {
  delete process.env.CCT_OS_INBOX_BODY;
  try {
    const s = new Session();
    s.unread = [message(1)];
    await s.told();
    assert.ok(!existsSync(s.path("inbox")));
    assert.equal(s.notify.count, 1);
    assert.equal(s.calls.length, 0);
  } finally { process.env.CCT_OS_INBOX_BODY = "1"; }
});
test("a feed that cannot be written does not keep an old one", async () => {
  const s = new Session();
  s.unread = [message(1)];
  await s.told();
  rmSync(s.path("inbox"));
  mkdirSync(s.path("inbox"));
  s.handed = [1];
  await s.told();   // must not throw
  rmSync(s.path("inbox"), { recursive: true });
  s.unread = [message(1), message(2)];
  await s.told();
  assert.deepEqual(s.ids, [[2], []]);
});

// --- Receipts ---

test("a receipt marks exactly its messages as read, within a second, and goes", async () => {
  const s = new Session();
  s.unread = [message(1), inPool(2), message(3)];
  await s.told();
  s.receipt([1, 2]);
  mock.timers.tick(500);
  await until("the receipt", () => s.read.length === 1);
  await settle();
  assert.deepEqual(s.read, [[1, 2]]);
  assert.ok(!existsSync(s.path("receipt")));
  assert.deepEqual(s.ids, [[3], []]);
});
test("a receipt that names anything else is refused as a whole, and left alone", async () => {
  const s = new Session();
  s.unread = [message(1), message(2)];
  await s.told();
  for (const [consumed, over] of [[[1, 99], {}], [[1], { peerId: "peer0002" }], [[1], { sessionId: "s2" }], [[1], { producer: "1-other" }], [[1, 1], {}]] as const) {
    s.receipt([...consumed], over);
    mock.timers.tick(1_000);
    await settle();
    assert.equal(s.read.length, 0, JSON.stringify([consumed, over]));
    assert.ok(existsSync(s.path("receipt")));
  }
  s.receipt([1]);
  mock.timers.tick(500);
  await settle();
  assert.deepEqual(s.read, [[1]]);
});
test("if the broker does not answer, the receipt stays and is tried again after 2 s", async () => {
  const s = new Session();
  s.unread = [message(1)];
  await s.told();
  let tries = 0;
  s.fault = (path) => { if (path === "/message/read") { tries++; throw new BrokerUnreachable("no broker"); } };
  s.receipt([1]);
  mock.timers.tick(500);
  await settle();
  assert.deepEqual([tries, existsSync(s.path("receipt"))], [1, true]);
  mock.timers.tick(1_500);
  await settle();
  assert.equal(tries, 1);
  s.fault = undefined;
  mock.timers.tick(1_000);
  await settle();
  assert.deepEqual([s.read, existsSync(s.path("receipt"))], [[[1]], false]);
});
test("a newer receipt that came during the call is not deleted with the old one", async () => {
  const s = new Session();
  s.unread = [message(1), message(2)];
  await s.told();
  s.receipt([1]);
  s.fault = (path) => { if (path === "/message/read" && !s.read.length) s.receipt([1, 2]); };
  mock.timers.tick(500);
  await until("both", () => { mock.timers.tick(500); return s.read.length === 2; });
  await settle();
  assert.deepEqual(s.read, [[1], [1, 2]]);
  assert.ok(!existsSync(s.path("receipt")));
});
test("nobody looks for a receipt while nothing is offered", async () => {
  const s = new Session();
  await s.told();
  s.receipt([1]);
  mock.timers.tick(5_000);
  await settle();
  assert.equal(s.calls.length, 0);
});

// --- Two servers of one session ---

const own = (s: Session) => text(pidmap).split("|")[2] === s.producer;
test("a second server does not touch the feed of a living first one", async () => {
  const first = new Session(), second = create();
  first.unread = [message(1)];
  await first.told();
  const other = Object.assign(Object.create(first), { runtime: second }) as Session;   // the same peer and broker
  other.tell();
  await settle();
  assert.ok(own(first));
  assert.equal(first.feed.producer, first.producer);
});
for (const [name, line, taken] of [
  ["has ended", () => `peer0001|os-abcd|${DEAD}-x|Mon_Jan_5_10:00:00_2026`, true],
  ["is another process with the PID of the owner", () => `peer0001|os-abcd|${process.ppid}-x|Mon_Jan_5_10:00:00_2026`, true],
  ["lives", () => `peer0001|os-abcd|${process.ppid}-x|${pidStart(process.ppid)}`, false],
  ["wrote no start time", () => `peer0001|os-abcd|${DEAD}-x`, false],
  ["knew no start time", () => `peer0001|os-abcd|${DEAD}-x|1790000000000`, false],
] as const) test(`an owner that ${name}: the feed is ${taken ? "taken over" : "left alone"}`, async () => {
  const s = new Session();
  writeFileSync(pidmap, line());
  s.unread = [message(1)];
  await s.told();
  assert.equal(own(s), taken);
  assert.equal(existsSync(s.path("inbox")), taken);
});
test("a server that has just answered a check takes the feed, because only it knows what was handed over", async () => {
  const s = new Session();
  writeFileSync(pidmap, `peer0001|os-abcd|${process.ppid}-x|${pidStart(process.ppid)}`);
  s.unread = [message(1), message(2)];
  s.handed = [1];
  await s.told();
  assert.ok(own(s));
  assert.deepEqual(s.ids, [[2], []]);
});
test("a pidmap that another window has removed is written again", async () => {
  const s = new Session();
  rmSync(pidmap);
  await s.told();
  assert.ok(own(s));
});

// --- The end ---

test("the files of a session that this server leaves go, and its messages do not appear in the next one", async () => {
  const s = new Session();
  s.unread = [message(1)];
  await s.told();
  rmSync(pidmap);   // session/files.ts does this first
  Object.assign(s, { peer: { id: "peer0002", name: "os-other", secret: "s" }, chat: "s2", unread: [] });
  s.writePidmap();
  await s.told();
  s.runtime.left?.("s1");
  assert.ok(!existsSync(s.path("inbox", "peer0001")) && !existsSync(s.path("notify", "peer0001")));
  await s.told();
  assert.deepEqual([s.ids, s.feed.sessionId], [[[], []], "s2"]);
});
test("at the end the last receipt counts, then the files go", async () => {
  const s = new Session();
  s.unread = [message(1), message(2)];
  await s.told();
  s.receipt([1]);
  await s.runtime.onStop!(s.link);
  assert.deepEqual(s.read, [[1]]);
  assert.ok(!existsSync(s.path("inbox")) && !existsSync(s.path("notify")));
  s.tell();
  await settle();
  assert.ok(!existsSync(s.path("inbox")), "nothing is written afterwards");
});
test("the end does not wait longer than 2 s for a broker that hangs", async () => {
  const s = new Session();
  s.unread = [message(1)];
  await s.told();
  s.receipt([1]);
  s.fault = () => new Promise(() => {});
  const began = performance.now();
  await s.runtime.onStop!(s.link);
  assert.ok(performance.now() - began < 2_500);
  assert.ok(!existsSync(s.path("inbox")));
});
