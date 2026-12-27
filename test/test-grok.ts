// CCT grok acceptance — runtime detection, identity, delivery hooks, monitor, installer.
//
// Everything runs on a private broker (probed port, temp CCT_DIR, temp HOME): it never
// touches ~/.cct, ~/.grok, ~/.claude* or the default broker port.
//
//   1. detection + identity: a fake host process named "grok" runs the real server.ts over
//      MCP stdio (AI_AGENT=os is set to prove the nearest ancestor wins). Peer is runtime
//      "grok", session_key grok:<GROK_SESSION_ID>, pidmap grok_<pid>_<start> only.
//   2. stability: same GROK_SESSION_ID => same peer id after stop/start and in a new process.
//   3. precedence/regression: host named "os" => os; host named "claude" => claude.
//   4. delivery: real DM => flag; hook-grok.sh run as a child of the host (so $PPID is the
//      grok pid): nudge once per state, Stop gate once per turn, silent after a read.
//   5. hook-grok.sh / hook.sh edge cases, 6. monitor-grok.sh, 7. installer.
//
// Usage: tsx test/test-grok.ts

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TSX_LOADER = path.join(REPO, "node_modules/tsx/dist/loader.mjs");
const TSX_CLI = createRequire(import.meta.url).resolve("tsx/cli");
const HOOK_GROK = path.join(REPO, "hook-grok.sh");
const MONITOR = path.join(REPO, "monitor-grok.sh");
const STATUSLINE = path.join(REPO, "statusline-grok.sh");
const HOOK_CLAUDE = path.join(REPO, "hook.sh");

let PASSED = 0;
let FAILED = 0;
function check(desc: string, cond: boolean, extra = ""): void {
  if (cond) { console.log(`  PASS: ${desc}`); PASSED++; }
  else { console.log(`  FAIL: ${desc}${extra ? ` — ${extra}` : ""}`); FAILED++; }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor<T>(desc: string, fn: () => T | Promise<T>, timeoutMs = 8000): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { const v = await fn(); if (v) return v; } catch {}
    await sleep(100);
  }
  check(`${desc} (timeout ${timeoutMs}ms)`, false);
  return null;
}
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

// ---------- fake host ----------

class Host {
  proc: ChildProcess;
  pid: number;
  private seq = 0;
  private waiting = new Map<number, (v: any) => void>();
  constructor(env: Record<string, string>) {
    this.proc = spawn(process.execPath, [path.join(REPO, "test/fixtures/grok/host.mjs")], { env, stdio: ["pipe", "pipe", "inherit"] });
    this.pid = this.proc.pid!;
    let buf = "";
    this.proc.stdout!.setEncoding("utf-8");
    this.proc.stdout!.on("data", (d: string) => {
      buf += d;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        try { const msg = JSON.parse(line); this.waiting.get(msg.id)?.(msg); this.waiting.delete(msg.id); } catch {}
      }
    });
  }
  req(cmd: Record<string, unknown>, timeoutMs = 30000): Promise<any> {
    const id = ++this.seq;
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.waiting.delete(id); resolve({ ok: false, error: `timeout: ${JSON.stringify(cmd).slice(0, 80)}` }); }, timeoutMs);
      this.waiting.set(id, (msg) => { clearTimeout(t); resolve(msg); });
      this.proc.stdin!.write(JSON.stringify({ id, ...cmd }) + "\n");
    });
  }
  private closed = false;
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try { await this.req({ cmd: "stop" }, 8000); } catch {}
    try { this.proc.stdin!.end(); } catch {}
    await new Promise((r) => { this.proc.once("exit", r); setTimeout(r, 3000); });
    try { this.proc.kill("SIGKILL"); } catch {}
  }
}

// ---------- main ----------

const WORK = mkdtempSync(path.join(tmpdir(), "cct-grok-test."));
const CCT_DIR = path.join(WORK, "cct");
const HOME = path.join(WORK, "home");
const PROJECT_RAW = path.join(WORK, "project");
for (const d of [CCT_DIR, HOME, PROJECT_RAW]) mkdirSync(d, { recursive: true });
const PROJECT = realpathSync(PROJECT_RAW); // macOS: /var -> /private/var; the server reports process.cwd()
chmodSync(CCT_DIR, 0o700);
const hosts: Host[] = [];
let broker: ChildProcess | null = null;

async function teardown(): Promise<void> {
  for (const h of hosts) await h.close();
  try { broker?.kill("SIGTERM"); } catch {}
  await sleep(300);
  rmSync(WORK, { recursive: true, force: true });
}

