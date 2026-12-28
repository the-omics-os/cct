#!/usr/bin/env node
// Runs test files, each in a process of its own with a private HOME, CCT_DIR and port, and prints one line per file.
//
//   node test/run.mjs fast                       type check, unit, security, cache, the marked e2e files, one loss run
//   node test/run.mjs unit e2e                   whole groups (folders of test/)
//   node test/run.mjs test/e2e/grok.test.ts      single files
//   node test/run.mjs all                        every group except os-host
//
// Exit code: 0 passed, 1 failed, 2 something was skipped or a named group has no test. A test file ends the same way.
// A file belongs to a group if it is named *.test.{ts,mjs,sh,py}, or is loss/loss.ts or perf/perf.ts. In its first ten lines it may say
//   test: fast                       also runs in `fast` (e2e only)
//   test: cases --case a; --case b   runs once per case with these arguments
// test/expected-fail.json lists what cannot pass yet: {"e2e/x.test.ts": "reason"} for a file, {"e2e/x.test.ts": {"name of a check": "reason"}}
// for single checks. An expected failure that passes is a failure, and so is a listed file that ends without a FAIL line.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TEST = dirname(fileURLToPath(import.meta.url)), REPO = dirname(TEST);
const GROUPS = {   // files at the same time, time limit of a file in seconds
  unit: [4, 60], e2e: [2, 60], legacy: [2, 60], compat: [2, 60], rollback: [2, 60], security: [2, 60],
  cache: [2, 60], package: [2, 60], loss: [1, 180], perf: [1, 180], "os-host": [1, 600],
};
// Handed on to the tests. Only the adapter has to be named; the tests find os in PATH and say themselves what else is missing.
const OS_HOST = ["CCT_OS_BIN", "CCT_OS_ADAPTER", "CCT_OS_DIST"];
const LOADER = join(REPO, "node_modules/tsx/dist/loader.mjs");
const PROGRAMS = { ".ts": [process.execPath, "--import", LOADER], ".mjs": [process.execPath], ".sh": ["/bin/bash"], ".py": ["python3", "-u"] };
const work = realpathSync(mkdtempSync(join(tmpdir(), "cct-run-")));
const expected = JSON.parse(readFileSync(join(TEST, "expected-fail.json"), "utf8"));
const totals = { passed: 0, failed: 0, skipped: 0, "failed as expected": 0 };
const running = new Set();

const filesOf = (group) => globSync(["*.test.{ts,mjs,sh,py}", "**/*.test.{ts,mjs,sh,py}", "loss.ts", "perf.ts"], { cwd: join(TEST, group) }).map((file) => join(TEST, group, file)).sort();
const notes = (file) => readFileSync(file, "utf8").split("\n", 10).map((line) => /\btest: (fast|cases) ?(.*)$/.exec(line)).filter(Boolean);
const jobsOf = (file) => {
  const cases = notes(file).find(([, word]) => word === "cases")?.[2].split(";").map((text) => text.trim().split(/\s+/));
  return (cases ?? [[]]).map((args) => ({ file, args, env: {} }));
};

/** The ports of one worker. With a common range a test could take the port of another one while that restarts its broker. */
function portsOf(worker, workers) {
  const [from, to] = process.env.CCT_TEST_PORT_RANGE?.split("-").map(Number) ?? [];
  if (!from) return undefined;
  const size = Math.floor((to - from + 1) / workers);
  return [from + worker * size, from + (worker + 1) * size - 1];
}

function port(range) {
  const wanted = range ? range[0] + Math.floor(Math.random() * (range[1] - range[0] + 1)) : 0;
  return new Promise((ok) => {
    const probe = createServer().once("error", () => ok(port(range)));
    probe.listen(wanted, "127.0.0.1", () => { const chosen = probe.address().port; probe.close(() => ok(chosen)); });
  });
}

