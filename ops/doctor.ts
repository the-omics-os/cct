// `cct doctor`: says what of the installation works. It starts and stops nothing and writes only into a temporary folder
// of its own.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { otherStates, read } from "../session/files.ts";
import { BrokerClient, BrokerUnreachable } from "../shared/client.ts";
import {
  CONFIG_PATH, DB_PATH, CCT_DIR, FIRED_DIR, INSTALL_PATH, brokerAddress, configDamaged, readConfig,
} from "../shared/constants.ts";
import { duration, peerLabel } from "../shared/message-text.ts";
import { readOsAdapterConfig, resolveOsAgentDir, resolveOsExtensionPath } from "../shared/os-adapter-config.ts";
import { HOOK_LINK, IS_CHECKOUT, PKG_ROOT } from "../shared/paths.ts";
import type { HealthResponse, StatusResponse } from "../shared/types.ts";
import { VERSION } from "../shared/version.ts";
import { osStatus, versionLine } from "./commands.ts";
import { demandedToken, mask, plainHttpWarning } from "./config.ts";
import { changes, Fail, isOwnedFile, ownedScript, plan, readText } from "./files.ts";
import { claude, claudePaths } from "./install/claude.ts";
import { codex, codexConfig } from "./install/codex.ts";
import { jsonAt, rowsOf, withoutCopies, type Change, type Context, type InstallState, type Notes } from "./install/common.ts";
import { grok, grokDir, grokHooksFile } from "./install/grok.ts";
import { adapterDir } from "./install/os.ts";
import { brokerFile, findBroker, isLoopback } from "./lifecycle.ts";
import { entry, parseToml, stringValue } from "./toml-edit.ts";

type Level = "OK" | "WARN" | "FAIL" | "-";
type Hooked = "claude" | "codex" | "grok";

const count = { WARN: 0, FAIL: 0 };

/** More lines in `text` are printed under the first one. */
function say(level: Level, id: string, text: string): void {
  if (level === "WARN" || level === "FAIL") count[level]++;
  console.log(`${level.padEnd(5)} ${id.padEnd(15)} ${text.replaceAll("\n", `\n${" ".repeat(22)}`)}`);
}

/** JSON.parse quotes the text around a mistake, and that can be a piece of a token. */
const unquoted = (text: string) => text.replace(/, (\.{3})?".*?"(\.{3})? is not valid JSON/gs, " is not valid JSON");
const message = (error: unknown) => unquoted((error as Error).message);
const NAMES: Record<Hooked, string> = { claude: "Claude Code", codex: "Codex", grok: "grok" };

// --- The installation ---

function installState(): Partial<InstallState["runtimes"]> {
  try {
    return (jsonAt(INSTALL_PATH) as InstallState).runtimes ?? {};
  } catch (error) {
    say("FAIL", "install", message(error));
    return {};
  }
}

function install(): void {
  const [major, minor] = process.versions.node.split(".").map(Number);
  const problems: string[] = [];
  if (major < 22 || (major === 22 && minor < 19)) problems.push("Node 22.19 or newer is needed");
  if (!IS_CHECKOUT && ["server", "broker", "cli"].some((name) => !existsSync(join(PKG_ROOT, "dist", `${name}.js`)))) {
    problems.push("dist/ is missing in this release; install it again");
  }
  let linked = false;
  try { linked = lstatSync(HOOK_LINK).isSymbolicLink(); } catch {}
  if (linked && !existsSync(HOOK_LINK)) problems.push(`${HOOK_LINK} points to a folder that is gone. Run: cct install`);
  const found = `${VERSION} ${IS_CHECKOUT ? "checkout" : "release"} in ${PKG_ROOT}, Node ${process.versions.node}`;
  say(problems.length ? "FAIL" : "OK", "install", [found, ...problems].join("\n"));
}

interface Configured {
  runtime: "claude" | "codex" | "os" | "grok";
  /** Files that the entries name: servers, loaders, hook scripts and extensions. */
  files: string[];
  commands: string[];
  hooks: string[];
}

const onPath = (command: string) => isAbsolute(command)
  ? existsSync(command)
  : (process.env.PATH ?? "").split(delimiter).some((dir) => dir && existsSync(join(dir, command)));