async function main(): Promise<void> {
  const port = await freePort();
  if (port === 7888) throw new Error("refusing to use the live broker port");
  const brokerUrl = `http://127.0.0.1:${port}`;
  console.log(`\n=== Private broker on :${port} (CCT_DIR=${CCT_DIR}) ===`);

  broker = spawn(process.execPath, ["--import", TSX_LOADER, path.join(REPO, "broker.ts")], {
    env: { PATH: process.env.PATH ?? "", HOME, CCT_PORT: String(port), CCT_HOST: "127.0.0.1", CCT_DIR, CCT_TOKEN: "", CCT_BROKER: brokerUrl },
    stdio: ["ignore", "inherit", "inherit"],
  });
  await waitFor("broker health", async () => (await fetch(`${brokerUrl}/health`)).ok, 10000);

  const post = async (p: string, body: Record<string, unknown>) =>
    (await (await fetch(`${brokerUrl}${p}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json()) as { ok: boolean; data?: any; error?: string };
  const sql = (query: string, ...params: (string | number | null)[]): Record<string, any>[] => {
    const db = new DatabaseSync(path.join(CCT_DIR, "cct.db"));
    try { return db.prepare(query).all(...params) as Record<string, any>[]; } finally { db.close(); }
  };
  const peerByKey = (key: string) => sql("SELECT * FROM peers WHERE session_key = ? ORDER BY registered_at DESC", key)[0];
  const flagCount = (id: string): number => {
    try { return parseInt(readFileSync(path.join(CCT_DIR, "flags", `${id}.unread`), "utf8").split("|")[0], 10); } catch { return -1; }
  };
  const baseEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
    PATH: process.env.PATH ?? "", HOME, CCT_REPO: REPO, CCT_DIR, CCT_PORT: String(port), CCT_BROKER: brokerUrl, CCT_TOKEN: "", ...extra,
  });
  const newHost = (title: string, extra: Record<string, string> = {}): Host => {
    const h = new Host(baseEnv({ FAKE_HOST_TITLE: title, ...extra }));
    hosts.push(h);
    return h;
  };
  const startServer = (h: Host, env: Record<string, string>, unset: string[] = []) =>
    h.req({ cmd: "start", cwd: PROJECT, env, unset });

  // ---- 1. detection + identity ----
  console.log("\n=== 1. detection + identity (host named grok, AI_AGENT=os present) ===");
  const SID_A = "01a1d13d-aaaa-7942-ab46-884c03d25828";
  const hostA = newHost("grok");
  const startA = await startServer(hostA, { GROK_SESSION_ID: SID_A, AI_AGENT: "os" });
  check("MCP server starts under the fake grok host", startA.ok === true, startA.error);
  const rowA = peerByKey(`grok:${SID_A}`);
  check("peer registered with session_key grok:<GROK_SESSION_ID>", !!rowA, JSON.stringify(sql("SELECT runtime,session_key FROM peers")));
  check("runtime is grok even though AI_AGENT=os", rowA?.runtime === "grok", `runtime=${rowA?.runtime}`);
  check("name is grok-XXXX", /^grok-[a-z0-9]{4}$/.test(rowA?.name ?? ""), `name=${rowA?.name}`);
  check("host_pid is the grok process, cwd is the project", rowA?.host_pid === hostA.pid && rowA?.cwd === PROJECT, `host_pid=${rowA?.host_pid} want ${hostA.pid}`);
  const pidmaps = existsSync(path.join(CCT_DIR, "pidmaps")) ? (await import("node:fs")).readdirSync(path.join(CCT_DIR, "pidmaps")) : [];
  const grokMap = pidmaps.find((f) => f.startsWith(`grok_${hostA.pid}_`));
  check("pidmap grok_<pid>_<start> written", !!grokMap, pidmaps.join(","));
  check("no plain <pid>_<start> pidmap (Claude hook.sh cannot match)", !pidmaps.some((f) => f.startsWith(`${hostA.pid}_`)));
  check("pidmap content is id|name|<grok session id>", grokMap ? readFileSync(path.join(CCT_DIR, "pidmaps", grokMap), "utf8") === `${rowA?.id}|${rowA?.name}|${SID_A}` : false);
  const ansi = (t: string) => t.replace(/\x1b\[[0-9;]*m/g, "");
  const slRun = (dir: string, payload: string) => spawnSync("bash", [STATUSLINE], { env: { PATH: process.env.PATH ?? "", CCT_DIR: dir }, input: payload, encoding: "utf8" }).stdout;
  const slReal = ansi(slRun(CCT_DIR, JSON.stringify({ session_id: SID_A, cwd: "/x" })));
  check("status line finds the real server's peer from grok's session_id", slReal.includes(rowA?.name) && slReal.includes("wake off"), slReal);
  check("unread flag exists", flagCount(rowA?.id) === 0);
  check("server instructions carry the grok delivery contract",
    startA.instructions.includes("MESSAGE DELIVERY (grok)") && startA.instructions.includes(`monitor-grok.sh" ${rowA?.id}`), startA.instructions.slice(0, 200));
  const who = await hostA.req({ cmd: "call", name: "cct_whoami" });
  check("cct_whoami reports runtime grok and the session id",
    who.text?.includes("Runtime: grok") && who.text.includes(`grok session ID: ${SID_A}`) && who.text.includes("monitor-grok.sh"), who.text);
  const cliWho = await hostA.req({ cmd: "run", argv: [process.execPath, TSX_CLI, path.join(REPO, "cli.ts"), "whoami"], env: baseEnv() });
  check("`cct whoami` finds the grok pidmap by ancestry", cliWho.stdout?.includes(rowA?.id), `${cliWho.stdout} ${cliWho.stderr}`);

  // ---- 2. identity stability ----
  console.log("\n=== 2. identity stability ===");
  await hostA.req({ cmd: "stop" });
  await waitFor("peer unregistered on stop", () => peerByKey(`grok:${SID_A}`)?.status !== "active", 6000);
  const restart = await startServer(hostA, { GROK_SESSION_ID: SID_A, AI_AGENT: "os" });
  check("MCP respawn in the same process", restart.ok === true, restart.error);
  check("same GROK_SESSION_ID => same peer id after respawn", peerByKey(`grok:${SID_A}`)?.id === rowA?.id);
  await hostA.close();
  await waitFor("peer unregistered", () => peerByKey(`grok:${SID_A}`)?.status !== "active", 6000);
  const hostA2 = newHost("grok");
  await startServer(hostA2, { GROK_SESSION_ID: SID_A, AI_AGENT: "os" });
  const rowA2 = peerByKey(`grok:${SID_A}`);
  check("`grok -r` in a new process revives the same peer", rowA2?.id === rowA?.id && rowA2?.status === "active", `${rowA2?.id} vs ${rowA?.id}`);
  check("same peer name after revive", rowA2?.name === rowA?.name);
  await hostA2.close();
  await waitFor("peer unregistered", () => peerByKey(`grok:${SID_A}`)?.status !== "active", 6000);
  const SID_B = "01a1d13d-bbbb-7942-ab46-884c03d25828";
  const hostB = newHost("grok");
  await startServer(hostB, { GROK_SESSION_ID: SID_B });
  const rowB = peerByKey(`grok:${SID_B}`);
  check("a different session id is a different peer", !!rowB && rowB.id !== rowA?.id);
  const hostC = newHost("grok", { CCT_RUNTIME: "grok" });
  await startServer(hostC, {}, ["GROK_SESSION_ID"]);
  const rowC = sql("SELECT * FROM peers WHERE host_pid = ?", hostC.pid)[0];
  check("explicit CCT_RUNTIME=grok without a session id falls back to grok-host:<pid>_<start>",
    rowC?.runtime === "grok" && String(rowC?.session_key).startsWith(`grok-host:${hostC.pid}_`), JSON.stringify(rowC));
  await hostC.close();
  await hostB.close();

  // ---- 3. precedence + regression ----
  console.log("\n=== 3. precedence / regression ===");
  const hostOs = newHost("os");
  await startServer(hostOs, { GROK_SESSION_ID: "01a1d13d-cccc-7942-ab46-884c03d25828", AI_AGENT: "os" });
  check("os process nearer than grok env => runtime os", sql("SELECT runtime FROM peers WHERE host_pid = ?", hostOs.pid)[0]?.runtime === "os");
  await hostOs.close();
  const hostCl = newHost("claude");
  const SID_CL = "claude-session-test-1";
  await startServer(hostCl, { CLAUDE_CODE_SESSION_ID: SID_CL });
  const rowCl = sql("SELECT * FROM peers WHERE session_key = ?", SID_CL)[0];
  check("claude host without grok env => runtime claude, dirname-based name, session key unchanged",
    rowCl?.runtime === "claude" && String(rowCl?.name).startsWith(`${path.basename(PROJECT)}-`), JSON.stringify(rowCl));
  await hostCl.close();

  // ---- 4. delivery through the real server + hook ----
  console.log("\n=== 4. delivery (DM -> flag -> hook -> read) ===");
  const hostD = newHost("grok");
  await startServer(hostD, { GROK_SESSION_ID: SID_A });
  const peerId = peerByKey(`grok:${SID_A}`).id as string;
  const hookRun = (event: string, input: Record<string, unknown>) =>
    hostD.req({ cmd: "run", argv: ["bash", HOOK_GROK], env: { CCT_DIR, GROK_HOOK_EVENT: event }, input: JSON.stringify(input) });
  const preInput = (toolName: string) => ({ hookEventName: "pre_tool_use", sessionId: SID_A, toolName, toolInput: {}, toolInputTruncated: false });
  const stopInput = (reason: string, active: boolean) => ({ hookEventName: "stop", sessionId: SID_A, reason, stopHookActive: active, lastAssistantMessage: "done" });

  const reminder = await hookRun("pre_tool_use", preInput("run_terminal_command"));
  let reminderJson: any = null;
  try { reminderJson = JSON.parse(reminder.stdout); } catch {}
  const reminderText: string = reminderJson?.hookSpecificOutput?.additionalContext ?? "";
  check("no monitor running: first tool call gets a one-time reminder naming the script and the peer",
    reminderText.includes("monitor-grok.sh") && reminderText.includes(peerId) && !reminderText.includes("unread"), reminder.stdout);
  check("the reminder is not repeated for this grok process", (await hookRun("pre_tool_use", preInput("run_terminal_command"))).stdout === "");
  const hbFile = path.join(CCT_DIR, "flags", `${peerId}.grok-monitor`);
  writeFileSync(hbFile, String(Math.floor(Date.now() / 1000)));
  const slLive = ansi(slRun(CCT_DIR, JSON.stringify({ session_id: SID_A })));
  check("status line: fresh monitor heartbeat => wake on, no unread marker", slLive.includes("wake on") && !slLive.includes("✉"), slLive);
  const sent = await post("/message/send-cli", { to_peer_id: peerId, body: "hello grok" });
  check("DM accepted by broker", sent.ok === true, sent.error);
  await waitFor("unread flag becomes 1", () => flagCount(peerId) === 1, 8000);
  const slUnread = ansi(slRun(CCT_DIR, JSON.stringify({ session_id: SID_A })));
  check("status line shows the unread DM as soon as the flag is set", slUnread.includes("✉ DM(1)") && slUnread.includes("wake on"), slUnread);
  writeFileSync(hbFile, String(Math.floor(Date.now() / 1000)));
  const nudge1 = await hookRun("pre_tool_use", preInput("run_terminal_command"));
  let nudge1Json: any = null;
  try { nudge1Json = JSON.parse(nudge1.stdout); } catch {}
  check("pre_tool_use: one non-blocking nudge with additionalContext",
    nudge1Json?.hookSpecificOutput?.hookEventName === "PreToolUse" && /1 unread/.test(nudge1Json?.hookSpecificOutput?.additionalContext ?? "") && nudge1Json?.decision === undefined, nudge1.stdout);
  check("same unread state: no second nudge", (await hookRun("pre_tool_use", preInput("run_terminal_command"))).stdout === "");
  const stop1 = await hookRun("stop", stopInput("end_turn", false));
  check("stop: holds the turn end once", JSON.parse(stop1.stdout || "{}").decision === "block", stop1.stdout);
  check("stop: continuation round (stopHookActive) is not held", (await hookRun("stop", stopInput("end_turn", true))).stdout === "");
  check("stop: session-end fire (reason shutdown) is not held", (await hookRun("stop", stopInput("shutdown", false))).stdout === "");
  check("CCT tool calls are never nudged", (await hookRun("pre_tool_use", preInput("cct__cct_check_messages"))).stdout === "");
  const read = await hostD.req({ cmd: "call", name: "cct_check_messages" });
  check("cct_check_messages returns the DM body", read.text?.includes("hello grok"), read.text);
  await waitFor("flag cleared after the read", () => flagCount(peerId) === 0, 8000);
  check("after the read: silent, nudge marker cleared",
    (await hookRun("pre_tool_use", preInput("run_terminal_command"))).stdout === "" && !existsSync(path.join(CCT_DIR, "flags", `${peerId}.grok-nudged`)));
  await sleep(3500); // several poll cycles while the first batch still awaits its deferred ack
  check("the already-read batch is not re-announced by the poller", flagCount(peerId) === 0, `flag=${flagCount(peerId)}`);
  await post("/message/send-cli", { to_peer_id: peerId, body: "second" });
  await waitFor("a message that arrives after a read raises the flag to exactly 1", () => flagCount(peerId) === 1, 8000);
  check("a new message nudges again", /1 unread/.test((await hookRun("pre_tool_use", preInput("run_terminal_command"))).stdout));
  await hostD.close();
  await waitFor("peer unregistered", () => peerByKey(`grok:${SID_A}`)?.status !== "active", 6000);
  check("monitor heartbeat and hook markers removed on a clean exit", !existsSync(hbFile) && !existsSync(path.join(CCT_DIR, "flags", `${peerId}.grok-monitor-asked`)) && !existsSync(path.join(CCT_DIR, "flags", `${peerId}.grok-nudged`)));
  check("unread flag and pidmap removed when the host exits",
    !existsSync(path.join(CCT_DIR, "flags", `${peerId}.unread`)) && !existsSync(path.join(CCT_DIR, "pidmaps", `grok_${hostD.pid}_x`)) &&
    !(await import("node:fs")).readdirSync(path.join(CCT_DIR, "pidmaps")).some((f) => f.startsWith(`grok_${hostD.pid}_`)));

  // ---- 5. hook edge cases (hook is a child of this process, so $PPID = our pid) ----
  console.log("\n=== 5. hook-grok.sh / hook.sh edge cases ===");
  const U = path.join(WORK, "unit");
  mkdirSync(path.join(U, "pidmaps"), { recursive: true });
  mkdirSync(path.join(U, "flags"), { recursive: true });
  writeFileSync(path.join(U, "pidmaps", `grok_${process.pid}_x`), "peerU|name-u");
  const flagU = (raw: string) => writeFileSync(path.join(U, "flags", "peerU.unread"), raw);
  const hook = (script: string, env: Record<string, string>, input: string) =>
    spawnSync("bash", [script], { env: { PATH: process.env.PATH ?? "", CCT_DIR: U, ...env }, input, encoding: "utf8" }).stdout;
  const pre = JSON.stringify(preInput("run_terminal_command"));

  flagU(`1|DM:1|${Date.now()}`);
  check("fresh flag nudges", /1 unread/.test(hook(HOOK_GROK, { GROK_HOOK_EVENT: "pre_tool_use" }, pre)));
  flagU(`2|DM:2|${Date.now()}`);
  check("changed count nudges again", /2 unread/.test(hook(HOOK_GROK, { GROK_HOOK_EVENT: "pre_tool_use" }, pre)));
  flagU(`0||${Date.now()}`);
  check("zero count is silent", hook(HOOK_GROK, { GROK_HOOK_EVENT: "pre_tool_use" }, pre) === "" && !existsSync(path.join(U, "flags", "peerU.grok-nudged")));
  flagU(`1|DM:1|${Date.now() - 60000}`);
  check("stale flag (MCP gone) is silent", hook(HOOK_GROK, { GROK_HOOK_EVENT: "pre_tool_use" }, pre) === "");
  flagU(`1|po"ol\\x:1|${Date.now()}`);
  let weird: any = null;
  try { weird = JSON.parse(hook(HOOK_GROK, { GROK_HOOK_EVENT: "pre_tool_use" }, pre)); } catch {}
  check("quotes/backslashes in a pool name still yield valid JSON", !!weird?.hookSpecificOutput?.additionalContext);
  flagU(`1|DM:1|${Date.now()}`);
  check("other events are ignored", hook(HOOK_GROK, { GROK_HOOK_EVENT: "post_tool_use" }, pre) === "" && hook(HOOK_GROK, {}, pre) === "");
  check("garbage stdin does not crash or print", hook(HOOK_GROK, { GROK_HOOK_EVENT: "stop" }, "not json") === "");
  const trapStop = JSON.stringify({ hookEventName: "stop", sessionId: "s", reason: "end_turn", stopHookActive: false, lastAssistantMessage: 'quoted "stopHookActive":true text' });
  check("stop: text inside lastAssistantMessage cannot suppress the gate", JSON.parse(hook(HOOK_GROK, { GROK_HOOK_EVENT: "stop" }, trapStop) || "{}").decision === "block");
  const trapStop2 = JSON.stringify({ hookEventName: "stop", sessionId: "s", reason: "shutdown", stopHookActive: false, lastAssistantMessage: 'quoted "reason":"end_turn" text' });
  check("stop: text inside lastAssistantMessage cannot fake end_turn", hook(HOOK_GROK, { GROK_HOOK_EVENT: "stop" }, trapStop2) === "");
  check("no pidmap for this pid => silent", spawnSync("bash", [HOOK_GROK], { env: { PATH: process.env.PATH ?? "", CCT_DIR: path.join(WORK, "empty"), GROK_HOOK_EVENT: "pre_tool_use" }, input: pre, encoding: "utf8" }).stdout === "");

  const U2 = path.join(WORK, "unit2");
  mkdirSync(path.join(U2, "pidmaps"), { recursive: true });
  mkdirSync(path.join(U2, "flags"), { recursive: true });
  writeFileSync(path.join(U2, "pidmaps", `${process.pid}_x`), "peerV|name-v");
  writeFileSync(path.join(U2, "flags", "peerV.unread"), `1|DM:1|${Date.now()}`);
  const claudeIn = JSON.stringify({ tool_name: "search_tool" });
  const blocked = spawnSync("bash", [HOOK_CLAUDE], { env: { PATH: process.env.PATH ?? "", CCT_DIR: U2 }, input: claudeIn, encoding: "utf8" }).stdout;
  check("sanity: Claude hook.sh blocks when a plain pidmap matches", blocked.includes('"decision":"block"'), blocked);
  const guarded = spawnSync("bash", [HOOK_CLAUDE], { env: { PATH: process.env.PATH ?? "", CCT_DIR: U2, GROK_HOOK_EVENT: "pre_tool_use" }, input: claudeIn, encoding: "utf8" }).stdout;
  check("hook.sh is inert under grok (GROK_HOOK_EVENT set)", guarded === "", guarded);

  // reminder + status-line unit cases
  const U4 = path.join(WORK, "unit4");
  mkdirSync(path.join(U4, "pidmaps"), { recursive: true });
  mkdirSync(path.join(U4, "flags"), { recursive: true });
  writeFileSync(path.join(U4, "pidmaps", `grok_${process.pid}_x`), "peerR|name-r|SESS-R");
  const hookR = () => hook(HOOK_GROK, { GROK_HOOK_EVENT: "pre_tool_use", CCT_DIR: U4 }, pre);
  check("reminder fires on the first call", hookR().includes("monitor-grok.sh"));
  check("reminder does not repeat", hookR() === "");
  writeFileSync(path.join(U4, "pidmaps", `grok_${process.pid}_y`), "peerR|name-r|SESS-R");
  (await import("node:fs")).rmSync(path.join(U4, "pidmaps", `grok_${process.pid}_x`));
  check("a new grok process for the same peer (resume) is reminded again", hookR().includes("monitor-grok.sh"));
  writeFileSync(path.join(U4, "flags", "peerR.grok-monitor"), String(Math.floor(Date.now() / 1000) - 30));
  writeFileSync(path.join(U4, "pidmaps", `grok_${process.pid}_z`), "peerR|name-r|SESS-R");
  (await import("node:fs")).rmSync(path.join(U4, "pidmaps", `grok_${process.pid}_y`));
  check("a stale heartbeat counts as no monitor", hookR().includes("monitor-grok.sh"));
  writeFileSync(path.join(U4, "flags", "peerR.grok-monitor"), String(Math.floor(Date.now() / 1000)));
  writeFileSync(path.join(U4, "pidmaps", `grok_${process.pid}_w`), "peerR|name-r|SESS-R");
  (await import("node:fs")).rmSync(path.join(U4, "pidmaps", `grok_${process.pid}_z`));
  check("a live monitor suppresses the reminder", hookR() === "");
  check("the reminder is only for pre_tool_use, not for stop", hook(HOOK_GROK, { GROK_HOOK_EVENT: "stop", CCT_DIR: U4 }, JSON.stringify({ reason: "end_turn", stopHookActive: false })) === "");

  const nowS = Math.floor(Date.now() / 1000);
  writeFileSync(path.join(U4, "pidmaps", "grok_4242_q"), "peerS|grok-test|SESS-S");
  writeFileSync(path.join(U4, "flags", "peerS.unread"), `3|DM:1,feature:2|${Date.now()}`);
  writeFileSync(path.join(U4, "flags", "peerS.grok-monitor"), String(nowS));
  const sl1 = ansi(slRun(U4, JSON.stringify({ session_id: "SESS-S", cwd: "/x" })));
  check("status line: name, unread tokens per source, wake on", sl1.trim() === "CCT grok-test · ✉ DM(1) @feature(2) · wake on", JSON.stringify(sl1));
  check("status line: pretty-printed payload works", ansi(slRun(U4, '{\n  "session_id": "SESS-S",\n  "cwd": "/x"\n}')).includes("grok-test"));
  writeFileSync(path.join(U4, "flags", "peerS.grok-monitor"), String(nowS - 60));
  check("status line: stale heartbeat => wake off", ansi(slRun(U4, JSON.stringify({ session_id: "SESS-S" }))).includes("wake off"));
  writeFileSync(path.join(U4, "flags", "peerS.unread"), `3|DM:3|${Date.now() - 60000}`);
  check("status line: stale unread flag shows no ✉", !ansi(slRun(U4, JSON.stringify({ session_id: "SESS-S" }))).includes("✉"));
  writeFileSync(path.join(U4, "flags", "peerS.unread"), `0||${Date.now()}`);
  check("status line: nothing unread shows no ✉", !ansi(slRun(U4, JSON.stringify({ session_id: "SESS-S" }))).includes("✉"));
  check("status line: unknown session prints nothing", slRun(U4, JSON.stringify({ session_id: "SESS-NOPE" })) === "");
  check("status line: garbage / hostile session id prints nothing", slRun(U4, "garbage") === "" && slRun(U4, '{"session_id":"../../x"}') === "");

  // ---- 6. monitor ----
  console.log("\n=== 6. monitor-grok.sh ===");
  const U3 = path.join(WORK, "monitor");
  mkdirSync(path.join(U3, "flags"), { recursive: true });
  const flagM = (raw: string) => writeFileSync(path.join(U3, "flags", "peerM.unread"), raw);
  check("usage error without a peer id", spawnSync("bash", [MONITOR], { encoding: "utf8" }).status === 2);
  check("rejects a path-like peer id", spawnSync("bash", [MONITOR, "../x"], { encoding: "utf8" }).status === 2);
  flagM(`0||${Date.now()}`);
  const mon = spawn("bash", [MONITOR, "peerM"], { env: { PATH: process.env.PATH ?? "", CCT_DIR: U3 }, stdio: ["ignore", "pipe", "inherit"] });
  const lines: string[] = [];
  mon.stdout!.setEncoding("utf-8");
  mon.stdout!.on("data", (d: string) => lines.push(...d.split("\n").filter(Boolean)));
  await sleep(2500);
  check("quiet while nothing is unread", lines.length === 0, lines.join("|"));
  flagM(`1|DM:1|${Date.now()}`);
  await waitFor("monitor prints one line for the first unread state", () => lines.length === 1, 8000);
  check("line names the count and the tool to call", /1 unread/.test(lines[0] ?? "") && /cct_check_messages/.test(lines[0] ?? ""), lines[0]);
  for (let i = 0; i < 4; i++) { flagM(`1|DM:1|${Date.now()}`); await sleep(1000); }
  check("same state with a fresh timestamp does not repeat", lines.length === 1, lines.join("|"));
  flagM(`2|DM:2|${Date.now()}`);
  await waitFor("a changed state prints again", () => lines.length === 2, 8000);
  flagM(`0||${Date.now()}`);
  await sleep(1500);
  flagM(`1|DM:1|${Date.now()}`);
  await waitFor("a new unread after a read prints again", () => lines.length === 3, 8000);
  const monHb = path.join(U3, "flags", "peerM.grok-monitor");
  const hbAge = Math.floor(Date.now() / 1000) - parseInt(readFileSync(monHb, "utf8"), 10);
  check("monitor keeps a fresh heartbeat while running", hbAge >= 0 && hbAge <= 3, `age=${hbAge}s`);
  mon.kill("SIGTERM");
  await sleep(800);
  check("monitor removes its heartbeat when it exits", !existsSync(monHb));

  // ---- 7. installer (temp HOME + GROK_HOME; --grok only) ----
  console.log("\n=== 7. installer ===");
  const H = path.join(WORK, "inst");
  const GH = path.join(H, ".grok");
  mkdirSync(GH, { recursive: true });
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, [TSX_CLI, path.join(REPO, "cli.ts"), ...args, "--grok"], { env: { PATH: process.env.PATH ?? "", HOME: H, GROK_HOME: GH }, encoding: "utf8" });
  const hooksFile = path.join(GH, "hooks", "cct.json");
  const tomlFile = path.join(GH, "config.toml");

  writeFileSync(path.join(H, ".claude.json"), JSON.stringify({ mcpServers: { cct: { type: "stdio", command: "npx", args: ["tsx", "/x/server.ts"] } } }));
  const i1 = cli("install");
  check("install succeeds and reports paths inside the temp GROK_HOME", i1.status === 0 && i1.stdout.includes(hooksFile), i1.stdout + i1.stderr);
  const hooksJson = JSON.parse(readFileSync(hooksFile, "utf8"));
  const cmds = [hooksJson.hooks?.PreToolUse?.[0]?.hooks?.[0], hooksJson.hooks?.Stop?.[0]?.hooks?.[0]];
  check("PreToolUse and Stop run hook-grok.sh with a short timeout", cmds.every((c) => c?.type === "command" && c.command.includes("hook-grok.sh") && c.timeout === 3), JSON.stringify(cmds));
  const tomlA = readFileSync(tomlFile, "utf8");
  check("existing ~/.claude.json cct entry => no MCP entry in config.toml", !tomlA.includes("[mcp_servers.cct]"));
  check("status line section added for CCT", tomlA.includes("[ui.status_line]") && tomlA.includes('type = "command"') && tomlA.includes("statusline-grok.sh") && tomlA.includes("refresh_interval = 2"), tomlA);
  const before = readFileSync(hooksFile, "utf8");
  cli("install");
  check("install is idempotent", readFileSync(hooksFile, "utf8") === before && (readFileSync(tomlFile, "utf8").match(/\[ui\.status_line\]/g) ?? []).length === 1);
  cli("uninstall");
  check("uninstall removes the CCT status line section", !readFileSync(tomlFile, "utf8").includes("status_line"));
  check("uninstall removes the hooks file", !existsSync(hooksFile));
  check("uninstall leaves ~/.claude.json alone", JSON.parse(readFileSync(path.join(H, ".claude.json"), "utf8")).mcpServers.cct.args[1] === "/x/server.ts");

  rmSync(path.join(H, ".claude.json"));
  writeFileSync(tomlFile, '[ui]\nyolo = false\n\n[mcp_servers.playwright]\ncommand = "npx"\n');
  cli("install");
  let toml = readFileSync(tomlFile, "utf8");
  check("without a Claude entry, config.toml gets [mcp_servers.cct] with CCT_RUNTIME=grok", toml.includes("[mcp_servers.cct]") && toml.includes('CCT_RUNTIME = "grok"') && toml.includes("server.ts"));
  check("other config.toml sections survive install", toml.includes("[ui]") && toml.includes("[mcp_servers.playwright]"));
  cli("install");
  check("reinstall does not duplicate the MCP section", (readFileSync(tomlFile, "utf8").match(/\[mcp_servers\.cct\]/g) ?? []).length === 1);
  cli("uninstall");
  toml = readFileSync(tomlFile, "utf8");
  check("uninstall removes only our MCP section", !toml.includes("[mcp_servers.cct]") && toml.includes("[ui]") && toml.includes("[mcp_servers.playwright]"), toml);
  check("a stray [ui] key and the other MCP server survive both cycles", toml.includes("yolo = false") && toml.includes('command = "npx"'), toml);

  writeFileSync(tomlFile, '[ui.status_line]\ntype = "command"\ncommand = "~/my-own-row.sh"\n');
  const i3 = cli("install");
  check("an existing status line is never replaced or duplicated", (readFileSync(tomlFile, "utf8").match(/status_line/g) ?? []).length === 1 && readFileSync(tomlFile, "utf8").includes("my-own-row.sh") && i3.stdout.includes("Left the existing status line"), i3.stdout);
  cli("uninstall");
  check("uninstall keeps a status line that is not ours", readFileSync(tomlFile, "utf8").includes("my-own-row.sh"));

  mkdirSync(path.dirname(hooksFile), { recursive: true });
  writeFileSync(hooksFile, "{}");
  cli("uninstall");
  check("uninstall leaves a hooks file that is not ours", existsSync(hooksFile));
  mkdirSync(path.join(GH, "plugins"), { recursive: true });
  writeFileSync(path.join(GH, "plugins", "cct.js"), 'export { default } from "file:///x/grok-plugin.ts";\n');
  cli("uninstall");
  check("uninstall removes the legacy plugin stub", !existsSync(path.join(GH, "plugins", "cct.js")));
}

try {
  await main();
} catch (e) {
  console.log(`  FAIL: unexpected error — ${(e as Error).stack ?? e}`);
  FAILED++;
} finally {
  await teardown();
}
console.log(`\ngrok: ${PASSED} passed, ${FAILED} failed`);
process.exit(FAILED > 0 ? 1 : 0);
