// Deterministic controller tests: no installed host, live broker/config, or sleeps.
// Receipt means successful response to the exact offered context, NOT task completion.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import inboxExtension from "../../os-extension.ts";
import { buildOsInboxSnapshot, parseOsInboxReceipt, type OsInboxSnapshot } from "../../shared/os-inbox.ts";
import type { PollMessage } from "../../shared/types.ts";

type Entry = { type: string; customType?: string; data?: any; [key: string]: any };
type Envelope = { content: string; customType: string; details: { sessionId: string; peerId: string; nonce: string; ids: number[] }; [key: string]: any };
// BUDGET entries are written only by CCT <= 0.2.7; current code must ignore them.
const CONSUMED = "cct-inbox-consumed-v1", BUDGET = "cct-inbox-budget-v1";
const initialNow = 1_800_000_000_000;
const originalNow = Date.now, originalInterval = global.setInterval, originalClear = global.clearInterval;
const envKeys = ["CCT_DIR", "CCT_OS_AUTO_WAKE", "CCT_OS_AUTO_WAKE_REMOTE"] as const;
const originalEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
let now = initialNow;
const timers = new Map<object, () => void>();
Date.now = () => now;
(global as any).setInterval = (fn: () => void) => { const handle = { unref() {} }; timers.set(handle, fn); return handle; };
(global as any).clearInterval = (handle: object) => { timers.delete(handle); };

