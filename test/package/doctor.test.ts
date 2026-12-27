// `cct doctor` against installations in private homes, with the real broker and the broker of 0.2.10.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { freePort, REPO, until } from "../harness/env.ts";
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

let oldBroker: ReturnType<typeof spawn> | undefined;
try {
  let r = doctor();
  check("an empty home: nothing configured, and no broker is a failure", r.code === 1 && ["claude", "codex", "os", "grok"].every((n) => line(r.out, "-", `config.${n}`, "not configured"))
    && line(r.out, "FAIL", "broker", "unreachable") && line(r.out, "-", "database"), r.all);
  check("doctor starts no broker and creates nothing", readdirSync(home).length === 0, readdirSync(home).join());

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
  r = doctor();
  check("a hook mark shows when it ran", line(r.out, "OK", "hook.fired", "codex: PreToolUse") && line(r.out, "OK", "hook.fired", "claude: Stop"), r.all);

  // --- sessions ---
  const auth = { Authorization: `Bearer ${readFileSync(join(dir, "token"), "utf8").trim()}` };
  const start = spawnSync("ps", ["-o", "lstart=", "-p", String(process.pid)], { encoding: "utf8" }).stdout.trim().replace(/\s+/g, "_");
  const registered = await post("/register", { pid: process.pid, pid_start: start, cwd: work, name: "ann", runtime: "claude", session_key: "k1" }, auth);
  mkdirSync(join(dir, "sessions"), { recursive: true });
  writeFileSync(join(dir, "sessions", `1.${process.pid}.state`), `1|claude|${registered.data.id}|0|0|0|0||1|0\n`);
  r = doctor();
  check("a session without version is listed as old", line(r.out, "WARN", "sessions", "1 sessions, 1 older than") && r.out.includes(`ann/${registered.data.id}  claude  ${work}  code: unknown`), r.all);
  check("a session with a pool that nothing can wake", line(r.out, "WARN", "waiter", `1 sessions cannot be woken: ann/${registered.data.id}`), r.all);
  rmSync(join(dir, "sessions", `1.${process.pid}.state`));

  // --- the broker ---
  const noted = readFileSync(join(dir, "broker.json"), "utf8");
  writeFileSync(join(dir, "broker.json"), JSON.stringify({ ...JSON.parse(noted), pid: 1 }));
  r = doctor();
  check("a local URL that answers without its broker.json", line(r.out, "WARN", "broker", "cct config set remote true"), r.all);
  writeFileSync(join(dir, "broker.json"), noted);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ remote: true, token: "w".repeat(20) }));
  r = doctor();
  check("a wrong token", r.code === 1 && line(r.out, "FAIL", "broker", "token is wrong") && !r.out.includes("w".repeat(20)) && line(r.out, "-", "database", "another machine"), r.all);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ host: "0.0.0.0" }));
  r = doctor();
  check("a network address without a token", line(r.out, "FAIL", "auth", "needs a token"), r.all);
  rmSync(join(dir, "config.json"));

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
  writeFileSync(json, entry);

  writeFileSync(join(repo, "hook.sh"), spawnSync("git", ["-C", REPO, "show", "v0.2.10:hook.sh"], { encoding: "utf8" }).stdout);
  r = doctor();
  check("the hook of 0.2.10 does not block", r.code === 1 && line(r.out, "FAIL", "hook.claude", "did not block on a synthetic unread message. Run: cct install --claude"), r.all);
  writeFileSync(join(repo, "hook.sh"), "#!/bin/bash\necho '{\"decision\":\"block\"}'\n");
  r = doctor();
  check("a hook that always blocks fails too", line(r.out, "FAIL", "hook.claude", "does not stay quiet"), r.all);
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
  rmSync(join(home, ".os"), { recursive: true });
  rmSync(join(home, ".pi"), { recursive: true });

  // --- a checkout ---
  mkdirSync(join(repo, ".git"));
  r = doctor();
  check("a configured path in a checkout", line(r.out, "WARN", "config.checkout", repo), r.all);
  rmSync(join(repo, ".git"), { recursive: true });

  // --- stopped broker, and the one of 0.2.10 ---
  check("the broker stops", run(["kill"]).code === 0);
  before = snapshot();
  r = doctor();
  check("with the broker stopped doctor reads the database and writes nothing", line(r.out, "OK", "database", "schema 1") && snapshot() === before, r.all + snapshot());

  for (const name of readdirSync(dir).filter((n) => /^(cct\.db|broker\.|backups|token)/.test(n))) rmSync(join(dir, name), { recursive: true, force: true });
  oldBroker = spawn(process.execPath, ["--import", LOADER, join(old, "broker.ts")], { env: b.env, stdio: "ignore" });
  await until("the old broker answers", async () => (await fetch(`${url}/health`, { headers: { Connection: "close" } })).ok);
  r = doctor();
  check("against 0.2.10: older, sessions and auth unknown, no failure", r.code === 0 && line(r.out, "OK", "broker", "PID ") && line(r.out, "WARN", "broker.version", "messages arrive by polling")
    && line(r.out, "-", "sessions", "unknown") && line(r.out, "-", "auth") && line(r.out, "OK", "database", "schema 0"), r.all);
  check("doctor left the old broker running", oldBroker.exitCode === null && statSync(join(dir, "cct.db")).size > 0);
} finally {
  oldBroker?.kill("SIGKILL");
  run(["kill", "--force"]);
  b.remove();
  rmSync(work, { recursive: true, force: true });
}
finish();