/** The arguments of a server entry that name a file. */
const argumentFiles = (args: unknown): string[] => (Array.isArray(args) ? args : []).flatMap((arg) => {
  if (typeof arg !== "string") return [];
  if (arg.startsWith("file:")) return [fileURLToPath(arg)];
  return isAbsolute(arg) && /\.[cm]?[jt]s$/.test(arg) ? [arg] : [];
});

/** The hook commands of ours in the JSON form of Claude and grok. */
const jsonHooks = (value: Record<string, any>): string[] => Object.values<any>(value.hooks ?? {})
  .flatMap((list) => (Array.isArray(list) ? list : []))
  .flatMap((item) => item?.hooks ?? [])
  .map((hook) => hook?.command)
  .filter((command): command is string => ownedScript(command) !== undefined);

function configured(runtime: Configured["runtime"], server: any, hooks: string[], extra: string[] = []): Configured {
  return {
    runtime,
    hooks,
    commands: typeof server?.command === "string" ? [server.command] : [],
    files: [...argumentFiles(server?.args), ...hooks.map((command) => ownedScript(command)!), ...extra],
  };
}

/**
 * Says whether the files of a runtime are what `cct install` would write now. The installer itself answers that: it plans
 * its edits, and nothing is written.
 */
function judge(found: Configured, change: Change | null, extra: { warnings?: string[]; note?: string; project?: boolean } = {}): void {
  const { runtime } = found, id = `config.${runtime}`, repair = `cct install ${extra.project ? "--project " : ""}--${runtime}`;
  const missing = [...found.commands.filter((command) => !onPath(command)), ...found.files.filter((file) => !existsSync(file))];
  const planned = change?.edits.map(plan) ?? [];
  const notes: Notes = change ? (typeof change.notes === "function" ? change.notes(false) : change.notes) : [];
  const warnings = [...notes.filter((note): note is string => typeof note === "string" && note.startsWith("Kept ")), ...extra.warnings ?? []];
  const note = extra.note ? `\n${extra.note}` : "";
  if (missing.length) return say("FAIL", id, `does not exist: ${[...new Set(missing)].join(", ")}. Run: ${repair}${note}`);
  if (planned.some(changes)) warnings.unshift(`differs from what this installation writes. run: ${repair}`);
  say(warnings.length ? "WARN" : "OK", id, (warnings.join("\n") || "as installed") + note);
}

const context = (runtime: Configured["runtime"], dev: boolean, project = false): Context => ({
  install: true, project, dev, dryRun: false, dir: dev || project ? PKG_ROOT : HOOK_LINK, selected: [runtime],
});

function claudeScope(state: Partial<InstallState["runtimes"]>, project: boolean): Configured | undefined {
  const paths = claudePaths(project);
  const server = jsonAt(paths.json).mcpServers?.cct, hooks = jsonHooks(jsonAt(paths.settings));
  if (!server && !hooks.length) return;
  const found = configured("claude", server, hooks);
  judge(found, claude(context("claude", state.claude?.dev ?? IS_CHECKOUT, project)), { project });
  return found;
}

function claudeConfig(state: Partial<InstallState["runtimes"]>): Configured | undefined {
  const user = claudeScope(state, false);
  // In the home folder both scopes are the same files.
  const project = claudePaths(true).json === claudePaths(false).json ? undefined : claudeScope(state, true);
  // A session loads both, so both are tested.
  return user && project ? { ...user, files: [...user.files, ...project.files], hooks: [...user.hooks, ...project.hooks] } : user ?? project;
}

const CODEX_NOTE = 'Codex reads CCT mail without asking; sending needs approval, so policy "never" refuses it.';

function codexRuntime(state: Partial<InstallState["runtimes"]>): Configured | undefined {
  const path = codexConfig(), text = readText(path);
  if (text === null) return;
  const toml = parseToml(path, text);
  const value = (table: (typeof toml.tables)[number] | undefined, key: string) => table && entry(table, key)?.value;
  const server = toml.tables.find((t) => t.name === "mcp_servers.cct");
  const hooks = toml.tables.filter((t) => t.array && /^hooks\.[^.]+\.hooks$/.test(t.name))
    .map((t) => stringValue(value(t, "command"))).filter((command): command is string => command !== undefined && ownedScript(command) !== undefined);
  if (!server && !hooks.length) return;
  const args = [...(value(server, "args") ?? "").matchAll(/"(?:[^"\\]|\\.)*"|'[^']*'/g)].map((match) => stringValue(match[0]));
  const found = configured("codex", { command: stringValue(value(server, "command")), args }, hooks);
  judge(found, codex(context("codex", state.codex?.dev ?? IS_CHECKOUT)), { note: CODEX_NOTE });
  return found;
}

