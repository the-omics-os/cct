// Start and end of the broker program: lock, port, exit codes, files, warm restart, and never more open than last time.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { check, finish } from "../harness/check.ts";
import { freePort, program, REPO, sleep, until } from "../harness/env.ts";
import { request } from "../harness/http.ts";
import { sandbox } from "../harness/sandbox.ts";

const box = await sandbox();
const port = Number(box.env.CCT_PORT), url = box.url;
let dir = box.dir;
const file = (name: string) => join(dir, name);
/** A new, empty folder for the next broker. */
const folder = (name: string, config?: object) => { dir = join(box.env.HOME, name); mkdirSync(dir); if (config) write(config); };
const write = (config: object) => writeFileSync(file("config.json"), JSON.stringify(config));
const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);

interface Program { pid: number; out(): string; exit: Promise<number | string>; kill(signal: NodeJS.Signals): Promise<number | string> }
function start(env: Record<string, string> = {}): Program {
  const { CCT_BROKER, CCT_HOST, ...rest } = box.env;
  const child = spawn(process.execPath, program(REPO, "broker"), { env: { ...rest, CCT_DIR: dir, NODE_OPTIONS: `${rest.NODE_OPTIONS} --disable-warning=ExperimentalWarning`, ...env }, cwd: box.root, stdio: ["ignore", "pipe", "pipe"] });
  box.record(child.pid!);
  let text = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => { text += data; });
  const exit = new Promise<number | string>((ok) => child.on("close", (code, signal) => ok(code ?? signal!)));
  return { pid: child.pid!, out: () => text, exit, kill: (signal) => { child.kill(signal); return exit; } };
}
const health = async (host = "127.0.0.1", at = port) => new Promise<any>((ok) => {
  http.get({ host, port: at, path: "/health", agent: false }, (res) => { let text = ""; res.on("data", (data) => { text += data; }).on("end", () => ok(JSON.parse(text).data)); }).on("error", () => ok(null));
});
const running = async (broker: Program, at = port) => { await until("the broker answers", async () => (await health("127.0.0.1", at))?.pid === broker.pid); return broker; };
const meta = () => { const db = new DatabaseSync(file("cct.db"), { readOnly: true }); try { return Object.fromEntries((db.prepare("SELECT key, value FROM broker_meta").all() as any[]).map(({ key, value }) => [key, value])); } finally { db.close(); } };

console.log("--- A new folder");
folder("new");
writeFileSync(file("broker.stopped"), "");
let broker = await running(start());
{
  const info = JSON.parse(readFileSync(file("broker.json"), "utf8")), token = readFileSync(file("token"), "utf8");
  check("broker.json names the running broker", info.pid === broker.pid && info.port === port && info.host === "127.0.0.1" && info.protocol === 2 && info.root === REPO && !!info.version && Date.parse(info.started_at) > 0, JSON.stringify(info));
  check("token: 64 hex characters and a newline", /^[0-9a-f]{64}\n$/.test(token));
  check("broker.stopped is gone", !existsSync(file("broker.stopped")));
  check("it prints one line", broker.out() === `CCT broker listening on 127.0.0.1:${port}\n`, broker.out());
  check("folders 0700, files 0600", [dir, file("pidmaps"), file("flags")].every((path) => mode(path) === "700")
    && ["cct.db", "cct.db-wal", "token", "broker.json", "broker.log", "broker.lock.db"].every((name) => mode(file(name)) === "600"));
  check("a new database is strict and stays so", (await health()).auth === "strict" && meta().strict === "1" && meta().token_demanded === "0" && meta().bind === "127.0.0.1");

  const same = start(), sameCode = await same.exit;
  check("a second broker of the folder: exit 4", sameCode === 4, `${sameCode}: ${same.out()}`);
  check("also on another port", await start({ CCT_PORT: String(await freePort()) }).exit === 4);
  folder("other");
  const other = start(), otherCode = await other.exit;
  check("a broker of another folder on the port: exit 3, before it opens a database", otherCode === 3 && !existsSync(file("cct.db")), `${otherCode}: ${other.out()}`);
  dir = box.dir.replace(".cct", "new");
  check("the first one is not disturbed", (await health()).pid === broker.pid);
  check("SIGKILL frees the lock at once", await broker.kill("SIGKILL") === "SIGKILL");
  write({ strict: false });
  broker = await running(start());
  check("the token survives a restart, and `strict` in config.json wins", readFileSync(file("token"), "utf8") === token && (await health()).auth === "open");
  check("SIGTERM: exit 0", await broker.kill("SIGTERM") === 0);
  writeFileSync(file("token"), "damaged\n");
  write({});
  broker = await running(start());
  check("a damaged token is replaced; without the setting the broker is strict again", /^[0-9a-f]{64}\n$/.test(readFileSync(file("token"), "utf8")) && (await health()).auth === "strict");
  check("SIGINT: exit 0", await broker.kill("SIGINT") === 0);
  const log = readFileSync(file("broker.log"), "utf8");
  check("broker.log tells start, stop and migration", /info event=migrate from=0 to=1 ms=\d+\n/.test(log) && / info event=start version=\S+ pid=\d+ host=127.0.0.1 port=\d+ auth=strict\n/.test(log) && / info event=stop pid=\d+ signal=SIGTERM\n/.test(log), log);
}

