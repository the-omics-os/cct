// Random sends, checks, cancels, crashes and restarts; afterwards every accepted message must have reached every intended recipient.
//
//   node --import tsx test/loss/loss.ts [--seed=1 | --seeds=1-20] [--ops=250] [--only=send,check,cancel] [--runtimes=claude,claude,codex,grok,os] [--repo=v0.2.10]
//
// One JSON line per seed; exit 1 if a rule below is broken. The same seed gives the same choices, not the same timing.
// Actors: real servers under simulated programs (two of Claude Code, one each of Codex, grok and os; --runtimes names others) and two peers
// without a server, `api` and `api-2`, all in one pool.
// Part of the pool messages has urgency "next": it wakes nobody, and the recipient has read it at the latest at its next activity, which
// is a prompt, a tool call or (grok) the end of a turn. There a hook must tell of it, and in os it must stand in the conversation.
// A recipient saw a message only if its token stood in an answer that the program accepted. An answer counts as read after the settle
// time (CCT_TEST_SETTLE_MS, 5 s). If the program dropped it without a signal ("swallowed"), the agent can still find it with `history`.
// os also gets messages from its extension, which writes them into the conversation: there each one may stand only once, and nothing that
// stands there may change. A check can repeat such a message until the receipt of the extension counts.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { claude, type Claude } from "../harness/claude-hooks.ts";
import { codex, type Codex } from "../harness/codex-host.ts";
import { pidStart, REPO, until } from "../harness/env.ts";
import { grok, type Grok } from "../harness/grok-host.ts";
import { Os, os } from "../harness/os-host.ts";
import { type Agent, type Fate, sandbox } from "../harness/sandbox.ts";
import { surface, tokens } from "../harness/surface.ts";
import { exportRef } from "../harness/versions.ts";

/** Seeds that once failed stay here for ever. */
const KEPT: number[] = [];
const OPS = {
  send: 30, check: 22, cancel: 8, close: 2, crash: 4, exit: 5, start: 8, broker: 2, away: 4, back: 6, read: 6,
  wakekill: 2,     // SIGKILL of a server right after a message for it was stored, before it wrote its files.
  crashpoint: 2,   // The broker ends itself at a point named by CCT_TEST_CRASH.
  clear: 2,        // /clear: one more key for the same identity.
};
type Op = keyof typeof OPS;
const CRASH_POINTS = ["send-after-commit", "ack-before-commit", "wait-before-reply"];
const NEXT_SHARE = 0.4, ACTIVITY_SHARE = 0.15;
const SETTLE = Number(process.env.CCT_TEST_SETTLE_MS || 5_000);

const flag = (name: string) => process.argv.find((word) => word.startsWith(`--${name}=`))?.split("=")[1];
const only = flag("only")?.split(",");
const RUNTIMES = (flag("runtimes") ?? "claude,claude,codex,grok,os").split(",");
const repo = flag("repo") ? existsSync(flag("repo")!) ? flag("repo")! : exportRef(flag("repo")!) : REPO;

/** One agent or peer as the test sees it. */
interface Member {
  id: string; name: string;
  seen: Set<number>;                    // Tokens in answers that the agent got, or in its history.
  shown: Map<number, number>;           // How often a token stood in an answer on the wire.
  pending: { tokens: number[]; at: number; swallowed: boolean }[];   // Answers that do not count as read yet.
}

