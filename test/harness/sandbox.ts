// A private CCT: own HOME, CCT_DIR, port and broker, and agents that are real MCP servers under a fake host process.
//
//   const box = await sandbox({ broker: REPO });     // `broker` and `server`: a checkout (exportRef() gives an old one) or <package>/dist
//   await box.startBroker();                         // before any agent, else a session starts a broker of its own
//   const a = await box.agent("key-a"), b = await box.agent("key-b", { runtime: "codex" });
//   await a.tool("cct_send_message", { to: b.id, message: "hello" });
//   await box.close();                               // throws if a process is left; keeps the folder after a failure
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { failures } from "./check.ts";
import { alive, freePort, packageRoot, program, REPO, type Runtime, sleep, startedAt, until } from "./env.ts";
import { type Done, type Env, Host, type Run } from "./host.ts";
import { request } from "./http.ts";

export type { Runtime } from "./env.ts";
/**
 * What the agent program does with the answer of a tool call:
 * `accept` takes it, `swallow` drops it without a signal, `cancelBefore` and `cancelAfter` send a cancel notice before or after
 * the answer, `close` ends the connection right after it. Except for `accept` the agent did not see the text that tool() returns.
 */
export type Fate = "accept" | "swallow" | "cancelBefore" | "cancelAfter" | "close";
export interface AgentOptions {
  runtime?: Runtime; repo?: string; env?: Env;
  /** Arguments of the host program that ps shows, such as `-p`. */
  args?: string[];
  tty?: boolean;
  /** Another agent whose host process also owns this server. */
  host?: Agent;
  clientInfo?: { name: string; version: string };
  /** `false`: do not ask for the ID at the start, for sessions that must not have called a tool yet. */
  identify?: boolean;
}
type Answer = { result?: any; error?: { code: number; message: string } };

const CLIENTS: Record<Runtime, { name: string; version: string }> = {
  claude: { name: "claude-code", version: "2.1.358" }, codex: { name: "codex-mcp-client", version: "0.177.4" },
  os: { name: "os", version: "1.4.3" }, grok: { name: "grok-cli", version: "1.0.0" },
};

export class Agent {
  id = "";
  /** The MCP server runs and is connected. */
  alive = false;
  host!: Host;
  serverPid = 0;
  /** `initialize.instructions` and the complete answer of `tools/list`. */
  instructions = "";
  tools: { name: string; description?: string; inputSchema: any; annotations?: any }[] = [];
  /** Every notification the server sent. */
  readonly notices: { method: string; params?: any }[] = [];
  /** `_meta` of each tool call. */
  meta: () => object | undefined = () => undefined;
  readonly runtime: Runtime;
  readonly repo: string;
  readonly env: Env;
  private slot = 0;
  private nextId = 1;
  private calls = new Map<number, { ok(answer: Answer): void; fail(error: Error): void }>();
  private exited: Promise<void> = Promise.resolve();
  private onExit = () => {};

  constructor(readonly box: Sandbox, readonly key: string, readonly options: AgentOptions, server: string, runtime: Runtime) {
    this.runtime = options.runtime ?? runtime;
    this.repo = options.repo ?? server;
    this.env = box.checked({ ...box.env, ...this.runtimeEnv(), ...options.env });
  }

  /** What the program and the entry that `cct install` writes put into the environment of the server. */
  private runtimeEnv(): Env {
    if (this.runtime === "claude") return { CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SESSION_ID: this.key };
    if (this.runtime === "grok") return { CCT_RUNTIME: "grok", GROK_SESSION_ID: this.key };
    if (this.runtime === "os") return { CCT_RUNTIME: "os", AI_AGENT: "os", CCT_TOOL_SURFACE: "compact", CCT_OS_INBOX_BODY: "1" };
    // Codex tells a server its session only in `_meta`. Servers before 0.3.0 read transcripts, or this variable instead.
    return { CCT_RUNTIME: "codex", ...existsSync(join(packageRoot(this.repo), "session")) ? {} : { CCT_CODEX_SESSION_ID: this.key } };
  }

  get root(): string { return packageRoot(this.repo); }

