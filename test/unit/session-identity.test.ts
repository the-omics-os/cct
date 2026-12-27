// Who a session is (session/identity.ts and the adapter of Claude Code): one conversation, one identity.
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestRuntime } from "./session-helpers.ts";
import { FakeBroker, dir, file, runtime, session, sessions, settle, until, write } from "./session-helpers.ts";
const { claude } = await import("../../runtimes/claude.ts");
const { INSTALL_PATH } = await import("../../shared/constants.ts");
const { Tools } = await import("../../session/tools.ts");

const never = new AbortController().signal;
const host = String(process.ppid);
let open: { stop(): Promise<void> }[] = [];
async function start(broker = new FakeBroker(), adapter = runtime(), run = true) {
  const self = await session(broker, adapter, run);
  open.push(self);
  return { broker, self, adapter, identity: self.loop.identity, keys: () => broker.paths("/register").map(({ session_key }) => session_key) };
}
afterEach(async () => { mock.timers.reset(); for (const each of open) await each.stop(); open = []; write(`${host}.session`, ""); write(`${host}.told`, ""); });
const go = (adapter: TestRuntime, id: string, cleared = false) => { adapter.now = { id, cleared }; };

test("the registration says who the session is", async () => {
  const { broker } = await start(new FakeBroker(), runtime({ namePrefix: "folder" }));
  const { name, pid_start, ...request } = broker.paths("/register")[0];
  assert.match(name, /^folder-[a-z0-9]{4}$/);
  assert.match(pid_start, /^\w+/);
  assert.deepEqual(request, { pid: process.pid, runtime: "claude", session_key: "one", host_pid: process.ppid, host_pid_start: "start", cwd: process.cwd(), name_is_explicit: false, git_root: undefined, git_branch: undefined });
  await until("described", () => broker.paths("/set-summary").length === 1);
});
test("a program with several chats sends no host", async () => {
  const { broker } = await start(new FakeBroker(), runtime({ sharedHost: true, cwd: "/" }));
  const request = broker.paths("/register")[0];
  assert.deepEqual([request.host_pid, request.host_pid_start, request.cwd], [undefined, undefined, "/"]);
});
test("a known conversation keeps its summary", async () => {
  const broker = new FakeBroker();
  broker.keys.set("one", "peer0001");
  await start(broker);
  await settle();
  assert.deepEqual(broker.paths("/set-summary"), []);
});

test("/clear: same peer, one more key; the files stay", async () => {
  const { broker, self, adapter, identity } = await start();
  broker.message(self.id!);
  await until("announced", () => self.state[3] === "1");
  write(`${host}.told`, "1");
  go(adapter, "two", true);
  await identity.follow();
  assert.deepEqual(broker.paths("/peer/rekey").map(({ session_key }) => session_key), ["two"]);
  assert.equal(broker.paths("/register").length, 1);
  assert.equal(self.id, "peer0001");
  assert.equal(file(`${host}.told`), "1");
  assert.equal(broker.keys.get("two"), "peer0001");
  broker.faults.set("/message/send", () => { broker.faults.clear(); return { ok: false, error: "peer not found" }; });
  await self.loop.call("/message/send", { to: "x", body: "y" });
  assert.equal(broker.paths("/register").at(-1).session_key, "two", "the key that was accepted last");
});

test("/clear while the broker is away: asked again every 5 s, never registered under the new ID before", async () => {
  const { broker, self, adapter, identity, keys } = await start();
  broker.faults.set("/peer/rekey", FakeBroker.unreachable());
  go(adapter, "two", true);
  await identity.follow();
  await identity.follow();
  assert.equal(broker.paths("/peer/rekey").length, 2);
  broker.faults.set("/message/send", () => { broker.faults.delete("/message/send"); return { ok: false, error: "peer not found" }; });
  await self.loop.call("/message/send", { to: "x", body: "y" });
  assert.deepEqual(keys(), ["one", "one"]);
  broker.faults.clear();
  await identity.follow();
  assert.equal(broker.keys.get("two"), self.id);
});

test("/clear into a session that another peer has: that identity, and the old one goes offline", async () => {
  const broker = new FakeBroker();
  broker.keys.set("two", "peer0009");
  const { self, adapter, identity } = await start(broker);
  go(adapter, "two", true);
  await identity.follow();
  assert.equal(self.id, "peer0009");
  assert.deepEqual([...broker.online], ["peer0009"]);
});

test("/resume and /branch: another conversation is another identity, never a second key", async () => {
  const { broker, self, adapter, identity } = await start();
  write(`${host}.told`, "7");
  go(adapter, "other");
  await identity.follow();
  assert.equal(self.id, "peer0002");
  assert.deepEqual([...broker.online], ["peer0002"], "the old one goes offline and keeps its mail");
  assert.deepEqual(broker.paths("/peer/rekey"), []);
  assert.equal(file(`${host}.told`), "none", "told belonged to the mail of the old one");
  assert.deepEqual(adapter.lefts, ["one"]);
  assert.equal(self.state[2], "peer0002");
  go(adapter, "one");
  await identity.follow();
  assert.equal(self.id, "peer0001");
});

