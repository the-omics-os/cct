# Changelog

## 0.3.0

Update and rollback: [docs/UPGRADE-0.3.md](docs/UPGRADE-0.3.md). The tool list and
instructions changed. Resumed sessions of Claude Code 2.1.358, Codex 0.177.4 and os with Claude Haiku kept their
prompt cache when measured. Other models in os were not measured; there, one miss at the first request after the
update is possible.

### Added

- Idle agents are woken without a cron job. Claude Code in a terminal by a hook that waits beside the session, Codex
  0.149 or newer by `codex queue`, grok by a monitor. Not woken: Claude Code in editors and the desktop app, older
  Codex, one-shot runs, closed sessions, and a session after Esc until you write to it.
- Messages have a number, sender ID, age and "to you", and can be answered with `reply_to`. A pool message has an
  urgency, `now` or `next`.
- Pools: context on join, task claims with takeover, remove member, close pool, history with read-by, several invites
  in one call, a pool name rule.
- `cct doctor`, `cct restart`, `cct start --local`, `cct lan-start --bind`, `cct wait`, `cct pool show|remove|close`,
  `cct broadcast --next`, `cct install --dry-run` and `--dev`, `cct config set remote` and `set strict`.
- A local token and strict mode. A new installation starts strict; an upgraded one does not.
- A broker log, `broker.log`, without message text or secrets.

### Changed

- Claude Code, Codex and grok have three tools, `cct_check_messages`, `cct_send_message` and `cct`, in place of 17.
  os keeps two. The tool list of the three is 2,301 bytes of JSON, that of os 2,038.
- Messages are pushed: a session's server holds a request open at the broker in place of polling every 2 seconds.
- A message counts as read 5 seconds after it was handed to the agent, and not if the call was cancelled. One that
  may not have arrived is shown again.
- A new message refuses at most one tool call.
- A new session has to give an urgency for a message to a whole pool.
- On os, a pool message to this agent, or marked `now`, starts an idle session, like a direct message.
- Going offline no longer ends pool memberships or drops mail. A direct message to an offline agent is stored, and
  its sender is told once.
- Peers are addressed by exact name or ID; prefixes no longer match.
- A Claude Code session keeps its ID after `/clear`. A Codex chat is identified by the ID that Codex sends with a
  tool call; transcripts are no longer read, and a forked chat is its own agent.
- The programs run as built bundles. Hook commands go through `~/.cct/current`, so they stay the same in later
  releases.
- `cct kill` stops only a process that is verified as a CCT broker.

### Fixed

- `cct install --project` writes the server into `.mcp.json`. It used `./.claude.json` before, where Claude Code never looks.
- os: the warning after a model error that no retry can fix is shown. It never was.
- `cct install --project` and `cct uninstall --project` without a runtime flag change only Claude Code. Before, they also changed
  the global setup of Codex, os and grok.
- `cct install` leaves os as it is, and goes on, if the shell lacks `PI_CODING_AGENT_DIR` of the os launcher. `cct uninstall`
  refuses before it changes anything if os still loads CCT.

### Removed

- Release votes and the idle throttle, and the messages "joined", "left", "disconnected" and "reconnected".
- `CCT_IDLE_TIMEOUT_MS` and `CCT_TOOL_SURFACE`.

### Compatibility

The database is migrated once, after a backup, by adding columns and tables only. Sessions of 0.2.x keep working with
the new broker, and new sessions work with a 0.2.x broker by polling. Nothing is deleted in the first 14 days; after
that, messages that everybody has read are deleted when 30 days old, and identities unseen for 30 days are removed.

## 0.2.10

### Fixed

- os: a DM delivery that fails with a provider error a retry cannot fix (an expired sign-in such as `Failed to authenticate: OAuth session expired`, a bad API key, billing) no longer retries every minute without end. Delivery pauses, the footer shows `paused: request error` with the error, an interactive session gets one warning, and the inbox is kept. Fix the cause, then run `/cct-wake resume` or type into the session. Transient errors (overload, rate limits, network) still retry with backoff. Extension-only change. Test: `tsx test/test-os-inbox-pump.ts`.

Token-cost gate: a session receives nothing new. The change only stops retries; the envelope text and the boundary
code are unchanged, and `safe boundaries preserve all existing entries` (pump test) still holds. Real release-candidate
session (claude-bridge/claude-sonnet-5-6, os 1.5.0): three prompts and two automatically delivered DMs, 7 requests,
both DMs acknowledged. `os cache-audit`: one miss, cause `server:thinking-drop` (the provider dropped earlier thinking
blocks; not caused by CCT), no unexplained miss. Integration suite: 148 passed, 0 failed.

