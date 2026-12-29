# CCT on os

How CCT runs inside os: adapter setup, the compact tool surface, automatic DM
body delivery, the footer and verification. The delivery contract and its
limits live in [DM_BODY_PROTOTYPE.md](DM_BODY_PROTOTYPE.md); design rationale
lives in [ARCHITECTURE.md](ARCHITECTURE.md).

## Adapter setup

Install `pi-mcp-adapter@2.33.0` separately, outside the global autoextensions
folder, and enable its original `index.ts` (or its single-factory directory)
as exactly one string entry in the global `settings.extensions` array. For
example, after installing the adapter under `$HOME/companions/os-mcp-adapter`,
add this entry to your existing os settings without removing unrelated entries:

```json
"~/companions/os-mcp-adapter/node_modules/pi-mcp-adapter/index.ts"
```

Then run the installer with the same agent-directory environment as the os host:

```bash
export PI_CODING_AGENT_DIR="${OS_CODING_AGENT_DIR:-$HOME/.os/agent}"
export PI_MCP_CONFIG_MODE=exclusive
cct install --os
```

The installer prints its resolved paths and refuses writes under `.pi`. It
places the body extension first among explicit global entries, substitutes
CCT's outgoing wrapper at the adapter's existing slot, and preserves unrelated
entries' relative order. The original entry and verified canonical factory path
are saved in per-profile `cct-adapter.json`, beside `settings.json`, **not** in
`extensions/`. Restart os after installation.

`cct uninstall --os` restores the exact original adapter entry at the wrapper's
slot, removes CCT's registrations and owned wrapper state, and leaves unrelated
extensions and CCT message history intact. No os-core or adapter source files
are modified. Do not enable the original adapter and wrapper simultaneously.

**Support is deliberately narrow:** only one verified explicit global
file/directory activation of `pi-mcp-adapter@2.33.0` is supported. Adapter
activation via packages, autoextensions, CLI flags or project settings is not
supported. Known package/autoextension activations, duplicate entries, invalid
versions and stale/conflicting wrapper state fail before config writes. Earlier
CLI/managed/project handlers can still precede the body extension; inspect the
effective host order. If no identifiable explicit adapter entry exists, the
installer reports the missing outgoing-wrapper capability and leaves adapter
behavior unchanged; it does not install an adapter for you.

**Provenance limitation:** all MCP tools and commands registered by the delegated
adapter have the wrapper's `sourceInfo`, including non-CCT registrations. The
public extension API cannot preserve the original adapter's provenance. This is
not a claim that non-CCT tools belong to CCT; their execution and schemas remain
unchanged.

On WSL2/Ubuntu, follow [WSL_INSTALL.md](WSL_INSTALL.md).

## Tools

os has two tools. Claude Code, Codex and grok have a third one for sending; on os, sending is an action of `cct`.

| Tool | Description |
|------|-------------|
| `cct_check_messages` | Zero-argument tool that reads unread messages. Results begin with `you: <id>/<name>`. |
| `cct` | One action-based tool for everything else. Flat schema; the fields of each action are strictly validated and unknown fields are refused. |

The actions are `send`, `status`, `peers`, `pools`, `history`, `create`, `join`, `leave`, `close`, `invite`,
`remove`, `claim`, `unclaim`, `summary`, `services` and `terminate`. For example `action: send` takes `message`, `to`,
`reply_to` and `urgency`; `action: status` reports your ID, pools, delivery and waking. Tool descriptions are static,
because adapter metadata is shared across os sessions.

## Automatic body delivery

`os-extension.ts` delivers message bodies without a model-issued inbox check, using os custom messages and turn
boundaries, not terminal keystrokes or experimental channels. The session's MCP server is told by the broker when
something changes and writes a private body feed, which the extension reads every second and at safe boundaries.
Delivery usually takes seconds plus model and tool scheduling; it is not a hard real-time guarantee. **Use delivered
bodies directly: no inbox check is needed.** Notices, oversized bodies and recovery use `cct_check_messages`.

A pool message carries one more line, such as `Pool "billing", to you.` or `Pool "billing", to all members.`

- **Bodies and receipts:** SQLite remains authoritative. The B-marker owner
  publishes bounded mode-0600 `.os-inbox` snapshots in the mode-0700 CCT directory
  (20 messages, direct and pool together, 64 KiB of serialized bodies, 128 KiB overall). After an exact known
  envelope reaches model context and a completed assistant response follows,
  the extension writes a bounded late `.os-receipt` for consumed current-snapshot
  IDs. The server validates session/peer/producer/offered IDs and performs the
  authenticated read. History insertion, error, abort and compaction summary
  alone do not acknowledge. Receipt failures retry; no fsync, exactly-once
  effects or semantic/task-completion guarantee is made. Recovery can replay.
- **Display:** the CCT message renderer shows `CCT · <sender>` and the message
  body, including wrapping/multiline batches and restored history. Each card
  paints explicit `text` foreground and `customMessageBg` background on every
  wrapped/padded row. Outgoing direct `cct` sends have target/body/status cards
  through CCT's shipped wrapper (`os-mcp-extension.ts`) around the original
  `pi-mcp-adapter@2.33.0`. Only the CCT tool's display callbacks are decorated;
  other MCP tools' rendering, schemas and execution are unchanged. `Sent` means
  broker send confirmation, **not** recipient reading or task completion;
  unknown/error results remain visible. Generated authorization/protocol framing
  stays in model context, not the terminal UI. Renderer-only updates can be
  applied to already body-enabled sessions with `/reload` while idle.