async function run(seed: number, ops: number): Promise<boolean> {
  let x = seed >>> 0;
  const random = () => { x = (x + 0x6D2B79F5) >>> 0; let t = Math.imul(x ^ (x >>> 15), 1 | x); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const pick = <T>(list: T[]) => list[Math.floor(random() * list.length)];
  const allowed = (op: string) => !only || only.includes(op);
  const began = performance.now();

  const box = await sandbox({ broker: repo });
  const env: Record<string, string> = { CCT_WAKE: "0", ...process.env.CCT_TEST_SETTLE_MS ? { CCT_TEST_SETTLE_MS: process.env.CCT_TEST_SETTLE_MS } : {} };
  await box.startBroker();
  const modern = (await box.post("/health", {}, { method: "GET" })).data?.protocol >= 2;
  const member = (id: string, name: string): Member => ({ id, name, seen: new Set(), shown: new Map(), pending: [] });

  /** `claude`: this program alone gives a conversation another session ID. `text`: the conversation of os as it was seen last. */
  type Real = Member & { agent: Agent; claude?: Claude; codex?: Codex; grok?: Grok; os?: Os; text: string; keys: string[] };
  const reals: Real[] = [];
  for (const [i, runtime] of RUNTIMES.entries()) {
    const key = `loss-${seed}-${i}`, session = await ({ claude, codex, grok, os } as const)[runtime as "claude"](box, key, { env }), { agent } = session;
    reals.push({ ...member(agent.id, agent.id), agent, claude: runtime === "claude" ? session as Claude : undefined,
      codex: runtime === "codex" ? session as unknown as Codex : undefined, grok: runtime === "grok" ? session as unknown as Grok : undefined, os: session instanceof Os ? session : undefined, text: "", keys: [key] });
  }
  type Passive = Member & { secret: string; on: boolean; register(): Promise<void> };
  const passives: Passive[] = [];
  const pid = process.pid, pid_start = pidStart();
  for (const name of ["api", "api-2"]) {
    const peer: Passive = { ...member("", name), secret: "", on: true, async register() {
      const { data } = await box.post("/register", { pid, pid_start, cwd: box.work, runtime: "claude", session_key: `loss-${seed}-${name}`, name, name_is_explicit: true });
      Object.assign(peer, { id: data.id, secret: data.secret, on: true });
    } };
    await peer.register();
    passives.push(peer);
  }
  const auth = (peer: Passive) => ({ peer_id: peer.id, peer_secret: peer.secret });
  await surface.create(reals[0].agent, "p");
  for (const real of reals.slice(1)) await surface.join(real.agent, "p");
  for (const peer of passives) await box.post("/pool/join", { ...auth(peer), pool_name: "p" });
  const everyone: Member[] = [...reals, ...passives];

  const counts: Partial<Record<Op | "swallow", number>> = {};
  const count = (op: Op | "swallow") => { counts[op] = (counts[op] ?? 0) + 1; };
  const sent = new Map<number, { to: Member[]; kind: "dm" | "pool"; next: boolean; stored: boolean }>();
  const fed = new Map<Member, Set<number>>();   // What the extension of os has written into conversations.
  let conversations = 0;                        // of os, in which a message stood twice or a text was changed
  let numbers = 0, refused = 0, unknown = 0, unmarkedRepeats = 0, repeats = 0, identity = 0, late = 0, activities = 0, aside = 0, brokerBack = -Infinity;
  const trail: string[] = [];   // Goes into <root>/trace when a rule is broken.
  const kind = { dm: 0, pool: 0 }, swallowedOnly = new Set<string>();

  // ---- What a recipient saw ----
  /**
   * With more than 50 unread pool messages, after a long absence, a check names the older ones instead of showing them. They count as
   * read, so the agent reads them now, page by page, as the answer tells it to.
   */
  async function setAside(to: Real, text: string): Promise<void> {
    for (const [, first, last, pool] of text.matchAll(/^Not shown: \d+ older broadcasts .*?, #(\d+) to #(\d+)\..*? pool="([^"]+)"/gm)) {
      for (let before = Number(last) + 1; before > Number(first);) {
        const page = await to.agent.tool("cct", { action: "history", pool, before });
        const ids = [...page.matchAll(/^#(\d+) /gm)].map((match) => Number(match[1]));
        if (!ids.length) break;
        for (const n of tokens(page)) { if (!to.seen.has(n)) aside++; to.seen.add(n); }
        before = Math.min(...ids);
      }
    }
  }
  const namesOlder = (text: string) => /^Not shown: /m.test(text);

  /** `marks`: false for a peer without a server; the broker does not mark repeats, the server does. */
  function display(to: Member, answer: { tokens: number[]; markedRepeat: number[] }, marks = true): void {
    for (const n of answer.tokens) {
      const times = to.shown.get(n) ?? 0;
      to.shown.set(n, times + 1);
      if (!times) continue;
      repeats++;
      if (marks && !answer.markedRepeat.includes(n)) { unmarkedRepeats++; trail.push(`${to.name} unmarked repeat ${n}`); }
    }
  }
  /** What the model of os has read since the last look. */
  function overhear(): void {
    for (const to of reals) for (const { text } of to.os?.requests.splice(0) ?? []) {
      const found = tokens(text);
      if (!text.startsWith(to.text) || new Set(found).size !== found.length) { conversations++; trail.push(`${to.name} conversation ${found}`); }
      to.text = text;
      if (!fed.has(to)) fed.set(to, new Set());
      for (const n of found) { to.seen.add(n); fed.get(to)!.add(n); }
    }
  }
  /** The server has recorded this answer as read. After the end of a broker it needs a moment more to repeat its request. */
  const settled = (batch: { at: number }) => performance.now() > Math.max(batch.at, brokerBack + 1_000) + SETTLE * 1.3;
  /** One call of `history` gives the last 20 messages. */
  const leaving = (batch: number[]) => numbers - Math.min(...batch) >= 18;
  /** Reads the history for answers that were swallowed and then counted as read: only this way the agent still learns of them. */
  async function recall(to: Real, force = false): Promise<void> {
    const due = to.pending.filter((batch) => batch.swallowed && (force || settled(batch) || leaving(batch.tokens)));
    to.pending = to.pending.filter((batch) => !settled(batch));
    if (!due.length) return;
    due.forEach((batch) => { batch.swallowed = false; });
    const found = [...(await surface.history(to.agent)).tokens, ...(await surface.history(to.agent, "p")).tokens];
    for (const n of due.flatMap((batch) => batch.tokens)) if (found.includes(n) && !to.seen.has(n)) { to.seen.add(n); swallowedOnly.add(`${n}:${to.id}`); }
  }
  /** The server ended: what was handed over within the settle time is unread again and must come back in an answer. */
  function ended(to: Real): void {
    trail.push(`${to.name} ended`);
    to.pending = to.pending.filter((batch) => performance.now() - batch.at > SETTLE * 0.7);
  }
  /** Faults in a row could show a message a fourth time without any mistake, so one that was shown twice gets no third fault. */
  const mayFail = (to: Member) => [...to.shown].every(([n, times]) => times < 2 || to.seen.has(n) && !to.pending.some((batch) => batch.tokens.includes(n)));

  async function check(to: Real, fate: Fate): Promise<boolean> {
    if (fate !== "accept" && !mayFail(to)) { await check(to, "accept"); return false; }
    if (fate === "accept" && allowed("swallow") && random() < 0.1 && mayFail(to)) fate = "swallow";
    to.agent.faultDelay = random() * SETTLE / 2;
    const answer = await surface.check(to.agent, fate).catch(() => null);
    if (fate === "swallow" && answer?.tokens.length && (leaving(answer.tokens) || namesOlder(answer.text))) fate = "accept";
    trail.push(`${to.name} ${fate} ${answer?.tokens} marked ${answer?.markedRepeat}`);
    if (!answer) return true;
    if (fate === "swallow" && answer.tokens.length) count("swallow");
    display(to, answer);
    if (fate === "accept") { for (const n of answer.tokens) to.seen.add(n); await setAside(to, answer.text); }
    if ((fate === "accept" || fate === "swallow") && answer.tokens.length) to.pending.push({ tokens: answer.tokens, at: performance.now(), swallowed: fate === "swallow" });
    return true;
  }
  async function passiveRead(peer: Passive): Promise<void> {
    if (!modern) { for (const message of (await box.post("/message/check", auth(peer))).data?.messages ?? []) { const found = tokens(message.body); display(peer, { tokens: found, markedRepeat: [] }, false); found.forEach((n) => peer.seen.add(n)); } return; }
    const { data } = await box.post("/message/inbox", auth(peer));
    const messages = data?.messages ?? [];
    if (!messages.length) return;
    for (const message of messages) { const found = tokens(message.body); display(peer, { tokens: found, markedRepeat: [] }, false); found.forEach((n) => peer.seen.add(n)); }
    await box.post("/message/read", { ...auth(peer), message_ids: messages.map((message: any) => message.message_id) });
  }

  // ---- Urgency "next" ----
  /** Messages with urgency "next" that are stored, but that no answer to this agent and no conversation of it held yet. */
  const due = (to: Member) => [...sent].filter(([n, record]) => record.next && record.stored && record.to.includes(to) && !to.shown.has(n) && !to.seen.has(n) && !fed.get(to)?.has(n)).map(([n]) => n);
  /** Other mail would tell the agent of a "next" message by chance. So it reads first, and then nothing but such a message waits. */
  async function alone(to: Real): Promise<void> {
    await check(to, "accept");
    await send(to, true);
  }
  /** The agent is active once. What waits for it with urgency "next" it has read afterwards, or a rule is broken. */
  async function activity(to: Real): Promise<void> {
    const waiting = due(to), open = () => waiting.filter((n) => !to.shown.has(n) && !to.seen.has(n) && !fed.get(to)?.has(n));
    // The server may still be on its way to the message, for example just after the broker came back.
    const end = performance.now() + 10_000, inTime = () => open().length > 0 && performance.now() < end;
    if (to.os) {
      do {
        const before = to.os.settledRuns;
        to.os.model({ stopReason: pick(["stop", "toolUse"]) });
        to.os.prompt("work");
        await until("the run of the user ends", () => to.os!.settledRuns > before);
        overhear();
        if (inTime()) await pause(100);
      } while (inTime());
      // Old pool messages that were set aside reach no conversation by themselves: only a check names them.
      const left = open().length;
      if (left) {
        const answer = await surface.check(to.agent);
        display(to, answer);
        for (const n of answer.tokens) to.seen.add(n);
        await setAside(to, answer.text);
        if (!namesOlder(answer.text)) { late += left; trail.push(`${to.name} late, only a check had ${left}`); }
      }
    } else {
      const session = (to.claude ?? to.codex ?? to.grok)!, how = to.grok ? pick(["tool", "stop"]) : pick(["prompt", "tool"]);
      let told: string | undefined;
      for (;;) {
        if (how === "prompt") told = (await (session as Claude | Codex).prompt("work")).context;
        else if (how === "stop") told = (await to.grok!.stop()).refused;
        else { const answer = await session.tool(to.claude ? "Bash" : "shell"); told = answer.refused ?? answer.context; }
        if (told || !inTime()) break;
        await pause(100);
      }
      // Whoever is told of mail reads it, page by page.
      while (told) {
        const answer = await surface.check(to.agent);
        trail.push(`${to.name} told at ${how}, reads ${answer.tokens}`);
        display(to, answer);
        for (const n of answer.tokens) to.seen.add(n);
        await setAside(to, answer.text);
        if (answer.tokens.length) to.pending.push({ tokens: answer.tokens, at: performance.now(), swallowed: false });
        if (!answer.tokens.length || !open().length) break;
      }
      // The turn ends, also one that grok holds.
      if (to.grok) while ((await to.grok.stop()).refused);
      else await (session as Claude | Codex).stop();
    }
    if (waiting.length) activities++;
    if (open().length) { late += open().length; trail.push(`${to.name} late ${open()}`); }
  }

  // ---- Operations ----
  const up = () => reals.filter((real) => real.agent.alive), down = () => reals.filter((real) => !real.agent.alive);
  /** `probe`: a pool message with urgency "next", not sent by `to`. */
  async function send(to?: Member, probe = false): Promise<Member | undefined> {
    const from = pick(up().filter((real) => real !== to));
    if (!from) return;
    const n = ++numbers, broadcast = probe || !to && random() < 0.5;
    const target = broadcast ? undefined : to ?? pick(everyone.filter((other) => other !== from));
    const recipients = target ? [target] : everyone.filter((other) => other !== from);
    const next = modern && broadcast && (probe || random() < NEXT_SHARE);
    const record = { to: recipients, kind: broadcast ? "pool" as const : "dm" as const, next, stored: false };
    sent.set(n, record);
    const busy = !to && random() < 0.2 ? pick(up().filter((real) => recipients.includes(real))) : undefined;
    const [answer] = await Promise.all([
      surface.send(from.agent, broadcast ? "@p" : target!.name, `tok-${n}-end`, next ? { urgency: "next" } : {}).catch(() => null),
      busy && check(busy, "accept"),
    ]);
    if (answer?.ok) record.stored = true;
    else if (!answer || /not reachable|fetch failed|ECONN/.test(answer.text)) unknown++;
    else { refused++; record.to = []; trail.push(`${from.name} send ${n} refused: ${answer.text}`); }
    return target;
  }
  async function start(real: Real): Promise<void> {
    if (real.claude) await real.claude.resume(real.agent.host.alive ? undefined : pick(real.keys));
    else if (real.os && !real.agent.host.alive) {
      // This program also has to load the extension again, and it knows nothing of the earlier conversation.
      overhear();
      Object.assign(real, { os: await os(box, real.keys[0], { env }), text: "" });
      real.agent = real.os.agent;
    }
    else { await real.agent.start(); await real.agent.identify(); }
    if (real.agent.id !== real.id) identity++;
    await recall(real);
  }
  /** An agent that may end now; two always stay. */
  const mortal = () => { const real = pick(up()); return up().length > 2 && mayFail(real) ? real : undefined; };
  /** `false`: it did not happen, so it does not count. */
  const act: Record<Op, () => Promise<unknown>> = {
    send: () => send(),
    check: () => check(pick(up()), "accept"),
    cancel: () => check(pick(up()), random() < 0.5 ? "cancelBefore" : "cancelAfter"),
    async close() { const real = mortal(); if (!real) return false; await check(real, "close"); ended(real); },
    async crash() { const real = mortal(); if (!real) return false; if (random() < 0.3) await real.agent.killHost(); else await real.agent.stop("SIGKILL"); ended(real); },
    async exit() { const real = mortal(); if (!real) return false; await real.agent.stop(random() < 0.5 ? "EOF" : "claude-exit"); ended(real); },
    async start() { if (!down().length) return false; await start(pick(down())); },
    async broker() { await box.stopBroker("SIGKILL"); await box.startBroker(); brokerBack = performance.now(); },
    async away() { const peer = pick(passives); if (!peer.on) return false; await box.post("/unregister", { ...auth(peer), pid, pid_start }); peer.on = false; },
    async back() { const peer = pick(passives); if (peer.on) return false; await peer.register(); },
    async read() { const peer = pick(passives); if (!peer.on) return false; await passiveRead(peer); },
    async wakekill() { const real = mortal(); if (!real) return false; await send(real); await real.agent.stop("SIGKILL"); ended(real); },
    async crashpoint() {
      await box.stopBroker();
      await box.startBroker({ env: { CCT_TEST_CRASH: pick(CRASH_POINTS) } }).catch(() => {});   // A waiting request can end it at once.
      const work = Promise.all([send(), check(pick(up()), "accept")]);
      await until("the broker ends itself", () => !box.brokerAlive, 3_000).catch(() => {});
      await box.stopBroker();
      await box.startBroker();
      brokerBack = performance.now();
      await work;
    },
    async clear() {
      const real = pick(up().filter(({ claude }) => claude));
      if (!real) return false;
      await real.claude!.sessionStart("clear");
      real.keys.push(real.claude!.session);
      await pause(200);   // The hook writes the new session ID in the background.
      if (await real.agent.identify().catch(() => real.id) !== real.id) identity++;
    },
  };
  const clears = reals.some(({ claude }) => claude?.rows.some((row) => row.runtime === "claude" && row.event === "SessionStart"));
  const possible = (Object.keys(OPS) as Op[]).filter((op) => allowed(op) && (op !== "clear" || clears) && (op !== "crashpoint" || modern));
  const total = possible.reduce((sum, op) => sum + OPS[op], 0);
  for (let i = 0; i < ops; i++) {
    let r = random() * total;
    const op = possible.find((name) => (r -= OPS[name]) < 0)!;
    if (await act[op]() !== false) count(op);
    for (const real of up()) await recall(real);
    overhear();
    // The user is active in one of the sessions. In os this also gives messages to the run.
    if (modern && allowed("activity") && random() < ACTIVITY_SHARE) {
      const real = pick(up());
      if (random() < 0.5) await alone(real);
      await activity(real);
    }
  }

  // ---- The end: everybody comes back and reads three times ----
  for (const real of down()) await start(real);
  for (const peer of passives) if (!peer.on) await peer.register();
  if (reals.some((real) => real.pending.some((batch) => batch.swallowed))) await pause(SETTLE * 1.4);
  for (const real of reals) await recall(real, true);
  // Every program once more: what is left, then one message with urgency "next" that nothing else announces.
  if (modern && allowed("activity")) for (const real of reals) { await activity(real); await alone(real); await activity(real); }
  for (let i = 0; i < 3; i++) {
    for (const real of reals) { const answer = await surface.check(real.agent); display(real, answer); answer.tokens.forEach((n) => real.seen.add(n)); await setAside(real, answer.text); }
    for (const peer of passives) await passiveRead(peer);
  }
  overhear();

  let accepted = 0, deliveries = 0, lost = 0, misdelivered = 0;
  for (const [n, record] of sent) {
    if (record.stored) accepted++;
    for (const to of record.stored ? record.to : []) { deliveries++; if (!to.seen.has(n)) { lost++; kind[record.kind]++; } }
  }
  for (const to of everyone) for (const n of new Set([...to.shown.keys(), ...fed.get(to) ?? []])) if (!sent.get(n)?.to.includes(to)) misdelivered++;
  const most = Math.max(0, ...everyone.flatMap((to) => [...to.shown.values()]));
  const faultless = !Object.keys(counts).some((op) => !["send", "check", "read"].includes(op));
  const broken = [
    lost && "lost", misdelivered && "misdelivered", refused && "refused", unmarkedRepeats && "unmarkedRepeats", identity && "identity", late && "not read at the next activity",
    most > 3 && "shown more than three times", conversations && "os conversation", faultless && repeats && "repeats without a fault",
  ].filter(Boolean);
  if (broken.length) writeFileSync(join(box.root, "trace"), trail.join("\n") + "\n");
  let left = "";
  await box.close({ keep: broken.length > 0 }).catch((error) => { left = (error as Error).message; });
  console.log(JSON.stringify({
    next: [...sent.values()].filter((record) => record.next && record.stored).length, activities, late,
    seed, ops, accepted, deliveries, lost, lostKind: kind, swallowedHistoryOnly: swallowedOnly.size, aside, repeats, unmarkedRepeats, misdelivered, refused, unknown,
    identity, most, fed: [...fed.values()].reduce((sum, { size }) => sum + size, 0), conversations, counts, seconds: Number(((performance.now() - began) / 1000).toFixed(1)), broken: left ? [...broken, left] : broken,
  }));
  if (broken.length || left) console.error(`FAIL loss seed ${seed}: ${[...broken, left].filter(Boolean).join(", ")}`);
  return !broken.length && !left;
}

const [from, to] = (flag("seeds") ?? flag("seed") ?? "").split("-").map(Number);
const seeds = from ? Array.from({ length: (to ?? from) - from + 1 }, (_, i) => from + i) : [1, ...KEPT];
let good = true;
for (const seed of seeds) good = await run(seed, Number(flag("ops") ?? 250)) && good;
process.exit(good ? 0 : 1);
