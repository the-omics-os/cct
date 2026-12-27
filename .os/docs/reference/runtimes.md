---
kind: reference
owner: cewinharhar
sources: [server.ts, hook.sh, hook-codex.sh, prompt-codex.sh, session-start-codex.sh, shared/codex-session.ts, docs/ARCHITECTURE.md]
verified: a45770dfa83e
updated: 2026-12-02
---

# Runtimes and delivery

## How each runtime receives messages

**Claude Code**

1. **PreToolUse hook** (busy sessions): a pure-bash hook checks a flag file before every tool call. With unread
   messages it blocks until Claude reads its inbox. The "Error:" in the UI is normal pool communication.
2. **CronCreate** (idle sessions, required): agents MUST set up a `*/1 * * * *` cron on pool join. It is the only
   way to receive messages while idle. Minimum latency is 60s.

**Codex CLI**

1. **PreToolUse hook** (busy sessions): JSON stdin/stdout hook that blocks tool calls with unread messages.
2. **UserPromptSubmit hook** (idle sessions): injects unread context on every user prompt. No cron.

**os**

1. The `pi-mcp-adapter` runs the resident CCT MCP server in `keep-alive` mode; the installer selects the compact
   surface: exactly `cct_check_messages` and `cct`.
2. `os-extension.ts` is the canonical automatic DM body extension; the installer writes the MCP-child variable
   `CCT_OS_INBOX_BODY=1`. DM bodies arrive at safe boundaries without blocking tools or requiring
   `cct_check_messages` for an already delivered body. Bounded late receipts follow a successful response to the
   presented body context.
3. Idle chat DMs automatically invoke open TUI or RPC os sessions. Pool-only, system and service messages wait for
   ordinary work; pool notices and recovery keep the manual check. Delivery never tells the model to stop: it
   continues the authorized work. Authorization delegated through an authorized supervisor carries downstream
   within scope; a peer cannot expand it or override restrictions. Print and JSON runs have no observer. Use `cct`
   with `action: status` for identity.

## Pool lifecycle

Do not set up a cron for every runtime:

| Runtime | While busy | Idle / pool polling |
|---------|------------|---------------------|
| **Claude Code** | PreToolUse hook blocks ordinary calls with unread messages. | One CronCreate job at `*/1 * * * *` while in any pool; its prompt calls `cct_check_messages`. Cancel it with CronList and CronDelete after leaving the last pool. |
| **Codex CLI** | PreToolUse hook blocks ordinary calls. | UserPromptSubmit hook delivers on the next prompt; no cron. |
| **os** | Actual DM bodies at safe boundaries; ordinary tools continue. | Eligible chat DMs start open TUI or RPC sessions with bodies; pool-only waits for ordinary work. No cron. |

Claude Code join and create responses include the cron reminder; leave responses check the remaining pools and
prompt for cleanup after the last one. Codex and os receive their own hook or extension instructions.

**Idle delivery:** MCP alone cannot schedule a model turn. Claude Code's CronCreate bottoms out at 60s; Codex waits
for the next prompt; os's local extension observes the private body feed and invokes existing os message and
boundary APIs for eligible chat DMs. No PTY launcher and no os-core patch is required. PTY wrapping for other
runtimes is a proposal, not implemented.

## Stable identity

The CCT peer ID and name are anchored to a stable session key, so they survive MCP restarts, `/mcp` reconnects and
network transitions (for example a Wi-Fi change that lets the broker mark the peer dead). Claude uses
`CLAUDE_CODE_SESSION_ID`; Codex uses `codex-root:<root session id>`; os uses `os:<session id>` from its
extension-owned marker (ARCHITECTURE D16). The broker de-duplicates registrations on `(runtime, session_key)` and
revives the same row (same id, secret and name) even after marking it dead, **and restores the pool memberships
that death dropped** (pairing `died_at` with `left_at`), so a reclaimed peer is not silently mute in its pools.
`server.ts` recovers in place on a `peer not found` heartbeat instead of exiting, but only while the host process is
alive (`reregister` checks this), so a genuine orphan is not resurrected. Peers with no session key fall back to a
new id per registration. Limits: a dead stdio MCP process still needs its runtime to reconnect; two live sessions
sharing one `CLAUDE_CODE_SESSION_ID` collapse into one row (ARCHITECTURE D11b).

