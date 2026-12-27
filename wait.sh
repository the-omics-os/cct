#!/bin/bash
# cct wait [--max <seconds>]   waits until this session has a message
# wait.sh --hook               run by Claude Code beside an idle session (asyncRewake); exit code 2 starts a turn
# wait.sh --follow             run by grok's monitor tool; one line per new message
# It waits for the state file of the session's own MCP server, never for the broker, and runs for days in every session:
# hence bash, not Node. The whole script is one function, so its file can be replaced meanwhile.
main() {
exec 4>&1
say() { printf '%s\n' "$1" >&4; }                              # put() may have closed the normal output
usage() { echo "usage: cct wait [--max <seconds>]" >&2; exit 64; }   # never 2: that would start a turn
MODE=plain; MAX=""; TOOL=cct_check_messages
while [ $# -gt 0 ]; do case "$1" in
  --hook) MODE=hook ;;
  --follow) MODE=follow ;;
  --max) case "$2" in ''|*[!0-9]*) usage ;; esac; MAX=$((10#$2)); shift ;;
  *) usage ;; esac; shift; done
. "${BASH_SOURCE%/*}/hook-common.sh" || exit 1
TICK=${CCT_WAIT_TICK:-5}; LIMIT=${CCT_WAIT_LIMIT:-1209000}; GRACE=${CCT_WAIT_GRACE:-30}; AGAIN=(${CCT_WAIT_AGAIN:-300 900 3600})

again() { # A = how many turns for message $WID ended with an API error
  get "$K.again"; A=0; [ "${G%|*}" = "$WID" ] && A=${G#*|}; case "$A" in ''|*[!0-9]*) A=0 ;; esac
}

if [ "$MODE" = hook ]; then
  [ -n "$GROK_HOOK_EVENT" ] && exit 0                          # grok loads Claude's hooks too
  read_input 2048; [ -d "$S" ] || pass
  field hook_event_name; EVENT=$V; case "$EVENT" in SessionStart|Stop|StopFailure) ;; *) pass ;; esac
  fired claude; TOOL=mcp__cct__cct_check_messages
  if pick "$S/$PPID".*.state; then H=$PPID; else host claude || H=$PPID; fi
  K="$S/$H"
  if [ "$EVENT" = SessionStart ]; then
    field source; SRC=$V
    [ "$SRC" = compact ] && { clear "$K.told"; pass; }         # the summary may have dropped the announcement
    field session_id; case "$V" in ''|*[!A-Za-z0-9_-]*) ;; *) put "$K.session" "$V|$SRC" ;; esac
    clear "$K.hold"                                            # the user has just acted
    [ "$SRC" = clear ] && clear "$K.told"
    case "$SRC" in resume|clear) ;; *) pass ;; esac
  fi

  # A waiter keeps a run without a user alive for ever. An agent's shell passes the entry point "cli" on to every Claude
  # it starts, and programs that use the SDK give no -p, so all three tests are needed. ps shows no quotes, and a prompt may say
  # `mkdir -p`: it begins at the first word that is neither an option nor a path and does not follow an option.
  [ "$CLAUDE_CODE_ENTRYPOINT" = cli ] && [ "$CCT_WAKE" != 0 ] || pass
  set -f; set -- $(ps -ww -o tty= -o command= -p "$H" 2>/dev/null); set +f
  case "$1" in ''|-|*\?*) pass ;; esac
  shift; B=-; PROMPT=""
  for w; do
    case "$w" in
      --print) pass ;;
      --*|-*[!A-Za-z]*) ;;
      -*p*) [ -n "$PROMPT" ] || pass ;;
      -*|/*) ;;
      *) case "$B" in -*) ;; *) PROMPT=1 ;; esac ;;
    esac; B=$w
  done

  if [ "$EVENT" != SessionStart ]; then
    pick "$K".*.state || pass                                  # a server of 0.2.x: its agent keeps a cron job
    if [ "$EVENT" = StopFailure ]; then
      num "$K.told"; if [ "$WID" -gt 0 ] && [ "$WID" -le "$G" ]; then again; put "$K.again" "$WID|$((A + 1))"; fi
    else clear "$K.again"; fi
  fi
  [ -n "$LONG" ] && cat >/dev/null
else
  p=$PPID; K=""
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
    pick "$S/$p".*.state && { K="$S/$p"; break; }
    c=$(ps -o comm= -p "$p" 2>/dev/null)
    [ "${c##*/}" = codex ] && [ -n "$CODEX_THREAD_ID" ] && pick "$S/$CODEX_THREAD_ID".*.state && { K="$S/$CODEX_THREAD_ID"; break; }
    up || break
  done
  [ -n "$K" ] || { say 'CCT: this shell belongs to no CCT session. Call cct with action "status", then try again.'; exit 1; }
  H=$p
  if [ "$MODE" = follow ]; then
    [ "$RT" = grok ] || usage
    [ "$WAKE" = - ] && { say "CCT: this run needs no monitor."; exit 0; }
  fi
