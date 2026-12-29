// A computer that falls asleep while the broker starts: the wait must not end on waking, a moment before the broker answers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "cct-start-sleep-"));
const port = await new Promise<number>((resolve) => {
  const probe = createServer().listen(0, "127.0.0.1", () => { const { port } = probe.address() as AddressInfo; probe.close(() => resolve(port)); });
});
Object.assign(process.env, { CCT_DIR: dir, CCT_PORT: String(port), CCT_BROKER: `http://127.0.0.1:${port}` });
const { startBroker } = await import("../../shared/ensure-broker.ts");
const { BrokerClient, BrokerUnreachable } = await import("../../shared/client.ts");

test("the time asleep does not count when a session waits for the broker it started", async () => {
  const real = new BrokerClient(), now = Date.now;
  let asked = 0, asleep = 0;
  Date.now = () => now() + asleep;
  const client = {
    get: (path: "/health", options: object) => {
      if (asked++) return real.get(path, options);
      asleep = 17 * 60_000;
      return Promise.reject(new BrokerUnreachable("not up yet"));
    },
  } as unknown as InstanceType<typeof BrokerClient>;
  try {
    assert.ok((await startBroker({ ...process.env }, client)).pid);
    assert.ok(asked > 1);
  } finally {
    Date.now = now;
    for (let i = 0; i < 40; i++) {
      const answer = await real.get("/health", { timeoutMs: 1_000 }).catch(() => undefined);
      if (answer?.ok && answer.data.pid) { process.kill(answer.data.pid, "SIGTERM"); break; }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    rmSync(dir, { recursive: true, force: true });
  }
});
