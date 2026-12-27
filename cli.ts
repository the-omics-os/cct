#!/usr/bin/env tsx
import { existsSync, readFileSync, writeFileSync, chmodSync, mkdirSync, copyFileSync, readdirSync, realpathSync, lstatSync, readlinkSync, unlinkSync } from "node:fs";
import { join, dirname, resolve, basename, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { homedir, userInfo } from "node:os";
import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import {
  BROKER_PORT,
  BROKER_BIND_HOST,
  BROKER_URL,
  BROKER_TOKEN,
  IS_REMOTE,
  CONFIG_PATH,
  PIDMAP_DIR,
} from "./shared/constants.ts";
import {
  isKnownOsAdapterEntry,
  isOwnedOsExtension,
  osAdapterConfigPath,
  readOsAdapterConfig,
  resolveOsAgentDir,
  validateOsAdapterConfig,
  verifyOsAdapterEntry,
  type OsAdapterConfig,
} from "./shared/os-adapter-config.ts";
import { TSX_CLI } from "./shared/tsx.ts";
import type {
  BrokerResponse,
  HealthResponse,
  PeerInfo,
  PoolInfo,
  PoolCreateResponse,
  MessageSendResponse,
} from "./shared/types.ts";

const CCT_DIR = dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = join(CCT_DIR, "server.ts");
const HOOK_PATH = join(CCT_DIR, "hook.sh");
const HOOK_CODEX_PATH = join(CCT_DIR, "hook-codex.sh");
const PROMPT_CODEX_PATH = join(CCT_DIR, "prompt-codex.sh");
const SESSION_START_CODEX_PATH = join(CCT_DIR, "session-start-codex.sh");
const BROKER_PATH = join(CCT_DIR, "broker.ts");
const GLOBAL_CLAUDE_JSON = join(homedir(), ".claude.json");
const GLOBAL_CLAUDE_SETTINGS = join(homedir(), ".claude", "settings.json");
const CODEX_CONFIG_PATH = join(homedir(), ".codex", "config.toml");
const OS_EXTENSION_PATH = join(CCT_DIR, "os-extension.ts");
const OS_MCP_EXTENSION_PATH = join(CCT_DIR, "os-mcp-extension.ts");
// The prototype must never run alongside the canonical body-delivery extension.
const OS_PROTOTYPE_EXTENSION_PATH = join(CCT_DIR, "os-inbox-extension.ts");
const HOOK_GROK_PATH = join(CCT_DIR, "hook-grok.sh");
const STATUSLINE_GROK_PATH = join(CCT_DIR, "statusline-grok.sh");
const GROK_CONFIG_DIR = process.env.GROK_HOME ?? join(homedir(), ".grok");
const GROK_HOOKS_FILE = join(GROK_CONFIG_DIR, "hooks", "cct.json");
const GROK_CONFIG_TOML = join(GROK_CONFIG_DIR, "config.toml");
// Early prototype wrote an opencode-style stub here; grok plugins are directories, so it never loaded.
const GROK_LEGACY_PLUGIN_FILE = join(GROK_CONFIG_DIR, "plugins", "cct.js");

function isCctOsExtension(entry: unknown): boolean {
  return isOwnedOsExtension(entry, OS_EXTENSION_PATH) || isOwnedOsExtension(entry, OS_PROTOTYPE_EXTENSION_PATH);
}

function resolveTargetPaths(projectMode: boolean): { claudeJson: string; claudeSettings: string } {
  if (!projectMode) return { claudeJson: GLOBAL_CLAUDE_JSON, claudeSettings: GLOBAL_CLAUDE_SETTINGS };
  const cwd = process.cwd();
  return { claudeJson: join(cwd, ".claude.json"), claudeSettings: join(cwd, ".claude", "settings.json") };
}

// --- Helpers ---

async function brokerFetch<T>(path: string, body?: unknown): Promise<BrokerResponse<T>> {
  const method = body !== undefined ? "POST" : "GET";
  const headers: Record<string, string> = {};
  if (BROKER_TOKEN) headers["Authorization"] = `Bearer ${BROKER_TOKEN}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const opts: RequestInit = { method, headers };
  if (body !== undefined) opts.body = JSON.stringify(body);
  const res = await fetch(`${BROKER_URL}${path}`, opts);
  return res.json() as Promise<BrokerResponse<T>>;
}

async function brokerIsRunning(): Promise<boolean> {
  try {
    const res = await brokerFetch<HealthResponse>("/health");
    return res.ok === true;
  } catch {
    return false;
  }
}

function die(msg: string): never {
  console.error(msg);
  process.exit(1);
}

async function requireBroker(): Promise<void> {
  if (!(await brokerIsRunning())) {
    if (IS_REMOTE) {
      die(`Cannot reach remote broker at ${BROKER_URL}. Is it running?`);
    }
    die("Broker not running. Start with: cct start");
  }
}

async function resolvePeerNameToId(nameOrId: string): Promise<string> {
  const res = await brokerFetch<PeerInfo[]>("/list-peers", {});
  if (!res.ok || !res.data) die(`Failed to list peers: ${res.error}`);

  // Exact match on ID or name first
  const exact = res.data.find((p) => p.id === nameOrId || p.name === nameOrId);
  if (exact) return exact.id;

  // Prefix match on ID (min 4 chars)
  let matches: PeerInfo[] = [];
  if (nameOrId.length >= 4) {
    matches = res.data.filter((p) => p.id.startsWith(nameOrId));
  }
  // Prefix match on name
  if (matches.length === 0) {
    matches = res.data.filter((p) => p.name.startsWith(nameOrId));
  }
  if (matches.length === 0) die(`Peer not found: ${nameOrId}`);
  if (matches.length > 1) {
    const list = matches.map((p) => `  ${p.name} [${p.id}]`).join("\n");
    die(`Ambiguous match for "${nameOrId}":\n${list}\nUse a longer prefix or the full peer ID.`);
  }
  return matches[0].id;
}

function padRight(s: string, len: number): string {
  return s.length >= len ? s.slice(0, len) : s + " ".repeat(len - s.length);
}

type LocalIdentity = {
  peerId: string;
  peerName?: string;
  source: string;
};

function parsePidmapContent(content: string, source: string): LocalIdentity | null {
  const [peerId, peerName] = content.trim().split("|");
  if (!peerId) return null;
  return { peerId, peerName: peerName || undefined, source };
}

function readPidmap(path: string): LocalIdentity | null {
  try {
    return parsePidmapContent(readFileSync(path, "utf-8"), path);
  } catch {
    return null;
  }
}

function getPidStartForPid(pid: number): string {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
    const fields = stat.split(" ");
    if (fields[21]) return fields[21];
  } catch {}
  try {
    const proc = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)]);
    const out = proc.stdout?.toString().trim() ?? "";
    if (out) return out.replace(/\s+/g, "_");
  } catch {}
  return "";
}

function getParentPid(pid: number): number | null {
  try {
    const proc = spawnSync("ps", ["-o", "ppid=", "-p", String(pid)]);
    const parent = parseInt(proc.stdout?.toString().trim() ?? "", 10);
    return parent && parent !== 1 ? parent : null;
  } catch {
    return null;
  }
}

function getCommandForPid(pid: number): string {
  try {
    const proc = spawnSync("ps", ["-o", "command=", "-p", String(pid)]);
    return proc.stdout?.toString().trim() ?? "";
  } catch {
    return "";
  }
}

function pidHasAncestor(pid: number, ancestorPid: number): boolean {
  let current: number | null = pid;
  for (let i = 0; current && i < 12; i++) {
    if (current === ancestorPid) return true;
    current = getParentPid(current);
  }
  return false;
}

function findCodexAncestorPid(): number | null {
  let pid: number | null = process.ppid;
  for (let i = 0; pid && i < 12; i++) {
    const cmd = getCommandForPid(pid);
    if (cmd.includes("/codex") || cmd.endsWith(" codex") || cmd.includes("@openai/codex")) return pid;
    pid = getParentPid(pid);
  }
  return null;
}

function findPidmapByProcessAncestry(): LocalIdentity | null {
  let pid: number | null = process.ppid;
  for (let i = 0; pid && i < 12; i++) {
    const start = getPidStartForPid(pid);
    if (start) {
      // grok_<pid>_<start> is grok's pidmap (kept apart from Claude's hook.sh glob).
      for (const name of [`${pid}_${start}`, `grok_${pid}_${start}`]) {
        const identity = readPidmap(join(PIDMAP_DIR, name));
        if (identity) return identity;
      }
    }
    pid = getParentPid(pid);
  }
  return null;
}

function findCodexMarkerByAncestry(codexPid: number): LocalIdentity | null {
  try {
    const markers = readdirSync(PIDMAP_DIR)
      .filter((f) => f.startsWith("codex_mcp_"))
      .map((f) => ({ file: f, pid: parseInt(f.slice("codex_mcp_".length), 10) }))
      .filter((m) => m.pid && pidHasAncestor(m.pid, codexPid));
    for (const marker of markers) {
      const identity = readPidmap(join(PIDMAP_DIR, marker.file));
      if (identity) return identity;
    }
  } catch {}
  return null;
}

function findOsIdentityByAncestry(): LocalIdentity | null | undefined {
  // PI_SESSION_ID is usually present in os bash children, but is conditional.
  // Use the host-owned A -> server-owned B handoff even when that env var exists.
  let pid: number | null = process.ppid;
  for (let i = 0; pid && i < 12; i++) {
    const marker = join(PIDMAP_DIR, `os_session_${pid}`);
    try {
      const sessionId = readFileSync(marker, "utf8").trim();
      if (/^[\w-]+$/.test(sessionId)) {
        const identity = readPidmap(join(PIDMAP_DIR, `os_${sessionId}`));
        // The nearest os host owns this invocation; never borrow an outer peer.
        return identity ? { ...identity, source: `${marker} -> ${identity.source}` } : null;
      }
    } catch {}
    pid = getParentPid(pid);
  }
  return undefined;
}

function resolveLocalIdentity(): LocalIdentity | null {
  if (process.env.CCT_PEER_ID) {
    return {
      peerId: process.env.CCT_PEER_ID,
      peerName: process.env.CCT_PEER_NAME,
      source: "CCT_PEER_ID",
    };
  }

  const osIdentity = findOsIdentityByAncestry();
  if (osIdentity !== undefined) return osIdentity;

  const codexSessionId = process.env.CCT_CODEX_SESSION_ID ?? process.env.CODEX_SESSION_ID ?? process.env.CODEX_THREAD_ID;
  if (codexSessionId) {
    const sessionPidmap = join(PIDMAP_DIR, `codex_${codexSessionId}`);
    const identity = readPidmap(sessionPidmap);
    if (identity) return identity;

    const codexPid = findCodexAncestorPid();
    const markerIdentity = codexPid ? findCodexMarkerByAncestry(codexPid) : null;
    if (markerIdentity) {
      try {
        writeFileSync(sessionPidmap, `${markerIdentity.peerId}|${markerIdentity.peerName ?? ""}`, { mode: 0o600 });
        chmodSync(sessionPidmap, 0o600);
      } catch {}
      return { ...markerIdentity, source: markerIdentity.source + ` -> ${sessionPidmap}` };
    }
  }

  return findPidmapByProcessAncestry();
}

function readJsonFile(path: string): any {
  if (!existsSync(path)) return {};
  const raw = readFileSync(path, "utf-8");
  try {
    return JSON.parse(raw);
  } catch (e: any) {
    die(`Failed to parse ${path}: ${e.message}. Fix the file manually before running install/uninstall.`);
  }
}

function writeJsonFile(path: string, data: any): void {
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n");
}

// --- Commands ---

async function cmdHelp() {
  console.log(`CCT — Cross-Context Talk

Usage: cct <command> [args]

Commands:
  version                      Print the CCT version
  status [--json]              Show broker health, peers, and pools (--json: install/broker/os state)
  whoami                       Show this session's CCT peer ID and name
  peers                        List all registered peers
  pools                        List all active pools
  pool create <name> [--purpose "..."]  Create a new pool
  pool delete <name>           (Not in v1) Pool archival info
  pool invite <peer> <pool>    Add a peer to a pool
  send <peer> <message...>     Send a DM to a peer
  broadcast <pool> <message...>  Broadcast to a pool
  messages [--pool <name>]     Show recent messages
  services                     List registered infrastructure services
  start                        Start the broker (detached, localhost)
  lan-start                    Start the broker on 0.0.0.0 (LAN mode)
  kill                         Stop the broker
  config                       Show or set persistent config
  install [--project] [--claude|--codex|--os|--grok]    Register MCP + delivery integration
  uninstall [--project] [--claude|--codex|--os|--grok]  Remove MCP + delivery integration
  help                         Show this help

Installation scope:
  No runtime flags: Claude Code plus detected Codex, os, and grok.
  Runtime flags may be combined. --project scopes only Claude; os uses global settings.

LAN mode:
  Host the broker:   cct lan-start --token <shared-secret>
  Join from client:  CCT_BROKER=192.168.x.x CCT_TOKEN=<secret> claude

  Or persist with:   cct config set broker 192.168.x.x
                     cct config set token <shared-secret>

Env vars: CCT_HOST (bind addr), CCT_PORT, CCT_BROKER (connect addr), CCT_TOKEN`);
}

function packageVersion(): string {
  return JSON.parse(readFileSync(join(CCT_DIR, "package.json"), "utf8")).version;
}

function readJsonQuiet(path: string): { value?: any; error?: string } {
  if (!existsSync(path)) return {};
  try {
    return { value: JSON.parse(readFileSync(path, "utf8")) };
  } catch (e: any) {
    return { error: `${path}: ${e.message}` };
  }
}

/** Read-only os connection state for `status --json`; never writes or exits. */
function osStatus() {
  const settingsPath = join(resolveOsAgentDir(), "settings.json");
  const mcpPath = join(resolveAdapterAgentDir(), "mcp.json");
  const adapterStatePath = osAdapterConfigPath();
  const errors: string[] = [];
  const settings = readJsonQuiet(settingsPath);
  const mcp = readJsonQuiet(mcpPath);
  for (const r of [settings, mcp]) if (r.error) errors.push(r.error);
  const extensions: unknown[] = Array.isArray(settings.value?.extensions) ? settings.value.extensions : [];
  const extension = extensions.some((e) => isOwnedOsExtension(e, OS_EXTENSION_PATH));
  const wrapper = extensions.some((e) => isOwnedOsExtension(e, OS_MCP_EXTENSION_PATH));
  // Entries from another CCT install (old version, moved prefix) mean `cct install --os` must rerun.
  const foreignCct = extensions.some((e) => typeof e === "string"
    && /(?:^|[/\\])os-(?:mcp-|inbox-)?extension\.ts$/.test(e) && /cct/i.test(e)
    && !isOwnedOsExtension(e, OS_EXTENSION_PATH) && !isOwnedOsExtension(e, OS_MCP_EXTENSION_PATH));
  const server = mcp.value?.mcpServers?.cct;
  const serverArg = Array.isArray(server?.args) ? server.args[server.args.length - 1] : undefined;
  const mcpServer = typeof serverArg === "string" && isOwnedOsExtension(serverArg, SERVER_PATH);
  const mcpCommandOk = typeof server?.command === "string" && existsSync(server.command);
  const env = server?.env ?? {};
  const mcpEnvOk = env.CCT_RUNTIME === "os" && env.CCT_TOOL_SURFACE === "compact" && env.CCT_OS_INBOX_BODY === "1";
  return {
    settings_path: settingsPath,
    mcp_path: mcpPath,
    adapter_state_path: adapterStatePath,
    extension,
    wrapper,
    adapter_state: existsSync(adapterStatePath),
    mcp_server: mcpServer,
    mcp_command_ok: mcpCommandOk,
    mcp_env_ok: mcpEnvOk,
    stale: foreignCct || (server !== undefined && !mcpServer),
    connected: extension && mcpServer && mcpCommandOk && mcpEnvOk,
    errors,
  };
}

async function cmdStatusJson() {
  let health: HealthResponse | undefined;
  try {
    const res = await fetch(`${BROKER_URL}/health`, { signal: AbortSignal.timeout(2000) });
    if (res.ok) health = ((await res.json()) as BrokerResponse<HealthResponse>).data;
  } catch {}
  console.log(JSON.stringify({
    schema: 1,
    version: packageVersion(),
    package_dir: CCT_DIR,
    node: process.version,
    broker: {
      url: BROKER_URL,
      mode: IS_REMOTE ? "remote" : "local",
      running: health !== undefined,
      peers: health?.peers ?? null,
      pools: health?.pools ?? null,
    },
    os: osStatus(),
  }, null, 2));
}

async function cmdStatus(args: string[] = []) {
  if (args.includes("--json")) return cmdStatusJson();
  await requireBroker();
  const health = await brokerFetch<HealthResponse>("/health");
  const peers = await brokerFetch<PeerInfo[]>("/list-peers", {});
  const pools = await brokerFetch<PoolInfo[]>("/pool/list", {});

  console.log("=== CCT Broker Status ===");
  console.log(`Broker:  ${BROKER_URL}`);
  console.log(`Mode:    ${IS_REMOTE ? "remote" : "local"}`);
  console.log(`Status:  ${health.data?.status ?? "unknown"}`);
  console.log(`Peers:   ${health.data?.peers ?? 0}`);
  console.log(`Pools:   ${health.data?.pools ?? 0}`);

  if (peers.data && peers.data.length > 0) {
    console.log("\nPeers:");
    for (const p of peers.data) {
      const poolNames = p.pools.map((pl) => pl.pool_name).join(", ") || "none";
      console.log(`  ${p.name} (${p.id}) — ${p.cwd} [${p.git_branch ?? "no branch"}] pools: ${poolNames}`);
    }
  }

  if (pools.data && pools.data.length > 0) {
    console.log("\nPools:");
    for (const p of pools.data) {
      const memberNames = p.members.map((m) => m.peer_name).join(", ") || "empty";
      console.log(`  ${p.name} — ${p.purpose || "(no purpose)"} — members: ${memberNames}`);
    }
  }
}

async function cmdWhoami() {
  const identity = resolveLocalIdentity();
  if (!identity) {
    die(`No CCT identity found for this process.

If you are in Codex, restart the session after running "cct install", or ask the agent to call the cct_whoami MCP tool.
If you are in os, configure "cct install --os", restart os, and call "cct" with action "status" to register.
Do not use CODEX_THREAD_ID as a CCT address; it is only the Codex session/thread ID.`);
  }

  let peer: PeerInfo | undefined;
  try {
    const res = await brokerFetch<PeerInfo[]>("/list-peers", {});
    peer = res.data?.find((p) => p.id === identity.peerId);
  } catch {}

  console.log("CCT identity for this session:");
  console.log(`  peer_id:   ${identity.peerId}`);
  console.log(`  peer_name: ${peer?.name ?? identity.peerName ?? "(unknown)"}`);
  if (peer) {
    console.log(`  cwd:       ${peer.cwd}`);
    console.log(`  branch:    ${peer.git_branch ?? "(none)"}`);
    const pools = peer.pools.map((p) => `${p.pool_name}(${p.role})`).join(", ") || "(none)";
    console.log(`  pools:     ${pools}`);
  }
  console.log(`  source:    ${identity.source}`);
  const codexThreadId = process.env.CODEX_THREAD_ID ?? process.env.CODEX_SESSION_ID ?? process.env.CCT_CODEX_SESSION_ID;
  if (codexThreadId) {
    console.log(`  codex_id:  ${codexThreadId} (not a CCT peer ID)`);
  }
}

async function cmdPeers() {
  await requireBroker();
  const res = await brokerFetch<PeerInfo[]>("/list-peers", {});
  if (!res.ok || !res.data) die(`Error: ${res.error}`);

  if (res.data.length === 0) {
    console.log("No active peers.");
    return;
  }

  const header = `${padRight("Name", 20)} ${padRight("ID", 10)} ${padRight("CWD", 30)} ${padRight("Branch", 15)} ${padRight("Summary", 25)} Pools`;
  console.log(header);
  console.log("-".repeat(header.length));
  for (const p of res.data) {
    const pools = p.pools.map((pl) => pl.pool_name).join(", ") || "-";
    console.log(
      `${padRight(p.name, 20)} ${padRight(p.id, 10)} ${padRight(p.cwd, 30)} ${padRight(p.git_branch ?? "-", 15)} ${padRight(p.summary || "-", 25)} ${pools}`
    );
  }
}

async function cmdPools() {
  await requireBroker();
  const res = await brokerFetch<PoolInfo[]>("/pool/list", {});
  if (!res.ok || !res.data) die(`Error: ${res.error}`);

  if (res.data.length === 0) {
    console.log("No active pools.");
    return;
  }

  const header = `${padRight("Name", 20)} ${padRight("Purpose", 30)} ${padRight("Members", 30)} Status`;
  console.log(header);
  console.log("-".repeat(header.length));
  for (const p of res.data) {
    const members = p.members.map((m) => `${m.peer_name}(${m.role})`).join(", ") || "-";
    console.log(`${padRight(p.name, 20)} ${padRight(p.purpose || "-", 30)} ${padRight(members, 30)} ${p.status}`);
  }
}

async function cmdPoolCreate(args: string[]) {
  await requireBroker();
  let name = "";
  let purpose = "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--purpose" && i + 1 < args.length) {
      purpose = args[++i];
    } else if (!name) {
      name = args[i];
    }
  }
  if (!name) die("Usage: cct pool create <name> [--purpose \"...\"]");

  const res = await brokerFetch<PoolCreateResponse>("/pool/create-cli", { name, purpose });
  if (!res.ok) die(`Error: ${res.error}`);
  console.log(`Pool "${name}" created (${res.data!.pool_id}).`);
}

async function cmdPoolDelete(_args: string[]) {
  console.log("Pool archival happens automatically when all members leave.");
}

async function cmdPoolInvite(args: string[]) {
  await requireBroker();
  if (args.length < 2) die("Usage: cct pool invite <peer-name-or-id> <pool-name>");
  const peerNameOrId = args[0];
  const poolName = args[1];

  const targetId = await resolvePeerNameToId(peerNameOrId);
  const res = await brokerFetch("/pool/invite-cli", {
    target_peer_id: targetId,
    pool_name: poolName,
  });
  if (!res.ok) die(`Error: ${res.error}`);
  console.log(`Invited ${peerNameOrId} to pool "${poolName}".`);
}

async function cmdSend(args: string[]) {
  await requireBroker();
  if (args.length < 2) die("Usage: cct send <peer-name-or-id> <message...>");
  const peerNameOrId = args[0];
  const message = args.slice(1).join(" ");
  const targetId = await resolvePeerNameToId(peerNameOrId);

  const res = await brokerFetch<MessageSendResponse>("/message/send-cli", {
    to_peer_id: targetId,
    body: message,
  });
  if (!res.ok) die(`Error: ${res.error}`);
  console.log(`Message sent (id: ${res.data!.message_id}).`);
}

async function cmdBroadcast(args: string[]) {
  await requireBroker();
  if (args.length < 2) die("Usage: cct broadcast <pool-name> <message...>");
  const poolName = args[0];
  const message = args.slice(1).join(" ");

  const res = await brokerFetch<MessageSendResponse>("/message/send-cli", {
    pool_name: poolName,
    body: message,
  });
  if (!res.ok) die(`Error: ${res.error}`);
  console.log(`Broadcast to "${poolName}" (${res.data!.recipient_count} recipients).`);
}

async function cmdMessages(args: string[]) {
  await requireBroker();
  let poolFilter: string | null = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--pool" && i + 1 < args.length) {
      poolFilter = args[++i];
    }
  }

  const res = await brokerFetch<any[]>("/message/history", {
    pool_name: poolFilter ?? undefined,
    limit: 50,
  });
  if (!res.ok || !res.data) die(`Error: ${res.error}`);

  if (res.data.length === 0) {
    console.log("No messages.");
    return;
  }

  for (const m of res.data) {
    const source = m.pool_name ? `[${m.pool_name}]` : "[DM]";
    const from = m.from_name || m.from_id;
    console.log(`${source} ${from}: ${m.body}  (${m.created_at})`);
  }
}

async function cmdServices() {
  await requireBroker();
  const res = await brokerFetch<any[]>("/services");
  if (!res.ok || !res.data) die(`Error: ${res.error}`);

  if (res.data.length === 0) {
    console.log("No registered services.");
    return;
  }

  const header = `${padRight("ID", 12)} ${padRight("Name", 28)} ${padRight("Type", 8)} ${padRight("URL", 35)} ${padRight("Status", 10)}`;
  console.log(header);
  console.log("-".repeat(header.length));
  for (const s of res.data) {
    console.log(`${padRight(s.id, 12)} ${padRight(s.name, 28)} ${padRight(s.type, 8)} ${padRight(s.url ?? "-", 35)} ${padRight(s.status, 10)}`);
  }
}

async function cmdStart() {
  if (IS_REMOTE) {
    die("CCT_BROKER points to a remote host. Use 'cct status' to check it, or unset with 'cct config rm broker'.");
  }
  if (await brokerIsRunning()) {
    console.log("Broker is already running.");
    return;
  }
  const proc = nodeSpawn(process.execPath, [TSX_CLI, BROKER_PATH], {
    stdio: ["ignore", "ignore", "inherit"],
    detached: true,
  });
  proc.unref();
  // A cold tsx start can take a few seconds; wait as long as server.ts does.
  for (let i = 0; i < 20 && !(await brokerIsRunning()); i++) await new Promise(r => setTimeout(r, 250));
  if (await brokerIsRunning()) {
    console.log("Broker started on localhost.");
  } else {
    console.log("Broker process spawned. Check stderr for errors.");
  }
}

async function cmdLanStart(args: string[]) {
  if (IS_REMOTE) {
    die("CCT_BROKER points to a remote host. lan-start is for hosting the broker locally.");
  }
  if (await brokerIsRunning()) {
    console.log("Broker is already running. Kill it first with: cct kill");
    return;
  }

  let token = "";
  for (let i = 0; i < args.length; i++) {
    if ((args[i] === "--token" || args[i] === "-t") && i + 1 < args.length) {
      token = args[++i];
    }
  }

  if (!token) {
    const { randomBytes } = await import("node:crypto");
    token = randomBytes(24).toString("hex");
    console.log(`Generated token: ${token}`);
    console.log(`Clients connect with: CCT_BROKER=<this-ip> CCT_TOKEN=${token} claude`);
    console.log(`Or persist: cct config set token ${token}\n`);
  }

  const env = { ...process.env, CCT_HOST: "0.0.0.0", CCT_TOKEN: token };
  const proc = nodeSpawn(process.execPath, [TSX_CLI, BROKER_PATH], {
    stdio: ["ignore", "ignore", "inherit"],
    env,
    detached: true,
  });
  proc.unref();
  await new Promise(r => setTimeout(r, 500));
  if (await brokerIsRunning()) {
    let ip = "0.0.0.0";
    try {
      const { networkInterfaces } = await import("node:os");
      const nets = networkInterfaces();
      for (const name of Object.keys(nets)) {
        for (const net of nets[name] ?? []) {
          if (net.family === "IPv4" && !net.internal) {
            ip = net.address;
            break;
          }
        }
        if (ip !== "0.0.0.0") break;
      }
    } catch {}
    console.log(`Broker started in LAN mode on ${ip}:${BROKER_PORT}`);
  } else {
    console.log("Broker process spawned. Check stderr for errors.");
  }
}

async function cmdConfig(args: string[]) {
  const sub = args[0];
  const configDir = dirname(CONFIG_PATH);
  mkdirSync(configDir, { recursive: true });

  if (!sub || sub === "show") {
    const cfg = readJsonFile(CONFIG_PATH);
    if (Object.keys(cfg).length === 0) {
      console.log("No config set. Use: cct config set <key> <value>");
      console.log("Keys: broker, token");
      return;
    }
    for (const [k, v] of Object.entries(cfg)) {
      const display = k === "token" ? `${String(v).slice(0, 8)}...` : v;
      console.log(`  ${k} = ${display}`);
    }
    return;
  }

  if (sub === "set") {
    const key = args[1];
    const val = args[2];
    if (!key || !val) die("Usage: cct config set <key> <value>\nKeys: broker, token");
    if (!["broker", "token"].includes(key)) die(`Unknown config key: ${key}. Valid: broker, token`);
    const cfg = readJsonFile(CONFIG_PATH);
    cfg[key] = val;
    writeJsonFile(CONFIG_PATH, cfg);
    const display = key === "token" ? `${val.slice(0, 8)}...` : val;
    console.log(`Set ${key} = ${display}`);
    return;
  }

  if (sub === "rm" || sub === "unset") {
    const key = args[1];
    if (!key) die("Usage: cct config rm <key>");
    const cfg = readJsonFile(CONFIG_PATH);
    delete cfg[key];
    writeJsonFile(CONFIG_PATH, cfg);
    console.log(`Removed ${key}`);
    return;
  }

  die(`Unknown config command: ${sub}. Use: show, set, rm`);
}

async function cmdKill() {
  if (IS_REMOTE) {
    die("Can't kill a remote broker. Stop it on the host machine.");
  }
  try {
    const proc = spawnSync("lsof", ["-nP", `-iTCP:${BROKER_PORT}`, "-sTCP:LISTEN", "-t"]);
    const output = proc.stdout?.toString().trim() ?? "";
    if (!output) {
      console.log(`No process found on port ${BROKER_PORT}.`);
      return;
    }
    const pids = output.split("\n").map((s) => parseInt(s.trim(), 10)).filter(Boolean);
    let killed = 0;
    for (const pid of pids) {
      const ps = spawnSync("ps", ["-o", "command=", "-p", String(pid)]);
      const cmd = ps.stdout?.toString().trim() ?? "";
      if (cmd.includes("broker.ts") || cmd.includes("cct")) {
        process.kill(pid, "SIGTERM");
        killed++;
      }
    }
    if (killed > 0) {
      console.log(`Killed broker (${killed} process${killed > 1 ? "es" : ""}).`);
    } else {
      console.log("Port 7888 is in use but not by CCT broker. Not killing.");
    }
  } catch {
    console.log("No broker process found.");
  }
}

function backupFile(path: string): void {
  if (existsSync(path)) {
    const backup = path + ".bak";
    copyFileSync(path, backup);
  }
}

type InstallRuntime = "claude" | "codex" | "os" | "grok";

function selectInstallRuntimes(args: string[]): InstallRuntime[] {
  const runtimes: InstallRuntime[] = ["claude", "codex", "os", "grok"];
  for (const arg of args) {
    if (arg !== "--project" && !runtimes.some((runtime) => arg === `--${runtime}`)) {
      die(`Unknown install/uninstall option: ${arg}`);
    }
  }
  const selected = runtimes.filter((runtime) => args.includes(`--${runtime}`));
  if (selected.length) return selected;
  return [
    "claude",
    ...(detectCodex() ? ["codex" as const] : []),
    ...(detectOs() ? ["os" as const] : []),
    ...(detectGrok() ? ["grok" as const] : []),
  ];
}

async function cmdInstall(args: string[]) {
  // Select before entering any runtime's config reader/writer.
  const runtimes = selectInstallRuntimes(args);
  for (const runtime of runtimes) {
    if (runtime === "claude") installClaude(args.includes("--project"));
    if (runtime === "codex") installCodex();
    if (runtime === "os") installOs();
    if (runtime === "grok") installGrok();
  }
}

function installClaude(projectMode: boolean) {
  const { claudeJson: CLAUDE_JSON, claudeSettings: CLAUDE_SETTINGS } = resolveTargetPaths(projectMode);
  const scope = projectMode ? "project" : "global";

  mkdirSync(dirname(CLAUDE_SETTINGS), { recursive: true });

  const cfg = readJsonFile(CONFIG_PATH);
  const mcpEnv: Record<string, string> = {};
  if (cfg.broker) mcpEnv["CCT_BROKER"] = cfg.broker;
  if (cfg.token) mcpEnv["CCT_TOKEN"] = cfg.token;

  backupFile(CLAUDE_JSON);
  const claudeJson = readJsonFile(CLAUDE_JSON);
  if (!claudeJson.mcpServers) claudeJson.mcpServers = {};
  claudeJson.mcpServers.cct = {
    type: "stdio",
    command: "npx",
    args: ["tsx", SERVER_PATH],
    env: mcpEnv,
  };
  writeJsonFile(CLAUDE_JSON, claudeJson);
  console.log(`Added MCP server to ${CLAUDE_JSON} (${scope})`);
  if (cfg.broker) console.log(`  → broker: ${cfg.broker}`);
  if (cfg.token) console.log(`  → token: ${cfg.token.slice(0, 8)}...`);

  backupFile(CLAUDE_SETTINGS);
  const settings = readJsonFile(CLAUDE_SETTINGS);
  if (!settings.hooks) settings.hooks = {};
  if (!settings.hooks.PreToolUse) settings.hooks.PreToolUse = [];

  settings.hooks.PreToolUse = settings.hooks.PreToolUse.filter(
    (entry: any) => {
      if (!entry.hooks) return true;
      return !entry.hooks.some((h: any) => h.command && h.command.includes("hook.sh"));
    }
  );

  settings.hooks.PreToolUse.push({
    matcher: "",
    hooks: [
      {
        type: "command",
        command: `bash "${HOOK_PATH}"`,
      },
    ],
  });
  writeJsonFile(CLAUDE_SETTINGS, settings);
  console.log(`Added PreToolUse hook to ${CLAUDE_SETTINGS} (${scope})`);

  console.log(`\nCCT installed for Claude Code (${scope}). Restart sessions to activate.`);
  console.log("Start the broker with: cct start");
}

function detectCodex(): boolean {
  const codexBin = spawnSync("which", ["codex"]);
  return codexBin.status === 0 && existsSync(join(homedir(), ".codex"));
}

function detectGrok(): boolean {
  const grokBin = spawnSync("which", ["grok"]);
  return (grokBin.status === 0 && Boolean(grokBin.stdout?.toString().trim())) || existsSync(GROK_CONFIG_DIR);
}

function isOsPackage(dir: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    return pkg.name === "@the-omics-os/os" && typeof pkg.bin?.os === "string"
      && existsSync(resolve(dir, pkg.bin.os));
  } catch {
    return false;
  }
}

function findOsPackage(): string | undefined {
  const bin = spawnSync("which", ["os"], { encoding: "utf8" });
  if (bin.status !== 0 || !bin.stdout.trim()) return;
  try {
    let dir = dirname(realpathSync(bin.stdout.trim()));
    while (dirname(dir) !== dir) {
      if (isOsPackage(dir)) return dir;
      dir = dirname(dir);
    }
  } catch {}
  // Q7 launchers may live in ~/.os/bin and exec the global bundle. Verify the
  // actual installed package, rather than requiring the launcher to live in it.
  const npmRoot = spawnSync("npm", ["root", "-g"], { encoding: "utf8", timeout: 10_000 });
  if (npmRoot.status === 0 && npmRoot.stdout.trim()) {
    const dir = join(npmRoot.stdout.trim(), "@the-omics-os", "os");
    if (isOsPackage(dir)) return dir;
  }
}

function detectOs(): boolean {
  return existsSync(join(homedir(), ".os")) && findOsPackage() !== undefined;
}

function resolveAdapterAgentDir(): string {
  // Mirrors pi-mcp-adapter@2.33.0 agent-dir.ts:5-24,43-55. PI_PACKAGE_DIR is
  // resolved literally (no tilde expansion); its piConfig selects the env key.
  let piConfig: { name?: unknown; configDir?: unknown } | undefined;
  const packageDir = process.env.PI_PACKAGE_DIR?.trim();
  if (packageDir) {
    try {
      piConfig = JSON.parse(readFileSync(join(resolve(packageDir), "package.json"), "utf8")).piConfig;
    } catch {}
  }
  const appName = typeof piConfig?.name === "string" && piConfig.name.trim() ? piConfig.name.trim() : "pi";
  const configDir = typeof piConfig?.configDir === "string" && piConfig.configDir.trim() ? piConfig.configDir.trim() : ".pi";
  const configured = process.env[`${appName.toUpperCase()}_CODING_AGENT_DIR`]?.trim();
  if (!configured) return resolve(join(homedir(), configDir, "agent"));
  if (configured === "~") return homedir();
  if (configured.startsWith("~/")) return resolve(homedir(), configured.slice(2));
  return resolve(configured);
}

function canonicalWritePath(path: string, depth = 0): string {
  if (depth > 64) die(`Cannot safely resolve config path: ${path}`);
  const absolute = resolve(path);
  try {
    if (lstatSync(absolute).isSymbolicLink()) {
      return canonicalWritePath(resolve(dirname(absolute), readlinkSync(absolute)), depth + 1);
    }
    return realpathSync(absolute);
  } catch (error: any) {
    if (error.code !== "ENOENT") throw error;
    // Resolve existing ancestors even when the file or symlink target is new.
    const parent = dirname(absolute);
    if (parent === absolute) return absolute;
    return join(canonicalWritePath(parent, depth + 1), basename(absolute));
  }
}

function assertOsWritePaths(paths: string[]): void {
  // homedir() follows synthetic HOME; userInfo() still identifies the real home.
  const protectedRoots = [...new Set([homedir(), userInfo().homedir])]
    .map((home) => join(home, ".pi"));
  for (const path of paths) {
    const absolute = resolve(path);
    const canonical = canonicalWritePath(path);
    for (const root of protectedRoots) {
      const realRoot = canonicalWritePath(root);
      if ([root, realRoot].some((protectedPath) =>
        [absolute, canonical].some((candidate) => candidate === protectedPath || candidate.startsWith(protectedPath + sep)))) {
        die(`Refusing os configuration write: ${path} resolves to ${canonical}, under protected ${root}. Set PI_CODING_AGENT_DIR in the os host environment (Q7), normally to the same directory as OS_CODING_AGENT_DIR or ~/.os/agent. PI_PACKAGE_DIR can select a different adapter env key; check the resolved paths.`);
      }
    }
  }
}

function osConfigPaths(): { settings: string; mcp: string; adapter: string } {
  const settings = join(resolveOsAgentDir(), "settings.json");
  const adapter = osAdapterConfigPath();
  const adapterDir = resolveAdapterAgentDir();
  const mcp = join(adapterDir, "mcp.json");
  console.log(`os settings: ${settings}`);
  console.log(`os adapter config: ${mcp}`);
  console.log(`os adapter state (cache/onboarding): ${adapterDir}`);
  console.log(`CCT adapter wrapper state: ${adapter}`);
  // Include owned wrapper state and every backup, resolving dangling symlinks too.
  assertOsWritePaths([settings, settings + ".bak", mcp, mcp + ".bak", adapter, adapter + ".bak"]);
  return { settings, mcp, adapter };
}

function readOsJson(path: string): Record<string, any> {
  const value = readJsonFile(path);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    die(`Expected a JSON object in ${path}; no os configs changed.`);
  }
  return value;
}

function readOsConfigs(paths: { settings: string; mcp: string }) {
  const settings = readOsJson(paths.settings);
  const mcp = readOsJson(paths.mcp);
  if (settings.extensions !== undefined && !Array.isArray(settings.extensions)) {
    die(`Expected extensions[] in ${paths.settings}; no os configs changed.`);
  }
  if (mcp.mcpServers !== undefined && (!mcp.mcpServers || typeof mcp.mcpServers !== "object" || Array.isArray(mcp.mcpServers))) {
    die(`Expected mcpServers object in ${paths.mcp}; no os configs changed.`);
  }
  return { settings, mcp };
}

function writeOsJsonIfChanged(path: string, value: Record<string, any>): void {
  const next = JSON.stringify(value, null, 2) + "\n";
  if (existsSync(path) && readFileSync(path, "utf8") === next) return;
  mkdirSync(dirname(path), { recursive: true });
  backupFile(path);
  writeFileSync(path, next, { mode: 0o600 });
}

function osAdapterPreflight(settings: Record<string, any>, installing: boolean): {
  extensions: unknown[];
  config?: OsAdapterConfig;
  saved?: OsAdapterConfig;
} {
  try {
    // lstat also detects a dangling state symlink: never overwrite malformed state.
    let saved: OsAdapterConfig | undefined;
    try {
      lstatSync(osAdapterConfigPath());
      saved = readOsAdapterConfig();
    } catch (error: any) {
      if (error.code !== "ENOENT") throw error;
    }
    const extensions: unknown[] = settings.extensions ?? [];
    // Replacing a global explicit entry must not leave a known auto-discovered
    // original/wrapper running too. Do not mutate third-party autoextension files
    // or attempt to reinterpret their manifests/override filters.
    const autoDir = join(resolveOsAgentDir(), "extensions");
    if (existsSync(autoDir)) {
      const candidates = [autoDir, ...readdirSync(autoDir, { withFileTypes: true })
        .filter((entry) => !entry.name.startsWith(".") && entry.name !== "node_modules"
          && (entry.isDirectory() || entry.isSymbolicLink() || /\.(ts|js)$/.test(entry.name)))
        .map((entry) => join(autoDir, entry.name))];
      if (candidates.some((entry) => isKnownOsAdapterEntry(entry) || isOwnedOsExtension(entry, OS_MCP_EXTENSION_PATH))) {
        throw new Error("Known adapter/wrapper activation in global autoextensions is unsupported; use one explicit entry outside extensions/");
      }
    }
    const packages: unknown[] = Array.isArray(settings.packages) ? settings.packages : [settings.packages];
    for (const entry of packages) {
      const source = typeof entry === "string" ? entry : (entry as any)?.source;
      if (typeof source === "string" && (isKnownOsAdapterEntry(source) || isOwnedOsExtension(source, OS_MCP_EXTENSION_PATH))) {
        throw new Error("pi-mcp-adapter/wrapper activation via settings.packages is unsupported; use one explicit global index.ts/directory entry");
      }
    }
    const wrappers: number[] = [];
    const adapters: { index: number; config: OsAdapterConfig }[] = [];
    extensions.forEach((entry, index) => {
      if (isOwnedOsExtension(entry, OS_MCP_EXTENSION_PATH)) {
        wrappers.push(index);
        return;
      }
      const source = typeof entry === "string" ? entry : (entry as any)?.path ?? (entry as any)?.source;
      if (typeof source === "string" && isOwnedOsExtension(source, OS_MCP_EXTENSION_PATH)) {
        throw new Error("CCT adapter wrapper requires a string global file entry");
      }
      if (typeof source !== "string" || !isKnownOsAdapterEntry(source)) return;
      if (typeof entry !== "string") throw new Error("pi-mcp-adapter requires a string global file/directory entry");
      adapters.push({ index, config: { version: 1, adapterEntry: entry, adapterPath: verifyOsAdapterEntry(entry) } });
    });
    if (wrappers.length > 1 || adapters.length > 1 || (wrappers.length && adapters.length)) {
      throw new Error("Ambiguous pi-mcp-adapter activation: duplicate wrapper/original entries; enable exactly one");
    }
    if (wrappers.length && !saved) throw new Error("CCT adapter wrapper is present but cct-adapter.json is missing; restore its original entry before retrying");
    if (saved && adapters.length && (saved.adapterEntry !== adapters[0].config.adapterEntry
        || saved.adapterPath !== adapters[0].config.adapterPath)) {
      throw new Error("Saved CCT adapter state conflicts with the explicit original entry");
    }
    if (installing && saved && !wrappers.length && !adapters.length) {
      throw new Error("Saved CCT adapter state has no matching wrapper/original entry; restore the original before retrying");
    }
    const config = saved ?? adapters[0]?.config;
    const next = [...extensions];
    if (wrappers.length) next[wrappers[0]] = installing ? OS_MCP_EXTENSION_PATH : saved!.adapterEntry;
    else if (installing && adapters.length) next[adapters[0].index] = OS_MCP_EXTENSION_PATH;
    // Only CCT-owned entries are de-duplicated; unfamiliar duplicate entries survive.
    const other = next.filter((entry) => !isCctOsExtension(entry));
    return { extensions: installing ? [OS_EXTENSION_PATH, ...other] : other, config, saved };
  } catch (error: any) {
    die(`Cannot configure CCT os adapter wrapper: ${error.message}; no os configs changed.`);
  }
}

function removeOsAdapterState(path: string, saved: OsAdapterConfig): void {
  // Do not delete an unrelated/stale backup. A backup is owned only if it validates
  // and records this exact original; unlinking a symlink never deletes its target.
  const backup = path + ".bak";
  try {
    const previous = validateOsAdapterConfig(JSON.parse(readFileSync(backup, "utf8")));
    if (previous.adapterEntry === saved.adapterEntry && previous.adapterPath === saved.adapterPath) unlinkSync(backup);
  } catch {}
  unlinkSync(path);
}

function installOs(): void {
  const paths = osConfigPaths();
  if (!findOsPackage()) die("Cannot verify an installed @the-omics-os/os package for the os executable; no os configs changed.");
  const { settings, mcp } = readOsConfigs(paths);
  const adapter = osAdapterPreflight(settings, true);
  const cfg = readJsonFile(CONFIG_PATH);
  const tsx = createRequire(import.meta.url).resolve("tsx/cli");
  if (!existsSync(tsx)) die(`Missing CCT dependency: ${tsx}; install CCT dependencies before configuring os.`);
  const previous = mcp.mcpServers?.cct;
  const env: Record<string, string> = { ...previous?.env, CCT_RUNTIME: "os", CCT_TOOL_SURFACE: "compact", CCT_OS_INBOX_BODY: "1" };
  const broker = process.env.CCT_BROKER ?? cfg.broker;
  const token = process.env.CCT_TOKEN ?? cfg.token;
  if (broker) env.CCT_BROKER = broker;
  if (token) env.CCT_TOKEN = token;
  mcp.mcpServers = {
    ...mcp.mcpServers,
    cct: {
      ...previous,
      command: process.execPath,
      args: [tsx, SERVER_PATH],
      env,
      lifecycle: "keep-alive",
      directTools: true,
      toolPrefix: "none",
    },
  };
  // Reserve human prompts before async handlers. The wrapper replaces the adapter
  // at its existing slot; no third-party file or unrelated extension is modified.
  settings.extensions = adapter.extensions;
  if (adapter.config && !adapter.saved) writeOsJsonIfChanged(paths.adapter, adapter.config);
  writeOsJsonIfChanged(paths.mcp, mcp);
  writeOsJsonIfChanged(paths.settings, settings);
  console.log("CCT installed for os (global). Restart os to activate.");
  if (adapter.config) console.log("CCT outgoing wrapper enabled for the verified pi-mcp-adapter@2.33.0 original; uninstall --os restores its exact entry.");
  else console.log("Missing CCT outgoing wrapper capability: no identifiable explicit global pi-mcp-adapter entry. Existing adapter behavior is unchanged.");
  console.log("Requirement: install/enable pi-mcp-adapter separately in os; CCT does not install it.");
  console.log("Requirement: the os host must retain this adapter directory environment; Q7 normally sets PI_CODING_AGENT_DIR=${OS_CODING_AGENT_DIR:-$HOME/.os/agent}.");
}

function uninstallOs(): void {
  const paths = osConfigPaths();
  const { settings, mcp } = readOsConfigs(paths);
  const adapter = osAdapterPreflight(settings, false);
  if (mcp.mcpServers && Object.hasOwn(mcp.mcpServers, "cct")) {
    delete mcp.mcpServers.cct;
    writeOsJsonIfChanged(paths.mcp, mcp);
  }
  if (settings.extensions && JSON.stringify(settings.extensions) !== JSON.stringify(adapter.extensions)) {
    settings.extensions = adapter.extensions;
    writeOsJsonIfChanged(paths.settings, settings);
  }
  if (adapter.saved) removeOsAdapterState(paths.adapter, adapter.saved);
  console.log("CCT uninstalled from os (global). Restart os to deactivate.");
}

function readTomlFile(path: string): string {
  if (!existsSync(path)) return "";
  return readFileSync(path, "utf-8");
}

function ensureTomlEnvVars(toml: string, vars: string[]): { toml: string; changed: boolean } {
  const lines = toml.split("\n");
  const start = lines.findIndex((line) => line.trim() === "[mcp_servers.cct]");
  if (start === -1) return { toml, changed: false };

  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].match(/^\s*\[/)) {
      end = i;
      break;
    }
  }

  const envLineIndex = lines.slice(start + 1, end).findIndex((line) => line.trim().startsWith("env_vars"));
  const quoted = vars.map((v) => `"${v}"`);

  if (envLineIndex !== -1) {
    const absoluteIndex = start + 1 + envLineIndex;
    const missing = quoted.filter((v) => !lines[absoluteIndex].includes(v));
    if (missing.length === 0) return { toml, changed: false };
    lines[absoluteIndex] = lines[absoluteIndex].replace(/\]\s*$/, (suffix) => {
      const needsComma = !lines[absoluteIndex].match(/\[\s*\]\s*$/) && !lines[absoluteIndex].trim().endsWith("[");
      return `${needsComma ? ", " : ""}${missing.join(", ")}${suffix}`;
    });
    return { toml: lines.join("\n"), changed: true };
  }

  lines.splice(end, 0, `env_vars = [${quoted.join(", ")}]`);
  return { toml: lines.join("\n"), changed: true };
}

function installCodex(): void {
  const cfg = readJsonFile(CONFIG_PATH);
  const configDir = join(homedir(), ".codex");
  if (!existsSync(configDir)) mkdirSync(configDir, { recursive: true });

  let toml = readTomlFile(CODEX_CONFIG_PATH);
  const requiredEnvVars = ["CODEX_THREAD_ID", "CODEX_SESSION_ID", "CCT_CODEX_SESSION_ID"];

  // Add codex_hooks feature flag if not present
  if (!toml.includes("codex_hooks")) {
    if (toml.includes("[features]")) {
      toml = toml.replace("[features]", "[features]\ncodex_hooks = true");
    } else {
      toml += "\n[features]\ncodex_hooks = true\n";
    }
  }

  // Add MCP server if not present
  if (!toml.includes("[mcp_servers.cct]")) {
    const envParts: string[] = [`CCT_RUNTIME = "codex"`, `CCT_BROKER = "${cfg.broker || "http://127.0.0.1:7888"}"`];
    const envVarsList: string[] = requiredEnvVars.map((v) => `"${v}"`);
    if (cfg.token) envVarsList.push(`"CCT_TOKEN"`);

    let mcpSection = `\n[mcp_servers.cct]\ncommand = "npx"\nargs = ["tsx", "${SERVER_PATH}"]\ncwd = "${CCT_DIR}"\nstartup_timeout_sec = 10\ntool_timeout_sec = 30\nenv = { ${envParts.join(", ")} }\n`;
    if (envVarsList.length > 0) {
      mcpSection += `env_vars = [${envVarsList.join(", ")}]\n`;
    }
    toml += mcpSection;
    console.log(`Added [mcp_servers.cct] to ${CODEX_CONFIG_PATH}`);
  } else {
    const vars = cfg.token ? [...requiredEnvVars, "CCT_TOKEN"] : requiredEnvVars;
    const ensured = ensureTomlEnvVars(toml, vars);
    toml = ensured.toml;
    if (ensured.changed) console.log(`Updated CCT env_vars in ${CODEX_CONFIG_PATH}`);
    console.log(`MCP server 'cct' already in ${CODEX_CONFIG_PATH}`);
  }

  // Add hooks if not present
  if (!toml.includes("hook-codex.sh")) {
    toml += `\n[[hooks.PreToolUse]]\nmatcher = ".*"\n\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "${HOOK_CODEX_PATH}"\ntimeout = 1\n`;
    console.log(`Added PreToolUse hook to ${CODEX_CONFIG_PATH}`);
  }

  if (!toml.includes("prompt-codex.sh")) {
    toml += `\n[[hooks.UserPromptSubmit]]\n\n[[hooks.UserPromptSubmit.hooks]]\ntype = "command"\ncommand = "${PROMPT_CODEX_PATH}"\ntimeout = 1\n`;
    console.log(`Added UserPromptSubmit hook to ${CODEX_CONFIG_PATH}`);
  }

  if (!toml.includes("session-start-codex.sh")) {
    toml += `\n[[hooks.SessionStart]]\nmatcher = "startup|resume"\n\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = "${SESSION_START_CODEX_PATH}"\ntimeout = 1\n`;
    console.log(`Added SessionStart hook to ${CODEX_CONFIG_PATH}`);
  }

  backupFile(CODEX_CONFIG_PATH);
  writeFileSync(CODEX_CONFIG_PATH, toml);
  console.log(`\nCCT installed for Codex CLI. Restart Codex sessions to activate.`);
  console.log(`  Busy delivery: PreToolUse hook blocks until messages read`);
  console.log(`  Idle delivery: UserPromptSubmit injects context on next prompt`);
}

