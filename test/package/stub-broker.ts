// A broker that follows the shared interfaces only: lock, port, broker.json, waiting line, health and exit codes.
// Tests copy it over broker.ts in a copy of the package. CCT_DIR/stub.json says how it behaves.
import { appendFileSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const dir = process.env.CCT_DIR!;
const json = (name: string): any => { try { return JSON.parse(readFileSync(join(dir, name), "utf8")); } catch { return {}; } };
/** old: as 0.2.x. auth: of /health. sessions: client versions in /status. version: of /health. fail: exit 1. ignoreTerm: survive SIGTERM. slow: ms before it waits. */
const stub = json("stub.json"), config = json("config.json");
const port = Number(process.env.CCT_PORT);
const local = process.env.CCT_LOCAL === "1";
const host = local ? "127.0.0.1" : process.env.CCT_HOST ?? config.host ?? "127.0.0.1";
const token: string = process.env.CCT_TOKEN ?? (config.host || process.env.CCT_HOST ? config.lan_token : undefined) ?? config.token ?? "";

if (stub.fail) {
  console.error("CCT broker not started: the stub was told to fail");
  process.exit(1);
}
const names = Object.keys(process.env).filter((name) => name.startsWith("CCT_"));
writeFileSync(join(dir, "stub-env.json"), JSON.stringify(Object.fromEntries(names.map((name) => [name, process.env[name]]))));
appendFileSync(join(dir, "stub-starts"), `${process.pid}\n`);

const calls: string[] = [];
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => { body += chunk; }).on("end", () => {
    const reply = (status: number, value: object) => {
      response.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
      response.end(JSON.stringify(value));
    };
    const ok = (data: unknown) => reply(200, { ok: true, data });
    const health = stub.old ? { status: "ok", peers: 0, pools: 0 }
      : { status: "ok", peers: 0, pools: 0, service: "cct-broker", version: stub.version ?? "0.3.0", protocol: 2, pid: process.pid, schema: 1, auth: stub.auth ?? "open" };
    if (request.url === "/health") return ok(health);
    if (token && request.headers.authorization !== `Bearer ${token}`) return reply(401, { ok: false, error: "unauthorized" });
    if (body && body !== "{}") {
      calls.push(`${request.url} ${body}`);
      writeFileSync(join(dir, "stub-calls"), calls.join("\n"));
    }
    const peer = { id: "aaaaaaaa", name: "ann", runtime: "claude", state: "online", last_seen: new Date().toISOString(), waker: true };
    const answers: Record<string, unknown> = {
      "/status": { ...health, sessions: (stub.sessions ?? []).map((client_version: string | null) => ({ client_version })) },
      "/list-peers": [],
      "/peer/list": { peers: [{ ...peer, cwd: "/w", git_branch: "main", summary: "", pools: ["demo"] }] },
      "/pool/info": { pools: [{ id: "p1", name: "demo", purpose: "", members: [{ ...peer, role: "creator" }], my_claims: [] }] },
      "/pool/create": { pool_id: "p1", name: "demo" },
      "/pool/invite": { members: 2, targets: [{ query: "ann", id: peer.id, name: peer.name, result: "added", state: "online" }] },
      "/message/send": { message_id: 7, pool: null, urgency: "now", recipients: [peer] },
    };
    if (request.url! in answers) ok(answers[request.url!]);
    else reply(404, { ok: false, error: "not found", code: "not_found" });
  });
});

const waitMs = Number(process.env.CCT_WAIT_PORT_MS ?? 0);
await new Promise((ok) => setTimeout(ok, stub.slow ?? 0));
if (waitMs && !stub.old) appendFileSync(join(dir, "broker.log"), `${new Date().toISOString()} info event=waiting pid=${process.pid}\n`);
const deadline = Date.now() + waitMs;
let lock: DatabaseSync | undefined;

function again(code: number): void {
  if (Date.now() >= deadline) process.exit(code);
  setTimeout(start, 20);
}

function start(): void {
  if (!stub.old && !lock) {
    const db = new DatabaseSync(join(dir, "broker.lock.db"));
    try {
      db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS held(x); COMMIT");
      lock = db;
    } catch {
      db.close();
      return again(4);
    }
  }
  server.once("error", () => again(3));
  server.listen(port, host, () => {
    server.removeAllListeners("error");
    if (stub.old) return;
    writeFileSync(join(dir, "broker.json"), JSON.stringify({ pid: process.pid, port, host, version: "0.3.0", protocol: 2 }));
    try { unlinkSync(join(dir, "broker.stopped")); } catch {}
  });
}

process.on("SIGTERM", () => { if (!stub.ignoreTerm) process.exit(0); });
start();
