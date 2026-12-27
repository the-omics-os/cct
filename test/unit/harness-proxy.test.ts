// The proxy of the harness against a stub: idle cut, 502, Host, dropped connection.
import http from "node:http";
import { check, finish } from "../harness/check.ts";
import { freePort } from "../harness/env.ts";
import { request } from "../harness/http.ts";
import { startProxy } from "../harness/proxy.ts";

const upstream = await freePort(), listen = await freePort();
const seen: string[] = [];
const stub = () => new Promise<http.Server>((ok) => {
  const server = http.createServer((req, res) => { seen.push(req.headers.host ?? ""); if (req.url !== "/park") res.end('{"ok":true}'); });
  server.listen(upstream, "127.0.0.1", () => ok(server));
});
let server = await stub();
const proxy = await startProxy({ listen, upstream, idleMs: 300, host: "cct.example.test" });
const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
const call = (path: string) => request(proxy.url + path, { body: "{}", agent }).then((reply) => reply.status, (error) => error.code as string);

check("passes a request on", await call("/x") === 200);
check("with the public Host name", seen.at(-1) === "cct.example.test", seen.at(-1));
check("cuts an idle request", await call("/park") === "ECONNRESET");
proxy.settings.idleAnswer = 504;
check("or answers 504", await call("/park") === 504);
check("notes how long a request was held", proxy.log.at(-1)!.path === "/park" && proxy.log.at(-1)!.ms >= 290, JSON.stringify(proxy.log.at(-1)));
server.closeAllConnections();
await new Promise((ok) => server.close(ok));
check("answers 502 while the broker is away", await call("/x") === 502);
server = await stub();
await call("/x");
proxy.settings.dropReused = 1;
const before = seen.length;
check("drops a request on a reused connection before the broker sees it", await call("/x") === "ECONNRESET" && seen.length === before);
check("and passes the repeated one", await call("/x") === 200);
agent.destroy();
await proxy.close();
server.closeAllConnections();
server.close();
finish();
