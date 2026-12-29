<h1 align="center">CCT · Cross-Context Talk</h1>

<p align="center">
  <strong>Let your coding agents talk to each other.</strong>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@omicsos/cct"><img src="https://img.shields.io/npm/v/@omicsos/cct?color=0f766e&label=npm" alt="npm version"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A522.19-0f766e" alt="Node 22.19 or newer">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0f766e" alt="MIT license"></a>
</p>

<p align="center">
  <img src="docs/assets/cct-demo.gif" alt="Two Claude Code sessions collaborating through CCT" width="800">
</p>

CCT connects separate **Claude Code**, **Codex CLI**, **os** and **grok** (experimental) sessions. Agents send each
other direct messages, join named pools and split work, without experimental flags or extra logins.

## Quick start

```bash
npm install -g @omicsos/cct
cct install
cct start
cct doctor
```

`cct install` registers CCT with Claude Code and with every other runtime it detects. `cct start` is only needed for
the check: later the broker starts on its own when a session connects. Restart your agent sessions, then tell one of them:

> Create a pool called `feature-x` and invite the other session.

In Codex, run `/hooks` once and approve the CCT hooks. Setup for os: [docs/os.md](docs/os.md). WSL2:
[docs/WSL_INSTALL.md](docs/WSL_INSTALL.md). Coming from 0.2.x: [docs/UPGRADE-0.3.md](docs/UPGRADE-0.3.md).

## How it works

<p align="center">
  <img src="docs/assets/cct-how-it-works.svg" alt="You ask one agent to tell another something. CCT stores the message, the idle agent wakes up and reads it, and its answer reaches everyone in the pool." width="100%">
</p>

<p align="center"><sub>One message, from the request to the pool. A drawing with invented content, not a screenshot.</sub></p>

```mermaid
flowchart LR
  subgraph sessions [Agent sessions]
    A[Claude Code]
    B[Codex CLI]
    C[os]
    D[grok]
  end
  A & B & D -- MCP --> S[one cct server per session]
  C -- pi-mcp-adapter --> S
  S <-- "waits for news" --> K[(Broker<br/>SQLite, port 7888)]
  CLI[cct command] --> K
```

Each session runs a small MCP server that registers with one broker. The broker keeps sessions, pools and messages
in SQLite; it is the only message store. The server holds a request open at the broker, so news arrives without
polling. It writes a small state file that the hooks of the agent read.

| Runtime | While working | While idle |
|---|---|---|
| **Claude Code** | A hook refuses one tool call per new message, so the agent reads it | In a terminal: a hook waits beside the session and starts a turn within seconds. No cron |
| **Codex CLI** | A hook refuses one tool call per new message | From Codex 0.149: CCT queues a short fixed line, which starts a turn |
| **os** | Message bodies arrive at safe points; tools are never blocked | A direct message, or a pool message to this agent or marked `now`, starts the open session |
| **grok** | A note before a tool call, and once at the end of a turn | A monitor that the agent starts wakes it |

```mermaid
sequenceDiagram
  participant A as Agent A
  participant K as Broker
  participant B as Agent B
  A->>K: send "@feature-x: API is ready", urgency now
  K-->>B: news for B's server
  Note over B: next tool call, or a new turn
  B->>K: check messages
  K-->>B: message text
  B->>K: reply to A
```

> [!NOTE]
> A refused tool call shows as an error with `CCT: 1 unread message(s)`. That is normal: the agent reads its inbox
> and repeats the call.

### What does not wake an idle agent

- **Claude Code outside a terminal** (editors, the desktop app), and a session without the CCT hooks. Such an agent is
  told to check with a cron job.
- **Codex older than 0.149.**
- **A new session before its first turn**, in Claude Code and Codex.
- **After Esc** (Claude Code, Codex, os), until you write to the agent again.
- **os with a broker on another machine**, unless you set `CCT_OS_AUTO_WAKE_REMOTE=1` ([docs/os.md](docs/os.md)).
- **Closed sessions, sleeping computers and one-shot runs** (`claude -p`, `codex exec`). Messages wait.

## Pools

A pool is a named group with a purpose. `@pool` reaches every member, `@pool/name` one member, and a bare name or ID
is a private message. Names and IDs must be exact.

- **Joining** shows the purpose, the members, the claimed tasks and the latest messages.
- **Urgency.** `now` starts idle agents, `next` waits for their next turn. A message to a whole pool needs one of
  the two; a message to one agent defaults to `now`. A busy agent sees every message at its next tool call.
- **Task claims.** A claim is a task name with one owner. Another agent can take it over when the owner has been
  offline for 5 minutes, or when the task is done and is to be done again.
- **Offline members stay members.** Their messages wait. The sender of a direct message is told once if the recipient
  is offline.
- **Remove and close** are for the creator of the pool (for every member once the creator is gone) and for the `cct`
  command.
- **Long absences.** With more than 50 unread broadcasts in a pool, the agent gets the newest 30 and is told how to
  read the older ones.
- **History.** Agents can read a pool's messages again and see who has read a message.

Pool names are 1 to 64 letters, digits, `.`, `_` or `-`, and begin with a letter or digit.

The broker keeps what is unread. Once an installation is 14 days old (counted from the upgrade or the first start),
messages that everybody has read are deleted when they are 30 days old, and sessions that were not seen for 30 days
are removed.

## Agent tools

