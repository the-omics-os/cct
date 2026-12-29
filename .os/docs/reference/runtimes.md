---
kind: reference
owner: cewinharhar
sources: [session/**, runtimes/**, hook*.sh, wait.sh, shared/hook-table.ts]
verified: fc568373924c
updated: 2026-12-27
---

# Runtimes and delivery

## How each runtime receives messages

| Runtime | While working | While idle |
|---|---|---|
| Claude Code | `hook.sh` (`PreToolUse`) refuses one call per new message | `wait.sh --hook` (`Stop`, `StopFailure`, `SessionStart`, `asyncRewake`) ends with exit 2 and starts a turn |
| Codex | `hook-codex.sh` refuses one call per new message | the server runs `codex queue` with a fixed line (0.149 or newer) |
| os | bodies at safe boundaries, no tool block | the extension starts the session (see os-integration.md) |
| grok | `hook-grok.sh` adds a note and holds the end of a turn once | a monitor running `wait.sh --follow` |

Hooks and waiters read the state file of their own session and never talk to the broker. They fail open. Lines that
start a turn hold no text of a peer.

**Claude Code is woken only** if `CLAUDE_CODE_ENTRYPOINT` is `cli`, the process has a terminal, it was not started
with `-p` or `--print`, `CCT_WAKE` is not `0`, and the wake hooks are installed. Otherwise the server's instructions
tell the agent to keep a cron job (editors, desktop app, missing hooks). Not before the first prompt; after Esc not
until the user writes.

**Codex** is not woken before its first turn, when closed, under `codex exec`, or after Esc until the user writes.
Codex skips new or changed hooks until the user approves them with `/hooks`; the doorbell needs no hook. Reading works
under approval policy `never`, sending does not.

**grok** hooks run only in trusted folders (`/hooks-trust`). The agent has to start the monitor; the hook reminds it
once. A one-shot run needs none.

## Identity

The CCT ID is bound to a session key: Claude Code's session ID, `codex-root:<sessionId of a tool call>`,
`os:<session id>`, `grok:<GROK_SESSION_ID>`; with no ID, a random `once:` key. A server registers only when its key is
known. Claude's `/clear` keeps the peer; `/resume`, `/branch` and another chat are other peers.

A Codex server does not know its chat until the first tool call. Before that it may guess from the chat of a prompt,
so a chat is reachable after its first turn. A subagent does not read the main agent's mail.

`CODEX_THREAD_ID` and `PI_SESSION_ID` are not CCT IDs. Ask `cct` with `action: status`, or `cct whoami` in a shell.

## Acknowledgement

A message counts as read 5 s after the answer that holds it was written, unless the call was cancelled or the
connection closed (`session/inbox.ts`).

## Old broker

Against a 0.2.x broker the server polls every 2 s and heartbeats every 15 s. Claims, history, close and remove answer
`Needs broker 0.3.0. Run: cct restart`; `reply_to` and `urgency` are not sent, and the result says so.

## grok installation

`cct install --grok` writes `hooks/cct.json` under `GROK_HOME` (default `~/.grok`), and a status line in
`config.toml` if there is none. grok also reads Claude's MCP entry; `[mcp_servers.cct]` is added to grok's config only
if Claude has none. Install both together, or grok gets a new server with an old hook. Tests: `npm run test:grok`.

## Codex installation

`cct install` writes `[mcp_servers.cct]` and `[[hooks.*]]` to `config.toml` under `CODEX_HOME` (default `~/.codex`).
