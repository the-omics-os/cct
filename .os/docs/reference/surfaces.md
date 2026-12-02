---
kind: reference
owner: cewinharhar
sources: [server.ts, shared/compact.ts, shared/constants.ts, shared/unread-flag.ts]
verified: a45770dfa83e
updated: 2026-12-02
---

# Tool surfaces, addressing and LAN mode

## Legacy surface (Claude Code and Codex, 17 tools)

| Tool | Description |
|------|-------------|
| `cct_check_messages` | Deferred-ack read: peeks unread messages, acks the previous batch, updates the flag. |
| `cct_whoami` | This session's CCT peer ID and name. Use it when asked for CCT identity; `CODEX_THREAD_ID` is not a CCT peer ID. |
| `cct_send_message` | `@pool` broadcasts, `@pool/peer` is a directed pool message, `peer` is a DM. |
| `cct_list_peers` | All peers with name, cwd, branch, summary and pool memberships. |
| `cct_list_pools` | All active pools with members and purpose. |
| `cct_create_pool` | Create a pool; the creator joins as creator. |
| `cct_join_pool` | Join an existing pool (an archived pool only admits prior members). |
| `cct_leave_pool` | Leave a pool. |
| `cct_invite_to_pool` | Forced join. Resolves a peer name to an ID and detects ambiguity. |
| `cct_set_summary` | Update this peer's work summary. |
| `cct_pool_status` | Pool details: members, roles, metadata, recent activity. |
| `cct_list_services` | Registered infrastructure services (CCP and others). |
| `cct_propose_release` | Propose releasing a peer; starts a democratic vote. |
| `cct_vote_release` | Vote yes or no on a release proposal. |
| `cct_set_pool_idle` | Request a pool throttle for deep work; the broker validates pool activity. |
| `cct_clear_pool_idle` | Clear a pool throttle (setter only); auto-clears on expiry, leave or a new chat. |
| `cct_self_terminate` | Kill the caller's own session (claude, codex); the shell survives. Requires a reason. |

## Compact surface (os, 2 tools)

`cct install --os` writes `CCT_TOOL_SURFACE=compact`. Claude Code and Codex stay on the legacy surface. The server
selects compact only for the exact value `compact`; unset or any other value selects legacy.

| Tool | Purpose |
|------|---------|
| `cct_check_messages` | Exact-named, zero-argument, always-eager recovery tool. Its description is static on both surfaces; output starts with `you: <id>/<name>`. |
| `cct` | Flat-schema action dispatcher. `action` is required; per-action inputs are strictly validated; unknown or irrelevant fields are rejected; no top-level schema combinators. |

| Action | Inputs | Legacy equivalent |
|--------|--------|-------------------|
| `send` | `to`, `message` | `cct_send_message` |
| `status` | none | `cct_whoami` plus own memberships from `cct_list_pools` |
| `peers` | none | `cct_list_peers` |
| `pools` | optional `pool` | `cct_list_pools`; with `pool`, `cct_pool_status` |
| `create` | `pool`, optional `purpose` | `cct_create_pool` |
| `join` / `leave` | `pool` | `cct_join_pool` / `cct_leave_pool` |
| `invite` | `pool`, `peer` | `cct_invite_to_pool` |
| `summary` | `text` | `cct_set_summary` |
| `idle` | `pool`, `minutes`; optional `reason`, `force` | `cct_set_pool_idle` |
| `resume` | `pool` | `cct_clear_pool_idle` |
| `release` | `pool`, `peer`; optional `reason` | `cct_propose_release` |
| `vote` | `release_id`, `vote` | `cct_vote_release` |
| `services` | optional `service_id` | `cct_list_services` |
| `terminate` | `reason` | `cct_self_terminate` |

`shared/constants.ts` and `shared/compact.ts` hold the exact fields and validator error strings. Compact
descriptions and instructions are static because adapter metadata is cached across sessions; get identity from
`cct` with `action: status`. Status output starts with the caller's identity and shows up to 20 members per pool.

The compact surface is much smaller than legacy: the two eager compact schemas are 1,244 bytes (`cct` 1,046,
`cct_check_messages` 198) against 5,441 bytes for the 17 legacy eager schemas, and a compact status response for a
25-member pool was 456 bytes. These are local synthetic-provider measurements, not external model or wire
measurements.

## Peer resolution

`server.ts` and `cli.ts` resolve a peer address in this order:

1. Exact match on the full peer ID or peer name (highest priority).
2. Exact pair `id/name` or `name/id`, as printed by `cct` `status` and member lists (server only; both halves must
   name the same peer).
3. Prefix match on the peer ID (minimum 4 characters).
4. Prefix match on the peer name.

Examples: `a1b2c3d4` (full ID), `a1b2c3d4/browser-agent` or `browser-agent/a1b2c3d4` (pair), `a1b2` (ID prefix),
`browser-agent` (name), `browser-` (name prefix). A pool-directed send, `@pool/<peer>`, accepts the same forms.
Ambiguous matches return every candidate with its ID.

## Status line (Claude Code)

`~/.claude/statusline.sh` reads `~/.cct/pidmaps/` to resolve the session's peer ID and
`~/.cct/flags/{peer_id}.unread` for pool memberships and unread counts. Format: `CCT:a1b2 @pool(N) (mail)` for the
peer ID prefix, pools with unread counts and the total. Flag entries appear as stored, so escaped names such as
`%2C` and `%44M` show as escapes, and direct unread appears as `@DM(n)`. It refreshes every 10s. Degradation:
`CCT:off` when CCT is not installed, `CCT:--` when no pidmap matches.

Optional os identity displays may read file B's first two fields (`peerId|name`) and must tolerate the trailing
producer and start metadata. They are read-only consumers, never peer registrants. Use `cct` `status` for
authoritative identity; `/mcp reconnect cct` inside os stays manual recovery.

## LAN mode

One machine hosts the broker, others connect as clients. Configuration priority is environment variables, then
`~/.cct/config.json`, then defaults.

| Setting | Env var | Config key | Default | Used by |
|---------|---------|------------|---------|---------|
| Broker bind address | `CCT_HOST` | none | `127.0.0.1` | broker.ts only |
| Broker port | `CCT_PORT` | none | `7888` | all |
| Broker connect URL | `CCT_BROKER` | `broker` | `http://127.0.0.1:7888` | server.ts, cli.ts |
| Bearer token | `CCT_TOKEN` | `token` | none | all |
| Idle timeout (ms) | `CCT_IDLE_TIMEOUT_MS` | none | `0` (disabled) | server.ts |

Host setup:

```bash
cct lan-start --token <shared-secret>
# Auto-detects the LAN IP and prints client instructions; the token is generated if omitted
```

Client setup:

```bash
cct config set broker 192.168.x.x     # host's LAN IP
cct config set token <shared-secret>  # same token as the host
cct install                           # propagates the config to MCP environment variables
# Restart Claude Code sessions
```

Guard rails:

- `cct start`, `cct kill` and `cct lan-start` are blocked when `CCT_BROKER` points at a remote host.
- `server.ts` never auto-launches a local broker when configured for a remote one.
- `/health` is always unauthenticated; every other endpoint requires the Bearer token when `CCT_TOKEN` is set.
- **Stale peer cleanup on LAN:** the broker cannot check remote PIDs, so it uses heartbeat age: a peer not seen for
  3 heartbeat intervals (45s) is marked dead. Local peers are also cleaned up by PID check after one interval.
