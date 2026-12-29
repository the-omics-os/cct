// Exit codes of test/run.mjs: a failure, a skipped test and a process that was left are never a success.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { REPO, until } from "../harness/env.ts";

const dir = mkdtempSync(join(tmpdir(), "cct-runner-"));
const run = (name: string, code: string) => {
  const file = join(dir, `${name}.test.mjs`);
  writeFileSync(file, code);
  const out = spawnSync(process.execPath, [join(REPO, "test/run.mjs"), file], { encoding: "utf8" });
  return { status: out.status, text: out.stdout + out.stderr };
};
let out = run("good", "console.log('PASS x')");
check("a passing file: 0", out.status === 0, out.text);
out = run("bad", "console.log('FAIL the reason'); process.exit(1)");
check("a failing file: 1, with its output", out.status === 1 && out.text.includes("FAIL the reason"), out.text);
out = run("skipped", "console.log('SKIP x: no such program'); process.exit(2)");
check("a skipped test: 2, with its reason", out.status === 2 && out.text.includes("no such program"), out.text);
out = run("leaves", "import { spawn } from 'node:child_process'; spawn('sleep', ['61.5'], { stdio: 'ignore' }).unref();");
check("a process that was left: 1, and it is named", out.status === 1 && out.text.includes("sleep 61.5"), out.text);
check("and it is ended", await until("the end", () => !spawnSync("ps", ["-axo", "command="], { encoding: "utf8" }).stdout.split("\n").includes("sleep 61.5"), 2_000).catch(() => false));
out = run("env", "const { HOME, CCT_DIR, CCT_PORT, CCT_BROKER, CLAUDECODE } = process.env; if (!CCT_DIR.startsWith(HOME) || CCT_PORT === '7888' || CCT_BROKER || CLAUDECODE) process.exit(1)");
check("a file gets an environment of its own", out.status === 0, out.text);
check("an unknown name: 1", spawnSync(process.execPath, [join(REPO, "test/run.mjs"), "nothing"], { encoding: "utf8" }).status === 1);
rmSync(dir, { recursive: true, force: true });
finish();
