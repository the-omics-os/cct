// The commands that talk to a broker. A broker of 0.2.x has no /health protocol and gets the calls it knows.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BrokerClient, BrokerUnreachable } from "../shared/client.ts";
import { age, contextText, messageText, results } from "../shared/message-text.ts";
import { resolveOsAgentDir, isOwnedOsExtension, osAdapterConfigPath } from "../shared/os-adapter-config.ts";
import { PKG_ROOT } from "../shared/paths.ts";
import type { Answer, HealthResponse, PeerInfo, PoolEntry, PeerEntry } from "../shared/types.ts";
import { PROTOCOL, VERSION } from "../shared/version.ts";
import { Fail } from "./files.ts";
import { localIdentity } from "./identity.ts";
import { adapterDir, OS_EXTENSION, OS_WRAPPER } from "./install/os.ts";

export const client = new BrokerClient();
export const CLI = { peer_id: "cli" };

export function data<T>(answer: Answer<T>): T {
  if (!answer.ok) throw new Fail(`Error: ${answer.error}`);
  return answer.data;
}

/** The running broker, or the message that there is none. */
export async function broker(): Promise<HealthResponse & { old: boolean }> {
  try {
    const health = data(await client.get("/health", { timeoutMs: 2_000 }));
    return { ...health, old: !health.protocol };
  } catch (error) {
    if (!(error instanceof BrokerUnreachable)) throw error;
    throw new Fail(client.remote ? `Cannot reach remote broker at ${client.url}. Is it running?` : "Broker not running. Start with: cct start");
  }
}

/** A difference in versions is never fatal; it is only said. */
export function versionLine(health: HealthResponse): string | undefined {
  const theirs = health.version ?? "0.2.x";
  if (health.version === VERSION) return;
  const older = !health.version || health.version.localeCompare(VERSION, undefined, { numeric: true }) < 0;
  return older
    ? `CCT: the broker (${theirs}) is older than this session (${VERSION}). Run: cct restart${(health.protocol ?? 1) < PROTOCOL ? "; messages arrive by polling" : ""}`
    : `CCT: this session runs ${VERSION}, the broker runs ${theirs}. Restart this session to update.`;
}

const cell = (text: string, width: number) => (text.length >= width ? text.slice(0, width) : text.padEnd(width));

function table(columns: [string, number][], rows: string[][]): void {
  const line = (cells: string[]) => cells.map((text, i) => (columns[i][1] ? cell(text, columns[i][1]) : text)).join(" ");
  const header = line(columns.map(([title]) => title));
  console.log([header, "-".repeat(header.length), ...rows.map(line)].join("\n"));
}

interface Peer {
  id: string; name: string; cwd: string; branch: string | null; summary: string; pools: string[]; roles: string[];
  /** " offline 3h"; a broker of 0.2.x lists online agents only. */
  away: string;
}

async function peerList(old: boolean): Promise<Peer[]> {
  if (old) {
    return data(await client.postOld("/list-peers", {})).map((p: PeerInfo) => ({
      ...p, branch: p.git_branch, pools: p.pools.map((pool) => pool.pool_name), roles: p.pools.map((pool) => `${pool.pool_name}(${pool.role})`), away: "",
    }));
  }
  const { peers } = data(await client.post("/peer/list", CLI));
  return peers.map((p: PeerEntry) => ({ ...p, branch: p.git_branch, roles: p.pools, away: p.state === "offline" ? ` offline ${age(p.last_seen)}` : "" }));
}

interface Pool { name: string; purpose: string; members: { name: string; role: string }[]; status: string }

async function poolList(old: boolean): Promise<Pool[]> {
  if (old) {
    return data(await client.postOld("/pool/list", {})).map((p) => ({
      ...p, members: p.members.map((m) => ({ name: m.peer_name, role: m.role })),
    }));
  }
  const { pools } = data(await client.post("/pool/info", { ...CLI, scope: "all" }));
  return pools.map((p: PoolEntry) => ({ ...p, status: "active" }));
}

// --- status ---

