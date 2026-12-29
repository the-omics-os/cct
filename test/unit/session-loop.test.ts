// The wait loop (session/loop.ts): how it survives a broker that is away, broken or old, and what it writes after each answer.
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { FakeBroker, dir, file, runtime, session, settle, until, write } from "./session-helpers.ts";
const { BrokerClient } = await import("../../shared/client.ts");
const { SessionFiles } = await import("../../session/files.ts");
const { Loop } = await import("../../session/loop.ts");

const never = new AbortController().signal;
const host = String(process.ppid);
let open: { stop(): Promise<void> }[] = [];
async function start(broker = new FakeBroker(), adapter = runtime(), run = true) {
  const self = await session(broker, adapter, run);
  open.push(self);
  return { broker, self, loop: self.loop, adapter };
}
afterEach(async () => { mock.timers.reset(); for (const each of open) await each.stop(); open = []; });

test("no file in session/ knows an agent program by name", () => {
  for (const name of readdirSync(join(import.meta.dirname, "../../session"))) {
    const code = readFileSync(join(import.meta.dirname, "../../session", name), "utf8");
    assert.doesNotMatch(code, /["'`](claude|codex|os|grok)["'`]/, name);
  }
});

test("the first state file exists before the registration, and changes at each message", async () => {
  const { broker, self } = await start(new FakeBroker(), runtime({ now: null, can: "0" }), false);
  assert.equal(self.state.join("|"), "1|claude|-|0|0|0|0||0|0");
  void self.loop.run();
  await settle();
  assert.deepEqual(broker.paths("/register"), [], "not before the conversation is known");
  self.adapter.now = { id: "one", cleared: false };
  await until("registered", () => broker.waiting);
  assert.equal(self.state.join("|"), "1|claude|peer0001|0|0|0|0||0|0");
  broker.message(self.id!, { urgency: "next" });
  await until("announced", () => self.state[3] === "1");
  assert.equal(self.state.join("|"), "1|claude|peer0001|1|1|0|0|DM:1|0|0", "`next` starts nobody");
  broker.message(self.id!);
  await until("announced", () => self.state[3] === "2");
  assert.equal(self.state.join("|"), "1|claude|peer0001|2|2|2|0|DM:2|0|0");
  broker.message(self.id!, { msg_type: "system" });
  await settle();
  assert.equal(self.state.join("|"), "1|claude|peer0001|2|2|2|0|DM:2|0|0", "a notice announces nothing");
});

test(".told goes when an older message comes back, and only then", async () => {
  const broker = new FakeBroker();
  broker.keys.set("one", "peer0001");
  broker.message("peer0001", { message_id: 5 });
  write(`${host}.told`, "9");
  const { self } = await start(broker);
  assert.equal(file(`${host}.told`), "9", "the first answer is not compared");
  broker.message(self.id!, { message_id: 12 });
  await until("announced", () => self.state[3] === "12");
  assert.equal(file(`${host}.told`), "9", "a newer one is announced anyway");
  broker.message(self.id!, { message_id: 7 });
  await until("gone", () => file(`${host}.told`) === "none");
});

test("a change of wake asks again with the same cursor", async () => {
  const { broker, loop, adapter } = await start();
  const before = broker.paths("/message/wait").at(-1);
  assert.equal(before.wakes, true);
  adapter.can = "-";
  loop.look();
  await until("asked again", () => broker.paths("/message/wait").at(-1) !== before && broker.waiting);
  const after = broker.paths("/message/wait").at(-1);
  assert.deepEqual([after.wakes, after.cursor], [false, before.cursor]);
  loop.look();
  await settle();
  assert.equal(broker.paths("/message/wait").at(-1), after, "nothing changed");
});

test("a broker that no longer knows the session: registered again with the same key, same identity", async () => {
  const { broker, self } = await start();
  const answers = [{ ok: false, error: "peer not found or not active" }, { ok: false, error: "invalid peer_secret", code: "bad_secret" }];
  for (const answer of answers) {
    const count = broker.paths("/register").length;
    broker.faults.set("/message/wait", () => { broker.faults.clear(); return answer; });
    broker.change();
    await until("registered again", () => broker.paths("/register").length > count);
    await until("waits again", () => broker.waiting);
    assert.equal(broker.paths("/register").at(-1).session_key, "one");
    assert.equal(self.id, "peer0001");
  }
  broker.faults.set("/message/send", () => { broker.faults.clear(); return { ok: false, error: "peer not found" }; });
  const count = broker.paths("/register").length;
  assert.equal((await self.loop.call("/message/send", { to: "x", body: "y" })).ok, true, "a call is repeated once");
  assert.equal(broker.paths("/register").length, count + 1);
  broker.faults.set("/message/send", () => ({ ok: false, error: `no peer has the name or ID "x"`, code: "peer_not_found" }));
  assert.equal((await self.loop.call("/message/send", { to: "x", body: "y" })).ok, false);
  assert.equal(broker.paths("/register").length, count + 1, "an address without a match is not the session itself");
});

test("away: calls fail at once, the state file keeps its content, and delivery resumes by itself", async () => {
  const { broker, self, loop } = await start();
  broker.message(self.id!);
  await until("announced", () => self.state[3] === "1");
  broker.faults.set("*", FakeBroker.unreachable({ refused: true, written: false }));
  broker.change();
  await until("away", () => loop.away);
  await assert.rejects(loop.call("/message/send", { to: "x", body: "y" }), /no broker/);
  assert.equal(self.state[3], "1");
  broker.faults.clear();
  broker.message(self.id!);
  await until("back", () => self.state[3] === "2", 8_000);
  assert.equal(loop.away, null);
});

test("an answer with an unknown error makes the loop pause, not spin", async () => {
  const { broker } = await start();
  broker.faults.set("/message/wait", () => ({ ok: false, error: "disk full", code: "internal" }));
  broker.change();
  const count = broker.paths("/message/wait").length;
  await new Promise((resolve) => setTimeout(resolve, 600));
  const more = broker.paths("/message/wait").length - count;
  assert.ok(more >= 1 && more <= 4, `${more} requests in 0.6 s`);
});

test("a broker that takes requests and gives no answer: a tool call ends after 10 s, however long that has lasted", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const { broker, self, loop } = await start(new FakeBroker(), runtime(), false);
  broker.faults.set("/register", async () => { await new Promise((resolve) => setTimeout(resolve, 10_000)); FakeBroker.unreachable()(); });
  const running = loop.run();
  const second = async () => { mock.timers.tick(1_000); await settle(); };
  for (let i = 0; i < 120; i++) { if (i % 5 === 0) loop.look(); await second(); }
  let error: any, seconds = 0;
  void loop.call("/message/send", { to: "x", body: "y" }).catch((reason) => { error = reason; });
  for (; !error && seconds < 60; seconds++) await second();
  assert.ok(seconds <= 11, `${seconds} s`);
  assert.deepEqual([error.name, error.written], ["BrokerUnreachable", false], "the message itself was not written");
  broker.faults.clear();
  for (let i = 0; i < 20; i++) await second();
  assert.equal(self.id, "peer0001");
  await self.stop();
  await running;
});

test("a broker that refuses the registration: a tool call says after 10 s what the broker said", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const { broker, self, loop } = await start(new FakeBroker(), runtime(), false);
  broker.faults.set("/register", async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
    return { ok: false, error: "unauthorized: this call needs the local token", code: "unauthorized" };
  });
  let error: any;
  void loop.ready().catch((reason) => { error = reason; });
  for (let i = 0; i < 110 && !error; i++) { mock.timers.tick(100); await settle(); }
  assert.match(String(error?.message), /^unauthorized/);
  broker.faults.clear();
  const again = loop.ready();
  for (let i = 0; i < 3; i++) { mock.timers.tick(100); await settle(); }
  assert.equal((await again).id, self.id);
});