function grokRuntime(state: Partial<InstallState["runtimes"]>): Configured | undefined {
  const tomlPath = join(grokDir(), "config.toml"), text = readText(tomlPath);
  const toml = parseToml(tomlPath, text ?? "");
  const server = toml.tables.find((t) => t.name === "mcp_servers.cct");
  const status = toml.tables.find((t) => t.name === "ui.status_line");
  const statusScript = stringValue(status && entry(status, "command")?.value)?.replace(/^(\/bin\/)?bash\s+/, "").replace(/^"|"$/g, "");
  const ourStatus = statusScript && basename(statusScript) === "statusline-grok.sh" ? [statusScript] : [];
  const hookText = readText(grokHooksFile());
  const hooks = hookText?.includes("hook-grok.sh") ? jsonHooks(jsonAt(grokHooksFile())) : [];
  if (!hooks.length && !server && !ourStatus.length) return;
  const value = (key: string) => server && entry(server, key)?.value;
  const args = [...(value("args") ?? "").matchAll(/"(?:[^"\\]|\\.)*"|'[^']*'/g)].map((match) => stringValue(match[0]));
  const found = configured("grok", { command: stringValue(value("command")), args }, hooks, ourStatus);
  judge(found, grok(context("grok", state.grok?.dev ?? IS_CHECKOUT)));
  return found;
}

/** os is judged by what `cct status` knows: its installer prints and refuses while it plans. */
function osRuntime(): Configured | undefined {
  const os = osStatus();
  if (os.errors.length) {
    say("FAIL", "config.os", unquoted(os.errors.join("\n")));
    return;
  }
  const extensions: unknown[] = jsonAt(join(resolveOsAgentDir(), "settings.json")).extensions ?? [];
  const server = jsonAt(join(adapterDir(), "mcp.json")).mcpServers?.cct;
  const own = extensions.filter((item): item is string => typeof item === "string").map((item) => resolveOsExtensionPath(item))
    .filter((path) => isOwnedFile(path, ["os-extension.ts", "os-inbox-extension.ts", "os-mcp-extension.ts"]));
  if (!own.length && !server) return;
  const found = configured("os", server, [], own);
  const notes: Notes = [];
  withoutCopies(server?.env ?? {}, os.mcp_path, notes);
  const copies = ["CCT_BROKER", "CCT_TOKEN"].filter((name) => server?.env?.[name] !== undefined && !notes.some((note) => String(note).includes(name)));
  const warnings = [
    ...notes.map(String),
    ...(copies.length ? [`${os.mcp_path} holds a copy of ${copies.join(" and ")}. run: cct install --os`] : []),
    ...(os.connected && !os.stale ? [] : ["differs from what this installation writes. run: cct install --os"]),
  ];
  try {
    if (os.wrapper) readOsAdapterConfig(); // the wrapper needs it to find the adapter that it wraps
    judge(found, null, { warnings });
  } catch (error) {
    say("FAIL", "config.os", message(error));
  }
  return found;
}

function configurations(state: Partial<InstallState["runtimes"]>): Configured[] {
  const checks = {
    claude: () => claudeConfig(state), codex: () => codexRuntime(state), os: osRuntime, grok: () => grokRuntime(state),
  };
  return Object.entries(checks).flatMap(([runtime, check]) => {
    const before = count.FAIL;
    try {
      const found = check();
      if (found) return [found];
      if (count.FAIL === before) say("-", `config.${runtime}`, "not configured");
    } catch (error) {
      say("FAIL", `config.${runtime}`, message(error));
    }
    return [];
  });
}

