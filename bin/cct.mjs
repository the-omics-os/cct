#!/usr/bin/env node
// A release runs the bundle; a checkout runs its sources, because a dist/ there can be stale.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const built = join(root, "dist", "cli.js");

if (!existsSync(join(root, ".git")) && existsSync(built)) {
  await import(pathToFileURL(built).href);
} else {
  const tsx = createRequire(import.meta.url).resolve("tsx/cli");
  try {
    execFileSync(process.execPath, [tsx, join(root, "cli.ts"), ...process.argv.slice(2)], { stdio: "inherit" });
  } catch (error) {
    process.exit(error.status ?? 1);
  }
}
