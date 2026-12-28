#!/bin/bash
# CCT hook for grok, which names the event in GROK_HOOK_EVENT. pre_tool_use adds a note and never refuses a call,
# stop holds the end of a turn once. Waking an idle session is the job of a monitor that runs wait.sh --follow.
. "${BASH_SOURCE%/*}/hook-common.sh" || exit 0
case "$GROK_HOOK_EVENT" in pre_tool_use) EVENT=PreToolUse ;; stop) EVENT=Stop ;; *) exit 0 ;; esac
read_input 2048; fired grok; NOTE=""
if [ "$EVENT" = PreToolUse ]; then
  field toolName; case "$V" in *cct_check_messages) CHECK=1 ;; cct__*) pass ;; esac
else
  case "$HEAD" in *'"stopHookActive":true'*) pass ;; *'"reason":"end_turn"'*) ;; *) pass ;; esac   # stop also runs when the session ends
fi

p=$PPID; NEW=""
for _ in 1 2 3 4; do                                           # the runner can sit below grok
  if pick "$S/$p".*.state && [ "$RT" = grok ]; then HAVE=1; K="$S/$p"; break; fi
  set -- "$_CCT/pidmaps/grok_${p}_"*
  if [ -f "$1" ]; then old "$@" && NEW=1; break; fi
  set -- $(ps -o ppid= -o comm= -p "$p" 2>/dev/null)           # stops at grok itself: what is above belongs to somebody else
  case "$2" in *MainThread) prog "$p"; set -- "$1" "$C" ;; esac
  if [ "${2##*/}" = grok ] || [ "${1:-0}" -le 1 ]; then break; fi; p=$1
done
if [ -n "$HAVE" ]; then
  [ -n "$CHECK" ] && pass
  if [ "$EVENT" = PreToolUse ] && [ "$WAKE" = 0 ] && [ ! -s "$K.asked" ]; then
    case "$POOLS$N" in *[1-9]*) put "$K.asked" 1
      NOTE="CCT: no monitor runs, so a message cannot wake you when you are idle. Start one: monitor tool, persistent true, command: bash \"${BASH_SOURCE%/*}/wait.sh\" --follow." ;;
    esac
  fi
  news && NEW=1
fi
[ -n "$NEW" ] && tell "$ID" || NEW=""

if [ "$EVENT" = PreToolUse ]; then
  [ -n "$NEW" ] && NOTE="${NOTE:+$NOTE }CCT: $N unread message(s) ($LABEL). Read them with cct_check_messages, then go on."
  [ -n "$NOTE" ] || pass
  esc "$NOTE"; printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"%s"}}\n' "$V"; pass
fi
[ -n "$NEW" ] || pass
esc "CCT: $N unread message(s) ($LABEL). Read them with cct_check_messages before you finish."
printf '{"decision":"block","reason":"%s"}\n' "$V"; pass