  /** Starts the agent program without its server, if it does not run. */
  async startHost(): Promise<void> {
    if (this.options.host) {
      if (this.host !== this.options.host.host) this.slot = 0;   // A new program knows nothing of the old slot.
      this.host = this.options.host.host;
    }
    if (this.host?.alive) return;
    this.host = await Host.start(this.box.root, this.runtime, { env: this.env, args: this.options.args, tty: this.options.tty, cwd: this.box.work, record: (pid) => this.box.record(pid) });
    this.box.hosts.add(this.host);
    this.slot = 0;
    if (this.runtime === "os") this.osMarker();
  }
  /** Starts the server, in the same host if that still runs: the same session comes back. */
  async start(): Promise<void> {
    if (this.alive) throw new Error(`agent ${this.key} runs already`);
    await this.startHost();
    this.slot ||= this.host.slot((message) => this.onMessage(message));
    this.exited = new Promise((ok) => { this.onExit = ok; });
    this.host.say({ kind: "server", slot: this.slot, argv: [process.execPath, ...program(this.repo, "server")], env: this.env, cwd: this.box.work, log: join(this.box.root, `server-${this.key.replace(/[^\w.-]/g, "_")}.log`) });
    this.alive = true;
    const hello = await this.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: this.options.clientInfo ?? CLIENTS[this.runtime] });
    this.instructions = hello.instructions ?? "";
    this.notify("notifications/initialized");
    this.tools = (await this.rpc("tools/list")).tools;
    if (this.options.identify !== false) await this.identify();
  }

  /** os writes this file from the CCT extension; a simulated os with the real extension (os-host.ts) overwrites it. */
  private osMarker(): void {
    mkdirSync(join(this.env.CCT_DIR, "pidmaps"), { recursive: true, mode: 0o700 });
    writeFileSync(join(this.env.CCT_DIR, "pidmaps", `os_session_${this.host.pid}`), this.key, { mode: 0o600 });
  }

  /** Asks the server for its peer ID. */
  async identify(): Promise<string> {
    const old = this.has("cct_whoami");
    const text = await this.tool(old ? "cct_whoami" : "cct", old ? {} : { action: "status" });
    // After a change of identity the first ID in the answer is the old one, so the line about the agent itself decides.
    this.id = /^you: ([0-9a-f]{8})\b/m.exec(text)?.[1] ?? /\b[0-9a-f]{8}\b/.exec(text)?.[0] ?? "";
    if (!this.id) throw new Error(`no peer ID in the answer of ${this.key}: ${text}`);
    return this.id;
  }
  has(tool: string): boolean { return this.tools.some((entry) => entry.name === tool); }

  private onMessage(message: any): void {
    if (message.kind === "started") { this.serverPid = message.pid; this.box.record(message.pid); }
    if (message.kind === "exit") {
      this.alive = false;
      for (const call of this.calls.values()) call.fail(new Error(`the server of ${this.key} ended`));
      this.calls.clear();
      this.onExit();
    }
    if (message.kind !== "rpc") return;
    const data = JSON.parse(message.line);
    if (data.method && data.id === undefined) this.notices.push(data);
    else if (data.method) this.send({ id: data.id, result: {} });      // a ping
    else { this.calls.get(data.id)?.ok(data); this.calls.delete(data.id); }
  }
  private send(message: object): void { this.host.say({ kind: "rpc", slot: this.slot, line: JSON.stringify({ jsonrpc: "2.0", ...message }) }); }
  notify(method: string, params: object = {}): void { this.send({ method, params }); }

  private open(method: string, params: object, ms: number): { id: number; answer: Promise<Answer> } {
    const id = this.nextId++;
    const answer = new Promise<Answer>((ok, fail) => {
      if (!this.alive) return fail(new Error(`the server of ${this.key} does not run`));
      const late = setTimeout(() => { this.calls.delete(id); fail(new Error(`no answer to ${method} from ${this.key} within ${ms} ms`)); }, ms);
      this.calls.set(id, { ok: (value) => { clearTimeout(late); ok(value); }, fail: (error) => { clearTimeout(late); fail(error); } });
      this.send({ id, method, params });
    });
    return { id, answer };
  }
  async rpc(method: string, params: object = {}, ms = 15_000): Promise<any> {
    const { result, error } = await this.open(method, params, ms).answer;
    if (error) throw new Error(`${method}: ${error.message}`);
    return result;
  }

  /** Milliseconds between the answer and the cancel notice or the end of the connection (`cancelAfter`, `close`). */
  faultDelay = 0;
  /** The text of the answer; `cancelBefore` gives "" if the server sends none, as it should. */
  async tool(name: string, args: object = {}, fate: Fate = "accept"): Promise<string> { return (await this.toolResult(name, args, fate)).text; }
  async toolResult(name: string, args: object = {}, fate: Fate = "accept"): Promise<{ text: string; isError: boolean }> {
    const _meta = this.meta();
    const { id, answer } = this.open("tools/call", { name, arguments: args, ..._meta ? { _meta } : {} }, 15_000);
    let given: Answer | undefined;
    if (fate === "cancelBefore") {
      this.notify("notifications/cancelled", { requestId: id, reason: "user" });
      given = await Promise.race([answer, sleep(200).then(() => undefined)]);
      if (!given) this.calls.get(id)?.ok({});
    } else given = await answer;
    if (this.faultDelay && (fate === "cancelAfter" || fate === "close")) await sleep(this.faultDelay);
    if (fate === "cancelAfter") this.notify("notifications/cancelled", { requestId: id, reason: "user" });
    if (fate === "close") await this.stop("EOF");
    if (given?.error) return { text: given.error.message, isError: true };
    return { text: (given?.result?.content ?? []).map((part: any) => part.text).join("\n"), isError: !!given?.result?.isError };
  }

  /** The user presses Esc: every open call gets a cancel notice. */
  cancelOpen(): void { for (const id of this.calls.keys()) this.notify("notifications/cancelled", { requestId: id, reason: "user" }); }

  /** Ends the server only. `claude-exit`: the signals that Claude Code sends when it leaves. */
  async stop(how: "EOF" | "SIGKILL" | "claude-exit" = "EOF"): Promise<void> {
    if (!this.alive) return;
    const signal = (name: string) => this.host.say({ kind: "signal", slot: this.slot, signal: name });
    if (how === "EOF") this.host.say({ kind: "eof", slot: this.slot });
    else if (how === "SIGKILL") signal("SIGKILL");
    else { signal("SIGINT"); await sleep(100); signal("SIGTERM"); await sleep(400); signal("SIGKILL"); }
    await Promise.race([this.exited, sleep(10_000).then(() => { throw new Error(`the server of ${this.key} did not end after ${how}`); })]);
  }
  /** SIGKILL of the agent program itself; start() then begins a new process with the same session. */
  async killHost(): Promise<void> { await this.host.kill(); this.onMessage({ kind: "exit" }); }

  /** Runs a script of the package (or an absolute path) with bash as a child of the host, so that $PPID is the host. */
  hook(script: string, stdin: string, env: Env = {}): Promise<Done> { return this.run(["/bin/bash", isAbsolute(script) ? script : join(this.root, script)], { input: stdin, env }).done; }
  /** Any program as a child of the host. */
  run(argv: string[], o: { env?: Env; input?: string; limit?: number; output?(name: string, text: string): void } = {}): Run {
    return this.host.run(argv, { ...o, env: this.box.checked({ ...this.env, ...o.env }), cwd: this.box.work });
  }
}