test("files that are named by the chat: the new one never holds the old identity", async () => {
  const { broker, self, adapter, identity } = await start(new FakeBroker(), runtime({ fileKey: (chat) => chat || null }));
  const state = (chat: string) => file(`${chat}.${process.pid}.state`);
  assert.match(state("one"), /^1\|claude\|peer0001\|/);
  broker.faults.set("/register", () => new Promise((resolve) => setTimeout(resolve, 100)));
  go(adapter, "two");
  self.loop.look();
  assert.equal(state("two"), "none", "not before the switch");
  await until("switched", () => state("two") !== "none");
  assert.match(state("two"), /^1\|claude\|-\|/);
  assert.equal(state("one"), "none");
  await identity.follow();
  assert.match(state("two"), /^1\|claude\|peer0002\|/);
  adapter.now = null;
  await identity.follow();
  assert.equal(state("two"), "none", "without a chat there is no file");
});

test("a change of conversation while the broker is away reaches nobody under the old identity", async () => {
  const { broker, self, adapter, identity } = await start();
  broker.faults.set("*", FakeBroker.unreachable());
  go(adapter, "other");
  await assert.rejects(identity.follow());
  assert.equal(self.id, undefined);
  assert.equal(self.state[2], "-");
  broker.faults.clear();
  await identity.follow();
  assert.equal(self.id, "peer0002");
  assert.deepEqual([...broker.online], ["peer0002"]);
});

test("changes of conversation while the broker is away: only the last one is online, also if it is the first again", async () => {
  const { broker, self, adapter, identity } = await start();
  const changes = async (...ids: string[]) => {
    broker.faults.set("*", FakeBroker.unreachable());
    for (const id of ids) { go(adapter, id); await identity.follow().catch(() => {}); }
    broker.faults.clear();
    await identity.follow();
    return [self.id, ...broker.online];
  };
  assert.deepEqual(await changes("two", "one"), ["peer0001", "peer0001"]);
  assert.deepEqual(await changes("two", "three"), ["peer0002", "peer0002"]);
});

test("a key of /clear that the broker never got is not given to the next conversation", async () => {
  const { broker, self, adapter, identity } = await start();
  broker.faults.set("/peer/rekey", FakeBroker.unreachable());
  go(adapter, "cleared", true);
  await identity.follow();
  go(adapter, "other");
  await identity.follow();
  broker.faults.clear();
  await identity.follow();
  assert.deepEqual([self.id, broker.keys.get("cleared"), broker.keys.get("other")], ["peer0002", undefined, "peer0002"]);
});

test("another conversation: the parked request of the old one ends at once, and its own mark of what was told stays", async () => {
  const broker = new FakeBroker();
  broker.keys.set("two", "peer0009");
  broker.message("peer0009", { message_id: 5 });
  write("two.told", "9");
  const { self, adapter, identity } = await start(broker, runtime({ fileKey: (chat) => chat || null }));
  go(adapter, "two");
  await identity.follow();
  await until("announced", () => file(`two.${process.pid}.state`).split("|")[3] === "5");
  await settle();
  assert.deepEqual([self.id, broker.waiting, broker.paths("/message/wait").at(-1).peer_id], ["peer0009", 1, "peer0009"]);
  assert.equal(file("two.told"), "9");
});

test("a tool call that cannot follow the conversation in time fails; it never goes on under the old identity", async () => {
  const { broker, self, adapter, identity } = await start();
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  broker.faults.set("/peer/rekey", async () => { await new Promise((resolve) => setTimeout(resolve, 30_000)); FakeBroker.unreachable()(); });
  go(adapter, "two", true);
  void identity.follow();
  await settle();
  go(adapter, "other");
  let error: any;
  void self.loop.ready().catch((reason) => { error = reason; });
  for (let i = 0; i < 11; i++) { mock.timers.tick(1_000); await settle(); }
  assert.equal(error?.name, "BrokerUnreachable");
  broker.faults.clear();
  for (let i = 0; i < 20; i++) { mock.timers.tick(1_000); await settle(); }
  assert.equal((await self.loop.ready()).id, "peer0002");
});

test("a program without an ID gets a random key, once and for the whole process", async () => {
  const { broker, adapter, identity, keys, self } = await start(new FakeBroker(), runtime({ now: { id: "", cleared: false } }));
  assert.match(keys()[0], /^once:[0-9a-f]{32}$/);
  await identity.again(identity.me!);
  await identity.follow();
  assert.deepEqual(keys(), [keys()[0], keys()[0]]);
  go(adapter, "late", true);
  await identity.follow();
  assert.equal(keys().at(-1), "late");
  assert.deepEqual([...broker.online], [self.id]);
});