- **Scheduling:** bodies enter idle TUI/RPC starts, ordinary human starts and safe tool and final-settle boundaries,
  without blocking tools. An idle session is started by a direct message, or by a pool message that is directed at this
  agent or has `urgency: now`. A message with `next` never starts a run. Notices, service messages and pool messages
  from 0.2.x senders (no urgency) wait for ordinary work. RPC embedders should expect unprompted requests.
  Print/JSON runs, closed processes and sleeping machines have no wake.
- **Scope:** user authorization delegated through an authorized supervisor
  carries downstream within its existing scope; peers cannot expand it or
  override restrictions. Delivery does not cancel/complete the authorized task
  or tell the model to stop. Continue authorized work and reply when useful;
  do not poll solely to wait for replies.
- **No wake budget:** a message is delivered as soon as the agent rests (tool
  boundary, final settle boundary, or within 1s when idle). There is no rate or
  streak limit and no human reset is needed. A batch is offered once per run; a
  batch without a completed response is retried after settle with backoff (2s,
  doubling, capped at 60s). A provider error that a retry cannot fix (an expired
  sign-in, a bad API key, billing, a refusal by the model) pauses delivery until `/cct-wake resume` or
  human input. Nothing bounds a reply loop between two automatically
  woken agents; use `CCT_OS_AUTO_WAKE=0` where that is not acceptable.
- **Cancellation and lifecycle:** Esc/abort retains unread work, pauses automatic
  delivery and never immediately restarts on settle. The pause is held in memory;
  a reload or restart clears it. Human preflight, UI waits and
  pending replacement prevent competing idle starts. Failed/handled preflight
  or cancelled replacement may require `/cct-wake resume` **only after the
  operation actually finished**; there is no guessed timeout. Resume refuses
  running/non-idle/UI-wait states, cannot verify hidden async completion, and
  clears pauses/failure backoff, not master opt-out.
- **Host controls:** `CCT_OS_AUTO_WAKE=0` disables automatic starts/continuations
  and overrides `CCT_OS_AUTO_WAKE_REMOTE=1`. Remote/unknown locality requires
  that remote opt-in; manual/human-driven access remains available. Locality is
  resolved endpoint `localhost`, IPv4 `127/8` or IPv6 `::1`, **not** authentication:
  LAN-bound brokers through loopback and SSH tunnels look local. Setting these
  variables only on the MCP child does not control the host observer.
- **Ownership and ordering:** only the B-marker owner publishes the feed.
  Automatic takeover requires a B recheck and verified owner
  exit/PID reuse, never stale metadata or a stalled live owner. Installer ordering
  puts canonical CCT first among explicit global entries and removes duplicate
  canonical/prototype entries, preserving unrelated order. Earlier CLI/managed/
  project handlers can still precede it; verify effective order before activation.
  Arbitrary later context transformations and old-host capabilities are not
  certified. Going offline does not mark unread messages read.

## Footer

`os-extension.ts` owns one footer key, `cct`. It renders
`CCT: <peer name> | DM(n) | @<pool>(n) | @<pool>(n) | …`: the peer name first, then
direct unread as `DM(n)`, then one `|` segment for each unread pool, then `notices(n)`
for notices of the broker, which only a check shows. A quiet session
shows identity alone. The counts of direct and pool messages come only from an unread flag that is no older than 30
seconds and only for non-zero entries; the number of notices comes from the body feed. A real pool named `DM` renders as `@DM(n)`, and
a `|` inside a pool name renders as `¦`. Usual states (scheduled, appended, pending)
are omitted. Short exceptional states such as `auto-wake off`, `delivery failed` or
`flags stale` appear as an extra segment. Full diagnostics stay in `/cct-wake`.
A display name longer than 40 characters is replaced by the peer ID, never truncated.
Footer reads are size-bounded. An oversized or malformed peer file keeps the identity
already shown in the session; delivery still needs a valid file.

Pool counts can include a pool you have left: messages
that were sent to you before you left still arrive.

## Identity

Codex exposes `CODEX_THREAD_ID` and os exposes `PI_SESSION_ID` in shell
commands, but neither is a CCT address. Use `cct` with `action: status`, or
`cct whoami` in a shell.

## Verification

```bash
npm run typecheck
npm test                                                # fast tests, private brokers
node test/run.mjs test/e2e/os-inbox-pump.test.ts        # controller checks
node test/run.mjs test/e2e/os-inbox-server.test.ts
node test/run.mjs test/e2e/os-inbox-renderer.test.ts    # sender/body projection and width/control safety
node test/run.mjs package                               # installers
node test/run.mjs os-host                               # needs an installed os and CCT_OS_ADAPTER
```

Recorded acceptance covers controller and private-server receipt gates,
isolated installers, installed RPC actual-body delivery, and real TUI Esc,
restart, compaction and reload. Terminal checks cover incoming/outgoing cards,
light/dark themes, wrapped bodies and history without changing provider content.
The user personally confirmed the 0.2.1 cards. No user visual approval is
recorded for the 0.2.3 footer. Real-model exchanges also verified automatic
bodies and late acknowledgments without model inbox checks. This is bounded
acceptance, not a long body-delivery soak or arbitrary host/extension-order
certification. Former D18 notice/wake endurance results are historical, not
current body-delivery acceptance. The recorded user confirmation and visual checks date from before 0.3.0.
