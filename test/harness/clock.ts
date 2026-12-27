// A broker in this process with a clock that the test moves: presence, expiry, retention, sleep. One per process.
//
//   const broker = await clockBroker();
//   broker.clock.advance(60_000); broker.housekeep();
//
// From 0.3.0 on this is startBroker() of broker/main.ts. The broker of 0.2.x has no such function: its file is loaded with a
// replaced Date, housekeep() is its sweep and clean() does nothing. Its SQL uses the real time.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { failures } from "./check.ts";
import { freePort, REPO } from "./env.ts";
import { request } from "./http.ts";

export interface ClockBroker {
  url: string; dir: string; port: number;
  clock: { now(): number; advance(ms: number): void };
  /** The work that the broker's timer does every 30 s, and the deletion of old rows. */
  housekeep(): void; clean(): void;
  close(): Promise<void>;
}
type Running = { port: number; housekeep(): void; clean(): void; close(): void | Promise<void> };
let used = false;

export async function clockBroker(o: { repo?: string; dir?: string; start?: number } = {}): Promise<ClockBroker> {
  if (used) throw new Error("one clockBroker per process");
  used = true;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cct-c-"))), dir = o.dir ?? join(root, ".cct"), port = await freePort();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of Object.keys(process.env)) if (name.startsWith("CCT_") && !name.startsWith("CCT_TEST_")) delete process.env[name];
  Object.assign(process.env, { HOME: root, CCT_DIR: dir, CCT_PORT: String(port), CCT_HOST: "127.0.0.1" });
  const RealDate = Date, began = performance.now(), first = o.start ?? Date.now();
  let moved = 0;
  const now = () => Math.round(first + performance.now() - began + moved);
  const main = join(o.repo ?? REPO, "broker/main.ts");
  const broker: Running = existsSync(main)
    ? await (await import(pathToFileURL(main).href)).startBroker({ dir, port, host: "127.0.0.1", now })
    : await oldBroker(join(o.repo ?? REPO, "broker.ts"), port, now);
  return {
    url: `http://127.0.0.1:${port}`, dir, port,
    clock: { now, advance: (ms) => { moved += ms; } },
    housekeep: () => broker.housekeep(), clean: () => broker.clean(),
    async close() {
      await broker.close();
      globalThis.Date = RealDate;
      if (!failures()) rmSync(root, { recursive: true, force: true }); else console.log(`     kept: ${root}`);
    },
  };
}

async function oldBroker(file: string, port: number, now: () => number): Promise<Running> {
  const RealDate = Date, realInterval = globalThis.setInterval, realListen = http.Server.prototype.listen;
  globalThis.Date = class extends RealDate {
    constructor(...args: any[]) { if (args.length) super(...args as [number]); else super(now()); }
    static now() { return now(); }
  } as DateConstructor;
  let sweep: (() => void) | undefined, server: http.Server | undefined;
  globalThis.setInterval = ((work: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms !== 30_000 || sweep) return realInterval(work, ms, ...rest);
    sweep = work;
    return realInterval(() => {}, 2 ** 30).unref();
  }) as typeof setInterval;
  http.Server.prototype.listen = function (this: http.Server, ...args: any[]) { server = this; return realListen.apply(this, args as any); } as typeof realListen;
  try {
    await import(pathToFileURL(file).href);
    while ((await request(`http://127.0.0.1:${port}/health`, { method: "GET" }).catch(() => null))?.status !== 200) await new Promise((ok) => setTimeout(ok, 25));
  } finally {
    globalThis.setInterval = realInterval;
    http.Server.prototype.listen = realListen;
  }
  if (!sweep || !server) throw new Error(`no broker of 0.2.x in ${file}`);
  const { housekeep, http: running } = { housekeep: sweep, http: server };
  return { port, housekeep, clean: () => {}, close: () => new Promise((ok) => { running.close(() => ok()); running.closeAllConnections(); }) };
}
