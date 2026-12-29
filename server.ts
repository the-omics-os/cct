#!/usr/bin/env tsx
// The MCP server that agent programs start for each session.
import { adapter } from "./runtimes/index.ts";
import { main } from "./session/main.ts";

await main(adapter());
