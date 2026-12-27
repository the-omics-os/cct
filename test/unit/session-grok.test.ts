// The adapter of grok (runtimes/grok.ts): identity from the environment, and wake from the file of its monitor.
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, utimesSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { DEAD, dir, sessions, until, write } from "./session-helpers.ts";
const { grok } = await import("../../runtimes/grok.ts");
const { commandLine } = await import("../../session/host.ts");
const { HOOK_LINK, PKG_ROOT } = await import("../../shared/paths.ts");

const stand = spawn("sleep", ["300"], { stdio: "ignore" });
stand.unref();
process.once("exit", () => stand.kill());
const start = (over = {}) => grok({ pid: stand.pid!, pidStart: "start", startedAt: Date.now() - 60_000, tty: "ttys001", ...over });
beforeEach(() => { rmSync(sessions, { recursive: true, force: true }); mkdirSync(sessions, { recursive: true }); });

test("the session ID of the environment, and nothing that could be a path or a second field", () => {
  for (const [given, id] of [["01a1d13d-aaaa", "01a1d13d-aaaa"], ["../x", ""], ["a|b", ""], ["", ""], ["x".repeat(151), ""]]) {
    process.env.GROK_SESSION_ID = given;
    assert.deepEqual(start().chat(), { id, cleared: false }, given);
  }
  const self = start();
  assert.deepEqual([self.sessionKey("a"), self.fileKey("a"), self.pidmapFile("a"), self.pidmapExtra!("a")], ["grok:a", String(stand.pid), `grok_${stand.pid}_start`, "a"]);
});

test("wake: a living monitor of this grok", () => {
  const self = start(), waiter = `${stand.pid}.waiter`, waiting = () => [self.wake(), self.wakeText()];
  assert.deepEqual(waiting(), ["0", "not ready, no monitor runs"]);
  write(waiter, `${process.pid}\n`);
  assert.deepEqual(waiting(), ["1", "ready"]);
  utimesSync(join(sessions, waiter), 1_000, 1_000);
  assert.equal(self.wake(), "0", "left by an earlier process with this PID");
  for (const text of [String(DEAD), "", "x"]) { write(waiter, text); assert.equal(self.wake(), "0", text); }
});

test("wake is off for a run for one answer and with CCT_WAKE=0", async () => {
  write(`${stand.pid}.waiter`, `${process.pid}\n`);
  for (const [args, off] of [[["-p", "do it"], true], [["run mkdir -p x"], false], [["--prompt=do it"], true], [["--prompt", "do it"], true], [["--prompt-file"], false], [["--yolo"], false]] as const) {
    const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},60_000)", "/x/grok", ...args], { stdio: "ignore" });
    try {
      await until("it runs", () => commandLine(child.pid!).includes(args[0]));
      write(`${child.pid}.waiter`, `${process.pid}\n`);
      const self = start({ pid: child.pid });
      assert.deepEqual([self.wake(), self.wakeText()], off ? ["-", "off, one-shot run"] : ["1", "ready"], args.join(" "));
    } finally { child.kill(); }
  }
  process.env.CCT_WAKE = "0";
  try { assert.deepEqual([start().wake(), start().wakeText()], ["-", "off, CCT_WAKE=0"]); } finally { delete process.env.CCT_WAKE; }
});

test("the command of the monitor goes through the link of the installer, or stays valid without it", () => {
  assert.ok(start().instructions.includes(`command bash "${PKG_ROOT}/wait.sh" --follow.`));
  assert.ok(HOOK_LINK.startsWith(dir));
  symlinkSync(PKG_ROOT, HOOK_LINK);
  try { assert.ok(start().instructions.includes(`command bash "${HOOK_LINK}/wait.sh" --follow.`)); } finally { rmSync(HOOK_LINK); }
});
