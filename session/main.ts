// The MCP server of one agent session: start, connection to the agent program, end.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, type JSONRPCMessage, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Runtime } from "../runtimes/types.ts";
import { BrokerClient } from "../shared/client.ts";
import { ensureBroker } from "../shared/ensure-broker.ts";
import { VERSION } from "../shared/version.ts";
import { SessionFiles } from "./files.ts";
import { alive } from "./host.ts";
import { Loop } from "./loop.ts";
import { Tools, toolList } from "./tools.ts";

const LOOK_MS = 5_000;

export async function main(runtime: Runtime): Promise<void> {
  const client = new BrokerClient(), files = new SessionFiles(runtime);
  files.clean();
  // The first state file, before anything can wait: without one, hooks take this session for one of 0.2.x.
  const loop = new Loop(client, runtime, files);
  const tools = new Tools(loop, () => process.kill(runtime.host.pid, "SIGTERM"));

  let stopping = false;
  // Nothing is lost, whenever this is cut off. Claude Code kills the process 0.5 s after the first signal.
  async function stop(): Promise<void> {
    if (stopping) return;
    stopping = true;
    try { await loop.stop(); } catch (error) { console.error(`CCT: ${(error as Error).stack}`); }
    process.exit(0);
  }
  process.stdin.once("end", stop).once("close", stop);
  process.stdout.once("error", stop);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, stop);

  const server = new Server({ name: "cct", version: VERSION }, { capabilities: { tools: {} }, instructions: runtime.instructions });
  const surface = { tools: toolList(runtime.tools) };
  server.setRequestHandler(ListToolsRequestSchema, async () => surface);
  server.setRequestHandler(CallToolRequestSchema, (request, extra) => tools.call(request.params.name, request.params.arguments, extra));
  server.oninitialized = () => { const info = server.getClientVersion(); if (info) runtime.onClient?.(info); };

  const transport = new StdioServerTransport();
  // Set before connect(), which keeps it: the SDK does not tell handlers about a cancel that comes after the answer.
  transport.onmessage = (message: JSONRPCMessage) => {
    if ("method" in message && message.method === "notifications/cancelled") {
      const id = message.params?.requestId;
      if (typeof id === "string" || typeof id === "number") loop.inbox.cancelled(id);
    }
  };
  const send = transport.send.bind(transport);
  transport.send = async (message: JSONRPCMessage) => {
    const id = "result" in message || "error" in message ? message.id : undefined;
    try { await send(message); } catch (error) { if (id !== undefined) loop.inbox.cancelled(id); throw error; }
    if (id !== undefined) loop.inbox.written(id);
  };
  await server.connect(transport);

  setInterval(() => { if (alive(runtime.host.pid)) loop.look(); else void stop(); }, LOOK_MS);
  try { await ensureBroker(client); } catch (error) { console.error(`CCT: ${(error as Error).message}`); }
  await loop.run();
}
