// A session without an agent program and without a broker process: a private CCT_DIR, an adapter that the test controls, and a broker
// in memory that answers like the one of protocol 2. Import it before anything from session/.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Chat, Runtime, Wake } from "../../runtimes/types.ts";

for (const name of Object.keys(process.env)) if (/^(CCT|CLAUDE|CODEX|GROK)_/.test(name)) delete process.env[name];
export const dir = mkdtempSync(join(tmpdir(), "cct-session-"));
Object.assign(process.env, { HOME: dir, CCT_DIR: join(dir, ".cct"), GIT_CEILING_DIRECTORIES: dir });
process.chdir(dir);
process.once("exit", () => rmSync(dir, { recursive: true, force: true }));

const { BrokerUnreachable } = await import("../../shared/client.ts");
const { VERSION } = await import("../../shared/version.ts");
const { blocks, takePage } = await import("../../shared/message-rules.ts");
const { SessionFiles } = await import("../../session/files.ts");
const { Loop } = await import("../../session/loop.ts");

export const sessions = join(process.env.CCT_DIR!, "sessions");
export const file = (name: string): string => (existsSync(join(sessions, name)) ? readFileSync(join(sessions, name), "utf8").trim() : "none");
export const write = (name: string, text: string): void => { mkdirSync(sessions, { recursive: true }); writeFileSync(join(sessions, name), `${text}\n`); };
export const files = (end: string): string[] => readdirSync(sessions).filter((name) => name.endsWith(end));
/** A PID that no process has. */
export const DEAD = 4_194_000;

