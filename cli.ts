#!/usr/bin/env tsx
// The `cct` command: reads the arguments and calls what is in ops/.
import { broadcast, messages, peers, poolCreate, poolInvite, pools, send, services, status, whoami } from "./ops/commands.ts";
import { configCommand } from "./ops/config.ts";
import { Fail } from "./ops/files.ts";
import { install } from "./ops/install/index.ts";
import { kill, lanStart, restart, start } from "./ops/lifecycle.ts";
import { VERSION } from "./shared/version.ts";

const HELP = `CCT — Cross-Context Talk

Usage: cct <command> [args]

Commands:
  version                      Print the CCT version
  status [--json]              Show broker health, peers, and pools (--json: install/broker/os state)
  whoami                       Show this session's CCT peer ID and name
  peers                        List all registered peers
  pools                        List all active pools
  pool create <name> [--purpose "..."]  Create a new pool
  pool delete <name>           (Not in v1) Pool archival info
  pool invite <peer> <pool>    Add a peer to a pool
  send <peer> <message...>     Send a DM to a peer
  broadcast <pool> <message...>  Broadcast to a pool
  messages [--pool <name>]     Show recent messages
  services                     List registered infrastructure services
  wait [--max <s>]             Wait for a message to this session
  start [--local]              Start the broker (--local: end LAN mode)
  restart                      Replace the running broker without a gap
  lan-start [--token <t>] [--bind <addr>]  Serve other machines
  kill [--force]               Stop the broker
  config [show] | set <key> <value> | rm <key>  Show or set persistent config
  install [--project] [--claude|--codex|--os|--grok] [--dry-run] [--dev]    Register MCP + delivery integration
  uninstall [--project] [--claude|--codex|--os|--grok] [--dry-run]  Remove MCP + delivery integration
  help                         Show this help

Installation scope:
  No runtime flags: Claude Code plus detected Codex, os, and grok.
  Runtime flags may be combined. --project scopes only Claude; os uses global settings.

LAN mode:
  Host the broker:   cct lan-start --token <shared-secret>
  Join from client:  cct config set broker <ip>
                     cct config set token <shared-secret>

Env vars: CCT_HOST (bind addr), CCT_PORT, CCT_BROKER (connect addr), CCT_TOKEN`;

async function pool([command, ...args]: string[]): Promise<void> {
  if (command === "create") return poolCreate(args);
  if (command === "invite") return poolInvite(args);
  if (command === "delete") return console.log("Pool archival happens automatically when all members leave.");
  throw new Fail(`Unknown pool command: ${command}. Use: create, delete, invite`);
}

const COMMANDS: Record<string, (args: string[]) => unknown> = {
  status, whoami, peers, pools, pool, send, broadcast, messages, services,
  start, restart, kill, "lan-start": lanStart, config: configCommand,
  install: (args) => install("install", args),
  uninstall: (args) => install("uninstall", args),
};

const [name, ...args] = process.argv.slice(2);
try {
  if (name === undefined || ["help", "--help", "-h"].includes(name)) console.log(HELP);
  else if (["version", "--version", "-v"].includes(name)) console.log(VERSION);
  else if (Object.hasOwn(COMMANDS, name)) await COMMANDS[name](args);
  else throw new Fail(`Unknown command: ${name}. Run: cct help`);
} catch (error) {
  console.error(error instanceof Fail ? error.message : `Error: ${(error as Error).message}`);
  process.exit(1);
}
