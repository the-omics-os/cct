#!/bin/bash
# CCT idle-delivery monitor for grok-cli. Run it as ONE persistent `monitor`:
# every line it prints wakes the agent, so it prints once per new unread state and
# is silent otherwise. Usage: monitor-grok.sh <peer_id>
# Exits when the peer's unread flag disappears or goes stale (the MCP server exited).

PEER_ID="$1"
case "$PEER_ID" in
  ''|*[!a-zA-Z0-9_-]*) echo "usage: monitor-grok.sh <peer_id>" >&2; exit 2 ;;
esac
_CCT="${CCT_DIR:-$HOME/.cct}"
FLAG="$_CCT/flags/${PEER_ID}.unread"
# Heartbeat (epoch seconds, rewritten every poll): lets hook-grok.sh and statusline-grok.sh
# tell a live monitor from a missing one. Removed on exit.
ALIVE="$_CCT/flags/${PEER_ID}.grok-monitor"
trap 'rm -f "$ALIVE"' EXIT
trap 'exit 0' TERM INT HUP
# A foreground sleep would delay the trap until it ends; wait is interrupted at once.
nap() { sleep "$1" & wait $!; }

# Sets COUNT and ENTRIES for a fresh, non-zero flag; COUNT=0 otherwise.
read_flag() {
  COUNT=0; ENTRIES=""
  [ -f "$FLAG" ] || return 1
  local raw="" rest ts
  IFS= read -r raw < "$FLAG" || [ -n "$raw" ] || return 1
  local c="${raw%%|*}"
  case "$c" in ''|0|*[!0-9]*) return 0 ;; esac
  rest="${raw#*|}"
  ts="${rest##*|}"
  case "$ts" in ''|*[!0-9]*) return 1 ;; esac
  [ $(( $(date +%s) * 1000 - ts )) -gt 30000 ] && return 1
  COUNT=$c
  ENTRIES="${rest%%|*}"
  return 0
}

LAST=""
MISSING=0
while :; do
  printf '%s' "$(date +%s)" > "$ALIVE" 2>/dev/null
  if read_flag; then
    MISSING=0
    if [ "$COUNT" -gt 0 ]; then
      STATE="${COUNT}|${ENTRIES}"
      if [ "$STATE" != "$LAST" ]; then
        nap 2 # coalesce a burst into one wake
        read_flag && [ "$COUNT" -gt 0 ] && {
          LAST="${COUNT}|${ENTRIES}"
          echo "CCT: ${COUNT} unread message(s) (${ENTRIES}). Call cct_check_messages now, read them, and reply if needed."
        }
      fi
    else
      LAST=""
    fi
  else
    MISSING=$((MISSING + 1))
    [ "$MISSING" -ge 60 ] && exit 0
  fi
  nap 1
done
