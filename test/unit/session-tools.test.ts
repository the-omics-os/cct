// The tools (session/tools.ts): what they accept, what they send to the broker, and what they say when that is not possible.
// The calls for claims, history, remove and close are tested against the small stand-in of session-helpers.ts.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { FakeBroker, runtime, session, until } from "./session-helpers.ts";
const { Tools, toolList } = await import("../../session/tools.ts");
const { BROKER_ERR_PATH, CONFIG_PATH } = await import("../../shared/constants.ts");

const never = new AbortController().signal;
let open: { stop(): Promise<void> }[] = [];
async function start(adapter = runtime()) {
  const broker = new FakeBroker(), self = await session(broker, adapter);
  open.push(self);
  let killed = 0;
  const tools = new Tools(self.loop, () => { killed++; });
  const call = async (name: string, args: unknown = {}) => { const { content, isError } = await tools.call(name, args, { requestId: 1, signal: never }); return (isError ? "! " : "") + content[0].text; };
  return { broker, self, call, cct: (action: string, args: object = {}) => call("cct", { action, ...args }), killed: () => killed };
}
afterEach(async () => { rmSync(CONFIG_PATH, { force: true }); for (const each of open) await each.stop(); open = []; });
const last = (broker: FakeBroker, path: string) => { const { peer_id, peer_secret, ...fields } = broker.paths(path).at(-1); return JSON.parse(JSON.stringify(fields)); };

test("unknown, irrelevant, missing and wrongly typed fields are refused, and nothing is sent", async () => {
  const { broker, call, cct } = await start();
  const calls = broker.calls.length;
  assert.equal(await call("cct"), "! cct requires field: action.");
  assert.equal(await call("cct", []), "! cct arguments must be a JSON object.");
  assert.equal(await call("cct", { action: 1 }), `! cct field "action" must be string.`);
  assert.match(await cct("send"), /^! cct action "send" is invalid\. Allowed actions: status, peers, /);
  assert.match(await cct("constructor"), /is invalid/);
  assert.equal(await cct("join", { pool: "a", zoo: 1, ab: 1 }), "! cct received unknown field(s): ab, zoo.");
  assert.equal(await cct("join", { pool: "a", task: "x" }), `! cct action "join" does not accept field(s): task.`);
  assert.equal(await cct("claim", {}), `! cct action "claim" requires field(s): pool, task.`);
  assert.equal(await cct("claim", { pool: "a", task: "x", takeover: "yes" }), `! cct field "takeover" must be boolean.`);
  assert.equal(await cct("history", { pool: "a", id: 3 }), `! cct action "history" does not accept field(s): pool.`);
  assert.equal(await cct("history", { before: 3 }), `! cct action "history" does not accept field(s): before.`);
  assert.equal(await call("cct_check_messages", { x: 1 }), "! cct_check_messages received unknown field(s): x.");
  assert.equal(await call("cct_send_message", { to: "a" }), "! cct_send_message requires field(s): message.");
  assert.equal(await call("cct_send_message", { to: "a", message: "b", urgency: "soon" }), `! cct_send_message field "urgency" must be "now" or "next".`);
  assert.equal(await call("cct_whoami"), "! Unknown tool: cct_whoami");
  assert.equal(broker.calls.length, calls);
});

test("actions of 0.2.x that are gone say so", async () => {
  const { cct } = await start(runtime({ tools: "two" }));
  for (const action of ["idle", "resume", "release", "vote"]) assert.equal(await cct(action, { pool: "x", minutes: 3 }), `"${action}" ended with CCT 0.3.0. Nothing to do.`);
});