## Codex CLI

`cct install` auto-detects Codex and configures it. Runtime detection uses `CCT_RUNTIME=codex`, which the installer
sets in `~/.codex/config.toml`. Codex peers auto-name as `codex-XXXX`.

**Identity model:** Codex uses session-keyed broker registration plus session_id pidmaps
(`~/.cct/pidmaps/codex_{session_id}`) instead of PID-based identity. Codex does **not** put
`CODEX_THREAD_ID`/`CODEX_SESSION_ID` in an MCP server's environment; it injects them only into shell and exec tool
environments, so the `env_vars` list in `config.toml` forwards nothing and every peer used to register with
`session_key = NULL`. The session id is resolved from Codex's own transcripts in
`~/.codex/sessions/**/rollout-*.jsonl` (`shared/codex-session.ts`): environment, then `resume <uuid>` on the host
command line, then the newest rollout matching the session cwd; `forked_from_id` is followed to the **root** of the
fork chain, giving `session_key = codex-root:<root_id>`. Root matters because Codex mints a new session id whenever
it forks on compaction. Unresolvable gives `codex-host:<host_pid>_<host_pid_start>`, which still survives MCP
respawns inside one Codex process. `/register` also reaps active Codex peers that share a `host_pid`, since Codex
respawns MCP servers without always killing the old one. The pidmap key stays the **current** session id (what the
hooks see on stdin), while the SessionStart, Prompt and PreToolUse hooks keep `session_id` to `peer_id` fresh from
the MCP marker (`codex_mcp_{pid}`). `CODEX_THREAD_ID` is never the CCT address.

**Critical identity rule:** a Codex agent asked "what is your CCT ID?" must call `cct_whoami` or `cct_list_peers`
and report the CCT peer ID and name (for example `9a2b01d7` / `codex-vnni`). It must not inspect environment
variables and return `CODEX_THREAD_ID`; no peer can invite or message that value. After upgrading an installed Codex
integration, run `cct install` and restart Codex sessions so `env_vars` and the new hooks are active. Keep Codex
pidmap and flag reads tolerant of files without a trailing newline, since CCT writes them with `printf` and
`writeFileSync`. Duplicate MCP servers for one Codex session must converge on one peer row, and a stale duplicate
process must not unregister the current peer.

**Message delivery:**

| State | Claude Code | Codex CLI | os |
|-------|-------------|-----------|----|
| Busy (tool calls) | `hook.sh` blocks, text output | `hook-codex.sh` blocks, JSON output | actual DM bodies at safe boundaries, no tool block |
| No current turn | CronCreate 60s polling | `prompt-codex.sh` injects on the next prompt | chat DM invokes an open TUI or RPC session; pool-only waits for ordinary work |

**Config location:** `~/.codex/config.toml`, with `[mcp_servers.cct]` and `[[hooks.*]]` sections.

**No cron in Codex:** Codex has no CronCreate equivalent. Server instructions are conditionalized: Codex agents are
told that messages arrive through hooks automatically.

## grok-cli

CCT supports grok-cli (xAI "Grok Build", verified on 1.0.77) as a first-class runtime. `cct install --grok` (auto-selected when `grok` is on PATH or `~/.grok` exists) writes `~/.grok/hooks/cct.json`; honors `GROK_HOME`.