console.log("--- Presence over a restart");
{
  folder("seed", { strict: false });
  broker = await running(start());
  const register = async (key: string) => (await request(`${url}/register`, { headers: { "Content-Type": "application/json", "X-CCT-Version": "0.3.0" }, body: JSON.stringify({ pid: 7, pid_start: key, cwd: "/", session_key: key }) })).json.data.id as string;
  const [fresh, near, far] = [await register("fresh"), await register("near"), await register("far")];
  await broker.kill("SIGKILL");
  const age = (seconds: number, ...ids: string[]) => {
    const db = new DatabaseSync(file("cct.db")), time = new Date(Date.now() - seconds * 1_000).toISOString();
    for (const id of ids) for (const sql of ["UPDATE peers SET last_seen = ? WHERE id = ?", "UPDATE peer_connections SET last_seen = ? WHERE peer_id = ?"]) db.prepare(sql).run(time, id);
    db.close();
  };
  const day = 86_400;
  age(2 * day, fresh);
  age(2 * day + 55, near);
  age(2 * day + 65, far);
  broker = await running(start());
  check("those seen within 60 s of the newest one count as online for now", (await health()).peers === 2);
  const { sessions } = (await request(`${url}/status`, { method: "GET", headers: { Authorization: `Bearer ${readFileSync(file("token"), "utf8").trim()}` } })).json.data;
  check("with the version of their client", sessions.every((each: any) => each.client_version === "0.3.0" && each.connections === 1 && each.waker === false));
  check("two days away change nothing", meta().identities_kept_until === undefined);
  await broker.kill("SIGTERM");
  age(4 * day, fresh, near, far);
  broker = await running(start());
  const kept = Date.parse(meta().identities_kept_until) - Date.now();
  check("after four days away identities are kept for 7 days", Math.abs(kept - 7 * day * 1_000) < 30_000, String(kept));
  await broker.kill("SIGTERM");
}

console.log("--- Warm restart");
{
  folder("warm");
  broker = await running(start());
  const impatient = start({ CCT_WAIT_PORT_MS: "150" });
  check("a successor gives up with exit 3 when its time is over", await impatient.exit === 3, impatient.out());
  const next = start({ CCT_WAIT_PORT_MS: "10000" });
  await until("the successor waits", () => readFileSync(file("broker.log"), "utf8").includes(` info event=waiting pid=${next.pid}\n`));
  await sleep(100);
  check("until then the old broker serves", (await health()).pid === broker.pid);
  await broker.kill("SIGTERM");
  const began = performance.now();
  await running(next);
  check("then the successor takes over", performance.now() - began < 1_000, `${performance.now() - began} ms`);
  await next.kill("SIGTERM");
  // An old broker does not know the lock, only the port.
  const stranger = http.createServer((_, res) => res.end("x"));
  await new Promise<void>((ok) => stranger.listen(port, "127.0.0.1", ok));
  const third = start({ CCT_WAIT_PORT_MS: "10000" });
  await until("it waits", () => readFileSync(file("broker.log"), "utf8").includes(`pid=${third.pid}\n`));
  await sleep(100);
  const lock = new DatabaseSync(file("broker.lock.db"));
  let free = 0;
  for (let i = 0; i < 40; i++) { try { lock.exec("BEGIN IMMEDIATE; COMMIT"); free++; } catch { if (lock.isTransaction) lock.exec("ROLLBACK"); /* The successor holds it for a moment. */ } await sleep(5); }
  lock.close();
  check("a waiting successor does not keep the lock", free > 0, `${free} of 40`);
  stranger.closeAllConnections();
  await new Promise((ok) => stranger.close(ok));
  await running(third);
  await third.kill("SIGTERM");
}
{
  // While the test holds the database, the broker has the port but cannot open the database.
  const db = new DatabaseSync(file("cct.db"));
  db.exec("BEGIN IMMEDIATE");
  broker = start();
  const early = await until("the port is open", () => new Promise<{ answer: Promise<any> } | null>((ok) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/health", agent: false }).on("error", () => ok(null));
    req.on("socket", (socket) => socket.on("connect", () => ok({ answer: new Promise((answered) => req.on("response", (res) => { res.resume(); answered({ status: res.statusCode, at: performance.now() }); })) })));
  }));
  await sleep(300);
  const released = performance.now();
  db.exec("ROLLBACK");
  db.close();
  const answer = await early.answer;
  check("a request during the start is not refused: it waits", answer.status === 200 && answer.at > released, JSON.stringify(answer));
  await broker.kill("SIGTERM");
}

