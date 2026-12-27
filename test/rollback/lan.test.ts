// F-R9: rollback of a broker that serves other machines, with the commands of the runbook, and forward again. The token is demanded
// throughout, and an old session elsewhere goes on.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { check, finish, skip } from "../harness/check.ts";
import { sleep, until } from "../harness/env.ts";
import { request } from "../harness/http.ts";
import { sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";
import { exportRef } from "../harness/versions.ts";
import { cct, lanIp, REPO, same } from "../compat/helpers.ts";

const OLD = exportRef("v0.2.10"), ip = lanIp(), TOKEN = "lan-token-of-this-test";
if (!ip) { skip("rollback in LAN mode", "this machine has no address beside loopback"); finish(); }
const box = await sandbox({ server: OLD });
const listening = () => spawnSync("lsof", ["-nP", `-iTCP:${box.env.CCT_PORT}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
const status = async (host: string, token: string) => (await request(`http://${host}:${box.env.CCT_PORT}/list-peers`,
  { method: "POST", headers: { "Content-Type": "application/json", ...token ? { Authorization: `Bearer ${token}` } : {} }, body: "{}", ms: 2_000 }).catch(() => ({ status: 0 }))).status;
const demanded = async (when: string) => same(`${when}: the token is demanded on both addresses`, `${await status(ip!, "")} ${await status(ip!, TOKEN)} ${await status("127.0.0.1", "")}`, "401 200 401");
const health = async () => (await request(`${box.url}/health`, { method: "GET" })).json.data;
const config = () => JSON.parse(existsSync(join(box.dir, "config.json")) ? readFileSync(join(box.dir, "config.json"), "utf8") : "{}");

const started = await cct(box, REPO, ["lan-start", "--token", TOKEN]);
check("0.3.0 serves the network", started.code === 0 && (await health()).auth === "lan", started.all);
const elsewhere = join(box.root, "elsewhere", ".cct");
mkdirSync(elsewhere, { recursive: true });
const away = await box.agent("away", { env: { CCT_BROKER: `http://${ip}:${box.env.CCT_PORT}`, CCT_TOKEN: TOKEN, CCT_DIR: elsewhere } });
await surface.create(away, "team");
await surface.send(away, away.id, "tok-1-end");
await demanded("before");

console.log("--- Rollback");
check("first line: config set token with the old command", (await cct(box, OLD, ["config", "set", "token", TOKEN])).code === 0);
const kill = await cct(box, REPO, ["kill"]);
const lan = await cct(box, OLD, ["lan-start", "--token", TOKEN]);
check("cct kill, then lan-start of 0.2.10", kill.code === 0 && lan.code === 0 && lan.all.includes("LAN mode"), kill.all + lan.all);
check("0.2.10 runs", !(await health()).protocol);
same("one process holds the port", listening().length, 1);
await demanded("under 0.2.10");
check("the old session elsewhere goes on", (await surface.check(away)).tokens.includes(1));
// A session on the broker's machine reads the token from config.json.
const here = await box.agent("here");
await surface.send(here, away.id, "tok-2-end");
check("and hears from one on this machine", (await surface.check(away)).tokens.includes(2));

console.log("--- Forward again");
const stored = await cct(box, REPO, ["lan-start", "--token", TOKEN]);
const swap = await cct(box, REPO, ["restart"]);
check("lan-start and restart of 0.3.0", stored.code === 0 && swap.code === 0 && (await health()).protocol === 2, stored.all + swap.all);
await demanded("forward");
same("the settings are stored", `${config().host} ${config().lan_token}`, `0.0.0.0 ${TOKEN}`);
check("cct config rm token", (await cct(box, REPO, ["config", "rm", "token"])).code === 0);
await cct(box, REPO, ["restart"]);
await demanded("without the line token");
await until("the old session elsewhere answers", async () => (await surface.send(here, away.id, "tok-3-end")).ok, 8_000).catch(() => {});
check("it receives", (await surface.check(away)).tokens.includes(3));
await sleep(100);
await cct(box, REPO, ["kill"]);
await box.close();
finish();