function checkouts(all: readonly Configured[], state: Partial<InstallState["runtimes"]>): void {
  const found = new Map<string, boolean>();
  for (const { runtime, files } of all) {
    for (const file of files.filter((path) => existsSync(path))) {
      let root = dirname(realpathSync(file));
      if (basename(root) === "dist") root = dirname(root);
      // In a worktree .git is a file.
      if (existsSync(join(root, ".git"))) found.set(root, found.get(root) || Boolean(state[runtime]?.dev));
    }
  }
  for (const [root, dev] of found) say("WARN", "config.checkout", `${root} is a git checkout: sessions run whatever branch is checked out there${dev ? " (--dev)" : ""}`);
  if (!found.size) say(all.length ? "OK" : "-", "config.checkout", all.length ? "no configured path is in a git checkout" : "nothing is configured");
}

// --- The hooks ---

// The wrapper stands for the agent program: the hook finds its state file by the PID of its parent. wait.sh reads that
// command line, so no word of it may look like the option of a one-shot run.
const WRAPPER = `k=\${3:-$$}; printf '%s\\n' "$4" > "$CCT_DIR/sessions/$k.$1.state"; /bin/bash "$2" "\${@:5}"; exit $?`;

/** Ends a process and everything it started, so that a hook that hangs does not stay. */
function killTree(pid: number): void {
  const rows = (spawnSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" }).stdout ?? "").split("\n").map((row) => row.trim().split(/\s+/).map(Number));
  const all = [pid];
  for (const parent of all) all.push(...rows.filter((row) => row[1] === parent).map(([child]) => child));
  for (const one of all) try { process.kill(one, "SIGKILL"); } catch {}
}

interface Trial { runtime: Hooked; script: string; line: string; input: object; ms: number; args?: string[]; env?: Record<string, string> }

/** Runs a hook against a state file of its own, in a folder of its own. `code` is null if it took too long. */
function trial({ runtime, script, line, input, ms, args = [], env = {} }: Trial): Promise<{ code: number | null; out: string; err: string }> {
  const dir = mkdtempSync(join(tmpdir(), "doctor-"));
  mkdirSync(join(dir, "sessions"), { mode: 0o700 });
  const key = runtime === "codex" ? "doctor-chat" : "";
  const child = spawn("/bin/bash", ["-c", WRAPPER, "doctor", String(process.pid), script, key, line, ...args],
    { env: { PATH: process.env.PATH, CCT_DIR: dir, ...env } });
  let out = "", err = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { err += chunk; });
  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify(input));
  return new Promise((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const end = (code: number | null) => {
      clearTimeout(timer);
      child.stdout.destroy();
      child.stderr.destroy();
      rmSync(dir, { recursive: true, force: true });
      resolve({ code, out, err });
    };
    timer = setTimeout(() => { killTree(child.pid!); end(null); }, ms);
    child.on("error", () => end(null));
    child.on("close", (code) => end(code));
  });
}

const unread = (runtime: Hooked, mail: boolean) => `1|${runtime}|doctor00|${mail ? "1|1|1|1|DM:1" : "0|0|0|1|"}`;

async function blocks(runtime: Hooked, script: string): Promise<void> {
  const id = `hook.${runtime}`, repair = `Run: cct install --${runtime}`;
  const run = (mail: boolean) => trial({
    runtime, script, line: unread(runtime, mail), ms: 2_000,
    input: { hook_event_name: "PreToolUse", session_id: "doctor-chat", tool_name: "Bash", tool_input: {} },
    env: runtime === "grok" ? { GROK_HOOK_EVENT: "pre_tool_use" } : {},
  });
  const loud = await run(true);
  // grok's hook never refuses a call, it adds a note.
  if (!loud.out.includes(runtime === "grok" ? '"additionalContext"' : '"decision":"block"')) {
    return say("FAIL", id, `${script} did not block on a synthetic unread message. ${repair}`);
  }
  const quiet = await run(false);
  if (quiet.out || quiet.code !== 0) return say("FAIL", id, `${script} does not stay quiet without unread messages. ${repair}`);
  say("OK", id, runtime === "grok" ? `${script} tells of unread messages` : `${script} blocks on unread messages`);
}

