# CCT — project instructions

Real-time inter-session messaging and service discovery for coding agents: Claude Code, Codex CLI and os.
Peers talk in named pools through an HTTP broker over SQLite. **This repository is public: a push is publication.**

## Commands

```bash
cct install | uninstall          # register/remove MCP server and hook (all detected runtimes)
cct install --os | --project     # os only (adapter required) | Claude Code project scope
cct status | whoami | peers | pools | services
cct send <peer> "msg" | broadcast <pool> "msg" | messages
cct pool create X | pool invite P X
cct start | kill                 # broker (detached, localhost)
cct lan-start --token <secret>   # broker on 0.0.0.0 with bearer auth
cct config                       # show/set broker URL and token
npm test                         # tsx --test
npm run test:os-identity         # source identity checks
```

## Rules

1. `docs/ARCHITECTURE.md` is the source of truth for design decisions.
2. SQLite is the only message store; flag files are derived caches.
3. The hook must be pure bash: no python, no curl, no jq, under 10ms.
4. Never block CCT tools or ToolSearch in the hook; that prevents infinite loops.
5. Peer secrets are required on all mutating peer endpoints. CLI and service endpoints are unauthenticated
   (localhost only); in LAN mode a bearer token protects every endpoint except `/health`.
6. `~/.cct/` must be 0700; permissions are checked and corrected at startup.
7. Every multi-step mutation uses a transaction: pool create/join/invite, message send, peer death.
8. `read_at` is the only message state: NULL means unread. There are no delivered or ack states.
9. Flag format is `total|entries|timestamp` (`shared/unread-flag.ts`; a pool really named `DM` is `%44M`), written
   atomically with temp and rename. The hook ignores flags older than 30s.
10. The CLI never creates ephemeral peers; it uses the dedicated `-cli` broker endpoints.
11. Never move or overwrite the `v0.2.0` tag.
12. Token-cost gate: no release without both checks of the company doc `token-cost-gate.md`: a regression test that
    proves the change is append-only for a session, and a measurement that explains every prompt-cache miss.

## Where to read

| Topic | Read |
|---|---|
| Architecture, project structure, broker endpoints, runtime dir, sister projects | `.os/docs/reference/architecture.md` |
| How each runtime receives messages, stable identity, Codex | `.os/docs/reference/runtimes.md` |
| os install, adapter, footer, delivery contract, auto-wake limits | `.os/docs/reference/os-integration.md` |
| Tool surfaces, peer addressing, status line, LAN mode | `.os/docs/reference/surfaces.md` |
| Design rationale and decisions (D1 to D20) | `docs/ARCHITECTURE.md` |
| os automatic-body contract and limits | `docs/DM_BODY_PROTOTYPE.md`, `docs/os.md` |
| WSL2 / Ubuntu install | `docs/WSL_INSTALL.md` |
| Release notes | `CHANGELOG.md` |