test("too many waits: polls for 15 s, then waits again", async () => {
  const { broker, self, loop } = await start();
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  broker.faults.set("/message/wait", () => ({ ok: false, error: "too many waits", code: "too_many_waits" }));
  broker.faults.set("/message/unread-count", () => ({ ok: true, data: { total: 0, by_pool: [] } }));
  broker.faults.set("/message/peek", () => ({ ok: true, data: { messages: [] } }));
  broker.faults.set("/pool/list", () => ({ ok: true, data: [] }));
  broker.change();
  await until("polls", () => loop.polling);
  broker.faults.delete("/message/wait");
  for (let i = 0; i < 7; i++) { mock.timers.tick(2_000); await settle(); }
  assert.ok(loop.polling);
  assert.ok(broker.paths("/message/unread-count").length >= 6);
  mock.timers.tick(2_000);
  await until("waits", () => broker.waiting);
  assert.equal(loop.polling, null);
  broker.message(self.id!);
  await until("announced", () => self.state[3] === "1");
});

test("an adapter hears of one state at a time, the newest last", async () => {
  const heard: number[] = [];
  let running = 0, most = 0;
  const { broker, self, loop } = await start(new FakeBroker(), runtime({ async onState({ blockId }) {
    most = Math.max(most, ++running);
    await new Promise((resolve) => setTimeout(resolve, 20));
    running--;
    heard.push(blockId);
  } }));
  broker.message(self.id!);
  loop.look();
  broker.message(self.id!);
  loop.look();
  await until("heard", () => heard.at(-1) === 2);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual([most, heard.at(-1)], [1, 2]);
});