{
  // With two addresses a request can come in on the first one before the broker has the second.
  const { listen, serve } = await import("../../broker/http.ts"), server = await listen("127.0.0.1", port);
  let status = 0;
  const answer = request(`${url}/health`, { method: "GET" }).then((reply) => { status = reply.status; });
  await sleep(150);
  check("without a table of calls a request waits", status === 0);
  serve({ "GET /health": { access: "public", run: () => ({}) } });
  await answer;
  check("and is answered as soon as there is one", status === 200);
  server.close();
}

console.log("--- Who is let in");
{
  const hint = "This broker serves other machines or demands a token, but no LAN setting is stored. Run: cct lan-start --token <token your clients use>, behind a proxy with --bind 127.0.0.1\nLast bind address: 127.0.0.1\n";
  folder("open");
  rmSync(dir, { recursive: true });
  const naked = start({ CCT_HOST: "0.0.0.0" });
  check("a network address without a token: exit 1, nothing written", await naked.exit === 1 && naked.out() === "CCT broker not started: a network address needs a token. Run: cct lan-start\n" && !existsSync(dir), naked.out());
  folder("lan", { host: "127.0.0.1", lan_token: "T" });
  broker = await running(start());
  check("LAN settings: a token is demanded and that is stored", (await health()).auth === "lan" && meta().token_demanded === "1");
  await broker.kill("SIGTERM");
  for (const [name, config] of Object.entries({ "the settings are gone": {}, "only the address is gone": { lan_token: "T" }, "the token belongs to another machine": { token: "T", broker: "http://10.0.0.1:7888" } })) {
    write(config);
    const refused = start(), code = await refused.exit;
    check(`${name}: exit 1`, code === 1 && refused.out() === hint && meta().token_demanded === "1", `${code}: ${refused.out()}`);
  }
  writeFileSync(file("config.json"), "{ damaged");
  check("a damaged config.json: exit 1", await start().exit === 1);
  write({ token: "T" });
  broker = await running(start());
  check("another token is not more open", (await health()).auth === "lan");
  await broker.kill("SIGTERM");
  write({});
  broker = await running(start({ CCT_LOCAL: "1", CCT_HOST: "0.0.0.0" }));
  check("cct start --local opens it on purpose, on 127.0.0.1", (await health()).auth === "strict" && meta().token_demanded === "0" && meta().bind === "127.0.0.1");
  await broker.kill("SIGTERM");
  broker = await running(start());
  check("after that no flag is needed", (await health()).auth === "strict");
  await broker.kill("SIGTERM");
}
{
  // On macOS this address is on the loopback interface, so the test opens nothing to the network, but it is no loopback address.
  const mac = process.platform === "darwin", host = mac ? "fe80::1%lo0" : "0.0.0.0";
  folder("network", { host, lan_token: "T" });
  broker = await running(start());
  check("a network address also answers on 127.0.0.1", (await health()).auth === "lan" && (await health(mac ? host : "127.0.0.1")).pid === broker.pid && meta().bind === host);
  await broker.kill("SIGTERM");
  if (mac) {
    const old = http.createServer((_, res) => res.end("x"));
    await new Promise<void>((ok) => old.listen(port, "127.0.0.1", ok));
    check("if 127.0.0.1 is taken, the port is taken: exit 3", await start().exit === 3);
    await new Promise((ok) => old.close(ok));
  }
}
{
  const own = await freePort();
  folder("port", { broker: `http://localhost:${own}` });
  broker = await running(start({ CCT_PORT: "" }), own);
  check("without CCT_PORT the broker uses the port of the configured local address", (await health("127.0.0.1", own)).pid === broker.pid);
  await broker.kill("SIGTERM");
  appendFileSync(file("broker.log"), "x".repeat(5 * 1_048_576));
  broker = await running(start({ CCT_PORT: "" }), own);
  check("a log of 5 MiB is put aside", readdirSync(dir).includes("broker.log.1") && statSync(file("broker.log")).size < 1_000);
  await broker.kill("SIGTERM");
}
await box.close();
finish();
