// `cct install` and `cct uninstall`.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CODEX_HOME, INSTALL_PATH } from "../../shared/constants.ts";
import { HOOK_LINK, IS_CHECKOUT, PKG_ROOT } from "../../shared/paths.ts";
import { Fail } from "../files.ts";
import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import { carryOut, jsonAt, pointHookLink, prepareFolders, record, type Context, type Runtime } from "./common.ts";
import { grok, grokDir } from "./grok.ts";
import { findOsPackage, os, osRefusal, osUsesCct } from "./os.ts";

const INSTALLERS = { claude, codex, os, grok };
const RUNTIMES = Object.keys(INSTALLERS) as Runtime[];
const found = (program: string) => spawnSync("which", [program]).status === 0;

/** Claude, and every other runtime that this machine has. */
const detected = (): Runtime[] => [
  "claude",
  ...(found("codex") && existsSync(CODEX_HOME) ? ["codex" as const] : []),
  ...(existsSync(join(homedir(), ".os")) && findOsPackage() ? ["os" as const] : []),
  ...(found("grok") || existsSync(grokDir()) ? ["grok" as const] : []),
];

export function install(command: "install" | "uninstall", args: readonly string[]): void {
  const flags = new Set(["--project", "--dry-run", ...(command === "install" ? ["--dev"] : []), ...RUNTIMES.map((r) => `--${r}`)]);
  const unknown = args.find((arg) => !flags.has(arg));
  if (unknown) throw new Fail(`Unknown ${command} option: ${unknown}`);
  const named = RUNTIMES.filter((runtime) => args.includes(`--${runtime}`));
  const installing = command === "install";
  const dev = args.includes("--dev"), project = args.includes("--project"), dryRun = args.includes("--dry-run");
  if (installing && IS_CHECKOUT && !dev) {
    throw new Fail("This is a git checkout. New sessions would run whatever branch is checked out here. Install a release instead, or add --dev.");
  }
  // Only Claude knows a project scope; the other runtimes are changed for the whole machine, so they have to be named.
  let selected = named.length ? named : project ? ["claude" as const] : detected();
  jsonAt(INSTALL_PATH); // written last, so a damaged one has to stop us now
  const refusal = selected.includes("os") ? osRefusal() : undefined;
  // Without this, a chain of commands would stop when the other runtimes have already lost CCT.
  if (refusal && !installing && osUsesCct()) throw new Fail(`${refusal} Nothing was uninstalled.`);
  if (refusal && !named.length) {
    console.log(`os was left as it is. ${refusal}`);
    selected = selected.filter((runtime) => runtime !== "os");
  }
  const dirOf = (runtime: Runtime) => (dev || (project && runtime === "claude") ? PKG_ROOT : HOOK_LINK);
  const stable = selected.some((runtime) => dirOf(runtime) === HOOK_LINK);
  if (installing && !dryRun) {
    prepareFolders();
    if (stable) pointHookLink();
  } else if (installing && stable) {
    console.log(`Would point ${HOOK_LINK} at ${PKG_ROOT}`);
  }
  for (const runtime of selected) {
    const context: Context = { install: installing, project, dev, dryRun, dir: dirOf(runtime), selected };
    try {
      const change = INSTALLERS[runtime](context);
      const hooksChanged = carryOut(context, change);
      if (dryRun) continue;
      record(context, runtime, change, hooksChanged);
      const notes = typeof change.notes === "function" ? change.notes(hooksChanged) : change.notes;
      for (const note of notes) if (note) console.log(note);
    } catch (error) {
      // One file that cannot be read stops its runtime, not the others.
      console.error(error instanceof Fail ? error.message : `Error: ${(error as Error).message}`);
      process.exitCode = 1;
    }
  }
}
