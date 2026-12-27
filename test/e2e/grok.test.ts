// test: fast
// test: cases identity; delivery
// grok with a real server, the real hooks and wait.sh --follow: which peer a session is, and the monitor, the only thing that can wake it.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { program, REPO, sleep, until } from "../harness/env.ts";
import { Grok, grok, type GrokOptions } from "../harness/grok-host.ts";
import { hookRows } from "../harness/hooks.ts";
import { type Agent, sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";

const same = (name: string, got: unknown, want: unknown) => check(name, got === want, `got:  ${got}\nwant: ${want}`);
const ONE = "01a1d13d-aaaa-7942-ab46-884c03d25828", TWO = "01a1d13d-bbbb-7942-ab46-884c03d25828";
const NEXT_CALL = "messages wait for your next tool call or prompt";
const box = await sandbox();
await box.startBroker();
const sender = await box.agent("sender", { tty: false });
let n = 0;
/** Returns the number of the message. */
async function send(to: string): Promise<number> {
  const { ok, text } = await surface.send(sender, to, `tok-${++n}-end`);
  if (!ok) throw new Error(text);
  return Number(/#(\d+)/.exec(text)![1]);
}
const names = (folder: string) => { try { return readdirSync(join(box.dir, folder)); } catch { return []; } };
const state = (a: Agent) => readFileSync(join(box.dir, "sessions", `${a.host.pid}.${a.serverPid}.state`), "utf8").trim().split("|");
const known = (a: Agent, count: number) => until(`${count} unread`, () => state(a)[4] === String(count), 3_000);
const status = (a: Agent) => a.tool("cct", { action: "status" });
const peer = async (id: string) => (await sender.tool("cct", { action: "peers" })).split("\n").find((line) => line.includes(`[${id}]`)) ?? "";
const row = async (a: Agent) => (await a.hook("statusline-grok.sh", JSON.stringify({ session_id: a.key, cwd: "/x" }))).stdout.replace(/\u001b\[[\d;]*m/g, "").trim();
const HINT = `CCT: no monitor runs, so a message cannot wake you when you are idle. Start one: monitor tool, persistent true, command: bash "${REPO}/wait.sh" --follow.`;

const cases: Record<string, () => Promise<void>> = {
  async identity() {
    // The entry of Claude, which grok reads too, names no runtime; and a shell of os has passed on its environment.
    const o: GrokOptions = { env: { CCT_RUNTIME: "", AI_AGENT: "os", CLAUDE_CODE_SESSION_ID: "of-another-program" } };
    const a = await grok(box, ONE, o), { id } = a.agent, { pid } = a.agent.host;
    const name = /^you: [0-9a-f]{8}\/(\S+)/.exec(await status(a.agent))![1];
    check("the nearest program counts, not the environment", /^grok-[a-z0-9]{4}$/.test(name) && (await peer(id)).includes("grok"), await peer(id));
    const maps = names("pidmaps").filter((file) => file.includes(String(pid)));
    check("one pidmap, in a form that the hook of Claude does not find", maps.length === 1 && maps[0].startsWith(`grok_${pid}_`), maps.join());
    same("  with the session ID", readFileSync(join(box.dir, "pidmaps", maps[0]), "utf8").trim(), `${id}|${name}|${ONE}`);
    const cli = await a.agent.run([process.execPath, ...program(REPO, "cli"), "whoami"]).done;
    check("cct whoami in a shell of the session finds it", cli.stdout.includes(id), cli.stdout + cli.stderr);
    same("the status line finds it", await row(a.agent), `CCT ${name} · wake off`);

    await a.agent.stop();
    await a.agent.start();
    same("a new server in the same process: the same identity", await a.agent.identify(), id);
    await a.agent.host.quit();
    same("  nothing is left after the end", [...names("sessions"), ...names("pidmaps")].filter((file) => file.includes(String(pid)) && !file.endsWith(".handed")).join(), "");
    check("  and it is not online", !await peer(id) || (await peer(id)).includes("offline"), await peer(id));
    await send(id);
    const again = await grok(box, ONE, o);
    same("grok -r in another process: the same identity", again.agent.id, id);
    same("  with the mail that came meanwhile", (await surface.check(again.agent)).tokens.join(), String(n));
    const other = await grok(box, TWO, o);
    check("another session is another peer", other.agent.id !== id);
    await other.agent.host.quit();
    const none = await grok(box, "none", { env: { GROK_SESSION_ID: "" } }), unknown = none.agent.id;
    check("no session ID: an identity as long as the program runs", unknown !== id && await none.agent.identify() === unknown);
    await none.agent.host.quit();
    await again.agent.host.quit();

    const inner = await box.agent("claude-below", { env: { GROK_SESSION_ID: ONE, CCT_RUNTIME: "" } });
    check("Claude in a shell of grok is not grok", inner.id !== id && !(await peer(inner.id)).includes("grok"), await peer(inner.id));
    await inner.host.quit();
  },

  async delivery() {
    const a = await grok(box, ONE), { agent } = a, read: string[] = [];
    a.onWake = async () => { read.push(...[...((await a.tool("cct__cct_check_messages")).text ?? "").matchAll(/tok-(\d+)-end/g)].map((match) => match[1])); };
    check("the instructions name the monitor with its whole command", agent.instructions.includes(`command bash "${REPO}/wait.sh" --follow.`), agent.instructions);
    check("no monitor: status and the sender hear it", (await status(agent)).endsWith(`\nwake: not ready, no monitor runs: ${NEXT_CALL}`)
      && (await sender.tool("cct_send_message", { to: agent.id, message: `tok-${++n}-end` })).includes("No wake-up is ready"), await status(agent));
    await known(agent, 1);
    await a.prompt("work");
    same("  a call gets one note about it", (await a.tool("run_terminal_command")).context, `${HINT} CCT: 1 unread message(s) (DM:1). Read them with cct_check_messages, then go on.`);
    same("  not a second one, and the turn ends", `${(await a.tool("run_terminal_command")).context} ${(await a.stop()).refused}`, "undefined undefined");

    a.startMonitor();
    await until("the broker is told", () => state(agent)[6] === "1", 8_000);
    check("a monitor runs: ready", (await status(agent)).endsWith("\nwake: ready"));
    check("  the sender does not hear otherwise", !(await sender.tool("cct_send_message", { to: agent.id, message: `tok-${++n}-end` })).includes("No wake-up"));
    await until("a line", () => a.wakes.length === 1, 8_000);
    await a.settled();
    same("  a message starts a turn that reads all", read.join(), `${n - 1},${n}`);
    await sleep(1_500);
    same("  one line for it", a.wakes.length, 1);
    const live = await row(agent);
    check("  the status line shows wake on", live.endsWith("· wake on"), live);

    await surface.send(sender, agent.id, `tok-${++n}-end`, { urgency: "next" });
    await known(agent, 1);
    await sleep(1_500);
    same("urgency next, idle: no line", a.wakes.length, 1);
    await a.prompt("work");
    same("  the next call tells it", (await a.tool("run_terminal_command")).context, "CCT: 1 unread message(s) (DM:1). Read them with cct_check_messages, then go on.");
    await surface.check(agent);
    await a.stop();

    // Two in a second while it works: the first call has them before the monitor speaks.
    await a.prompt("work");
    const first = await send(agent.id), second = await send(agent.id);
    await known(agent, 2);
    check("busy: a note", (await a.tool("run_terminal_command")).context?.startsWith("CCT: 2 unread message(s) (DM:2)."));
    await sleep(1_500);
    same("  then no line of the monitor", a.wakes.length, 1);
    await send(agent.id);
    await known(agent, 3);
    same("  a new message holds the end of the turn once", (await a.stop()).refused, "CCT: 3 unread message(s) (DM:3). Read them with cct_check_messages before you finish.");
    const got = await surface.check(agent);
    check("  the check has them in the order of sending", got.tokens.join() === `${n - 2},${n - 1},${n}` && first < second, got.text);
    check("  and the turn ends", !(await a.stop()).refused);

    await box.stopBroker("SIGKILL");
    await box.startBroker();
    await until("sent", async () => (await surface.send(sender, agent.id, `tok-${n + 1}-end`)).ok && ++n);
    await until("a line", () => a.wakes.length === 2, 12_000);
    await a.settled();
    same("a new broker: the same monitor goes on", read.at(-1), String(n));

    a.monitor!.end("SIGTERM");
    await a.monitor!.done;
    await until("not ready", async () => (await status(agent)).includes("\nwake: not ready, no monitor runs"), 8_000);
    check("the monitor ends: not ready again", true);
    a.startMonitor();
    await until("ready", async () => (await status(agent)).endsWith("\nwake: ready"), 8_000);
    const pid = a.monitor!.pid;
    await agent.stop();
    await agent.start();
    await send(await agent.identify());
    await until("a line", () => read.at(-1) === String(n), 10_000);
    await a.settled();
    check("a new server of the same grok: its monitor goes on", a.monitor!.pid === pid && !a.monitor!.ended);
    await agent.killHost();
    await until("the monitor ends with its program", () => a.monitor!.ended, 10_000);
    check("SIGKILL of grok: the monitor ends", true);

    const single = box.prepare("one-shot", { runtime: "grok", args: ["-p", "do it"], tty: false });
    await single.start();
    const run = new Grok(single, await hookRows(single.root));
    check("grok -p: status says why nothing wakes it", (await status(single)).endsWith(`\nwake: off, one-shot run: ${NEXT_CALL}`), await status(single));
    await single.tool("cct", { action: "create", pool: "a-pool", purpose: "test" });
    await run.prompt("work");
    same("  no hint to start a monitor", (await run.tool("run_terminal_command")).context, undefined);
    await send(single.id);
    await known(single, 1);
    same("  a message is still told", (await run.tool("run_terminal_command")).context, "CCT: 1 unread message(s) (DM:1). Read them with cct_check_messages, then go on.");
    await single.host.quit();
  },
};
for (const [name, run] of Object.entries(cases)) {
  if (process.argv[2] && name !== process.argv[2]) continue;
  console.log(`--- ${name}`);
  await run();
}
await box.close();
finish();
