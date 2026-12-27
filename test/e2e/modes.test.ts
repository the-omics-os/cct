// test: cases local; lan; remote; hold; cuts; commands
// One broker used in three ways: on this machine, with a token for other machines (LAN), and behind a proxy under a public name
// (remote). The same session talks, is stopped while it works and is woken while it is idle; then what differs between the three.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { type Claude, claude } from "../harness/claude-hooks.ts";
import { freePort, REPO, sleep, until } from "../harness/env.ts";
import { request } from "../harness/http.ts";
import { startProxy } from "../harness/proxy.ts";
import { type Agent, type Sandbox, sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";
import { cct, lanIp, newSession, same } from "../compat/helpers.ts";

const WHAT = process.argv[2] ?? "local", TOKEN = "broker-token-of-this-test", NAME = "cct.example.org";
const box = await sandbox();
const demand = { env: { CCT_TOKEN: TOKEN } };
const quick = { CCT_WAIT_TICK: "1", CCT_TEST_SETTLE_MS: "300" };

/** The environment of a session on another machine: its own folder, and only what `config.json` there says. */
function machine(box: Sandbox, name: string, config: object): Record<string, string> {
  const dir = join(box.root, name, ".cct");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "config.json"), JSON.stringify(config));
  return { CCT_DIR: dir };
}
const remoteMachine = (name: string, url: string, token = TOKEN): Record<string, string> => ({ ...machine(box, name, { remote: true, broker: url, ...token ? { token } : {} }), CCT_BROKER: url });

async function scenario(window: Claude, sender: Agent): Promise<void> {
  const agent = window.agent, woken: number[] = [];
  window.onWake = async () => { woken.push(...(await surface.check(agent)).tokens); };
  await surface.send(sender, agent.id, "tok-1-end");
  await window.prompt("work");
  check("a direct message", (await surface.check(agent)).tokens.includes(1));
  await surface.create(sender, "team");
  await surface.join(agent, "team");
  await surface.send(sender, "@team", "tok-2-end");
  check("a pool message", (await surface.check(agent)).tokens.includes(2));
  await sleep(500);
  check("a tool call passes without mail", !(await window.tool("Bash")).refused);
  await surface.send(sender, agent.id, "tok-3-end");
  const refused = await until("a refused call", async () => (await window.tool("Bash")).refused, 8_000).catch((error) => error.message);
  check("busy: a tool call is refused once", /^CCT: 1 unread message/.test(refused), refused);
  check("  and the message is read", (await window.tool("mcp__cct__cct_check_messages")).text!.includes("tok-3-end"));
  await sleep(1_000);
  const wait = (max: string) => agent.run(["/bin/sh", join(REPO, "bin/cct"), "wait", "--max", max], { env: { CCT_WAIT_TICK: "1" } }).done;
  same("cct wait without mail", (await wait("1")).code, 3);
  const waiting = wait("8");
  await surface.send(sender, agent.id, "tok-4-end");
  const got = await waiting;
  check("cct wait with mail", got.code === 0 && got.stdout.startsWith("New CCT mail"), `${got.code} ${got.stdout}${got.stderr}`);
  await surface.check(agent);
  await window.stop();
  await surface.send(sender, agent.id, "tok-5-end");
  await until("a wake", () => woken.includes(5), 10_000).catch(() => {});
  await window.settled();
  check("idle: a message starts one turn, which reads it", woken.join() === "5" && window.wakes.length === 1, `${woken} ${window.wakes.map((wake) => wake.line)}`);
}

const viaProxy = async (upstream = Number(box.env.CCT_PORT), o: { host?: string; idleMs?: number } = {}) => startProxy({ listen: await freePort(), upstream, ...o });
const post = (url: string, path: string, headers: Record<string, string> = {}, body: object = {}) =>
  request(url + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), ms: 5_000 });
const bearer = { Authorization: `Bearer ${TOKEN}` };

if (WHAT === "local") {
  await box.startBroker();
  await scenario(await claude(box, "window", { env: quick }), await box.agent("sender", { env: quick }));
}

if (WHAT === "lan") {
  const ip = lanIp() ?? "127.0.0.1";
  await box.startBroker({ env: { CCT_TOKEN: TOKEN, CCT_HOST: ip === "127.0.0.1" ? ip : "0.0.0.0" } });
  const on = (name: string) => ({ ...quick, ...machine(box, name, { token: TOKEN }), CCT_BROKER: `http://${ip}:${box.env.CCT_PORT}` });
  await scenario(await claude(box, "window", { env: on("one") }), await box.agent("sender", { env: on("two") }));
  same("without the token nothing works", (await post(`http://${ip}:${box.env.CCT_PORT}`, "/list-peers")).status, 401);
}

