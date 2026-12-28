# Functions of the CCT hooks and of wait.sh, which read this file with ".". It must run in bash 3.2.
# A hook starts no program while an agent works, never blocks it for long, and says nothing when in doubt.
umask 077
LC_ALL=C                                                                    # count bytes: `read -n` of bash 3.2 does, ${#INPUT} would count characters
_CCT="${CCT_DIR:-$HOME/.cct}"; S="$_CCT/sessions"
LONG=""; HAVE=""; CHECK=""                                                  # HAVE: there is a state file; CHECK: the agent reads its mail now

read_input() { # read_input <limit>: INPUT; HEAD, the part before the tool arguments; LONG=1 if there may be more
  IFS= read -r -d '' -n "$1" INPUT; [ -n "$INPUT" ] || exit 0
  [ "${#INPUT}" -ge "$1" ] && LONG=1 || LONG=""
  HEAD="${INPUT%%\"tool_input\"*}"
}
pass() { [ -n "$LONG" ] && exec cat >/dev/null; exit 0; }   # the writer must not get a broken pipe
field() { # field <name>: V = the first string value of that key, with any spacing
  local r="${HEAD#*\"$1\"}"; [ "$r" = "$HEAD" ] && { V=""; return 1; }
  r="${r#*:}"; r="${r#*\"}"; V="${r%%\"*}"
}
prompt() { local r="${HEAD#*\"prompt\"}"; r="${r#*\"}"; [ "${r#"$1"}" != "$r" ]; }   # does the prompt begin with $1?
subagent() { case "$HEAD" in *'"agent_id":"'*|*'"agent_id": "'*) ;; *) return 1 ;; esac; }   # does the input name one?
fired() { case "$EVENT" in ''|*[!A-Za-z]*) ;; *) { : > "$_CCT/fired/$1.$EVENT"; } 2>/dev/null ;; esac; }   # cct doctor reads its time

alive() { case "$1" in ''|*[!0-9]*) return 1 ;; esac; kill -0 "$1" 2>/dev/null; }
get() { G=""; { IFS= read -r G < "$1"; } 2>/dev/null; }                    # the first line, also without a newline
num() { get "$1"; case "$G" in ''|*[!0-9]*) G=0 ;; esac; }
clear() { [ -s "$1" ] && { : > "$1"; } 2>/dev/null; }
# After a failed write (full disk) nothing may be announced. Bash 3.2 keeps the unwritten text and would print it later,
# so the output is closed first and `echo` empties that buffer.
# Written over the old text and not into an emptied file: a waiter that looks in that moment would take "nothing noted" for an answer and
# announce a message twice. What is left of a longer old text stands after the newline, and only the first line counts.
put() { { printf '%s\n' "$2" 1<> "$1"; } 2>/dev/null || { exec >/dev/null; echo; }; }
tell() { put "$K.told" "$1"; get "$K.told"; [ "$G" = "$1" ]; }             # what cannot be noted is not announced: it would come at every call

pick() { # pick <files>: reads the newest state file whose server lives
  local f p v b=""
  for f in "$@"; do
    [ -f "$f" ] || continue
    p="${f%.state}"; alive "${p##*.}" || continue
    { [ -z "$b" ] || [ "$f" -nt "$b" ]; } && b=$f
  done
  [ -n "$b" ] || return 1
  v=""; { IFS='|' read -r v RT PEER BID N WID WAKE LABEL POOLS GUESS < "$b"; } 2>/dev/null
  [ "$v" = 1 ] || return 1
  case "|$BID|$N|$WID|" in *"||"*|*[!0-9\|]*) return 1 ;; esac
}
news() { ID=$BID; num "$K.told"; [ "$N" -gt 0 ] && [ "$ID" -gt "$G" ]; }   # is there mail that nobody announced?

flag() { # flag <peer>: N and LABEL from the unread flag of a 0.2.x server, which renews it every 2 s
  local t
  N=0; case "$1" in ''|*[!A-Za-z0-9_-]*) return 1 ;; esac
  get "$_CCT/flags/$1.unread"; N="${G%%|*}"; case "$N" in ''|0|*[!0-9]*) N=0; return 1 ;; esac
  t="${G##*|}"; case "$t" in ''|"$G"|*[!0-9]*) return 1 ;; esac
  [ $(( $(date +%s) * 1000 - t )) -le 30000 ] || return 1
  t="${G#*|}"; LABEL="${t%|*}"
}
old() { # old <pidmap files>: news() for a session of 0.2.x
  local f b=""
  for f in "$@"; do [ -f "$f" ] && { [ -z "$b" ] || [ "$f" -nt "$b" ]; } && b=$f; done
  [ -n "$b" ] || return 1
  get "$b"; PEER="${G%%|*}"; K="$_CCT/flags/$PEER"
  # The flag holds no message number: once the mail was read, the next flag can look like the last one.
  flag "$PEER" || { [ "$N" = 0 ] && clear "$K.told"; return 1; }
  [ -n "$CHECK" ] && { clear "$K.told"; return 1; }
  ID="$N.$LABEL"; get "$K.told"; [ "$G" != "$ID" ]
}

esc() { V="${1//\\/\\\\}"; V="${V//\"/\\\"}"; V="${V//[[:cntrl:]]/ }"; }   # V = the text for a JSON string
up() { p=$(ps -o ppid= -p "$p" 2>/dev/null); p=${p//[[:space:]]/}; [ -n "$p" ] && [ "$p" -gt 1 ]; }
prog() { # prog <pid>: C = its program name. Node 24 on Linux calls every process MainThread, then the first word of the command counts.
  C=$(ps -o comm= -p "$1" 2>/dev/null)
  case "$C" in *MainThread) C=$(ps -ww -o args= -p "$1" 2>/dev/null); C="${C%% *}" ;; esac
  C="${C##*/}"
}
host() { # host <name>: H = the nearest ancestor with that program name. Starts ps, so not for the busy hook.
  p=$PPID; H=""
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
    prog "$p"; [ "$C" = "$1" ] && { H=$p; return 0; }
    up || return 1
  done
  return 1
}
