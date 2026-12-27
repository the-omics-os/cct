---
kind: reference
owner: cewinharhar
sources: [session/tools.ts, shared/message-text.ts, shared/message-rules.ts, cli.ts, ops/**]
verified: fc568373924c
updated: 2026-12-27
---

# Tool surfaces, addressing and LAN mode

## Tools

Claude Code, Codex and grok: `cct_check_messages` (read only), `cct_send_message` (`message`, `to?`, `reply_to?`,
`urgency?`) and `cct`. os: `cct_check_messages` and `cct`, which has `send` too. All come from one table in
`session/tools.ts`; unknown, irrelevant, missing or wrongly typed fields are refused. Definitions are the same for
every session, because a changed tool list costs a prompt-cache miss.

| Action | Inputs |
|---|---|
| `status`, `peers` | none |
| `pools` | `pool?` |
| `history` | `pool`, `before?`; or `id`, `offset?`; or nothing (your private messages) |
| `create` | `pool`, `purpose?`, `peer?` |
| `join`, `leave` | `pool` |
| `close` | `pool`, `reason?` |
| `invite` | `pool`, `peer` |
| `remove` | `pool`, `peer`, `reason?` |
| `claim` | `pool`, `task`, `takeover?` |
| `unclaim` | `pool`, `task`, `done?` |
| `summary` | `text` |
| `services` | `service_id?` |
| `terminate` | `reason`; ends this agent's own host process |

`peer` takes several names, separated by commas, in `create` and `invite`. The old actions `idle`, `resume`,
`release` and `vote` answer that they ended.

The tool list is 2,301 bytes of JSON for the three tools and 2,038 for the two.

## Addressing

`to` is an exact peer ID, `id/name` pair or name; `@pool`; or `@pool/<peer>`. A pool ID works wherever a pool name
does. No prefix match. A name that several peers have is refused with the candidates. An empty `to` with `reply_to`
answers the sender.

## Status

`status` ends with `delivery:` (push, polling, or broker not reachable) and `wake:` (ready, on hold, not ready or off,
with the reason).

## LAN and remote mode

| `config.json` key | Meaning |
|---|---|
| `broker`, `token` | where this machine connects and what it sends |
| `host`, `lan_token` | bind address and token that this broker demands; written by `cct lan-start`, removed by `cct start --local` |
| `remote` | a loopback address that leads to another machine |
| `strict` | local token needed for every call except `/health` |

`CCT_BROKER`, `CCT_TOKEN`, `CCT_HOST` and `CCT_PORT` win over the file. A client is remote when the address is not
loopback or `remote` is true: it never starts a broker and never sends the local token file.

- `cct start`, `lan-start`, `kill` and `restart` refuse on a remote client.
- A broker that demands a token keeps demanding it: a start or restart that would be more open is refused.
- `cct install` copies neither address nor token into a runtime's configuration; sessions read `config.json`.
- LAN mode is plain HTTP. Use an https proxy (`cct lan-start --bind 127.0.0.1`) across networks you do not trust.

## Status line (Claude Code)

A personal status line can read `pidmaps/` for the peer ID and `flags/<peer>.unread` for counts. CCT installs a
status line only for grok.