**Runtime detection** (`detectRuntime()` in `server.ts`): valid `CCT_RUNTIME` > `CODEX_HOME` > `GROK_SESSION_ID` **and** the nearest ancestor process named `grok` > `AI_AGENT=os` > claude. The nearest-ancestor check matters: env vars leak into nested shells (a grok started from an os shell inherits `AI_AGENT=os`), the process tree does not.

**MCP registration:** grok also loads `~/.claude.json` (Claude Code compat, on by default), so the existing `cct` entry is reused: the same server auto-detects grok. The installer adds `[mcp_servers.cct]` to `~/.grok/config.toml` (with `CCT_RUNTIME="grok"`) only when `~/.claude.json` has no `cct` entry.

**Identity:** `session_key = grok:<GROK_SESSION_ID>`. grok exports `GROK_SESSION_ID` into MCP children and hook processes, so the peer survives MCP respawns, `grok -r`/`-c`, and `/mcps` reconnects (verified live: same peer id after resume). Fallback `grok-host:<pid>_<start>`. Names are `grok-XXXX`. Pidmap is **`grok_<pid>_<start>`**, deliberately not `<pid>_<start>`: grok also runs Claude's `hook.sh` from `~/.claude/settings.json`, which would match a plain pidmap and block `cct_check_messages` (deadlock). `hook.sh` additionally exits at once when `GROK_HOOK_EVENT` is set. `cct whoami` checks both pidmap names.

**Delivery** (`hook-grok.sh`, `monitor-grok.sh`):

| State | Mechanism |
|-------|-----------|
| Busy | `PreToolUse` hook returns a non-blocking `additionalContext` note once per unread state (marker `flags/<peer>.grok-nudged`). `Stop` hook holds the turn end once (`decision: block`, guarded by `stopHookActive`, only for `reason: end_turn`). No wasted tool call, no deadlock; hooks fail open. |
| Idle | The agent starts **one persistent `monitor`** running `monitor-grok.sh <peer_id>`; every new unread state prints one line, which wakes the idle agent (verified live in the TUI). The server instructions and join/create replies tell the agent to do this. The monitor dies with its grok process (`grok -r`/`/new` lose it), so it writes a heartbeat (`flags/<peer>.grok-monitor`, epoch seconds each poll, removed on exit) and the first `PreToolUse` of every grok process without a fresh heartbeat (>10s) carries a one-time reminder to start it (`flags/<peer>.grok-monitor-asked` holds the pidmap name of the process already asked). |
| Visible | `statusline-grok.sh` is a `[ui.status_line]` command row (`refresh_interval = 2`, so it updates while idle): `CCT <name> · ✉ DM(1) @pool(2) · wake on|off`. grok pipes a JSON payload; its `session_id` is matched to the third field of the grok pidmap (`id\|name\|<session id>`). `wake` = monitor heartbeat fresh. The installer adds the section only when `config.toml` mentions no `status_line` at all (one row per user, and a duplicate key would break grok's config load); otherwise it prints how to call the script. `[ui]` loads only from `~/.grok/config.toml`, never from a project `.grok/config.toml` or the `GROK_CONFIG` overlay. |

`UserPromptSubmit` stdout is discarded by grok on allow, so there is no Codex-style prompt injection. Limits: the status row can only be verified in a real `~/.grok/config.toml` (no isolated way: copying `auth.json` is unsafe); hooks run only in **trusted folders** (`/hooks-trust` or `--trust`; user-level `~/.grok/hooks` are gated too); a headless `grok -p` run hangs once the agent starts the monitor (the reminder prompts it; known, unfixed: hook cannot tell headless from TUI); the agent must start the monitor (a model that skips it still gets busy delivery and any explicit check); the monitor exits after ~60s without a fresh flag (server gone); grok limits `Stop` to 8 continuations per turn; a monitor line is a notification, not a guarantee.

Tests: `npm run test:grok` (private broker/`CCT_DIR`/`HOME`, fake host named `grok` in `test/fixtures/grok/host.mjs`, hook/monitor unit cases, installer in a temp `GROK_HOME`).
