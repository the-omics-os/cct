import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "cct-hooks-"));
process.env.CCT_DIR = dir;
process.env.HOME = join(dir, "home");
const { HOOKS, claudeWakeInstalled } = await import("../../shared/hook-table.ts");
after(() => rmSync(dir, { recursive: true, force: true }));

test("one row for each runtime and event", () => {
  const rows = HOOKS.map((row) => [row.runtime, row.event, row.matcher ?? null, [row.script, ...(row.args ?? [])].join(" "), row.timeout, row.asyncRewake ?? false]);
  const waiter = ["wait.sh --hook", 1_209_600, true];
  assert.deepEqual(rows, [
    ["claude", "PreToolUse", "", "hook.sh", 5, false],
    ["claude", "UserPromptSubmit", null, "hook.sh", 5, false],
    ["claude", "Interrupt", null, "hook.sh", 5, false],
    ["claude", "Stop", null, ...waiter],
    ["claude", "StopFailure", null, ...waiter],
    ["claude", "SessionStart", null, ...waiter],
    ["codex", "SessionStart", null, "hook-codex.sh", 5, false],
    ["codex", "UserPromptSubmit", null, "hook-codex.sh", 5, false],
    ["codex", "PreToolUse", ".*", "hook-codex.sh", 5, false],
    ["codex", "Stop", null, "hook-codex.sh", 5, false],
    ["codex", "Interrupt", null, "hook-codex.sh", 3, false],
    ["grok", "PreToolUse", null, "hook-grok.sh", 5, false],
    ["grok", "Stop", null, "hook-grok.sh", 5, false],
  ]);
  assert.ok(HOOKS.every((row) => row.timeout * 1_000 < 2 ** 31), "a longer JavaScript timer fires at once");
});

test("a wake hook counts for the user settings and for the project above the folder", () => {
  const install = (value: unknown) => writeFileSync(join(dir, "install.json"), typeof value === "string" ? value : JSON.stringify(value));
  const stopIn = (...files: string[]) => install({ schema: 1, roots: [], runtimes: { claude: { stop_in: files } } });
  assert.equal(claudeWakeInstalled("/work/app"), false, "no install.json");
  for (const value of ["", "{", "null", {}, { runtimes: {} }, { runtimes: { claude: {} } }, { runtimes: { claude: { stop_in: "/work/app/.claude/settings.json" } } }]) {
    install(value);
    assert.equal(claudeWakeInstalled("/work/app"), false, JSON.stringify(value));
  }
  stopIn("/work/app/.claude/settings.json");
  for (const cwd of ["/work/app", "/work/app/src/deep", "/work/app/src/.."]) assert.equal(claudeWakeInstalled(cwd), true, cwd);
  for (const cwd of ["/work", "/work/app2", "/"]) assert.equal(claudeWakeInstalled(cwd), false, cwd);
  stopIn(join(dir, "home", ".claude", "settings.json"));
  for (const cwd of ["/work/app", "/", dir]) assert.equal(claudeWakeInstalled(cwd), true, cwd);
});
