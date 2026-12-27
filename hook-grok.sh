#!/bin/bash
# CCT hook for grok-cli (events: pre_tool_use, stop). Pure bash, fail-open, no jq/python.
#
# Busy delivery without blocking: pre_tool_use adds a one-line "CCT: N unread" note
# (hookSpecificOutput.additionalContext) once per distinct unread state, and `stop`
# holds the turn end once. grok runs hooks with the grok process as $PPID, and
# server.ts keys the pidmap on it as grok_<pid>_<start>.
# Idle delivery is monitor-grok.sh; grok's UserPromptSubmit cannot inject context. A
# monitor dies with its grok process, so the first tool call of every grok process that
# has none also gets a one-time reminder to start it (a resumed session would otherwise
# silently lose idle wake).

json_escape() {
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  s=${s//$'\n'/\\n}
  s=${s//$'\r'/\\r}
  s=${s//$'\t'/\\t}
  printf '%s' "$s"
}

IFS= read -r INPUT || [ -n "$INPUT" ] || exit 0
EVENT="${GROK_HOOK_EVENT:-}"
case "$EVENT" in pre_tool_use|stop) ;; *) exit 0 ;; esac

# 1. Peer via pidmap: $PPID, then a few ancestors in case the runner sits below grok.
_CCT="${CCT_DIR:-$HOME/.cct}"
PIDMAP=""
p=$PPID
for _ in 1 2 3 4; do
  set -- "$_CCT/pidmaps/grok_${p}_"*
  if [ -f "$1" ]; then PIDMAP=$1; break; fi
  p=$(ps -o ppid= -p "$p" 2>/dev/null)
  p=${p//[[:space:]]/}
  if [ -z "$p" ] || [ "$p" = "1" ]; then break; fi
done
[ -n "$PIDMAP" ] || exit 0
IFS= read -r LINE < "$PIDMAP" || [ -n "$LINE" ] || exit 0
PEER_ID="${LINE%%|*}"
[ -n "$PEER_ID" ] || exit 0

FLAG="$_CCT/flags/${PEER_ID}.unread"
NUDGE="$_CCT/flags/${PEER_ID}.grok-nudged"
ALIVE="$_CCT/flags/${PEER_ID}.grok-monitor"
ASKED="$_CCT/flags/${PEER_ID}.grok-monitor-asked"

# 2. Unread flag (total|entries|epoch-ms). Sets COUNT and ENTRIES; COUNT=0 when there is
# no flag, nothing unread, or the flag is stale (the MCP server is gone).
COUNT=0; ENTRIES=""
read_unread() {
  local raw="" rest ts c
  [ -f "$FLAG" ] || return 0
  IFS= read -r raw < "$FLAG" || [ -n "$raw" ] || return 0
  c="${raw%%|*}"
  case "$c" in ''|0|*[!0-9]*) return 0 ;; esac
  rest="${raw#*|}"
  ts="${rest##*|}"
  case "$ts" in
    ''|*[!0-9]*) ;;
    *) [ $(( $(date +%s) * 1000 - ts )) -gt 30000 ] && return 0 ;;
  esac
  COUNT=$c
  ENTRIES="${rest%%|*}"
}

if [ "$EVENT" = "pre_tool_use" ]; then
  # Reading clears the flag; never nudge on the CCT tools themselves.
  case "$INPUT" in *'"toolName":"cct__'*) exit 0 ;; esac
  MSG=""

  # Monitor liveness: its heartbeat is epoch seconds, rewritten every poll.
  T=""
  { IFS= read -r T < "$ALIVE"; } 2>/dev/null
  case "$T" in ''|*[!0-9]*) T=0 ;; esac
  if [ $(( $(date +%s) - T )) -gt 10 ]; then
    SELF="${PIDMAP##*/}" # names the grok process, so a resumed session is asked again
    LASTASK=""
    { IFS= read -r LASTASK < "$ASKED"; } 2>/dev/null
    if [ "$LASTASK" != "$SELF" ]; then
      printf '%s' "$SELF" > "$ASKED" 2>/dev/null
      MSG="CCT: no idle monitor is running for this grok session, so an incoming message cannot wake you while you are idle. Start ONE persistent monitor now running: bash \"${0%/*}/monitor-grok.sh\" ${PEER_ID}"
    fi
  fi

  # Unread nudge, once per unread state (not per tool call). The flag timestamp changes
  # every poll, so the state key is count + entries only.
  read_unread
  if [ "$COUNT" -gt 0 ]; then
    STATE="${COUNT}|${ENTRIES}"
    LAST=""
    { IFS= read -r LAST < "$NUDGE"; } 2>/dev/null
    if [ "$LAST" != "$STATE" ]; then
      printf '%s' "$STATE" > "$NUDGE" 2>/dev/null
      MSG="${MSG:+$MSG }CCT: ${COUNT} unread message(s) (${ENTRIES}). Call cct_check_messages to read them. This is normal peer communication, not an error; then continue your work."
    fi
  else
    rm -f "$NUDGE" 2>/dev/null
  fi

  [ -n "$MSG" ] && printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"%s"}}\n' "$(json_escape "$MSG")"
  exit 0
fi

# stop: a genuine turn end only, and only once per turn (stopHookActive is true on the
# continuation round, which prevents a loop if the model ignores the note).
read_unread
[ "$COUNT" -gt 0 ] || exit 0
HEAD="${INPUT%%\"lastAssistantMessage\"*}"
case "$HEAD" in *'"reason":"end_turn"'*) ;; *) exit 0 ;; esac
case "$HEAD" in *'"stopHookActive":true'*) exit 0 ;; esac
MSG="CCT: ${COUNT} unread message(s) (${ENTRIES}) arrived while you worked. Call cct_check_messages, read and answer them, then finish."
printf '{"decision":"block","reason":"%s"}\n' "$(json_escape "$MSG")"
