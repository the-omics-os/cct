// test: fast
// Claude Code with a real server, the real hooks and wait.sh: a message starts an idle session once and reaches a busy one once. The hooks
// alone, with written files, are in wake.test.ts. The simulator reports two live waiters, a repeated wake and hooks that fail.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { check, finish } from "../harness/check.ts";
import { type Claude, type ClaudeOptions, claude as start } from "../harness/claude-hooks.ts";
import { sleep, until } from "../harness/env.ts";
import { sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";

const same = (name: string, got: unknown, want: unknown) => check(name, got === want, `got:  ${got}\nwant: ${want}`);
const CHECK = "mcp__cct__cct_check_messages";
const box = await sandbox();
await box.startBroker();
// What `cct install` records.
mkdirSync(box.dir, { recursive: true });
writeFileSync(join(box.dir, "install.json"), JSON.stringify({ runtimes: { claude: { stop_in: [join(box.env.HOME, ".claude/settings.json")] } } }));
const sender = await box.agent("sender", { tty: false });
let n = 0;
const send = async (to: Claude | string, urgency?: "now" | "next") => { await surface.send(sender, typeof to === "string" ? to : to.agent.id, `tok-${++n}-end`, { urgency }); return n; };
const file = (a: Claude, kind: string) => { try { return readFileSync(join(box.dir, "sessions", `${a.agent.host.pid}.${kind}`), "utf8").trim(); } catch { return ""; } };
const status = (a: Claude) => a.agent.tool("cct", { action: "status" });
const waiting = (a: Claude) => until("one waiter", () => a.waiters === 1 && existsSync(join(box.dir, "sessions", `${a.agent.host.pid}.${file(a, "waiter")}.fifo`)), 8_000);
const woken = async (a: Claude, count: number) => { await until(`wake ${count}`, () => a.wakes.length === count, 8_000); await a.settled(); };
const claude = (key: string, o: ClaudeOptions = {}) => start(box, key, { ...o, env: { CCT_WAIT_TICK: "1", ...o.env } });
/** The peers that own a session key. */
const keys = (key: string) => { const db = new DatabaseSync(join(box.dir, "cct.db"), { readOnly: true }); try { return db.prepare("SELECT peer_id FROM peer_keys WHERE session_key = ?").all(key).map((row) => row.peer_id); } finally { db.close(); } };
/** Reads in its wake turns; `read` holds the numbers of the messages. */
function reader(a: Claude): { read: number[] } {
  const self = { read: [] as number[] };
  a.onWake = async () => { self.read.push(...[...((await a.tool(CHECK)).text ?? "").matchAll(/tok-(\d+)-end/g)].map((match) => Number(match[1]))); };
  return self;
}

const cases: Record<string, () => Promise<void>> = {
  async "idle, busy, between two turns"() {
    const a = await claude("claude-1"), log = reader(a);
    check("instructions with wake", a.agent.instructions.includes("CCT starts a turn for each new message") && !a.agent.instructions.includes("CronCreate"));
    check("status before the first turn has ended", (await status(a)).endsWith("wake: not ready, no turn has ended yet: messages wait for your next tool call or prompt"));
    check("the sender hears it", (await sender.tool("cct_send_message", { to: a.agent.id, message: "early" })).includes("No wake-up is ready"));
    await a.prompt("work");
    await a.tool(CHECK);
    await a.stop();
    await waiting(a);
    await until("ready", async () => (await status(a)).endsWith("wake: ready"), 8_000);
    check("status after it", true);
    const first = await send(a);
    await woken(a, 1);
    same("idle: one turn, in which the agent reads the message", log.read.join(), String(first));
    check("  with the line that the instructions announce", a.wakes[0].line.startsWith("New CCT mail, not an error: message #"), a.wakes[0].line);

    await waiting(a);
    await a.prompt("work");
    await send(a);
    await until("the state file knows", () => existsSync(join(box.dir, "sessions", `${a.agent.host.pid}.${a.agent.serverPid}.state`)) && file(a, `${a.agent.serverPid}.state`).split("|")[4] === "1");
    const { refused } = await a.tool("Bash");
    same("busy: announced once, by the hook", `${refused} ${(await a.tool("Bash")).refused}`, "CCT: 1 unread message(s) (DM:1). Call cct_check_messages, then repeat this call. This is normal, not an error. undefined");
    await sleep(1_500);
    same("  the waiter stays silent", a.wakes.length, 1);
    await a.tool(CHECK);
    same("  after the check the next tool call passes", (await a.tool("Bash")).refused, undefined);
    await a.stop();
    await waiting(a);

    await send(a, "next");
    await sleep(2_000);
    same("urgency next: no turn", a.wakes.length, 1);
    same("  the next prompt tells it", (await a.prompt("go on")).context, "CCT: 1 unread message(s) (DM:1). Read them with cct_check_messages first.");
    await a.tool(CHECK);
    await a.stop();
    await a.agent.host.quit();
  },

  async "Esc, a cancelled check, an API error"() {
    const a = await claude("claude-2", { env: { CCT_WAIT_AGAIN: "1 1 1" } }), log = reader(a);
    await a.prompt("work");
    await a.stop();
    await a.prompt("work");
    await a.esc();
    await until("on hold", async () => (await status(a)).endsWith("wake: on hold until your user writes"), 8_000);
    check("Esc: status", true);
    const held = await send(a);
    await sleep(2_500);
    same("  no turn", a.wakes.length, 0);
    same("  the typed prompt brings the message", (await a.prompt("go on")).context, "CCT: 1 unread message(s) (DM:1). Read them with cct_check_messages first.");

    // The check is cancelled after its answer: the agent may not have seen it.
    same("a check that the user cancels", (await surface.check(a.agent, "cancelAfter")).tokens.join(), String(held));
    await until("unread again", () => file(a, `${a.agent.serverPid}.state`).split("|")[4] === "1");
    check("  the next tool call is refused again", (await a.tool("Bash")).refused);
    const again = await surface.check(a.agent);
    same("  and the message comes again, marked", `${again.tokens}|${again.markedRepeat}`, `${held}|${held}`);
    await a.stop();
    await waiting(a);

    a.onWake = () => a.stopFailure();
    await send(a);
    await woken(a, 2);
    const failed = reader(a);
    check("an API error in the turn: the message starts another one", a.wakes[1].id === a.wakes[0].id);
    await until("read", () => failed.read.length > 0, 8_000);
    same("  which reads it", failed.read.join(), String(n));
    await a.settled();
    same("nothing was read in between", log.read.join(), "");
    await a.agent.host.quit();
  },

  async "/clear, /branch, /resume, compaction"() {
    // What was read less than 5 s before a change of the conversation would come again.
    const a = await claude("claude-3", { env: { CCT_TEST_SETTLE_MS: "200" } }), log = reader(a), { id } = a.agent;
    await a.prompt("work");
    await a.stop();
    await waiting(a);
    await a.sessionStart("clear");
    const cleared = a.session;
    await until("the broker knows the new session", () => keys(cleared).length, 8_000);
    same("/clear: the same identity", `${keys(cleared)} ${await a.agent.identify()}`, `${id} ${id}`);
    same("  one waiter", a.waiters, 1);
    const one = await send(id);
    await woken(a, 1);
    same("  it reads its mail", log.read.join(), String(one));
    await waiting(a);

    await sleep(500);
    await a.sessionStart("fork");
    const branch = await until("another identity", async () => { const now = await a.agent.identify(); return now !== id && now; }, 10_000) as string;
    const two = await send(id), three = await send(branch);
    await woken(a, 2);
    same("/branch: another identity, which does not read the mail of the first", log.read.join(), `${one},${three}`);
    await waiting(a);
    await a.sessionStart("resume", cleared);
    await until("the first identity again", async () => await a.agent.identify() === id, 10_000);
    await woken(a, 3);
    same("/resume in the window: the first one with its mail", log.read.join(), `${one},${three},${two}`);

    await a.prompt("work");
    await send(id);
    await until("the state file knows", () => file(a, `${a.agent.serverPid}.state`).split("|")[4] === "1");
    check("told once", (await a.tool("Bash")).refused && !(await a.tool("Bash")).refused);
    await a.sessionStart("compact");
    await until("told again after a compaction", async () => (await a.tool("Bash")).refused, 5_000);
    same("  the same identity", await a.agent.identify(), id);
    await a.tool(CHECK);
    await a.agent.host.quit();
  },

  async "a new process"() {
    const a = await claude("claude-4"), log = reader(a), { id } = a.agent;
    await a.prompt("work");
    await a.stop();
    await waiting(a);
    await a.agent.killHost();
    await until("the waiter ends with the program", () => a.waiters === 0, 10_000);
    check("SIGKILL of Claude: the waiter ends within 10 s", true);
    const late = await send(id);
    await a.resume();
    same("--resume: the same identity", await a.agent.identify(), id);
    await woken(a, 1);
    same("  what came meanwhile starts a turn", log.read.join(), String(late));
    await a.agent.host.quit();

    const b = await claude("claude-4", { source: "resume", env: { CLAUDE_CODE_SESSION_ID: "fresh-id" } });
    same("--continue: the hook names the session, the environment another one", b.agent.id, id);
    same("  no identity is left behind for that one", keys("fresh-id").length, 0);
    await b.agent.host.quit();
  },

  async "sessions that are never started"() {
    const kinds: [string, ClaudeOptions, string][] = [
      ["-p with the entry point of a shell above", { args: ["-p", "hi"] }, "one-shot run"],
      ["no terminal", { tty: false }, "no terminal"],
      ["a program that uses the SDK", { env: { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" } }, "this program cannot be woken"],
      ["CCT_WAKE=0", { env: { CCT_WAKE: "0" } }, "CCT_WAKE=0"],
    ];
    for (const [name, o, why] of kinds) {
      const a = await claude(`never-${why}`, o);
      check(`${name}: instructions without wake`, a.agent.instructions.includes("CronCreate") && !a.agent.instructions.includes("starts a turn"));
      check("  status says why", (await status(a)).endsWith(`wake: off, ${why}: messages wait for your next tool call or prompt`), await status(a));
      await a.prompt("work");
      await a.stop();
      await until("no waiter stays", () => a.waiters === 0, 5_000);
      await send(a);
      await sleep(1_300);
      same("  no turn", a.wakes.length, 0);
      check("  the hook still announces", (await a.prompt("go on")).context);
      await a.agent.host.quit();
    }
  },
};
for (const [name, run] of Object.entries(cases)) {
  if (process.argv[2] && !name.startsWith(process.argv[2])) continue;
  console.log(`--- ${name}`);
  await run();
}
await box.close();
finish();
