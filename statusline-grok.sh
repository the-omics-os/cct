#!/bin/bash
# CCT row of grok's status line ([ui.status_line], type = "command"). grok passes JSON with its session_id, which is the
# third field of the grok pidmap. Prints nothing for a session without a CCT peer. Examples:
#   CCT grok-qupb · wake on
#   CCT grok-qupb · ✉ DM(1) @feature(2) · wake off
. "${BASH_SOURCE%/*}/hook-common.sh" || exit 0
read_input 4096; field session_id; case "$V" in ''|*[!A-Za-z0-9_-]*) pass ;; esac
SID=$V; ID=""
for f in "$_CCT/pidmaps/grok_"*; do                            # a killed grok can have left a pidmap of the same session
  i=""; s=""; { IFS='|' read -r i n s < "$f"; } 2>/dev/null
  [ -n "$i" ] && [ "$s" = "$SID" ] || continue
  ID=$i; NAME=${n:-$i}; p=${f##*/grok_}
  pick "$S/${p%%_*}".*.state && { HAVE=1; break; }
done
[ -n "$ID" ] || pass
[ -n "$HAVE" ] || flag "$ID" || N=0

e=$'\033'; row="$e[2mCCT ${NAME//[[:cntrl:]]/}$e[0m"
if [ "$N" -gt 0 ]; then
  row="$row · $e[1;33m✉"
  IFS=, read -r -a tokens <<< "${LABEL//[[:cntrl:]]/}"
  for t in "${tokens[@]}"; do case "$t" in
    DM:*) row="$row DM(${t#DM:})" ;;
    *:*) row="$row @${t%:*}(${t##*:})" ;;
    *) row="$row $t" ;;                                        # "+3": more pools than the label names
  esac; done
  row="$row$e[0m"
fi
if [ -n "$HAVE" ]; then [ "$WAKE" = 1 ] && row="$row · $e[32mwake on$e[0m" || row="$row · $e[31mwake off$e[0m"; fi
printf '%s\n' "$row"; pass