function jsonQuiet(path: string): { value?: any; error?: string } {
  if (!existsSync(path)) return {};
  try {
    return { value: JSON.parse(readFileSync(path, "utf8")) };
  } catch (error: any) {
    return { error: `${path}: ${error.message}` };
  }
}

/** The os connection, read only. Entries of another CCT installation are stale: `cct install --os` must run again. */
export function osStatus() {
  const settingsPath = join(resolveOsAgentDir(), "settings.json");
  const mcpPath = join(adapterDir(), "mcp.json");
  const statePath = osAdapterConfigPath();
  const settings = jsonQuiet(settingsPath), mcp = jsonQuiet(mcpPath);
  const extensions: unknown[] = Array.isArray(settings.value?.extensions) ? settings.value.extensions : [];
  const extension = extensions.some((e) => isOwnedOsExtension(e, OS_EXTENSION));
  const wrapper = extensions.some((e) => isOwnedOsExtension(e, OS_WRAPPER));
  const foreign = extensions.some((e) => typeof e === "string"
    && /(?:^|[/\\])os-(?:mcp-|inbox-)?extension\.ts$/.test(e) && /cct/i.test(e)
    && !isOwnedOsExtension(e, OS_EXTENSION) && !isOwnedOsExtension(e, OS_WRAPPER));
  const server = mcp.value?.mcpServers?.cct;
  const serverArg = Array.isArray(server?.args) ? server.args[server.args.length - 1] : undefined;
  const mcpServer = ["server.ts", join("dist", "server.js")].some((file) => isOwnedOsExtension(serverArg, join(PKG_ROOT, file)));
  const commandOk = typeof server?.command === "string" && existsSync(server.command);
  const envOk = server?.env?.CCT_RUNTIME === "os" && server.env.CCT_OS_INBOX_BODY === "1";
  return {
    settings_path: settingsPath,
    mcp_path: mcpPath,
    adapter_state_path: statePath,
    extension,
    wrapper,
    adapter_state: existsSync(statePath),
    mcp_server: mcpServer,
    mcp_command_ok: commandOk,
    mcp_env_ok: envOk,
    stale: foreign || (server !== undefined && !mcpServer),
    connected: extension && mcpServer && commandOk && envOk,
    errors: [settings.error, mcp.error].filter(Boolean),
  };
}

async function oldSessions(): Promise<number | null> {
  try {
    const answer = await client.get("/status", { timeoutMs: 2_000 });
    return answer.ok && Array.isArray(answer.data.sessions) ? answer.data.sessions.filter((s) => !s.client_version).length : null;
  } catch {
    return null;
  }
}

export async function status(args: readonly string[]): Promise<void> {
  if (args.includes("--json")) {
    let health: HealthResponse | undefined;
    try {
      const answer = await client.get("/health", { timeoutMs: 2_000 });
      if (answer.ok) health = answer.data;
    } catch {}
    console.log(JSON.stringify({
      schema: 1,
      version: VERSION,
      package_dir: PKG_ROOT,
      node: process.version,
      broker: {
        url: client.url,
        mode: client.remote ? "remote" : "local",
        running: health !== undefined,
        peers: health?.peers ?? null,
        pools: health?.pools ?? null,
        version: health?.version ?? null,
        protocol: health?.protocol ?? null,
        sessions_old: health?.protocol ? await oldSessions() : null,
      },
      os: osStatus(),
    }, null, 2));
    return;
  }
  const health = await broker();
  const peers = await peerList(health.old), pools = await poolList(health.old);
  console.log("=== CCT Broker Status ===");
  console.log(`Broker:  ${client.url}`);
  console.log(`Mode:    ${client.remote ? "remote" : "local"}`);
  console.log(`Version: ${health.version ?? "0.2.x"}`);
  console.log(`Status:  ${health.status}`);
  console.log(`Peers:   ${health.peers}`);
  console.log(`Pools:   ${health.pools}`);
  const mismatch = versionLine(health);
  if (mismatch) console.log(mismatch);
  if (peers.length) {
    console.log("\nPeers:");
    for (const p of peers) console.log(`  ${p.name} (${p.id})${p.away} — ${p.cwd} [${p.branch ?? "no branch"}] pools: ${p.pools.join(", ") || "none"}`);
  }
  if (pools.length) {
    console.log("\nPools:");
    for (const p of pools) console.log(`  ${p.name} — ${p.purpose || "(no purpose)"} — members: ${p.members.map((m) => m.name).join(", ") || "empty"}`);
  }
}

