// What the broker, as the real program, lets in: web pages, foreign names, wrong tokens and secrets, large bodies, and who can read its files.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { REPO } from "../harness/env.ts";
import { request } from "../harness/http.ts";
import { sandbox } from "../harness/sandbox.ts";
import { exportRef } from "../harness/versions.ts";

const { routes } = await import("../../broker/main.ts");
const calls = Object.entries(routes).filter(([, route]) => route !== "gone").map(([key]) => key.split(" ") as [string, string]);
const JSON_TYPE = { "Content-Type": "application/json" };

/** Two brokers: one with a new database, one whose database an old broker made and in which an old session has mail. */
async function start(old: boolean) {
  const box = await sandbox();
  if (old) {
    await box.startBroker({ repo: exportRef("v0.2.10") });
    const { data } = await box.post("/register", { pid: process.pid, pid_start: "x", cwd: "/", name: "before", session_key: "before" }, { old: true });
    await box.stopBroker("SIGKILL");
    check("the old broker left its data", !!data.id);
  }
  await box.startBroker({ repo: REPO });
  const token = { Authorization: `Bearer ${box.token}` };
  const raw = (method: string, path: string, headers: Record<string, string>, body?: string) => request(box.url + path, { method, headers, body: body ?? (method === "POST" ? "{}" : undefined) });
  const peers = async () => (await box.post("/peer/list", { peer_id: "cli" })).data.peers.length as number;
  return { box, token, raw, peers };
}

