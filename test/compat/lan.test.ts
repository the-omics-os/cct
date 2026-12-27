// test: cases foreign v0.2.4; foreign v0.2.10; beside; swaps
// A broker that serves other machines, reached through an address of this machine that is not loopback. M20: old sessions elsewhere,
// among them one whose process number means nothing here. M21: an old broker cannot settle beside the new one. 10 warm swaps.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { check, finish, skip } from "../harness/check.ts";
import { program, sleep, until } from "../harness/env.ts";
import { request } from "../harness/http.ts";
import { type Sandbox, sandbox } from "../harness/sandbox.ts";
import { surface } from "../harness/surface.ts";
import { exportRef } from "../harness/versions.ts";
import { cct, lanIp, REPO, same, shell } from "./helpers.ts";

const [WHAT = "foreign", REF = "v0.2.10"] = process.argv.slice(2), OLD = exportRef(REF), ip = lanIp(), TOKEN = "lan-token-of-this-test";
if (!ip) { skip(`lan ${WHAT}`, "this machine has no address beside loopback"); finish(); }
const box = await sandbox({ broker: OLD, server: OLD });
const network = { CCT_HOST: "0.0.0.0", CCT_TOKEN: TOKEN };
const remote = (box: Sandbox, key: string) => {
  const dir = join(box.root, key, ".cct");
  mkdirSync(dir, { recursive: true });
  return { CCT_BROKER: `http://${ip}:${box.env.CCT_PORT}`, CCT_TOKEN: TOKEN, CCT_DIR: dir };
};
const call = async (path: string, body: object = {}, host = ip, headers: Record<string, string> = { Authorization: `Bearer ${TOKEN}` }) =>
  (await request(`http://${host}:${box.env.CCT_PORT}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) }));
const listening = () => spawnSync("lsof", ["-nP", `-iTCP:${box.env.CCT_PORT}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);

if (WHAT === "foreign") {
  await box.startBroker({ env: network });
  const a = await box.agent("elsewhere-a", { env: remote(box, "elsewhere-a") }), b = await box.agent("elsewhere-b", { env: remote(box, "elsewhere-b") });
  await box.stopBroker();
  await box.startBroker({ repo: REPO, env: network });
  const connection = { pid: 999_983, pid_start: "Thu_Jan__1_00:00:00_1970" };
  const { data } = (await call("/register", { ...connection, cwd: "/elsewhere", session_key: "foreign", name: "foreign" })).json;
  const auth = { peer_id: data.id, peer_secret: data.secret };
  // The broker looks every 30 s. It is asked every second, because the next heartbeat would hide that somebody was taken for gone.
  const everybody = { "the foreign process": data.id, a: a.id, b: b.id }, lost: string[] = [];
  for (let second = 1; second <= 36; second++) {
    await sleep(1_000);
    const online = (await call("/list-peers")).json.data.map((peer: any) => peer.id);
    for (const [name, id] of Object.entries(everybody)) if (!online.includes(id)) lost.push(`${name} after ${second} s`);
    if (second % 9 === 0) await call("/heartbeat", { ...auth, ...connection });
  }
  check("a peer with a foreign process number and the old sessions of other machines are online all the time", !lost.length && a.alive && b.alive, lost.join(", "));
  const sent = await surface.send(a, b.id, "tok-1-end"), got = await surface.check(b);
  check("they talk as before", got.tokens.includes(1), `${sent.text}\n${got.text}`);
  same("without the token nothing works", (await call("/list-peers", {}, ip, {})).status, 401);
}

if (WHAT === "beside") {
  await box.startBroker({ repo: REPO, env: network });
  const old = async (ref: string) => {
    const child = spawn(process.execPath, program(exportRef(ref), "broker"), { env: shell(box, { CCT_HOST: "127.0.0.1" }), cwd: box.work, stdio: "ignore" });
    box.record(child.pid!);
    await until("it gives up", () => child.exitCode !== null || child.signalCode !== null, 4_000).catch(() => {});
    const gone = child.exitCode !== null || child.signalCode !== null;
    if (!gone) child.kill("SIGKILL");
    return gone;
  };
  for (const ref of ["v0.2.4", "v0.2.10", "018b41a"]) {
    check(`a broker of ${ref} that starts here leaves`, await old(ref));
    same("  local requests still reach the new one", (await call("/list-peers", {}, "127.0.0.1", {})).status, 401);
  }
  // An old broker that won the port on loopback, as in the gap of a swap: the new one must not take the network address alone.
  await box.stopBroker();
  await box.startBroker({ repo: OLD });
  const second = spawnSync(process.execPath, program(REPO, "broker"), { env: shell(box, { ...network, CCT_DIR: join(box.dir, "other") }), cwd: box.work, encoding: "utf8", timeout: 10_000 });
  check("with loopback taken the new LAN broker does not start", second.status === 3 && /is taken/.test(second.stderr), `${second.status} ${second.stderr}`);
  same("  and holds no address", listening().length, 1);
}

if (WHAT === "swaps") {
  if (process.platform !== "darwin") skip("10 swaps in LAN mode", "macOS only");
  else {
    await box.startBroker({ env: network });
    const steady = await box.agent("steady", { env: remote(box, "steady") });
    const results: string[] = [];
    let good = 0;
    for (let i = 0; i < 10; i++) {
      // The settings are stored beside the running old broker, then the restart applies them.
      const stored = await cct(box, REPO, ["lan-start", "--token", TOKEN]);
      const swap = await cct(box, REPO, ["restart"], {});
      const health = (await request(`http://127.0.0.1:${box.env.CCT_PORT}/health`, { method: "GET" })).json.data;
      if (swap.code === 0 && health.protocol === 2 && health.auth === "lan" && listening().length === 1) good++;
      else results.push(`${stored.all}${swap.all}`);
      await box.stopBroker();
      if (i < 9) await box.startBroker({ repo: OLD, env: network });
    }
    check("10 of 10: the new broker holds both addresses with the token", good === 10, results.join("\n"));
    check("the old session elsewhere lives on", steady.alive);
  }
}
await box.close();
finish();
