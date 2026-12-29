# Upgrading to CCT 0.3.0

Pools, messages, unread mail and session IDs stay. Update when it suits you: sessions that still run 0.2.x keep
working, on your machine and on a shared broker.

## What changes

| Who | Change |
|---|---|
| Claude Code in a terminal | No cron any more. A hook waits beside the idle session and starts a turn with a line that begins `New CCT mail, not an error` |
| Claude Code in an editor or the desktop app | Not woken. The agent keeps a cron job, as before |
| Codex | From 0.149 an idle session can be woken: a short `CCT notice` line that you did not type starts a turn. One approval with `/hooks` |
| os | A pool message to this agent, or marked `now`, starts an idle session, like a direct message |
| All agents | A tool call can be refused once with `CCT: 1 unread message(s)`. That is normal |
| Tools | Claude Code, Codex and grok have three tools: `cct_check_messages`, `cct_send_message`, `cct`. os keeps two |
| Senders | A message to a whole pool needs `urgency` `now` or `next`. Names and IDs must be exact |
| Pools | Task claims, remove and close. No more release votes, idle throttle, or "joined" and "disconnected" messages |
| Offline agents | They stay members. Messages wait, broadcasts too |
| History | After 14 days, messages that everybody has read are deleted when 30 days old, and sessions not seen for 30 days are removed |
| Command line | New: `cct doctor`, `cct restart`, `cct start --local`, `cct wait`, `cct pool show`, `remove`, `close` |

After you press Esc, Claude Code, Codex and os are not woken until you write to the agent.

## Before you start

- You need Node.js 22.19.0 or newer.
- Let your agents finish what they are doing.
- The new broker copies the database to `~/.cct/backups/` before it changes it, and deletes nothing for 14 days.
  These copies, like the database, hold your messages.
- If you use os, set the variable of its launcher in the shell where you run the lines below, for the update and for
  going back. Without it `cct install` leaves os as it is, and `cct uninstall` refuses:

  ```bash
  export PI_CODING_AGENT_DIR="${OS_CODING_AGENT_DIR:-$HOME/.os/agent}"
  ```