test("each action asks the broker for the right thing", async () => {
  const { broker, call, cct } = await start();
  await call("cct_send_message", { to: "@a/ann", message: "hi", reply_to: 3, urgency: "next" });
  assert.deepEqual(last(broker, "/message/send"), { to: "@a/ann", body: "hi", reply_to: 3, urgency: "next" });
  await call("cct_send_message", { message: "hi", reply_to: 3 });
  assert.deepEqual(last(broker, "/message/send"), { to: "", body: "hi", reply_to: 3 });
  const wanted: [string, object, string, object][] = [
    ["claim", { pool: "a", task: "t", takeover: true }, "/pool/claim", { pool_name: "a", task: "t", takeover: true }],
    ["unclaim", { pool: "a", task: "t", done: true }, "/pool/unclaim", { pool_name: "a", task: "t", done: true }],
    ["close", { pool: "a", reason: "r" }, "/pool/close", { pool_name: "a", reason: "r" }],
    ["remove", { pool: "a", peer: "ann", reason: "r" }, "/pool/remove", { pool_name: "a", peer: "ann", reason: "r" }],
    ["invite", { pool: "a", peer: "ann, bob,,cy " }, "/pool/invite", { pool_name: "a", peers: ["ann", "bob", "cy"] }],
    ["join", { pool: "a" }, "/pool/join", { pool_name: "a" }],
    ["leave", { pool: "a" }, "/pool/leave", { pool_name: "a" }],
    ["history", { pool: "a", before: 9 }, "/pool/history", { pool_name: "a", before: 9 }],
    ["history", { id: 9, offset: 100 }, "/pool/history", { message_id: 9 }],
    ["history", {}, "/pool/history", {}],
    ["pools", {}, "/pool/info", { scope: "all" }],
    ["pools", { pool: "a" }, "/pool/context", { pool_name: "a" }],
    ["summary", { text: "s" }, "/set-summary", { summary: "s" }],
  ];
  for (const [action, args, path, request] of wanted) { await cct(action, args); assert.deepEqual(last(broker, path), request, action); }
});

test("create with peers invites them, and a refused invitation does not hide the new pool", async () => {
  const { broker, cct } = await start();
  broker.faults.set("/pool/create", () => ({ ok: true, data: { pool_id: "p1", name: "a" } }));
  broker.faults.set("/pool/invite", () => ({ ok: true, data: { members: 2, targets: [{ query: "ann", id: "aaaaaaaa", name: "ann", result: "added", state: "online" }] } }));
  assert.equal(await cct("create", { pool: "a", purpose: "p", peer: "ann" }), `Created @a.\nAdded to @a: ann/aaaaaaaa. They see it with their next message.`);
  assert.deepEqual(last(broker, "/pool/create"), { name: "a", purpose: "p" });
  broker.faults.set("/pool/invite", () => ({ ok: false, error: "no", code: "internal" }));
  assert.equal(await cct("create", { pool: "a", peer: "ann" }), `Created @a.\nno`);
});

test("refusals of the broker come as they are, with the peers that may have been meant", async () => {
  const { broker, call } = await start();
  broker.faults.set("/message/send", () => ({ ok: false, error: `no peer has the name or ID "an"`, code: "peer_not_found", details: { candidates: [{ id: "aaaaaaaa", name: "ann" }] } }));
  assert.equal(await call("cct_send_message", { to: "an", message: "x" }), `! no peer has the name or ID "an". Similar: ann/aaaaaaaa`);
});

test("without a broker: what was not sent is said, and a check fails loudly", async () => {
  const { broker, call, cct } = await start();
  const text = "CCT: the broker at http://fake is not reachable. Stored messages are kept. Go on with your work; delivery resumes by itself.";
  broker.faults.set("*", FakeBroker.unreachable({ written: false }));
  assert.equal(await call("cct_send_message", { to: "a", message: "x" }), `! Not sent. ${text}`);
  assert.equal(await call("cct_check_messages"), `! ${text}`);
  broker.faults.set("*", FakeBroker.unreachable({ written: true }));
  assert.equal(await call("cct_send_message", { to: "a", message: "x" }), `! ${text}`, "it may have arrived");
  assert.match(await cct("status"), /^you: peer0001\/test-\w+ runtime=claude\n[^]*\ndelivery: broker not reachable\nwake: ready$/);
});

