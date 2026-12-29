#!/bin/bash
# CCT hook for Codex, all events. The chat is found by session_id: several chats can share one Codex process.
. "${BASH_SOURCE%/*}/hook-common.sh" || exit 0
read_input 2048; field hook_event_name; EVENT="${V:-PreToolUse}"; fired codex
[ "$EVENT" = Stop ] && printf '{}\n'                           # Codex wants JSON from Stop
field session_id; case "$V" in ''|*[!A-Za-z0-9_-]*) pass ;; esac
SID=$V; K="$S/$SID"; T=mcp__cct__cct_check_messages
turn() { [ -d "$S" ] && put "$K.turn" "$1"; }                  # no folder: only 0.2.x runs here, and nobody reads the mark

case "$EVENT" in
SessionStart) clear "$K.told"; pass ;;                         # started, resumed or compacted: announce again
Stop) turn idle; pass ;;
Interrupt) turn held; pass ;;                                  # after Esc no doorbell until the user writes again
UserPromptSubmit)
  # An error or Esc cut the last turn off. Our own doorbell does not count: if its turn fails too, the same message would ring for ever.
  if prompt 'CCT notice'; then BELL=1; else BELL=""; get "$K.turn"; case "$G" in busy|held) clear "$K.told" ;; esac; fi
  turn busy
  if pick "$K".*.state; then HAVE=1
  elif [ -d "$S" ] && host codex; then put "$S/$H.session" "$SID|prompt"; fi   # a CCT server without a chat takes this one
  [ -n "$BELL" ] && { rm -f "$K.bell"; pass; } ;;              # it has arrived
PreToolUse)
  turn busy                                                    # its time says that the turn still runs
  field tool_name
  case "$V" in *cct_check_messages) CHECK=1 ;; ''|*cct_*|*__cct|ToolSearch) pass ;; esac
  pick "$K".*.state && HAVE=1 ;;
*) pass ;;
esac

if [ -n "$HAVE" ]; then
  [ -z "$CHECK" ] && news || pass
else old "$_CCT/pidmaps/codex_$SID" || pass; fi
if [ "$EVENT" = PreToolUse ]; then
  subagent && pass                                             # it must not empty the inbox of its main agent
  [ -n "$LONG" ] && pass                                       # writing a long call again costs more than a later notice
fi
tell "$ID" || pass
if [ "$EVENT" = PreToolUse ]; then
  esc "CCT: $N unread message(s) ($LABEL). Call $T, then repeat this call. This is normal, not an error."
  printf '{"decision":"block","reason":"%s"}\n' "$V"
else
  esc "CCT: $N unread message(s) ($LABEL). Read them with $T first."
  printf '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"%s"}}\n' "$V"; pass
fi