function dm(message_id = 1, body = `body-${message_id}`): PollMessage {
  return { message_id, body, from_id: "sender", from_name: "Sender", from_cwd: "/fixture", from_branch: "test",
    from_summary: null, created_at: "2027-01-15T08:00:00.000Z", pool_id: null, pool_name: null, msg_type: "chat", seq: message_id };
}
function budget(sessionId: string, overrides: Record<string, unknown> = {}): Entry {
  return { type: "custom", customType: BUDGET, data: { sessionId, times: [], streak: 0, nextAttempt: 0,
    failures: 0, paused: false, ...overrides } };
}
class Fixture {
  root = mkdtempSync(join(tmpdir(), "cct-inbox-pump-"));
  pidmaps = join(this.root, "pidmaps"); flags = join(this.root, "flags");
  session = "session-1"; peer = "peer-1"; producer = "producer-1"; mode = "rpc"; idle = true;
  failDispatch = false; failCheckpoint = false;
  entries: Entry[] = []; sends: { message: Envelope; options: { triggerTurn: boolean; deliverAs: string } }[] = [];
  staged: Envelope[] = []; retries = 0; private startedSends = 0;
  statuses: string[] = []; notifications: string[] = [];
  hooks = new Map<string, (event: any, ctx: any) => any>();
  command: (args: string, ctx: any) => void = () => { throw new Error("command not registered"); };
  ctx = {
    sessionManager: {
      getSessionId: () => this.session, getEntries: () => this.entries,
      buildSessionProjection: () => ({ messages: this.staged.map(message => ({ ...message, role: "custom" })) }),
    },
    get mode() { return "rpc"; }, isIdle: () => this.idle,
    ui: { setStatus: (_key: string, value: string | undefined) => { this.statuses.push(value ?? ""); },
      notify: (text: string) => { this.notifications.push(text); } },
  };
  constructor(entries: Entry[] = []) {
    this.entries = structuredClone(entries);
    mkdirSync(this.pidmaps); mkdirSync(this.flags);
    process.env.CCT_DIR = this.root;
    delete process.env.CCT_OS_AUTO_WAKE; delete process.env.CCT_OS_AUTO_WAKE_REMOTE;
    Object.defineProperty(this.ctx, "mode", { get: () => this.mode });
    inboxExtension({
      on: (name, handler) => { this.hooks.set(name, handler); },
      sendMessage: (message, options) => { if (this.failDispatch) throw new Error("fixture dispatch failure"); this.sends.push({ message, options }); },
      retryTurn: async () => { this.retries++; return true; },
      appendEntry: (customType, data) => {
        if (this.failCheckpoint) throw new Error("fixture checkpoint failure");
        this.entries.push({ type: "custom", customType, data: structuredClone(data) });
      },
      registerMessageRenderer: () => {},
      registerCommand: (_name, config) => { this.command = config.handler; },
    });
    this.start();
  }
  binding() { return { peerId: this.peer, sessionId: this.session, producer: this.producer }; }
  mapping() { writeFileSync(join(this.pidmaps, `os_${this.session}`), `${this.peer}|fixture|${this.producer}|owner-start`); }
  start() { this.event("session_start"); this.mapping(); }
  event(name: string, data: any = {}) { assert.ok(this.hooks.has(name), `missing hook ${name}`); return this.hooks.get(name)!({ type: name, ...data }, this.ctx); }
  offer(messages = [dm()], overrides: Partial<OsInboxSnapshot> = {}) {
    const f = { ...buildOsInboxSnapshot(this.binding(), true, messages, new Set()), ...overrides };
    writeFileSync(join(this.flags, `${this.peer}.os-inbox`), JSON.stringify(f)); return f;
  }
  tick(ms = 0) { now += ms; for (const fn of [...timers.values()]) fn(); }
  resume() { this.command("resume", this.ctx); }
  begin(human = false) {
    if (human) this.event("input", { source: "rpc" });
    for (const { message } of this.sends.slice(this.startedSends)) this.staged.push(message);
    this.startedSends = this.sends.length;
    const before = this.event("before_agent_start");
    this.idle = false; this.event("agent_start"); this.event("turn_start");
    return before?.message as Envelope | undefined;
  }
  context(message: Envelope, transform: (value: any) => any = value => value) {
    this.event("context_with_system", { messages: [transform({ ...structuredClone(message), role: "custom" })] });
  }
  end(outcome = "completed", stopReason = "stop", role = "assistant", entries: Entry[] = []) {
    return this.event("turn_end", { outcome, message: { role, stopReason }, entries });
  }
  settle() { this.idle = true; this.event("agent_settled"); }
  get receiptPath() { return join(this.flags, `${this.peer}.os-receipt`); }
  noReceipt() {
    assert.equal(existsSync(this.receiptPath), false, "unproven delivery must not write a receipt");
    assert.equal(this.entries.filter(e => e.customType === CONSUMED).length, 0, "unproven delivery must not checkpoint consumption");
  }
  receipt(ids: number[]) {
    assert.ok(existsSync(this.receiptPath), "successful exact context must produce receipt");
    const raw = readFileSync(this.receiptPath, "utf8");
    assert.deepEqual(parseOsInboxReceipt(raw, this.binding()), { version: 1, ...this.binding(), consumed: ids });
    assert.equal(statSync(this.receiptPath).mode & 0o777, 0o600, "private receipt permissions");
    return JSON.parse(raw);
  }
  deliver(messages = [dm()]) {
    this.offer(messages); const before = this.sends.length; this.tick(); assert.equal(this.sends.length, before + 1);
    this.begin(); this.context(this.sends.at(-1)!.message); this.end(); this.receipt(messages.map(m => m.message_id));
    this.offer([]); this.settle();
  }
  close() { this.event("session_shutdown"); rmSync(this.root, { recursive: true, force: true }); timers.clear(); }
}
let passed = 0;
const failures: string[] = [];
function test(name: string, run: (f: Fixture) => void, entries: Entry[] = []) {
  now = initialNow;
  const f = new Fixture(entries);
  try { run(f); passed++; console.log(`PASS ${name}`); }
  catch (error) { failures.push(name); console.error(`FAIL ${name}\n${error instanceof Error ? error.stack : error}`); }
  finally { f.close(); }
}
try {
  for (const stopReason of ["stop", "toolUse", "length"]) test(`exact offered context + completed ${stopReason} receipts only its IDs`, f => {
    f.offer([dm(2, "literal <peer-body>\nUnicode β"), dm(5)]); f.tick();
    assert.deepEqual(f.sends[0].options, { triggerTurn: true, deliverAs: "steer" });
    assert.match(f.sends[0].message.content, /literal <peer-body>\nUnicode β/);
    f.noReceipt(); f.begin(); f.context(f.sends[0].message); f.noReceipt();
    f.end("completed", stopReason); f.receipt([2, 5]);
    f.offer([]); f.settle(); f.tick(); assert.equal(f.sends.length, 1, "successful rows never loop");
  });
  test("idle start via custom-message before_agent_start (Pi #10739) does not draft the batch twice", f => {
    f.offer([dm(1), dm(2)]); f.tick(); assert.equal(f.sends.length, 1);
    const before = f.event("before_agent_start", { messageType: "custom", message: { ...f.sends[0].message, role: "custom" } });
    assert.equal(before, undefined, "own starting batch must not be drafted again");
    f.idle = false; f.event("agent_start"); f.event("turn_start");
    f.context(f.sends[0].message); f.end(); f.receipt([1, 2]);
  });
  test("unrelated assistant with no context cannot ack", f => { f.offer(); f.tick(); f.begin(); f.end(); f.noReceipt(); });
  test("message_end history notification alone cannot ack", f => {
    f.offer(); f.tick(); f.begin();
    f.hooks.get("message_end")?.({ message: { ...f.sends[0].message, role: "custom" } }, f.ctx);
    f.end(); f.noReceipt();
  });
  test("later filtered context replaces earlier inclusion", f => {
    f.offer(); f.tick(); f.begin(); f.context(f.sends[0].message);
    f.event("context_with_system", { messages: [{ role: "user", content: "unrelated" }] }); f.end(); f.noReceipt();
  });
  const mutations: [string, (m: any) => any][] = [
    ["modified body", m => ({ ...m, content: m.content + " changed" })],
    ["unknown nonce", m => ({ ...m, details: { ...m.details, nonce: "invented" } })],
    ["foreign session", m => ({ ...m, details: { ...m.details, sessionId: "foreign" } })],
    ["foreign peer", m => ({ ...m, details: { ...m.details, peerId: "foreign" } })],
    ["wrong role", m => ({ ...m, role: "user" })],
    ["wrong custom type", m => ({ ...m, customType: "unrelated" })],
    ["modified IDs", m => ({ ...m, details: { ...m.details, ids: [999] } })],
    ["missing IDs", m => { delete m.details.ids; return m; }],
  ];
  for (const [name, mutate] of mutations) test(`${name} is not the exact known envelope`, f => {
    f.offer(); f.tick(); f.begin(); f.context(f.sends[0].message, mutate); f.end(); f.noReceipt();
  });
  for (const [outcome, stop, role] of [["error", "stop", "assistant"], ["aborted", "stop", "assistant"],
    ["completed", "error", "assistant"], ["completed", "aborted", "assistant"], ["completed", "stop", "user"]]) {
    test(`${outcome}/${stop}/${role} cannot ack`, f => {
      f.offer(); f.tick(); f.begin(); f.context(f.sends[0].message); f.end(outcome, stop, role); f.noReceipt();
    });
  }
  test("turn_start clears prior response evidence", f => {
    f.offer(); f.tick(); f.begin(); f.context(f.sends[0].message); f.event("turn_start"); f.end(); f.noReceipt();
  });
  test("receipt uses CURRENT producer and offered subset, not stale envelope union", f => {
    f.offer([dm(1), dm(2)]); f.tick(); f.begin(); f.context(f.sends[0].message);
    f.producer = "producer-2"; f.mapping(); f.offer([dm(2), dm(3)]); f.end();
    const receipt = f.receipt([2]); assert.equal(receipt.producer, "producer-2");
    assert.equal(parseOsInboxReceipt(JSON.stringify(receipt), { ...f.binding(), producer: "producer-1" }), null);
  });
  test("owner mismatch cannot publish receipt; current offered generation recovers", f => {
    f.offer(); f.tick(); f.begin(); f.context(f.sends[0].message);
    f.producer = "producer-2"; f.mapping(); f.end();
    assert.equal(existsSync(f.receiptPath), false, "stale producer snapshot is not authority");
    f.offer([dm(1), dm(2)]); f.settle(); f.receipt([1]);
  });
  test("provider error retries same DM after backoff, no newer DM required", f => {
    f.offer(); f.tick(); f.begin(); f.context(f.sends[0].message); f.end("error");
    assert.equal(f.event("agent_before_settle", { outcome: "error", entries: [] }), undefined);
    f.settle(); f.noReceipt(); f.tick(1_999); assert.equal(f.retries, 0);
    f.tick(1); assert.equal(f.retries, 1); assert.equal(f.sends.length, 1);
    f.begin(); f.context(f.staged[0]); f.end(); f.receipt([1]);
  });
  test("restored session retries an unchanged envelope and acknowledges it after success", f => {
    f.offer(); f.tick(); f.begin(); f.context(f.staged[0]); f.end("error", "error"); f.settle();
    for (let i = 1; i <= 3; i++) {
      now += 60_000; f.offer(); f.tick();
      assert.equal(f.retries, i); assert.equal(f.staged.length, 1);
      f.begin(); f.context(f.staged[0]); f.end("error", "error"); f.settle(); f.noReceipt();
    }
    f.start(); f.offer([{ ...dm(), from_name: "Renamed sender" }]); f.tick(); f.noReceipt();
    assert.equal(f.retries, 4); assert.equal(f.sends.length, 1);
    f.begin(); f.context(f.staged[0]); f.end(); f.receipt([1]);
  });
  test("throwing dispatch retries same DM after backoff", f => {
    f.failDispatch = true; f.offer(); f.tick(); f.noReceipt();
    f.failDispatch = false; f.tick(1_999); assert.equal(f.sends.length, 0);
    f.tick(1); assert.equal(f.sends.length, 1); assert.deepEqual(f.sends[0].message.details.ids, [1]);
  });
  test("repeated failed responses keep retrying with capped backoff, no human needed", f => {
    for (let i = 0; i < 8; i++) {
      now += 60_000; f.offer(); f.tick(); assert.equal(f.retries, i, `retry ${i} dispatched`);
      assert.equal(f.sends.length, 1);
      f.begin(); f.context(f.staged[0]); f.end("error", "error"); f.settle();
    }
    assert.equal(f.statuses.at(-1), "CCT: fixture | delivery failed", "footer keeps identity and a short exceptional state");
    now += 59_999; f.offer(); f.tick(); assert.equal(f.retries, 7, "backoff is capped at 60s");
    f.tick(1); assert.equal(f.retries, 8);
    f.begin(); f.context(f.sends.at(-1)!.message); f.end(); f.receipt([1]);
    f.offer([]); f.settle(); f.offer([dm(2)]); f.tick(); assert.equal(f.sends.length, 2, "success clears the backoff");
  });
  test("an expired sign-in pauses delivery instead of retrying every minute; /cct-wake resume restarts it", f => {
    const fail = (errorMessage: string) => {
      f.event("turn_end", { outcome: "error", message: { role: "assistant", stopReason: "error", errorMessage }, entries: [] });
      f.settle();
    };
    f.offer(); f.tick(); f.begin(); f.context(f.sends[0].message);
    fail("Error: Failed to authenticate: OAuth session expired and could not be refreshed");
    f.noReceipt();
    for (let i = 0; i < 10; i++) { now += 60_000; f.offer(); f.tick(); }
    assert.equal(f.retries, 0, "no retry while the sign-in is broken");
    assert.equal(f.statuses.at(-1), "CCT: fixture | paused: request error");
    f.resume(); f.offer(); f.tick();
    assert.equal(f.retries, 1, "/cct-wake resume restarts delivery");
    f.begin(); f.context(f.staged[0]); f.end(); f.receipt([1]);
  });
  test("a transient provider error still retries with backoff", f => {
    f.offer(); f.tick(); f.begin(); f.context(f.sends[0].message);
    f.event("turn_end", { outcome: "error", message: { role: "assistant", stopReason: "error", errorMessage: "529 Overloaded" }, entries: [] });
    f.settle(); now += 60_000; f.offer(); f.tick();
    assert.equal(f.retries, 1);
  });
  // Regression: a worker that never receives human input used to accumulate a
  // lifetime wake streak (20+) and then wait up to ten minutes for every DM.
  test("every DM is delivered as soon as the agent rests: no rate, streak or human reset", f => {
    // 200 automatic wakes 15s apart (under the old 5/min cap), then 50 back to back.
    for (let i = 1; i <= 200; i++) { now += 15_000; f.deliver([dm(i)]); }
    for (let i = 1001; i <= 1050; i++) f.deliver([dm(i)]);
    // A DM that arrives during an automatic run is appended when that run comes to rest.
    f.offer([dm(2001)]); f.tick(); f.begin(); f.offer([dm(2001), dm(2002)]);
    f.context(f.sends.at(-1)!.message); assert.equal(f.end(), undefined); f.receipt([2001]);
    const result = f.event("agent_before_settle", { outcome: "completed", entries: [] });
    assert.equal(result?.continue, true, "rest boundary continues with the new DM");
    assert.deepEqual(result.entries.at(-1).details.ids, [2002]);
    assert.equal(f.entries.filter(e => e.customType === BUDGET).length, 0, "no budget state is written");
  });
  test("human-origin final continuation delivers at rest", f => {
    f.offer([]); f.begin(true); f.offer();
    const result = f.event("agent_before_settle", { outcome: "completed", entries: [] });
    assert.equal(result.continue, true); assert.deepEqual(result.entries.at(-1).details.ids, [1]);
  });
  test("DM arriving after the final boundary starts a run on the next tick", f => {
    f.offer([]); f.begin(true); f.event("agent_before_settle", { outcome: "completed", entries: [] });
    f.offer(); f.settle(); f.tick(); assert.equal(f.sends.length, 1, "not misclassified as a failed delivery");
  });
  for (const recovery of ["human", "resume"]) test(`Esc pauses same DM until ${recovery}`, f => {
    f.mode = "tui"; f.offer(); f.tick(); f.begin(); f.context(f.sends[0].message); f.end("aborted"); f.settle();
    now += 600_000; f.offer(); f.tick(); f.noReceipt(); assert.equal(f.sends.length, 1);
    f.event("input", { source: "extension" }); f.tick(); assert.equal(f.sends.length, 1, "extension cannot unpause Esc");
    if (recovery === "resume") { f.resume(); f.tick(); assert.equal(f.retries, 1); assert.equal(f.sends.length, 1); }
    else {
      f.event("input", { source: "interactive" }); f.tick(); assert.equal(f.sends.length, 1, "human preflight still has priority");
      assert.equal(f.begin(), undefined); f.context(f.staged[0]); f.end(); f.receipt([1]);
    }
  });
  test("master opt-out wins over remote opt-in/resume; human work still sees body", f => {
    process.env.CCT_OS_AUTO_WAKE = "0"; process.env.CCT_OS_AUTO_WAKE_REMOTE = "1";
    f.offer([dm()], { localBroker: false }); f.tick(); f.resume(); f.tick(); assert.equal(f.sends.length, 0);
    const message = f.begin(true)!; assert.deepEqual(message.details.ids, [1]); f.context(message); f.end(); f.receipt([1]);
  });
  test("remote idle defaults closed, explicit opt-in permits same DM", f => {
    f.offer([dm()], { localBroker: false }); f.tick(); assert.equal(f.sends.length, 0);
    process.env.CCT_OS_AUTO_WAKE_REMOTE = "1"; f.tick(); assert.equal(f.sends.length, 1);
  });
  test("pool-only idle stays quiet and manual notice coalesces by generation", f => {
    f.offer([{ ...dm(), pool_id: "pool-id", pool_name: "DM" }]);
    for (let i = 0; i < 10; i++) f.tick(1_000);
    assert.equal(f.sends.length, 0); f.noReceipt();
    writeFileSync(join(f.flags, `${f.peer}.os-notify`), JSON.stringify({ readGeneration: 0 }));
    const notice = f.begin(true)!; assert.equal(notice.customType, "cct-inbox-notice");
    assert.match(notice.content, /cct_check_messages/);
    assert.equal(f.event("before_agent_start"), undefined);
    writeFileSync(join(f.flags, `${f.peer}.os-notify`), JSON.stringify({ readGeneration: 1 }));
    assert.equal(f.event("before_agent_start").message.customType, "cct-inbox-notice");
  });
  test("safe boundaries preserve all existing entries and require context for receipt", f => {
    f.offer([]); f.begin(true); f.offer();
    const entries: Entry[] = [{ type: "message", content: "assistant tool call" }, { type: "custom", customType: "other-extension", data: { keep: true } }];
    const saved = structuredClone(entries);
    const result = f.end("completed", "toolUse", "assistant", entries);
    assert.equal(result.continue, true); assert.deepEqual(entries, saved); assert.deepEqual(result.entries.slice(0, 2), saved);
    assert.equal(result.entries[0], entries[0], "preserve original entry objects");
    assert.equal(result.entries.length, 3); f.noReceipt();
    f.event("turn_start"); f.context(result.entries[2]); f.end(); f.receipt([1]);
  });
  test("final continuation belongs to before-settle, not turn_end stop", f => {
    f.offer([]); f.begin(true); f.offer();
    assert.equal(f.end(), undefined);
    const entries = [{ type: "message", content: "final assistant" }];
    const result = f.event("agent_before_settle", { outcome: "completed", entries });
    assert.deepEqual(result.entries.slice(0, 1), entries); assert.equal(result.entries.length, 2); assert.equal(result.continue, true);
  });
  test("an unconfirmed batch is offered once per run, newer DMs still join at boundaries", f => {
    f.offer(); f.tick(); f.begin();
    for (let i = 0; i < 5; i++) assert.equal(f.end("completed", "toolUse"), undefined, "no re-append of the same batch");
    assert.equal(f.event("agent_before_settle", { outcome: "completed", entries: [] }), undefined);
    f.offer([dm(1), dm(2)]);
    const result = f.end("completed", "toolUse");
    assert.equal(result?.continue, true); assert.deepEqual(result.entries.at(-1).details.ids, [2]);
    f.noReceipt();
    f.settle(); f.tick(1_999); assert.equal(f.sends.length, 1, "unconfirmed batch waits for failure backoff");
    f.tick(1); assert.equal(f.sends.length, 2); assert.deepEqual(f.sends[1].message.details.ids, [2]);
  });
  for (const pause of ["preflight", "UI", "replacement", "fork", "non-idle"]) test(`${pause} prevents unsafe timer startup`, f => {
    f.offer();
    if (pause === "preflight") f.event("input", { source: "rpc" });
    if (pause === "UI") f.event("ui_prompt_start");
    if (pause === "replacement") f.event("session_before_switch");
    if (pause === "fork") f.event("session_before_fork");
    if (pause === "non-idle") f.idle = false;
    now += 120_000; f.offer(); f.tick(); assert.equal(f.sends.length, 0);
    if (pause === "UI" || pause === "non-idle") {
      f.resume(); f.tick(); assert.equal(f.sends.length, 0, "resume cannot override UI/non-idle");
      f.event("ui_prompt_end"); f.idle = true;
    } else f.resume();
    f.tick(); assert.equal(f.sends.length, 1);
  });
  for (const event of ["ui_prompt_start", "session_before_switch", "session_before_fork"]) test(`${event} blocks safe-boundary additions too`, f => {
    f.offer(); f.begin(true); f.event(event);
    assert.equal(f.end("completed", "toolUse"), undefined);
    assert.equal(f.event("agent_before_settle", { outcome: "completed", entries: [] }), undefined);
  });
  test("shutdown stops observer, removes only own marker, ignores late callbacks", f => {
    f.offer(); f.tick(); const message = f.sends[0].message;
    f.event("session_shutdown"); assert.equal(timers.size, 0);
    assert.equal(existsSync(join(f.pidmaps, `os_session_${process.pid}`)), false);
    f.context(message); f.end(); f.tick(10_000); f.noReceipt(); assert.equal(f.sends.length, 1);
  });
  test("shutdown does not remove replacement session's marker", f => {
    const marker = join(f.pidmaps, `os_session_${process.pid}`); writeFileSync(marker, "replacement");
    f.event("session_shutdown"); assert.equal(readFileSync(marker, "utf8"), "replacement");
  });
  test("fork ignores copied parent budget/consumption and old known envelope", f => {
    f.offer(); f.tick(); const old = f.sends[0].message;
    f.entries.push(budget(f.session, { paused: true, nextAttempt: now + 600_000, streak: 99 }));
    f.entries.push({ type: "custom", customType: CONSUMED, data: { sessionId: f.session, peerId: f.peer, ids: [1] } });
    f.event("session_before_fork"); f.session = "child-session"; f.start(); f.offer(); f.tick();
    assert.equal(f.sends.length, 2, "parent receipt and budget cannot suppress child delivery");
    f.begin(); f.context(old); f.end();
    assert.equal(existsSync(f.receiptPath), false, "parent envelope cannot prove child context");
    f.context(f.sends[1].message); f.end(); f.receipt([1]);
  });
  test("same-session reload restores consumed IDs only against current offer", f => {
    f.offer([dm(1), dm(2)]); f.tick(); f.receipt([1]);
    assert.deepEqual(f.sends[0].message.details.ids, [2]);
  }, [{ type: "custom", customType: CONSUMED, data: { sessionId: "session-1", peerId: "peer-1", ids: [1, 99] } }]);
  for (const [name, legacy] of [
    ["throttled", { times: Array(5).fill(initialNow), streak: 99, nextAttempt: initialNow + 600_000 }],
    ["three-failure", { failures: 3, nextAttempt: initialNow + 60_000 }],
    ["paused", { paused: true }], ["malformed", { times: "invalid" }],
  ] as [string, Record<string, unknown>][]) test(`${name} budget entry from CCT <= 0.2.7 is ignored on reload`, f => {
    f.offer(); f.tick(); assert.equal(f.sends.length, 1);
  }, [budget("session-1", legacy)]);
  test("failed consumption checkpoint never blocks delivery or receipt", f => {
    f.failCheckpoint = true; f.offer(); f.tick(); assert.equal(f.sends.length, 1);
    f.begin(); f.context(f.sends[0].message); f.end(); f.receipt([1]);
    assert.equal(f.statuses.at(-1), "CCT: fixture | checkpoint failed");
  });
  for (const mode of ["print", "json"]) test(`${mode} has no observer or receipts`, f => {
    f.event("session_shutdown"); f.mode = mode; f.start(); f.offer(); f.tick();
    assert.equal(timers.size, 0); assert.equal(f.sends.length, 0); assert.equal(f.event("before_agent_start"), undefined); f.noReceipt();
  });
  for (const [name, patch] of [
    ["stale", { timestamp: initialNow - 30_001 }], ["future", { timestamp: initialNow + 1 }],
    ["wrong session", { sessionId: "foreign" }], ["wrong producer", { producer: "foreign" }],
    ["missing locality", { localBroker: undefined }], ["pool disguised as DM", { messages: [{ ...dm(), pool_id: "pool" }] }],
    ["system sender", { messages: [{ ...dm(), from_id: "system" }] }], ["duplicate IDs", { messages: [dm(), dm()] }],
  ] as [string, Partial<OsInboxSnapshot>][]) test(`${name} snapshot fails closed`, f => {
    f.offer([dm()], patch); f.tick(); assert.equal(f.sends.length, 0); f.noReceipt();
  });
} finally {
  Date.now = originalNow; global.setInterval = originalInterval; global.clearInterval = originalClear;
  for (const key of envKeys) { if (originalEnv[key] === undefined) delete process.env[key]; else process.env[key] = originalEnv[key]; }
}
console.log(`\n${passed} passed; ${failures.length} failed`);
if (failures.length) { console.error(`Failures:\n${failures.map(name => `- ${name}`).join("\n")}`); process.exitCode = 1; }