for (const old of [false, true]) {
  const name = old ? "upgraded database" : "new database";
  console.log(`--- ${name}`);
  const { box, token, raw, peers } = await start(old), registration = JSON.stringify({ pid: 1, pid_start: "x", cwd: "/", name: "evil" }), before = await peers();
  const refusedBy = async (headers: Record<string, string>, code: string) => {
    const passed: string[] = [];
    for (const [method, path] of [...calls, ["OPTIONS", "/register"], ["GET", "/nothing"]]) {
      const { status, json, text } = await raw(method, path, { ...JSON_TYPE, ...headers }, method === "POST" ? registration : undefined);
      if (status !== 403 || json?.code !== code || / at |node:/.test(text)) passed.push(`${method} ${path} ${status}`);
    }
    return passed.join() || true;
  };
  for (const header of [{ Origin: "http://evil.example" }, { Origin: "null" }, { "Sec-Fetch-Site": "cross-site" }, { "Sec-Fetch-Site": "same-origin" }, { "Sec-Fetch-Site": "none" }] as Record<string, string>[]) {
    for (const with_ of [{}, token]) check(`every call refuses ${JSON.stringify(header)}${with_ === token ? " with a token" : ""}`, await refusedBy({ ...header, ...with_ }, "origin") === true);
  }
  for (const host of ["evil.example", "127.0.0.1.evil.example", "my-mac.local", "192.168.1.20"]) check(`every call refuses the host ${host} without a token`, await refusedBy({ Host: host }, "host") === true);
  const bare = await new Promise<string>((ok) => {
    let text = "";
    const socket = net.connect(Number(box.env.CCT_PORT), "127.0.0.1", () => socket.write("GET /health HTTP/1.0\r\n\r\n"));
    socket.on("data", (data) => { text += data; }).on("close", () => ok(text));
  });
  check("and no host at all", / 403 /.test(bare), bare);
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) check(`the host ${host} is let in`, (await raw("GET", "/health", { Host: host })).status === 200);
  for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data"]) check(`a form or script without permission can send ${type} only: refused`, (await raw("POST", "/register", { ...token, "Content-Type": type }, registration)).status === 415);
  check("nothing of this was stored", await peers() === before);

  const open: string[] = [];
  for (const [method, path] of calls) {
    const { status } = await raw(method, path, JSON_TYPE);
    if (status !== 401) open.push(path);
    const wrong = await raw(method, path, { ...JSON_TYPE, Authorization: "Bearer 0000" });
    if (wrong.status !== status) open.push(`${path} with a wrong token: ${wrong.status}`);
  }
  // Each of them exists for running sessions, commands or services of 0.2.x. A new call has no reason to be here.
  const legacy = ["/health", "/heartbeat", "/list-peers", "/message/peek", "/message/read", "/message/send", "/message/send-cli", "/message/unread-count", "/pool/clear-idle", "/pool/create",
    "/pool/create-cli", "/pool/invite", "/pool/invite-cli", "/pool/join", "/pool/leave", "/pool/list", "/pool/propose-release", "/pool/release-status", "/pool/set-idle", "/pool/status",
    "/pool/update-metadata", "/pool/vote-release", "/register", "/service/heartbeat", "/service/register", "/services", "/set-summary", "/unregister"];
  check(old ? "without a token only the calls of 0.2.x answer" : "without a token only /health answers", open.sort().join() === (old ? legacy : ["/health"]).join(), open.join(" "));

  // Two peers, a pool, and a message for one of them.
  const register = async (key: string) => { const { data } = await box.post("/register", { pid: process.pid, pid_start: key, cwd: "/", session_key: key, name: key }); return { peer_id: data.id as string, peer_secret: data.secret as string }; };
  const a = await register("a"), b = await register("b"), c = await register("c");
  await box.post("/pool/create", { ...a, name: "team" });
  await box.post("/pool/join", { ...b, pool_name: "team" });
  const secret = "the text of a private message", sent = await box.post("/message/send", { ...a, to: b.peer_id, body: secret });
  const fields = { to: a.peer_id, to_peer_id: a.peer_id, target_peer_id: a.peer_id, peers: [a.peer_id], pool_name: "team", name: "other", body: "x", summary: "x", message_ids: [sent.data.message_id], pid: 1, pid_start: "x",
    session_key: "k", timeout_ms: 0, vote: "yes", runtime: "claude", cwd: "/", metadata: "{}", urgency: "now", id: "s", type: "t" };
  const answers = async (auth: object, headers: Record<string, string>) => {
    const fine: string[] = [];
    for (const [method, path] of calls) {
      if (method !== "POST" || path === "/register") continue;
      const { json, text } = await raw(method, path, { ...JSON_TYPE, ...headers }, JSON.stringify({ ...fields, ...auth }));
      if (text.includes(secret)) fine.push(`${path} gives away the message`);
      if (json?.ok || !["bad_secret", "unauthorized", "peer_not_found", "gone"].includes(json?.code)) fine.push(path);
    }
    return fine.sort().join(" ");
  };
  // These ask for no peer secret: lists, services, and what the command line may do. The log of all messages needs the token instead.
  const lists = "/list-peers /message/send-cli /message/unread-count /pool/create-cli /pool/invite-cli /pool/list /pool/release-status /pool/status /service/heartbeat /service/register";
  for (const [who, auth] of Object.entries({ "no secret": { peer_id: b.peer_id }, "a wrong secret": { ...b, peer_secret: "x" }, "the secret of another peer": { ...b, peer_secret: c.peer_secret } })) {
    const got = await answers(auth, old ? {} : token);
    check(`${who}: refused by every call of a peer`, got === (old ? lists : `/message/history ${lists}`.split(" ").sort().join(" ")), got);
  }
  check("`cli` without a token is nobody", !/\/message\/(inbox|history|send$)|\/pool\/(create|invite)(\s|$)/.test(await answers({ peer_id: "cli" }, {})));
  check("a rekey needs the secret", (await box.post("/peer/rekey", { ...b, peer_secret: "x", session_key: "stolen", runtime: "claude", pid: 1, pid_start: "b" })).code === "bad_secret");
  check("the message still waits for its recipient", (await box.post("/message/inbox", b)).data.messages.some((message: any) => message.body === secret));
  check("reading the messages of any peer without its secret is gone", (await raw("POST", "/message/poll", JSON_TYPE, JSON.stringify({ peer_id: b.peer_id }))).status === 410);

  const rss = () => Number(spawnSync("ps", ["-o", "rss=", "-p", String(box.brokerPid)], { encoding: "utf8" }).stdout) / 1024, memory = rss();
  for (const declared of [true, false]) {
    const status = await new Promise<number>((ok) => {
      const req = http.request(`${box.url}/register`, { method: "POST", agent: false, headers: { ...JSON_TYPE, ...token, ...declared ? { "Content-Length": 20_000_000 } : {} } }, (res) => { res.resume(); ok(res.statusCode!); }).on("error", () => ok(0));
      const piece = Buffer.alloc(100_000, "x");
      let left = 200;
      const more = () => { while (left-- > 0) if (!req.write(piece)) return void req.once("drain", more); req.end(); };
      more();
    });
    check(`20 MB, ${declared ? "declared" : "in pieces"}: 413`, status === 413, String(status));
  }
  check("the broker does not keep them, and goes on", rss() - memory < 50 && (await box.post("/heartbeat", { ...a, pid: process.pid, pid_start: "a" })).ok, `${memory} -> ${rss()} MB`);

  const mode = (path: string) => (statSync(path).mode & 0o777).toString(8), files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)]);
  const loose = files(box.dir).filter((path) => mode(path) !== "600");
  check("nobody else can read a file: token, database, WAL, log, backup", !loose.length && ["token", "cct.db", "cct.db-wal", "broker.log"].every((file) => existsSync(join(box.dir, file))) && existsSync(join(box.dir, "backups")) === old, loose.join());
  check("or open a folder", [box.dir, ...["pidmaps", "flags", ...old ? ["backups"] : []].map((dir) => join(box.dir, dir))].every((path) => mode(path) === "700"));
  const log = readFileSync(join(box.dir, "broker.log"), "utf8");
  check("the log has no token, no secret and no text", ![box.token, a.peer_secret, b.peer_secret, secret].some((text) => log.includes(text)));
  await box.close();
}

console.log("--- Open to a network");
{
  const box = await sandbox();
  const naked = await box.startBroker({ env: { CCT_HOST: "0.0.0.0" } }).then(() => "started", (error) => (error as Error).message);
  check("without a token it does not start", /exit 1/.test(naked) && /a network address needs a token/.test(naked) && !existsSync(join(box.dir, "cct.db")), naked);
  // Demanded on the loopback address too, so that this test opens nothing.
  writeFileSync(join(box.dir, "config.json"), JSON.stringify({ host: "127.0.0.1", lan_token: "lan-secret" }), { mode: 0o600 });
  await box.startBroker({ env: { CCT_HOST: "127.0.0.1" } });
  const without: string[] = [];
  for (const [method, path] of calls) {
    for (const headers of [{}, { Authorization: "Bearer wrong" }] as Record<string, string>[]) {
      const { status } = await request(box.url + path, { method, headers: { ...JSON_TYPE, ...headers }, body: method === "POST" ? "{}" : undefined });
      if (status !== 401) without.push(path);
    }
  }
  check("without or with a wrong token only /health answers", without.join() === "/health,/health", without.join());
  check("with it, or with the token of this machine, all do", (await box.post("/status", {}, { method: "GET", token: "lan-secret" })).ok && (await box.post("/status", {}, { method: "GET" })).ok);
  await box.close();
}
finish();
