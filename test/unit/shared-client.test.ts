import { after, afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createTcpServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

for (const name of Object.keys(process.env)) if (name.startsWith("CCT_")) delete process.env[name];
const dir = mkdtempSync(join(tmpdir(), "cct-client-"));
process.env.CCT_DIR = dir;
process.env.HOME = dir;
const { BrokerClient, BrokerUnreachable, retryDelay } = await import("../../shared/client.ts");
const { VERSION } = await import("../../shared/version.ts");
after(() => rmSync(dir, { recursive: true, force: true }));

const PORT = 18_650, DEAD_PORT = 18_651;
const URL_ = `http://127.0.0.1:${PORT}`;
const LOCAL = "a".repeat(64);
const write = (name: string, value: unknown) => writeFileSync(join(dir, name), typeof value === "string" ? value : JSON.stringify(value));
const localBroker = (over: object = {}) => {
  write("broker.json", { pid: process.pid, port: PORT, ...over });
  write("token", `${LOCAL}\n`);
};
const client = (url = URL_, remote = false) => new BrokerClient({ url, port: PORT, remote });
const me = { peer_id: "624a308b", peer_secret: "s" };
const wait = { ...me, pid: 1, pid_start: "x" };

interface Seen { method: string; path: string; headers: IncomingMessage["headers"]; body: any; socket: Socket }
let server: Server, seen: Seen[];
/** What the stub broker does with a request; without an answer the request stays open. */
let handle: (request: Seen, res: ServerResponse, n: number) => void;
const answer = (res: ServerResponse, value: unknown, status = 200) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(typeof value === "string" ? value : JSON.stringify(value));
};
const good = { ok: true, data: { status: "ok", peers: 1, pools: 0 } };
const token = (request: Seen) => request.headers.authorization?.replace("Bearer ", "") ?? "";

