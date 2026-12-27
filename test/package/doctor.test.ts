// `cct doctor` against installations in private homes, with the real broker and the broker of 0.2.10.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, utimesSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { check, finish } from "../harness/check.ts";
import { alive, freePort, pidStart, REPO, until } from "../harness/env.ts";
import { exportRef } from "../harness/versions.ts";
import { box, cli, LOADER, packageCopy, scratch } from "./copy.ts";

const work = scratch("doc");
const repo = packageCopy(join(work, "node_modules/@omicsos/cct"));
// A release has the built programs; the entries only have to find them.
mkdirSync(join(repo, "dist"));
for (const name of ["server", "broker", "cli"]) writeFileSync(join(repo, `dist/${name}.js`), "");
const old = exportRef("v0.2.10");

const b = box(await freePort()), home = b.env.HOME, dir = b.env.CCT_DIR, port = b.env.CCT_PORT, url = `http://127.0.0.1:${port}`;
const run = (args: string[], env: Record<string, string> = {}) => cli(repo, args, { ...b.env, ...env });
const doctor = (env: Record<string, string> = {}) => run(["doctor"], env);
const line = (out: string, level: string, id: string, text = "") =>
  out.split("\n").some((l) => l.startsWith(`${level.padEnd(5)} ${id.padEnd(15)} `) && l.includes(text));

/** Every file below the home folder, with what would change if somebody touched it. */
function snapshot(folder = home, found: string[] = []): string {
  for (const name of readdirSync(folder).sort()) {
    const path = join(folder, name), stat = lstatSync(path);
    if (stat.isDirectory()) snapshot(path, found);
    else if (stat.isSymbolicLink()) found.push(`${path} -> ${readlinkSync(path)}`);
    else found.push(`${path} ${stat.mode} ${stat.mtimeMs} ${createHash("sha1").update(readFileSync(path)).digest("hex")}`);
  }
  return found.join("\n");
}