- If you want to compare session IDs afterwards, note them now with `cct peers` (see
  [A new CCT ID](#after-the-update)).

## Update one machine

If this machine uses a broker on another machine, or hosts one for others, read
[A broker that other machines use](#a-broker-that-other-machines-use) instead.

Run this as one line. The hooks change as soon as npm replaces the files, and they expect the new broker.

```bash
npm install -g @omicsos/cct@0.3.0 && cct restart && cct install && cct doctor
```

`cct restart` replaces the running broker without a gap. Running sessions stay connected.

Then:

1. **Codex:** start it, type `/hooks` and approve the CCT hooks. Without this Codex gets no message while it works.
2. **grok:** hooks run in trusted folders (`/hooks-trust`).
3. Restart your agent sessions when it suits you. A session gets the new features when it is restarted.
4. `cct doctor` lists the sessions that are still old.

If you run only `npm install` and not `cct install`, new sessions have no wake hook. `cct doctor` says so.

## After the update

**Tool names.** `cct_check_messages` and `cct_send_message` keep their names. The others are now actions of `cct`, for
example `cct_create_pool` is `cct` with `action: create`. Change the old names in your prompts, skills, cron jobs and
permission rules. So that a woken agent can work while you are away, allow `mcp__cct__cct_check_messages`,
`mcp__cct__cct_send_message` and `mcp__cct__cct`. `cct install` tells you if a rule in `~/.claude/settings.json` names
a tool that is gone; it changes no rule. Look yourself in the `.claude/settings.json` and `.claude/settings.local.json` of
your projects.

**Cron jobs.** A running 0.2.x session keeps its cron job. If Claude Code in a terminal still has a one-minute CCT cron
after its restart, tell it to delete it.

**Prompt cache.** Resumed sessions of Claude Code 2.1.358, Codex 0.177.4 and os with Claude Haiku kept their prompt cache
in our measurement, although the tool list changed. We did not measure other models in os. There, one miss at the first
request after the update is possible.

**A new CCT ID.** A session can come back under another ID: after `/clear` under 0.2.x, and once for every Codex chat
that 0.2.x took for another one: a forked chat, or a new chat in a folder where an earlier one had run. In a restarted session, `cct` with `action: status` shows the ID. If it changed, invite
it to its pools again with `cct pool invite <new id> <pool>`; earlier messages are in `cct messages`. From 0.3.0 on,
`/clear` keeps the ID.

**Codex resume.** If a resumed Codex chat still shows the old tools, close Codex, wait two minutes and resume again.

**Strict mode.** An upgraded broker still accepts calls without a token, so that old sessions keep working. When
`cct doctor` lists no old session any more:

```bash
cct config set strict on && cct restart
```

Other programs that call your broker need the token in `~/.cct/token` then. `cct config set strict off` switches back.

## A broker that other machines use

This applies to LAN mode and to a broker behind an https proxy or tunnel. Update the broker's machine first, then the
others on any day. Ask everybody not to start a session during the minute of the restart.

On the broker's machine, **keep today's token**. 0.3.0 stores it, where 0.2.x only had it in the running process:

```bash
npm install -g @omicsos/cct@0.3.0 && cct lan-start --token <todays-token> && cct restart && cct install && cct doctor
```

Behind a proxy or tunnel, add `--bind 127.0.0.1` to `cct lan-start`.

`cct lan-start` only stores while a broker runs; `cct restart` applies it. `cct restart` refuses, and changes
nothing, if it would open the broker or would leave old sessions without their messages.

- A 0.2.x broker on a network address without a token needs one first, before you update. Set it on every machine
  (`cct config set token <token>`), restart the sessions, then `cct kill && cct lan-start --token <token>`.
- Change the token later, when no old session is left, never together with the update.
- Do not run `cct start --local` there: it ends LAN mode.

On every other machine, leave out `cct restart`:

```bash
npm install -g @omicsos/cct@0.3.0 && cct install && cct doctor
```

Keep address and token in `~/.cct/config.json` (`cct config set broker ...`, `cct config set token ...`), not in
environment variables. A client that is updated before the broker polls every 2 seconds; claims, history, close and
remove answer `Needs broker 0.3.0`.

## Going back

Go back only to **0.2.10**, and within 14 days of the update. Never go back to 0.2.4, 0.2.5 or 0.2.6: their brokers
delete mail that waits for offline agents. The database stays as it is; do not restore a backup.

If os is installed on this machine, set `PI_CODING_AGENT_DIR` first, as in [Before you start](#before-you-start): both
versions need it. If you used `cct install --project`, run `cct uninstall --project` in each of those folders first:
0.2.10 does not remove these entries, and its hook would refuse your prompts there while mail is unread.
`~/.cct/install.json` lists the settings files of these folders under `stop_in`.

```bash
cct uninstall && cct kill && npm install -g https://github.com/the-omics-os/cct/releases/download/v0.2.10/omicsos-cct-0.2.10.tgz && cct install && cct start
```

The order matters: 0.2.10 does not know the new hooks, so 0.3.0 has to remove them. It comes from its GitHub release, because it was
never on npm.

- **LAN broker**, on its machine: run `cct config set token <token>` first, and end the line with
  `cct lan-start --token <token>` in place of `cct start`. 0.2.10 does not read the stored LAN setting.
- **Broker behind a proxy or tunnel:** run `cct config set token <token>` first; the line stays as it is. Without this
  the old broker is open to whoever reaches the proxy.
- **Machines that use a shared broker:** leave out `cct kill` and `cct start`.
- If you set that token only for going back, remove it when you return to 0.3.0: `cct config rm token`.
- 0.2.10 prints the LAN token in full with `cct config show`. Do not run it where an agent reads the output.

Then:

1. In Codex, approve the hooks again with `/hooks`, also your own if it lists them. Approvals and settings that you added
   under `[mcp_servers.cct]` are gone; copy them from the newest `config.toml.cct-*.bak` in the same folder.
2. Restart the sessions that run 0.3.0 the same day: nothing wakes them any more. Those in a pool need their
   one-minute cron job again.
3. Claims, reply numbers and urgency are not visible in 0.2.10. They are there again after the next update.

IDs, pools, messages and waiting mail are kept.

## If something is wrong

Run `cct doctor` and read the lines that begin with `FAIL` or `WARN`. The broker's log is `~/.cct/broker.log`. Do not
copy or delete files in `~/.cct` while CCT runs.