## 0.2.9

- os: retries reuse the direct messages already staged in the active conversation, including after restarting the session. A completed response still marks those messages read. Use with os 1.4.614 for automatic retries without appending another copy.

## 0.2.8

### Fixed

- os: a DM no longer waits in the inbox until someone types into the session.
  The automatic-delivery budget counted every automatic wake since the last
  human input and, after 20, held each DM for up to ten minutes. Worker
  sessions in a swarm rarely get human input, so they stayed throttled for
  days. The budget is removed: a DM is delivered as soon as the agent rests
  (tool boundary, final settle boundary, or within 1s when idle). The five per
  minute cap, the three-failure circuit and the `cct-inbox-budget-v1` session
  entries are gone; old entries are ignored. A batch is offered once per run,
  and a batch without a completed response is retried after settle with
  backoff (2s, doubling, capped at 60s). Esc still pauses delivery until human
  input or `/cct-wake resume`; the pause is no longer kept across a reload.
  Nothing now bounds a reply loop between two automatically woken agents; set
  `CCT_OS_AUTO_WAKE=0` on a host where that is not acceptable. Extension-only
  change. Test: `tsx test/test-os-inbox-pump.ts`.

### Known issue

- `cct install --os` from a new release prefix refuses while an older
  release's wrapper is installed ("Saved CCT adapter state has no matching
  wrapper/original entry"). Upgrade with `cct uninstall --os` from the old
  release, then `cct install --os` from the new one. Running os sessions keep
  the old extension until `/reload` or restart.

Token-cost gate: delivery still only appends. The envelope text is unchanged
from 0.2.7, `safe boundaries preserve all existing entries` (pump test) checks
that a boundary never edits earlier entries, and the regression test checks
that no budget entries are written. Real release-candidate session
(claude-bridge/claude-opus-5-5): 22 automatic wakes plus one mid-run DM, 25
requests, `os cache-audit`: no cache misses; all 23 DMs acknowledged.
Integration suite: 148 passed, 0 failed.

## 0.2.7

### Fixed

- A peer's death no longer consumes its unread messages. The stale sweep used
  to set `read_at` on every unread message to a dead peer when it bounced the
  sender, so a reboot (all peers dead, then revived by session key) lost them.
  The sweep now records `message_recipients.bounced_at` (new column, added on
  broker start) and leaves `read_at` NULL; the revived peer receives the
  messages through its normal unread poll. The sender notice is now
  `RECIPIENT OFFLINE` and says per recipient whether the messages are queued
  (session-keyed peer) or cannot be delivered (no session key). Broker-only
  change. Test: `npm run test:dead-peer`.

## 0.2.6

Documentation and layout only. Runtime files (`broker.ts`, `server.ts`,
`cli.ts`, the os/grok/opencode extensions, hooks, `shared/`, `bin/`) are
byte-identical to 0.2.5.

### Changed

- Repository layout: tests moved to `test/` (fixtures to `test/fixtures/`),
  design docs and the WSL guide to `docs/`. npm scripts are unchanged.
- README rewritten: Mermaid architecture and message-flow diagrams, shorter
  sections. os setup and delivery details moved to `docs/os.md`, which now
  ships in the package.

### Fixed

- README: `cct pool invite` argument order (`<peer> <pool>`); quick start no
  longer asks for `cct start` (the broker starts on first connect); grok-cli
  (experimental) listed; LAN mode noted as plain HTTP.

Token-cost gate: nothing a session receives changed. `git diff v0.2.5` is
empty for every runtime file; `test/test-compact-surface.ts` (89 passed) and
`test/test-compact-measurements.ts` pass, so tool schemas and outputs match
0.2.5. Integration suite: 148 passed, 0 failed.

## 0.2.5

### Fixed

- Broker: presence notices no longer pile up. Every death and revive wrote a
  new "Peer X (cwd) disconnected." / "Peer X reconnected." system message and
  nothing superseded them: one live database held 5,772 disconnected + 5,580
  reconnected notices, and a single check-messages result carried 203. A new
  notice about a peer now replaces that member's unread notice about the same
  peer and pool (superseded messages without recipients are deleted), and a
  member whose last read notice already shows the new state gets none. A member
  holds at most one unread presence notice per peer and pool, and none when the
  peer is back in the state the member last read. Notices are still plain
  `system` messages; chat is never touched.
