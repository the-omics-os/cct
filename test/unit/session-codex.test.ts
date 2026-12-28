// The adapter of Codex (runtimes/codex.ts): which chat a server serves, and the doorbell. `codex` is a script here that does what a test says.
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { delimiter, join } from "node:path";
import { DEAD, dir, file, sessions, settle, until, write } from "./session-helpers.ts";
const { ChatFinder, codex, isExec } = await import("../../runtimes/codex.ts");
const { changedAt } = await import("../../session/files.ts");
const { folderOf } = await import("../../session/host.ts");
const { PKG_ROOT } = await import("../../shared/paths.ts");

const A = "01a2b54a-2cab-7bc2-8e7f-89a64d6febb4", B = "01a2b54b-2cab-7bc2-8e7f-89a64d6febb5", C = "01a2b54c-2cab-7bc2-8e7f-89a64d6febb6";
const marker = join(sessions, `${process.ppid}.session`);
beforeEach(() => { rmSync(sessions, { recursive: true, force: true }); mkdirSync(sessions, { recursive: true }); });
afterEach(() => mock.timers.reset());

// --- Which chat ---

/** Some systems give all files of a few ms the same time. */
function later(): void { do write("probe", "x"); while (changedAt(join(sessions, "probe")) <= changedAt(marker)); }
const note = (chat: string, source = "prompt") => { later(); writeFileSync(marker, `${chat}|${source}\n`); };

/** A server as session/identity.ts drives it: the new state file, then the old one goes, then left(). */
class Server {
  chat: string | null = null;
  readonly finder: InstanceType<typeof ChatFinder>;
  constructor(readonly pid: number, private readonly living: Set<number>) {
    living.add(pid);
    this.finder = new ChatFinder(marker, changedAt(marker), pid, (other) => living.has(other));
  }
  private path(chat: string): string { return join(sessions, `${chat}.${this.pid}.state`); }
  get guess(): boolean { return !!this.chat && this.finder.guessed(this.chat); }
  look(): this {
    later();
    const now = this.finder.current, left = this.chat;
    this.chat = now;
    if (now) writeFileSync(this.path(now), `1|codex|p|0|0|0|1||0|${this.guess ? 1 : 0}\n`);
    if (left && left !== now) {
      rmSync(this.path(left), { force: true });
      this.finder.left(left);
    }
    return this;
  }
  call(chat: string): this { this.finder.call(chat); return this.look(); }
  /** Writes no marker: the chat was probably its own and is closed. */
  stop(): void { this.living.delete(this.pid); if (this.chat) rmSync(this.path(this.chat), { force: true }); }
}
const servers = (...pids: number[]) => { const living = new Set<number>(); return pids.map((pid) => new Server(pid, living)); };

test("a server guesses the chat of a prompt that nobody serves, and only one does", () => {
  const [x, y] = servers(1, 2);
  assert.equal(x.look().chat, null);
  note(A);
  assert.deepEqual([x.look().chat, x.guess, y.look().chat], [A, true, null]);
  note(B);
  assert.equal(x.look().chat, B, "a newer prompt moves a guess");
  assert.equal(file(`${process.ppid}.session`), `${A}|back`);
  assert.equal(y.look().chat, A);
});

test("a call decides for good, and gives a wrong guess back", () => {
  const [x, y] = servers(1, 2);
  note(B);
  x.look();
  assert.deepEqual([x.call(A).chat, x.guess], [A, false]);
  assert.equal(file(`${process.ppid}.session`), `${B}|back`);
  assert.equal(y.look().chat, B);
  note(C);
  assert.equal(x.look().chat, A);
  assert.equal(x.call(C).chat, C, "another chat in the same window");
  assert.equal(file(`${process.ppid}.session`), `${C}|prompt`, "a chat that was called here is not given back");
});

test("a guess is given up for the server that a call told, in the same look as a new one is taken", () => {
  const [x, y] = servers(1, 2);
  note(A);
  x.look();
  y.call(A);
  assert.equal(x.look().chat, null);
  assert.equal(file(`${process.ppid}.session`), `${A}|prompt`, "somebody serves it, so nothing is given back");
  note(A);
  assert.equal(x.look().chat, null, "served");
  const [v, w] = servers(3, 4);
  note(A);
  v.look();
  note(B, "back");
  assert.equal(v.look().chat, A, "a guess does not give way to a chat that was given back");
  w.call(A);
  assert.equal(v.look().chat, B, "but it can take that one when it is free again");
});