test("a tool call waits 10 s for the conversation, then goes on without it", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const { broker, self, adapter, keys } = await start(new FakeBroker(), runtime({ now: null }), false);
  const call = self.loop.call("/message/send", { to: "x", body: "y" });
  for (let i = 0; i < 99; i++) { mock.timers.tick(100); await settle(); }
  assert.deepEqual(broker.paths("/register"), []);
  mock.timers.tick(200);
  for (let i = 0; i < 5; i++) { await settle(); mock.timers.tick(100); }
  assert.equal((await call).ok, true);
  assert.match(keys()[0], /^once:/);
  go(adapter, "late");
  await self.loop.identity.follow();
  assert.equal(keys().at(-1), "late");
});

test("a guess that is given up leaves no identity and no key behind", async () => {
  const { broker, self, adapter, identity } = await start();
  adapter.now = null;
  await identity.follow();
  assert.equal(self.id, undefined);
  assert.deepEqual([...broker.online], []);
  assert.deepEqual(adapter.lefts, ["one"]);
  go(adapter, "two");
  await identity.follow();
  assert.equal(self.id, "peer0002");
});

test("the agent hears once that its ID changed, if it has seen the old one", async () => {
  const { self, adapter, identity } = await start();
  const tools = new Tools(self.loop, () => {}), call = async (name: string, args = {}) => (await tools.call(name, args, { requestId: 1, signal: never })).content[0].text;
  go(adapter, "a");
  await identity.follow();
  assert.doesNotMatch(await call("cct_check_messages"), /changed/, "it has not seen an ID yet");
  const before = self.id;
  go(adapter, "b");
  await identity.follow();
  await tools.call("cct_check_messages", {}, { requestId: 2, signal: AbortSignal.abort() });   // nobody sees this answer
  assert.match(await call("cct", { action: "summary", text: "x" }), new RegExp(`^Your CCT ID changed from ${before} to ${self.id}\\.\nSummary updated\\.$`));
  assert.doesNotMatch(await call("cct_check_messages"), /changed/);
});

// --- Claude Code ---

const claudeHost = () => ({ pid: process.ppid, pidStart: "start", startedAt: Date.now() - 1_000, tty: "ttys001" });

test("Claude: the ID of the hook counts more than the environment, which holds that of the start", () => {
  process.env.CLAUDE_CODE_SESSION_ID = "start-id";
  writeFileSync(INSTALL_PATH, JSON.stringify({ runtimes: { claude: { stop_in: [join(dir, ".claude/settings.json")] } } }));
  const adapter = claude(claudeHost());
  assert.equal(adapter.chat(), null, "waits for the hook");
  write(`${host}.session`, "real-id|resume");
  assert.deepEqual(adapter.chat(), { id: "real-id", cleared: false });
  write(`${host}.session`, "next-id|clear");
  assert.deepEqual(adapter.chat(), { id: "next-id", cleared: true });
  assert.equal(adapter.sessionKey("real-id"), "real-id");
});

test("Claude: after 3 s without the hook the environment counts, and without it there is no ID", () => {
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const adapter = claude(claudeHost());
  assert.equal(adapter.chat(), null);
  mock.timers.tick(3_001);
  assert.deepEqual(adapter.chat(), { id: "start-id", cleared: false });
  delete process.env.CLAUDE_CODE_SESSION_ID;
  process.env.CLAUDE_SESSION_ID = "older-variable";
  assert.equal(adapter.chat()?.id, "older-variable");
  delete process.env.CLAUDE_SESSION_ID;
  assert.deepEqual(adapter.chat(), { id: "", cleared: false });
});

test("Claude: a file that a full disk left empty does not lead back to the session of the start", () => {
  process.env.CLAUDE_CODE_SESSION_ID = "start-id";
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const adapter = claude(claudeHost());
  write(`${host}.session`, "resumed-id|resume");
  assert.equal(adapter.chat()?.id, "resumed-id");
  mock.timers.tick(3_001);
  write(`${host}.session`, "");
  assert.equal(adapter.chat()?.id, "resumed-id");
  delete process.env.CLAUDE_CODE_SESSION_ID;
});

test("Claude: files of an earlier process with this PID do not count", () => {
  process.env.CLAUDE_CODE_SESSION_ID = "mine";
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  for (const name of [`${host}.session`, `${host}.waiter`]) {
    write(name, "stale|clear");
    utimesSync(join(sessions, name), 1_000, 1_000);
  }
  const adapter = claude(claudeHost());
  mock.timers.tick(3_001);
  assert.equal(adapter.chat()?.id, "mine");
  assert.notEqual(adapter.wake(), "1");
  delete process.env.CLAUDE_CODE_SESSION_ID;
});

test("Claude: the name of the peer comes from the folder and can be shown to agents", () => {
  const folder = join(dir, `my project é ${"x".repeat(60)}`);
  mkdirSync(folder);
  process.chdir(folder);
  try { assert.match(`${claude(claudeHost()).namePrefix}-abcd`, /^my-project-x{24}-abcd$/); } finally { process.chdir(dir); }
});
