// `cct start`, `lan-start`, `kill` and `restart`.
import { spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, statfsSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import * as http from "node:http";
import { networkInterfaces } from "node:os";
import { BrokerClient } from "../shared/client.ts";
import {
  BROKER_INFO_PATH, BROKER_LOG_PATH, BROKER_STOPPED_PATH, CCT_DIR, DB_PATH, brokerAddress, localToken, readConfig,
} from "../shared/constants.ts";
import { BrokerStartError, brokerErrorTail, probeBroker, spawnBroker, startBroker } from "../shared/ensure-broker.ts";
import type { HealthResponse } from "../shared/types.ts";
import { demandedToken, editConfig } from "./config.ts";
import { Fail } from "./files.ts";

const STOP_MS = 5_000;
const WAIT_PORT_MS = 30_000;
const SUCCESSOR_MS = 60_000;

const REFUSAL_OPEN = "This broker serves other machines or demands a token, but no LAN setting is stored. Run: cct lan-start --token <token your clients use>, behind a proxy with --bind 127.0.0.1";
const REFUSAL_OLD = "Sessions older than 0.3.0 may be connected. With this token they would get no messages, without an error. Nothing was changed. Pass the token they use, or restart them with 0.3.0 first.";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const versionOf = (health: HealthResponse | undefined) => health?.version ?? "0.2.x";
const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch (error: any) { return error.code === "EPERM"; }
};

function localAddress() {
  const address = brokerAddress();
  if (address.remote) {
    const byKey = !brokerAddress(process.env, { ...readConfig(), remote: false }).remote;
    const change = byKey ? "cct config rm remote" : process.env.CCT_BROKER ? "unset CCT_BROKER" : "cct config rm broker";
    throw new Fail(`The broker address ${address.url} leads to another machine. Run this command there, or unset it with '${change}'.`);
  }
  return address;
}