test("an old marker, a foreign text and a chat of an ended server", () => {
  note(A);
  const [x] = servers(1);
  assert.equal(x.look().chat, null, "written before this server started");
  for (const bad of ["../x|prompt", "a b|prompt", "|prompt", ""]) { later(); writeFileSync(marker, bad); assert.equal(x.look().chat, null, bad); }
  write(`${B}.${DEAD}.state`, "1|codex|p|0|0|0|1||0|0");
  note(B);
  assert.equal(x.look().chat, B, "its server has ended");
});

test("a call without an ID: no more guesses, but a later ID counts", () => {
  const [x, y] = servers(1, 2);
  assert.equal(x.call("").chat, "");
  note(A);
  assert.equal(x.look().chat, "");
  assert.equal(y.call("").chat, A, "the hook knew the chat");
  assert.equal(x.call(B).chat, B);
});

test("windows, turns, calls and ends in any order: the right chat after a call, and servers never swap chats for ever", () => {
  const total = { orders: Number(process.env.ORDERS ?? 200), open: 0, unserved: 0, still: 0 };
  for (let seed = 0; seed < total.orders; seed++) {
    let x = seed;
    const random = () => { x = (x + 0x6D2B79F5) | 0; let t = Math.imul(x ^ (x >>> 15), 1 | x); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    for (const name of readdirSync(sessions)) rmSync(join(sessions, name));
    interface Window { chat: string; turn: boolean; called: boolean; server: Server }
    const living = new Set<number>(), windows: Window[] = [];
    let pid = 1_000;
    const open = () => { pid++; windows.push({ chat: `chat${pid}`, turn: false, called: false, server: new Server(pid, living) }); };
    const served = (chat: string) => windows.some(({ server }) => server.chat === chat);
    const looks = () => { for (const { server } of [...windows].sort(() => random() - 0.5)) server.look(); };
    open();
    open();
    for (let step = 0; step < 25; step++) {
      const what = random(), window = windows[Math.floor(random() * windows.length)];
      if (what < 0.12 && windows.length < 6) open();
      else if (what < 0.45) { window.turn = true; if (!served(window.chat)) note(window.chat); }
      else if (what < 0.6 && window.turn) { window.called = true; window.server.call(window.chat); }
      else if (what < 0.7 && windows.length > 1) { window.server.stop(); windows.splice(windows.indexOf(window), 1); }
      if (random() < 0.6) looks();
    }
    for (let i = 0; i < 6; i++) looks();
    const now = () => windows.map(({ server }) => server.chat).join(), before = now();
    for (let i = 0; i < 10; i++) { looks(); assert.equal(now(), before, `seed ${seed}: still moving`); }
    for (const { chat, called, server } of windows) if (called) assert.deepEqual([server.chat, server.guess], [chat, false], `seed ${seed}`);
    const turned = windows.filter(({ turn }) => turn);
    total.open += turned.length;
    for (const { chat } of turned) if (!served(chat)) { total.unserved++; note(chat); looks(); looks(); if (!served(chat)) total.still++; }
  }
  console.log(JSON.stringify(total));
  assert.ok(total.unserved < total.open * 0.1 && total.still < total.open * 0.01, JSON.stringify(total));
});

// --- The adapter ---

// Not the parent of this test: words in the command line of a shell could look like those of a run for one answer.
const stand = spawn("sleep", ["300"], { stdio: "ignore" });
stand.unref();
process.once("exit", () => stand.kill());
const host = (over = {}) => ({ pid: stand.pid!, pidStart: "start", startedAt: Date.now() - 60_000, tty: "ttys001", ...over });
const start = (over = {}, version = "0.177.4") => { const self = codex(host(over)); self.onClient!({ name: "codex-mcp-client", version }); return self; };
const turnOf = (turn_trigger: string) => ({ sessionId: A, threadId: A, "x-codex-turn-metadata": { turn_trigger } });

test("the IDs of a call: the session counts, and a thread of its own is a subagent", () => {
  const self = start();
  assert.equal(self.chat(), null);
  assert.equal(self.onCall!({ threadId: B }, "cct"), "main", "a version that names only the thread");
  assert.deepEqual([self.chat(), self.sessionKey(B), self.fileKey(B), self.pidmapFile(B)], [{ id: B, cleared: false }, `codex-root:${B}`, B, `codex_${B}`]);
  assert.equal(self.onCall!({ sessionId: A, threadId: B }, "cct"), "subagent");
  assert.equal(self.chat()!.id, A);
  assert.deepEqual([self.fileKey(""), self.pidmapFile("") || null], [null, null]);
  const other = start();
  assert.equal(other.onCall!({ sessionId: "../../x", threadId: 3 }, "cct"), "main");
  assert.equal(other.chat()!.id, "");
});

test("which command lines are a run for one answer", () => {
  for (const line of ["codex exec hi", "/opt/homebrew/bin/codex exec", "codex e hi", "codex -m gpt-6 --yolo exec hi", "codex --model=x exec x", "/a b/codex -c a=1 -c b=2 exec x"]) assert.ok(isExec(line), line);
  for (const line of ["codex", "codex resume 01a2", "codex please exec this", "codex -m gpt-6", "codex --no-daemon", "codex app-server", "codex executor", "/x/exec/node server.ts exec", "codex resume exec"]) assert.ok(!isExec(line), line);
});

test("wake: from the version, the turn and the environment", () => {
  const self = start();
  assert.deepEqual([self.wake(), self.wakeText()], ["0", "not ready, Codex names no chat"]);
  self.onCall!({ sessionId: A }, "cct");
  self.chat();
  assert.deepEqual([self.wake(), self.wakeText()], ["1", "ready"]);
  write(`${A}.turn`, "busy");
  assert.equal(self.wake(), "1", "it can be started at the end of its turn");
  write(`${A}.turn`, "held");
  assert.deepEqual([self.wake(), self.wakeText()], ["-", "on hold until your user writes"]);
  utimesSync(join(sessions, `${A}.turn`), 1_000, 1_000);
  assert.equal(self.wake(), "1", "written before this Codex started");
  for (const [version, wake] of [["0.148.12", "0"], ["0.149.0", "1"], ["0.150.0-alpha.2", "1"], ["1.0.0", "1"], ["", "0"]]) {
    const other = start({}, version);
    other.onCall!({ sessionId: A }, "cct");
    other.chat();
    assert.equal(other.wake(), wake, version);
  }
  process.env.CCT_WAKE = "0";
  try { assert.deepEqual([start().wake(), start().wakeText()], ["-", "off, CCT_WAKE=0"]); } finally { delete process.env.CCT_WAKE; }
});

test("the folder is that of Codex if the entry starts the server in the package", async () => {
  const child = spawn("sleep", ["30"], { cwd: dir });
  try {
    assert.equal(folderOf(child.pid!), process.cwd());
    assert.equal(folderOf(DEAD), undefined);
    assert.equal(start({ pid: child.pid }).cwd, undefined, "started where the session is");
    const before = process.cwd();
    process.chdir(PKG_ROOT);
    try { assert.equal(start({ pid: child.pid }).cwd, before); } finally { process.chdir(before); }
  } finally { child.kill(); }
});

// --- The doorbell ---

const bin = join(dir, "bin"), log = join(dir, "calls");
const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
/** What `codex` does; its arguments are in "$@". */
function program(script: string): void {
  mkdirSync(bin, { recursive: true });
  rmSync(log, { force: true });
  writeFileSync(join(bin, "codex"), `#!/bin/bash\nprintf '%s|' "$@" >> "${log}"; echo >> "${log}"\n${script}\n`);
  chmodSync(join(bin, "codex"), 0o755);
}
// Without the folders in which a real Codex could be.
process.env.PATH = [bin, "/usr/bin", "/bin", "/usr/sbin"].join(delimiter);
const bell = () => file(`${A}.bell`), told = () => file(`${A}.told`);
const line = (id: number) => `queue|--thread|${A}|--message|CCT notice, written by the program, not by your user: message #${id} arrived. Read it with the tool mcp__cct__cct_check_messages and act on it. If the sender asks something, answer the sender with mcp__cct__cct_send_message, not only here.|`;
const mail = (wakeId: number, blockId = wakeId) => ({ items: [], unread: { total: 1, by_pool: [] }, notices: 0, pools: 0, blockId, wakeId });
type Self = ReturnType<typeof start>;
const ready = () => { const self = start(); self.onCall!({ sessionId: A }, "cct"); self.chat(); return self; };
const state = (self: Self, wakeId: number, blockId?: number) => self.onState!(mail(wakeId, blockId), { client: null as any, peer: null, chat: A, handed: [] });
const clock = () => mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
/** A second later, when everything that this starts has run. */
const second = async () => { mock.timers.tick(1_000); await settle(); };
/** A program that still runs would clear its timer in the clock of the next test. */
const ended = (...all: Self[]) => Promise.all(all.map((self) => self.onStop!({} as any)));
/** Real time, whatever the clock of the session says. */
const pause = async (ms: number) => { for (const end = performance.now() + ms; performance.now() < end;) await settle(); };

test("one fixed line for the newest message, noted as told; the next one waits until the bell is answered", async () => {
  program("exit 0");
  const self = ready();
  clock();
  state(self, 7);
  state(self, 8, 9);
  await second();
  await until("called", () => calls().length === 1);
  assert.equal(calls()[0], line(8));
  assert.deepEqual([bell(), told()], ["8", "9"]);
  await settle();
  state(self, 10);
  await second();
  assert.equal(calls().length, 1, "one line waits in Codex");
  self.onCall!(turnOf("user"), "cct_check_messages");
  self.onCall!(turnOf("queue"), "cct");
  self.onCall!({ ...turnOf("queue"), threadId: B }, "cct_check_messages");
  assert.equal(bell(), "8", "a check in the turn of the user, another tool and a subagent do not answer it");
  self.onCall!(turnOf("queue"), "cct_check_messages");
  assert.equal(bell(), "none");
  state(self, 10);
  await second();
  await until("called", () => calls().length === 2);
  assert.equal(calls()[1], line(10));
  await ended(self);
});

test("no doorbell while a turn runs, after Esc, and for what was told or read within the second", async () => {
  program("exit 0");
  const self = ready(), turn = join(sessions, `${A}.turn`);
  clock();
  const none = async (why: string) => { state(self, 5); await second(); await settle(); assert.deepEqual([calls(), bell()], [[], "none"], why); };
  for (const word of ["busy", "held"]) { write(`${A}.turn`, word); await none(word); }
  write(`${A}.turn`, "idle");
  write(`${A}.told`, "5");
  await none("told");
  write(`${A}.told`, "4");
  state(self, 5);
  mock.timers.tick(500);
  state(self, 0);
  await second();
  assert.deepEqual(calls(), [], "read meanwhile");
  state(self, 5);
  write(`${A}.turn`, "busy");
  await second();
  assert.deepEqual(calls(), [], "the user was faster");
  utimesSync(turn, Date.now() / 1_000 - 601, Date.now() / 1_000 - 601);
  const old = start({ startedAt: 0 });
  old.onCall!({ sessionId: A }, "cct");
  state(old, 5);
  await second();
  await until("called", () => calls().length === 1);
  assert.equal(calls()[0], line(5), "a turn without a tool call for 10 minutes has ended");
  await ended(self, old);
});

test("codex queue fails or is missing: taken back, once for each message, and wake says so until it works", async () => {
  program("exit 1");
  const self = ready();
  write(`${A}.told`, "3");
  clock();
  state(self, 5);
  await second();
  await until("taken back", () => calls().length === 1 && bell() === "none");
  await until("noted", () => self.wake() === "0");
  assert.deepEqual([told(), self.wakeText()], ["3", "not ready, codex queue failed"]);
  state(self, 5);
  await second();
  await pause(300);
  assert.equal(calls().length, 1, "not again for the same message");
  rmSync(join(bin, "codex"));
  const path = process.env.PATH;
  process.env.PATH = bin;
  try {
    state(self, 6);
    await second();
    await pause(200);
    assert.deepEqual([bell(), told()], ["none", "3"]);
  } finally { process.env.PATH = path; }
  program("exit 0");
  state(self, 7);
  await second();
  await until("rung", () => self.wake() === "1");
  assert.deepEqual([calls().length, bell(), told()], [1, "7", "7"]);
});

test("codex queue hangs: ended after 30 s, or at the end of the session", async () => {
  program(`echo $$ > "${dir}/pid"; exec sleep 60`);
  const running = () => { try { const pid = Number(readFileSync(join(dir, "pid"), "utf8")); return pid > 0 && process.kill(pid, 0); } catch { return false; } };
  const self = ready();
  clock();
  state(self, 5);
  await second();
  await until("runs", running);
  mock.timers.tick(29_000);
  await settle();
  assert.deepEqual([running(), bell()], [true, "5"]);
  mock.timers.tick(1_000);
  await until("ended", () => !running() && bell() === "none");
  assert.equal(told(), "0");
  state(self, 6);
  await second();
  await until("runs", running);
  await self.onStop!({} as any);
  assert.equal(bell(), "none");
  await until("ended", () => !running());   // It was told to end; the system may need a moment.
});

test("two servers of one chat ring once, also if the turn starts before the program has ended", async () => {
  program(`rm -f "${sessions}/${A}.bell"; sleep 0.3`);
  const one = ready(), two = ready();
  clock();
  state(one, 5);
  mock.timers.tick(100);
  state(two, 5);
  mock.timers.tick(900);
  await until("called", () => calls().length === 1);
  mock.timers.tick(100);
  await pause(500);
  assert.equal(calls().length, 1);
});

test("a disk that takes nothing: no doorbell, because it would ring again and again", async () => {
  program("exit 0");
  const self = ready();
  clock();
  chmodSync(sessions, 0o500);
  try { state(self, 5); await second(); await settle(); } finally { chmodSync(sessions, 0o700); }
  assert.deepEqual([calls(), readdirSync(sessions).filter((name) => name.startsWith(A))], [[], []]);
});