fi

if [ "$MODE" != plain ]; then
  get "$K.waiter"; if alive "$G" && [ -p "$K.$G.fifo" ]; then [ "$MODE" = hook ] || say "CCT: a monitor already runs."; exit 0; fi
fi
FIFO="$K.$$.fifo"; OWED=-                                       # OWED: noted as told, but not said yet
# Bash 3.2 runs a trap inside the signal handler. If it ended the script there, the alarm of `read -t` or a second signal could
# hit it, and the process would spin for ever. So it leaves a note and wakes the read, and the loop ends the script. The traps are
# single words, because the parser must not be interrupted either.
note() { END=1; echo >&3; } 2>/dev/null
# It still crashes now and then. With a trap for EXIT bash would also catch SIGSEGV and SIGTRAP, return to the same instruction and spin
# at 100 % for ever. Without one such a process just dies.
leave() { trap "" TERM INT HUP; rm -f "$FIFO"; get "$K.told"; [ "$G" = "$OWED" ] && clear "$K.told"; exit "$1"; }
END=""; trap note TERM INT HUP
mkfifo "$FIFO" 2>/dev/null || [ -p "$FIFO" ] && exec 3<>"$FIFO"   # the server writes a line into it at every change
[ "$MODE" = plain ] || put "$K.waiter" "$$"

mine() { [ "$MODE" = plain ] && return; get "$K.waiter"; [ "$G" = "$$" ]; }   # of two that start at the same moment the later one stays
due() { # is there a message to announce?
  pick "$K".*.state && mine || return 1
  SEEN=$SECONDS
  [ "$MODE" = plain ] && { WID=$BID; [ "$BID" -gt 0 ]; return; }
  get "$K.hold"; [ "$WID" -gt 0 ] && [ "$G" != esc ] || return 1
  num "$K.told"; TOLD=$G; [ "$WID" -gt "$G" ] && return 0
  again; [ "$G" = "$AG" ] || { AG=$G; AT=$SECONDS; }           # the time counts from the moment this line was first seen
  [ "$A" -gt 0 ] && [ -n "${AGAIN[A - 1]}" ] && [ $((SECONDS - AT)) -ge "${AGAIN[A - 1]}" ]
}
SEEN=$SECONDS; AG=""; AT=$SECONDS
while :; do
  [ -n "$END" ] && leave 0
  alive "$H" || { [ "$MODE" = plain ] && leave 1; leave 0; }
  [ "$MODE" = follow ] && ! alive "$PPID" && leave 0           # grok may end only the shell that it started the monitor with
  mine || leave 0
  [ "$MODE" = hook ] && [ "$SECONDS" -ge "$LIMIT" ] && { rm -f "$K.waiter"; leave 0; }   # before Claude Code ends it
  if due; then
    [ "$MODE" = plain ] && { OWED=$BID; tell "$BID"; }          # at once: the waiter of this session must stay silent
    WAS=$TOLD; sleep 1                                         # collects a burst; a check, a hook or Esc can come first
    [ -n "$END" ] && leave 0
    if due; then
      [ "$TOLD" = "$WAS" ] || continue                         # somebody else tells the agent right now, maybe this message too
      tell "$BID" || [ "$MODE" = plain ] || leave 0            # full disk: better silent than a turn after every turn
      M="New CCT mail, not an error: message #$WID arrived ($LABEL). Read it with the tool $TOOL."
      [ "$MODE" = hook ] && { printf '%s\n' "$M" >&2; leave 2; }
      say "$M"; OWED=-; [ "$MODE" = plain ] && leave 0
    fi
    OWED=-
  fi
  if [ $((SECONDS - SEEN)) -ge "$GRACE" ]; then
    [ "$MODE" = plain ] || rm -f "$K.waiter"
    [ "$MODE" = hook ] && leave 0
    say "CCT: the CCT server of this session is gone. Messages arrive again after it is reconnected."; leave 1
  fi
  T=$TICK
  if [ -n "$MAX" ]; then
    [ "$SECONDS" -ge "$MAX" ] && { say "CCT: no message within $MAX s."; leave 3; }
    [ $((MAX - SECONDS)) -lt "$T" ] && T=$((MAX - SECONDS))
  fi
  if [ -p "$FIFO" ]; then IFS= read -r -t "$T" -u 3 _; else sleep 1; fi   # no fifo, for example in a sandbox: look every second
done
}
main "$@"; exit
