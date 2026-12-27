#!/bin/bash
# CCT hook for Claude Code: PreToolUse, UserPromptSubmit, Interrupt. Waking an idle session is the job of wait.sh.
[ -n "$GROK_HOOK_EVENT" ] && exit 0                            # grok loads Claude's hooks too
. "${BASH_SOURCE%/*}/hook-common.sh" || exit 0
read_input 2048; field hook_event_name; EVENT="${V:-PreToolUse}"; fired claude
# Where /bin/sh is dash, as on Linux, the shell that runs this command stays between Claude and the hook. /proc names its parent.
P=$PPID; { read -r _ G _ V _ < "/proc/$P/stat"; } 2>/dev/null && case "$G" in '(sh)'|'(dash)') P=$V ;; esac
K="$S/$P"
if pick "$K".*.state; then HAVE=1
elif alive "$CLAUDE_PID" && pick "$S/$CLAUDE_PID".*.state; then
  # A Claude without CCT that an agent started in its shell may have inherited the variable. The mail of that agent is not for it.
  get "$S/$CLAUDE_PID.session"; field session_id; case "${G%%|*}" in ''|"$V") K="$S/$CLAUDE_PID"; HAVE=1 ;; esac
fi

case "$EVENT" in
Interrupt) [ -n "$HAVE" ] && put "$K.hold" esc; pass ;;         # nothing starts this session until the user writes again
UserPromptSubmit)
  prompt '<task-notification>' && pass                         # a wake or another background result, not the user
  if [ -s "$K.hold" ] || [ -s "$K.again" ]; then               # the last turn was cut off: the agent may not have seen the announcement
    clear "$K.hold"; clear "$K.again"; clear "$K.told"
  fi
  [ -n "$HAVE" ] && news && tell "$ID" || pass
  esc "CCT: $N unread message(s) ($LABEL). Read them with cct_check_messages first."
  printf '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"%s"}}\n' "$V"; pass ;;
PreToolUse) ;;
*) pass ;;
esac

field tool_name
case "$V" in *cct_check_messages) CHECK=1 ;; ''|*cct_*|*__cct|ToolSearch) pass ;; esac
if [ -n "$HAVE" ]; then
  [ -z "$CHECK" ] && news || pass
else old "$_CCT/pidmaps/${P}_"* || pass; fi
subagent && pass                                               # it must not empty the inbox of its main agent
[ -n "$LONG" ] && pass                                         # writing a long call again costs more than a later notice
tell "$ID" || pass
esc "CCT: $N unread message(s) ($LABEL). Call cct_check_messages, then repeat this call. This is normal, not an error."
printf '{"decision":"block","reason":"%s","hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"%s"}}\n' "$V" "$V"
