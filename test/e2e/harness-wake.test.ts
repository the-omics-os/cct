// The wake side of the simulated programs, with hooks written here: a small package with its own hook table and today's server.
// The rules that a simulator enforces are broken on purpose once each.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { type Claude, claude } from "../harness/claude-hooks.ts";
import { codex, codexMode, codexQueue } from "../harness/codex-host.ts";
import { REPO, sleep, until } from "../harness/env.ts";
import { grok } from "../harness/grok-host.ts";
import { sandbox } from "../harness/sandbox.ts";

const pack = mkdtempSync(join(tmpdir(), "cct-hooks-"));
for (const name of readdirSync(REPO)) if (name !== "shared" && !name.endsWith(".sh")) symlinkSync(join(REPO, name), join(pack, name));
mkdirSync(join(pack, "shared"));
for (const name of readdirSync(join(REPO, "shared"))) if (name !== "hook-table.ts") symlinkSync(join(REPO, "shared", name), join(pack, "shared", name));
writeFileSync(join(pack, "shared/hook-table.ts"), `export const HOOKS = [
  { runtime: "claude", event: "SessionStart", script: "wait.sh", args: ["--hook"], asyncRewake: true, timeout: 1209600 },
  { runtime: "claude", event: "Stop", script: "wait.sh", args: ["--hook"], asyncRewake: true, timeout: 1209600 },
  { runtime: "claude", event: "StopFailure", script: "wait.sh", args: ["--hook"], asyncRewake: true, timeout: 1209600 },
  { runtime: "claude", event: "PreToolUse", matcher: "Bash|Edit", script: "hook.sh", timeout: 1 },
  { runtime: "claude", event: "UserPromptSubmit", script: "hook.sh", timeout: 1 },
  { runtime: "claude", event: "Interrupt", script: "hook.sh", timeout: 1 },
  { runtime: "codex", event: "Stop", script: "hook.sh", timeout: 1 },
  { runtime: "grok", event: "Stop", script: "hook.sh", timeout: 1 },
];`);
// Notes every call and does what the file "say" tells it.
writeFileSync(join(pack, "hook.sh"), `IFS= read -r -d '' IN; printf '%s\\n' "$IN" >> "$CCT_DIR/calls"; [ -e "$CCT_DIR/say" ] && . "$CCT_DIR/say"; exit 0\n`);
// Waits for a file "wake" and ends with its line; only one waits for a program, unless "many" exists.
writeFileSync(join(pack, "wait.sh"), `[ "$1" = --hook ] && { IFS= read -r -d '' IN; printf '%s\\n' "$IN" >> "$CCT_DIR/calls"; }
mine="$CCT_DIR/waiter.$PPID"; [ ! -e "$CCT_DIR/many" ] && [ -e "$mine" ] && kill -0 "$(<"$mine")" 2>/dev/null && exit 0; echo $$ > "$mine"
while kill -0 $PPID 2>/dev/null; do
  if mv "$CCT_DIR/wake" "$CCT_DIR/woken.$$" 2>/dev/null; then line="$(<"$CCT_DIR/woken.$$")"; [ "$1" = --hook ] && { printf '%s\\n' "$line" >&2; exit 2; }; printf '%s\\n' "$line"; fi
  sleep 0.05
done\n`);

const box = await sandbox({ broker: REPO, server: pack });
await box.startBroker();
const put = (name: string, text = "") => writeFileSync(join(box.dir, name), text);
const line = (id: number) => `New CCT mail, not an error: message #${id} arrived (direct message).`;
/** Says whether this rule was broken, and forgets it. */
const broken = (what: RegExp) => { const rest = box.violations.filter((text) => !what.test(text)); return box.violations.splice(0, Infinity, ...rest).length > rest.length; };
const wake = async (a: Claude, id: number) => { const before = a.wakes.length; put("wake", line(id)); await until(`wake ${id}`, () => a.wakes.length > before); await a.settled(); };

