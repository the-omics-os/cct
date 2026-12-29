// A copy of the package without .git, which is what an installed release looks like, and a private environment for it.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO } from "../harness/env.ts";

// A space, because a home folder may have one, and no "cct-", because that name alone makes a file ours.
export const scratch = (name: string) => realpathSync(mkdtempSync(join(tmpdir(), `test ${name} `)));
export const LOADER = pathToFileURL(join(REPO, "node_modules/tsx/dist/loader.mjs")).href;

export function packageCopy(to: string): string {
  mkdirSync(to, { recursive: true });
  for (const name of [
    "package.json", "cli.ts", "server.ts", "broker.ts", "broker", "session", "runtimes", "ops", "shared", "bin", "os-extension.ts", "os-mcp-extension.ts",
    "hook.sh", "hook-common.sh", "hook-codex.sh", "hook-grok.sh", "wait.sh", "statusline-grok.sh",
  ]) {
    cpSync(join(REPO, name), join(to, name), { recursive: true });
  }
  symlinkSync(realpathSync(join(REPO, "node_modules")), join(to, "node_modules"));
  return to;
}

export interface Box { root: string; env: Record<string, string>; remove(): void }

export function box(port?: number): Box {
  const root = scratch("box"), home = join(root, "home");
  mkdirSync(home);
  const env: Record<string, string> = { HOME: home, CCT_DIR: join(home, ".cct"), PATH: process.env.PATH!, ...(port ? { CCT_PORT: String(port) } : {}) };
  return { root, env, remove: () => rmSync(root, { recursive: true, force: true }) };
}

/** Runs the command of a checkout or copy. Output goes through pipes, so a command that leaves them open would hang here. */
export function cli(repo: string, args: string[], env: Record<string, string>, cwd = env.HOME) {
  const result = spawnSync(process.execPath, ["--import", LOADER, join(repo, "cli.ts"), ...args], { cwd, env, encoding: "utf8", timeout: 30_000 });
  return { code: result.status, out: result.stdout, err: result.stderr, all: `${result.stdout}${result.stderr}` };
}
