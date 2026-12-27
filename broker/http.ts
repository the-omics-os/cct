// The HTTP side of the broker: who may connect, what a request may look like, and the form of every answer.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { CUT_REQUEST_BYTES, KEEP_ALIVE_MS, MAX_REQUEST_BYTES, TOKEN_PATH, brokerAddress, type Config } from "../shared/constants.ts";
import type { HealthResponse } from "../shared/types.ts";
import { Refused } from "./db.ts";
import { logError, logRejected } from "./log.ts";

export type Body = Record<string, unknown>;

/** What a handler knows about a request besides its body. */
export interface Call {
  /** The request had a valid token. */
  trusted: boolean;
  /** Version of the client. null: older than 0.3.0. */
  version: string | null;
  res: ServerResponse;
}

export interface Route {
  /** `public`: never needs a token. `open`: needs one only in strict or token mode, for sessions of 0.2.x. `token`: always. */
  access: "public" | "open" | "token";
  /** External programs call it, and what they send as Content-Type is not known. */
  anyType?: true;
  /** The data of the answer, or undefined if the client has gone. A refusal is thrown as Refused. */
  run(body: Body, call: Call): unknown;
}

/** Method and path, for example "POST /register". "gone": removed with 0.3.0. */
export type Routes = Record<string, Route | "gone">;

// --- Address and tokens ---

export function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || isIP(host) === 4 && host.startsWith("127.");
}

/** The token that this broker demands, "" if none. `host` of the configuration does not count with `cct start --local`. */
export function demandedToken(config: Config, env: NodeJS.ProcessEnv = process.env): string {
  const network = env.CCT_LOCAL !== "1" && (env.CCT_HOST || config.host);
  // `token` belongs to the broker that `broker` names. If that is another machine, it says nothing about this one.
  return env.CCT_TOKEN || (network && config.lan_token) || (!brokerAddress({}, config).remote && config.token) || "";
}

export function writePrivate(path: string, text: string): void {
  writeFileSync(`${path}.tmp`, text, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

/** The token for programs on this machine. Only the broker that holds the lock may call this. */
export function loadLocalToken(): string {
  try {
    const [token] = /^[0-9a-f]{64}(?=\s*$)/.exec(readFileSync(TOKEN_PATH, "utf8")) ?? [];
    if (token) return token;
  } catch {}
  const token = randomBytes(32).toString("hex");
  writePrivate(TOKEN_PATH, `${token}\n`);
  return token;
}

const access = { token: "", strict: false, local: "" };
let routes: Routes = {};
let open!: () => void;
const opened = new Promise<void>((resolve) => { open = resolve; });

/** `token`: demanded from everybody. `strict`: nothing works without the local token. */
export function setAccess(next: { token: string; strict: boolean; local: string }): void { Object.assign(access, next); }

export const authMode = (): NonNullable<HealthResponse["auth"]> => (access.token ? "lan" : access.strict ? "strict" : "open");

/** From now on requests are answered, also those that came before. */
export function serve(table: Routes): void {
  routes = table;
  open();
}

export function sameSecret(given: unknown, secret: string): boolean {
  if (typeof given !== "string" || !secret) return false;
  const a = Buffer.from(given), b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** For a route that is open only for the calls of 0.2.x. */
export function requireToken(call: Call): void {
  if (call.trusted) return;
  throw new Refused("unauthorized", access.token
    ? "unauthorized: this broker demands a token. Run: cct config set token <token>"
    : "unauthorized: this call needs the local token. Update CCT to 0.3.0, then restart this session", undefined, 401);
}

// --- Fields of a request ---

interface Kinds { string: string; integer: number; boolean: boolean }

export function optional<K extends keyof Kinds>(body: Body, name: string, kind: K): Kinds[K] | undefined {
  const value = body[name];
  if (value === undefined || value === null) return undefined;
  if (kind === "integer" ? !Number.isSafeInteger(value) : typeof value !== kind) {
    throw new Refused("bad_request", `"${name}" must be ${kind === "integer" ? "an integer" : `a ${kind}`}`);
  }
  return value as Kinds[K];
}

export function required<K extends keyof Kinds>(body: Body, name: string, kind: K): Kinds[K] {
  const value = optional(body, name, kind);
  if (value === undefined) throw new Refused("bad_request", `"${name}" is required`);
  return value;
}

export function messageIds(body: Body, name: string, max: number): number[] {
  const value = body[name] ?? [];
  if (!Array.isArray(value) || value.length > max || !value.every(Number.isSafeInteger)) {
    throw new Refused("bad_request", `"${name}" must be a list of at most ${max} message IDs`);
  }
  return value;
}

// --- Requests ---

/** Throws unless the request may come in. The order is part of the interface. */
function check({ method, headers }: IncomingMessage, route: Route | "gone" | undefined, call: Call): asserts route is Route {
  // Browsers send one of these with every request that a web page can make, and no page has a reason to talk to the broker.
  if (headers.origin !== undefined || headers["sec-fetch-site"] !== undefined) {
    throw new Refused("origin", "requests from web pages are not accepted", undefined, 403);
  }
  if (!access.token && !call.trusted) {
    if (headers["x-forwarded-for"] !== undefined || headers.forwarded !== undefined) {
      throw new Refused("proxy", "this broker is reached through a proxy but demands no token. On its machine run: cct lan-start --bind 127.0.0.1", undefined, 403);
    }
    // A web page can point its own name at this machine. A port in the header is ignored, so that tunnels work.
    const host = /^(\[[^\]]*\]|[^:]*)(:\d*)?$/.exec(headers.host ?? "")?.[1].toLowerCase() ?? "";
    if (!isLoopback(host === "[::1]" ? "::1" : host)) {
      throw new Refused("host", "this broker demands no token and accepts loopback names only", undefined, 403);
    }
  }
  if (!route) throw new Refused("not_found", "not found", undefined, 404);
  if (route === "gone") throw new Refused("gone", "this call was removed; use cct 0.3.0 or newer", undefined, 410);
  const closed = authMode() !== "open";
  if (route.access === "token" || route.access === "open" && closed) requireToken(call);
  const json = /^application\/json\s*(;|$)/i.test(headers["content-type"] ?? "");
  if (method === "POST" && !json && (closed || !route.anyType)) throw new Refused("content_type", "Content-Type must be application/json", undefined, 415);
}

/** The body as text, or undefined if the client went away. A body that is too large is read to its end but not kept: otherwise the client would never see the answer. */
function readBody(req: IncomingMessage): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    let chunks: Buffer[] = [], bytes = 0;
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= MAX_REQUEST_BYTES) return void chunks.push(chunk);
      chunks = [];
      if (bytes > CUT_REQUEST_BYTES) req.destroy();
    });
    req.on("end", () => {
      if (bytes > MAX_REQUEST_BYTES) reject(new Refused("too_large", "the request is larger than 1 MiB", undefined, 413));
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", () => resolve(undefined));
    req.on("close", () => resolve(undefined));
  });
}

