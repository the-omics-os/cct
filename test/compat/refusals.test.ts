// test: cases session; running; commands
// M22: no command and no automatic start opens a protected broker or silences old sessions. A refusal changes nothing.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { check, finish } from "../harness/check.ts";
import { sleep, until } from "../harness/env.ts";
import { request } from "../harness/http.ts";
import { sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";
import { exportRef } from "../harness/versions.ts";
import { cct, REPO, same } from "./helpers.ts";

const WHAT = process.argv[2] ?? "session", OLD = exportRef("v0.2.10"), TOKEN = "protecting-token-of-this-test";
const OPEN = "This broker serves other machines or demands a token, but no LAN setting is stored. Run: cct lan-start --token <token your clients use>, behind a proxy with --bind 127.0.0.1";
const SILENCE = "Sessions older than 0.3.0 may be connected. With this token they would get no messages, without an error. Nothing was changed. Pass the token they use, or restart them with 0.3.0 first.";
const box = await sandbox({ server: REPO });
const config = () => existsSync(join(box.dir, "config.json")) ? readFileSync(join(box.dir, "config.json"), "utf8") : "";
const listening = () => spawnSync("lsof", ["-nP", `-iTCP:${box.env.CCT_PORT}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).map(Number);
const health = async () => (await request(`${box.url}/health`, { method: "GET", ms: 1_000 }).catch(() => undefined))?.json?.data;
const call = async (token: string) => (await request(`${box.url}/list-peers`, { method: "POST", headers: { "Content-Type": "application/json", ...token ? { Authorization: `Bearer ${token}` } : {} }, body: "{}" })).status;

if (WHAT === "session") {
  // A broker that demanded a token from the environment only, then died. Nothing is stored that would protect the next one.
  await box.startBroker({ repo: REPO, env: { CCT_TOKEN: TOKEN } });
  await box.stopBroker("SIGKILL");
  const before = config();
  const agent = await box.agent("starts", { identify: false, env: { CCT_TOKEN: TOKEN, CCT_HOST: "127.0.0.1" } });
  await sleep(2_000);
  check("a session's start opens no broker", await health() === undefined && !listening().length, JSON.stringify(await health()));
  check("  the session stays alive", agent.alive);
  same("  config.json is as it was", config(), before);
  const start = await cct(box, REPO, ["start"]);
  check("cct start refuses too", start.code === 1 && start.all.includes(OPEN) && !listening().length, start.all);

  // With the LAN settings stored, a session starts the broker as protected as before, whatever its own environment says.
  const stored = await cct(box, REPO, ["lan-start", "--token", TOKEN, "--bind", "127.0.0.1"]);
  check("cct lan-start stores and starts", stored.code === 0 && (await health())?.auth === "lan", stored.all);
  await box.stopBroker("SIGKILL");
  await box.agent("starts-again", { identify: false, env: { CCT_TOKEN: "a-token-of-the-session", CCT_HOST: "0.0.0.0" } });
  await until("the session starts a broker", async () => (await health())?.auth, 10_000);
  same("it demands the stored token", `${await call("")} ${await call(TOKEN)} ${await call("a-token-of-the-session")}`, "401 200 401");
  same("  on the stored address", JSON.parse(readFileSync(join(box.dir, "broker.json"), "utf8")).host, "127.0.0.1");
}

if (WHAT === "running") {
  await box.startBroker({ repo: REPO });
  await cct(box, REPO, ["kill"]);
  await cct(box, REPO, ["lan-start", "--token", TOKEN, "--bind", "127.0.0.1"]);
  const agent = await box.agent("lives", { env: { CCT_TOKEN: TOKEN } });
  await box.stopBroker("SIGKILL");
  await until("the running session brings the broker back", async () => (await health())?.auth, 20_000);
  same("  in LAN mode", `${(await health()).auth} ${await call("")}`, "lan 401");
  check("  the session lives", agent.alive && !!await agent.identify());

  // The same without stored settings: the running session must leave the port closed.
  await cct(box, REPO, ["kill"]);
  await cct(box, REPO, ["start", "--local"]);
  await cct(box, REPO, ["kill"]);
  await box.startBroker({ repo: REPO, env: { CCT_TOKEN: TOKEN } });
  await agent.tool("cct", { action: "status" });
  await box.stopBroker("SIGKILL");
  await sleep(6_000);
  check("without stored settings it starts none", await health() === undefined, JSON.stringify(await health()));
  check("  and lives on", agent.alive);
}

if (WHAT === "commands") {
  await box.startBroker({ repo: OLD });
  const old = await box.agent("old", { repo: OLD }), pid = listening();
  const unchanged = async (name: string, answer: { code: number | null; all: string }, text: string) =>
    check(name, answer.code === 1 && answer.all.includes(text) && config() === "" && listening().join() === pid.join(), `${answer.code} ${answer.all} ${config()}`);
  await unchanged("lan-start beside an open old broker: nothing stored or stopped", await cct(box, REPO, ["lan-start", "--token", TOKEN]), SILENCE);
  await unchanged("restart with a token in the environment", await cct(box, REPO, ["restart"], { CCT_TOKEN: TOKEN }), SILENCE);
  await surface.send(old, old.id, "tok-1-end");
  check("the old session is not disturbed", old.alive && (await surface.check(old)).tokens.includes(1));
  check("a plain restart is not refused", (await cct(box, REPO, ["restart"])).code === 0);
  const running = listening();
  const beside = await cct(box, REPO, ["lan-start", "--token", TOKEN]);
  check("a new broker with an old session: lan-start refuses", beside.code === 1 && beside.all.includes(SILENCE) && config() === "" && listening().join() === running.join(), beside.all);
  await old.stop();
  await box.stopBroker();

  // A broker that demands a token which is stored nowhere: an older one, started by hand with the variable.
  await box.startBroker({ repo: OLD, env: { CCT_TOKEN: TOKEN } });
  const protectedPid = listening();
  const restart = await cct(box, REPO, ["restart"]);
  check("restart of a broker that demands a token: refused, it goes on", restart.code === 1 && restart.all.includes(OPEN) && listening().join() === protectedPid.join(), restart.all);
  const other = await cct(box, REPO, ["lan-start", "--token", "another-token-of-this-test"]);
  check("lan-start with another token than it demands: refused", other.code === 1 && other.all.includes(SILENCE) && config() === "" && listening().join() === protectedPid.join(), other.all);
  await box.stopBroker();
  // One without a token on a network address. The next one would be local only, and the other machines cut off.
  await box.startBroker({ repo: OLD, env: { CCT_HOST: "0.0.0.0" } });
  const networkPid = listening(), cut = await cct(box, REPO, ["restart"]);
  check("restart of an open broker on a network address: refused, it goes on", cut.code === 1 && cut.all.includes(OPEN) && listening().join() === networkPid.join(), cut.all);
  await box.stopBroker();

  // A strict local broker (a new database) answers 401 as well; it serves no other machine.
  const strict = await sandbox({ server: REPO });
  await strict.startBroker({ repo: REPO });
  const again = await cct(strict, REPO, ["restart"]);
  same("restart of a strict local broker is not refused", `${again.code} ${(await request(`${strict.url}/health`, { method: "GET" })).json.data.auth}`, "0 strict");
  const local = await cct(strict, REPO, ["start", "--local"]);
  check("start --local is refused while a broker runs", local.code === 1 && local.all.includes("A broker is running."), local.all);
  await strict.stopBroker();
  await cct(strict, REPO, ["lan-start", "--token", TOKEN, "--bind", "127.0.0.1"]);
  await strict.stopBroker();
  const stored = readFileSync(join(strict.dir, "config.json"), "utf8");
  await cct(strict, REPO, ["start"]);
  same("start changes no setting", readFileSync(join(strict.dir, "config.json"), "utf8"), stored);
  await strict.stopBroker();
  const opened = await cct(strict, REPO, ["start", "--local"]);
  check("start --local removes host and lan_token", opened.code === 0 && !/host|lan_token/.test(readFileSync(join(strict.dir, "config.json"), "utf8")), opened.all);
  await strict.close();
}
await box.close();
finish();
