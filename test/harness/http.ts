// One HTTP request without pooling or default headers, so that a test sends exactly what it means to send.
import http from "node:http";

export interface Reply { status: number; headers: http.IncomingHttpHeaders; text: string; json: any }

export function request(url: string, o: { method?: string; headers?: Record<string, string>; body?: string | Buffer; ms?: number; agent?: http.Agent } = {}): Promise<Reply> {
  return new Promise((ok, fail) => {
    const req = http.request(url, { method: o.method ?? "POST", headers: o.headers, agent: o.agent ?? false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk)).on("error", fail).on("end", () => {
        const text = Buffer.concat(chunks).toString();
        let json: any;
        try { json = JSON.parse(text); } catch { /* Not JSON. */ }
        ok({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.setTimeout(o.ms ?? 15_000, () => req.destroy(new Error(`no answer from ${url}`)));
    req.on("error", fail);
    req.end(o.body);
  });
}