if (WHAT === "remote") {
  await box.startBroker(demand);
  const proxy = await viaProxy(undefined, { host: NAME });
  await scenario(await claude(box, "window", { env: { ...quick, ...remoteMachine("one", proxy.url) } }), await box.agent("sender", { env: { ...quick, ...remoteMachine("two", proxy.url) } }));
  check("the sessions held their waits through the proxy", proxy.log.some((entry) => entry.path === "/message/wait" && entry.status === 200));

  console.log("--- The public name");
  same("/health answers for it without a token", (await request(`${proxy.url}/health`, { method: "GET" })).status, 200);
  same("every other call needs the token", `${(await post(proxy.url, "/list-peers")).status} ${(await post(proxy.url, "/register")).status} ${(await post(proxy.url, "/list-peers", bearer)).status}`, "401 401 200");

  console.log("--- Processes on other machines");
  const one = await newSession(box, "far-a", { host_pid: 999_983, host_pid_start: "x" }, { token: TOKEN });
  const two = await newSession(box, "far-b", { pid: 999_983, host_pid: 999_983, host_pid_start: "x", runtime: "codex" }, { token: TOKEN });
  const three = await newSession(box, "far-c", { host_pid: 999_983, host_pid_start: "x", runtime: "codex" }, { token: TOKEN });
  const listed = (await box.post("/peer/list", { peer_id: "cli" }, { token: TOKEN })).data.peers.filter((peer: any) => peer.state === "online").map((peer: any) => peer.id);
  check("a dead or a shared process number ends nobody", [one, two, three].every((session) => listed.includes(session.id)), listed.join());
  await proxy.close();

  console.log("--- Without a broker token");
  await box.stopBroker();
  const open = await sandbox();
  await open.startBroker();
  const second = await viaProxy(Number(open.env.CCT_PORT), { host: NAME });
  same("only loopback names pass", `${(await request(`${second.url}/health`, { method: "GET" })).json.code} ${(await request(`${open.url}/health`, { method: "GET" })).status}`, "host 200");
  // A remote client that has this machine's token file and broker.json must not send that token anywhere.
  second.settings.host = undefined;
  const env = remoteMachine("three", second.url, "");
  copyFileSync(join(open.dir, "token"), join(env.CCT_DIR, "token"));
  writeFileSync(join(env.CCT_DIR, "broker.json"), JSON.stringify({ pid: process.pid, port: Number(new URL(second.url).port) }));
  const stranger = await box.agent("stranger", { env, identify: false });
  const text = await stranger.tool("cct", { action: "status" });
  check("a remote client never sends its local token file", /unauthorized/i.test(text) && second.log.some((entry) => entry.status === 401) && !second.log.some((entry) => entry.path === "/register" && entry.status === 200), `${text} ${JSON.stringify(second.log.slice(0, 5))}`);
  await stranger.stop();
  await second.close();
  await open.close();
}

if (WHAT === "hold") {
  await box.startBroker(demand);
  const near = await viaProxy(), far = await viaProxy(undefined, { host: NAME });
  await box.agent("near", { env: { CCT_BROKER: near.url, CCT_TOKEN: TOKEN } });
  await box.agent("far", { env: remoteMachine("far", far.url) });
  const held = (proxy: typeof near) => Math.max(0, ...proxy.log.filter((entry) => entry.path === "/message/wait" && entry.status === 200).map((entry) => entry.ms));
  await until("both holds end", () => held(near) > 45_000 && held(far) > 20_000, 53_000).catch(() => {});
  check("a wait is held 50 s for a local client", Math.abs(held(near) - 50_000) < 2_000, `${held(near)} ms`);
  check("and 25 s for a remote one", Math.abs(held(far) - 25_000) < 2_000, `${held(far)} ms`);
  await near.close();
  await far.close();
}

