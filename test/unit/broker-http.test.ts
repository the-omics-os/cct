// What a request may look like, which token a call needs in which mode, and the form of the answers.
import http from "node:http";
import net from "node:net";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { check, finish } from "../harness/check.ts";
import { until } from "../harness/env.ts";
import { request } from "../harness/http.ts";
import { testBroker } from "./broker-helpers.ts";

const broker = await testBroker();
const { demandedToken, setAccess } = await import("../../broker/http.ts");
const { routes } = await import("../../broker/main.ts");
const { all, run } = await import("../../broker/db.ts");

const JSON_TYPE = { "Content-Type": "application/json" }, TOKEN = { Authorization: `Bearer ${broker.token}` };
const raw = (method: string, path: string, headers: Record<string, string> = {}, body?: string | Buffer) =>
  request(broker.url + path, { method, headers, body: body ?? (method === "POST" ? "{}" : undefined) });
const refused = async (name: string, status: number, code: string, method: string, path: string, headers: Record<string, string>, body?: string) => {
  const reply = await raw(method, path, headers, body);
  return check(name, reply.status === status && reply.json?.ok === false && reply.json.code === code && typeof reply.json.error === "string", `${reply.status} ${reply.text}`);
};
const registration = JSON.stringify({ pid: 1, pid_start: "x", cwd: "/" });
const me = await broker.session("http");

console.log("--- Web pages, proxies, foreign names");
for (const headers of [{ Origin: "http://evil.example" }, { Origin: "null" }, { Origin: "http://localhost:18700" }, { "Sec-Fetch-Site": "cross-site" }, { "Sec-Fetch-Site": "same-origin" }] as Record<string, string>[]) {
  let wrong = "";
  for (const key of [...Object.keys(routes), "OPTIONS /register", "GET /nothing"]) {
    const [method, path] = key.split(" ");
    for (const token of [{}, TOKEN]) {
      const reply = await raw(method, path, { ...JSON_TYPE, ...token, ...headers }, method === "POST" ? registration : undefined);
      if (reply.status !== 403 || reply.json.code !== "origin") wrong += ` ${key}: ${reply.status}`;
    }
  }
  check(`${JSON.stringify(headers)} is refused on every call, also with a token`, !wrong, wrong);
}
check("and nothing was stored", all("SELECT id FROM peers").length === 1);
check("Sec-Fetch-Mode alone passes: servers of 0.2.x send it", (await raw("GET", "/health", { "Sec-Fetch-Mode": "cors" })).status === 200);
for (const header of ["X-Forwarded-For", "Forwarded"]) {
  await refused(`${header} without a token: a proxy before an open broker`, 403, "proxy", "GET", "/health", { [header]: "for=10.0.0.1" });
  check(`${header} with a token passes`, (await raw("GET", "/health", { ...TOKEN, [header]: "for=10.0.0.1" })).status === 200);
}
for (const host of ["evil.example", "127.0.0.1.evil.example", "localhost.evil.example", "192.168.1.4", "mac.local:7888", "[::2]", "0.0.0.0"]) {
  await refused(`Host "${host}" is refused`, 403, "host", "GET", "/health", { Host: host });
}
const bare = await new Promise<string>((ok) => {
  let text = "";
  const socket = net.connect(broker.port, "127.0.0.1", () => socket.write("GET /health HTTP/1.0\r\n\r\n"));
  socket.on("data", (data) => { text += data; }).on("close", () => ok(text));
});
check("no Host at all is refused", bare.includes(" 403 ") && bare.includes('"code":"host"'), bare);
check("a foreign Host passes with a token", (await raw("GET", "/health", { ...TOKEN, Host: "mac.local:7888" })).status === 200);
for (const host of ["localhost", "LOCALHOST:1", "127.0.0.1:9", "127.9.9.9", "[::1]:7888"]) check(`Host "${host}" passes`, (await raw("GET", "/health", { Host: host })).status === 200);

