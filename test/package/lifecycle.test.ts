// start, kill, restart, lan-start and the automatic start, against the stub broker.
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { VERSION } from "../../shared/version.ts";
import { check, finish } from "../harness/check.ts";
import { alive, freePort, REPO, until } from "../harness/env.ts";
import { box, cli, LOADER, packageCopy, scratch } from "./copy.ts";

const work = scratch("life");
const repo = packageCopy(join(work, "cct"));
copyFileSync(join(REPO, "test/package/stub-broker.ts"), join(repo, "broker.ts"));
const b = box(await freePort()), dir = b.env.CCT_DIR, port = b.env.CCT_PORT;
mkdirSync(dir, { recursive: true, mode: 0o700 });
const run = (...args: string[]) => cli(repo, args, b.env);
const stub = (value: object) => writeFileSync(join(dir, "stub.json"), JSON.stringify(value));
const config = () => JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
const listeners = () => spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).map(Number);
const health = async () => (await fetch(`http://127.0.0.1:${port}/health`, { headers: { Connection: "close" } }).then((r) => r.json()) as any).data;
/** Calls a function of shared/ensure-broker.ts in a process of its own, as a session does. */
const session = (code: string, extra: Record<string, string> = {}) => spawnSync(process.execPath,
  ["--import", LOADER, "--input-type=module", "-e", `import * as b from ${JSON.stringify(join(repo, "shared/ensure-broker.ts"))};\n${code}`],
  { cwd: repo, env: { ...b.env, ...extra }, encoding: "utf8", timeout: 40_000 });
const stopAll = () => { for (const pid of listeners()) try { process.kill(pid, "SIGKILL"); } catch {} };

