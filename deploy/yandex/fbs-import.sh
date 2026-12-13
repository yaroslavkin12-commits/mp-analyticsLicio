#!/usr/bin/env bash
# Останавливается после успешного импорта. Содержимое снимка и ключи в журнал не выводятся.
set -euo pipefail

app=/opt/mp/app
job=/var/lib/mp/fbs-import
data=/var/lib/mp/fbs-control
done_file=/var/lib/mp/fbs-import-complete
[ ! -e "$done_file" ] || exit 0
# Уже настроенная установка имеет свой источник данных.
if [ -s /etc/systemd/system/mp.service.d/fbs-control.conf ]; then
  touch "$done_file"
  rm -f -- "$job/pending"
  if [ -d "$job" ]; then chmod 0700 "$job"; fi
  exit 0
fi
install -d -o root -g mp -m 0770 "$job"
[ -f "$job/pending" ] || [ -f "$job/installed" ] || exit 0

exec 9>/run/mp-fbs-import.lock
flock -n 9 || exit 0
chmod 0700 "$job"
candidate=
tmp=
fail_import() {
  echo "Импорт FBS Control прерван"
  if [ -n "$candidate" ] && [ -d "$candidate" ]; then rm -rf -- "$candidate"; fi
  if [ -n "$tmp" ] && [ -d "$tmp" ]; then rm -rf -- "$tmp"; fi
  if [ ! -e "$done_file" ]; then chmod 0770 "$job"; fi
}
trap fail_import ERR

runtime=/usr/bin/node
if ! "$runtime" -e 'process.exit(+process.versions.node.split(".")[0] < 24 ? 1 : 0)'; then
  version=v24.22.3
  runtime_dir=/opt/mp/fbs-node-"$version"
  if [ ! -x "$runtime_dir/bin/node" ]; then
    tmp=$(mktemp -d /var/tmp/mp-fbs-node.XXXXXXXX)
    archive=node-"$version"-linux-x64.tar.xz
    curl -fsSL --retry 2 --max-time 100 "https://nodejs.org/dist/$version/$archive" -o "$tmp/$archive"
    curl -fsSL --retry 2 --max-time 20 "https://nodejs.org/dist/$version/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
    (cd "$tmp" && awk -v file="$archive" '$2==file' SHASUMS256.txt | sha256sum --strict -c -)
    mkdir -p "$tmp/runtime"
    tar -xJf "$tmp/$archive" --no-same-owner --strip-components=1 -C "$tmp/runtime"
    mv "$tmp/runtime" "$runtime_dir"
    rm -rf -- "$tmp"
  fi
  runtime="$runtime_dir/bin/node"
fi

if [ ! -d "$data" ]; then
  candidate=$(mktemp -d /var/lib/mp/fbs-candidate.XXXXXXXX)
  python3 - "$job/pending" "$candidate" <<'PYTHON'
import os, stat, sys
from pathlib import Path

os.umask(0o077)
destination = Path(sys.argv[2])
descriptor = os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
with os.fdopen(descriptor, 'rb') as source:
    attrs = os.fstat(source.fileno())
    if not stat.S_ISREG(attrs.st_mode) or not 4136 <= attrs.st_size <= 48 * 1024 * 1024:
        raise ValueError('Некорректный файл снимка')
    if source.read(8) != b'FBSDBv1\n':
        raise ValueError('Некорректный формат снимка')
    key = source.read(32)
    blob = source.read(48 * 1024 * 1024)
    if not blob.startswith(b'SQLite format 3\0') or len(blob) + 40 != attrs.st_size:
        raise ValueError('Некорректный размер базы')
    (destination / 'fbs.sqlite').write_bytes(blob)
    (destination / 'credentials.key').write_bytes(key)
PYTHON
  chown -R mp:mp "$candidate"
  sudo -u mp python3 - "$candidate/fbs.sqlite" <<'PYTHON'
import sqlite3, sys
from pathlib import Path

with sqlite3.connect(Path(sys.argv[1]).as_uri()+'?mode=ro', uri=True) as db:
    if db.execute('PRAGMA integrity_check').fetchone() != ('ok',):
        raise SystemExit('Проверка целостности FBS не пройдена')
    if db.execute("SELECT COUNT(*) FROM accounts WHERE id IN ('defly','lisivo') AND NULLIF(secret,'') IS NOT NULL").fetchone()[0] != 2:
        raise SystemExit('В снимке не найдены оба подключённых кабинета')
    for table in ('accounts', 'warehouses', 'schedules', 'postings', 'batches'):
        print(table, db.execute(f'SELECT count(*) FROM {table}').fetchone()[0])
PYTHON
  mv -T "$candidate" "$data"
  touch "$job/installed"
  rm -f -- "$job/pending"
fi

test -e "$job/installed"
FBS_NODE_BIN="$runtime" bash "$app/deploy/yandex/fbs-control.sh"
touch "$done_file"
rm -f -- "$job/pending" "$job/installed"
chmod 0700 "$job"
