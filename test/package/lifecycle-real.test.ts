// start, kill, restart, lan-start, the automatic start and every command, against the real broker and the one of 0.2.10.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { alive, freePort, pidStart, until } from "../harness/env.ts";
import { exportRef } from "../harness/versions.ts";
import { box, cli, LOADER, packageCopy, scratch } from "./copy.ts";

const work = scratch("real");
const repo = packageCopy(join(work, "cct"));
const old = exportRef("v0.2.10");
const b = box(await freePort()), dir = b.env.CCT_DIR, port = b.env.CCT_PORT, url = `http://127.0.0.1:${port}`;
const spare = String(await freePort());
const run = (...args: string[]) => cli(repo, args, b.env);
const json = (name: string) => JSON.parse(readFileSync(join(dir, name), "utf8"));
const listeners = () => spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).map(Number);
const health = async () => (await fetch(`${url}/health`, { headers: { Connection: "close" } }).then((r) => r.json()) as any).data;
/** A broker process as a program other than `cct` starts it: its exit code and output. */
const broker = (env: Record<string, string> = {}) => spawnSync(process.execPath, ["--import", LOADER, join(repo, "broker.ts")],
  { env: { ...b.env, ...env }, encoding: "utf8", timeout: 20_000 });
const session = (code: string, extra: Record<string, string> = {}) => spawnSync(process.execPath,
  ["--import", LOADER, "--input-type=module", "-e", `import * as b from ${JSON.stringify(join(repo, "shared/ensure-broker.ts"))};\n${code}`],
  { cwd: repo, env: { ...b.env, ...extra }, encoding: "utf8", timeout: 40_000 });
const token = () => readFileSync(join(dir, "token"), "utf8").trim();
const post = async (path: string, body: object, headers: Record<string, string> = {}) => (await fetch(url + path, {
  method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", Connection: "close", ...headers },
}).then((r) => r.json())) as any;
const newClient = () => ({ Authorization: `Bearer ${token()}`, "X-CCT-Version": "0.3.0", "X-CCT-Protocol": "2" });
const register = (name: string, headers: Record<string, string>) => post("/register",
  { pid: process.pid, pid_start: pidStart(), cwd: work, name, runtime: "claude", session_key: `key-${name}` }, headers);
const stopAll = () => { for (const pid of listeners()) try { process.kill(pid, "SIGKILL"); } catch {} };
const wipe = () => { rmSync(dir, { recursive: true, force: true }); };

let oldBroker: ReturnType<typeof spawn> | undefined;
async function startOld(env: Record<string, string> = {}): Promise<number> {
  oldBroker = spawn(process.execPath, ["--import", LOADER, join(old, "broker.ts")], { env: { ...b.env, ...env }, stdio: "ignore" });
  await until("the old broker answers", async () => (await fetch(`${url}/health`, { headers: { Connection: "close" } })).ok);
  return oldBroker.pid!;
}