try {
  // --- start and kill ---
  stub({ fail: true });
  let r = run("start");
  check("a failed start exits 1 and shows broker.err", r.code === 1 && r.err.includes("told to fail"), r.all);
  stub({});
  r = run("start");
  check("start reports version and port", r.code === 0 && r.out.includes(`Broker started (0.3.0, port ${port}).`), r.all);
  r = run("start");
  check("start of a running broker says so", r.code === 0 && r.out.includes("Broker is already running (0.3.0)."), r.all);
  r = run("kill");
  check("kill stops the broker and leaves the marker", r.code === 0 && !listeners().length && existsSync(join(dir, "broker.stopped")), r.all);

  const foreign = spawn(process.execPath, ["-e", `require("node:http").createServer((q, s) => s.end(JSON.stringify({ ok: true, data: { status: "ok", peers: 0, pools: 0 } }))).listen(${port}, "127.0.0.1", () => console.log("up"))`], { env: b.env, stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((ok) => foreign.stdout.once("data", ok));
  r = run("kill");
  check("kill never signals a foreign program, even one that answers like a broker", r.code === 1 && r.err.includes("which is not a CCT broker. Nothing stopped.") && alive(foreign.pid!), r.all);
  r = run("restart");
  check("restart leaves a foreign listener alone", r.code === 1 && alive(foreign.pid!), r.all);
  foreign.kill("SIGKILL");
  await until("the foreign listener is gone", () => !listeners().length);

  // Somebody else's broker.ts: the name of the file proves nothing, and a silent one is ours only by broker.json.
  const theirs = join(work, "their", "broker.ts");
  mkdirSync(join(work, "their"));
  writeFileSync(theirs, `require("node:http").createServer((q, s) => { if (process.argv[2] === "answers") s.end('{"ok":true,"data":{"status":"ok"}}'); }).listen(${port}, "127.0.0.1", () => console.log("up"));`);
  for (const [how, name] of [["answers", "another /broker.ts"], ["silent", "a silent /broker.ts without our broker.json"]]) {
    rmSync(join(dir, "broker.json"), { force: true });
    const other = spawn(process.execPath, [theirs, how], { env: b.env, stdio: ["ignore", "pipe", "inherit"] });
    await new Promise((ok) => other.stdout.once("data", ok));
    r = run("kill", "--force");
    check(`kill spares ${name}`, r.code === 1 && r.err.includes("which is not a CCT broker") && alive(other.pid!), r.all);
    if (how === "silent") {
      for (const name of ["stub-starts", "broker.stopped"]) rmSync(join(dir, name), { force: true });
      const s = session("console.log(await b.reviveBroker());");
      check("a running session starts no broker after a timeout", s.stdout.trim() === "false" && !existsSync(join(dir, "stub-starts")), s.stdout + s.stderr);
    }
    other.kill("SIGKILL");
    await until("the other broker is gone", () => !listeners().length);
  }

  stub({ ignoreTerm: true });
  run("start");
  r = run("kill", "--help");
  check("kill with an unknown option stops nothing", r.code === 1 && r.err.includes("Usage: cct kill [--force]") && !existsSync(join(dir, "broker.stopped")) && listeners().length === 1, r.all);
  r = run("kill");
  check("a broker that ignores SIGTERM is reported", r.code === 1 && r.err.includes("--force"), r.all);
  r = run("kill", "--force");
  check("kill --force ends it", r.code === 0 && !listeners().length, r.all);

  stub({ old: true });
  run("start");
  r = run("kill");
  check("a broker of the 0.2.x shape is stopped", r.code === 0 && !listeners().length, r.all);

  stub({ old: true });
  run("start");
  const besides = join(work, "their", "v6", "broker.ts");
  mkdirSync(join(work, "their", "v6"));
  writeFileSync(besides, `require("node:http").createServer().listen(${port}, "::1", () => console.log("up"));`);
  const beside = spawn(process.execPath, [besides], { env: b.env, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((ok) => beside.stdout.once("data", ok));
  r = run("kill");
  check("two programs on one port: none is stopped on a guess", r.code === 1 && r.err.includes("Several programs listen") && listeners().length === 2, r.all);
  beside.kill("SIGKILL");
  await until("one broker is left", () => listeners().length === 1);
  run("kill");

  // --- restart ---
  stub({});
  r = run("restart");
  check("restart without a broker starts one", r.code === 0 && r.out.includes("Broker started (0.3.0"), r.all);
  let before = listeners()[0];
  r = run("restart");
  check("warm restart replaces the broker", r.code === 0 && listeners()[0] !== before && !alive(before)
    && new RegExp(`Broker 0\\.3\\.0 \\(PID ${before}\\) stopped\\. Broker started \\(0\\.3\\.0, port ${port}\\)\\. No answer for \\d+ ms\\.`).test(r.out), r.all);

  before = listeners()[0];
  stub({ slow: 1_500 });
  rmSync(join(dir, "stub-starts"), { force: true });
  const late = spawn(process.execPath, ["--import", LOADER, join(repo, "cli.ts"), "restart"], { env: b.env, stdio: ["ignore", "pipe", "pipe"] });
  let said = "";
  for (const stream of [late.stdout, late.stderr]) stream.on("data", (text) => { said += text; });
  await until("the successor runs", () => existsSync(join(dir, "stub-starts")));
  process.kill(before, "SIGKILL");
  await until("restart ends", () => late.exitCode !== null, 20_000);
  check("restart survives the death of the old broker while it waits", late.exitCode === 0 && said.includes("Broker started (0.3.0") && listeners().length === 1, said);

  before = listeners()[0];
  stub({ fail: true });
  r = run("restart");
  check("a successor that fails leaves the old broker running", r.code === 1 && alive(before) && r.err.includes("the old one continues"), r.all);
  run("kill", "--force");

  stub({ old: true });
  run("start");
  before = listeners()[0];
  stub({});
  r = run("restart");
  check("warm restart from a 0.2.x broker", r.code === 0 && r.out.includes(`Broker 0.2.x (PID ${before}) stopped.`), r.all);
  run("kill");

  stub({ auth: "lan" });
  run("start");
  before = listeners()[0];
  r = run("restart");
  check("refusal 1: a broker that demands a token is not replaced by one without", r.code === 1 && r.err.startsWith("This broker serves other machines or demands a token, but no LAN setting is stored.") && alive(before), r.all);
  run("kill");

  stub({ old: true });
  run("start");
  before = listeners()[0];
  r = run("lan-start", "--token", "t".repeat(20), "--bind", "127.0.0.1");
  check("refusal 2: lan-start beside an open 0.2.x broker changes nothing", r.code === 1 && r.err.startsWith("Sessions older than 0.3.0 may be connected.") && !existsSync(join(dir, "config.json")), r.all);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ token: "u".repeat(20) }));
  r = run("restart");
  check("refusal 2: restart would silence old sessions", r.code === 1 && r.err.startsWith("Sessions older than 0.3.0") && alive(before), r.all);
  run("kill");
  rmSync(join(dir, "config.json"));

  stub({ sessions: ["0.3.0", null] });
  run("start");
  r = run("lan-start", "--token", "t".repeat(20), "--bind", "127.0.0.1");
  check("refusal 2: a 0.3.0 broker with an old session", r.code === 1 && r.err.startsWith("Sessions older than 0.3.0"), r.all);
  run("kill");

  // --- lan-start and start --local ---
  stub({ sessions: ["0.3.0"] });
  run("start");
  r = run("lan-start", "--bind", "127.0.0.1");
  const generated = /Generated token: ([0-9a-f]{64})/.exec(r.out)?.[1];
  check("lan-start beside a running broker only stores", r.code === 0 && r.out.includes("Stored. Apply with: cct restart") && config().host === "127.0.0.1" && config().lan_token === generated && !config().token
    && r.out.includes("set broker https://"), r.all);
  r = run("restart");
  check("restart applies the stored settings", r.code === 0 && r.out.includes("Broker started"), r.all);
  r = run("start", "--local");
  check("start --local is refused while a broker runs", r.code === 1 && r.err.includes("A broker is running. Run: cct kill, then cct start --local") && config().host, r.all);
  run("kill");
  r = run("lan-start");
  check("lan-start without a broker starts one and does not print the stored token", r.code === 0 && r.out.includes("Broker started") && !r.out.includes(generated!), r.all);
  run("kill");
  r = run("start", "--local");
  check("start --local removes the LAN settings", r.code === 0 && !config().host && !config().lan_token
    && JSON.parse(readFileSync(join(dir, "stub-env.json"), "utf8")).CCT_LOCAL === "1", r.all);
  run("kill");

  // --- the command line against protocol 2 ---
  stub({ version: "99.0.0" });
  run("start");
  writeFileSync(join(dir, "config.json"), "{}");
  r = run("send", "ann", "hello", "there");
  check("send uses /message/send as cli and names the recipients", r.code === 0 && r.out.includes("Sent #7 to ann/aaaaaaaa.")
    && readFileSync(join(dir, "stub-calls"), "utf8").includes('"peer_id":"cli","to":"ann","body":"hello there"'), r.all);
  r = run("broadcast", "demo", "hi");
  check("broadcast sends to @pool with urgency now", r.code === 0 && /"to":"@demo","body":"hi","urgency":"now"/.test(readFileSync(join(dir, "stub-calls"), "utf8")), r.all);
  r = run("pool", "create", "demo");
  const invite = run("pool", "invite", "ann", "demo");
  check("pool create and invite use the calls of protocol 2", r.out.includes("Created @demo.") && invite.out.includes("Added to @demo: ann/aaaaaaaa."), r.all + invite.all);
  r = run("status");
  check("status lists peers and pools", r.code === 0 && r.out.includes("ann (aaaaaaaa)") && r.out.includes("demo — (no purpose) — members: ann")
    && r.out.includes(`CCT: this session runs ${VERSION}, the broker runs 99.0.0.`), r.all);
  const status = JSON.parse(run("status", "--json").out);
  check("status --json adds version, protocol and old sessions", status.schema === 1 && status.broker.version === "99.0.0" && status.broker.protocol === 2 && status.broker.sessions_old === 0, JSON.stringify(status.broker));
  run("kill");

  // --- automatic start ---
  rmSync(join(dir, "stub-starts"), { force: true });
  let s = session("await Promise.all(Array.from({ length: 10 }, () => b.ensureBroker()));", { CCT_TOKEN: "leftover", CCT_HOST: "0.0.0.0", CCT_BROKER: `http://127.0.0.1:${port}` });
  const seen = JSON.parse(readFileSync(join(dir, "stub-env.json"), "utf8"));
  check("ten sessions at once leave one broker, also after kill", s.status === 0 && listeners().length === 1, s.stderr);
  check("a session passes on only CCT_DIR and CCT_PORT", Object.keys(seen).sort().join() === "CCT_DIR,CCT_PORT", JSON.stringify(seen));
  // Of ten sessions some still start their broker, which would have ended by itself, and now finds a free port.
  await until("the port is free", () => {
    const found = listeners();
    for (const pid of found) try { process.kill(pid, "SIGKILL"); } catch { /* It has ended. */ }
    return !found.length;
  });
  s = session("console.log(await b.reviveBroker());");
  check("a running session starts the broker again after it died", s.stdout.trim() === "true" && listeners().length === 1, s.stdout + s.stderr);
  run("kill");
  s = session("console.log(await b.reviveBroker());");
  check("but not after cct kill", s.stdout.trim() === "false" && !listeners().length, s.stdout + s.stderr);
  s = session("await b.ensureBroker();", { CCT_BROKER: "http://192.0.2.1:7000" });
  check("a remote client starts no broker", s.status === 0 && !listeners().length, s.stderr);

  // --- the real 0.2.10 broker ---
  rmSync(join(dir, "config.json"), { force: true });
  const old = join(work, "v0210");
  mkdirSync(old);
  execFileSync("git", ["-C", REPO, "archive", "-o", `${old}.tar`, "d667e27", "broker.ts", "shared", "package.json"]);
  execFileSync("tar", ["-xf", `${old}.tar`, "-C", old]);   // Not through a pipe: the tar of macOS stops reading at the end mark.
  copyFileSync(join(old, "broker.ts"), join(repo, "broker.ts"));
  run("start");
  const registered = await fetch(`http://127.0.0.1:${port}/register`, { method: "POST", headers: { "Content-Type": "application/json", Connection: "close" },
    body: JSON.stringify({ pid: process.pid, pid_start: "1", cwd: work, name: "ann", runtime: "claude", session_key: "k1" }) }).then((x) => x.json()) as any;
  r = run("send", "ann", "hello");
  check("send against 0.2.10", r.code === 0 && r.out.includes("Message sent"), r.all);
  r = run("send", "an", "hello");
  check("send takes no prefix", r.code === 1 && r.err.includes("Peer not found: an"), r.all);
  const made = run("pool", "create", "demo"), invited = run("pool", "invite", registered.data.id, "demo");
  r = run("broadcast", "demo", "hi");
  check("pool create, invite and broadcast against 0.2.10", made.code === 0 && invited.code === 0 && r.out.includes('Broadcast to "demo" (1 recipients).'), made.all + invited.all + r.all);
  r = run("messages");
  check("messages against 0.2.10", r.out.includes("[demo] cli: hi"), r.all);
  check("0.2.10 reports no version", (await health()).protocol === undefined);
  r = run("kill");
  check("kill stops the 0.2.10 broker", r.code === 0 && !listeners().length, r.all);
} finally {
  stopAll();
  b.remove();
  rmSync(work, { recursive: true, force: true });
}
finish();