export class Sandbox {
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), "cct-h-")));
  /** The project folder of all agents. */
  readonly work = join(this.root, "work");
  readonly hosts = new Set<Host>();
  /** Broken rules that a simulated program found; close() throws if there are any. */
  readonly violations: string[] = [];
  /** HOME, CCT_DIR, CCT_PORT, CCT_HOST, CCT_BROKER, PATH, and NODE_OPTIONS for guard.mjs. */
  env!: Env;
  /** The broker that startBroker() started or took over. */
  brokerPid = 0;
  private brokerRepo: string;
  private recorded = new Map<number, number>();
  private used = false;
  private onDie = () => { if (existsSync(this.root)) console.log(`     not closed, kept: ${this.root}`); };

  constructor(private options: { broker?: string; server?: string; runtime?: Runtime } = {}) {
    this.brokerRepo = options.broker ?? REPO;
    process.once("exit", this.onDie);
  }
  async open(): Promise<this> {
    const home = join(this.root, "home");
    mkdirSync(join(home, ".cct"), { recursive: true, mode: 0o700 });
    mkdirSync(this.work);
    const guard = pathToFileURL(resolve(import.meta.dirname, "guard.mjs"));
    guard.search = new URLSearchParams({ root: this.root, owner: String(process.pid) }).toString();
    // bin/ holds the fake programs, so a server that looks for `codex` never finds a real one.
    this.env = { HOME: home, CCT_DIR: join(home, ".cct"), CCT_HOST: "127.0.0.1", PATH: `${join(this.root, "bin")}:${process.env.PATH}`, NODE_OPTIONS: `--import ${guard.href}` };
    await this.choosePort();
    return this;
  }
  private async choosePort(): Promise<void> {
    this.env.CCT_PORT = String(await freePort());
    this.env.CCT_BROKER = this.url;
  }

  get url(): string { return `http://127.0.0.1:${this.env.CCT_PORT}`; }
  get dir(): string { return this.env.CCT_DIR; }

  /** Refuses an environment that leads out of the sandbox. */
  checked(env: Env): Env {
    for (const name of ["HOME", "CCT_DIR"]) if (!env[name]?.startsWith(this.root + sep)) throw new Error(`${name} is outside the sandbox: ${env[name]}`);
    if (env.CCT_PORT === "7888" || /:7888\b/.test(env.CCT_BROKER ?? "")) throw new Error("a test must not use the default broker port");
    return env;
  }

  /** Remembers a process that must be gone when the sandbox closes. */
  record(pid: number): void { if (pid) this.recorded.set(pid, Date.now()); }

  /**
   * Starts a broker and waits for /health. Running sessions of 0.3.0 start one too when theirs is gone. If theirs was faster it is
   * taken over, or replaced if `repo` or `env` ask for a certain one.
   */
  async startBroker(o: { repo?: string; env?: Env } = {}): Promise<void> {
    this.brokerRepo = o.repo ?? this.brokerRepo;
    const path = join(this.root, "broker.log");
    // Another test may have taken the port meanwhile, and its broker answers too. Those of 0.2.x do not tell their PID.
    const answers = async (pid: number) => { const { status, json } = await request(`${this.url}/health`, { method: "GET", ms: 1_000 }); return status === 200 && [undefined, pid].includes(json?.data?.pid); };
    let exit: number | null = null;
    for (let attempt = 1; attempt <= 5; attempt++) {
      // A broker of 0.2.x writes no broker.json; a second one beside it would find the port taken and /health answering.
      const running = this.noted() || (this.known().get(this.brokerPid)?.alive() ? this.brokerPid : 0);
      if (running) {
        if (!o.repo && !o.env) { this.brokerPid = running; return; }
        await this.stopBroker();
      }
      const log = openSync(path, "a", 0o600);
      const child = spawn(process.execPath, program(this.brokerRepo, "broker"), { env: this.checked({ ...this.env, ...o.env }), cwd: this.root, stdio: ["ignore", log, log] });
      closeSync(log);
      this.record(child.pid!);
      const ended = () => child.exitCode !== null || child.signalCode !== null;
      try {
        await until("the broker answers", async () => ended() || await answers(child.pid!), 5_000);
        if (!ended() && [0, child.pid].includes(this.noted())) { this.brokerPid = child.pid!; return; }
      } catch { child.kill("SIGKILL"); }
      // Exit 4: a broker that a session started holds the lock, and may not have written broker.json yet.
      if (child.exitCode === 4) await until("the other broker says who it is", () => this.noted(), 5_000).catch(() => {});
      if (this.noted()) continue;
      exit = child.exitCode;
      // A stranger took the port since it was chosen. Agents know the old one, so another port works only before the first of them.
      if (this.used || exit !== 3 && !readFileSync(path, "utf8").includes("EADDRINUSE")) break;
      await this.choosePort();
    }
    throw new Error(`the broker did not start (exit ${exit}):\n${readFileSync(path, "utf8")}`);
  }
  /** The PID in broker.json, 0 if it is no living process of this sandbox. Brokers of 0.2.x write no such file. */
  private noted(): number {
    try { const { pid } = JSON.parse(readFileSync(join(this.dir, "broker.json"), "utf8")); return this.known().get(pid)?.alive() ? pid : 0; } catch { return 0; }
  }
  get brokerAlive(): boolean { return !!this.noted() || !!this.known().get(this.brokerPid)?.alive(); }
  /** Ends the broker that serves this sandbox, also one that a session of 0.3.0 started. */
  async stopBroker(signal: "SIGTERM" | "SIGKILL" = "SIGTERM"): Promise<void> {
    const pid = this.noted() || this.brokerPid, broker = this.known().get(pid);
    this.brokerPid = 0;
    if (!broker?.alive()) return;
    process.kill(pid, signal);
    await until(`the broker ends after ${signal}`, () => !alive(pid), 5_000);
  }

  /** An agent that does not run yet: start() it, or startHost() first. */
  prepare(key: string, o: AgentOptions = {}): Agent {
    this.used = true;
    return new Agent(this, key, o, this.options.server ?? this.brokerRepo, this.options.runtime ?? "claude");
  }
  async agent(key: string, o: AgentOptions = {}): Promise<Agent> {
    const agent = this.prepare(key, o);
    await agent.start();
    return agent;
  }

  /** The token of this machine, "" as long as the broker is older than 0.3.0. */
  get token(): string { try { return readFileSync(join(this.dir, "token"), "utf8").trim(); } catch { return ""; } }

  /**
   * An HTTP client without a session. It calls as a new client, with token and version headers; `old`: as 0.2.x does, with neither.
   * Returns the envelope `{ok, data}` or `{ok, error, code}` and the HTTP status.
   */
  async post(path: string, body: object = {}, o: { old?: boolean; token?: string; method?: string } = {}): Promise<{ ok: boolean; data?: any; error?: string; code?: string; details?: any; status: number }> {
    const token = o.token ?? (o.old ? "" : this.token);
    const method = o.method ?? "POST";
    const headers: Env = { "Content-Type": "application/json", ...token ? { Authorization: `Bearer ${token}` } : {}, ...o.old ? {} : { "X-CCT-Version": "0.3.0", "X-CCT-Protocol": "2" } };
    const reply = await request(this.url + path, { method, headers, body: method === "GET" ? undefined : JSON.stringify(body) });
    return { ...reply.json, status: reply.status };
  }

  /** Every process that belongs to this sandbox. The start time tells whether a PID still is that process; ps knows whole seconds only. */
  private known(): Map<number, { name: string; alive(): boolean }> {
    const all = new Map<number, { name: string; alive(): boolean }>();
    const add = (pid: number, at: number, name: string) => all.set(pid, { name, alive: () => alive(pid) && Math.abs(startedAt(pid) - at) < 3_000 });
    for (const [pid, at] of this.recorded) add(pid, at, "");
    try {
      for (const line of readFileSync(join(this.root, "pids"), "utf8").trim().split("\n")) { const [pid, at, name] = line.split(" "); add(Number(pid), Number(at), name); }
    } catch { /* No Node process was started. */ }
    return all;
  }

  /** Ends hosts, then the broker. Throws if a process was left (it is killed) or a simulator found a broken rule. */
  async close(o: { keep?: boolean } = {}): Promise<void> {
    process.removeListener("exit", this.onDie);
    await Promise.all([...this.hosts].map((host) => host.quit()));
    await this.stopBroker();
    const remaining = () => [...this.known()].filter(([, entry]) => entry.alive());
    let left = remaining();
    // A session may have started a broker a moment before it ended, so the broker is asked to stop more than once.
    for (let i = 0; left.length && i < 20; i++) { await sleep(100); if (i % 5 === 4) await this.stopBroker(); left = remaining(); }
    for (const [pid] of left) try { process.kill(pid, "SIGKILL"); } catch { /* It just ended. */ }
    for (let i = 0; i < 20 && left.some(([pid]) => alive(pid)); i++) await sleep(50);
    const problems = left.map(([pid, { name }]) => `process ${pid} ${name} was left`).concat(this.violations);
    if (o.keep || problems.length || failures()) console.log(`     kept: ${this.root}`);
    else rmSync(this.root, { recursive: true, force: true });
    if (problems.length) throw new Error(`sandbox: ${problems.join("; ")}`);
  }
}

export async function sandbox(o: { broker?: string; server?: string; runtime?: Runtime } = {}): Promise<Sandbox> { return new Sandbox(o).open(); }
