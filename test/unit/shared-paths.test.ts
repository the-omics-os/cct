import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "cct-paths-")));
process.env.CCT_DIR = join(dir, "home");
process.env.HOME = dir;
const paths = await import("../../shared/paths.ts");
const { PROTOCOL, VERSION } = await import("../../shared/version.ts");
after(() => rmSync(dir, { recursive: true, force: true }));

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const require = createRequire(import.meta.url);
const tsx = pathToFileURL(require.resolve("tsx")).href;

test("package root, version and hook link", () => {
  assert.equal(paths.PKG_ROOT, ROOT.replace(/\/$/, ""));
  assert.equal(paths.RUNNING_FROM_SOURCE, true);
  assert.equal(paths.IS_CHECKOUT, existsSync(join(ROOT, ".git")));
  assert.equal(paths.HOOK_LINK, join(dir, "home", "current"));
  assert.equal(VERSION, JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8")).version);
  assert.equal(PROTOCOL, 2);
});

test("a process of a source tree starts sources", () => {
  assert.deepEqual(paths.launchArgs("broker"), ["--import", tsx, join(paths.PKG_ROOT, "broker.ts")]);
  for (const name of ["server", "broker", "cli"] as const) assert.ok(existsSync(paths.launchArgs(name)[2]));
});

test("what a release and a checkout start and install, from the sources and from a bundle", () => {
  const { buildSync } = createRequire(require.resolve("tsx"))("esbuild");
  const root = join(dir, "node_modules", "@omicsos", "cct");
  mkdirSync(root, { recursive: true });
  cpSync(join(ROOT, "package.json"), join(root, "package.json"));
  cpSync(join(ROOT, "shared"), join(root, "shared"), { recursive: true });
  symlinkSync(dirname(dirname(require.resolve("tsx"))), join(dir, "node_modules", "tsx"));
  // A package.json between the program and the root belongs to something else.
  writeFileSync(join(root, "shared", "package.json"), '{"name":"other","type":"module"}');
  writeFileSync(join(root, "print.ts"), `import * as p from "./shared/paths.ts"; import { VERSION } from "./shared/version.ts";
console.log(JSON.stringify([p.PKG_ROOT, p.RUNNING_FROM_SOURCE, p.IS_CHECKOUT, p.launchArgs("server"), p.installArgs("server"), VERSION]));\n`);
  buildSync({ entryPoints: [join(root, "print.ts")], outfile: join(root, "dist", "print.js"), bundle: true, platform: "node", format: "esm", logLevel: "error" });

  const print = (...args: string[]) => {
    const run = spawnSync(process.execPath, args, { encoding: "utf-8", env: { PATH: process.env.PATH, HOME: dir, CCT_DIR: dir } });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  };
  const source = ["--import", pathToFileURL(realpathSync(require.resolve("tsx"))).href, join(root, "server.ts")], built = [join(root, "dist", "server.js")];
  const fromSource = () => print("--import", tsx, join(root, "print.ts")), fromBundle = () => print(join(root, "dist", "print.js"));
  assert.deepEqual(fromSource(), [root, true, false, source, built, VERSION]);
  assert.deepEqual(fromBundle(), [root, false, false, built, built, VERSION]);
  writeFileSync(join(root, ".git"), "gitdir: elsewhere\n");
  assert.deepEqual(fromSource(), [root, true, true, source, source, VERSION]);
  assert.deepEqual(fromBundle(), [root, false, true, built, source, VERSION]);
});

test("node is named by a path that survives an upgrade", () => {
  const before = process.env.PATH, folder = process.cwd();
  const [other, stable] = ["other", "stable"].map((name) => join(dir, name));
  for (const path of [other, stable]) mkdirSync(path);
  writeFileSync(join(other, "node"), "");
  symlinkSync(process.execPath, join(stable, "node"));
  try {
    process.chdir(stable); // an empty or relative entry would find this node too
    process.env.PATH = ["", ".", join(dir, "missing"), other, stable].join(delimiter);
    assert.equal(paths.nodeCommand(), join(stable, "node"));
    process.env.PATH = other;
    assert.equal(paths.nodeCommand(), process.execPath);
    delete process.env.PATH;
    assert.equal(paths.nodeCommand(), process.execPath);
  } finally {
    process.chdir(folder);
    process.env.PATH = before;
  }
});
