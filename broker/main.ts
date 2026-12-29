// Start and end of the broker, and the table of its calls.
import { chmodSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import {
  BROKER_INFO_PATH, BROKER_PORT, BROKER_STOPPED_PATH, CCT_DIR, DB_PATH, FLAGS_DIR, PIDMAP_DIR, PRESENCE_INTERVAL_MS, brokerAddress, readConfig,
} from "../shared/constants.ts";
import { PKG_ROOT } from "../shared/paths.ts";
import type { HealthResponse, StatusResponse } from "../shared/types.ts";
import { PROTOCOL, VERSION } from "../shared/version.ts";
import { db, iso, meta, openDb, setClock, setMeta } from "./db.ts";
import { clean, housekeep } from "./housekeeping.ts";
import { type Routes, authMode, demandedToken, isLoopback, listen, loadLocalToken, serve, setAccess, writePrivate } from "./http.ts";
import { withLegacy } from "./legacy.ts";
import { lastError, log, logError } from "./log.ts";
import { history, inbox, messageLog, read, send } from "./messages.ts";
import { type PeerRow, findPeer, heartbeat, listPeers, register, rekey, setSummary, unregister } from "./peers.ts";
import {
  poolClaim, poolClose, poolContext, poolCreate, poolInfo, poolInvite, poolJoin, poolLeave, poolMetadata, poolRemove, poolUnclaim, poolsInUse,
  restoreAllMemberships,
} from "./pools.ts";
import { connections, onlineIds, startPresence, waker } from "./presence.ts";
import { BACKUP_DIR, databaseBytes, migrate, schemaVersion } from "./schema.ts";
import { listServices, registerService, serviceHeartbeat } from "./services.ts";
import { openWaits, wait } from "./wait.ts";

let startedAt = "";

export const routes: Routes = withLegacy({
  "GET /health": { access: "public", run: health },
  "GET /status": { access: "token", run: status },

  "POST /register": { access: "open", run: register },
  "POST /peer/rekey": { access: "token", run: rekey },
  "POST /heartbeat": { access: "open", run: heartbeat },
  "POST /unregister": { access: "open", run: unregister },
  "POST /set-summary": { access: "open", run: setSummary },
  "POST /peer/list": { access: "token", run: listPeers },

  "POST /message/wait": { access: "token", run: wait },
  "POST /message/inbox": { access: "token", run: inbox },
  "POST /message/read": { access: "open", run: read },
  "POST /message/send": { access: "token", run: send },
  "POST /message/history": { access: "token", run: messageLog },

  "POST /pool/create": { access: "open", run: poolCreate },
  "POST /pool/join": { access: "open", run: poolJoin },
  "POST /pool/invite": { access: "open", run: poolInvite },
  "POST /pool/leave": { access: "open", run: poolLeave },
  "POST /pool/context": { access: "token", run: poolContext },
  "POST /pool/info": { access: "token", run: poolInfo },
  "POST /pool/history": { access: "token", run: history },
  "POST /pool/remove": { access: "token", run: poolRemove },
  "POST /pool/close": { access: "token", run: poolClose },
  "POST /pool/claim": { access: "token", run: poolClaim },
  "POST /pool/unclaim": { access: "token", run: poolUnclaim },
  "POST /pool/update-metadata": { access: "open", run: poolMetadata },

  "GET /services": { access: "open", run: listServices },
  "POST /service/register": { access: "open", anyType: true, run: registerService },
  "POST /service/heartbeat": { access: "open", anyType: true, run: serviceHeartbeat },

  "POST /message/poll": "gone",
  "POST /message/check": "gone",
  "POST /pool/members": "gone",
  "POST /pool/set-busy": "gone",
  "POST /pool/set-ready": "gone",
  "POST /pool/busy-peers": "gone",
});

function health(): HealthResponse {
  return {
    status: "ok", peers: onlineIds().length, pools: poolsInUse().length, service: "cct-broker", version: VERSION, protocol: PROTOCOL,
    pid: process.pid, schema: schemaVersion(), auth: authMode(),
  };
}

/** Only reads, so that a check of the installation changes nothing. */
function status(): StatusResponse {
  let backups: string[] = [];
  try { backups = readdirSync(BACKUP_DIR).filter((name) => name.endsWith(".db")).sort(); } catch {} // There was nothing to back up.
  return {
    ...health(),
    started_at: startedAt,
    migrated_at: meta("migrated_at") ?? null,
    db_bytes: databaseBytes(),
    backups,
    waits: openWaits(),
    sessions: onlineIds().map(findPeer).filter((peer): peer is PeerRow => !!peer).map(({ id, name, runtime, cwd }) => {
      const live = connections(id), newest = live[live.length - 1];
      const old = live.some(({ version }) => version === null);
      return { id, name, runtime, cwd, pid: newest.pid, client_version: old ? null : newest.version, waker: waker(id), connections: live.length };
    }),
    last_error: lastError,
  };
}

/** Why the broker did not start, and its exit code: 1 refused or failed, 3 the port is taken, 4 another broker holds the folder. */
export class NotStarted extends Error {
  constructor(message: string, readonly exitCode: 1 | 3 | 4) { super(message); }
}

/** Only one broker works on a folder. SQLite holds the lock as long as the handle is open, and the system frees it when the process ends. */
function takeLock(): DatabaseSync {
  const lock = new DatabaseSync(join(CCT_DIR, "broker.lock.db"));
  try {
    // Only a write makes SQLite take the lock and, in this mode, keep it.
    lock.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN IMMEDIATE; PRAGMA user_version = 1; COMMIT");
    return lock;
  } catch (error) {
    lock.close();
    throw error;
  }
}

/** Lock, then port. With CCT_WAIT_PORT_MS it waits for a running broker to end, and holds neither of the two meanwhile. */
async function takePlace(host: string, port: number): Promise<{ lock: DatabaseSync; server: { close(): void } }> {
  const patience = Number(process.env.CCT_WAIT_PORT_MS) || 0, until = performance.now() + patience;
  // Whoever starts the successor stops the old broker as soon as this line is there.
  if (patience) log("info", "waiting", { pid: process.pid });
  for (;;) {
    let lock: DatabaseSync | undefined;
    try {
      lock = takeLock();
      return { lock, server: await listen(host, port) };
    } catch (error) {
      lock?.close();
      const { code, errcode, message } = error as Error & { code?: string; errcode?: number };
      const locked = errcode === 5, taken = code === "EADDRINUSE"; // 5: SQLITE_BUSY
      if (!locked && !taken) throw new NotStarted(`CCT broker not started: ${message}`, 1);
      if (performance.now() >= until) {
        throw new NotStarted(`CCT broker not started: ${taken ? `port ${port} is taken` : `another broker uses ${CCT_DIR}`}`, taken || patience ? 3 : 4);
      }
      await sleep(20);
    }
  }
}

export interface Broker {
  port: number;
  /** What the timer does every 30 s. */
  housekeep(): void;
  /** Deletes what is old enough; the timer calls it now and then. */
  clean(): Promise<void>;
  close(): Promise<void>;
}

/** Starts the broker of this process; there can be only one. `now` replaces the clock in tests. */
export async function startBroker(
  { dir, port, host, now, config = readConfig() }: { dir: string; port: number; host: string; now?: () => number; config?: ReturnType<typeof readConfig> },
): Promise<Broker> {
  if (dir !== CCT_DIR) throw new Error("CCT_DIR has to name the folder before the broker is loaded");
  if (now) setClock(now);
  const token = demandedToken(config);
  if (!token && !isLoopback(host)) throw new NotStarted("CCT broker not started: a network address needs a token. Run: cct lan-start", 1);

  process.umask(0o077);
  for (const folder of [CCT_DIR, PIDMAP_DIR, FLAGS_DIR]) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    chmodSync(folder, 0o700);
  }
  const { lock, server } = await takePlace(host, port);
  const timers: NodeJS.Timeout[] = [];
  const close = async () => {
    for (const timer of timers) clearInterval(timer);
    server.close();
    if (db?.isOpen) db.close();
    lock.close();
  };

  // From here on nobody else can start a broker, and requests that arrive wait until serve().
  try {
    openDb(DB_PATH);
    if (!token && process.env.CCT_LOCAL !== "1" && meta("token_demanded") === "1") {
      throw new NotStarted("This broker serves other machines or demands a token, but no LAN setting is stored. Run: cct lan-start --token <token your clients use>, "
        + `behind a proxy with --bind 127.0.0.1\nLast bind address: ${meta("bind")}`, 1);
    }
    migrate();
    restoreAllMemberships();
    setMeta("token_demanded", token ? "1" : "0");
    setMeta("bind", host);
    const strict = typeof config.strict === "boolean" ? config.strict : meta("strict") === "1";
    setAccess({ token, strict, local: loadLocalToken() });
    timers.push(startPresence());
    startedAt = iso();
    writePrivate(BROKER_INFO_PATH, `${JSON.stringify({ pid: process.pid, port, host, version: VERSION, protocol: PROTOCOL, root: PKG_ROOT, started_at: startedAt })}\n`);
    rmSync(BROKER_STOPPED_PATH, { force: true });
  } catch (error) {
    await close();
    throw error instanceof NotStarted ? error : new NotStarted(`CCT broker not started: ${(error as Error).message}`, 1);
  }
  timers.push(setInterval(() => {
    try { housekeep(); } catch (error) { logError(error, "housekeep"); }
  }, PRESENCE_INTERVAL_MS).unref());
  serve(routes);
  log("info", "start", { version: VERSION, pid: process.pid, host, port, auth: authMode() });
  console.log(`CCT broker listening on ${host}:${port}`);
  return { port, housekeep, clean, close };
}

/** The program: address from the environment, then config.json. */
export async function main(): Promise<void> {
  const config = readConfig(), address = brokerAddress({}, config);
  const host = process.env.CCT_LOCAL === "1" ? "127.0.0.1" : process.env.CCT_HOST || config.host || "127.0.0.1";
  const port = process.env.CCT_PORT || address.remote ? BROKER_PORT : address.port;
  let broker: Broker;
  try {
    broker = await startBroker({ dir: CCT_DIR, port, host, config });
  } catch (error) {
    console.error((error as Error).message);
    process.exit(error instanceof NotStarted ? error.exitCode : 1);
  }
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      log("info", "stop", { pid: process.pid, signal });
      void broker.close().finally(() => process.exit(0));
    });
  }
}