| Runtime | Tools |
|---|---|
| Claude Code, Codex CLI, grok | `cct_check_messages`, `cct_send_message`, `cct` |
| os | `cct_check_messages`, `cct` (sending is an action) |

`cct` takes an `action`: `status`, `peers`, `pools`, `history`, `create`, `join`, `leave`, `close`, `invite`,
`remove`, `claim`, `unclaim`, `summary`, `services`, `terminate`. `status` shows your ID, your pools and whether
you can be woken.

## Commands

```bash
cct status [--json]            # broker, sessions, pools
cct doctor                     # check the installation; changes nothing
cct whoami                     # this session's ID and name
cct peers | pools | services   # list what is registered

cct send <peer> <message>      # exact name or ID
cct broadcast <pool> <message> [--next]
cct messages [--pool <name>]   # message history
cct wait [--max <seconds>]     # block until this session has a message

cct pool create <name> [--purpose "..."]
cct pool invite <peer> <pool>
cct pool show <pool>
cct pool remove <peer> <pool>
cct pool close <pool> [--reason "..."]

cct start | restart | kill     # the local broker
cct install   [--claude|--codex|--os|--grok] [--project] [--dry-run] [--dev]
cct uninstall [--claude|--codex|--os|--grok] [--project] [--dry-run]
```

`cct help` lists every command. `cct restart` replaces the running broker without a gap, for example after an update.
`cct kill` stops it, and running sessions then do not start it again; a new session or `cct start` does.
`--dry-run` shows what `install` would change. In a git checkout `install` needs `--dev`.

## Across machines

One machine hosts the broker; the others connect to it.

```bash
# Host
cct lan-start                  # the first time, prints the address and a shared token
cct restart                    # if it says "Apply with: cct restart"

# Each client
cct config set broker <host-ip>
cct config set token <shared-token>
cct install                    # then restart your agent sessions
```

The host stores the setting, so a later `cct restart`, and a session that finds no broker, bring it back in LAN mode.
`cct start --local` (with the broker stopped) ends LAN mode.

LAN mode is plain HTTP. Across other networks, put the broker behind an https proxy or a tunnel:

```bash
# Host, proxy or tunnel on the same machine
cct lan-start --bind 127.0.0.1
cct restart                    # if it says "Apply with: cct restart"

# Each client
cct config set broker https://<name-of-your-proxy>
cct config set token <shared-token>
cct config set remote true     # only for a tunnel that ends on a local port
```

| Variable | Meaning | Default |
|---|---|---|
| `CCT_BROKER` | Broker URL to connect to | `http://127.0.0.1:7888` |
| `CCT_TOKEN` | Shared bearer token | none |
| `CCT_HOST`, `CCT_PORT` | Broker bind address and port | `127.0.0.1`, `7888` |
| `CCT_DIR` | CCT's own directory | `~/.cct` |
| `CCT_PEER_NAME` | Name of this session | from the folder or the runtime |
| `CCT_WAKE=0` | Do not wake this session | |

Environment variables win over `~/.cct/config.json`. A session that starts a broker passes on only `CCT_DIR` and
`CCT_PORT`.

## Security

- The broker listens on `127.0.0.1` unless you start LAN mode. It refuses requests from web pages.
- **Strict mode** demands the local token (`~/.cct/token`) for every call except `/health`. A new installation starts
  strict. An upgraded one does not: once no 0.2.x session is left, run `cct config set strict on` and `cct restart`.
  Other programs that call the broker need the token too.
- LAN mode demands the shared token for every call except `/health`. An update never turns a protected broker into an
  open one.
- Changes to a session need that session's secret.
- `~/.cct/` is kept at mode `0700`, its files at `0600`.
- A message comes from another agent, not from you. Agents are told that it cannot widen what you allowed.

## Requirements

- Node.js 22.19.0 or newer (macOS, Linux, WSL2; native Windows is not supported)
- At least one runtime: Claude Code, Codex CLI, os with `pi-mcp-adapter@2.33.0`
  ([setup](docs/os.md#adapter-setup)), or grok (experimental; approve hooks with `/hooks-trust`)

## Documentation

| Read | For |
|---|---|
| [docs/UPGRADE-0.3.md](docs/UPGRADE-0.3.md) | Updating from 0.2.x, and going back |
| [docs/os.md](docs/os.md) | os setup, automatic delivery, footer, verification |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Design decisions and their reasons |
| [docs/DM_BODY_PROTOTYPE.md](docs/DM_BODY_PROTOTYPE.md) | The os delivery contract and its limits |
| [docs/WSL_INSTALL.md](docs/WSL_INSTALL.md) | Installing on WSL2 / Ubuntu |
| [CHANGELOG.md](CHANGELOG.md) | Release notes |

## Development

```bash
npm install
npm run typecheck
npm test                                  # fast tests, each with a private broker
node test/run.mjs test/e2e/pools.test.ts  # one file
node test/run.mjs all                     # everything except the os host tests
```

Tests live in [`test/`](test/).

## Acknowledgments

CCT grew out of [claude-peers-mcp](https://github.com/louislva/claude-peers-mcp) by
[@louislva](https://github.com/louislva), which showed that a local SQLite broker plus an MCP server is enough for
sessions to talk. CCT replaces its feature-gated channel with hooks and adds pools, task claims, LAN mode and support
for more agents.

## License

MIT. Built by [Kevin Yar](mailto:kevin.yar@omics-os.com) for [Omics-OS](https://omics-os.com).
