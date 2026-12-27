// test: cases two-processes; own-broker; disarmed; services; cli v0.2.4; cli v0.2.10
// M11: an old and a new process of one session. M10: an old session starts its own broker on the migrated database; in a folder that the
// runbook disarmed it starts the new one. M19: services without a token on an upgraded database. M16: the new command line with an old broker.
import { spawnSync } from "node:child_process";
import { cpSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { check, finish } from "../harness/check.ts";
import { sleep, until } from "../harness/env.ts";
import { sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";
import { exportRef } from "../harness/versions.ts";
import { cct, oldSession, REPO, same, sql } from "./helpers.ts";

const [WHAT = "two-processes", REF = "v0.2.10"] = process.argv.slice(2), OLD = exportRef(REF);
const listener = (port: string) => spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).map(Number);
const box = await sandbox();
await box.startBroker({ repo: OLD });

if (WHAT === "two-processes") {
  const early = await box.agent("same-key", { repo: OLD });
  await box.stopBroker();
  await box.startBroker({ repo: REPO });
  const late = await box.agent("same-key", { repo: REPO }), from = await box.agent("sender", { repo: REPO });
  same("one identity", late.id, await early.identify());
  await surface.send(from, late.id, "tok-1-end");
  const first = await surface.check(late), other = await surface.check(early);
  check("the message is not lost", first.tokens.includes(1) || other.tokens.includes(1), `${first.text}\n${other.text}`);
  await sleep(6_000);   // Read after the settling time, whichever got it.
  const again = [await surface.check(late), await surface.check(early)];
  check("and not repeated after that", again.every((got) => !got.tokens.includes(1) || got.markedRepeat.includes(1)), again.map((got) => got.text).join("\n"));
  await sleep(10_000);
  check("neither process ends", early.alive && late.alive);
  await surface.send(from, late.id, "tok-2-end");
  check("both go on", (await surface.check(early)).tokens.includes(2) || (await surface.check(late)).tokens.includes(2));
}

if (WHAT === "own-broker") {
  const before = await box.agent("before", { repo: OLD });
  await box.stopBroker();
  await box.startBroker({ repo: REPO });
  await before.stop();
  await box.stopBroker();
  const own = await box.agent("old-again", { repo: OLD });
  const health = (await box.post("/health", {}, { method: "GET", old: true })).data;
  check("an old session starts its broker on the migrated database", health.status === "ok" && !health.protocol, JSON.stringify(health));
  const neo = await box.agent("neo", { repo: REPO });
  await surface.send(neo, own.id, "tok-1-end");
  check("new to old", (await surface.check(own)).tokens.includes(1));
  await surface.send(own, neo.id, "tok-2-end");
  check("old to new, by polling", await until("delivered", async () => (await surface.check(neo)).tokens.includes(2), 8_000).then(() => true, () => false));
  check("the new session states the mismatch", (await neo.tool("cct", { action: "status" })).includes("older than this session"));
  await neo.stop();
  await own.stop();
  // Nobody told the sandbox about the broker that the old session started.
  for (const pid of listener(box.env.CCT_PORT)) process.kill(pid, "SIGTERM");
  await until("it ends", () => !listener(box.env.CCT_PORT).length);
}

if (WHAT === "disarmed") {
  const folder = join(box.root, "disarmed"), TOKEN = "token-of-this-test";
  cpSync(exportRef("018b41a"), folder, { recursive: true, verbatimSymlinks: true });
  renameSync(join(folder, "broker.ts"), join(folder, "broker.ts.pre-0.3.0"));
  writeFileSync(join(folder, "broker.ts"), `for (const k of Object.keys(process.env)) if (k.startsWith("CCT_") && k !== "CCT_DIR" && k !== "CCT_PORT") delete process.env[k];
await import("${pathToFileURL(join(REPO, "broker.ts"))}");
`);
  await box.stopBroker();
  check("cct lan-start", (await cct(box, REPO, ["lan-start", "--token", TOKEN, "--bind", "127.0.0.1"])).code === 0);
  await box.stopBroker("SIGKILL");
  // The address is left over from an earlier `cct lan-start`, which passed it on to its sessions.
  const old = await box.agent("old", { repo: folder, env: { CCT_TOKEN: TOKEN, CCT_HOST: "0.0.0.0" } });
  const health = (await box.post("/health", {}, { method: "GET", old: true })).data;
  same("an old session starts the new broker, as protected as before", `${health.protocol} ${health.auth}`, "2 lan");
  same("  on the stored address", JSON.parse(readFileSync(join(box.dir, "broker.json"), "utf8")).host, "127.0.0.1");
  check("  and works with it", (await surface.send(old, old.id, "tok-1-end")).ok && (await surface.check(old)).tokens.includes(1));
}

if (WHAT === "services") {
  await oldSession(box, "upgraded");
  await box.stopBroker();
  await box.startBroker({ repo: REPO });
  const call = (path: string, body: object = {}, method = "POST") => box.post(path, body, { old: true, method });
  check("a service registers without a token", (await call("/service/register", { id: "browser", name: "Browser", type: "http" })).ok);
  check("  and sends its heartbeat", (await call("/service/heartbeat", { id: "browser" })).ok);
  check("  and is listed", JSON.stringify((await call("/services", {}, "GET")).data).includes('"browser"'));
  check("cct config set strict on", (await cct(box, REPO, ["config", "set", "strict", "on"])).code === 0);
  check("cct restart", (await cct(box, REPO, ["restart"])).code === 0);
  const refused = await call("/service/heartbeat", { id: "browser" });
  check("strict: not without a token any more, and the refusal names the fix", refused.status === 401 && /local token/.test(refused.error ?? ""), JSON.stringify(refused));
}

if (WHAT === "cli") {
  const old = await box.agent("old", { repo: OLD }), name = /Peer name: (\S+)/.exec(await old.tool("cct_whoami"))![1];
  const status = await cct(box, REPO, ["status"]);
  check("status", status.code === 0 && status.all.includes(old.id), status.all);
  const sent = await cct(box, REPO, ["send", name, "tok-1-end"]);
  check("send", sent.code === 0, sent.all);
  check("  arrives", (await surface.check(old)).tokens.includes(1));
  const swap = await cct(box, REPO, ["restart"]);
  check("restart", swap.code === 0 && swap.all.includes("Broker started ("), swap.all);
  same("  the old session is there", (await box.post("/peer/list", { peer_id: "cli" })).data.peers.some((peer: any) => peer.id === old.id), true);
  await box.stopBroker();
  await box.startBroker({ repo: OLD });
  const kill = await cct(box, REPO, ["kill"]);
  check("kill", kill.code === 0 && !listener(box.env.CCT_PORT).length, kill.all);
}
await box.close();
finish();
