#!/usr/bin/env bash
# Диагностика локального FBS Control. В статус попадают только технические показатели.
set -uo pipefail

unit=mp-fbs-control.service
state_dir=/var/lib/mp
systemctl is-enabled --quiet "$unit" || exit 0

probe() {
  curl --silent --max-time 8 --output /dev/null --write-out '%{http_code} %{time_total}' \
    http://127.0.0.1:4174/api/real || true
}

state=$(systemctl show "$unit" -p ActiveState --value 2>/dev/null)
result=$(systemctl show "$unit" -p Result --value 2>/dev/null)
restarts=$(systemctl show "$unit" -p NRestarts --value 2>/dev/null)
journal=$(journalctl -u "$unit" --since '2 hours ago' -n 250 --no-pager -o cat 2>/dev/null || true)
codes=$(printf '%s\n' "$journal" | grep -oiE 'SQLITE_[A-Z_]+|ERR_SQLITE_ERROR|EADDRINUSE|ENOSPC|EACCES|ENOMEM|out of memory|start request repeated too quickly' | sort -u | paste -sd ',' -)
before=$(probe)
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