test("an adapter hears what a check has handed over also when the broker fails right after it", async () => {
  let handed: readonly number[] = [];
  const { broker, self, loop } = await start(new FakeBroker(), runtime({ onState(_state, link) { handed = link.handed; } }));
  const id = broker.message(self.id!);
  await until("announced", () => self.state[3] === "1");
  broker.faults.set("/message/wait", () => { throw new Error("away"); });
  assert.match(await loop.inbox.check(1, never), /text 1/);
  assert.deepEqual([...handed], [id]);
});

test("a pool of 0.2.x with a name that breaks the rule stands in the flag file with its ID", async () => {
  const { self } = await start();
  mkdirSync(join(dir, ".cct/flags"), { recursive: true });
  const entry = { pool_id: "0a1b2c3d", pool_name: 'a "quoted" \\ name', count: 1 };
  self.files.write({ id: self.id!, name: "x", secret: "s" } as any, { ...self.loop.state, unread: { total: 1, by_pool: [entry] } });
  const flag = readFileSync(join(dir, ".cct/flags", `${self.id}.unread`), "utf8");
  assert.match(flag, /^1\|0a1b2c3d:1\|/);
});

test("the host starts nothing after a stop, and the peer goes offline", async () => {
  const { broker, self } = await start();
  await self.stop();
  assert.equal(file(`${host}.${process.pid}.state`), "none");
  assert.deepEqual([...broker.online], []);
  const { pid, pid_start } = broker.paths("/unregister")[0];
  assert.deepEqual([pid, typeof pid_start], [process.pid, "string"]);
});

// --- With the real client ---

/** A server between the session and the broker in memory, which can give any answer. */
async function proxy(broker: FakeBroker) {
  let fault: ((res: ServerResponse) => void) | undefined, server: Server;
  const port = Number(process.env.CCT_TEST_PORT ?? 18_949);
  const listen = async () => {
    server = createServer((req, res) => {
      let text = "";
      req.on("data", (chunk) => { text += chunk; });
      req.on("end", async () => {
        if (fault) return fault(res);
        const gone = new AbortController();
        res.on("close", () => gone.abort());
        try {
          const { cursor, ...body } = text ? JSON.parse(text) : {} as any;
          res.end(JSON.stringify(await broker.post(req.url!, { ...body, ...cursor === undefined ? {} : { cursor } }, { signal: gone.signal })));
        } catch {}
      });
    });
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  };
  const close = () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  await listen();
  return { port, listen, close, set: (next?: typeof fault) => { fault = next; server.closeAllConnections(); } };
}

test("502, 504, HTML, an empty body, a cut connection and no broker at all: the loop goes on afterwards", async () => {
  const broker = new FakeBroker(), web = await proxy(broker);
  const adapter = runtime(), files = new SessionFiles(adapter);
  const loop = new Loop(new BrokerClient({ url: `http://127.0.0.1:${web.port}`, port: web.port, remote: true }), adapter, files), running = loop.run();
  const state = () => file(`${host}.${process.pid}.state`).split("|")[3];
  try {
    await until("waits", () => broker.waiting);
    const answers: Record<string, (res: ServerResponse) => void> = {
      502: (res) => { res.writeHead(502, { "Content-Type": "text/html" }); res.end("<html>Bad Gateway</html>"); },
      504: (res) => { res.writeHead(504); res.end(); },
      HTML: (res) => { res.writeHead(200); res.end("<html>Sign in</html>"); },
      empty: (res) => { res.writeHead(200); res.end(); },
      cut: (res) => { res.destroy(); },
    };
    let id = 0;
    for (const [name, answer] of Object.entries(answers)) {
      web.set(answer);
      await until(`${name}: away`, () => loop.away);
      broker.message(loop.identity.me!.id);
      web.set();
      await until(`${name}: back`, () => state() === String(++id) || !id--, 8_000);
    }
    await web.close();
    await until("away", () => loop.away);
    broker.message(loop.identity.me!.id);
    await web.listen();
    await until("back", () => state() === "6", 8_000);
    assert.equal(broker.paths("/register").length, 1, "the identity is kept");
  } finally {
    await loop.stop();
    await running;
    await web.close();
  }
});

test("a session keeps running in a folder that is not writable", async () => {
  const { chmodSync } = await import("node:fs");
  const { broker, self } = await start();
  chmodSync(join(dir, ".cct/sessions"), 0o500);
  try {
    broker.message(self.id!);
    await settle();
    assert.equal(self.state[3], "0");
    assert.match(await self.loop.inbox.check(1, never), /text 1/, "a check needs no file");
  } finally { chmodSync(join(dir, ".cct/sessions"), 0o700); }
  broker.message(self.id!);
  await until("written again", () => self.state[3] === "2");
});
