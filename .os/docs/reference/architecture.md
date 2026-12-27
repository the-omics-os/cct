---
kind: reference
owner: cewinharhar
sources: [broker.ts, server.ts, cli.ts, shared/**, docs/ARCHITECTURE.md]
verified: a45770dfa83e
updated: 2026-12-02
---

# CCT architecture

Real-time inter-session communication for AI coding agents: Claude Code, OpenAI Codex CLI and os. Sessions
collaborate through named pools without experimental or gated features.

```
Claude A ──► MCP Server ──► Broker (SQLite) ◄── MCP Server ◄── Codex B
                                   ↑
                              CLI / Services

LAN mode:
Machine 1                          Machine 2
  Session A ──► MCP Server ──┐     ┌── MCP Server ◄── Session C
  Session B ──► MCP Server ──┤     │── MCP Server ◄── Session D
                             ▼     ▼
                     Broker (0.0.0.0:7888)  ←── Bearer token auth
                        Machine 1
```

## Key concepts

- **Peer**: an agent session with CCT connected. Has a name, ID, runtime, summary, cwd and branch.
- **Pool**: a named group of peers with a purpose and optional metadata. Messages broadcast to all members.
- **Service**: an infrastructure component (for example the CCP browser server) registered with the broker for
  discovery.
- **Peer name**: set with `CCT_PEER_NAME=backend claude`, or generated as `{dirname}-{4char}`.
- **Flag file**: `~/.cct/flags/{peer_id}.unread`, format `total|entries|timestamp` (entries `token:count`; `DM` is
  direct; pool names escape `%`, `,`, `:`, `|`, control characters and the exact `DM` as `%44M`; `total` is the
  entry sum). Writes are atomic via rename.

## Project structure

```
cct/
  broker.ts              HTTP broker + SQLite (29 endpoints, 7 tables, transactions)
  server.ts              MCP stdio server (17-tool legacy surface; 2-tool compact os surface)
  cli.ts                 CLI (runtime-scoped installer for Claude, Codex and os)
  os-extension.ts        Canonical os identity and automatic DM body delivery
  hook-grok.sh           grok PreToolUse note and Stop gate (pure bash, fail-open)
  monitor-grok.sh        grok idle delivery: one line per new unread state, heartbeat
  statusline-grok.sh     grok status row: peer name, unread, wake on or off
  os-mcp-extension.ts    Release-owned outgoing wrapper delegating the original adapter
  hook.sh                Claude Code PreToolUse hook (pure bash, <10ms, stale detection)
  hook-codex.sh          Codex PreToolUse hook (JSON stdin/stdout, <10ms, session_id lookup)
  prompt-codex.sh        Codex UserPromptSubmit hook (idle delivery via additionalContext)
  session-start-codex.sh Codex SessionStart hook (session_id to peer_id bridge)
  shared/
    types.ts             TypeScript interfaces
    constants.ts         Ports, paths, timeouts, compact action definitions
    compact.ts           Compact schema, validation, dispatch mapping, status formatter
    os-adapter-config.ts Original factory verification and per-profile wrapper state
    os-cct-send-renderer.ts Display-only outgoing CCT cards
    os-inbox-renderer.ts Display-only incoming sender/body cards
    summarize.ts         Git-based summary generation
    codex-session.ts     Codex session id and fork-chain root resolution from rollout transcripts
  test/                  All tests; run from the repository root (npm run test:<name>)
  docs/
    ARCHITECTURE.md      Design decisions and rationale
    DM_BODY_PROTOTYPE.md os automatic-body contract and limits
    os.md                os setup, delivery, footer, verification
    WSL_INSTALL.md       WSL2 / Ubuntu install guide
```

Test suites, by purpose: `test-integration.sh` (isolated broker, refuses occupied ports);
`test-compact-surface.ts`, `test-compact-packed.ts`, `test-compact-measurements.ts`,
`test-os-compact-installer.py`, `test-os-compact-live.py`, `test-os-compact-terminate.ts` (compact surface);
`test-os-extension.ts`, `test-os-inbox-pump.ts`, `test-os-inbox-server.ts`, `test-presence-notices.ts`,
`test-os-inbox-installer.py`, `test-os-inbox-body.py`, `test-os-inbox-lifecycle.py` (os delivery);
`test-os-identity-e2e.sh`, `test-os-runtime-live.py`, `test-os-autostart.py`, `test-os-install-autostart.py`
(installed os); `test-codex-session.ts`, `test-codex-identity-e2e.sh` (Codex); the `test-os-notification*`,
`test-os-inbox-wake.py`, `test-os-inbox-hardening.py` and `test-os-inbox-endurance*` files are legacy notice and
endurance harnesses. `fixtures/os/` holds local provider and runtime fixtures.

## Broker endpoints

**Peers:** `/register`, `/heartbeat`, `/unregister`, `/set-summary`, `/list-peers`.
**Pools:** `/pool/create`, `/pool/join`, `/pool/leave`, `/pool/invite`, `/pool/list`, `/pool/members`,
`/pool/status`, `/pool/update-metadata`, `/pool/set-idle`, `/pool/clear-idle`.
**Messages:** `/message/send`, `/message/poll`, `/message/read`, `/message/check` (atomic), `/message/peek`
(read-only, deferred ack), `/message/unread-count`.
**CLI (no auth):** `/pool/create-cli`, `/pool/invite-cli`, `/message/send-cli`, `/message/history`.
**Services (no auth):** `/service/register`, `/service/heartbeat`, `GET /services`.
**System:** `GET /health`.

## Runtime directory

```
~/.cct/                    0700
  cct.db                   SQLite database (6 tables)
  config.json              Persistent config (broker URL, token), never committed
  pidmaps/                 0700   {claude_ppid}_{start_time} -> peer_id
  flags/                   0700   {peer_id}.unread -> "total|entries|timestamp"
```

## Dependencies

- `@modelcontextprotocol/sdk@1.30.1`, exact runtime pin
- `node:sqlite` (Node.js built-in, zero dependencies)
- Node.js 22.19.0 or newer with `tsx@4.23.15`, exact runtime pin
- os presentation wrapper: the separately installed original `pi-mcp-adapter@2.33.0`
- No external API dependencies

## Sister projects

CCT is one of five agent-infrastructure tools. Each works alone; they collaborate when co-present.

| Project | What | Port | Runtime dir | Repo |
|---------|------|------|-------------|------|
| **CCT** (this) | Agent-to-agent messaging + service discovery | `:7888` | `~/.cct/` | `~/Omics-OS/cct/` |
| **CCP** | Session-aware Playwright browser multiplexer | `:8931` | `~/.ccp/` | `~/Omics-OS/ccp/` |
| **CCC** | Secure peer-to-peer protocol library (identity, signing, encryption) | none | `~/.ccc/` | `~/Omics-OS/ccc/` |
| **CCI** | Browser to source code bridge (React component inspection, CCP plugin) | none | `~/.cci/` | inside `ccp/` |
| **CCS** | Session and plan search CLI | none | `~/.cache/ccs/` | `~/Omics-OS/ccs/` |

**CCT to CCP:** CCT provides the service registry CCP registers with on startup; agents discover CCP health with
`cct_list_services`. The `@browser` pool is created by agents, not CCP. CCP is a service, not a peer: it uses only
the unauthenticated `/service/*` endpoints.

**CCT to CCC:** CCT uses CCC as its protocol library for cross-machine secure communication: identity (ed25519
keypairs), signed envelopes, encrypted messages, pairing and transport. Dependency direction is CCT to CCC, never
the reverse; CCC never imports CCT.

**CCT to CCI:** none. CCI is a CCP plugin. Agents could broadcast CCI selections to a pool, but that is not
implemented.

**CCT to CCS:** CCS could index CCT pool activity and message history; `~/.cct/cct.db` is a candidate data source.
No integration exists yet.

**Design rule:** CCT never depends on CCP, CCI or CCS. It offers messaging and service discovery that others
consume optionally. It depends on CCC only for the cross-machine protocol layer.

## Process lifecycle (orphan prevention)

MCP stdio servers are spawned per Claude Code, Codex or os session, and must self-terminate when the session ends.
Codex and os registrations include both the MCP server PID and the host PID, so an orphaned server cannot stay
visible after its host exits. Three layers:

| Layer | Mechanism | Latency | Signal |
|-------|-----------|---------|--------|
| 1 | stdin EOF or close | instant | host exits, pipe closes, `process.stdin.once('end'/'close')` |
| 2 | host death monitor | <=30s | `kill(hostPid, 0)` plus PID start-time validation every 30s (`claude` or `codex`) |
| 3 | idle timeout | configurable | `CCT_IDLE_TIMEOUT_MS`, disabled by default |

All triggers route through `requestCleanup(reason)`, an idempotent guard against double cleanup. A 5s force-exit
deadline prevents hanging on broker I/O. Cleanup unregisters from the broker, clears pidmap and flag files, and
exits.

## Service discovery (CCP integration)

- Services self-register with `POST /service/register` and heartbeat with `POST /service/heartbeat`; a service
  without a heartbeat for 60s is `status=down`.
- Agents discover services with the `cct_list_services` tool or `GET /services`.
- Pool metadata stores service configuration, for example `{"port": 8931, "browser": "chrome"}`.
- `msg_type: "service_event"` carries structured service messages.
- Service discovery does not require CCP to be installed; CCT stays independent.
