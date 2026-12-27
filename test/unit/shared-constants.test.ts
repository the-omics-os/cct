import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

for (const name of Object.keys(process.env)) if (name.startsWith("CCT_")) delete process.env[name];
const dir = mkdtempSync(join(tmpdir(), "cct-constants-"));
process.env.CCT_DIR = dir;
process.env.HOME = dir;
const { brokerAddress, readConfig } = await import("../../shared/constants.ts");
after(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => { for (const name of ["config.json", "broker.json", "token"]) rmSync(join(dir, name), { force: true }); });

const write = (name: string, value: unknown) => writeFileSync(join(dir, name), typeof value === "string" ? value : JSON.stringify(value));

let loads = 0;
/** The module as a new process sees it: its constants are computed at import. */
async function load(env: Record<string, string> = {}): Promise<typeof import("../../shared/constants.ts")> {
  Object.assign(process.env, env);
  try {
    return await import(`../../shared/constants.ts?load=${++loads}`);
  } finally {
    for (const name of Object.keys(env)) delete process.env[name];
  }
}

test("address of the broker", () => {
  const local = { url: "http://127.0.0.1:7888", port: 7888, remote: false };
  const table: [string | undefined, object][] = [
    [undefined, local],
    ["", local],
    ["localhost", { url: "http://localhost:7888", port: 7888, remote: false }],
    ["127.0.0.1:9000", { url: "http://127.0.0.1:9000", port: 9000, remote: false }],
    ["http://127.8.9.1:9000/", { url: "http://127.8.9.1:9000", port: 9000, remote: false }],
    ["http://[::1]:9000", { url: "http://[::1]:9000", port: 9000, remote: false }],
    ["192.168.1.5", { url: "http://192.168.1.5:7888", port: 7888, remote: true }],
    ["office:9000", { url: "http://office:9000", port: 9000, remote: true }],
    ["https://cct.example.com", { url: "https://cct.example.com", port: 443, remote: true }],
    ["https://cct.example.com/broker/", { url: "https://cct.example.com/broker", port: 443, remote: true }],
    ["http://cct.example.com", { url: "http://cct.example.com", port: 80, remote: true }],
    ["http://127.0.0.1.example.com:9000", { url: "http://127.0.0.1.example.com:9000", port: 9000, remote: true }],
    ["http://localhost@example.com", { url: "http://localhost@example.com", port: 80, remote: true }],
    ["::1", { url: "http://::1", port: 7888, remote: true }],
  ];
  for (const [broker, expected] of table) {
    assert.deepEqual(brokerAddress({}, { broker }), expected, broker);
    if (broker) assert.deepEqual(brokerAddress({ CCT_BROKER: broker }, { broker: "http://other:1" }), expected, broker);
  }
  assert.deepEqual(brokerAddress({ CCT_PORT: "9001" }, {}), { url: "http://127.0.0.1:9001", port: 9001, remote: false });
  assert.deepEqual(brokerAddress({ CCT_PORT: "9001" }, { broker: "office" }), { url: "http://office:9001", port: 9001, remote: true });
  assert.equal(brokerAddress({}, { broker: "http://127.0.0.1:9000", remote: true }).remote, true);
});

test("a missing or damaged config.json is empty", () => {
  assert.deepEqual(readConfig(), {});
  for (const text of ["", "{", "null", "7"]) { write("config.json", text); assert.deepEqual(readConfig(), {}, text); }
  write("config.json", { token: "x" });
  assert.deepEqual(readConfig(), { token: "x" });
});

test("BROKER_TOKEN: CCT_TOKEN, config.json, then the token file of a living local broker", async () => {
  const token = async (env?: Record<string, string>) => (await load(env)).BROKER_TOKEN;
  assert.equal(await token(), "");
  write("token", "filetoken\n");
  assert.equal(await token(), "", "no broker.json");
  write("broker.json", { pid: process.pid, port: 7888 });
  assert.equal(await token(), "filetoken");
  assert.equal(await token({ CCT_PORT: "9001" }), "", "another port");
  assert.equal(await token({ CCT_BROKER: "http://office:7888" }), "", "another machine");
  write("config.json", { remote: true });
  assert.equal(await token(), "", "a tunnel");
  write("config.json", { token: "configured" });
  assert.equal(await token(), "configured");
  assert.equal(await token({ CCT_TOKEN: "environment" }), "environment");
});

test("the names that code of 0.2.x imports keep their meaning", async () => {
  write("config.json", { broker: "http://office:9000" });
  const remote = await load({ CCT_HOST: "0.0.0.0" });
  assert.deepEqual([remote.BROKER_URL, remote.IS_REMOTE, remote.BROKER_PORT, remote.BROKER_BIND_HOST], ["http://office:9000", true, 7888, "0.0.0.0"]);
  const local = await load({ CCT_BROKER: "127.0.0.1:9000", CCT_PORT: "9000" });
  assert.deepEqual([local.BROKER_URL, local.IS_REMOTE, local.BROKER_PORT, local.BROKER_BIND_HOST], ["http://127.0.0.1:9000", false, 9000, "127.0.0.1"]);
  assert.deepEqual([local.CCT_DIR, local.DB_PATH, local.PIDMAP_DIR, local.FLAGS_DIR, local.CONFIG_PATH],
    [dir, ...["cct.db", "pidmaps", "flags", "config.json"].map((name) => join(dir, name))]);
  assert.deepEqual([local.POLL_INTERVAL_MS, local.HEARTBEAT_INTERVAL_MS, local.STALE_CHECK_INTERVAL_MS, local.PEER_SECRET_LENGTH, local.PEER_ID_LENGTH],
    [2_000, 15_000, 30_000, 32, 8]);
});