function installGrok(): void {
  const cfg = readJsonFile(CONFIG_PATH);

  // Hooks: busy delivery. Folder trust applies (`/hooks-trust` in grok, or --trust).
  mkdirSync(dirname(GROK_HOOKS_FILE), { recursive: true });
  backupFile(GROK_HOOKS_FILE);
  const entry = { hooks: [{ type: "command", command: `bash "${HOOK_GROK_PATH}"`, timeout: 3 }] };
  writeJsonFile(GROK_HOOKS_FILE, { hooks: { PreToolUse: [entry], Stop: [entry] } });
  console.log(`Added grok hooks to ${GROK_HOOKS_FILE}`);

  // MCP: grok also loads ~/.claude.json (Claude Code compat), where `cct` is already
  // registered by installClaude; the server auto-detects the grok runtime from there.
  const claudeCct = readJsonFile(GLOBAL_CLAUDE_JSON).mcpServers?.cct;
  let toml = readTomlFile(GROK_CONFIG_TOML);
  if (claudeCct) {
    console.log(`MCP server 'cct' is loaded from ${GLOBAL_CLAUDE_JSON} (${claudeCct.args?.join(" ") ?? "?"}); nothing added to ${GROK_CONFIG_TOML}`);
  } else if (toml.includes("[mcp_servers.cct]")) {
    console.log(`MCP server 'cct' already in ${GROK_CONFIG_TOML}`);
  } else {
    const env = [`CCT_RUNTIME = "grok"`];
    if (cfg.broker) env.push(`CCT_BROKER = "${cfg.broker}"`);
    if (cfg.token) env.push(`CCT_TOKEN = "${cfg.token}"`);
    toml += `${toml && !toml.endsWith("\n") ? "\n" : ""}\n[mcp_servers.cct]\ncommand = "npx"\nargs = ["tsx", "${SERVER_PATH}"]\nenv = { ${env.join(", ")} }\n`;
    backupFile(GROK_CONFIG_TOML);
    writeFileSync(GROK_CONFIG_TOML, toml);
    console.log(`Added [mcp_servers.cct] to ${GROK_CONFIG_TOML}`);
  }

  // Status row (the visible "a DM arrived" signal). One status line per user, so never
  // replace or duplicate one that exists: any mention of status_line leaves the file alone.
  toml = readTomlFile(GROK_CONFIG_TOML);
  if (/status_line/.test(toml)) {
    console.log(`Left the existing status line in ${GROK_CONFIG_TOML}; to show CCT there, call: bash "${STATUSLINE_GROK_PATH}" < payload.json`);
  } else {
    backupFile(GROK_CONFIG_TOML);
    writeFileSync(GROK_CONFIG_TOML, `${toml}${toml && !toml.endsWith("\n") ? "\n" : ""}\n[ui.status_line]\ntype = "command"\ncommand = "${STATUSLINE_GROK_PATH}"\nrefresh_interval = 2\n`);
    console.log(`Added the CCT status line ([ui.status_line]) to ${GROK_CONFIG_TOML}`);
  }

  console.log("\nCCT installed for grok-cli (global). Restart grok sessions to activate.");
  console.log("  Busy delivery: PreToolUse note + one Stop gate per turn (hooks need folder trust: /hooks-trust)");
  console.log("  Idle delivery: the agent starts one persistent monitor (its CCT instructions say how; a hook reminds it once per session)");
  console.log("  Visible signal: status row `CCT <name> · ✉ DM(n) · wake on|off`");
}

