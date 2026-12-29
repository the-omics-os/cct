// The harness side of one fake host process (fakehost.mjs).
import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, symlinkSync } from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { type Runtime, sleep } from "./env.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export type Env = Record<string, string>;
export interface Done { code: number; signal: string | null; stdout: string; stderr: string }
/** A hook, waiter or monitor that runs as a child of the host. */
export interface Run { pid: number; done: Promise<Done>; ended: boolean; end(signal?: NodeJS.Signals): void }

export class Host {
  pid = 0;
  alive = true;
  /** Runs that have not ended. */
  readonly runs = new Set<Run>();
  onOs: (message: any) => void = () => {};
  private slots = new Map<number, (message: any) => void>();
  private waiting = new Map<number, { run: Run; ok(done: Done): void; output?(name: string, text: string): void }>();
  private next = 1;
  private gone: Promise<void>;

  private constructor(private wrapper: ChildProcess, private socket: net.Socket, first: (host: Host, message: any) => void) {
    this.gone = new Promise((ok) => socket.on("close", () => { this.alive = false; ok(); }));
    socket.on("error", () => {});
    // The interface passes the errors of its input on: a host that is killed resets the connection.
    readline.createInterface({ input: socket }).on("error", () => {}).on("line", (line) => {
      const message = JSON.parse(line);
      const entry = this.waiting.get(message.id);
      if (message.kind === "hello") first(this, message);
      else if (message.kind === "running") { if (entry) { entry.run.pid = message.pid; this.record(message.pid); } }
      else if (message.kind === "output") entry?.output?.(message.name, message.text);
      else if (message.kind === "done") { this.waiting.delete(message.id); entry?.ok(message); }
      else if (message.kind === "os") this.onOs(message);
      else if (message.kind === "broken") throw new Error(`fake host: ${message.error}`);
      else this.slots.get(message.slot)?.(message);
    });
  }
  /** Set by the sandbox: remembers a PID that must be gone at the end. */
  record: (pid: number) => void = () => {};

  /** `tty`: the host runs in a terminal of its own (script), or no waiter starts. */
  static async start(root: string, runtime: Runtime, o: { env: Env; args?: string[]; tty?: boolean; cwd: string; record(pid: number): void }): Promise<Host> {
    const bin = join(root, "bin", runtime);
    mkdirSync(dirname(bin), { recursive: true });
    try { symlinkSync(process.execPath, bin); } catch { /* Made by an earlier host. */ }
    const path = join(root, `h${Math.random().toString(36).slice(2, 8)}.sock`);
    const listener = net.createServer();
    await new Promise<void>((ok) => listener.listen(path, ok));
    const argv = [bin, join(HERE, "fakehost.mjs"), path, ...o.args ?? []];
    const quoted = argv.map((word) => `'${word.replaceAll("'", "'\\''")}'`).join(" ");
    const [command, ...args] = o.tty === false ? argv
      : process.platform === "darwin" ? ["/usr/bin/script", "-q", "/dev/null", ...argv] : ["script", "-qec", quoted, "/dev/null"];
    const log = openSync(join(root, "hosts.log"), "a", 0o600);
    const wrapper = spawn(command, args, { env: o.env, cwd: o.cwd, stdio: ["ignore", log, log], detached: o.tty === false });
    closeSync(log);
    try {
      return await new Promise<Host>((ok, fail) => {
        const late = setTimeout(() => fail(new Error("no hello within 10 s")), 10_000);
        wrapper.on("error", fail).on("exit", (code) => fail(new Error(`ended with ${code}`)));
        listener.on("connection", (socket) => new Host(wrapper, socket, (host, message) => {
          clearTimeout(late);
          host.pid = message.pid;
          host.record = o.record;
          ok(host);
        }));
      });
    } catch (error) {
      wrapper.kill("SIGKILL");
      throw new Error(`fake host "${runtime}" did not start: ${(error as Error).message}\n${readFileSync(join(root, "hosts.log"), "utf8")}`);
    } finally { listener.close(); }
  }

  say(message: object): void { this.socket.write(JSON.stringify(message) + "\n"); }

  /** A new place for an MCP server; `on` gets its lines and its end. */
  slot(on: (message: any) => void): number { const slot = this.next++; this.slots.set(slot, on); return slot; }

  run(argv: string[], o: { env: Env; cwd: string; input?: string; limit?: number; output?(name: string, text: string): void }): Run {
    const id = this.next++;
    const run: Run = { pid: 0, ended: false, end: (signal = "SIGTERM") => this.say({ kind: "end", id, signal }), done: undefined as never };
    run.done = new Promise<Done>((ok) => {
      const over = (done: Done) => { run.ended = true; this.runs.delete(run); ok({ code: done.code, signal: done.signal, stdout: done.stdout, stderr: done.stderr }); };
      this.waiting.set(id, { run, ok: over, output: o.output });
      void this.gone.then(() => { if (!run.ended) over({ code: -1, signal: "host gone", stdout: "", stderr: "" }); });
    });
    this.runs.add(run);
    this.say({ kind: "run", id, argv, env: o.env, cwd: o.cwd, input: o.input ?? "", limit: o.limit });
    return run;
  }

  /** The user closes the program. */
  async quit(ms = 8_000): Promise<void> {
    if (this.alive) this.say({ kind: "quit" });
    await Promise.race([this.gone, sleep(ms)]);
  }
  async kill(): Promise<void> {
    if (this.alive) process.kill(this.pid, "SIGKILL");
    await this.gone;
  }
}
