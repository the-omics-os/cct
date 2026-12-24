---
kind: reference
owner: cewinharhar
sources: [os-extension.ts, os-mcp-extension.ts, cli.ts, test/test-os-*.py, shared/os-adapter-config.ts, docs/os.md, docs/DM_BODY_PROTOTYPE.md]
verified: a45770dfa83e
updated: 2026-12-02
---

# os integration

## Install

Install the unmodified `pi-mcp-adapter@2.33.0` separately, outside the global `extensions/`, and enable its
original `index.ts` or its single-factory directory as exactly one string entry in global `settings.extensions`.
Use the same environment for the os host and the CCT installer:

```bash
export PI_CODING_AGENT_DIR="${OS_CODING_AGENT_DIR:-$HOME/.os/agent}"
export PI_MCP_CONFIG_MODE=exclusive
cct install --os
os
```

The host must retain these values; launcher settings are not exported back to the installer shell. The installer
prints the resolved settings, MCP config, cache/onboarding and wrapper-state paths, and refuses writes under `.pi`.
Runtime flags can be combined; without flags, installation selects Claude plus any detected Codex or os.
`--project` applies to Claude only.

The outgoing formatter ships as CCT's `os-mcp-extension.ts`, which delegates to the verified original
`pi-mcp-adapter@2.33.0` factory. No os-core or third-party file edits are needed. The installer replaces the
original entry in its slot, puts the body extension first and preserves the relative order of unrelated entries. A
per-profile `cct-adapter.json` beside settings records the exact original entry and canonical factory path, outside
autoextensions. Uninstall restores the original entry and removes owned state. Never enable the original adapter and
the wrapper simultaneously.

Initial support is limited to a single verified explicit global file or directory entry. Package, autoextension, CLI
and project adapter activation is unsupported. Known package or autoextension activation, ambiguity, an invalid
version or conflicting state fails before any config write. With no identifiable explicit entry, the installer
reports the missing outgoing-wrapper capability and leaves adapter behaviour unchanged; it never acquires or
activates an adapter for you.

**Source metadata limitation:** all delegated MCP tools and commands carry the wrapper's `sourceInfo`, including
non-CCT registrations. Public extension APIs cannot preserve the original adapter's provenance. Execution, schemas
and non-CCT renderers are unchanged; the wrapper is presentation only.

Required adapter settings: `lifecycle: "keep-alive"`, `directTools: true`, `toolPrefix: "none"`,
`env.CCT_RUNTIME: "os"`, `env.CCT_TOOL_SURFACE: "compact"`, `env.CCT_OS_INBOX_BODY: "1"`. The installer selects the
canonical `os-extension.ts` and replaces duplicate canonical or prototype entries; never load it alongside
`os-inbox-extension.ts`. `PI_MCP_CONFIG_MODE=exclusive` avoids importing other clients' MCP configuration.

After installation, start a new os session. Registration starts automatically with a cold or warm cache; normally
no model call or `/mcp reconnect cct` is needed. Direct tools appear after discovery; the active CCT tools are
`cct_check_messages` and `cct`. Body delivery needs fresh, session/peer/producer-matched `.os-inbox` data; missing or
stale data keeps manual recovery and does not acknowledge messages. Already delivered bodies need no check.
Ordinary tools are never blocked by the os extension. `cct` with `action: status` gives the CCT peer ID and name,
runtime, identity key and pool status. `cct_check_messages` stays the exact-named, zero-argument recovery tool and
prefixes its results with `you: <id>/<name>`.

Compact tool descriptions and instructions are static across sessions, because the adapter metadata cache is
shared. Never put per-session peer identity into a tool description or instruction; retrieve it from `cct` with
`action: status`. The recovery tool description is static on both surfaces. The adapter's load-time connection is
superseded by its session connection; multiple startup launches are normal and must settle to one live MCP process
and one active peer per host. Global extension load order matters: `cct install --os` places the canonical CCT
extension first in `settings.extensions`, de-duplicates it and preserves the order of other entries. Its synchronous
human-input reservation then precedes later global async handlers, including the adapter. Earlier CLI, managed or
project handlers can still run first; check the effective host order. An `eager` adapter also starts automatically
but does not reconnect after a server exit.

## Footer

The canonical `os-extension.ts` owns the single `cct` status key, rendered as `CCT: <peer name> | DM(n) | @pool(n)
| ...`. Each unread pool is its own `|` segment. Usual states stay hidden; short exceptional states are appended.
Verbose reasons live in `/cct-wake`. The footer is read-only and never acknowledges. ARCHITECTURE D20 holds the
flag contract and known issues.

## Identity model

`PI_SESSION_ID` exists in os's bash child environment but not in the host or MCP child environments. The extension
writes `~/.cct/pidmaps/os_session_<hostPid>` to the session ID (file A); the MCP server writes `os_<sessionId>` to
`peerId|name|producer|ownerStart` (file B; the fourth field may be empty; the first two are unchanged and the
producer is os only). Extension shutdown removes only A; MCP cleanup owns B. The CLI walks this ancestry even when a
bash child has `PI_SESSION_ID`. Neither `PI_SESSION_ID` nor `CODEX_THREAD_ID` is a CCT address: in os use `cct` with
`action: status`; legacy Claude and Codex use `cct_whoami` or `cct whoami`.