console.log("--- Paths, types, bodies");
await refused("unknown path", 404, "not_found", "POST", "/nothing", JSON_TYPE);
await refused("known path, other method", 404, "not_found", "GET", "/register", {});
await refused("a removed path", 410, "gone", "POST", "/message/poll", JSON_TYPE);
check("a query does not hide a path", (await raw("GET", "/health?x=1")).status === 200);
for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data", "application/jsonp"]) await refused(`Content-Type ${type}`, 415, "content_type", "POST", "/register", { "Content-Type": type }, registration);
await refused("no Content-Type", 415, "content_type", "POST", "/register", {}, registration);
check("parameters of the type are allowed", (await raw("POST", "/register", { "Content-Type": "application/json; charset=utf-8" }, registration)).json.ok);
check("an external service may send any type while the broker is open", (await raw("POST", "/service/register", { "Content-Type": "text/plain" }, JSON.stringify({ id: "s", name: "S", type: "t" }))).json.ok);
for (const body of ["", "{", "[]", "null", "7", '"x"']) await refused(`body ${JSON.stringify(body)}`, 400, "bad_json", "POST", "/register", JSON_TYPE, body);
check("no refusal shows a stack", !/ at |node:/.test((await raw("POST", "/register", JSON_TYPE, "{")).text));

console.log("--- Size");
/** Sends `bytes` in pieces, with or without a declared length. `beforeEnd` runs when all but the last byte is written. */
const big = (bytes: number, declared: boolean, beforeEnd: () => Promise<void> | void = () => {}) => new Promise<{ status: number; text: string }>((ok) => {
  const req = http.request(`${broker.url}/register`, { method: "POST", agent: false, headers: { ...JSON_TYPE, ...declared ? { "Content-Length": bytes } : {} } }, (res) => {
    let text = "";
    res.on("data", (data) => { text += data; }).on("end", () => ok({ status: res.statusCode!, text }));
  }).on("error", () => ok({ status: 0, text: "" }));
  const piece = Buffer.alloc(65_536, "x");
  let left = bytes - 1;
  const more = async () => {
    while (left > 0) { const size = Math.min(left, piece.length); left -= size; if (!req.write(piece.subarray(0, size))) return void req.once("drain", more); }
    await beforeEnd();
    req.end("x");
  };
  void more();
});
setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void, memory = () => { gc(); return process.memoryUsage().arrayBuffers; }, before = memory();
let freed = 0;
for (const declared of [true, false]) {
  const { status, text } = await big(20_000_000, declared, async () => { await until("the memory is free again", () => memory() - before < 5_000_000, 2_000).then(() => freed++, () => {}); });
  check(`20 MB, ${declared ? "declared" : "in chunks"}: the client sees 413`, status === 413 && JSON.parse(text).code === "too_large", `${status} ${text}`);
}
check("and until then the broker keeps nothing of it", freed === 2);
check("40 MB: the connection is cut", (await big(40_000_000, false)).status === 0);
check("the next request works", (await me.heartbeat()).ok);
const exactly = JSON.stringify({ ...me.auth, summary: "" });
check("1 MiB is allowed", (await raw("POST", "/set-summary", JSON_TYPE, exactly.replace('""', `"${"s".repeat(1_048_576 - exactly.length)}"`))).json.ok);

console.log("--- Tokens");
/** For each call of the table: is it refused for lack of a token? */
async function walk(headers: Record<string, string>): Promise<string[]> {
  const without: string[] = [];
  for (const [key, route] of Object.entries(routes)) {
    if (route === "gone") continue;
    const [method, path] = key.split(" "), reply = await raw(method, path, { ...JSON_TYPE, ...headers });
    if (reply.status !== 401) without.push(key);
  }
  return without.sort();
}
check("only these calls are open; a new one needs a reason", Object.entries(routes).filter(([, route]) => route !== "gone" && route.access !== "token").map(([key]) => key.split(" ")[1]).sort().join(" ")
  === ["/health /heartbeat /list-peers /message/peek /message/read /message/send /message/send-cli /message/unread-count /pool/clear-idle /pool/create /pool/create-cli",
    "/pool/invite /pool/invite-cli /pool/join /pool/leave /pool/list /pool/propose-release /pool/release-status /pool/set-idle /pool/status /pool/update-metadata",
    "/pool/vote-release /register /service/heartbeat /service/register /services /set-summary /unregister"].join(" "));
