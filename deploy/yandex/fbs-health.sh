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
postings=
if [[ "$before" == '200 '* ]]; then
  path=$(curl -fsS --max-time 3 http://127.0.0.1:4174/api/real/defly 2>/dev/null |
    python3 -c 'import json,sys,datetime
d=json.load(sys.stdin)
w=next((w for w in d["warehouses"] if w["enabled"]), None)
if w: print("/api/real/defly/postings?warehouse=%d&day=%s&compact=1" % (int(w["id"]), datetime.date.fromisoformat(w["today"])))' 2>/dev/null) || path=
  if [[ -n "$path" ]]; then postings=$(probe "$path"); fi
fi
printf 'fbsPostingsProbe=%s\n' "$postings"
boot=$(printf '%s\n' "$journal" | grep -cE '^FBS Control —' || true)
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