function removeCctFromToml(toml: string): string {
  const lines = toml.split("\n");
  const result: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Skip [mcp_servers.cct] section (single table, ends at next [header])
    if (line.trim() === "[mcp_servers.cct]") {
      i++;
      while (i < lines.length && !lines[i].match(/^\s*\[/)) i++;
      continue;
    }

    // Skip [[hooks.*]] blocks that reference our scripts
    if (line.match(/^\[\[hooks\.(PreToolUse|UserPromptSubmit|SessionStart)\]\]/)) {
      // Look ahead to see if this block references a CCT script
      let end = i + 1;
      while (end < lines.length && !lines[end].match(/^\s*\[\[/) && !lines[end].match(/^\s*\[(?!\[)/)) end++;
      const block = lines.slice(i, end).join("\n");
      if (block.includes("hook-codex.sh") || block.includes("prompt-codex.sh") || block.includes("session-start-codex.sh")) {
        i = end;
        // Skip trailing blank lines
        while (i < lines.length && lines[i].trim() === "") i++;
        continue;
      }
    }

    result.push(line);
    i++;
  }

  return result.join("\n").replace(/\n{3,}/g, "\n\n");
}

function uninstallCodex(): void {
  if (!existsSync(CODEX_CONFIG_PATH)) {
    console.log("No Codex config found.");
    return;
  }

  const toml = readTomlFile(CODEX_CONFIG_PATH);
  const cleaned = removeCctFromToml(toml);

  if (cleaned !== toml) {
    backupFile(CODEX_CONFIG_PATH);
    writeFileSync(CODEX_CONFIG_PATH, cleaned);
    console.log(`Removed CCT from ${CODEX_CONFIG_PATH}`);
  } else {
    console.log(`No CCT entries found in ${CODEX_CONFIG_PATH}`);
  }
}

/** Drops one `[header]` table (to the next header) when its body contains `mustContain`; a blank line before it goes too. */
function dropTomlSection(toml: string, header: string, mustContain: string): string {
  const lines = toml.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== header) { out.push(lines[i]); continue; }
    let end = i + 1;
    while (end < lines.length && !/^\s*\[/.test(lines[end])) end++;
    if (!lines.slice(i, end).join("\n").includes(mustContain)) { out.push(lines[i]); continue; }
    if (out.length > 0 && out[out.length - 1].trim() === "") out.pop();
    i = end - 1;
  }
  return out.join("\n");
}

function uninstallGrok(): void {
  let removed = false;
  if (existsSync(GROK_HOOKS_FILE)) {
    if (readFileSync(GROK_HOOKS_FILE, "utf-8").includes("hook-grok.sh")) {
      unlinkSync(GROK_HOOKS_FILE);
      console.log(`Removed ${GROK_HOOKS_FILE}`);
      removed = true;
    } else {
      console.log(`Left ${GROK_HOOKS_FILE}: it does not reference hook-grok.sh`);
    }
  }
  const toml = readTomlFile(GROK_CONFIG_TOML);
  // Section-scoped on purpose: removeCctFromToml also strips Codex-style hook blocks.
  let cleaned = dropTomlSection(toml, "[mcp_servers.cct]", "");
  cleaned = dropTomlSection(cleaned, "[ui.status_line]", "statusline-grok.sh");
  if (cleaned !== toml) {
    backupFile(GROK_CONFIG_TOML);
    writeFileSync(GROK_CONFIG_TOML, cleaned);
    console.log(`Removed CCT sections ([mcp_servers.cct], CCT [ui.status_line]) from ${GROK_CONFIG_TOML}`);
    removed = true;
  }
  if (existsSync(GROK_LEGACY_PLUGIN_FILE) && readFileSync(GROK_LEGACY_PLUGIN_FILE, "utf-8").includes("grok-plugin.ts")) {
    unlinkSync(GROK_LEGACY_PLUGIN_FILE);
    console.log(`Removed ${GROK_LEGACY_PLUGIN_FILE}`);
    removed = true;
  }
  if (!removed) console.log(`No CCT entries found for grok in ${GROK_CONFIG_DIR}`);
}

async function cmdUninstall(args: string[]) {
  const runtimes = selectInstallRuntimes(args);
  for (const runtime of runtimes) {
    if (runtime === "claude") uninstallClaude(args.includes("--project"));
    if (runtime === "codex") uninstallCodex();
    if (runtime === "os") uninstallOs();
    if (runtime === "grok") uninstallGrok();
  }
}

function uninstallClaude(projectMode: boolean) {
  const { claudeJson: CLAUDE_JSON, claudeSettings: CLAUDE_SETTINGS } = resolveTargetPaths(projectMode);
  const scope = projectMode ? "project" : "global";

  // 1. Remove MCP
  const claudeJson = readJsonFile(CLAUDE_JSON);
  if (claudeJson.mcpServers?.cct) {
    delete claudeJson.mcpServers.cct;
    writeJsonFile(CLAUDE_JSON, claudeJson);
    console.log(`Removed MCP server from ${CLAUDE_JSON} (${scope})`);
  } else {
    console.log(`No CCT MCP entry in ${CLAUDE_JSON}`);
  }

  // 2. Remove hook
  const settings = readJsonFile(CLAUDE_SETTINGS);
  if (settings.hooks?.PreToolUse) {
    const before = settings.hooks.PreToolUse.length;
    settings.hooks.PreToolUse = settings.hooks.PreToolUse.filter(
      (entry: any) => {
        if (!entry.hooks) return true;
        return !entry.hooks.some((h: any) => h.command && h.command.includes("hook.sh"));
      }
    );
    if (settings.hooks.PreToolUse.length === 0) {
      delete settings.hooks.PreToolUse;
    }
    if (Object.keys(settings.hooks).length === 0) {
      delete settings.hooks;
    }
    writeJsonFile(CLAUDE_SETTINGS, settings);
    if (settings.hooks?.PreToolUse?.length !== before) {
      console.log(`Removed PreToolUse hook from ${CLAUDE_SETTINGS} (${scope})`);
    } else {
      console.log(`No CCT hook found in ${CLAUDE_SETTINGS}`);
    }
  } else {
    console.log(`No hooks in ${CLAUDE_SETTINGS}`);
  }

  console.log(`\nCCT uninstalled from Claude Code (${scope}). Restart sessions to deactivate.`);
}

// --- Main ---

const args = process.argv.slice(2);
const cmd = args[0];
const subArgs = args.slice(1);

try {
  switch (cmd) {
    case "help":
    case "--help":
    case "-h":
    case undefined:
      await cmdHelp();
      break;
    case "version":
    case "--version":
    case "-v":
      console.log(packageVersion());
      break;
    case "status":
      await cmdStatus(subArgs);
      break;
    case "whoami":
      await cmdWhoami();
      break;
    case "peers":
      await cmdPeers();
      break;
    case "pools":
      await cmdPools();
      break;
    case "pool": {
      const subCmd = subArgs[0];
      const poolArgs = subArgs.slice(1);
      switch (subCmd) {
        case "create":
          await cmdPoolCreate(poolArgs);
          break;
        case "delete":
          await cmdPoolDelete(poolArgs);
          break;
        case "invite":
          await cmdPoolInvite(poolArgs);
          break;
        default:
          die(`Unknown pool command: ${subCmd}. Use: create, delete, invite`);
      }
      break;
    }
    case "send":
      await cmdSend(subArgs);
      break;
    case "broadcast":
      await cmdBroadcast(subArgs);
      break;
    case "messages":
      await cmdMessages(subArgs);
      break;
    case "services":
      await cmdServices();
      break;
    case "start":
      await cmdStart();
      break;
    case "lan-start":
      await cmdLanStart(subArgs);
      break;
    case "kill":
      await cmdKill();
      break;
    case "config":
      await cmdConfig(subArgs);
      break;
    case "install":
      await cmdInstall(subArgs);
      break;
    case "uninstall":
      await cmdUninstall(subArgs);
      break;
    default:
      die(`Unknown command: ${cmd}. Run "cct help" for usage.`);
  }
} catch (e: any) {
  if (e.code === "ConnectionRefused" || e.message?.includes("connect")) {
    die("Broker not running. Start with: cct start");
  }
  throw e;
}
