// HTTP client of session servers and the command line.
// node:http instead of fetch: with fetch, a connection reset can end the whole process on some versions of node.
import { randomUUID } from "node:crypto";
import * as http from "node:http";
import * as https from "node:https";
import {
  BAD_SECRET, HOLD_LOCAL_MS, HOLD_REMOTE_MS, PEER_NOT_FOUND, brokerAddress, localToken, readConfig, type BrokerAddress,
} from "./constants.ts";
import type { Answer, ErrorCode, GetEndpoints, OldPostEndpoints, PostEndpoints, SendRequest, SendResponse } from "./types.ts";
import { PROTOCOL, VERSION } from "./version.ts";

/** How long a client waits for an answer, in ms. A wait has to outlast the time that the broker holds it. */
const LIMITS = { local: { call: 5_000, wait: 65_000 }, remote: { call: 10_000, wait: 40_000 } };
const RESEND_MS = 10_000;

/** The broker gave no answer that can be used: not reachable, too slow, or something else answered. */
export class BrokerUnreachable extends Error {
  /** Nothing listens on the address. */
  readonly refused: boolean;
  /** The request may have reached the broker. If false, it certainly did not. */
  readonly written: boolean;
  /** HTTP status, if something answered. */
  readonly status?: number;

  constructor(message: string, { refused = false, written = false, status }: { refused?: boolean; written?: boolean; status?: number } = {}) {
    super(message);
    this.name = "BrokerUnreachable";
    this.refused = refused;
    this.written = written;
    this.status = status;
  }
}

export interface CallOptions {
  /** Ends the call; it then rejects with the reason of the signal. */
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Pause before the next try after a BrokerUnreachable: 250 ms, doubling to 5 s, with 20 % jitter. */
export function retryDelay(attempt: number): number {
  return Math.min(250 * 2 ** attempt, 5_000) * (0.8 + 0.4 * Math.random());
}

/** Brokers of 0.2.x send no codes. This finds the errors that a client reacts to. */
function errorCode(status: number, error: unknown): ErrorCode | undefined {
  if (error === PEER_NOT_FOUND || error === `${PEER_NOT_FOUND} or not active`) return "peer_not_found";
  if (error === BAD_SECRET) return "bad_secret";
  if (status === 401) return "unauthorized";
  if (status === 404) return "not_found";
  if (status === 500) return "internal";
}

/**
 * Every call resolves with the answer of the broker, also with a refusal, and rejects with BrokerUnreachable
 * if there was none.
 */
export class BrokerClient {
  readonly url: string;
  readonly port: number;
  readonly remote: boolean;
  /** Configured token. Without one, every call looks for the local token, because that must not outlive the local broker. */
  private token: string;
  private readonly agent: http.Agent;

  constructor(address: BrokerAddress = brokerAddress()) {
    this.url = address.url;
    this.port = address.port;
    this.remote = address.remote;
    this.agent = new (this.transport().Agent)({ keepAlive: true });
    this.token = process.env.CCT_TOKEN || readConfig().token || "";
  }

  get<P extends keyof GetEndpoints>(path: P, options?: CallOptions): Promise<Answer<GetEndpoints[P]>> {
    return this.call("GET", path, undefined, options);
  }

  /** `/message/wait` gets the hold time of this kind of connection, unless the request names one. */
  post<P extends keyof PostEndpoints>(path: P, body: PostEndpoints[P][0], options?: CallOptions): Promise<Answer<PostEndpoints[P][1]>> {
    const hold = path === "/message/wait" ? { timeout_ms: this.remote ? HOLD_REMOTE_MS : HOLD_LOCAL_MS } : {};
    return this.call("POST", path, { ...hold, ...body }, options);
  }

  /** The same for a broker of 0.2.x. */
  postOld<P extends keyof OldPostEndpoints>(path: P, body: OldPostEndpoints[P][0], options?: CallOptions): Promise<Answer<OldPostEndpoints[P][1]>> {
    return this.call("POST", path, body, options);
  }