- Broker: no mass death after system sleep. Peer ages are wall-clock and
  include the sleep, but the 30 s stale-sweep timer stops while the Mac sleeps,
  so after a wake longer than ~45 s the overdue sweep ran before the peers'
  queued heartbeats and marked every member dead, followed seconds later by a
  revive each (134 of 135 multi-peer disconnect bursts started within 30 s of a
  wake). A sweep that fires more than one heartbeat interval later than
  scheduled now marks nobody dead, and ages count from the wake at the earliest,
  which gives every peer one heartbeat grace window. Normal stale detection is
  unchanged.

Regression test: `npm run test:presence` (`test-presence-notices.ts`, also part
of `test-integration.sh`).

### Added

- grok-cli runtime: first-class peers with stable identity and message delivery.
  `cct install --grok` / `cct uninstall --grok` write or remove
  `~/.grok/hooks/cct.json` (honors `GROK_HOME`). The MCP server is reused from
  `~/.claude.json`, which grok loads; `[mcp_servers.cct]` is added to
  `~/.grok/config.toml` only when that entry is missing. Without runtime flags,
  `cct install` also selects grok when `grok` is on PATH or `~/.grok` exists.
  - Detection prefers the nearest ancestor process named `grok` over env vars
    (`AI_AGENT=os` leaks into a grok started from an os shell).
  - Identity `grok:<GROK_SESSION_ID>` (fallback `grok-host:<pid>_<start>`): the same
    peer survives MCP respawns, `grok -r` and reconnects. Names are `grok-XXXX`.
    The pidmap is `grok_<pid>_<start>` so Claude's `hook.sh` (also loaded by grok)
    can never match it.
  - Busy delivery: `hook-grok.sh` adds a non-blocking `PreToolUse` note once per
    unread state and holds the turn end once (`Stop`, guarded by `stopHookActive`).
  - Idle delivery: the agent starts one persistent `monitor` running
    `monitor-grok.sh`; each new unread state wakes it. Grok discards
    `UserPromptSubmit` stdout, so there is no prompt injection.
  - Visible signal: `statusline-grok.sh`, a `[ui.status_line]` command row refreshed
    every 2s: `CCT <name> · ✉ DM(1) @pool(2) · wake on|off`. Installed only when
    `config.toml` has no `status_line`; an existing one is never replaced. The grok
    pidmap gained a third field (the session id) so the row can find its peer.
  - Idle wake survives `grok -r` and `/new`: the monitor writes a heartbeat, and the
    first tool call of a grok process without a live monitor gets a one-time reminder
    to start one (verified: an agent given a prompt that never mentioned CCT started it).
  - Limits: hooks need folder trust (`/hooks-trust` or `--trust`), including
    user-level hooks; the agent must start the monitor. Headless `grok -p` runs: the
    reminder makes the agent start the monitor, and a running monitor keeps `grok -p`
    from exiting (seen live, not yet fixed).
  - Acceptance: `npm run test:grok` (87 checks; private broker, temp `HOME`/`GROK_HOME`). Also
    verified by hand against grok 1.0.77 (idle wake, busy nudge, resume identity,
    monitor reminder). The status row itself is only unit-tested against grok's
    documented payload: `[ui]` loads solely from `~/.grok/config.toml`.

### Fixed

- Claude Code: `hook.sh` never blocked on unread messages. Since 2026-07-03 (commit
  2ba3729, first released in 0.2.0) it read the pidmap and flag with `read -r ... || exit 0`, but CCT writes
  both files without a trailing newline, so `read` returned 1 and the hook exited
  before checking anything. Only the 60s cron poll delivered. Now `|| [ -n "$VAR" ]`,
  as the Codex hooks already did. Sessions that were silently skipped will start to
  be blocked on their next tool call after an unread message, as designed.
- All runtimes: a message that arrived after an agent had read once did not raise
  the unread flag until the next explicit `cct_check_messages`: the poller skipped
  flag writes while a deferred ack was pending. It now keeps polling and subtracts
  the pending batch per pool, and discards a result that raced with an ack.

## 0.2.4

Hotfix on 0.2.3. No other changes.

### Fixed

- os: DM bodies were delivered twice when a DM started an idle session. Since
  Pi #10739 (os 1.3.x), a run started by `pi.sendMessage(..., { triggerTurn: true })`
  also fires `before_agent_start`, and the handler drafted the still-unconsumed batch
  again under a new nonce. It now skips that event when the starting message is its
  own `cct-inbox` batch. Older hosts are unaffected. Deliveries at tool boundaries and
  on human prompts were always single. Regression test in `test-os-inbox-pump.ts`.

## 0.2.3

The footer has automated acceptance only: no user visual approval is recorded for it. The 0.2.1
approval covers the incoming and outgoing cards. The earlier 0.2.2 candidate was
never published; its footer and flag changes ship in 0.2.3.

