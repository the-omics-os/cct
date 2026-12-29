// The tool hooks run before every tool call: median under 10 ms (GitHub: 20 ms), start of bash included, whatever
// the size of the call.
// Each measured run first has to do its job. On a busy computer the numbers say nothing, then the file is skipped.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { check, finish, skip } from "../harness/check.ts";
import { REPO } from "../harness/env.ts";
import { SessionFiles } from "./wake-files.ts";

const dir = process.env.CCT_DIR!, me = process.pid;
const env = { PATH: process.env.PATH!, HOME: process.env.HOME!, CCT_DIR: dir };
const files = new SessionFiles(dir, "claude", me), chat = new SessionFiles(dir, "codex", "chat-1"), grok = new SessionFiles(dir, "grok", me);
for (let i = 1; i <= 40; i++) new SessionFiles(dir, "claude", 4_000_000 + i).publish();   // Other sessions of this computer.
for (const one of [files, chat]) one.publish();

const RUNS = 60;
// The shared computers of GitHub need several times as long as a normal one.
const LIMIT = process.env.CI ? 20 : 10;
/** Median in ms of a program, and how often it printed something. */
function measure(argv: string[], input = "", more: Record<string, string> = {}, before = (_i: number) => {}): { ms: number; spoke: number } {
  const times: number[] = [];
  let spoke = 0;
  for (let i = 0; i < RUNS; i++) {
    before(i);
    // Node's spawnSync sometimes forgets to close a long input (1 of 5,000 on macOS, with any script): do not wait for ever.
    const began = performance.now(), { stdout } = spawnSync("/bin/bash", argv, { input, env: { ...env, ...more }, timeout: 2_000 });
    times.push(performance.now() - began);
    if (stdout.length) spoke++;
  }
  return { ms: times.sort((a, b) => a - b)[RUNS >> 1], spoke };
}
const call = (size: number) => JSON.stringify({ session_id: "chat-1", transcript_path: "/t", cwd: "/c", permission_mode: "auto", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "x".repeat(size) } });
const claude = join(REPO, "hook.sh"), codex = join(REPO, "hook-codex.sh");
let id = 0;
const news = (one: SessionFiles) => () => { one.mail = [{ id: ++id }]; one.publish(); };
const cases: [string, number, () => { ms: number; spoke: number }][] = [
  ["Claude, nothing unread, 100 B", 0, () => measure([claude], call(100))],
  ["Claude, refused", RUNS, () => measure([claude], call(100), {}, news(files))],
  ["Claude, unread, 100 KB", 0, () => measure([claude], call(100_000), {}, news(files))],
  ["Codex, nothing unread, 100 KB", 0, () => measure([codex], call(100_000))],
  ["Codex, refused", RUNS, () => measure([codex], call(100), {}, news(chat))],
  ["grok, a note", RUNS, () => (files.end(), measure([join(REPO, "hook-grok.sh")], JSON.stringify({ toolName: "bash" }), { GROK_HOOK_EVENT: "pre_tool_use" }, news(grok)))],
];
const base = () => measure(["-c", ":"]).ms;
for (const [name, speaks, run] of cases) {
  const { ms, spoke } = run(), empty = base();
  check(`${name}: speaks ${speaks} of ${RUNS} times`, spoke === speaks, `${spoke}`);
  const text = `${name}: median ${ms.toFixed(1)} ms, an empty bash ${empty.toFixed(1)} ms`;
  if (ms >= LIMIT && empty > 4) skip(text, "the computer is busy");
  else check(text, ms < LIMIT);
}
finish();
