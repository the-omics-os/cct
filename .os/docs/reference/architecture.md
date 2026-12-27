---
kind: reference
owner: cewinharhar
sources: [broker.ts, broker/**, server.ts, session/**, runtimes/**, shared/**, ops/**, docs/ARCHITECTURE.md]
verified: fc568373924c
updated: 2026-12-27
---

# CCT architecture

Real-time inter-session communication for coding agents: Claude Code, Codex CLI, os and grok. Sessions collaborate
through named pools without experimental or gated features.

```
Claude ─┐
Codex  ─┼─ MCP ─► session server ── HTTP ──► broker (SQLite) ◄── cct command, services
grok   ─┘              │                        ▲
os ── pi-mcp-adapter ──┘                        │ LAN or proxy: other machines
                       └─► state file ─► hooks, wait.sh
```

## Key concepts

- **Peer:** one conversation of an agent. It has a name, ID, runtime, summary, folder and branch.
- **Pool:** a named group of peers with a purpose, members and task claims.
- **Service:** an infrastructure program (for example a browser server) registered with the broker for discovery.
- **Peer name:** `CCT_PEER_NAME`, or generated from the folder (Claude Code) or the runtime, plus four characters.
- **State file:** `sessions/<key>.<server pid>.state`, what hooks and waiters read. The old flag file
  `flags/<peer>.unread` (`total|entries|epoch-ms`) is still written for status lines and the os footer.

## Project structure

```
broker.ts, broker/    HTTP broker: storage, migration, identity, presence, wait, messages, pools, legacy calls
server.ts, session/   MCP stdio server of one session: identity, wait loop, acknowledgement, tools
runtimes/             one adapter per agent program
cli.ts, ops/, bin/    the cct command: install, start, stop, configuration
shared/               wire types, constants, message rules and texts, client, paths, hook table
hook*.sh, wait.sh     hooks and waiter (bash)
os-extension.ts       os identity and automatic body delivery
os-mcp-extension.ts   outgoing cards around the original adapter
scripts/build.mjs     bundles server, broker and command into dist/
test/                 see package.json and test/run.mjs
```

## Broker

`broker/main.ts` holds the table of endpoints and their token rule; the SQL is in `broker/schema.ts`. Design
reasons: ARCHITECTURE D21 to D33.

## Runtime directory

`~/.cct/` (0700, files 0600): `cct.db`, `config.json`, `token`, `backups/`, `broker.json`, `broker.stopped`,
`broker.log`, `broker.err`, `install.json`, `current`, `sessions/`, `fired/`, `pidmaps/`, `flags/`.

## Dependencies

- `@modelcontextprotocol/sdk@1.30.1` and `tsx@4.23.15`, exact runtime pins
- `node:sqlite`, built in; Node.js 22.19.0 or newer
- os presentation wrapper: the separately installed `pi-mcp-adapter@2.33.0`
- No external services

## Sister projects

CCT is one of five agent-infrastructure tools. Each works alone; they collaborate when co-present.

| Project | What | Port | Runtime dir |
|---------|------|------|-------------|
| **CCT** (this) | Agent-to-agent messaging + service discovery | `:7888` | `~/.cct/` |
| **CCP** | Session-aware Playwright browser multiplexer | `:8931` | `~/.ccp/` |
| **CCC** | Secure peer-to-peer protocol library (identity, signing, encryption) | none | `~/.ccc/` |
| **CCI** | Browser to source code bridge (React component inspection, CCP plugin) | none | `~/.cci/` |
| **CCS** | Session and plan search CLI | none | `~/.cache/ccs/` |

**CCT to CCP:** CCT provides the service registry CCP registers with; agents see CCP health with `cct`
`action: services`. The `@browser` pool is created by agents, not CCP. CCP is a service, not a peer: it uses only the
`/service/*` endpoints, which need the token in strict and LAN mode.

**CCT to CCC:** CCT does not depend on CCC today.

**CCT to CCI:** none. CCI is a CCP plugin. Agents could broadcast CCI selections to a pool, but that is not
implemented.

**CCT to CCS:** CCS could index CCT pool activity and message history; `~/.cct/cct.db` is a candidate data source.
No integration exists yet.

**Design rule:** CCT never depends on CCP, CCI or CCS. It offers messaging and service discovery that others
consume optionally.

## Process lifecycle

A session server ends when its input closes, on a signal, or when the agent process is gone (checked every 5 s). It
then unregisters, which is bounded to a few hundred milliseconds; the peer goes offline and keeps its mail, name and
pools. A session never ends because the broker is away.

`ensureBroker` (`shared/ensure-broker.ts`) starts a broker when a session or command finds none, never for a remote
broker. It never stops or replaces one.

## Service discovery

Services register with `POST /service/register` and send `POST /service/heartbeat`; one that is silent for 60 s is
shown as `down`. Agents list them with `cct` `action: services`. In strict mode and LAN mode a service needs the
token.