### Added

- `cct version` (also `--version`, `-v`) prints the package version.
- `cct status --json` prints one machine-readable object without requiring a
  running broker: `schema` (1), `version`, `package_dir`, `node`, `broker`
  (`url`, `mode`, `running`, `peers`, `pools`) and `os` (resolved settings, MCP and
  wrapper-state paths; `extension`, `wrapper`, `adapter_state`, `mcp_server`,
  `mcp_command_ok`, `mcp_env_ok`, `stale`, `connected`, `errors`). It is read-only
  and exits 0 whatever the state. `connected` means this package's
  `os-extension.ts` is enabled and `mcpServers.cct` runs this package's
  `server.ts` with an existing command and the os environment. `stale` means
  entries from another CCT install: rerun `cct install --os`.

### Fixed

- The broker is now started with the node running CCT and CCT's own pinned tsx
  (`server.ts` lazy start, `cct start`, `cct lan-start`). These used
  `npx tsx`, which on a global install could download an unpinned tsx or fail
  offline. The opencode plugin and the Claude/Codex MCP launch commands are unchanged.

### Changed

- os footer consolidation: the canonical `os-extension.ts` owns one footer status key,
  `cct`, shown as `CCT: <peer name> | DM(n) | @pool(n) | <short exceptional state>`.
  The personal statusline duplicated identity and flags. It is superseded by this key
  once activation is decided. `cct-wake` no longer owns a status key.
- Each unread pool is its own `|` segment, for example
  `CCT: os-xxxx | DM(2) | @alpha(1) | @beta(3)`. Pools are no longer space-joined
  inside one segment, and the earlier three-pool cap and `+N` overflow are removed. A
  `|` inside a pool name is shown as `¦` so separators stay unambiguous.
- A display name longer than 40 characters is never truncated. The footer shows the
  unique peer ID instead, because an ellipsis could resemble another peer.
- Footer file reads are bounded: file B 4 KiB, session marker 512 bytes and unread flag
  64 KiB. Larger files are rejected whole, never truncated. An oversized flag shows
  `flags unavailable`. The delivery path reads file B with the same 4 KiB bound; valid
  files behave as before.
- A malformed, oversized or unreadable file B keeps the identity already resolved in
  the session. Delivery still cannot resolve the peer from that file, so it reports
  `inbox stale` and makes no delivery attempt.
- Verbose delivery reasons stay in `/cct-wake`. The footer shows only short
  exceptional states. Usual scheduled, appended and pending states are omitted.
- Unread flag contract in `shared/unread-flag.ts`, shared by every writer and reader.
  Pool names escape `%`, `,`, `:`, `|`, control characters and the exact name `DM`
  (as `%44M`). Direct unread stays `DM`. `total` is the sum of the entries. Hook scripts
  read only the count and are unchanged, but they echo the escaped entries into
  reason text. Pool names containing those characters therefore appear escaped there.
  The personal Claude statusline shows the stored escaped form.
- Version 0.2.3 in `package.json`, `package-lock.json` and `npm-shrinkwrap.json`.

### Compatibility

- Unread flag: no wire schema change. A flag is rewritten only by its own peer's MCP
  server. Until that peer runs 0.2.3 and polls, or calls `cct_check_messages`, its footer
  may show: a raw name containing an escape-like sequence (`%2C`, `%44M`, …) decoded
  (`a%2Cb` as `a,b`); a raw pool named exactly `DM` as direct unread (`DM(n)`, not
  `@DM(n)`); or `flags unavailable` for a raw name containing `,`. Totals, counts, hook
  scripts and delivery are unaffected, and the footer never drives delivery or
  acknowledgment. No migration is provided. Protocol expansion was rejected as
  disproportionate for a display-only ambiguity.

### Fixed

- A real pool named `DM` was indistinguishable from direct unread in the flag.
- Pool names containing `,`, `:` or `|` could corrupt the flag summary.
- After `cct_check_messages`, the non-os flag kept a per-pool summary that still
  counted the batch just returned, while the total excluded it. Summary and total
  now agree. Legacy flags the strict reader cannot parse unambiguously (for example
  a comma inside a pool name) show `flags unavailable` until the next poll rewrites them.

### Tests

- `test-os-footer.ts`: flag and identity contract, freshness boundaries, footer
  composition (one segment per pool), and the real os-extension status surface with
  the single `cct` key.
- `test-os-footer-broker.ts`: isolated real broker plus real os and claude MCP
  servers. The flag matches broker rows, including a pool named `DM` and delimiter
  names. Each pool is checked as its own footer segment. Also checks no stale summary
  after `cct_check_messages`.