beforeEach(async () => {
  for (const name of ["config.json", "broker.json", "token"]) rmSync(join(dir, name), { force: true });
  seen = [];
  handle = (_, res) => answer(res, good);
  server = createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => { text += chunk; });
    req.on("end", () => {
      const request = { method: req.method!, path: req.url!, headers: req.headers, body: text && JSON.parse(text), socket: req.socket };
      seen.push(request);
      handle(request, res, seen.length);
    });
  });
  await new Promise<void>((resolve) => server.listen(PORT, "127.0.0.1", resolve));
});
afterEach(async () => {
  delete process.env.CCT_TOKEN;
  mock.timers.reset();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const unreachable = async (call: Promise<unknown>): Promise<InstanceType<typeof BrokerUnreachable>> => {
  const error = await call.then(() => null, (reason) => reason);
  assert.ok(error instanceof BrokerUnreachable, String(error));
  return error;
};

test("every request carries the versions, and only a POST has a body", async () => {
  assert.deepEqual(await client().get("/health"), good);
  await client(`${URL_}/cct`).post("/peer/list", me);
  assert.deepEqual(seen.map((r) => [r.method, r.path, r.body]), [["GET", "/health", ""], ["POST", "/cct/peer/list", me]]);
  for (const { headers } of seen) {
    assert.equal(headers["x-cct-version"], VERSION);
    assert.equal(headers["x-cct-protocol"], "2");
    assert.equal(headers.authorization, undefined);
    for (const name of ["origin", "sec-fetch-site"]) assert.equal(headers[name], undefined);
  }
  assert.equal(seen[0].headers["content-type"], undefined);
  assert.equal(seen[1].headers["content-type"], "application/json");
});

test("order of the tokens: CCT_TOKEN, config.json, local token file", async () => {
  localBroker();
  const sent = async () => { await client().get("/health"); return token(seen.at(-1)!); };
  assert.equal(await sent(), LOCAL);
  write("config.json", { token: "configured" });
  assert.equal(await sent(), "configured");
  process.env.CCT_TOKEN = "environment";
  assert.equal(await sent(), "environment");
});

test("the local token goes only to the living broker of this machine", async () => {
  const sent = async (broker = client()) => { await broker.get("/health"); return token(seen.at(-1)!); };
  localBroker();
  assert.equal(await sent(client(URL_, true)), "", "remote");
  localBroker({ port: PORT + 1 });
  assert.equal(await sent(), "", "another port: a tunnel");
  localBroker({ pid: 2 ** 22 + 1 });
  assert.equal(await sent(), "", "dead broker");
  localBroker({ pid: 0 });
  assert.equal(await sent(), "", "no PID");

  const broker = client();
  localBroker();
  assert.equal(await sent(broker), LOCAL, "found once the broker runs");
  rmSync(join(dir, "broker.json"));
  assert.equal(await sent(broker), "", "not kept after the broker is gone");
});

test("after a 401 the client reads the tokens again and keeps the one that works", async () => {
  const accept = (good_: string) => {
    seen = [];
    handle = (request, res) => token(request) === good_ ? answer(res, good) : answer(res, { ok: false, error: "unauthorized" }, 401);
  };
  process.env.CCT_TOKEN = "leftover";
  const broker = client();
  localBroker();
  accept(LOCAL);
  assert.equal((await broker.get("/health")).ok, true);
  assert.equal((await broker.get("/health")).ok, true);
  assert.deepEqual(seen.map(token), ["leftover", LOCAL, LOCAL]);
  rmSync(join(dir, "broker.json"));
  await broker.get("/health");
  assert.equal(token(seen.at(-1)!), "", "the local token is not kept after the broker is gone");
  localBroker();

  write("config.json", { token: "new", lan_token: "lan" });
  accept("new");
  await broker.get("/health");
  await broker.get("/health");
  assert.deepEqual(seen.map(token), [LOCAL, "new", "new"]);

  accept("lan");
  await broker.get("/health");
  assert.deepEqual(seen.map(token), ["new", LOCAL, "lan"]);

  accept("nothing");
  assert.deepEqual(await broker.get("/health"), { ok: false, error: "unauthorized", code: "unauthorized" });
});

test("a send that arrives while the broker starts finds the token that is written a moment later", async () => {
  write("broker.json", { pid: 4_194_000, port: PORT });   // of the broker that has just died
  handle = (request, res, n) => {
    if (n === 1) localBroker();
    if (token(request) === LOCAL) answer(res, good); else answer(res, { ok: false, error: "unauthorized" }, 401);
  };
  assert.equal((await client().send({ ...me, to: "ann", body: "hi" } as any)).ok, true);
  assert.equal(seen[0].body.client_key, seen[1].body.client_key);
});

test("a 401 from another machine gets neither the local nor the LAN token", async () => {
  write("config.json", { token: "wrong", lan_token: "lan" });
  handle = (_, res) => answer(res, { ok: false, error: "unauthorized" }, 401);
  localBroker();
  await client(URL_, true).get("/health");
  rmSync(join(dir, "broker.json"));
  await client().get("/health");
  assert.deepEqual(seen.map(token), ["wrong", "wrong"]);
});

test("a refusal is an answer; old brokers get the codes that clients react to", async () => {
  const table: [number, object, string | undefined][] = [
    [200, { error: "peer not found" }, "peer_not_found"],
    [200, { error: "peer not found or not active" }, "peer_not_found"],
    [200, { error: "invalid peer_secret" }, "bad_secret"],
    [200, { error: "target peer not found or not active" }, undefined],
    [401, { error: "unauthorized — set CCT_TOKEN" }, "unauthorized"],
    [404, { error: "not found" }, "not_found"],
    [500, { error: "database or disk is full" }, "internal"],
    [429, { error: "too many open waits for this peer", code: "too_many_waits" }, "too_many_waits"],
    [200, { error: 'No open pool is named "peer not found".', code: "pool_not_found" }, "pool_not_found"],
  ];
  for (const [status, value, code] of table) {
    handle = (_, res) => answer(res, { ok: false, ...value }, status);
    const result = await client().post("/peer/list", me);
    assert.equal(!result.ok && result.code, code, JSON.stringify(value));
  }
});

test("an answer that no broker gives means that the broker is away", async () => {
  for (const [status, text] of [[502, '{"ok":true,"data":{}}'], [503, "{}"], [504, "<html>"], [200, "<html>"], [200, "null"], [200, '{"status":"ok"}'], [404, ""]] as const) {
    handle = (_, res) => answer(res, text, status);
    const error = await unreachable(client().get("/health"));
    assert.deepEqual([error.status, error.refused, error.written], [status, false, true], text);
  }
});

test("nothing listens: refused, and certainly not written", async () => {
  const error = await unreachable(client(`http://127.0.0.1:${DEAD_PORT}`).get("/health"));
  assert.deepEqual([error.refused, error.written, error.status], [true, false, undefined]);
  assert.equal((await unreachable(client(`http://localhost:${DEAD_PORT}`).get("/health"))).refused, true, "also if the name has two addresses");
  for (const url of ["http://::1", "http://"]) assert.equal((await unreachable(client(url).get("/health"))).written, false);
});

test("a reused connection that breaks is replaced once, a new one is not", async () => {
  const broker = client();
  await broker.get("/health");
  await new Promise((resolve) => setImmediate(resolve));
  handle = (request, res, n) => { if (n === 2) request.socket.destroy(); else answer(res, good); };
  assert.equal((await broker.get("/health")).ok, true);
  assert.equal(seen.length, 3);
  assert.equal(seen[1].socket, seen[0].socket, "the second request used the first connection");
  assert.notEqual(seen[2].socket, seen[1].socket);

  handle = (request) => request.socket.destroy();
  seen = [];
  const error = await unreachable(client().get("/health"));
  assert.deepEqual([seen.length, error.written, error.refused], [1, true, false]);
});

test("the repeat does not try the other idle connections", async () => {
  const broker = client();
  await Promise.all([broker.get("/health"), broker.get("/health")]);
  await new Promise((resolve) => setImmediate(resolve));
  const idle = new Set(seen.map((r) => r.socket));
  assert.equal(idle.size, 2);
  handle = (request, res) => { if (idle.has(request.socket)) request.socket.destroy(); else answer(res, good); };
  assert.equal((await broker.get("/health")).ok, true);
  assert.equal(seen.length, 4);
});

test("a broken repeat is not repeated again", async () => {
  const broker = client();
  await broker.get("/health");
  await new Promise((resolve) => setImmediate(resolve));
  handle = (request) => request.socket.destroy();
  await unreachable(broker.get("/health"));
  assert.equal(seen.length, 3);
});

test("a broker that dies during a call may have got the request, although the repeat is refused", async () => {
  const broker = client();
  await broker.get("/health");
  await new Promise((resolve) => setImmediate(resolve));
  handle = (request) => { server.close(); request.socket.destroy(); };
  const error = await unreachable(broker.get("/health"));
  assert.deepEqual([error.refused, error.written], [true, true]);
});

test("an answer that breaks off is no answer", async () => {
  handle = (_, res) => { res.writeHead(200, { "Content-Length": 100 }); res.write('{"ok":'); setImmediate(() => res.destroy()); };
  const error = await unreachable(client().get("/health"));
  assert.equal(error.written, true);
  assert.equal(seen.length, 1);
});

test("time limits: 5 s and 65 s, on another machine 10 s and 40 s", async () => {
  handle = () => {};
  for (const [remote, call, hold] of [[false, 5_000, 65_000], [true, 10_000, 40_000]] as const) {
    for (const [limit, start] of [[call, () => client(URL_, remote).get("/health")], [hold, () => client(URL_, remote).post("/message/wait", wait)]] as const) {
      mock.timers.enable({ apis: ["setTimeout"] });
      let done = false;
      const n = seen.length, pending = start();
      pending.catch(() => {}).finally(() => { done = true; });
      while (seen.length === n) await new Promise((resolve) => setImmediate(resolve));
      mock.timers.tick(limit - 1);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(done, false, `${limit} ms are not over`);
      mock.timers.tick(1);
      const error = await unreachable(pending);
      assert.match(error.message, new RegExp(`within ${limit} ms`));
      assert.deepEqual([error.written, error.refused], [true, false]);
      mock.timers.reset();
    }
  }
  assert.match((await unreachable(client().get("/health", { timeoutMs: 20 }))).message, /within 20 ms/);
});

test("a wait names its hold time and can be aborted", async () => {
  handle = () => {};
  const closed: Promise<void>[] = [];
  for (const [remote, timeout] of [[false, 50_000], [true, 25_000]] as const) {
    const stop = new AbortController();
    const pending = client(URL_, remote).post("/message/wait", { ...wait, cursor: "1.0.0.0" }, { signal: stop.signal });
    while (!seen.length) await new Promise((resolve) => setImmediate(resolve));
    const { body, socket } = seen.pop()!;
    assert.deepEqual(body, { timeout_ms: timeout, ...wait, cursor: "1.0.0.0" });
    closed.push(new Promise((resolve) => socket.once("close", () => resolve())));
    const reason = new Error("another state");
    stop.abort(reason);
    await assert.rejects(pending, reason);
    await assert.rejects(client().get("/health", { signal: stop.signal }), reason);
  }
  await Promise.all(closed);
  assert.equal(seen.length, 0, "an aborted signal starts no request");
  const own = client().post("/message/wait", { ...wait, timeout_ms: 0 }, { timeoutMs: 50 });
  await unreachable(own);
  assert.equal(seen[0].body.timeout_ms, 0);
});

test("a send whose answer was lost is repeated with the same key", async () => {
  const sent = { message_id: 1, pool: null, urgency: "now", recipients: [], duplicate: true };
  handle = (request, res, n) => { if (n < 3) request.socket.destroy(); else answer(res, { ok: true, data: sent }); };
  assert.deepEqual(await client().send({ ...me, to: "lead", body: "x" }), { ok: true, data: sent });
  assert.equal(seen.length, 3);
  assert.match(seen[0].body.client_key, /^[0-9a-f-]{36}$/);
  assert.equal(new Set(seen.map((r) => r.body.client_key)).size, 1);
  await client().send({ ...me, to: "lead", body: "x" });
  assert.notEqual(seen[3].body.client_key, seen[0].body.client_key);
});

test("an aborted send is not repeated", async () => {
  const stop = new AbortController(), reason = new Error("the session ends");
  handle = (request) => { request.socket.destroy(); setImmediate(() => stop.abort(reason)); };
  await assert.rejects(client().send({ ...me, to: "lead", body: "x" }, { signal: stop.signal }), reason);
  assert.equal(seen.length, 1);
});

test("a send that never reached the broker is not repeated", async () => {
  const error = await unreachable(client(`http://127.0.0.1:${DEAD_PORT}`).send({ ...me, to: "lead", body: "x" }));
  assert.equal(error.written, false);
});

test("a send gives up after 10 s and says that it may have been written", async () => {
  handle = (request) => request.socket.destroy();
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let over = false;
  const pending = unreachable(client().send({ ...me, to: "lead", body: "x" })).finally(() => { over = true; });
  const start = Date.now();
  while (!over) { mock.timers.tick(50); await new Promise((resolve) => setImmediate(resolve)); }
  assert.equal((await pending).written, true);
  assert.ok(seen.length >= 5 && seen.length <= 8, `${seen.length} tries`);
  assert.ok(Date.now() - start < 12_000);
});

test("https addresses use https", async () => {
  const tcp = createTcpServer((socket) => { socket.on("error", () => {}); socket.once("data", (data) => { first = data[0]; socket.destroy(); }); });
  let first = 0;
  await new Promise<void>((resolve) => tcp.listen(DEAD_PORT, "127.0.0.1", resolve));
  assert.equal((await unreachable(client(`https://127.0.0.1:${DEAD_PORT}`).get("/health"))).written, true);
  assert.equal(first, 0x16, "a TLS handshake");
  await new Promise((resolve) => tcp.close(resolve));
});

test("pause between tries: 250 ms, doubling to 5 s, with 20 % jitter", () => {
  for (const [attempt, middle] of [[0, 250], [1, 500], [4, 4_000], [5, 5_000], [60, 5_000]]) {
    for (let i = 0; i < 50; i++) {
      const pause = retryDelay(attempt);
      assert.ok(pause >= middle * 0.8 && pause <= middle * 1.2, `${attempt}: ${pause}`);
    }
  }
});