test("status: from memory without a broker, versions, polling, another process", async () => {
  const { broker, self, cct } = await start(runtime({ wakeText: () => "not ready, no turn has ended yet" }));
  const pool = { id: "p1", name: "a", purpose: "", created_by: "", created_at: new Date().toISOString(), last_message_at: null, members: [], my_claims: ["t"] };
  broker.faults.set("/pool/info", () => ({ ok: true, data: { pools: [pool] } }));
  const lines = (await cct("status")).split("\n");
  assert.deepEqual(last(broker, "/pool/info"), { scope: "mine" });
  assert.deepEqual(lines.slice(1), ["@a: 0 members, 0 online, no messages.", `Your open claims: "t" in @a`, "unread: 0", "delivery: push from http://fake",
    "wake: not ready, no turn has ended yet: messages wait for your next tool call or prompt"]);
  broker.faults.set("/health", () => ({ ok: true, data: { status: "ok", peers: 0, pools: 0, protocol: 2, version: "99.0.0" } }));
  assert.match(await cct("status"), /\nunread: 0\nCCT: this session runs [\d.]+, the broker runs 99\.0\.0\. Restart this session to update\.\ndelivery: push/);
  broker.faults.set("*", FakeBroker.unreachable());
  broker.faults.delete("/pool/info");
  assert.match(await cct("status"), /@a: 0 members[^]*delivery: broker not reachable/);
  broker.faults.clear();
  broker.faults.set("/health", () => ({ ok: true, data: { status: "ok", peers: 0, pools: 0 } }));
  self.loop.polling = { why: "", next: Infinity };
  assert.match(await cct("status"), /\ndelivery: polling every 2 s, CCT: the broker \(0\.2\.x\) is older than this session \([\d.]+\)\. Run: cct restart; messages arrive by polling\n/);
  self.loop.polling = null;
});

test("status without a broker never shows the pools of an earlier conversation", async () => {
  const { broker, self, cct } = await start();
  broker.faults.set("/pool/info", () => ({ ok: true, data: { pools: [{ id: "p1", name: "of-the-first", purpose: "", created_by: "", created_at: "", last_message_at: null, members: [], my_claims: [] }] } }));
  assert.match(await cct("status"), /@of-the-first/);
  self.adapter.now = { id: "two", cleared: false };
  await self.loop.identity.follow();
  broker.faults.set("*", FakeBroker.unreachable());
  broker.faults.delete("/pool/info");
  assert.match(await cct("status"), /^[^]*you: peer0002[^\n]*\nYou are in no pool\./);
});

test("a damaged config.json: no broker is started here, and the agent hears why", async () => {
  const { broker, call } = await start();
  const local = Object.create(broker, { remote: { value: false } });
  const { noStartReason, ensureBroker, reviveBroker, BrokerStartError } = await import("../../shared/ensure-broker.ts");
  const { BrokerClient } = await import("../../shared/client.ts");
  assert.equal(noStartReason(local), undefined);
  writeFileSync(CONFIG_PATH, `{"broker":"http://office:7888"`);
  assert.match(noStartReason(local)!, /config\.json is damaged/);
  const dead = new BrokerClient({ url: "http://127.0.0.1:9", port: 9, remote: false });
  await assert.rejects(ensureBroker(dead), (error) => error instanceof BrokerStartError && /damaged/.test(error.message));
  assert.equal(await reviveBroker(dead), false);
  Object.defineProperty(broker, "remote", { value: false });
  broker.faults.set("*", FakeBroker.unreachable());
  assert.match(await call("cct_check_messages"), /resumes by itself\. No broker was started here: .*config\.json is damaged/);
  writeFileSync(CONFIG_PATH, `{"broker":"http://office:7888"}`);
  assert.match(noStartReason(local)!, /the configured one is now http:\/\/office:7888/);
  assert.equal(await reviveBroker(dead), false);
  assert.ok(!existsSync(BROKER_ERR_PATH), "no program was started");
});

test("terminate answers first", async () => {
  const { cct, killed } = await start();
  assert.equal(await cct("terminate", { reason: "done" }), `Terminating session: "done"`);
  assert.equal(killed(), 0);
  await until("the end", () => killed() === 1);
});

test("terminate leaves a background process alone that may hold other chats", async () => {
  const host = (tty: string) => runtime({ sharedHost: true, host: { ...runtime().host, tty } });
  const shared = await start(host("??")), alone = await start(host("ttys001"));
  assert.equal(await shared.cct("terminate", { reason: "done" }), "! This background process may hold other chats, so CCT does not end it. Ask your user to close this chat.");
  assert.equal(await alone.cct("terminate", { reason: "done" }), `Terminating session: "done"`);
  await until("the end", () => alone.killed() === 1);
  assert.equal(shared.killed(), 0);
});

test("the tools for os: send is an action, and there is no send tool", async () => {
  const { broker, call, cct } = await start(runtime({ tools: "two" }));
  assert.deepEqual(toolList("two").map(({ name }) => name), ["cct_check_messages", "cct"]);
  await cct("send", { to: "ann", message: "x" });
  assert.deepEqual(last(broker, "/message/send"), { to: "ann", body: "x" });
  assert.match(await call("cct_send_message", { to: "ann", message: "x" }), /Unknown tool/);
});
