// The files of a session, written as its MCP server writes them, so that hooks and waiter can be tested without a server:
// one line under a temporary name, renamed, then a byte into the fifo of every waiter. And a session without a server.
import { spawnSync } from "node:child_process";
import { closeSync, constants, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { blocks, wakes } from "../../shared/message-rules.ts";
import { formatUnreadFlag } from "../../shared/unread-flag.ts";
import type { WaitItem } from "../../shared/types.ts";
import { REPO, type Runtime } from "../harness/env.ts";
import type { Done, Env } from "../harness/host.ts";
import type { Agent, AgentOptions, Sandbox } from "../harness/sandbox.ts";

export interface Mail { id: number; pool?: string; urgency?: "now" | "next"; notice?: boolean }

export class SessionFiles {
  readonly folder: string;
  mail: Mail[] = [];
  /** `-`: the server is not registered yet. */
  peer = "abcd1234";
  wake = "1";
  pools = 0;
  /** `key`: the PID of the host, for Codex the chat. `server`: any living process stands in for the server. */
  constructor(dir: string, readonly runtime: Runtime, readonly key: string | number, public server = process.pid) {
    this.folder = join(dir, "sessions");
    for (const name of ["sessions", "fired"]) mkdirSync(join(dir, name), { recursive: true, mode: 0o700 });
  }

  path(name: string): string { return join(this.folder, `${this.key}.${name}`); }
  /** The first line, undefined without a file. After it can stand the rest of a longer old note. */
  text(name: string): string | undefined { try { return readFileSync(this.path(name), "utf8").split("\n", 1)[0]; } catch { return undefined; } }
  mode(name: string): string { return (statSync(this.path(name)).mode & 0o777).toString(8); }
  write(name: string, text: string): void { writeFileSync(this.path(name), text, { mode: 0o600 }); }
  get fifos(): string[] { return readdirSync(this.folder).filter((name) => name.startsWith(`${this.key}.`) && name.endsWith(".fifo")); }
  get state(): string { return this.path(`${this.server}.state`); }

  line(): string {
    const items = this.mail.map((mail) => ({ mail, item: { message_id: mail.id, pool_id: mail.pool ?? null, from_id: mail.notice ? "system" : "beef0001", msg_type: "chat", urgency: mail.urgency ?? (mail.pool ? null : "now") } as WaitItem }));
    const told = items.filter(({ item }) => blocks(item)), highest = (list: typeof items) => Math.max(0, ...list.map(({ mail }) => mail.id));
    const names = new Map<string | null, number>();
    for (const { mail } of told) names.set(mail.pool ?? null, (names.get(mail.pool ?? null) ?? 0) + 1);
    const label = formatUnreadFlag([...names].map(([pool, count]) => ({ pool_id: pool, pool_name: pool, count }))).split("|")[1].split(",");
    const short = label.length > 5 ? [...label.slice(0, 5), `+${label.length - 5}`] : label;
    return ["1", this.runtime, this.peer, highest(told), told.length, highest(told.filter(({ item }) => wakes(item, this.runtime))), this.wake, short.join(","), this.pools, "0"].join("|");
  }
  /** Writes the state file, by default with what is unread, and wakes the waiters. */
  publish(line = this.line() + "\n"): void {
    writeFileSync(`${this.state}.tmp`, line, { mode: 0o600 });
    renameSync(`${this.state}.tmp`, this.state);
    for (const name of this.fifos) try {
      const fifo = openSync(join(this.folder, name), constants.O_WRONLY | constants.O_NONBLOCK);
      writeSync(fifo, "w\n");
      closeSync(fifo);
    } catch { /* Nobody reads: the waiter was killed. */ }
  }
  deliver(...mail: Mail[]): void { this.mail.push(...mail); this.publish(); }
  /** The agent has read everything. */
  read(): void { this.mail = []; this.publish(); }
  /** Older messages are unread again: a cancelled check, a restored database. The server then forgets the announcement. */
  comeBack(...mail: Mail[]): void { rmSync(this.path("told"), { force: true }); this.mail = [...mail, ...this.mail]; this.publish(); }
  /** The server ends. */
  end(): void { rmSync(this.state, { force: true }); }
}

/** A running agent program without a server: `files` stands in for that. */
export interface Bare { agent: Agent; files: SessionFiles; pid: number }
export async function bare(box: Sandbox, runtime: Runtime, key: string, o: AgentOptions = {}): Promise<Bare> {
  const agent = box.prepare(key, { ...o, runtime });
  await agent.startHost();
  return { agent, pid: agent.host.pid, files: new SessionFiles(box.dir, runtime, runtime === "codex" ? key : agent.host.pid) };
}

/** The bash of the hook commands, and a newer one if this machine has it: people run `cct wait` with any. */
export const SHELLS = ["/bin/bash", ...["/opt/homebrew/bin/bash", "/usr/local/bin/bash"].filter((path) => existsSync(path)).slice(0, 1)];
export const versionOf = (shell: string) => /version (\d+\.\d+)/.exec(spawnSync(shell, ["--version"], { encoding: "utf8" }).stdout)?.[1] ?? "?";
for (const shell of SHELLS) console.log(`     ${shell}: ${versionOf(shell)}`);

/** What a hook did, in one word where nothing was wrong: `pass`, `refuse: <reason>`, `note: <text>`, or all it printed. */
export function saw({ code, signal, stdout, stderr }: Done): string {
  if (code !== 0 || signal || stderr) return `exit ${code} ${signal ?? ""} stdout=${stdout} stderr=${stderr}`;
  if (!stdout) return "pass";
  try {
    if (stdout.trimEnd().includes("\n")) throw new Error("several lines");
    const said = JSON.parse(stdout), more = said.hookSpecificOutput;
    if (more?.permissionDecision && (more.permissionDecision !== "deny" || more.permissionDecisionReason !== said.reason)) return `two answers: ${stdout}`;
    if (said.decision === "block") return `refuse: ${said.reason}`;
    if (more?.additionalContext) return `note: ${more.additionalContext}`;
  } catch { /* Not the JSON of a hook. */ }
  return stdout;
}

export interface Call { shell?: string; env?: Env; /** Follows the JSON. */ end?: string; args?: string[] }
/** Runs a script as the agent program does, with its input as JSON or as given. */
export function run(agent: Agent, script: string, input: object | string, o: Call = {}): Promise<Done> {
  const text = typeof input === "string" ? input : JSON.stringify(input) + (o.end ?? "\n");
  return agent.run([o.shell ?? "/bin/bash", join(REPO, script), ...o.args ?? []], { input: text, env: o.env }).done;
}

/** Runs a script so that every write to a file fails, as on a full disk; pipes still work. */
export function full(agent: Agent, script: string, input: object, o: Call = {}): Promise<Done> {
  return agent.run([o.shell ?? "/bin/bash", "-c", `trap '' XFSZ; ulimit -f 0; exec "$0" "$@"`, o.shell ?? "/bin/bash", join(REPO, script), ...o.args ?? []], { input: JSON.stringify(input), env: o.env }).done;
}
