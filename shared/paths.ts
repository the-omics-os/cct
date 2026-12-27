// The only place that knows where the files of this package are and how its programs are started.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CCT_DIR } from "./constants.ts";

const HERE = fileURLToPath(import.meta.url);

function findRoot(): string {
  for (let dir = dirname(HERE); dir !== dirname(dir); dir = dirname(dir)) {
    try {
      if (JSON.parse(readFileSync(join(dir, "package.json"), "utf-8")).name === "@omicsos/cct") return dir;
    } catch {}
  }
  throw new Error(`No CCT package found above ${HERE}`);
}

export const PKG_ROOT = findRoot();
/** This process runs the TypeScript sources, not the built bundle. */
export const RUNNING_FROM_SOURCE = HERE.endsWith(".ts");
/** In a worktree .git is a file. */
export const IS_CHECKOUT = existsSync(join(PKG_ROOT, ".git"));
/** Link to the package root. Hook entries name it, so that they stay the same after an update. */
export const HOOK_LINK = join(CCT_DIR, "current");

function programArgs(name: string, fromSource: boolean): string[] {
  if (!fromSource) return [join(PKG_ROOT, "dist", `${name}.js`)];
  const tsx = createRequire(import.meta.url).resolve("tsx");
  return ["--import", pathToFileURL(tsx).href, join(PKG_ROOT, `${name}.ts`)];
}

/** Arguments for node to start a program in the same form as this process. */
export function launchArgs(name: "server" | "broker" | "cli"): string[] {
  return programArgs(name, RUNNING_FROM_SOURCE);
}

/** Arguments that installers write. A checkout always runs its sources, because its dist/ can be stale. */
export function installArgs(name: "server" | "cli"): string[] {
  return programArgs(name, IS_CHECKOUT);
}

/** The node on PATH if it is the running one: its path survives an upgrade, while the resolved path names a version. */
export function nodeCommand(): string {
  const running = realpathSync(process.execPath);
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const node = join(dir, "node");
    try {
      if (isAbsolute(dir) && realpathSync(node) === running) return node;
    } catch {}
  }
  return process.execPath;
}