export async function whoami(): Promise<void> {
  const identity = localIdentity();
  if (!identity) {
    throw new Fail(`No CCT identity found for this process.

If you are in Codex, restart the session after running "cct install", or ask the agent to call "cct" with action "status".
If you are in os, configure "cct install --os", restart os, and call "cct" with action "status" to register.
Do not use CODEX_THREAD_ID as a CCT address; it is only the Codex session/thread ID.`);
  }
  let peer: Peer | undefined;
  try {
    peer = (await peerList((await broker()).old)).find((p) => p.id === identity.peerId);
  } catch {}
  console.log("CCT identity for this session:");
  console.log(`  peer_id:   ${identity.peerId}`);
  console.log(`  peer_name: ${peer?.name ?? identity.peerName ?? "(unknown)"}`);
  if (peer) {
    console.log(`  cwd:       ${peer.cwd}`);
    console.log(`  branch:    ${peer.branch ?? "(none)"}`);
    console.log(`  pools:     ${peer.roles.join(", ") || "(none)"}`);
  }
  console.log(`  source:    ${identity.source}`);
  const thread = process.env.CODEX_THREAD_ID ?? process.env.CODEX_SESSION_ID;
  if (thread) console.log(`  codex_id:  ${thread} (not a CCT peer ID)`);
}

export async function peers(): Promise<void> {
  const list = await peerList((await broker()).old);
  if (!list.length) return console.log("No active peers.");
  table([["Name", 20], ["ID", 10], ["CWD", 30], ["Branch", 15], ["Summary", 25], ["Pools", 0]],
    list.map((p) => [p.name, p.id, p.cwd, p.branch ?? "-", p.summary || "-", (p.pools.join(", ") || "-") + p.away]));
}

export async function pools(): Promise<void> {
  const list = await poolList((await broker()).old);
  if (!list.length) return console.log("No active pools.");
  table([["Name", 20], ["Purpose", 30], ["Members", 30], ["Status", 0]],
    list.map((p) => [p.name, p.purpose || "-", p.members.map((m) => `${m.name}(${m.role})`).join(", ") || "-", p.status]));
}

export async function poolCreate(args: readonly string[]): Promise<void> {
  let name = "", purpose = "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--purpose" && i + 1 < args.length) purpose = args[++i];
    else name ||= args[i];
  }
  if (!name) throw new Fail('Usage: cct pool create <name> [--purpose "..."]');
  if ((await broker()).old) {
    const created = data(await client.postOld("/pool/create-cli", { name, purpose }));
    console.log(`Pool "${name}" created (${created.pool_id}).`);
    return;
  }
  console.log(results.create(data(await client.post("/pool/create", { ...CLI, name, purpose }))));
}

/** For a broker of 0.2.x: exact ID, then exact name. A prefix could reach a stranger. */
async function oldPeerId(query: string): Promise<string> {
  const all = data(await client.postOld("/list-peers", {}));
  const byId = all.find((p) => p.id === query);
  const matches = byId ? [byId] : all.filter((p) => p.name === query);
  if (!matches.length) throw new Fail(`Peer not found: ${query}`);
  if (matches.length > 1) {
    throw new Fail(`Ambiguous match for "${query}":\n${matches.map((p) => `  ${p.name} [${p.id}]`).join("\n")}\nUse the peer ID.`);
  }
  return matches[0].id;
}

export async function poolInvite(args: readonly string[]): Promise<void> {
  const [peer, pool] = args;
  if (!peer || !pool) throw new Fail("Usage: cct pool invite <peer-name-or-id> <pool-name>");
  if ((await broker()).old) {
    data(await client.postOld("/pool/invite-cli", { target_peer_id: await oldPeerId(peer), pool_name: pool }));
    console.log(`Invited ${peer} to pool "${pool}".`);
    return;
  }
  const invited = data(await client.post("/pool/invite", { ...CLI, pool_name: pool, peers: [peer] }));
  console.log(results.invite(pool, invited));
  if (invited.targets.some((t) => t.result === "not_found" || t.result === "ambiguous")) process.exitCode = 1;
}

