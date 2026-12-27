// A reverse proxy as it stands before a remote broker: it cuts idle requests, answers 502 while the broker is away,
// passes on another Host name and drops connections. Every request must be answered or cut; it repeats none by itself.
import http from "node:http";
import type net from "node:net";

export interface Proxy {
  url: string;
  /** May be changed at any time. `dropReused`: how many of the next requests on a reused connection are dropped unanswered. */
  settings: { upstream: number; idleMs: number; idleAnswer: "close" | 504; host?: string; dropReused: number };
  /** Requests that were passed on, with their path and how long the broker held them; `status` 0: cut or dropped. */
  log: { path: string; status: number; ms: number }[];
  close(): Promise<void>;
}

export async function startProxy(o: { listen: number; upstream: number; idleMs?: number; idleAnswer?: "close" | 504; host?: string }): Promise<Proxy> {
  const settings: Proxy["settings"] = { upstream: o.upstream, idleMs: o.idleMs ?? 60_000, idleAnswer: o.idleAnswer ?? "close", host: o.host, dropReused: 0 };
  const log: Proxy["log"] = [];
  const uses = new WeakMap<net.Socket, number>();
  const server = http.createServer((req, res) => {
    const began = performance.now(), nth = (uses.get(req.socket) ?? 0) + 1;
    uses.set(req.socket, nth);
    const note = (status: number) => { log.push({ path: req.url ?? "", status, ms: Math.round(performance.now() - began) }); };
    if (nth > 1 && settings.dropReused > 0) { settings.dropReused--; note(0); req.socket.destroy(); return; }
    const answer = (status: number) => { note(status); res.writeHead(status, { "Content-Type": "text/html" }); res.end(`<h1>${status}</h1>`); };
    const upstream = http.request({
      host: "127.0.0.1", port: settings.upstream, method: req.method, path: req.url, agent: false,
      headers: { ...req.headers, host: settings.host ?? req.headers.host },
    });
    let over = false;
    const idle = setTimeout(() => {
      over = true;
      upstream.destroy();
      if (settings.idleAnswer === 504) answer(504); else { note(0); req.socket.destroy(); }
    }, settings.idleMs);
    upstream.on("response", (reply) => { clearTimeout(idle); over = true; note(reply.statusCode ?? 0); res.writeHead(reply.statusCode ?? 0, reply.headers); reply.pipe(res); reply.on("error", () => res.destroy()); });
    upstream.on("error", () => { clearTimeout(idle); if (!over && !req.socket.destroyed) answer(502); });
    res.on("close", () => { clearTimeout(idle); if (!res.writableFinished) upstream.destroy(); });
    req.pipe(upstream);
  });
  server.keepAliveTimeout = 65_000;
  await new Promise<void>((ok, fail) => server.once("error", fail).listen(o.listen, "127.0.0.1", ok));
  return {
    url: `http://127.0.0.1:${o.listen}`, settings, log,
    close: () => new Promise((ok) => { server.close(() => ok()); server.closeAllConnections(); }),
  };
}