if (WHAT === "cuts") {
  await box.startBroker(demand);
  const proxy = await viaProxy(undefined, { idleMs: 1_500 });
  const window = await claude(box, "window", { env: { ...quick, CCT_BROKER: proxy.url, CCT_TOKEN: TOKEN } });
  const sender = await box.agent("sender", { env: { ...quick, CCT_TOKEN: TOKEN } });
  const woken: number[] = [];
  window.onWake = async () => { woken.push(...(await surface.check(window.agent)).tokens); };
  await window.prompt("work");
  await window.stop();
  const wake = async (token: number, when: string) => {
    await surface.send(sender, window.agent.id, `tok-${token}-end`);
    await until("a wake", () => woken.includes(token), 15_000).catch(() => {});
    await window.settled();
    check(`${when}: one wake, the message once`, woken.filter((got) => got === token).length === 1, `${woken} ${proxy.log.slice(-6).map((entry) => `${entry.path} ${entry.status}`)}`);
  };
  await sleep(4_000);
  check("waits are cut below their hold time", proxy.log.filter((entry) => entry.path === "/message/wait" && entry.status === 0).length >= 1);
  await wake(1, "cut idle requests");
  proxy.settings.idleAnswer = 504;
  await sleep(4_000);
  await wake(2, "504");
  check("  the proxy did answer 504", proxy.log.some((entry) => entry.status === 504));
  /** Puts another server between proxy and broker. Returns what takes it away again. */
  const between = async (answer: http.RequestListener) => {
    const server = http.createServer(answer), port = await freePort(), broker = proxy.settings.upstream;
    await new Promise<void>((ok) => server.listen(port, "127.0.0.1", ok));
    proxy.settings.upstream = port;
    return () => { proxy.settings.upstream = broker; server.close(); };
  };
  const recovered = await between((_request, answer) => { answer.writeHead(503).end(); });
  await until("503", () => proxy.log.some((entry) => entry.status === 503), 8_000);
  await sleep(2_000);
  recovered();
  await wake(3, "503");
  const asked = proxy.log.filter((entry) => entry.status === 503).length;
  check("  asked again with growing pauses, not in a loop", asked >= 2 && asked <= 8, `${asked}`);
  await box.stopBroker();
  await sleep(3_000);
  check("the proxy answered 502 while the broker was away", proxy.log.some((entry) => entry.status === 502));
  await box.startBroker(demand);
  await wake(4, "after a restart of the broker");
  same("no wake twice and none too many", window.wakes.length, 4);

  console.log("--- A reused connection that is dropped before the answer");
  proxy.settings.idleMs = 60_000;
  await window.prompt("work");
  const tokens: number[] = [];
  const dropped = () => proxy.log.some((entry) => entry.path === "/message/send" && entry.status === 0);
  for (let token = 10; token < 16 && !dropped(); token++) {
    proxy.settings.dropReused = 1;
    tokens.push(token);
    const sent = await surface.send(window.agent, sender.id, `tok-${token}-end`);
    check(`send ${token} succeeds`, sent.ok, sent.text);
  }
  proxy.settings.dropReused = 0;
  check("a send was dropped unanswered", dropped(), JSON.stringify(proxy.log.slice(-10)));
  const got = (await surface.check(sender)).tokens;
  same("each message arrives once", got.join(), tokens.join());
  let lost = 0;   // The broker stores the message, but its first answer never gets back.
  const repaired = await between((request, answer) => {
    request.pipe(http.request({ host: "127.0.0.1", port: box.env.CCT_PORT, method: request.method, path: request.url, headers: request.headers, agent: false }, (reply) => {
      if (request.url === "/message/send" && !lost++) reply.resume().on("end", () => request.socket.destroy());
      else reply.pipe(answer.writeHead(reply.statusCode!, reply.headers));
    // A wait that still goes through here when the broker ends.
    }).on("error", () => answer.destroy()));
  });
  const again = await surface.send(window.agent, sender.id, "tok-20-end");
  repaired();
  check("a send whose answer is lost is repeated and succeeds", again.ok && lost === 2, `${lost} ${again.text}`);
  same("  and is stored once", (await surface.check(sender)).tokens.join(), "20");
  const reply = await new Promise<http.IncomingMessage>((ok) => http.get(`${box.url}/health`, { agent: new http.Agent({ keepAlive: true }) }, ok));
  reply.resume();
  check("the broker keeps idle connections at least 65 s", Number(/timeout=(\d+)/.exec(String(reply.headers["keep-alive"]))?.[1]) >= 65, String(reply.headers["keep-alive"]));
  reply.socket.destroy();
  await proxy.close();
}

if (WHAT === "commands") {
  const state = async () => (await request(`${box.url}/health`, { method: "GET" }).catch(() => undefined))?.json.data.auth;
  const stored = () => { const config = JSON.parse(readFileSync(join(box.dir, "config.json"), "utf8")); return `${config.host} ${config.lan_token}`; };
  const started = await cct(box, REPO, ["lan-start", "--token", TOKEN, "--bind", "127.0.0.1"]);
  check("cct lan-start", started.code === 0 && await state() === "lan", started.all);
  for (const [command, expected] of [["restart", "lan"], ["kill", undefined], ["start", "lan"]] as const) {
    const done = await cct(box, REPO, [command]);
    same(`cct ${command} keeps the settings`, `${done.code} ${await state()} ${stored()}`, `0 ${expected} 127.0.0.1 ${TOKEN}`);
  }
  await cct(box, REPO, ["kill"]);
  const elsewhere = machine(box, "warned", {});
  await cct(box, REPO, ["config", "set", "token", TOKEN], elsewhere);
  const warned = await cct(box, REPO, ["config", "set", "broker", "http://203.0.113.5:8080"], elsewhere);
  check("a token over plain http to a public address is warned of", warned.all.includes("The token crosses the network unencrypted."), warned.all);
}

await box.close();
finish();
