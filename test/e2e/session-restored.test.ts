// The database is replaced by an older copy while sessions run, so new messages get numbers that were announced already.
import { copyFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { claude } from "../harness/claude-hooks.ts";
import { codex } from "../harness/codex-host.ts";
import { until } from "../harness/env.ts";
import { grok } from "../harness/grok-host.ts";
import { sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";

const same = (name: string, got: unknown, want: unknown) => check(name, got === want, `got:  ${got}\nwant: ${want}`);
const box = await sandbox(), database = join(box.dir, "cct.db"), copy = join(box.root, "copy.db");
await box.startBroker();
const sender = await box.agent("sender", { tty: false }), env = { CCT_TEST_SETTLE_MS: "200", CCT_WAIT_TICK: "1" };
const a = await claude(box, "claude-chat", { env }), c = await codex(box, "codex-chat", { env }), g = await grok(box, "grok-session", { env });
const all = { claude: a, codex: c, grok: g } as const, read: Record<string, string[]> = { claude: [], codex: [], grok: [] };
const told = (name: string) => { try { return Number(readFileSync(join(box.dir, "sessions", `${name}.told`), "utf8")) || 0; } catch { return 0; } };
for (const [name, session] of Object.entries(all)) session.onWake = async () => { read[name].push(...(await surface.check(session.agent)).tokens.map(String)); };
await a.prompt("work");
await a.stop();
g.startMonitor();
await until("all can be started", async () => (await Promise.all(Object.values(all).map(({ agent }) => agent.tool("cct", { action: "status" })))).every((text) => text.endsWith("\nwake: ready")));

let n = 0;
const send = async () => { n++; for (const { agent } of Object.values(all)) await until("sent", async () => (await surface.send(sender, agent.id, `tok-${n}-end`)).ok); };
const arrived = (name: string) => until(`message ${n} for ${name}`, () => read[name].at(-1) === String(n), 12_000).then(() => true, () => false);
await box.stopBroker();
copyFileSync(database, copy);
await box.startBroker();
for (let i = 0; i < 3; i++) { await send(); for (const name of Object.keys(all)) await arrived(name); }
for (const session of Object.values(all)) await session.settled();
const before = Object.values(all).map(({ agent }) => agent.id), high = told("codex-chat");
check("three messages were announced", high > 3, `${high} ${JSON.stringify(read)}`);

await box.stopBroker();
for (const end of ["-wal", "-shm"]) rmSync(database + end, { force: true });
copyFileSync(copy, database);
await box.startBroker();
// The simulated programs take a second line for one number for a mistake.
a.wakes.length = c.doorbells.length = g.wakes.length = 0;
await send();
for (const [name] of Object.entries(all)) check(`${name}: a message with a lower number starts a turn`, await arrived(name), read[name].join());
check("  its number was really lower", told("codex-chat") < high, `${told("codex-chat")} ${high}`);
same("  the same identities", (await Promise.all(Object.values(all).map(({ agent }) => agent.identify()))).join(), before.join());
for (const session of Object.values(all)) await session.settled();
await box.close();
finish();