/** Waits in real time for something that needs none on the clock of the session, which a test may have stopped. */
export async function until(what: string, ready: () => unknown, ms = 3_000): Promise<void> {
  for (const end = performance.now() + ms; !ready();) {
    if (performance.now() > end) throw new Error(`timeout: ${what}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}
/** Lets everything run that is ready to run. */
export async function settle(): Promise<void> { for (let i = 0; i < 60; i++) await new Promise((resolve) => setImmediate(resolve)); }

export type TestRuntime = Runtime & { now: Chat | null; can: Wake; key: string | null; lefts: string[] };
export function runtime(over: Partial<TestRuntime> = {}): TestRuntime {
  const self: TestRuntime = {
    name: "claude", host: { pid: process.ppid, pidStart: "start", startedAt: 0, tty: "ttys001" }, namePrefix: "test", tools: "three", instructions: "",
    now: { id: "one", cleared: false }, can: "1", key: String(process.ppid), lefts: [],
    chat: () => self.now, sessionKey: (chat) => chat, fileKey: () => self.key, pidmapFile: () => null, wake: () => self.can, wakeText: () => "ready",
    left: (chat) => { self.lefts.push(chat); },
    ...over,
  };
  return self;
}

interface Message { message_id: number; to: string; body: string; msg_type: string; pool_id: string | null; urgency: "now" | "next" | null }
interface Parked { peer: string; since: number; exclude: number[]; answer(value: unknown): void }

export class FakeBroker {
  readonly url = "http://fake";
  readonly remote = true;   // so that no session starts a real one
  readonly keys = new Map<string, string>();
  readonly online = new Set<string>();
  /** Every call: path and request. */
  readonly calls: { path: string; body: any }[] = [];
  messages: Message[] = [];
  read: number[] = [];
  /** Answers instead of the broker for a path, or throws. */
  faults = new Map<string, () => unknown>();
  context: any = null;
  wasOld = false;
  private version = 1;
  private nextId = 1;
  private parked = new Set<Parked>();

  paths(path: string): any[] { return this.calls.filter((call) => call.path === path).map((call) => call.body); }
  get waiting(): number { return this.parked.size; }
  /** The loops of all sessions ask again. */
  change(): void {
    this.version++;
    for (const parked of this.parked) parked.answer(this.state(parked.peer, parked.exclude));
  }
  message(to: string, o: Partial<Message> = {}): number {
    const message_id = o.message_id ?? this.nextId++;
    this.nextId = Math.max(this.nextId, message_id + 1);
    this.messages.push({ message_id, to, body: `text ${message_id}`, msg_type: "chat", pool_id: null, urgency: null, ...o });
    this.messages.sort((a, b) => a.message_id - b.message_id);
    this.change();
    return message_id;
  }

  private unread(peer: string, exclude: number[]): any[] {
    return this.messages.filter((message) => message.to === peer && !this.read.includes(message.message_id) && !exclude.includes(message.message_id)).map((message) => ({
      ...message, pool_name: message.pool_id && `pool-${message.pool_id}`, from_id: message.msg_type === "chat" ? "aaaaaaaa" : "system", from_name: "ann",
      from_cwd: null, from_branch: null, to_id: peer, to_you: true, reply_to: null, created_at: new Date().toISOString(),
    }));
  }
  private state(peer: string, exclude: number[]) {
    const unread = this.unread(peer, exclude), items = unread.filter(blocks);
    return { ok: true, data: { changed: true, cursor: String(this.version), pools: 0, notices: unread.length - items.length, items,
      unread: { total: items.length, by_pool: items.length ? [{ pool_id: null, pool_name: null, count: items.length }] : [] } } };
  }

  async get(path: string): Promise<any> { return this.post(path, {}); }
  async send(body: any): Promise<any> { return this.post("/message/send", body); }
  async postOld(path: string, body: any): Promise<any> { return this.post(path, body); }
  async post(path: string, body: any, { signal }: { signal?: AbortSignal } = {}): Promise<any> {
    this.calls.push({ path, body });
    const fault = this.faults.get(path) ?? this.faults.get("*");
    if (fault) { const answer = await fault(); if (answer) return answer; }
    if (body.peer_id && ![...this.keys.values()].includes(body.peer_id)) return { ok: false, error: "peer not found", code: "peer_not_found" };
    switch (path) {
      case "/register": {
        const known = this.keys.get(body.session_key), id = known ?? `peer000${this.keys.size + 1}`;
        this.keys.set(body.session_key, id);
        this.online.add(id);
        return { ok: true, data: { id, secret: "s", name: body.name, resumed: !!known, protocol: 2, ...this.wasOld ? { was_old: true } : {} } };
      }
      case "/peer/rekey": {
        const owner = this.keys.get(body.session_key);
        if (owner && owner !== body.peer_id) return { ok: false, error: "this session belongs to another peer", code: "key_in_use" };
        this.keys.set(body.session_key, body.peer_id);
        return { ok: true, data: { id: body.peer_id, name: "x", added: !owner } };
      }
      case "/unregister": this.online.delete(body.peer_id); return { ok: true, data: { unregistered: true, connections_remaining: 0 } };
      case "/message/wait": return this.wait(body, signal);
      case "/message/inbox": {
        const { page, waiting } = takePage(this.unread(body.peer_id, body.exclude_ids), body.limit, body.max_bytes);
        return { ok: true, data: { messages: page, waiting, set_aside: [] } };
      }
      case "/message/read": this.read.push(...body.message_ids); this.change(); return { ok: true, data: { marked_read: body.message_ids.length } };
      case "/pool/context": return this.context ? { ok: true, data: this.context } : { ok: false, error: "not found", code: "not_found" };
      case "/health": return { ok: true, data: { status: "ok", peers: 0, pools: 0, protocol: 2, version: VERSION } };
      default: return { ok: true, data: {} };
    }
  }
  private wait(body: any, signal?: AbortSignal): Promise<unknown> | unknown {
    if (body.cursor !== String(this.version) || body.timeout_ms === 0) return this.state(body.peer_id, body.exclude_ids ?? []);
    return new Promise((resolve, reject) => {
      const parked: Parked = { peer: body.peer_id, since: this.version, exclude: body.exclude_ids ?? [], answer: (value) => { this.parked.delete(parked); resolve(value); } };
      this.parked.add(parked);
      signal?.addEventListener("abort", () => { this.parked.delete(parked); reject(signal.reason); });
    });
  }
  /** What a proxy or a dead broker does. */
  static unreachable(o: { refused?: boolean; written?: boolean; status?: number } = {}): () => never {
    return () => { throw new BrokerUnreachable("no broker", { refused: false, written: true, ...o } as any); };
  }
}

/** A session as main() builds it, without the MCP part. `run`: starts the loop and waits until a request is parked. */
export async function session(broker: FakeBroker, adapter = runtime(), run = true) {
  const store = new SessionFiles(adapter);
  store.clean();
  const loop = new Loop(broker as any, adapter, store);
  const running = run ? loop.run() : Promise.resolve();
  if (run) await until("the first wait", () => broker.waiting > 0);
  return {
    loop, adapter, files: store,
    get id() { return loop.identity.me?.id; },
    /** The fields of the state file. */
    get state() { return file(`${adapter.key}.${process.pid}.state`).split("|"); },
    stop: async () => { await loop.stop(); await running; },
  };
}