try {
  // --- start, the exit codes of the broker, kill ---
  let r = run("start");
  check("start reports version and port", r.code === 0 && r.out.includes(`port ${port}).`), r.all);
  let out = broker({ CCT_PORT: spare });
  check("a second broker on the folder ends with 4", out.status === 4 && out.stderr.includes("another broker uses"), `${out.status} ${out.stderr}`);
  out = broker({ CCT_DIR: join(b.env.HOME, "other") });
  check("a broker on a taken port ends with 3", out.status === 3 && out.stderr.includes("is taken"), `${out.status} ${out.stderr}`);
  out = broker({ CCT_DIR: join(b.env.HOME, "third"), CCT_PORT: spare, CCT_HOST: "0.0.0.0" });
  check("a network address without a token ends with 1", out.status === 1 && out.stderr.includes("needs a token"), `${out.status} ${out.stderr}`);
  r = run("kill");
  check("kill stops the real broker and leaves the marker", r.code === 0 && !listeners().length && existsSync(join(dir, "broker.stopped")), r.all);

  // --- warm restart of a strict local broker ---
  run("start");
  check("a new database is strict", (await health()).auth === "strict" && !existsSync(join(dir, "broker.stopped")));
  const ann = (await register("ann", newClient())).data, bob = (await register("bob", newClient())).data;
  let before = listeners()[0];
  r = run("restart");
  check("warm restart of a strict local broker", r.code === 0 && listeners()[0] !== before && !alive(before)
    && new RegExp(`Broker \\S+ \\(PID ${before}\\) stopped\\. Broker started \\(\\S+, port ${port}\\)\\. No answer for \\d+ ms\\.`).test(r.out), r.all);

  // --- every command ---
  r = run("pool", "create", "demo", "--purpose", "ship it");
  check("pool create", r.code === 0 && r.out.includes("Created @demo."), r.all);
  let one = run("pool", "invite", "ann", "demo"), two = run("pool", "invite", bob.id, "demo");
  check("pool invite by name and by ID", one.code === 0 && two.code === 0 && one.out.includes("Added to @demo: ann/"), one.all + two.all);
  r = run("pool", "invite", "nobody", "demo");
  check("an unknown peer fails", r.code === 1 && r.out.includes('Not found: "nobody".'), r.all);
  r = run("send", "ann", "hello", "there");
  check("send", r.code === 0 && r.out.includes(`to ann/${ann.id}.`), r.all);
  r = run("send", "an", "hello");
  check("send takes no prefix", r.code === 1 && r.err.startsWith("Error: no peer has the name or ID"), r.all);
  r = run("broadcast", "demo", "go", "now");
  check("broadcast starts idle members", r.code === 0 && r.out.includes("2 members. Idle members are started."), r.all);
  r = run("broadcast", "demo", "later", "--next");
  check("broadcast --next does not", r.code === 0 && r.out.includes("Idle members read it at their next turn."), r.all);
  one = run("broadcast", "--next", "demo", "first"), two = run("broadcast", "demo", "--next", "second");
  check("  wherever the option stands beside the message", [one, two].every((x) => x.code === 0 && x.out.includes("to @demo: 2 members. Idle members read it at their next turn.")), one.all + two.all);
  r = run("messages");
  check("messages shows headers and quoted bodies", r.code === 0 && /^#\d+ cli to \S+, \d+s ago\n> hello there$/m.test(r.out)
    && /^#\d+ cli to @demo, \d+s ago\n> later$/m.test(r.out), r.all);
  r = run("messages", "--pool", "demo");
  check("messages of one pool", r.code === 0 && r.out.includes("> go now") && !r.out.includes("hello there"), r.all);
  r = run("pool", "show", "demo");
  check("pool show", r.code === 0 && r.out.startsWith('@demo. Purpose: "ship it"\nMembers (2): ') && r.out.includes("> later"), r.all);
  await post("/unregister", { peer_id: bob.id, peer_secret: bob.secret, pid: process.pid, pid_start: pidStart() }, newClient());
  r = run("peers");
  check("peers", r.code === 0 && new RegExp(`^ann +${ann.id} .* demo$`, "m").test(r.out) && new RegExp(`^bob +${bob.id} .* demo offline \\d+s$`, "m").test(r.out), r.all);
  r = run("pools");
  check("pools", r.code === 0 && r.out.includes("demo") && r.out.includes("ann("), r.all);
  r = run("status");
  check("status, which marks who is offline", r.code === 0 && r.out.includes(`ann (${ann.id}) — `) && new RegExp(`bob \\(${bob.id}\\) offline \\d+s — `).test(r.out)
    && r.out.includes("demo — ship it"), r.all);
  const status = JSON.parse(run("status", "--json").out);
  check("status --json", status.broker.protocol === 2 && status.broker.sessions_old === 0 && status.broker.running, JSON.stringify(status.broker));
  r = run("services");
  check("services", r.code === 0 && r.out.includes("No registered services."), r.all);
  r = run("whoami");
  check("whoami outside a session says how to get an identity", r.code === 1 && r.err.includes('call "cct" with action "status"') && !r.err.includes("cct_whoami"), r.all);
  mkdirSync(join(dir, "pidmaps"), { recursive: true });
  writeFileSync(join(dir, "pidmaps/codex_chat-1"), `${ann.id}|ann\n`);
  r = cli(repo, ["whoami"], { ...b.env, CODEX_THREAD_ID: "chat-1" });
  check("whoami in the shell of a Codex chat", r.code === 0 && r.out.includes(`peer_id:   ${ann.id}`) && r.out.includes("pools:     demo"), r.all);
  r = run("pool", "remove", "bob", "demo");
  check("pool remove", r.code === 0 && r.out.includes(`Removed bob/${bob.id} from @demo.`), r.all);
  r = run("pool", "close", "demo", "--reason", "done");
  check("pool close", r.code === 0 && r.out.includes("Closed @demo (1 member)."), r.all);
  r = run("pool", "close", "demo");
  check("a refusal of the broker is shown", r.code === 1 && r.err.startsWith("Error: "), r.all);
  run("pool", "create", "gone");
  r = run("pool", "delete", "gone");
  check("pool delete is close", r.code === 0 && r.out.includes("Closed @gone"), r.all);
  r = run("config", "set", "strict", "on");
  check("config set strict", r.code === 0 && json("config.json").strict === true && r.out.includes("Apply with: cct restart"), r.all);
  r = run("config");
  check("config show", r.code === 0 && r.out.includes("strict = true"), r.all);
  run("config", "rm", "strict");

  // --- lan-start, refusal 1 and start --local ---
  const lan = "t".repeat(32);
  r = run("lan-start", "--token", lan, "--bind", "127.0.0.1");
  check("lan-start beside a broker without old sessions only stores", r.code === 0 && r.out.includes("Stored. Apply with: cct restart") && json("config.json").lan_token === lan, r.all);
  r = run("restart");
  check("restart applies the token", r.code === 0 && (await health()).auth === "lan", r.all);
  r = run("restart");
  check("restart of a LAN broker with its settings", r.code === 0 && (await health()).auth === "lan", r.all);
  r = run("peers");
  check("commands on the broker machine use the local token", r.code === 0 && r.out.includes(ann.id), r.all);
  run("kill");
  rmSync(join(dir, "config.json"));
  r = run("start");
  check("after a start with a token, a start without one is refused", r.code === 1 && r.err.includes("demands a token, but no LAN setting is stored")
    && r.err.includes("Last bind address: 127.0.0.1") && !listeners().length, r.all);
  r = run("start", "--local");
  check("start --local then succeeds", r.code === 0 && listeners().length === 1 && (await health()).auth === "strict", r.all);

  run("kill");

  // --- refusal 1 for the address alone: the next broker would demand the same token, but serve nobody else ---
  // On macOS an address of the loopback interface that is no loopback address, so that nothing is open to the network.
  writeFileSync(join(dir, "config.json"), JSON.stringify({ token: lan }));
  r = cli(repo, ["start"], { ...b.env, CCT_HOST: process.platform === "darwin" ? "fe80::1%lo0" : "0.0.0.0" });
  before = listeners()[0];
  const again = run("restart");
  check("restart of a broker on a network address without a stored one is refused", r.code === 0 && again.code === 1
    && again.err.startsWith("This broker serves other machines or demands a token") && alive(before), r.all + again.all);
  run("kill");
  rmSync(join(dir, "config.json"));
  run("start", "--local");

  // --- refusal 2 on a broker of 0.3.0 ---
  await register("old", { Authorization: `Bearer ${token()}` });
  r = run("lan-start", "--token", lan, "--bind", "127.0.0.1");
  check("lan-start with an old session is refused", r.code === 1 && r.err.startsWith("Sessions older than 0.3.0") && !existsSync(join(dir, "config.json")), r.all);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ token: lan }));
  before = listeners()[0];
  r = run("restart");
  check("restart that would silence it is refused", r.code === 1 && r.err.startsWith("Sessions older than 0.3.0") && alive(before), r.all);
  rmSync(join(dir, "config.json"));
  run("kill");

  // --- the automatic start against the real lock ---
  let s = session("await Promise.all(Array.from({ length: 10 }, () => b.ensureBroker()));", { CCT_TOKEN: "leftover", CCT_HOST: "0.0.0.0" });
  check("ten sessions at once leave one broker, also after kill", s.status === 0 && listeners().length === 1 && (await health()).auth === "strict", s.stderr);
  // Several processes, each of which starts one if it finds none.
  // Of ten sessions some still start their broker, which would have ended by itself, and now finds a free port.
  await until("the port is free", () => {
    const found = listeners();
    for (const pid of found) try { process.kill(pid, "SIGKILL"); } catch { /* It has ended. */ }
    return !found.length;
  });
  const revivers = Array.from({ length: 3 }, () => spawn(process.execPath,
    ["--import", LOADER, "--input-type=module", "-e", `import * as b from ${JSON.stringify(join(repo, "shared/ensure-broker.ts"))};\nconsole.log(await b.reviveBroker());`],
    { cwd: repo, env: b.env, stdio: ["ignore", "pipe", "inherit"] }));
  const said = await Promise.all(revivers.map((child) => new Promise<string>((ok) => {
    let text = "";
    child.stdout.on("data", (chunk) => { text += chunk; });
    child.on("close", () => ok(text.trim()));
  })));
  check("sessions that lose their broker get one new one", said.join() === "true,true,true" && listeners().length === 1, said.join());
  run("kill");
  s = session("console.log(await b.reviveBroker());");
  check("but none after cct kill", s.stdout.trim() === "false" && !listeners().length, s.stdout + s.stderr);

  // --- the broker of 0.2.10 ---
  wipe();
  let pid = await startOld();
  const zed = (await register("zed", {})).data;
  for (const [name, args] of [["broadcast --next", ["broadcast", "demo", "x", "--next"]], ["pool show", ["pool", "show", "demo"]],
    ["pool close", ["pool", "close", "demo"]], ["pool remove", ["pool", "remove", "zed", "demo"]]] as const) {
    r = run(...args);
    check(`${name} needs the new broker`, r.code === 1 && r.err.trim() === "Needs broker 0.3.0. Run: cct restart", r.all);
  }
  r = run("lan-start", "--token", lan, "--bind", "127.0.0.1");
  check("lan-start beside an open 0.2.10 broker is refused", r.code === 1 && r.err.startsWith("Sessions older than 0.3.0") && alive(pid), r.all);
  r = run("restart");
  check("warm restart from 0.2.10", r.code === 0 && r.out.includes(`Broker 0.2.x (PID ${pid}) stopped. Broker started (`), r.all);
  await until("the old broker ended", () => !alive(pid));
  const now = await health();
  check("the database is upgraded, stays open and keeps the peer", now.protocol === 2 && now.auth === "open"
    && run("peers").code === 0 && run("send", zed.id, "still").code === 0);
  run("kill");

  wipe();
  pid = await startOld({ CCT_TOKEN: lan });
  r = run("restart");
  check("refusal 1: a 0.2.10 broker that demands a token, without a setting", r.code === 1 && r.err.startsWith("This broker serves other machines or demands a token") && alive(pid), r.all);
  r = run("lan-start", "--token", lan, "--bind", "127.0.0.1");
  check("lan-start with the token that the sessions use is stored", r.code === 0 && r.out.includes("Stored."), r.all);
  r = run("restart");
  check("and the restart goes through", r.code === 0 && (await health()).auth === "lan", r.all);
  run("kill");
} finally {
  oldBroker?.kill("SIGKILL");
  stopAll();
  b.remove();
  rmSync(work, { recursive: true, force: true });
}
finish();