  /**
   * Sends a message. If the answer is lost, it repeats the call for up to 10 s; the key lets the broker recognise that.
   * Rejects at once if the request certainly did not reach the broker (`written` is false): nothing was sent then.
   */
  async send(message: SendRequest, options?: CallOptions): Promise<Answer<SendResponse>> {
    const body = { client_key: randomUUID(), ...message };
    let until = 0;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.post("/message/send", body, options);
      } catch (error) {
        if (!(error instanceof BrokerUnreachable)) throw error;
        if (!until && !error.written) throw error;
        until ||= Date.now() + RESEND_MS;
        const pause = retryDelay(attempt);
        if (Date.now() + pause > until) throw new BrokerUnreachable(error.message, { ...error, written: true });
        await new Promise((resolve) => setTimeout(resolve, pause));
      }
    }
  }

  private transport(): typeof http | typeof https {
    return this.url.startsWith("https:") ? https : http;
  }

  private async call(method: string, path: string, body?: object, options: CallOptions = {}): Promise<Answer<any>> {
    const first = this.token || localToken(this);
    let answer = await this.request(method, path, body, options, first);
    if (answer.status === 401) {
      // The tokens may have changed since this process started, or CCT_TOKEN is a leftover. A broker that starts takes the port before it
      // writes broker.json, so the local token may also have appeared only now.
      const { token, lan_token } = readConfig(), local = localToken(this);
      for (const other of new Set([token, local, local && lan_token])) {
        if (!other || other === first) continue;
        const next = await this.request(method, path, body, options, other);
        if (next.status === 401) continue;
        this.token = other === local ? "" : other;
        answer = next;
        break;
      }
    }
    const { status, text } = answer;
    let value: any;
    try { value = JSON.parse(text); } catch {}
    // A proxy answers for a broker that is down, and any program can hold the port.
    if ([502, 503, 504].includes(status) || typeof value?.ok !== "boolean") {
      throw new BrokerUnreachable(`${this.url} answered with HTTP ${status}, but not as a CCT broker`, { written: true, status });
    }
    return value.ok ? value : { ...value, code: value.code ?? errorCode(status, value.error) };
  }

  private request(
    method: string, path: string, body: object | undefined, options: CallOptions, token: string, fresh = false,
  ): Promise<{ status: number; text: string }> {
    const { signal } = options;
    const payload = body && JSON.stringify(body);
    const limit = options.timeoutMs ?? LIMITS[this.remote ? "remote" : "local"][path === "/message/wait" ? "wait" : "call"];
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      let req: http.ClientRequest | undefined, timer: NodeJS.Timeout | undefined;
      let connected = false, answered = false, late = false;
      const fail = (error: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        if (signal?.aborted) return reject(signal.reason);
        // The other side closed an idle connection at the moment we used it. That says nothing about the broker.
        if (req?.reusedSocket && !answered && !late && ["ECONNRESET", "EPIPE"].includes(error.code ?? "")) {
          return resolve(this.request(method, path, body, options, token, true));
        }
        reject(new BrokerUnreachable(late ? `no answer from ${this.url} within ${limit} ms` : `${this.url}: ${error.code ?? error.message}`,
          { refused: error.code === "ECONNREFUSED", written: connected || fresh })); // before a repeat it was written once
      };
      try {
        req = this.transport().request(this.url + path, {
          method,
          signal,
          agent: fresh ? false : this.agent,
          headers: {
            "X-CCT-Version": VERSION,
            "X-CCT-Protocol": String(PROTOCOL),
            ...(payload === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }),
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
        }, (res) => {
          answered = true;
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("error", fail);
          res.on("end", () => {
            clearTimeout(timer);
            resolve({ status: res.statusCode!, text: Buffer.concat(chunks).toString("utf8") });
          });
        });
      } catch (error) {
        return fail(error as Error); // an address or a token that cannot be used
      }
      req.on("socket", (socket) => {
        if (socket.connecting) socket.once("connect", () => { connected = true; });
        else connected = true;
      });
      req.on("error", fail);
      timer = setTimeout(() => { late = true; req!.destroy(new Error("too late")); }, limit);
      req.end(payload);
    });
  }
}
