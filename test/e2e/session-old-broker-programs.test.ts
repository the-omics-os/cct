// test: cases v0.2.4; v0.2.10
// New sessions of Codex and grok with a broker of 0.2.x, and its replacement. session-old-broker.test.ts has the same for Claude.
import { check, finish } from "../harness/check.ts";
import { Codex, codex } from "../harness/codex-host.ts";
import { REPO, sleep, until } from "../harness/env.ts";
import { grok } from "../harness/grok-host.ts";
import { hookRows } from "../harness/hooks.ts";
import { type Agent, sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";
import { exportRef } from "../harness/versions.ts";

const OLD = exportRef(process.argv[2] ?? "v0.2.10");
const same = (name: string, got: unknown, want: unknown) => check(name, got === want, `got:  ${got}\nwant: ${want}`);
const cct = (a: Agent, action: string) => a.tool("cct", { action });

// The broker of 0.2.x knows one connection for each host process, and several chats of one Codex share theirs.
const box = await sandbox({ broker: OLD, server: REPO }), env = { CCT_TEST_SETTLE_MS: "300" };
await box.startBroker();
const from = await box.agent("sender", { tty: false, env });
const x = await codex(box, "chat-one", { env }), beside = await box.agent("chat-two", { runtime: "codex", host: x.agent, identify: false, env });
const y = new Codex(beside, await hookRows(beside.root), {}), read: string[] = [];
const idY = await beside.identify();
check("two chats in one process have two identities", idY !== x.agent.id);
for (const [name, session] of [["one", x], ["two", y]] as const) session.onWake = async () => { read.push(...(await surface.check(session.agent)).tokens.map((token) => `${name}:${token}`)); };
await surface.send(from, x.agent.id, "tok-1-end");
await surface.send(from, idY, "tok-2-end");
await until("both doorbells", () => x.doorbells.length === 1 && y.doorbells.length === 1, 10_000);
await x.settled();
await y.settled();
same("  each one is started for its own mail", read.sort().join(), "one:1,two:2");
await sleep(6_000);
same("  both stay, and nothing rings again", `${await x.agent.identify() === x.agent.id} ${await beside.identify() === idY} ${x.doorbells.length} ${y.doorbells.length}`, "true true 1 1");
await beside.stop();
same("  the end of one leaves the other online", (await surface.send(from, x.agent.id, "tok-3-end")).ok, true);
await until("its doorbell", () => x.doorbells.length === 2, 10_000);
await x.settled();
same("  with its mail", read.at(-1), "one:3");

const g = await grok(box, "grok-session", { env });
let got = "";
g.onWake = async () => { got = (await surface.check(g.agent)).tokens.join(); };
g.startMonitor();
await until("ready", async () => (await cct(g.agent, "status")).endsWith("\nwake: ready"), 8_000);
await surface.send(from, g.agent.id, "tok-4-end");
await until("the monitor speaks", () => g.wakes.length === 1, 10_000);
await g.settled();
same("grok: the monitor starts a turn, which reads the message", got, "4");
const idG = g.agent.id;
await box.stopBroker();
await box.startBroker({ repo: REPO });
await until("push", async () => (await cct(g.agent, "status")).includes("\ndelivery: push\n") && (await cct(x.agent, "status")).includes("\ndelivery: push\n"), 40_000);
same("the new broker: the same identities", `${await g.agent.identify() === idG} ${await x.agent.identify() === x.agent.id}`, "true true");
await until("sent", async () => (await surface.send(from, idG, "tok-5-end")).ok);
await until("the monitor speaks", () => g.wakes.length === 2, 10_000);
await g.settled();
same("  and the monitor goes on", got, "5");
await box.close();
finish();
