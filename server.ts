#!/usr/bin/env tsx
// The MCP server that agent programs start for each session.
import { adapter } from "./runtimes/index.ts";
import { main } from "./session/main.ts";

const runtime = adapter();
if (typeof runtime === "string") {
  process.env.CCT_RUNTIME = runtime;
  await import("./runtimes/old-server.ts");
} else await main(runtime);
