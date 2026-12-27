// What the tests of mixed versions, rollback and the three modes share: commands of any version, the database, sessions without a program.
import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { check } from "../harness/check.ts";
import { pidStart, program, REPO } from "../harness/env.ts";
import type { Agent, Sandbox } from "../harness/sandbox.ts";

export const same = (name: string, got: unknown, want: unknown) => check(name, got === want, `got:  ${got}\nwant: ${want}`);

/** An address of this machine that is not loopback, as another machine would use it. */
export const lanIp = () => Object.values(networkInterfaces()).flat().find((net) => net?.family === "IPv4" && !net.internal && !net.address.startsWith("169.254."))?.address;

export function sql<T = any>(dir: string, text: string, ...values: any[]): T[] {
  const db = new DatabaseSync(join(dir, "cct.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return db.prepare(text).all(...values) as T[];
  } finally { db.close(); }
}

/** The environment of the user's shell: no bind address and no broker address unless a test sets one. */
export function shell(box: Sandbox, extra: Record<string, string> = {}): Record<string, string> {
  const { CCT_HOST, CCT_BROKER, ...env } = box.env;
  return box.checked({ ...env, ...extra });
}

/** `cct` of a checkout. Error output goes to a file: a `lan-start` of 0.2.x keeps a pipe open for as long as its broker runs. */
export async function cct(box: Sandbox, repo: string, args: string[], extra: Record<string, string> = {}): Promise<{ code: number | null; all: string }> {
  const errors = join(box.root, "cli.err"), fd = openSync(errors, "w", 0o600);
  const child = spawn(process.execPath, [...program(repo, "cli"), ...args], { env: shell(box, extra), cwd: box.work, stdio: ["ignore", "pipe", fd] });
  closeSync(fd);
  let out = "";
  child.stdout!.on("data", (data) => { out += data; });
  const late = setTimeout(() => child.kill("SIGKILL"), 40_000);
  const code = await new Promise<number | null>((ok) => child.on("exit", ok));
  clearTimeout(late);
  return { code, all: out + readFileSync(errors, "utf8") };
}

/** A session without a program, which speaks as servers of 0.2.x do. Its process is the test, so an old broker sees it alive. */
export async function oldSession(box: Sandbox, key: string | null, fields: { pid?: number; pid_start?: string } = {}) {
  const connection = { pid: process.pid, pid_start: pidStart(), ...fields };
  const { data, error } = await box.post("/register", { ...connection, cwd: box.work, session_key: key, name: key ?? "guest" }, { old: true });
  if (!data) throw new Error(`register ${key}: ${error}`);
  const auth = { peer_id: data.id as string, peer_secret: data.secret as string };
  return {
    key, id: data.id as string, auth, connection,
    post: (path: string, body: object = {}) => box.post(path, { ...auth, ...body }, { old: true }),
    close: () => box.post("/unregister", { ...auth, ...connection }, { old: true }),
  };
}

/** The same for a session of 0.3.0. */
export async function newSession(box: Sandbox, key: string, { pid, pid_start, ...fields }: { pid?: number; pid_start?: string; [field: string]: unknown } = {}, o: { token?: string } = {}) {
  const connection = { pid: pid ?? process.pid, pid_start: pid_start ?? `${key}-${Math.random()}` };
  const { data, error } = await box.post("/register", { ...connection, cwd: box.work, session_key: key, name: key, name_is_explicit: true, ...fields }, o);
  if (!data) throw new Error(`register ${key}: ${error}`);
  const auth = { peer_id: data.id as string, peer_secret: data.secret as string };
  return {
    key, id: data.id as string, auth, connection,
    post: (path: string, body: object = {}) => box.post(path, { ...auth, ...connection, ...body }, o),
    close: () => box.post("/unregister", { ...auth, ...connection }, o),
  };
}

/** The line about an agent itself and its pools, as the tools of any version print it. */
export async function whoami(agent: Agent): Promise<{ id: string; name: string }> {
  const id = await agent.identify();
  const text = agent.has("cct_whoami") ? await agent.tool("cct_whoami") : await agent.tool("cct", { action: "status" });
  const name = (/Peer name: (\S+)/.exec(text) ?? /^you: [0-9a-f]{8}\/(\S+)/m.exec(text))?.[1] ?? "";
  return { id, name };
}

export { REPO };