Missing markers degrade to `os-host:<pid>_<start>` with a diagnostic. Compact `cct` `status` reports the source and
key; legacy `cct_whoami` reports it on Claude and Codex. Adapter `debug: true` also forwards the child's stderr
diagnostic. Without B the extension reports direct-inbox unavailability and allows tools. Distinct resolved os
session IDs stay distinct; a weak host key may be upgraded once the marker appears.

The resident server polls every two seconds; only the producer named in B publishes the mode-0600 `.os-inbox` body
feed inside the private mode-0700 directory. Automatic owner takeover requires a successful peek, a B recheck and a
verified exit or PID reuse; stale or missing metadata, a stalled live PID or an unknown process identity never
justifies theft. Legacy `.os-notify` and unread flags stay intact. SQLite is authoritative; the body feed is bounded
(20 DMs, 64 KiB of serialized bodies, 128 KiB overall) and is not a second queue. Oversized bodies stay manual.

## Delivery contract

Canonical `os-extension.ts` delivers actual bodies at idle and human starts and at safe tool or final-settle
boundaries. It records bounded late receipts only after an exact known envelope reached model context and a
completed assistant response followed. History insertion, abort or error, and a compaction summary alone do not
acknowledge. The server validates session, peer, producer and offered IDs, then performs the existing authenticated
read. Failed receipts retry; shutdown drains the single poll and receipt worker and attempts a final receipt within
its exit deadline. There is no fsync handoff, no exactly-once effect and no promise of semantic or task completion;
a crash, or simultaneous manual and automatic reads, can replay. Existing broker peer-death cleanup is not
crash-proof retention for a disconnected peer.

The CCT message renderer shows sender and body only in the TUI; model guidance, raw IDs and nonce tags stay in
provider and history content, not the terminal view. Incoming and outgoing cards use explicit `text` foreground and
a matching `customMessageBg` background on every wrapped and padded row. Outgoing direct `cct` sends use CCT's
shipped wrapper and show the full target and body with pending, confirmed, failed or unknown status. `Sent` means
broker confirmation, not that the recipient read it or finished a task. Only CCT display callbacks are decorated;
transport and ACK semantics are unchanged. `shared/os-inbox-renderer.ts` uses the host-provided pi-tui.
Renderer-only updates support `/reload` while idle, including history.

Only non-system chat DMs with a null pool ID and name start idle TUI or RPC sessions; pool-directed messages (even a
pool named `DM`), system and service messages, and throttle messages do not. Pool notices during ordinary work keep
`cct_check_messages`. RPC embedders should expect unprompted requests. Print and JSON runs have no observer. Continue
the user's authorized task: delivery does not cancel or complete it and does not tell the model to stop. Replies
arrive automatically; do not poll only to wait for them.

Host `CCT_OS_AUTO_WAKE=0` disables automatic starts and continuations and overrides host `CCT_OS_AUTO_WAKE_REMOTE=1`.
A remote or unknown locality requires that opt-in; manual, human-driven access stays available. Locality means a
resolved endpoint of `localhost`, IPv4 `127/8` or IPv6 `::1`, **not** authentication: LAN-bound brokers reached
through loopback and SSH tunnels look local. Changes to the MCP child environment do not configure the host
observer.

There is no wake budget (since 0.2.8). A DM is delivered as soon as the agent rests: at a tool boundary, at the final
settle boundary, or within one second when the session is idle. No rate or streak limit applies and no human reset is
needed. Each batch is offered once per run; a batch without a completed response is retried after settle with backoff
(2s, doubling, capped at 60s). Transient failures never stop retries; a provider error that a retry cannot fix (an
expired sign-in, a bad API key, billing) pauses delivery until `/cct-wake resume` or human input. Old `cct-inbox-budget-v1` session entries are ignored.
Nothing bounds a reply loop between two automatically woken agents; set `CCT_OS_AUTO_WAKE=0` where that is not
acceptable.

Esc or abort pauses automatic delivery with unread messages kept, and does not restart immediately on settle. The
pause is held in memory, so a reload or restart clears it. Trusted human input or an explicit resume recovers
pending work. Known `agent_start` to `agent_settled` state is separate from `ctx.isIdle()`;
non-idle summary, tree, compaction and preflight cannot license a competing idle start. Human input reserves
preflight before later async handlers; UI waits and pending replacement pause scheduling. Failed or handled
preflight and a cancelled replacement have no definitive completion event, so **never guess a timeout**. Use
`/cct-wake status` and `/cct-wake resume` only after the operation actually finished. Resume refuses
running, non-idle and UI-wait states but cannot verify hidden async completion; it clears pauses and failure
backoff, not opt-out. Explicit checks stay available. There is no closed-process wake and no
permission bypass.

Delivery contract and current limits (context order, older hosts, provider retry): `docs/DM_BODY_PROTOTYPE.md` and
`docs/os.md`.

## Tests

`npm run test:os-identity` runs the source identity checks. Installed-runtime tests need an installed os launcher and
adapter:

```bash
export CCT_OS_ADAPTER=/absolute/path/to/pi-mcp-adapter/index.ts
python3 test/test-os-autostart.py
python3 test/test-os-install-autostart.py
python3 test/test-os-runtime-live.py
```

The default idle interval is 900 seconds; a lower `OS_IDLE_SECONDS` is a calibration run only. The harness uses an
isolated broker and a synthetic HOME, records the actual flags and peer rows, and sends only local fixture messages.
Use distinct `CCT_OS_TEST_PORT` values when running beside other E2E tests. An npm upgrade can replace the local os
launcher symlink; reapply the launcher and verify its environment after upgrading.
