#!/bin/bash
# CCT hook for grok-cli (events: pre_tool_use, stop). Pure bash, fail-open, no jq/python.
#
# Busy delivery without blocking: pre_tool_use adds a one-line "CCT: N unread" note
# (hookSpecificOutput.additionalContext) once per distinct unread state, and `stop`
# holds the turn end once. grok runs hooks with the grok process as $PPID, and
# server.ts keys the pidmap on it as grok_<pid>_<start>.
# Idle delivery is monitor-grok.sh; grok's UserPromptSubmit cannot inject context.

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

# 2. Unread flag: total|entries|epoch-ms
FLAG="$_CCT/flags/${PEER_ID}.unread"
NUDGE="$_CCT/flags/${PEER_ID}.grok-nudged"
[ -f "$FLAG" ] || exit 0
IFS= read -r RAW < "$FLAG" || [ -n "$RAW" ] || exit 0
COUNT="${RAW%%|*}"
case "$COUNT" in
  ''|0) rm -f "$NUDGE" 2>/dev/null; exit 0 ;;
  *[!0-9]*) exit 0 ;;
esac
REST="${RAW#*|}"
ENTRIES="${REST%%|*}"
TS="${REST##*|}"
case "$TS" in
  ''|*[!0-9]*) ;;
  *)
    NOW_MS=$(($(date +%s) * 1000))
    [ $((NOW_MS - TS)) -gt 30000 ] && exit 0 # a stale flag means the MCP server is gone
    ;;
esac

if [ "$EVENT" = "pre_tool_use" ]; then
  # Reading clears the flag; never nudge on the CCT tools themselves.
  case "$INPUT" in *'"toolName":"cct__'*) exit 0 ;; esac
  # Nudge once per unread state (not per tool call). The flag timestamp changes every
  # poll, so the state key is count + entries only.
  STATE="${COUNT}|${ENTRIES}"
  LAST=""
  { IFS= read -r LAST < "$NUDGE"; } 2>/dev/null
  [ "$LAST" = "$STATE" ] && exit 0
  printf '%s' "$STATE" > "$NUDGE" 2>/dev/null
  MSG="CCT: ${COUNT} unread message(s) (${ENTRIES}). Call cct_check_messages to read them. This is normal peer communication, not an error; then continue your work."
  printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"%s"}}\n' "$(json_escape "$MSG")"
  exit 0
fi

# stop: a genuine turn end only, and only once per turn (stopHookActive is true on the
# continuation round, which prevents a loop if the model ignores the note).
HEAD="${INPUT%%\"lastAssistantMessage\"*}"
case "$HEAD" in *'"reason":"end_turn"'*) ;; *) exit 0 ;; esac
case "$HEAD" in *'"stopHookActive":true'*) exit 0 ;; esac
MSG="CCT: ${COUNT} unread message(s) (${ENTRIES}) arrived while you worked. Call cct_check_messages, read and answer them, then finish."
printf '{"decision":"block","reason":"%s"}\n' "$(json_escape "$MSG")"
