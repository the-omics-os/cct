// Small helpers for every test: paths, ports, waiting, process facts.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export type Runtime = "claude" | "codex" | "os" | "grok";

export const sleep = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms));

/** Asks every 50 ms until the answer is truthy; an error counts as "not yet". */
export async function until<T>(what: string, ask: () => T | Promise<T>, ms = 10_000): Promise<NonNullable<T>> {
  const end = performance.now() + ms;
  for (;;) {
    let last = "";
    try {
      const answer = await ask();
      if (answer) return answer;
    } catch (error) { last = `: ${(error as Error).message}`; }
    if (performance.now() > end) throw new Error(`timeout after ${ms} ms: ${what}${last}`);
    await sleep(50);
  }
}

const listening = (port: number) => new Promise<number>((ok) => {
  const probe = net.createServer().once("error", () => ok(0));
  probe.listen(port, "127.0.0.1", () => { const at = (probe.address() as net.AddressInfo).port; probe.close(() => ok(at)); });
});

let next: number | undefined;
/** A free port, never the default broker port or one below 18000. CCT_TEST_PORT_RANGE ("18600-18649") limits the choice; from it no port comes twice before all others. */
export async function freePort(): Promise<number> {
  const range = process.env.CCT_TEST_PORT_RANGE?.split("-").map(Number);
  if (!range) {
    for (;;) { const port = await listening(0); if (port >= 18_000) return port; }
  }
  const [from, to] = range, size = to - from + 1, first = next ?? Math.floor(Math.random() * size);
  for (let i = 0; i < size; i++) {
    const port = from + ((first + i) % size);
    if (port >= 18_000 && await listening(port)) { next = first + i + 1; return port; }
  }
  throw new Error(`no free port in ${process.env.CCT_TEST_PORT_RANGE}`);
}

export function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Start time in ms, 0 if there is no such process. A PID alone may already belong to somebody else. */
export function startedAt(pid: number): number {
  const out = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { env: { PATH: process.env.PATH, LC_ALL: "C", TZ: "UTC" }, encoding: "utf8" });
  return Date.parse(`${out.stdout.trim()} UTC`) || 0;
}

/** The start time in the form that sessions send as `pid_start`. A broker of 0.2.x takes another form for another process. */
export function pidStart(pid = process.pid): string {
  try {   // Linux: clock ticks since the start of the computer.
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim().replace(/\s+/g, "_");
  }
}

/** The folder with the hooks. A program is named by its checkout, or by `<package>/dist` for the compiled form. */
export const packageRoot = (repo: string) => existsSync(join(repo, "package.json")) ? repo : dirname(repo);

/** Arguments for `node` that start one of the entry points of a checkout (source) or of a `dist` folder (compiled). */
export function program(repo: string, name: "broker" | "server" | "cli"): string[] {
  const source = join(repo, `${name}.ts`);
  if (!existsSync(source)) return [join(repo, `${name}.js`)];
  return ["--import", pathToFileURL(join(repo, "node_modules/tsx/dist/loader.mjs")).href, source];
}
