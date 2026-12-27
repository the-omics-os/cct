import * as path from "node:path";
import * as os from "node:os";
import { readFileSync } from "node:fs";

export const BROKER_PORT = parseInt(process.env.CCT_PORT ?? "7888", 10);
export const BROKER_BIND_HOST = process.env.CCT_HOST ?? "127.0.0.1";

export const CCT_DIR = process.env.CCT_DIR ?? path.join(os.homedir(), ".cct");
export const CODEX_HOME = process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
// os and the MCP adapter have separate resolvers. This constant describes os;
// the installer separately checks the adapter's PI_CODING_AGENT_DIR selection.
const osAgentOverride = process.env.OS_CODING_AGENT_DIR;
export const OS_AGENT_DIR = osAgentOverride
  ? path.resolve(osAgentOverride === "~" ? os.homedir()
    : osAgentOverride.startsWith("~/") ? path.join(os.homedir(), osAgentOverride.slice(2)) : osAgentOverride)
  : path.join(os.homedir(), ".os", "agent");
export const DB_PATH = path.join(CCT_DIR, "cct.db");
export const PIDMAP_DIR = path.join(CCT_DIR, "pidmaps");
export const FLAGS_DIR = path.join(CCT_DIR, "flags");
export const CONFIG_PATH = path.join(CCT_DIR, "config.json");

export const TOKEN_PATH = path.join(CCT_DIR, "token");
/** Written by the running broker: PID, port, bind address, version. */
export const BROKER_INFO_PATH = path.join(CCT_DIR, "broker.json");
/** Exists after `cct kill`: running sessions start no broker. */
export const BROKER_STOPPED_PATH = path.join(CCT_DIR, "broker.stopped");
export const BROKER_LOG_PATH = path.join(CCT_DIR, "broker.log");
export const BROKER_ERR_PATH = path.join(CCT_DIR, "broker.err");
export const INSTALL_PATH = path.join(CCT_DIR, "install.json");
export const SESSIONS_DIR = path.join(CCT_DIR, "sessions");
export const FIRED_DIR = path.join(CCT_DIR, "fired");

export interface Config {
  /** Where this machine connects, and the token it sends there. */
  broker?: string;
  token?: string;
  /** Bind address of a broker on this machine, and the token it demands. */
  host?: string;
  lan_token?: string;
  /** The configured address leads to another machine although it is a loopback address. */
  remote?: boolean;
  strict?: boolean;
}

/** config.json; empty if it is missing, undefined if it is damaged. */
function loadConfig(): Config | undefined {
  try {
    const value = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));
    return value && typeof value === "object" ? value : undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? {} : undefined;
  }
}
/** config.json; empty if it is missing or damaged. */
export const readConfig = (): Config => loadConfig() ?? {};
/** Then nobody knows whether the broker of this machine runs somewhere else. */
export const configDamaged = (): boolean => !loadConfig();

export interface BrokerAddress {
  /** Without a slash at the end. */
  url: string;
  port: number;
  /** The broker is on another machine: never start it, never look at its processes, never send it a token file. */
  remote: boolean;
}

export function brokerAddress(env: NodeJS.ProcessEnv = process.env, config: Config = readConfig()): BrokerAddress {
  const raw = env.CCT_BROKER ?? config.broker;
  const defaultPort = parseInt(env.CCT_PORT ?? "7888", 10);
  if (!raw) return { url: `http://127.0.0.1:${defaultPort}`, port: defaultPort, remote: config.remote === true };
  const url = (/^https?:\/\//i.test(raw) ? raw : raw.includes(":") ? `http://${raw}` : `http://${raw}:${defaultPort}`).replace(/\/+$/, "");
  if (!URL.canParse(url)) return { url, port: defaultPort, remote: true };
  const { hostname, port, protocol } = new URL(url);
  const loopback = hostname === "localhost" || hostname === "[::1]" || /^127(\.\d+){3}$/.test(hostname);
  return { url, port: Number(port) || (protocol === "https:" ? 443 : 80), remote: !loopback || config.remote === true };
}

/** The token of the broker on this machine, "" if the address leads anywhere else. The token must never leave the machine. */
export function localToken({ port, remote }: BrokerAddress): string {
  if (remote) return "";
  try {
    const broker = JSON.parse(readFileSync(BROKER_INFO_PATH, "utf-8"));
    if (broker.port !== port || !Number.isInteger(broker.pid) || broker.pid < 1) return "";
    process.kill(broker.pid, 0);
    return readFileSync(TOKEN_PATH, "utf-8").trim();
  } catch {
    return "";
  }
}

const config = readConfig();
export const BROKER_ADDRESS = brokerAddress(process.env, config);

export const BROKER_URL = BROKER_ADDRESS.url;
export const IS_REMOTE = BROKER_ADDRESS.remote;
/** Only for clients of 0.2.x and the opencode plugin, which read it once at import. A broker must not demand it. */
export const BROKER_TOKEN = (process.env.CCT_TOKEN ?? config.token) || localToken(BROKER_ADDRESS);

export const POLL_INTERVAL_MS = 2000;
export const HEARTBEAT_INTERVAL_MS = 15000;
export const STALE_CHECK_INTERVAL_MS = 30000;

// --- Timing and limits of protocol 2; those of pools and messages are in message-rules.ts ---

/** An agent is online this long after its last sign of life. */
export const ONLINE_LEASE_MS = 45_000;
/** After a broker start, peers seen this shortly before the newest one count as online for one lease. */
export const START_SEED_MS = 60_000;
/** The awake clock counts each step between two looks as at most this, so sleep takes nobody offline. */
export const AWAKE_STEP_MS = 10_000;
/** How often the broker stores who is offline and writes offline notices. */
export const PRESENCE_INTERVAL_MS = 30_000;

/** How long a client asks the broker to hold a wait. A remote one is shorter, because proxies cut idle requests. */
export const HOLD_LOCAL_MS = 50_000;
export const HOLD_REMOTE_MS = 25_000;
export const HOLD_DEFAULT_MS = 25_000;
export const HOLD_MAX_MS = 55_000;
export const MAX_WAITS_PER_PEER = 8;
export const MAX_WAITS_TOTAL = 2_000;
export const KEEP_ALIVE_MS = 65_000;
export const MAX_REQUEST_BYTES = 1_048_576;
/** A larger request is read to its end, so that the client sees the refusal; here the connection is cut. */
export const CUT_REQUEST_BYTES = 33_554_432;

/** Messages count as read this long after the answer that holds them was written. */
export const SETTLE_MS = 5_000;
export const REKEY_RETRY_MS = 5_000;
/** How often a session looks whether an old broker was replaced. */
export const OLD_BROKER_CHECK_MS = 30_000;

export const DAY_MS = 86_400_000;
/** Retention: nothing goes before the first, then read messages, idle identities and those that cannot come back. */
export const KEEP_AFTER_MIGRATION_MS = 14 * DAY_MS;
export const KEEP_READ_MESSAGES_MS = 30 * DAY_MS;
export const KEEP_IDLE_PEERS_MS = 30 * DAY_MS;
export const KEEP_ENDED_PEERS_MS = 1 * DAY_MS;
/** After an absence longer than the first, no identity is deleted for the second. */
export const LONG_ABSENCE_MS = 3 * DAY_MS;
export const KEEP_AFTER_ABSENCE_MS = 7 * DAY_MS;

/** Two error texts are part of the protocol: servers of 0.2.x compare them literally. */
export const PEER_NOT_FOUND = "peer not found";
export const BAD_SECRET = "invalid peer_secret";

export const PEER_SECRET_LENGTH = 32;
export const PEER_ID_LENGTH = 8;