// Nothing of the caller's session reaches a test, and a test that forgets its environment still cannot find a real CCT.
let count = 0;
async function environment(group, range) {
  const home = join(work, String(++count)), own = String(await port(range));
  mkdirSync(join(home, ".cct"), { recursive: true, mode: 0o700 });
  const env = { HOME: home, CCT_DIR: join(home, ".cct"), CCT_PORT: own, CCT_TEST_PORT: own, CCT_OS_TEST_PORT: own };
  for (const name of ["PATH", "TMPDIR", "LANG", "TERM", "USER", "CI", ...OS_HOST]) if (process.env[name]) env[name] = process.env[name];
  if (range) env.CCT_TEST_PORT_RANGE = range.join("-");
  if (group === "os-host") env.HOME = process.env.HOME;   // Needs the npm cache; these tests make a HOME of their own for os.
  return env;
}

const groupAlive = (pid) => { try { process.kill(-pid, 0); return true; } catch { return false; } };
const members = (group) => spawnSync("ps", ["-axo", "pgid=,pid=,command="], { encoding: "utf8" }).stdout.split("\n").filter((line) => line.trim().startsWith(`${group} `)).map((line) => line.trim().slice(0, 200)).join("\n");
const killGroup = (pid, signal) => { try { process.kill(-pid, signal); } catch { /* All ended. */ } };
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));

