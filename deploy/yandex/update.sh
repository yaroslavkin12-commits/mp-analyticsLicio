#!/usr/bin/env bash
# Самообновление из GitHub (раз в 2 минуты): новый коммит в main → сборка и перезапуск.
# Перенос базы запускается отдельно; обновление кода не меняет её источник.
set -uo pipefail
APP=/opt/mp/app
STATE=/var/lib/mp
exec >> /var/log/mp-update.log 2>&1
st() { python3 -c "import json,sys,datetime;p='/var/lib/mp/status.json'
try: d=json.load(open(p))
except Exception: d={}
d.update(dict(a.split('=',1) for a in sys.argv[1:])); d['updated']=datetime.datetime.now().isoformat(timespec='seconds'); json.dump(d,open(p,'w'),ensure_ascii=False)" "$@"; }
cd "$APP" || exit 1
git config --system --get-all safe.directory 2>/dev/null | grep -qx "$APP" || git config --system --add safe.directory "$APP"
sudo -u mp git fetch -q origin main || { st lastError="git fetch $(date -Is)"; exit 0; }
OLD=$(git rev-parse HEAD); NEW=$(git rev-parse origin/main)
if [ "$OLD" != "$NEW" ]; then
  echo "=== $(date -Is) обновление ${OLD:0:7} → ${NEW:0:7}"
  CHANGED=$(git diff --name-only "$OLD" "$NEW")
  sudo -u mp git reset -q --hard "$NEW"
  if echo "$CHANGED" | grep -q '^backend/package'; then sudo -u mp bash -c "cd backend && npm install --omit=dev --no-audit --no-fund"; fi
  if echo "$CHANGED" | grep -q '^dashboard/'; then
    if echo "$CHANGED" | grep -q '^dashboard/package'; then sudo -u mp bash -c "cd dashboard && npm install --no-audit --no-fund"; fi
    sudo -u mp bash -c "cd dashboard && npm run build" || { st lastError="сборка ${NEW:0:7} $(date -Is)"; }
  fi
  if echo "$CHANGED" | grep -qE '^(fbs-control/|deploy/yandex/fbs-control.sh$)' && systemctl is-enabled --quiet mp-fbs-control.service; then
    FBS_NODE_BIN=$(systemctl show mp-fbs-control.service -p ExecStart --value | sed -n 's/.*path=\([^ ;]*\).*/\1/p')
    FBS_NODE_BIN="$FBS_NODE_BIN" bash "$APP/deploy/yandex/fbs-control.sh" || { st lastError="сборка FBS Control ${NEW:0:7} $(date -Is)"; }
  fi
  if echo "$CHANGED" | grep -q -E '^(backend/|dashboard/src/lib/.*\.mjs)'; then systemctl restart mp.service; fi
  st commit="${NEW:0:7}" deployedAt="$(date -Is)"
fi
# Подготавливаем ключ даже если код уже был обновлён старой версией обновлялки.
if [ -f "$APP/deploy/yandex/prepare-password-vault.sh" ]; then
  if bash "$APP/deploy/yandex/prepare-password-vault.sh" | grep -qx changed; then systemctl restart mp.service; fi
fi
# Перенос базы запускается оператором отдельно после проверки источника.
# Изменение migrate.stamp больше не перезаписывает рабочую базу.
# Отметка, что обновлялка жива.
st checkedAt="$(date -Is)"
if [ -f "$APP/deploy/yandex/fbs-health.sh" ]; then
  mapfile -t fbs_status < <(bash "$APP/deploy/yandex/fbs-health.sh")
  if (("${#fbs_status[@]}")); then st "${fbs_status[@]}"; fi
fi

# Видимость одноразовой подготовки базы без публикации содержимого журналов.
if [ -f /var/log/mp-migrate-safe.log ]; then
  JOB_STATE=$(systemctl show mp-migration-prepare.service -p ActiveState --value 2>/dev/null || true)
  JOB_EXIT=$(systemctl show mp-migration-prepare.service -p ExecMainStatus --value 2>/dev/null || true)
  MIG_ERROR=''
  if grep -q '^Число строк изменилось:' /var/log/mp-migrate-safe.log; then MIG_ERROR='Источник изменился во время сверки';
  elif grep -qE '^(ERROR:|pg_restore: error:)' /var/log/mp-migrate-safe.log; then MIG_ERROR='Ошибка восстановления SQL'; fi
  st migrationJob="$JOB_STATE" migrationExit="$JOB_EXIT" migrationError="$MIG_ERROR"
fi
# Одноразовое безопасное восстановление истории: исходник + сохранённые архивы.
if [ -f "$APP/deploy/yandex/repair-history.cjs" ]; then
  HISTORY_HASH=$(sha256sum "$APP/deploy/yandex/repair-history.cjs" | cut -d' ' -f1)
  if [ ! -f "$STATE/history-repaired-v4" ]; then
    if systemd-run --no-block --unit="mp-history-repair-${HISTORY_HASH:0:12}" /usr/bin/node "$APP/deploy/yandex/repair-history.cjs"; then
      touch "$STATE/history-repaired-v4"
    fi
  fi
fi

# Разовая проверка рабочего входа и отчётов; пароль остаётся внутри сервера.
VERIFY_HASH=$(sha256sum "$APP/deploy/yandex/verify-service.cjs" | cut -d' ' -f1)
if grep -q '^USER_PASSWORD_VAULT_KEY=' /etc/mp/app.env; then VERIFY_HASH="$VERIFY_HASH-vault"; fi
if [ ! -f "$STATE/verified-$VERIFY_HASH" ] && grep -q 'neon-shared' /var/lib/mp/status.json; then
  touch "$STATE/verified-$VERIFY_HASH"
  node "$APP/deploy/yandex/verify-service.cjs"
fi

# После подключения расширения закрываем обход входа через старый адрес.
if [ -f "$APP/deploy/yandex/activate-access.cjs" ]; then
  timeout 30s node "$APP/deploy/yandex/activate-access.cjs" || true
fi

# Проверяем каждую новую версию копирования один раз, в отдельном процессе.
BACKUP_HASH=$(sha256sum "$APP/deploy/yandex/backup.sh" | cut -d' ' -f1)
if [ ! -f "$STATE/backup-check-$BACKUP_HASH" ]; then
  if systemd-run --no-block --unit="mp-backup-check-${BACKUP_HASH:0:12}" /bin/bash "$APP/deploy/yandex/backup.sh"; then
    touch "$STATE/backup-check-$BACKUP_HASH"
  fi
fi

BACKUP_UNIT="mp-backup-check-${BACKUP_HASH:0:12}.service"
st backupJob="$(systemctl show "$BACKUP_UNIT" -p ActiveState --value 2>/dev/null || true)" backupExit="$(systemctl show "$BACKUP_UNIT" -p ExecMainStatus --value 2>/dev/null || true)"

# Поддерживаем разрешённый дополнительный вход после обновлений/повторной настройки.
if [ -f "$APP/deploy/yandex/configure-domain.sh" ]; then
  if bash "$APP/deploy/yandex/configure-domain.sh"; then
    st additionalDomain=app.defly-analytics.ru additionalDomainError=
  else
    st additionalDomainError="Не удалось настроить дополнительный HTTPS-вход"
  fi
fi

# Явный повторный запрос HTTPS после изменения DNS домена.
if [ -s "$APP/deploy/yandex/https.stamp" ]; then
  HTTPS_STAMP=$(cat "$APP/deploy/yandex/https.stamp")
  if [ "$(cat "$STATE/https.stamp" 2>/dev/null || true)" != "$HTTPS_STAMP" ]; then
    if systemctl reload caddy; then
      printf '%s' "$HTTPS_STAMP" > "$STATE/https.stamp"
      st httpsReloadAt="$(date -Is)"
    fi
  fi
fi