export async function send(args: readonly string[]): Promise<void> {
  const [to, ...words] = args;
  if (!to || !words.length) throw new Fail("Usage: cct send <peer-name-or-id> <message...>");
  const body = words.join(" ");
  if ((await broker()).old) {
    const sent = data(await client.postOld("/message/send-cli", { to_peer_id: await oldPeerId(to), body }));
    console.log(`Message sent (id: ${sent.message_id}).`);
    return;
  }
  // "@x" addresses a pool, which is what broadcast is for.
  if (to.startsWith("@")) throw new Fail(`To reach a pool, use: cct broadcast ${to.slice(1)} <message...>`);
  console.log(results.send(to, data(await client.send({ ...CLI, to, body }))));
}

/** For what a broker of 0.2.x cannot do. */
async function needsNewBroker(): Promise<void> {
  if ((await broker()).old) throw new Fail("Needs broker 0.3.0. Run: cct restart");
}

export async function broadcast(args: readonly string[]): Promise<void> {
  // Only before the message or at its end, so that its words are never taken for the option.
  const at = [0, 1, args.length - 1].find((i) => args[i] === "--next"), next = at !== undefined;
  const [pool, ...words] = args.filter((_, i) => i !== at);
  if (!pool || !words.length) throw new Fail("Usage: cct broadcast <pool-name> <message...> [--next]");
  const body = words.join(" ");
  if (next) await needsNewBroker();
  if ((await broker()).old) {
    const sent = data(await client.postOld("/message/send-cli", { pool_name: pool, body }));
    console.log(`Broadcast to "${pool}" (${sent.recipient_count} recipients).`);
    return;
  }
  console.log(results.send(`@${pool}`, data(await client.send({ ...CLI, to: `@${pool}`, body, urgency: next ? "next" : "now" }))));
}

export async function messages(args: readonly string[]): Promise<void> {
  const at = args.indexOf("--pool");
  const { old } = await broker();
  const history = data(await client.post("/message/history", { pool_name: at >= 0 ? args[at + 1] : undefined, limit: 50 }));
  if (!history.length) return console.log("No messages.");
  // A broker of 0.2.x sends neither the recipient nor what the header of 0.3.0 needs.
  for (const m of history) {
    console.log(old ? `${m.pool_name ? `[${m.pool_name}]` : "[DM]"} ${m.from_name || m.from_id}: ${m.body}  (${m.created_at})` : messageText(m, CLI.peer_id));
  }
}

export async function poolShow(args: readonly string[]): Promise<void> {
  const [pool, ...rest] = args;
  if (!pool || rest.length) throw new Fail("Usage: cct pool show <pool-name>");
  await needsNewBroker();
  console.log(contextText(data(await client.post("/pool/context", { ...CLI, pool_name: pool })), CLI.peer_id));
}

export async function poolClose(args: readonly string[]): Promise<void> {
  const [pool, option, reason, ...rest] = args;
  if (!pool || rest.length || (option !== undefined && (option !== "--reason" || reason === undefined))) {
    throw new Fail('Usage: cct pool close <pool-name> [--reason "..."]');
  }
  await needsNewBroker();
  console.log(results.close(pool, data(await client.post("/pool/close", { ...CLI, pool_name: pool, reason }))));
}

export async function poolRemove(args: readonly string[]): Promise<void> {
  const [peer, pool, ...rest] = args;
  if (!peer || !pool || rest.length) throw new Fail("Usage: cct pool remove <peer-name-or-id> <pool-name>");
  await needsNewBroker();
  console.log(results.remove(pool, data(await client.post("/pool/remove", { ...CLI, pool_name: pool, peer }))));
}

export async function services(): Promise<void> {
  await broker();
  const list = data(await client.get("/services"));
  if (!list.length) return console.log("No registered services.");
  table([["ID", 12], ["Name", 28], ["Type", 8], ["URL", 35], ["Status", 10]],
    list.map((s) => [s.id, s.name, s.type, s.url ?? "-", s.status]));
}