/** Doctor in a terminal of its own, which the live test of the wake hook needs. */
function inTerminal(env: Record<string, string> = {}): string {
  const argv = [process.execPath, "--import", LOADER, join(repo, "cli.ts"), "doctor"];
  const quoted = argv.map((word) => `'${word}'`).join(" ");
  const [program, ...args] = process.platform === "darwin" ? ["/usr/bin/script", "-q", "/dev/null", ...argv] : ["script", "-qec", quoted, "/dev/null"];
  return spawnSync(program, args, { cwd: home, env: { ...b.env, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 40_000 }).stdout.replaceAll("\r", "");
}

const post = async (path: string, body: object, headers: Record<string, string> = {}) => (await fetch(url + path, {
  method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", Connection: "close", ...headers },
}).then((r) => r.json())) as any;

/** Lines about one check. */
const about = (out: string, id: string) => out.split("\n").filter((l) => l.slice(6).startsWith(`${id} `));

const started: ReturnType<typeof spawn>[] = [];
/** Starts node with a program that stays until the end of the test. */
const node = (code: string, ...args: string[]) => {
  const child = spawn(process.execPath, ["-e", code, ...args], { stdio: "ignore" });
  started.push(child);
  return child;
};
let oldBroker: ReturnType<typeof spawn> | undefined;
try {
  let r = doctor();
  check("an empty home: nothing configured, and no broker is a failure", r.code === 1 && ["claude", "codex", "os", "grok"].every((n) => line(r.out, "-", `config.${n}`, "not configured"))
    && line(r.out, "FAIL", "broker", "unreachable") && line(r.out, "-", "database"), r.all);
  check("doctor starts no broker and creates nothing", readdirSync(home).length === 0, readdirSync(home).join());

  // On Node 22 loading it prints a warning, which must not stand above the output of every command.
  const loads = spawnSync(process.execPath, ["--import", LOADER, "--input-type=module", "-e",
    `process.argv = ["", "", "version"]; await import(${JSON.stringify(pathToFileURL(join(repo, "cli.ts")).href)}); console.log(process.moduleLoadList.filter((m) => /sqlite/.test(m)).length);`], { env: b.env, encoding: "utf8" });
  check("only doctor loads SQLite", /^\d+\.\d+\.\d+\n0\n$/.test(loads.stdout), loads.stdout + loads.stderr);

  check("install for the three runtimes", run(["install", "--claude", "--codex", "--grok"]).code === 0);
  check("the broker starts", run(["start"]).code === 0);
  let before = snapshot();
  r = doctor();
  check("a fresh installation has no failure", r.code === 0 && r.out.includes("0 failures"), r.all);
  check("the configurations are as installed", ["claude", "codex", "grok"].every((n) => line(r.out, "OK", `config.${n}`)) && r.out.includes('policy "never"')
    && line(r.out, "OK", "config.checkout") && line(r.out, "OK", "install"), r.all);
  check("the configured hooks pass their live test", ["claude", "codex", "grok"].every((n) => line(r.out, "OK", `hook.${n}`)), r.all);
  check("without a terminal the wake test is skipped and doctor says so", line(r.out, "-", "hook.wait", "run cct doctor in a terminal"), r.all);
  check("no hook has run yet", line(r.out, "WARN", "hook.fired", "run /hooks in Codex"), r.all);
  check("broker, version, sessions, auth and database", line(r.out, "OK", "broker", "PID ") && line(r.out, "OK", "broker.version", "protocol 2")
    && line(r.out, "OK", "sessions", "0 older than") && line(r.out, "OK", "auth", "strict") && line(r.out, "OK", "database", "schema 1"), r.all);
  // The log and the files of SQLite belong to the running broker.
  const own = (text: string) => text.split("\n").filter((l) => !/broker\.log|cct\.db|lock\.db/.test(l)).join("\n");
  check("doctor changes no file", own(snapshot()) === own(before), snapshot());

  let out = inTerminal();
  check("in a terminal the wake hook is tested", line(out, "OK", "hook.wait"), out);
  writeFileSync(join(repo, "wait.sh"), "#!/bin/bash\nexit 0\n");
  out = inTerminal();
  check("a wake hook that does not wake fails", line(out, "FAIL", "hook.wait"), out);
  copyFileSync(join(REPO, "wait.sh"), join(repo, "wait.sh"));

  mkdirSync(join(dir, "fired"), { recursive: true });
  for (const name of ["claude.Stop", "codex.PreToolUse", "grok.Stop"]) writeFileSync(join(dir, "fired", name), "");
  utimesSync(join(dir, "fired/codex.PreToolUse"), 1e9, 1e9);
  r = doctor();
  check("a hook mark shows when it ran", line(r.out, "OK", "hook.fired", "claude: Stop") && line(r.out, "OK", "hook.fired", "grok: Stop"), r.all);
  check("a mark from before the last change of the hooks does not count", line(r.out, "WARN", "hook.fired", "codex: no CCT hook has run since 20")
    && r.out.includes("UTC. Use Codex once; if this stays, run /hooks in Codex and approve the CCT hooks."), r.all);

  // --- sessions ---
  const auth = { Authorization: `Bearer ${readFileSync(join(dir, "token"), "utf8").trim()}` };
  const registered = await post("/register", { pid: process.pid, pid_start: pidStart(), cwd: work, name: "ann", runtime: "claude", session_key: "k1" }, auth);
  // The command line of a session of 0.2.x that runs from a checkout.
  const checkout = join(work, "old cct");
  mkdirSync(join(checkout, ".git"), { recursive: true });
  const server = node("setInterval(() => {}, 1e6)", join(checkout, "server.ts"));
  await post("/register", { pid: server.pid, pid_start: pidStart(server.pid), cwd: work, name: "bob", runtime: "codex", session_key: "k2" }, auth);
  mkdirSync(join(dir, "sessions"), { recursive: true });
  const state = (wake: string, pools: number) => writeFileSync(join(dir, "sessions", `1.${process.pid}.state`), `1|claude|${registered.data.id}|0|0|0|${wake}||${pools}|0\n`);
  state("0", 1);
  r = doctor();
  check("sessions without version are listed as old, with their code", line(r.out, "WARN", "sessions", "2 sessions, 2 older than 0.3.0. Restart them to finish the update.")
    && r.out.includes(`ann/${registered.data.id}  claude  ${work}  code: unknown`) && r.out.includes(`  codex  ${work}  code: ${checkout} (git checkout)`), r.all);
  check("a session with a pool that nothing can wake", line(r.out, "WARN", "waiter", `1 sessions cannot be woken: ann/${registered.data.id}`), r.all);
  state("1", 1);
  const ready = doctor();
  state("0", 0);
  const alone = doctor();
  check("a session that can be woken, or has neither mail nor a pool, is fine", line(ready.out, "OK", "waiter") && line(alone.out, "OK", "waiter"), ready.all + alone.all);
  rmSync(join(dir, "sessions", `1.${process.pid}.state`));

  // --- the broker ---
  const noted = readFileSync(join(dir, "broker.json"), "utf8");
  writeFileSync(join(dir, "broker.json"), JSON.stringify({ ...JSON.parse(noted), pid: 1 }));
  r = doctor();
  check("a local URL that answers without its broker.json", line(r.out, "WARN", "broker", "cct config set remote true"), r.all);
  writeFileSync(join(dir, "broker.json"), noted);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ remote: true, token: "w".repeat(20) }));
  r = doctor();
  check("a wrong token", r.code === 1 && about(r.out, "broker").length === 1 && line(r.out, "FAIL", "broker", "token is wrong") && !r.out.includes("w".repeat(20)) && line(r.out, "-", "database", "another machine"), r.all);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ host: "0.0.0.0" }));
  r = doctor();
  check("a network address without a token", line(r.out, "FAIL", "auth", "needs a token"), r.all);
  writeFileSync(join(dir, "config.json"), "{");
  r = doctor({ CCT_TOKEN: "v".repeat(20) });
  check("a damaged config.json; a token of the environment is shown masked", r.code === 1 && about(r.out, "broker").length === 1 && line(r.out, "FAIL", "broker", "config.json is damaged"), r.all);
  rmSync(join(dir, "config.json"));
  r = doctor({ CCT_TOKEN: "v".repeat(20) });
  check("a variable that wins is named, a token only by its first characters", line(r.out, "OK", "broker", "environment wins: CCT_TOKEN=vvvv...") && !r.out.includes("vvvvv"), r.all);

  // --- broken installations ---
  rmSync(join(repo, "dist/server.js"));
  r = doctor();
  check("a configured path that is gone", r.code === 1 && line(r.out, "FAIL", "config.claude", "dist/server.js") && line(r.out, "FAIL", "install") && r.out.includes("dist/ is missing"), r.all);
  writeFileSync(join(repo, "dist/server.js"), "");

  const toml = join(home, ".codex/config.toml"), kept = readFileSync(toml, "utf8");
  writeFileSync(toml, `${kept}x = """\n`);
  r = doctor();
  check("a file that cannot be parsed", r.code === 1 && line(r.out, "FAIL", "config.codex", "config.toml"), r.all);
  writeFileSync(toml, kept.replace("timeout = 5", "timeout = 4"));
  r = doctor();
  check("a configuration that differs gets a warning", r.code === 0 && line(r.out, "WARN", "config.codex", "run: cct install --codex"), r.all);
  writeFileSync(toml, kept);

  const json = join(home, ".claude.json"), entry = readFileSync(json, "utf8");
  writeFileSync(json, entry.replace('"env": {}', '"env": { "CCT_BROKER": "http://elsewhere:1" }'));
  r = doctor();
  check("an address in the environment of an entry that differs from config.json", line(r.out, "WARN", "config.claude", "Kept CCT_BROKER"), r.all);
  writeFileSync(json, `{"mcpServers":{"cct":{"env":{"CCT_TOKEN": 'secretsecret'}}}}`);
  r = doctor();
  check("the report about a damaged file quotes nothing of it", line(r.out, "FAIL", "config.claude", ".claude.json") && !r.all.includes("secret"), r.all);
  writeFileSync(json, entry);

  // The entries of a project, which name another installation in a checkout.
  const project = join(work, "project");
  mkdirSync(join(project, ".claude"), { recursive: true });
  writeFileSync(join(checkout, "hook.sh"), "#!/bin/bash\n");
  writeFileSync(join(checkout, "package.json"), '{"name": "@omicsos/cct"}');
  writeFileSync(join(project, ".claude/settings.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: `"${join(checkout, "hook.sh")}"` }] }] } }));
  r = cli(repo, ["doctor"], b.env, project);
  check("the entries of a project are judged beside those of the user", line(r.out, "OK", "config.claude") && line(r.out, "WARN", "config.claude", "run: cct install --project --claude")
    && line(r.out, "WARN", "config.checkout", checkout) && line(r.out, "OK", "hook.claude") && line(r.out, "FAIL", "hook.claude", checkout), r.all);

  writeFileSync(join(repo, "hook.sh"), spawnSync("git", ["-C", REPO, "show", "v0.2.10:hook.sh"], { encoding: "utf8" }).stdout);
  r = doctor();
  check("the hook of 0.2.10 does not block", r.code === 1 && line(r.out, "FAIL", "hook.claude", "did not block on a synthetic unread message. Run: cct install --claude"), r.all);
  writeFileSync(join(repo, "hook.sh"), "#!/bin/bash\necho '{\"decision\":\"block\"}'\n");
  r = doctor();
  check("a hook that always blocks fails too", line(r.out, "FAIL", "hook.claude", "does not stay quiet"), r.all);
  writeFileSync(join(repo, "hook.sh"), `#!/bin/bash\necho $$ >> '${work}/hanging'\nsleep 60 & echo $! >> '${work}/hanging'\nwait\n`);
  r = doctor();
  const hanging = readFileSync(join(work, "hanging"), "utf8").trim().split("\n").map(Number);
  check("a hook that hangs fails, and none of its processes stays", line(r.out, "FAIL", "hook.claude", "did not block") && hanging.length === 2 && !hanging.some(alive), r.all + hanging);
  copyFileSync(join(REPO, "hook.sh"), join(repo, "hook.sh"));

  // --- os, whose entries are written by hand here, because its installer needs the os package ---
  const agent = join(home, ".os/agent"), adapter = join(home, ".pi/agent");
  mkdirSync(agent, { recursive: true });
  mkdirSync(adapter, { recursive: true });
  const os = (env: Record<string, string>, extension = join(repo, "os-extension.ts")) => {
    writeFileSync(join(agent, "settings.json"), JSON.stringify({ extensions: [extension] }));
    writeFileSync(join(adapter, "mcp.json"), JSON.stringify({ mcpServers: { cct: { command: process.execPath, args: [join(repo, "dist/server.js")], env } } }));
    return doctor().out;
  };
  const env = { CCT_RUNTIME: "os", CCT_OS_INBOX_BODY: "1" };
  out = os(env);
  check("os as installed", line(out, "OK", "config.os"), out);
  out = os({ ...env, CCT_BROKER: "http://elsewhere:1" });
  check("os with another address in its entry", line(out, "WARN", "config.os", "Kept CCT_BROKER"), out);
  out = os({});
  check("os with an entry that differs", line(out, "WARN", "config.os", "run: cct install --os"), out);
  out = os(env, join(work, "cct-gone/os-extension.ts"));
  check("os with an extension that is gone", line(out, "FAIL", "config.os", "cct-gone/os-extension.ts"), out);
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ extensions: [join(repo, "os-extension.ts"), join(repo, "os-mcp-extension.ts")] }));
  out = doctor().out;
  check("os with the wrapper, but without the record of what it wraps", line(out, "FAIL", "config.os", "cct-adapter.json"), out);
  rmSync(join(home, ".os"), { recursive: true });
  rmSync(join(home, ".pi"), { recursive: true });

  // --- a checkout ---
  mkdirSync(join(repo, ".git"));
  r = doctor();
  check("a configured path in a checkout", line(r.out, "WARN", "config.checkout", repo) && !r.out.includes("(--dev)"), r.all);
  const install = join(dir, "install.json"), installed = readFileSync(install, "utf8");
  writeFileSync(install, installed.replaceAll('"dev": false', '"dev": true'));
  r = doctor();
  check("  that was installed with --dev", line(r.out, "WARN", "config.checkout", "(--dev)"), r.all);
  writeFileSync(install, JSON.stringify({ runtimes: { codex: { hooks_changed_at: 5e12 } } }));
  r = doctor();
  check("doctor itself fails: exit code 2", r.code === 2 && r.err.startsWith("cct doctor crashed: "), `${r.code} ${r.all}`);
  writeFileSync(install, installed);
  rmSync(join(repo, ".git"), { recursive: true });

  // --- stopped broker, and the one of 0.2.10 ---
  check("the broker stops", run(["kill"]).code === 0);
  before = snapshot();
  r = doctor();
  check("with the broker stopped doctor reads the database and writes nothing", line(r.out, "OK", "database", "schema 1") && snapshot() === before, r.all + snapshot());

  const db = join(dir, "cct.db"), good = readFileSync(db);
  writeFileSync(db, Buffer.from(good).fill(0x41, 4_096, 12_288));
  r = doctor();
  check("a damaged database", line(r.out, "FAIL", "database"), r.all);
  writeFileSync(db, good);

  for (const name of readdirSync(dir).filter((n) => /^(cct\.db|broker\.|backups|token)/.test(n))) rmSync(join(dir, name), { recursive: true, force: true });
  oldBroker = spawn(process.execPath, ["--import", LOADER, join(old, "broker.ts")], { env: b.env, stdio: "ignore" });
  await until("the old broker answers", async () => (await fetch(`${url}/health`, { headers: { Connection: "close" } })).ok);
  r = doctor();
  check("against 0.2.10: older, sessions and auth unknown, no failure", r.code === 0 && line(r.out, "OK", "broker", "PID ") && line(r.out, "WARN", "broker.version", "messages arrive by polling")
    && line(r.out, "-", "sessions", "unknown") && line(r.out, "-", "auth") && line(r.out, "OK", "database", "schema 0"), r.all);
  check("doctor left the old broker running", oldBroker.exitCode === null && statSync(join(dir, "cct.db")).size > 0);
  // A tunnel to such a broker: this machine has only the program that forwards the port.
  const tunnel = await freePort();
  node(`require("net").createServer((c) => { const to = require("net").connect(${port}, "127.0.0.1"); c.pipe(to).pipe(c); c.on("error", () => {}); to.on("error", () => {}); }).listen(${tunnel}, "127.0.0.1")`, "secret-argument");
  await until("the tunnel answers", async () => (await fetch(`http://127.0.0.1:${tunnel}/health`, { headers: { Connection: "close" } })).ok);
  r = doctor({ CCT_PORT: String(tunnel) });
  check("a tunnel to 0.2.10 gets the hint, and the command line of the stranger is not shown", r.code === 0 && line(r.out, "WARN", "broker", "cct config set remote true") && !r.out.includes("secret-argument"), r.all);
} finally {
  for (const child of [oldBroker, ...started]) child?.kill("SIGKILL");
  run(["kill", "--force"]);
  b.remove();
  rmSync(work, { recursive: true, force: true });
}
finish();