/** The environment of the user, unlike the one of a session: who runs a command means what it says. */
const userEnvironment = (port: number, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv =>
  ({ ...process.env, CCT_PORT: String(port), ...extra });

function lsof(args: string[]): string | null {
  const result = spawnSync("lsof", ["-nP", ...args], { encoding: "utf8" });
  return result.error ? null : result.stdout;
}

/** null without lsof. */
function listeners(port: number): number[] | null {
  const output = lsof([`-iTCP:${port}`, "-sTCP:LISTEN", "-t"]);
  return output === null ? null : [...new Set(output.split("\n").map(Number).filter(Boolean))];
}

export function brokerFile(): { pid?: number; port?: number; host?: string } {
  try { return JSON.parse(readFileSync(BROKER_INFO_PATH, "utf-8")); } catch { return {}; }
}

export const isLoopback = (host: string) => /^(127\.|\[?::1\]?$|localhost$)/.test(host);

function listensBeyondLoopback(port: number, pid: number): boolean {
  const output = lsof(["-a", "-p", String(pid), `-iTCP:${port}`, "-sTCP:LISTEN", "-Fn"]);
  const hosts = output === null
    ? [brokerFile().host ?? "127.0.0.1"]
    : output.split("\n").filter((line) => line.startsWith("n")).map((line) => line.slice(1, line.lastIndexOf(":")));
  return hosts.some((host) => !isLoopback(host));
}

interface Running { pid: number; health?: HealthResponse }

/**
 * The CCT broker that holds the port, or null if nothing does. Anything else is never signalled: the command line of the
 * process and its answer must both say that it is a broker.
 */
export async function findBroker(port: number, client: BrokerClient): Promise<Running | null> {
  const probe = await probeBroker(client);
  const health = probe.state === "up" ? probe.health : undefined;
  let pids = listeners(port);
  if (pids === null) {
    if (probe.state === "none" && probe.refused) return null;
    if (!health?.pid) throw new Fail(`Cannot tell which process holds port ${port}: lsof is not available. Nothing stopped.`);
    pids = [health.pid];
  }
  if (!pids.length) return null;
  const stranger = (pid: number, command: string) =>
    new Fail(`Port ${port} is used by PID ${pid} (${command}), which is not a CCT broker. Nothing stopped.`);
  const found = pids.map((pid) => {
    // -ww: with COLUMNS in the environment, Linux cuts the line before the path of the broker.
    const command = spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
    if (!/\/(broker\.ts|dist\/broker\.js)(\s|$)/.test(command)) throw stranger(pid, command);
    return { pid, command };
  });
  // Two programs can hold the port on different addresses. Brokers of 0.2.x do not say which of them answered.
  const answering = found.find((f) => f.pid === health?.pid);
  if (!answering && found.length > 1) {
    throw new Fail(`Several programs listen on port ${port} (PIDs ${pids.join(", ")}), and it is not clear which one answers. Nothing stopped.`);
  }
  const { pid, command } = answering ?? found[0];
  const noted = brokerFile();
  const verified = health
    ? health.service === "cct-broker" ? health.pid === pid
      : health.status === "ok" && typeof health.peers === "number" && typeof health.pools === "number"
    : probe.state === "none" && noted.pid === pid && noted.port === port;
  if (!verified) throw stranger(pid, command);
  return { pid, health };
}

const holdsPort = (port: number, pid: number) => listeners(port)?.includes(pid) ?? alive(pid);

/** True once the process no longer holds the port. */
async function released(port: number, pid: number): Promise<boolean> {
  for (const end = Date.now() + STOP_MS; holdsPort(port, pid);) {
    if (Date.now() > end) return false;
    await sleep(50);
  }
  return true;
}

export async function kill(args: readonly string[]): Promise<void> {
  const unknown = args.find((arg) => arg !== "--force");
  if (unknown) throw new Fail(`Unknown option: ${unknown}. Usage: cct kill [--force]`);
  const { port } = localAddress();
  const running = await findBroker(port, new BrokerClient());
  if (!running) {
    console.log(`No process found on port ${port}.`);
    return;
  }
  // Running sessions start no broker while this file exists.
  mkdirSync(CCT_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(BROKER_STOPPED_PATH, "", { mode: 0o600 });
  process.kill(running.pid, "SIGTERM");
  if (!(await released(port, running.pid))) {
    if (!args.includes("--force")) {
      throw new Fail(`Broker (PID ${running.pid}) still holds port ${port} after ${STOP_MS / 1000} s. To force it: cct kill --force`);
    }
    process.kill(running.pid, "SIGKILL");
    if (!(await released(port, running.pid))) throw new Fail(`Broker (PID ${running.pid}) still holds port ${port}.`);
  }
  console.log(`Killed broker (PID ${running.pid}).`);
}

/** Starts a broker unless one answers. */
async function startIfNone(port: number, client: BrokerClient, env: NodeJS.ProcessEnv): Promise<void> {
  const probe = await probeBroker(client);
  if (probe.state === "up") {
    console.log(`Broker is already running (${versionOf(probe.health)}).`);
    return;
  }
  if (probe.state === "other") throw new Fail(`Port ${port} is in use by something that is not a CCT broker.`);
  try {
    const health = await startBroker(env, client);
    console.log(`Broker started (${versionOf(health)}, port ${port}).`);
  } catch (error) {
    if (!(error instanceof BrokerStartError)) throw error;
    throw new Fail(`Broker did not start:\n${error.message}`);
  }
}

export async function start(args: readonly string[]): Promise<void> {
  const unknown = args.find((arg) => arg !== "--local");
  if (unknown) throw new Fail(`Unknown option: ${unknown}. Usage: cct start [--local]`);
  const { port } = localAddress();
  const client = new BrokerClient();
  if (!args.includes("--local")) return startIfNone(port, client, userEnvironment(port));
  if ((await probeBroker(client)).state !== "none") throw new Fail("A broker is running. Run: cct kill, then cct start --local");
  editConfig((config) => {
    delete config.host;
    delete config.lan_token;
  });
  if (readConfig().token) console.log('config.json still holds "token", so the broker demands it.');
  await startIfNone(port, client, userEnvironment(port, { CCT_LOCAL: "1" }));
}

/** The status of one request with exactly this token; 0 without an answer. */
function statusWith(url: string, path: string, token: string): Promise<{ status: number; data?: any }> {
  return new Promise((resolve) => {
    const request = http.request(url + path, {
      method: path === "/status" ? "GET" : "POST",
      timeout: STOP_MS,
      agent: false,
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    }, (response) => {
      let text = "";
      response.setEncoding("utf8").on("data", (chunk) => { text += chunk; }).on("end", () => {
        let data: any;
        try { data = JSON.parse(text).data; } catch {}
        resolve({ status: response.statusCode!, data });
      });
    });
    request.on("timeout", () => request.destroy());
    request.on("error", () => resolve({ status: 0 }));
    request.end(path === "/status" ? undefined : "{}");
  });
}

/**
 * Refuses a change that would open the broker or silence old sessions. `token` is what the next broker would demand.
 */
async function refuse(command: "restart" | "lan-start", url: string, port: number, running: Running, token: string): Promise<void> {
  const health = running.health;
  const old = !health?.protocol;
  const open = await statusWith(url, "/list-peers", "");
  if (command === "restart") {
    // A strict local broker answers 401 too, but it serves no other machine.
    const demandsBearer = old ? open.status === 401 : health!.auth === "lan";
    const hostSet = Boolean(process.env.CCT_HOST || readConfig().host);
    if ((!hostSet && listensBeyondLoopback(port, running.pid)) || (!token && demandsBearer)) throw new Fail(REFUSAL_OPEN);
  }
  if (!token) return;
  if (open.status !== 200 && (await statusWith(url, "/list-peers", token)).status !== 401) return;
  if (!old) {
    const known = [localToken(brokerAddress()), readConfig().token, readConfig().lan_token, token];
    for (const candidate of new Set(known.filter(Boolean) as string[])) {
      const answer = await statusWith(url, "/status", candidate);
      if (answer.status !== 200 || !Array.isArray(answer.data?.sessions)) continue;
      if (answer.data.sessions.every((s: { client_version: string | null }) => s.client_version)) return;
      break;
    }
  }
  throw new Fail(REFUSAL_OLD);
}

const HELP_CLIENTS = (token: string, port: number, host: string) => {
  const ip = Object.values(networkInterfaces()).flat().find((net) => net?.family === "IPv4" && !net.internal)?.address ?? "<this-ip>";
  const address = isLoopback(host) ? "https://<name of your proxy>" : `http://${ip}:${port}`;
  return `Clients: cct config set broker ${address}\n         cct config set token ${token}`;
};

export async function lanStart(args: readonly string[]): Promise<void> {
  let given = "", bind = "";
  for (let i = 0; i < args.length; i++) {
    if ((args[i] === "--token" || args[i] === "-t") && args[i + 1]) given = args[++i];
    else if (args[i] === "--bind" && args[i + 1]) bind = args[++i];
    else throw new Fail(`Unknown option: ${args[i]}. Usage: cct lan-start [--token <t>] [--bind <addr>]`);
  }
  const { url, port } = localAddress();
  const client = new BrokerClient();
  const stored = readConfig();
  const token = given || stored.lan_token || randomBytes(32).toString("hex");
  const running = await findBroker(port, client);
  if (running) await refuse("lan-start", url, port, running, process.env.CCT_TOKEN || token);
  editConfig((config) => {
    config.host = bind || config.host || "0.0.0.0";
    config.lan_token = token;
  });
  if (!given && !stored.lan_token) console.log(`Generated token: ${token}\n${HELP_CLIENTS(token, port, readConfig().host!)}`);
  if (running) {
    console.log("Stored. Apply with: cct restart");
    return;
  }
  await startIfNone(port, client, userEnvironment(port));
}

/** The successor backs up the database before it migrates it; without the space it would fail after the old one stopped. */
function requireDiskSpace(): void {
  const size = (path: string) => { try { return statSync(path).size; } catch { return 0; } };
  const need = 2 * (size(DB_PATH) + size(`${DB_PATH}-wal`)) + 50 * 2 ** 20;
  const free = statfsSync(CCT_DIR);
  if (free.bavail * free.bsize < need) {
    throw new Fail(`Broker not restarted: not enough disk space to back up the database: need ${need} bytes`);
  }
}

const waitingLine = (pid: number) => {
  try { return new RegExp(`event=waiting pid=${pid}(\\s|$)`, "m").test(readFileSync(BROKER_LOG_PATH, "utf-8")); } catch { return false; }
};
const ended = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;

export async function restart(args: readonly string[]): Promise<void> {
  if (args.length) throw new Fail("Usage: cct restart");
  const { url, port } = localAddress();
  const client = new BrokerClient();
  const running = await findBroker(port, client);
  if (!running) return startIfNone(port, client, userEnvironment(port));
  if (!running.health?.protocol) requireDiskSpace();
  await refuse("restart", url, port, running, demandedToken());

  // Warm: the successor waits for lock and port, so that no session finds the port free and starts another broker.
  const successor = spawnBroker(userEnvironment(port, { CCT_WAIT_PORT_MS: String(WAIT_PORT_MS) }));
  for (const end = Date.now() + WAIT_PORT_MS; ;) {
    await sleep(20);
    const ready = waitingLine(successor.pid!), late = Date.now() > end;
    if (!late && !ended(successor)) {
      if (ready) break;
      continue;
    }
    successor.kill("SIGKILL");
    // It was ready, but the computer slept until its time was over.
    if (ready && late) return restart(args);
    throw new Fail(`The new broker did not get ready; the old one continues.\n${brokerErrorTail()}`);
  }
  // The old broker may have ended by itself meanwhile. Its PID can then belong to another program.
  const present = holdsPort(port, running.pid);
  const stopped = Date.now();
  if (present) process.kill(running.pid, "SIGTERM");
  if (!(await released(port, running.pid))) {
    successor.kill("SIGKILL");
    throw new Fail(`Broker (PID ${running.pid}) still holds port ${port}; it continues. The new broker was stopped.`);
  }
  const before = `Broker ${versionOf(running.health)} (PID ${running.pid}) stopped.`;
  for (const end = Date.now() + SUCCESSOR_MS; Date.now() < end && !ended(successor);) {
    const probe = await probeBroker(client);
    if (probe.state === "up" && probe.health.pid === successor.pid) {
      console.log(`${before} Broker started (${versionOf(probe.health)}, port ${port}). No answer for ${Date.now() - stopped} ms.`);
      return;
    }
    await sleep(20);
  }
  console.log(before);
  try {
    if (!ended(successor)) throw new BrokerStartError(brokerErrorTail());
    await startIfNone(port, client, userEnvironment(port));
  } catch (error) {
    if (!(error instanceof BrokerStartError || error instanceof Fail)) throw error;
    throw new Fail(`${brokerErrorTail()}\nTo return to 0.2.10, start the broker of that installation (docs/UPGRADE-0.3.md).`);
  }
}
