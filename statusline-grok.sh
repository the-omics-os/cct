#!/bin/bash
# CCT status-line row for grok-cli ([ui.status_line] type = "command"). Pure bash.
# grok pipes a JSON payload on stdin; its session_id finds this session's peer through the
# third field of the grok pidmap (id|name|<session id>). Prints nothing when the session
# has no CCT peer. Examples of the row:
#   CCT grok-qupb · wake on
#   CCT grok-qupb · ✉ DM(1) @feature(2) · wake off
# `wake` is idle delivery: on = a monitor-grok.sh heartbeat is fresh.

INPUT=$(cat)
SID=$(printf '%s' "$INPUT" | sed -n 's/.*"session_id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
case "$SID" in ''|*[!a-zA-Z0-9_-]*) exit 0 ;; esac

_CCT="${CCT_DIR:-$HOME/.cct}"
PEER_ID=""; NAME=""
for f in "$_CCT"/pidmaps/grok_*; do
  [ -f "$f" ] || continue
  LINE=""
  IFS= read -r LINE < "$f" || [ -n "$LINE" ] || continue
  IFS='|' read -r ID NM S <<< "$LINE"
  if [ "$S" = "$SID" ] && [ -n "$ID" ]; then PEER_ID=$ID; NAME=$NM; break; fi
done
[ -n "$PEER_ID" ] || exit 0

NOW=$(date +%s)

# Unread: total|entries|epoch-ms, ignored when stale (the MCP server is gone).
UNREAD=""
RAW=""
{ IFS= read -r RAW < "$_CCT/flags/${PEER_ID}.unread"; } 2>/dev/null
C="${RAW%%|*}"
case "$C" in
  ''|0|*[!0-9]*) ;;
  *)
    REST="${RAW#*|}"
    TS="${REST##*|}"
    case "$TS" in
      ''|*[!0-9]*) ;;
      *)
        if [ $(( NOW * 1000 - TS )) -le 30000 ]; then
          IFS=',' read -ra TOKENS <<< "${REST%%|*}"
          for t in "${TOKENS[@]}"; do
            n="${t##*:}"; k="${t%:*}"; k=${k//\\/\\\\}
            if [ "$k" = "DM" ]; then UNREAD="$UNREAD DM($n)"; else UNREAD="$UNREAD @$k($n)"; fi
          done
          [ -n "$UNREAD" ] || UNREAD=" $C"
        fi
        ;;
    esac
    ;;
esac

T=""
{ IFS= read -r T < "$_CCT/flags/${PEER_ID}.grok-monitor"; } 2>/dev/null
case "$T" in ''|*[!0-9]*) T=0 ;; esac
if [ $(( NOW - T )) -le 10 ]; then WAKE="\033[32mwake on\033[0m"; else WAKE="\033[31mwake off\033[0m"; fi

ROW="\033[2mCCT ${NAME:-$PEER_ID}\033[0m"
[ -n "$UNREAD" ] && ROW="$ROW · \033[1;33m✉${UNREAD}\033[0m"
printf '%b\n' "$ROW · $WAKE"