- `test-os-autostart.py` (installed-runtime acceptance) reads the canonical `cct` key
  from the host RPC `setStatus` stream. It no longer loads or reads a personal
  footer. Its MCP child environment matches `cct install --os`
  (`CCT_TOOL_SURFACE=compact`, `CCT_OS_INBOX_BODY=1`), because the footer's inbox state
  depends on the body feed. It asserts the footer and the absence of any `cct-wake`
  status key. Private HOME, CCT_DIR and broker; no operator state is read or written.
- `test-compact-packed.ts` accepts `CCT_PACK_ARTIFACT` (and optional
  `CCT_PACK_ARTIFACT_SHA256`) to test an exact archive instead of a fresh pack.
- `test-os-footer.ts` also covers the 40/41-character name boundary, identity fallback,
  bounded B, marker and flag reads (exact limit and one byte over), and exactly one
  identity segment.
- `npm run test:os-footer` runs both footer suites. `test-os-inbox-pump.ts` asserts the
  footer and the `/cct-wake` diagnostic separately.

### Known issues (preexisting; not changed in 0.2.3)

- The os unread flag and body feed use `/message/peek`, which does not filter by active
  pool membership. `/message/unread-count` does. Unread messages from a pool the peer
  has left therefore still count in the os footer and body feed, and in
  `cct_check_messages`. Verified on a private broker
  (before leave: unread-count 2, after leave: unread-count 0, peek 2). No regression
  covers it yet. Fixing it changes delivery and needs its own decision.
- At startup the os footer can show `inbox stale` for up to about two seconds, until the
  first poll writes the body feed.

## 0.2.1 — 2026-10-12

Published as `@omicsos/cct@0.2.1` and GitHub `v0.2.1`. The registry artifact,
clean production-only installation and actual CLI are verified. The existing
GitHub `v0.2.0` tag is preserved; no earlier history was overwritten.

### Added

- Automatic actual-body DM delivery for open os TUI/RPC sessions at safe
  boundaries, without a model-issued inbox check for already-presented bodies.
- Bounded late acknowledgments after a completed response to exact known body
  context. This is response evidence, **not task-completion acknowledgment**.
- Readable incoming sender/body and outgoing target/body/status cards, with
  explicit foreground and matching background across wrapped/padded rows.
  User visual approval of these cards is complete.
- Shipped CCT-owned `os-mcp-extension.ts` presentation wrapper delegating to the
  original, unmodified `pi-mcp-adapter@2.33.0` factory. Only CCT display callbacks
  are decorated; no os-core or third-party file edits are required.
- Reversible installer support for exactly one verified explicit global adapter
  file/single-factory directory outside autoextensions. Replacement keeps the
  adapter's slot, places the CCT body extension first, preserves unrelated order,
  and saves per-profile `cct-adapter.json` outside `extensions/`. Uninstall
  restores the exact original entry and removes owned state.

### Installation and compatibility

- Merged the reviewed WSL2/Ubuntu installation guidance and aligned it with the
  supported adapter setup. Minimum Node version is **22.19.0**.
- Runtime dependency pins: `@modelcontextprotocol/sdk@1.30.1` and `tsx@4.23.15`.
- Adapter activation via packages, autoextensions, CLI flags or project settings
  is initially unsupported. Known ambiguous/invalid activation and conflicting
  saved state fail before config writes; missing explicit adapter capability
  is reported rather than silently claimed.
- All delegated MCP tools and commands carry the wrapper's `sourceInfo`, including
  non-CCT registrations. The public extension API cannot preserve original
  adapter provenance; execution and non-CCT renderers remain unchanged.
- Preserved the existing OpenCode Phase 1 identity work without claiming complete
  OpenCode delivery, installer or feature support.
- Public documentation no longer depends on operator-specific receipts, rollback
  scripts, personal footer paths or ignored planning documents.

### Security and delivery boundaries

- SQLite `read_at` remains authoritative; private files are bounded derived feeds,
  not a second queue. Owner takeover requires verified exit/PID reuse.
- Peers cannot expand user authorization. Loopback locality is not authentication;
  remote automatic delivery requires host opt-in and host opt-out takes precedence.
- Cancellation retains unread bodies; budgets bound automatic starts, not total
  inference/spending. Pool, oversized and recovery reads remain manual.
- Send confirmation is not receipt or completion. No fsync handoff, exactly-once
  effects, closed-process wake, crash-proof retention or long body soak is claimed.

See the [delivery contract](docs/DM_BODY_PROTOTYPE.md) for details.