async function wakes(script: string): Promise<void> {
  const tty = spawnSync("ps", ["-o", "tty=", "-p", String(process.pid)], { encoding: "utf8" }).stdout?.trim() ?? "";
  if (["", "-", "?", "??"].includes(tty)) return say("-", "hook.wait", "skipped, no terminal: run cct doctor in a terminal to test waking");
  const { code, err } = await trial({
    runtime: "claude", script, line: unread("claude", true), ms: 10_000, args: ["--hook"],
    input: { hook_event_name: "Stop", session_id: "doctor-chat" }, env: { CLAUDE_CODE_ENTRYPOINT: "cli" },
  });
  if (code === 2 && err.startsWith("New CCT mail, not an error: message #1 arrived")) return say("OK", "hook.wait", `${script} wakes an idle session`);
  say("FAIL", "hook.wait", `${script} did not wake on a synthetic unread message. Run: cct install --claude`);
}

const SCRIPTS: Record<Hooked, string> = { claude: "hook.sh", codex: "hook-codex.sh", grok: "hook-grok.sh" };

async function liveHooks(all: readonly Configured[]): Promise<void> {
  for (const runtime of Object.keys(SCRIPTS) as Hooked[]) {
    const found = all.find((item) => item.runtime === runtime);
    // Only a file of ours that is there is run, never the configured command line.
    const scripts = (name: string) => new Set(found?.hooks.map((command) => ownedScript(command)!).filter((path) => basename(path) === name && existsSync(path)));
    const busy = scripts(SCRIPTS[runtime]);
    for (const script of busy) await blocks(runtime, script);
    if (!busy.size) say("-", `hook.${runtime}`, found ? "no CCT hook to test" : "not configured");
    if (runtime !== "claude") continue;
    const waiters = scripts("wait.sh");
    for (const script of waiters) await wakes(script);
    if (!waiters.size) say("-", "hook.wait", found ? "no CCT wake hook to test" : "not configured");
  }
}

/** Every hook updates the time of a file when it runs. For Codex that is the only sign that its user approved it. */
function fired(all: readonly Configured[], state: Partial<InstallState["runtimes"]>): void {
  for (const runtime of Object.keys(SCRIPTS) as Hooked[]) {
    if (!all.some((item) => item.runtime === runtime && item.hooks.length)) {
      say("-", "hook.fired", `${runtime}: not configured`);
      continue;
    }
    const since = state[runtime]?.hooks_changed_at ?? null;
    const last = rowsOf(runtime).flatMap(({ event }) => {
      try { return [{ event, at: statSync(join(FIRED_DIR, `${runtime}.${event}`)).mtimeMs }]; } catch { return []; }
    });
    const seen = last.map(({ event, at }) => `${event} ${duration(Date.now() - at)} ago`).join(", ");
    if (last.some(({ at }) => at >= (since ? Date.parse(since) : 0))) {
      say("OK", "hook.fired", `${runtime}: ${seen}`);
      continue;
    }
    const when = since ? `since ${since.slice(0, 16).replace("T", " ")} UTC` : "yet";
    const next = runtime === "codex"
      ? "Use Codex once; if this stays, run /hooks in Codex and approve the CCT hooks."
      : `Use ${NAMES[runtime]} once; if this stays, run: cct install --${runtime}`;
    say("WARN", "hook.fired", `${runtime}: no CCT hook has run ${when}. ${next}`);
  }
}

// --- The broker and its sessions ---

interface Broker { health?: HealthResponse; status?: StatusResponse }

/** Sessions that have mail or a pool but cannot be started while they are idle. Their state files tell. */
function waiters(status: StatusResponse | undefined): void {
  const names = new Map(status?.sessions.map((s) => [s.id, s.name]));
  const stuck = new Set<string>();
  for (const { pid, path } of otherStates()) {
    const [version, , peer, , total, , wake, , pools] = read(path).split("|");
    if (version !== "1" || wake !== "0" || !(Number(total) > 0 || Number(pools) > 0)) continue;
    stuck.add(peer && peer !== "-" ? peerLabel(peer, names.get(peer)) : `the session of server ${pid}`);
  }
  if (stuck.size) say("WARN", "waiter", `${stuck.size} sessions cannot be woken: ${[...stuck].join(", ")}`);
  else say("OK", "waiter", "no session with mail or a pool is out of reach");
}