const listed = (...access: string[]) => Object.entries(routes).filter(([, route]) => route !== "gone" && access.includes(route.access)).map(([key]) => key).sort();
check("open: without a token only the calls of 0.2.x answer", (await walk({})).join() === listed("public", "open").join() && listed("token").length > 3);
check("open: with a wrong token the same", (await walk({ Authorization: "Bearer nope" })).join() === listed("public", "open").join());
check("open: with the local token all", (await walk(TOKEN)).length === listed("public", "open", "token").length);
setAccess({ token: "", strict: true, local: broker.token });
check("strict: without a token only /health", (await walk({})).join() === "GET /health" && listed("public").join() === "GET /health");
check("strict: with the local token all", (await walk(TOKEN)).length === listed("public", "open", "token").length);
await refused("strict: a service has to send JSON", 415, "content_type", "POST", "/service/register", { ...TOKEN, "Content-Type": "text/plain" });
await refused("strict: a foreign Host is still refused", 403, "host", "GET", "/health", { Host: "evil.example" });
check("strict: /health says so", (await raw("GET", "/health")).json.data.auth === "strict");
const strictText = (await raw("POST", "/register", JSON_TYPE)).json.error;
setAccess({ token: "lan", strict: false, local: broker.token });
check("token: without one only /health, for every Host and behind a proxy", (await walk({ Host: "cct.example.org", "X-Forwarded-For": "10.0.0.1" })).join() === "GET /health");
check("token: a wrong one does not help", (await walk({ Authorization: "Bearer lan2" })).join() === "GET /health" && (await walk({ Authorization: "lan" })).join() === "GET /health");
check("token: the demanded one and the local one work", (await walk({ Authorization: "Bearer lan" })).length === (await walk(TOKEN)).length);
check("token: /health says lan", (await raw("GET", "/health")).json.data.auth === "lan");
const lanText = (await raw("POST", "/register", JSON_TYPE)).json.error;
check("both refusals say what to do", strictText.includes("restart this session") && lanText.includes("cct config set token <token>"), `${strictText} | ${lanText}`);
setAccess({ token: "", strict: false, local: broker.token });
check("`cli` without a token is an unknown peer", (await broker.post("/peer/list", { peer_id: "cli" }, { headers: { Authorization: "" } })).code === "unauthorized"
  && (await broker.post("/heartbeat", { peer_id: "cli", peer_secret: "" }, { old: true })).code === "peer_not_found");

console.log("--- Which token a broker demands");
const demands = (config: object, env: object, token: string) => check(`${JSON.stringify(config)} ${JSON.stringify(env)}: ${token || "none"}`, demandedToken(config, env as NodeJS.ProcessEnv) === token, demandedToken(config, env as NodeJS.ProcessEnv));
demands({}, {}, "");
demands({ token: "T" }, {}, "T");
demands({ token: "T", broker: "http://127.0.0.1:7888" }, {}, "T");
demands({ token: "T", broker: "http://10.0.0.1:7888" }, {}, "");
demands({ token: "T", broker: "http://127.0.0.1:7888", remote: true }, {}, "");
demands({ lan_token: "L" }, {}, "");
demands({ lan_token: "L", host: "0.0.0.0", token: "T" }, {}, "L");
demands({ lan_token: "L", token: "T" }, { CCT_HOST: "0.0.0.0" }, "L");
demands({ lan_token: "L", host: "0.0.0.0", token: "T" }, { CCT_TOKEN: "E" }, "E");
demands({ lan_token: "L", token: "T" }, { CCT_HOST: "0.0.0.0", CCT_LOCAL: "1" }, "T");

console.log("--- Unexpected errors");
run("PRAGMA query_only = ON");
const failed = await broker.post("/set-summary", { ...me.auth, summary: "secret text" });
run("PRAGMA query_only = OFF");
check("an internal error has HTTP 500 and says why", failed.status === 500 && failed.code === "internal" && /readonly/.test(failed.error!), JSON.stringify(failed));
const status = (await broker.get("/status")).data;
check("/status shows the call, not the message", /event=error class=Error sqlite=\d+ where="POST \/set-summary"$/.test(status.last_error), status.last_error);
await broker.close();
finish();
