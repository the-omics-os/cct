// For the unit tests of the broker: a broker in this process with a clock that the test moves, and sessions without a program.
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failures } from "../harness/check.ts";
import { clockBroker } from "../harness/clock.ts";
import { type Reply, request } from "../harness/http.ts";

export interface Options { /** As a client of 0.2.x: no token and no version. */ old?: boolean; version?: string; headers?: Record<string, string>; ms?: number }
export type Answer = { ok: boolean; data?: any; error?: string; code?: string; details?: any; status: number };

export const brokerDir = () => realpathSync(mkdtempSync(join(tmpdir(), "cct-b-")));

/** `strict: false` lets clients of 0.2.x in, as on an upgraded database. */
export async function testBroker(config: object = { strict: false }) {
  const dir = brokerDir();
  writeFileSync(join(dir, "config.json"), JSON.stringify(config));
  const broker = await clockBroker({ dir }), token = readFileSync(join(dir, "token"), "utf8").trim();
  const { awakeNow } = await import("../../broker/presence.ts");
  let pids = 1_000;

  const headers = ({ old, version = "0.3.0", headers }: Options = {}) =>
    ({ "Content-Type": "application/json", ...old ? {} : { Authorization: `Bearer ${token}`, "X-CCT-Version": version, "X-CCT-Protocol": "2" }, ...headers });
  const answer = ({ status, json }: Reply): Answer => ({ ...json, status });
  const post = async (path: string, body: object, o?: Options) => answer(await request(broker.url + path, { headers: headers(o), body: JSON.stringify(body), ms: o?.ms }));
  const get = async (path: string, o?: Options) => answer(await request(broker.url + path, { method: "GET", headers: headers(o) }));

  /** A new connection. With the key of an earlier one it is the same session in another process. */
  async function session(key: string | null, fields: object = {}, o: Options = {}) {
    const pid = ++pids, pid_start = `start-${pid}`;
    const { ok, data, error } = await post("/register", { pid, pid_start, cwd: "/work", session_key: key, name: key ?? undefined, name_is_explicit: !!key, ...fields }, o);
    if (!ok) throw new Error(`register ${key}: ${error}`);
    const auth = { peer_id: data.id as string, peer_secret: data.secret as string }, call = { ...auth, pid, pid_start };
    return {
      id: auth.peer_id, pid, pid_start, auth, call, registered: data,
      post: (path: string, body: object = {}) => post(path, { ...call, ...body }, o),
      wait: async (body: object = {}) => (await post("/message/wait", { ...call, timeout_ms: 0, ...body }, o)).data,
      heartbeat: () => post("/heartbeat", call, o),
      unregister: () => post("/unregister", call, o),
    };
  }

  return {
    ...broker, dir, token, post, get, session,
    /** Time passes while the computer is awake: the broker looks at its clock at least every 10 s. */
    awake(ms: number): void {
      for (; ms > 0; ms -= 10_000) { broker.clock.advance(Math.min(ms, 10_000)); awakeNow(); }
    },
    async close(): Promise<void> {
      await broker.close();
      if (!failures()) rmSync(dir, { recursive: true, force: true });
    },
  };
}