/** Runs one job. The file leads a process group: what remains of it afterwards is a leftover and a failure. */
async function run({ argv, env, limit }) {
  const child = spawn(argv[0], argv.slice(1), { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  running.add(child.pid);
  let output = "", timedOut = false;
  const began = performance.now();
  // On macOS every clock of Node.js goes on while the computer sleeps, so only a late tick shows it.
  let slept = false, last = Date.now();
  const tick = setInterval(() => { slept ||= Date.now() - last > 20_000; last = Date.now(); }, 1_000);
  child.stdout.on("data", (data) => { output += data; });
  child.stderr.on("data", (data) => { output += data; });
  const timer = setTimeout(() => { timedOut = true; killGroup(child.pid, "SIGTERM"); setTimeout(() => killGroup(child.pid, "SIGKILL"), 3_000).unref(); }, limit * 1000);
  const code = await new Promise((ok) => child.on("exit", (exit) => ok(exit ?? -1)).on("error", (error) => { output += error.message; ok(-1); }));
  clearTimeout(timer);
  clearInterval(tick);
  for (let i = 0; i < 20 && groupAlive(child.pid); i++) await pause(100);
  const left = groupAlive(child.pid) ? members(child.pid) : "";
  killGroup(child.pid, "SIGKILL");
  running.delete(child.pid);
  return { code, output, timedOut, left, seconds: (performance.now() - began) / 1000, slept };
}

function judge(file, { code, output, timedOut, left }) {
  if (timedOut) return ["failed", "time limit"];
  if (left) return ["failed", `left processes:\n${left}`];
  const plan = expected[relative(TEST, file)];
  const failing = [...output.matchAll(/^\s*FAIL:?\s+(.+)$/gm)].map((match) => match[1].trim());
  if (plan && code !== 2) {
    if (typeof plan === "string") {
      if (!code) return ["failed", `passes, but expected-fail.json lists it: ${plan}`];
      // A file that only crashed did not test what the list says.
      return code === 1 && failing.length ? ["failed as expected", plan] : ["failed", `exit ${code} without a failed check`];
    }
    const known = Object.keys(plan), wrong = failing.filter((name) => !known.includes(name)), fine = known.filter((name) => !failing.includes(name));
    if (fine.length) return ["failed", `passes, but expected-fail.json lists it: ${fine.join("; ")}`];
    if (!wrong.length && code === 1) return ["failed as expected", known.map((name) => `${name}: ${plan[name]}`).join("; ")];
  }
  if (code === 2) return ["skipped", [...output.matchAll(/^\s*SKIP:?\s+(.+)$/gm)].map((match) => match[1]).join("; ") || "exit 2"];
  return code ? ["failed", `exit ${code}`] : ["passed", ""];
}

async function runJob(group, { file, args, env }, range) {
  const [, limit] = GROUPS[group] ?? [1, 180];
  const argv = file === "typecheck" ? [process.execPath, join(REPO, "node_modules/typescript/bin/tsc"), "--noEmit"] : [...PROGRAMS[extname(file)], file, ...args];
  let result, again = false;
  do {   // Only a file that ran out of time because the computer slept gets a second try.
    again = !!result;
    result = await run({ argv, env: { ...await environment(group, range), ...env }, limit });
  } while (result.timedOut && result.slept && !again);
  const [verdict, reason] = judge(file, result);
  totals[verdict]++;
  const name = [file === "typecheck" ? file : relative(TEST, file), ...args].join(" ");
  console.log(`${{ passed: "PASS", failed: "FAIL", skipped: "SKIP" }[verdict] ?? "XFAIL"} ${result.seconds.toFixed(1).padStart(6)}s ${name}${again ? " (again after sleep)" : ""}${reason ? `: ${reason}` : ""}`);
  if (verdict === "failed") console.log(result.output.trimEnd().replace(/^/gm, "    | "));
}

async function runGroup(group, jobs) {
  const queue = [...jobs], workers = GROUPS[group]?.[0] ?? 1;
  await Promise.all(Array.from({ length: workers }, async (_, worker) => { while (queue.length) await runJob(group, queue.shift(), portsOf(worker, workers)); }));
}

async function main(names) {
  if (!names.length) throw new Error(`usage: node test/run.mjs fast | all | <group or file>...\ngroups: ${Object.keys(GROUPS).join(" ")}`);
  const plan = [];
  // "fast e2e" names many files twice; each job runs once.
  const planned = new Set(), fresh = (job) => { const key = JSON.stringify(job); return !planned.has(key) && planned.add(key); };
  const add = (group, files, extra = {}) => plan.push([group, files.flatMap(jobsOf).map((job) => ({ ...job, ...extra })).filter(fresh)]);
  for (const name of names.flatMap((word) => word === "all" ? Object.keys(GROUPS).filter((group) => group !== "os-host") : [word])) {
    if (name === "fast") {
      plan.push(["typecheck", [{ file: "typecheck", args: [], env: {} }]]);
      add("unit", filesOf("unit"));
      add("e2e", filesOf("e2e").filter((file) => notes(file).some(([, word]) => word === "fast")));
      add("security", filesOf("security"));
      add("cache", filesOf("cache"));
      add("loss", filesOf("loss"), { args: ["--seed=1"], env: { CCT_TEST_SETTLE_MS: "300" } });
    } else if (GROUPS[name]) {
      const files = filesOf(name), missing = name === "os-host" && !process.env.CCT_OS_ADAPTER ? ["CCT_OS_ADAPTER"] : [];
      if (files.length && !missing.length) add(name, files);
      else { totals.skipped++; console.log(`SKIP         ${name}: ${missing.length ? `${missing.join(", ")} not set` : "no test files"}`); }
    } else {
      const file = resolve(name);
      if (!existsSync(file) || !PROGRAMS[extname(file)]) throw new Error(`no such group or test file: ${name}`);
      add(basename(dirname(file)) in GROUPS ? basename(dirname(file)) : relative(TEST, file).split("/")[0], [file]);
    }
  }
  const began = performance.now();
  for (const [group, jobs] of plan) await runGroup(group, jobs);
  console.log(`${Object.entries(totals).map(([name, number]) => `${number} ${name}`).join(", ")} in ${((performance.now() - began) / 1000).toFixed(1)} s`);
  return totals.failed ? 1 : totals.skipped ? 2 : 0;
}

const clean = () => { for (const pid of running) killGroup(pid, "SIGKILL"); rmSync(work, { recursive: true, force: true }); };
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => { clean(); process.exit(130); });
let code = 1;
try { code = await main(process.argv.slice(2)); } catch (error) { console.error(error.message); } finally { clean(); }
process.exit(code);