function parse(text: string): Body {
  try {
    const value = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {}
  throw new Refused("bad_json", "the body must be a JSON object", undefined, 400);
}

function reply(res: ServerResponse, status: number, answer: object): void {
  if (res.destroyed) return;
  const text = JSON.stringify(answer);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
  res.end(text);
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await opened;
  const key = `${req.method} ${(req.url ?? "").split("?", 1)[0]}`;
  try {
    const { authorization = "", "x-cct-version": version } = req.headers;
    const bearer = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    const call: Call = {
      trusted: sameSecret(bearer, access.local) || sameSecret(bearer, access.token),
      version: typeof version === "string" ? version.slice(0, 40) : null,
      res,
    };
    const route = Object.hasOwn(routes, key) ? routes[key] : undefined;
    check(req, route, call);
    let body: Body = {};
    if (req.method === "POST") {
      const text = await readBody(req);
      if (text === undefined) return;
      body = parse(text);
    }
    const data = await route.run(body, call);
    if (data !== undefined) reply(res, 200, { ok: true, data });
  } catch (error) {
    if (!(error instanceof Refused)) {
      logError(error, key);
      return reply(res, 500, { ok: false, error: (error as Error).message || "internal error", code: "internal" });
    }
    const { code, message, details, status } = error;
    if (code === "origin" || code === "proxy" || code === "host") logRejected("origin-reject", code);
    if (code === "unauthorized") logRejected("auth-reject", code);
    reply(res, status, { ok: false, error: message, code, details });
  }
}

// --- Listening ---

function listenOn(host: string, port: number): Promise<Server> {
  const server = createServer((req, res) => { void handle(req, res); });
  server.keepAliveTimeout = KEEP_ALIVE_MS;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      server.on("error", (error) => logError(error, "listen")); // such as too many open files; the broker goes on
      resolve(server);
    });
  });
}

/** Listens on the port, or throws and holds nothing. */
export async function listen(host: string, port: number): Promise<{ close(): void }> {
  const servers: Server[] = [];
  const close = () => { for (const server of servers) { server.close(); server.closeAllConnections(); } };
  try {
    servers.push(await listenOn(host, port));
    // On macOS another broker could still take 127.0.0.1 beside the network address and get every local request.
    const wildcard = host === "0.0.0.0" || host === "::";
    if (!isLoopback(host) && !(wildcard && process.platform === "linux")) servers.push(await listenOn("127.0.0.1", port));
  } catch (error) {
    close();
    throw error;
  }
  return { close };
}