async function brokerCheck(client: BrokerClient): Promise<Broker> {
  const before = count.FAIL;
  const fine = (text: string) => { if (count.FAIL === before) say("OK", "broker", text); };
  if (configDamaged()) say("FAIL", "broker", `${CONFIG_PATH} is damaged. Repair or delete it.`);
  const overrides = ["CCT_BROKER", "CCT_TOKEN", "CCT_HOST", "CCT_PORT"].flatMap((name) => {
    const value = process.env[name];
    return value ? [`${name}=${name === "CCT_TOKEN" ? mask(value) : value}`] : [];
  });
  const config = readConfig();
  const mode = client.remote ? "remote" : config.host || process.env.CCT_HOST ? "lan" : "local";
  const where = `${mode}, ${client.url}${overrides.length ? `, environment wins: ${overrides.join(" ")}` : ""}`;
  const unencrypted = client.remote ? await plainHttpWarning(client.url, process.env.CCT_TOKEN || config.token || "") : undefined;
  if (unencrypted) say("WARN", "broker", unencrypted);
  const refusal = (code: string | undefined, error: string) =>
    code === "unauthorized" ? "token is wrong" : code === "host" ? "this broker demands no token and accepts loopback names only" : error;

  let health: HealthResponse, status: StatusResponse | undefined;
  try {
    const answer = await client.get("/health", { timeoutMs: 2_000 });
    if (!answer.ok) {
      say("FAIL", "broker", `${where}: ${refusal(answer.code, answer.error)}`);
      return {};
    }
    health = answer.data;
    if (health.protocol) {
      const full = await client.get("/status", { timeoutMs: 5_000 });
      if (full.ok) status = full.data;
      else say("FAIL", "broker", `${where}: ${refusal(full.code, full.error)}`);
    }
  } catch (error) {
    if (!(error instanceof BrokerUnreachable)) throw error;
    say("FAIL", "broker", `${where}: unreachable (${error.message})${client.remote || !error.refused ? "" : ". Run: cct start"}`);
    return {};
  }

  if (client.remote) {
    fine(`${where} (PID checks skipped: the broker is on another machine)`);
    return { health, status };
  }
  // A forwarded port looks like a local broker.
  const elsewhere = (why: string) => say("WARN", "broker", `${where}: it answers, but ${why}. If it runs on another machine: cct config set remote true`);
  const noted = brokerFile();
  if (health.protocol && (noted.port !== client.port || noted.pid !== health.pid)) {
    elsewhere(`${CCT_DIR}/broker.json does not name it`);
    return { health, status };
  }
  let problem = "";
  try {
    const running = await findBroker(client.port, client);
    if (running) fine(`${where}, PID ${running.pid}`);
    else problem = "no process holds the port";
  } catch (error) {
    if (!(error instanceof Fail)) throw error;
    problem = error.message.replace(" Nothing stopped.", "");
  }
  if (problem && health.protocol) say("FAIL", "broker", `${where}: ${problem}`);
  // A broker of 0.2.x writes no broker.json, so only its process tells.
  else if (problem) elsewhere("no CCT broker was found among the processes here");
  const host = noted.host ?? "127.0.0.1";
  if (health.auth === "lan" && !isLoopback(host)) {
    for (const net of Object.values(networkInterfaces()).flat()) {
      if (!net || net.internal) continue;
      // Only an address that the broker serves: 0.0.0.0 is every IPv4 address, "::" every address.
      if (host === "0.0.0.0" ? net.family !== "IPv4" : host !== "::" && net.address !== host) continue;
      const address = net.family === "IPv6" ? `[${net.address}]` : net.address;
      const warning = await plainHttpWarning(`http://${address}:${client.port}`, "token");
      if (!warning) continue;
      say("WARN", "broker", `${warning} (${net.address})`);
      break;
    }
  }
  return { health, status };
}

/** The folder of the code that a session server runs, by its command line. */
function codeFolder(pid: number): string {
  const command = spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout?.trim() ?? "";
  const end = command.search(/\/(dist\/)?server\.(ts|js)(\s|$)/);
  const start = command.lastIndexOf(" /", end);
  if (end < 0 || start < 0) return "unknown";
  const folder = command.slice(start + 1, end);
  return existsSync(join(folder, ".git")) ? `${folder} (git checkout)` : folder;
}

