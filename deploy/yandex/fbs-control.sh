#!/usr/bin/env bash
# Запуск отдельного процесса FBS после переноса рабочей базы администратором.
set -euo pipefail

app=/opt/mp/app/fbs-control
data=/var/lib/mp/fbs-control
runtime=${FBS_NODE_BIN:-/usr/bin/node}
test -s "$data/fbs.sqlite"
test -s "$data/credentials.key"
"$runtime" -e 'if (+process.versions.node.split(".")[0] < 24) process.exit(1)'

sudo -u mp env PATH="$(dirname "$runtime"):$PATH" npm --prefix "$app" ci --no-audit --no-fund
sudo -u mp env PATH="$(dirname "$runtime"):$PATH" npm --prefix "$app" run build

cat > /etc/systemd/system/mp-fbs-control.service <<UNIT
[Unit]
Description=FBS Control
After=network-online.target

[Service]
User=mp
WorkingDirectory=$app
Environment=FBS_CONTROL_DATA=$data
Environment=FBS_CONTROL_PORT=4174
ExecStart=$runtime --prof --logfile=$data/fbs-cpu.log server/index.js
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable mp-fbs-control.service
systemctl restart mp-fbs-control.service
curl --fail --silent --retry 5 --retry-connrefused --retry-delay 1 --max-time 10 http://127.0.0.1:4174/api/real >/dev/null
proxy_config=/etc/systemd/system/mp.service.d/fbs-control.conf
proxy_settings=$'[Service]\nEnvironment=FBS_OPERATIONS_PORT=4174'
if [[ "$(cat "$proxy_config" 2>/dev/null)" != "$proxy_settings" ]]; then
  mkdir -p /etc/systemd/system/mp.service.d
  printf '%s\n' "$proxy_settings" > "$proxy_config"
  systemctl daemon-reload
  systemctl restart mp.service
fi