const a = await claude(box, "session-1", { env: { CCT_WAIT_TICK: "0" } });
check("SessionStart starts a waiter", a.waiters === 1);
let turns: string[] = [];
a.onWake = async (text) => { turns.push(text); };
await a.prompt("work");
await a.stop();
await sleep(200);
check("a second waiter leaves", a.waiters === 1);
await wake(a, 1);
check("idle: a wake starts one turn, and its end a new waiter", turns.join() === line(1) && !a.busy && a.waiters === 1, `${turns} ${a.waiters}`);
await a.prompt("work");
put("wake", line(2));
await until("the wake", () => a.wakes.length === 2);
check("busy: the line comes at the next tool boundary", (await a.tool("Read")).lines.join() === line(2) && turns.length === 1);
await a.stop();
await a.prompt("work");
put("wake", line(3));
await until("the wake", () => a.wakes.length === 3);
await a.stop();
await a.settled();
check("busy, no tool call left: the line starts a turn after the end", turns.length === 2);
await wake(a, 2);
check("a repeated line is a violation", broken(/the same wake line twice/));
put("wake", "New CCT mail, not an error: message #3 arrived (another label).");
await until("the wake", () => a.wakes.length === 5);
await a.settled();
check("two wakes for one message are a violation", broken(/two wakes for message #3/));
a.onWake = () => a.stopFailure();
await wake(a, 4);
a.onWake = async () => {};
await wake(a, 4);
check("after StopFailure the same line may come again", !box.violations.length, box.violations.join());
await wake(a, 5);
check("8 wakes without a pause are a violation", broken(/8 wakes, each within 5 s/), box.violations.join());
await a.sessionStart("compact");
await wake(a, 5);
a.announceAgain();
await wake(a, 5);
check("after a compaction, or when the test says so, a line may come again", !box.violations.length, box.violations.join());
put("many");
await a.prompt("work");
await a.stop();
await sleep(2_500);   // The rule gives a waiter one tick and 2 s to leave.
await until("the violation", () => box.violations.some((text) => /2 live waiters/.test(text)), 10_000).catch(() => {});
check("two live waiters are a violation", broken(/2 live waiters/));
rmSync(join(box.dir, "many"));

const calls = () => readFileSync(join(box.dir, "calls"), "utf8").split("\n").filter(Boolean).map((text) => JSON.parse(text));
put("say", `printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"no"}}'`);
check("a refusal reaches the test", (await a.tool("Bash")).refused === "no");
check("the matcher of a row counts", !(await a.tool("BashOutput")).refused);
put("say", "echo text");
await a.tool("Bash");
check("a hook that prints no JSON is a violation", broken(/printed no JSON/));
put("say", "exit 1");
await a.tool("Bash");
check("a hook that fails is a violation", broken(/exit 1/));
put("say", "sleep 3");
await a.tool("Bash");
check("a hook over its time limit is a violation", broken(/hook\.sh at PreToolUse/));
rmSync(join(box.dir, "say"));
const first = a.session;
await a.sessionStart("clear");
await until("SessionStart with a new session ID", () => calls().some((call) => call.source === "clear" && call.session_id === a.session));
check("/clear gives a new session ID", a.session !== first);
await a.esc();
check("Esc runs Interrupt", calls().at(-1).hook_event_name === "Interrupt" && !a.busy);
await a.agent.host.quit();

const c = await codex(box, "chat-1", { identify: false });
const ring = (id: number) => c.agent.run(["codex", "queue", "--thread", "chat-1", "--message", `CCT notice ${line(id)}`]).done;
turns = [];
c.onWake = async (text) => { turns.push(text); };
await c.prompt("work");
const { code } = await ring(1);
await until("the doorbell", () => c.doorbells.length === 1);
check("codex: `codex queue` is the fake one, and waits for the end of the turn", code === 0 && !turns.length && codexQueue(box).length === 1);
await c.stop();
await until("the turn", () => turns.length === 1);
await c.settled();
await c.prompt("work");
await c.esc();
await ring(2);
await sleep(400);
check("codex: held after Esc", turns.length === 1 && c.doorbells.length === 2);
await c.prompt("go on");
await c.stop();
await until("the turn", () => turns.length === 2);
await c.settled();
codexMode(box, "fail");
check("codex: `queue` can fail", (await ring(3)).code === 1 && c.doorbells.length === 2);
await c.agent.host.quit();

const g = await grok(box, "grok-1");
turns = [];
g.onWake = async (text) => { turns.push(text); };
g.startMonitor();
put("wake", line(7));
await until("the line of the monitor", () => g.wakes.length === 1);
await g.settled();
check("grok: a line of the monitor starts a turn", turns.join() === line(7));
put("say", `printf '{"decision":"block","reason":"read first"}'`);
check("grok: a hook holds the end of the turn", (await g.stop()).refused === "read first");
check("grok: held twice is a violation", (await g.stop()).refused && broken(/held twice/));
rmSync(join(box.dir, "say"));
await box.close();
rmSync(pack, { recursive: true, force: true });
finish();
