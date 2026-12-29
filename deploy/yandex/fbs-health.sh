#!/usr/bin/env bash
# Диагностика локального FBS Control. В статус попадают только технические показатели.
set -uo pipefail

unit=mp-fbs-control.service
state_dir=/var/lib/mp
systemctl is-enabled --quiet "$unit" || exit 0

probe() {
  curl --silent --max-time 8 --output /dev/null --write-out '%{http_code} %{time_total} %{time_connect}' \
    "http://127.0.0.1:4174${1:-/api/real}" || true
}

state=$(systemctl show "$unit" -p ActiveState --value 2>/dev/null)
result=$(systemctl show "$unit" -p Result --value 2>/dev/null)
restarts=$(systemctl show "$unit" -p NRestarts --value 2>/dev/null)
journal=$(journalctl -u "$unit" --since '2 hours ago' -n 250 --no-pager -o cat 2>/dev/null || true)
codes=$(printf '%s\n' "$journal" | grep -oiE 'SQLITE_[A-Z_]+|ERR_SQLITE_ERROR|EADDRINUSE|ENOSPC|EACCES|ENOMEM|out of memory|start request repeated too quickly' | sort -u | paste -sd ',' -)
pid=$(systemctl show "$unit" -p MainPID --value 2>/dev/null)
sample() {
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 0
  awk '{print $3, $14 + $15}' "/proc/$pid/stat" 2>/dev/null || true
}
cpu_before=$(sample)
before=$(probe)
cpu_after=$(sample)
static=
if [[ "$before" != '200 '* ]]; then
  static=$(probe '/')
fi
boot=$(printf '%s\n' "$journal" | grep -cE '^FBS Control —' || true)
profile=
if [[ "$before" != '200 '* && "$pid" =~ ^[1-9][0-9]*$ ]]; then
  for log in "$state_dir"/fbs-control/isolate-*-"$pid"-fbs-cpu.log; do
    [[ -s "$log" ]] || continue
    sample_log=$(mktemp)
    awk '/^tick,/ && ++ticks>15000 {exit} {print}' "$log" > "$sample_log"
    profile=$(timeout 18s "/proc/$pid/exe" --prof-process "$sample_log" 2>/dev/null |
      awk '/^ \[JavaScript\]|^ \[C\+\+\]/{left=4;next} /^ \[/{left=0} left>0 && $1 ~ /^[0-9]+$/ {print;left--}' |
      sed -E 's#(/[^ ]*/)([^ /]+:[0-9]+:[0-9]+)#\2#g' |
      tr -cd '[:alnum:] ._:<>+,%~\n-' | paste -sd '|' - | cut -c1-450)
    rm -f -- "$sample_log"
    break
  done
fi
printf 'fbsCpuProfile=%s\n' "$profile"
printf 'fbsStaticProbe=%s\nfbsMainSample=%s / %s\nfbsBootLines=%s\n' "$static" "$cpu_before" "$cpu_after" "$boot"
after=
action=
if [[ "$before" != '200 '* ]]; then
  sleep 2
  second=$(probe)
  if [[ "$second" != '200 '* ]]; then
    # Один автоматический перезапуск, без повторного вмешательства в действующие операции.
    stamp="$state_dir/fbs-timeout-restart-v1"
    if (set -o noclobber; date -Is > "$stamp") 2>/dev/null; then
      if timeout 35s systemctl restart "$unit"; then
        action='restarted'
        after=$(probe)
      else
        action='restart-failed'
      fi
    fi
  else
    after=$second
  fi
fi
printf 'fbsState=%s\nfbsResult=%s\nfbsRestarts=%s\nfbsJournalCodes=%s\nfbsLocalProbe=%s\nfbsLocalRecheck=%s\n' \
  "$state" "$result" "$restarts" "$codes" "$before" "$after"
if [[ -n "$action" ]]; then
  printf 'fbsRecovery=%s\nfbsRecoveryAt=%s\n' "$action" "$(date -Is)"
fi
