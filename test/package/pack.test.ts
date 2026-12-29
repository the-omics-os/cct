// The published package, from a tarball: its files, the sh launcher and the built programs without node_modules.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { freePort, REPO, until } from "../harness/env.ts";
import { box, scratch } from "./copy.ts";

const work = scratch("pack");
const b = box(await freePort());
try {
  execFileSync("npm", ["pack", "--pack-destination", work], { cwd: REPO, stdio: "pipe", env: { ...b.env, npm_config_cache: join(work, "cache") } });
  execFileSync("tar", ["-xzf", join(work, readdirSync(work).find((f) => f.endsWith(".tgz"))!), "-C", work]);
  const root = join(work, "package"), at = (file: string) => join(root, file);
  const manifest = JSON.parse(readFileSync(at("package.json"), "utf8"));

  check("the package holds the bundles, their licences, ops and the sources", ["dist/server.js", "dist/broker.js", "dist/cli.js", "dist/THIRD-PARTY-LICENSES.txt",
    "ops/files.ts", "cli.ts", "bin/cct", "bin/cct.mjs", "hook-grok.sh", "statusline-grok.sh"].every((file) => existsSync(at(file))));
  check("the command is the sh script and it is executable", manifest.bin.cct === "bin/cct" && (statSync(at("bin/cct")).mode & 0o111) !== 0);
  check("dependencies are exact and no peer is installed for users", JSON.stringify(manifest.dependencies) === '{"@modelcontextprotocol/sdk":"1.30.1","tsx":"4.23.15"}'
    && !manifest.peerDependencies && manifest.devDependencies.esbuild === "0.28.2");
  check("the licences name the bundled SDK", readFileSync(at("dist/THIRD-PARTY-LICENSES.txt"), "utf8").includes("@modelcontextprotocol/sdk 1.30.1"));

  // No node_modules anywhere above the extracted package.
  const linked = join(b.env.HOME, "cct");
  symlinkSync(at("bin/cct"), linked);
  const run = (args: string[]) => spawnSync(linked, args, { env: b.env, cwd: b.env.HOME, encoding: "utf8", timeout: 20_000 });
  let r = run(["version"]);
  check("a linked cct runs the built command line", r.stdout.trim() === manifest.version, r.stdout + r.stderr);
  r = run(["start"]);
  check("the built broker starts without node_modules", r.status === 0 && r.stdout.includes("Broker started"), r.stdout + r.stderr);
  r = run(["status"]);
  check("and answers the built command line", r.status === 0 && r.stdout.includes("=== CCT Broker Status ==="), r.stdout + r.stderr);
  r = run(["kill"]);
  check("kill recognises a built broker", r.status === 0 && r.stdout.includes("Killed broker"), r.stdout + r.stderr);

  // Configurations of 0.2.x name the sources, which plain node refuses to run below node_modules.
  const lib = join(work, "lib/node_modules/@omicsos");
  mkdirSync(lib, { recursive: true });
  renameSync(root, join(lib, "cct"));
  symlinkSync(join(REPO, "node_modules"), join(work, "lib/node_modules/@omicsos/node_modules"));
  const source = (...args: string[]) => spawnSync(process.execPath, [join(REPO, "node_modules/tsx/dist/cli.mjs"), join(lib, "cct/cli.ts"), ...args], { env: b.env, encoding: "utf8", timeout: 20_000 });
  r = source("start");
  check("the sources start through tsx, and start the source of the broker", r.status === 0 && r.stdout.includes("Broker started")
    && spawnSync("pgrep", ["-f", join(lib, "cct/broker.ts")], { encoding: "utf8" }).stdout.trim() !== "", r.stdout + r.stderr);
  r = source("kill");
  check("and kill recognises it", r.status === 0 && r.stdout.includes("Killed broker"), r.stdout + r.stderr);
  renameSync(join(lib, "cct"), root);

  // `cct wait` must be bash under the started PID, with no node on the way.
  writeFileSync(at("wait.sh"), 'echo "$$ $*"\n');
  chmodSync(at("wait.sh"), 0o755);
  const bin = join(work, "bin");
  mkdirSync(bin);
  for (const tool of ["sh", "bash", "dirname", "readlink"]) {
    symlinkSync(execFileSync("/bin/sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim(), join(bin, tool));
  }
  const waiting = spawn(linked, ["wait", "--max", "1"], { env: { PATH: bin }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  waiting.stdout.on("data", (data) => { out += data; });
  await until("cct wait ends", () => waiting.exitCode !== null);
  check("cct wait is wait.sh under the same PID, without node", out.trim() === `${waiting.pid} --max 1`, out);
} finally {
  b.remove();
  rmSync(work, { recursive: true, force: true });
}
finish();