function sessions({ health, status }: Broker, remote: boolean): void {
  if (!health) return say("-", "sessions", "skipped: no broker answers");
  if (!status) return say("-", "sessions", health.protocol ? "unknown" : "unknown: a broker of 0.2.x does not tell");
  const old = status.sessions.filter((s) => !s.client_version);
  const total = `${status.sessions.length} sessions, ${old.length} older than 0.3.0`; // newer ones send their version
  if (!old.length) return say("OK", "sessions", total);
  const lines = old.map((s) => `${peerLabel(s.id, s.name)}  ${s.runtime}  ${s.cwd}`
    + (s.runtime === "opencode" ? "  (needs no restart)" : remote ? "" : `  code: ${codeFolder(s.pid)}`));
  say("WARN", "sessions", [`${total}. Restart them to finish the update.`, ...lines].join("\n"));
}

function auth({ health }: Broker, remote: boolean): void {
  const host = process.env.CCT_HOST || readConfig().host;
  if (!remote && host && !isLoopback(host) && !demandedToken()) {
    return say("FAIL", "auth", `a broker on ${host} needs a token. Run: cct lan-start`);
  }
  if (!health?.auth) return say("-", "auth", health ? "unknown with a broker of 0.2.x" : "skipped: no broker answers");
  if (health.auth !== "open") return say("OK", "auth", health.auth === "lan" ? "the broker demands a token" : "strict: every call needs the local token");
  say("WARN", "auth", "another user account on this computer can use this broker. When no old session is left: cct config set strict on, then cct restart");
}

async function database(remote: boolean): Promise<void> {
  if (remote) return say("-", "database", "skipped: the broker is on another machine");
  if (!existsSync(DB_PATH)) return say("-", "database", "no database yet");
  try {
    // Loaded here, because Node 22 prints a warning, which every other command would show too.
    const { DatabaseSync } = await import("node:sqlite");
    // Without a WAL file nobody has the database open, and only "immutable" reads it without creating one.
    // With one that a crash has left, SQLite builds its index file cct.db-shm anew. The next broker does the same.
    const db = new DatabaseSync(existsSync(`${DB_PATH}-wal`) ? DB_PATH : new URL(`${pathToFileURL(DB_PATH)}?immutable=1`), { readOnly: true });
    try {
      const check = db.prepare("PRAGMA quick_check").all().map((row) => String(row.quick_check));
      const version = Number(db.prepare("PRAGMA user_version").get()!.user_version);
      let backups = 0;
      try { backups = readdirSync(join(CCT_DIR, "backups")).filter((name) => name.endsWith(".db")).length; } catch {}
      const facts = `schema ${version}, ${(statSync(DB_PATH).size / 2 ** 20).toFixed(1)} MB, ${backups} backup${backups === 1 ? "" : "s"}`;
      if (check.join() === "ok") say("OK", "database", `ok, ${facts}`);
      else say("FAIL", "database", `${check.slice(0, 3).join("; ")} (${facts})`);
    } finally {
      db.close();
    }
  } catch (error) {
    say("FAIL", "database", message(error));
  }
}

async function run(): Promise<void> {
  count.WARN = count.FAIL = 0;
  install();
  const state = installState();
  const all = configurations(state);
  checkouts(all, state);
  await liveHooks(all);
  fired(all, state);
  const client = new BrokerClient();
  // An address that cannot be read counts as remote: then no process here is looked at.
  const { remote } = brokerAddress();
  const found = await brokerCheck(client);
  waiters(found.status);
  if (!found.health) say("-", "broker.version", "skipped: no broker answers");
  else {
    const line = versionLine(found.health);
    say(line ? "WARN" : "OK", "broker.version", line ?? `${found.health.version}, protocol ${found.health.protocol}`);
  }
  sessions(found, remote);
  auth(found, remote);
  await database(remote);
  const many = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
  console.log(`${many(count.FAIL, "failure")}, ${many(count.WARN, "warning")}`);
}

export async function doctor(args: readonly string[]): Promise<void> {
  if (args.length) throw new Fail("Usage: cct doctor");
  try {
    await run();
    process.exitCode = count.FAIL ? 1 : 0;
  } catch (error) {
    console.error(`cct doctor crashed: ${message(error)}`);
    process.exitCode = 2;
  }
}
