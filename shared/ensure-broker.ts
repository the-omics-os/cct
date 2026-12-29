// Starts the broker of this machine, for session servers and the command line. A running broker is never stopped or replaced.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync } from "node:fs";
import { BrokerClient, BrokerUnreachable } from "./client.ts";
import { BROKER_ERR_PATH, BROKER_STOPPED_PATH, CCT_DIR, CONFIG_PATH, brokerAddress, configDamaged } from "./constants.ts";
import { launchArgs, nodeCommand } from "./paths.ts";
import type { HealthResponse } from "./types.ts";

const ERR_LIMIT = 1_048_576;
const PROBE_MS = 2_000;
const POLL_MS = 250;
const START_MS = 10_000;
const BACKOFF_MS = [2_000, 4_000, 8_000, 16_000, 30_000];
const PAUSE_MS = 5 * 60_000;

export class BrokerStartError extends Error {}

export type Probe =
  | { state: "up"; health: HealthResponse }
  /** Something holds the port, but does not answer as a broker. */
  | { state: "other" }
  | { state: "none"; refused: boolean };

export async function probeBroker(client = new BrokerClient()): Promise<Probe> {
  try {
    const answer = await client.get("/health", { timeoutMs: PROBE_MS });
    return answer.ok ? { state: "up", health: answer.data } : { state: "other" };
  } catch (error) {
    if (!(error instanceof BrokerUnreachable)) throw error;
    return error.status === undefined ? { state: "none", refused: error.refused } : { state: "other" };
  }
}

/** A leftover token or address in the configuration of one runtime must not change the broker of all. */
function sessionEnvironment(port: number): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("CCT_") || name === "CCT_DIR"));
  return { ...env, CCT_PORT: String(port) };
}

/** Starts a broker process that outlives this one. Its output goes to broker.err. */
export function spawnBroker(env: NodeJS.ProcessEnv): ChildProcess {
  mkdirSync(CCT_DIR, { recursive: true, mode: 0o700 });
  try {
    if (statSync(BROKER_ERR_PATH).size > ERR_LIMIT) renameSync(BROKER_ERR_PATH, `${BROKER_ERR_PATH}.1`);
  } catch {}
  const out = openSync(BROKER_ERR_PATH, "a", 0o600);
  try {
    const child = spawn(nodeCommand(), launchArgs("broker"), { detached: true, stdio: ["ignore", out, out], env });
    child.unref();
    return child;
  } finally {
    closeSync(out);
  }
}

export function brokerErrorTail(lines = 10): string {
  try {
    return readFileSync(BROKER_ERR_PATH, "utf-8").trimEnd().split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
}

/** Spawns a broker and waits until one answers. */
export async function startBroker(env: NodeJS.ProcessEnv, client = new BrokerClient()): Promise<HealthResponse> {
  const child = spawnBroker(env);
  let failed = "";
  child.once("error", (error) => { failed = error.message; });
  // Exit 3 (port taken) and 4 (lock held) mean that another broker won; only 1 is a failed start.
  child.once("exit", (code) => { if (code === 1) failed = brokerErrorTail() || "the broker exited with code 1"; });
  let last = Date.now(), end = last + START_MS;
  while (last < end) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    const probe = await probeBroker(client);
    if (probe.state === "up") return probe.health;
    if (failed) throw new BrokerStartError(failed);
    const now = Date.now();
    // One round takes PROBE_MS at most. If it took this long, the computer slept, and the broker had no time either.
    if (now - last > START_MS) end = now + START_MS;
    last = now;
  }
  throw new BrokerStartError(brokerErrorTail() || `no broker answered within ${START_MS / 1000} s`);
}

/**
 * Why a session must not start a broker here although `client` found none, or undefined. A second broker would split the agents
 * of one team without a word. The file can change while a session runs, so it is read each time.
 */
export function noStartReason(client: BrokerClient): string | undefined {
  if (client.remote) return undefined;
  if (configDamaged()) return `No broker was started here: ${CONFIG_PATH} is damaged, so it is not known where the broker runs. Repair or delete it, then restart this session.`;
  const { url, remote } = brokerAddress();
  return remote ? `No broker was started here: the configured one is now ${url}. Restart this session.` : undefined;
}

/** At the start of a session: also after `cct kill`. Does nothing if anything holds the port or the broker is elsewhere. */
export async function ensureBroker(client = new BrokerClient()): Promise<void> {
  if (client.remote || (await probeBroker(client)).state !== "none") return;
  const reason = noStartReason(client);
  if (reason) throw new BrokerStartError(reason);
  await startBroker(sessionEnvironment(client.port), client);
}

let failures = 0;
let pausedUntil = 0;

/**
 * While a session runs: call only after a refused connection, never after a timeout, because a laptop may have slept.
 * Returns true if a broker holds the port again.
 */
export async function reviveBroker(client = new BrokerClient()): Promise<boolean> {
  if (client.remote || existsSync(BROKER_STOPPED_PATH) || Date.now() < pausedUntil || noStartReason(client)) return false;
  // Many sessions notice the loss at the same moment.
  await new Promise((resolve) => setTimeout(resolve, 200 + Math.random() * 1_300));
  if (existsSync(BROKER_STOPPED_PATH)) return false;
  try {
    const probe = await probeBroker(client);
    if (probe.state === "none" && !probe.refused) return false;
    if (probe.state === "none") await startBroker(sessionEnvironment(client.port), client);
    failures = 0;
    return true;
  } catch (error) {
    if (!(error instanceof BrokerStartError)) throw error;
    failures++;
    pausedUntil = Date.now() + (failures % 3 === 0 ? PAUSE_MS : BACKOFF_MS[Math.min(failures, BACKOFF_MS.length) - 1]);
    return false;
  }
}
