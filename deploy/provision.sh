#!/usr/bin/env bash
# Provision a fresh Ubuntu 24.04 VPS for the Proba hosted demo. Run as root from /opt/proba.
# Usage: deploy/provision.sh APP_HOST HUB_HOST
set -euo pipefail
APP_HOST="${1:?app hostname}"
HUB_HOST="${2:?hub hostname}"
cd /opt/proba

apt-get update
apt-get install -y curl ca-certificates gnupg postgresql ffmpeg debian-keyring debian-archive-keyring apt-transport-https
if ! command -v node >/dev/null; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
corepack enable
corepack prepare pnpm@10.7.0 --activate
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update && apt-get install -y caddy
fi

id proba >/dev/null 2>&1 || useradd --system --home /opt/proba --shell /usr/sbin/nologin proba
sudo -u postgres psql -tc "SELECT 1 FROM pg_roles WHERE rolname='proba'" | grep -q 1 || sudo -u postgres createuser proba
sudo -u postgres psql -tc "SELECT 1 FROM pg_database WHERE datname='proba'" | grep -q 1 || sudo -u postgres createdb -O proba proba

if [ ! -f .env ]; then
  sed -e "s#https://app.example.com#https://${APP_HOST}#g" -e "s#hub.example.com#${HUB_HOST}#g" deploy/env.example > .env
fi
chown -R proba:proba /opt/proba
sudo -u proba pnpm install --frozen-lockfile
sudo -u proba pnpm --filter @proba/web build
# The nodes ask the CKB chain through the relay, so it has to run before they start.
sudo -u proba env $(grep -v '^#' .env | xargs) sh -c 'cd apps/server && node --import tsx src/cli/ckb-relay.ts start'
sudo -u proba env $(grep -v '^#' .env | xargs) pnpm proba bootstrap
sed -i "s#^FIBER_SECRET_KEY_PASSWORD=.*#FIBER_SECRET_KEY_PASSWORD=$(cat keys/fnn-password)#" .env

install -m 644 deploy/proba-node@.service deploy/proba-api.service deploy/proba-ckb-relay.service deploy/proba-check.service deploy/proba-check.timer /etc/systemd/system/
sed -e "s#{\$APP_HOST}#${APP_HOST}#" -e "s#{\$HUB_HOST}#${HUB_HOST}#" deploy/Caddyfile > /etc/caddy/Caddyfile
systemctl daemon-reload
# bootstrap started the nodes as the proba user; hand them to systemd
sudo -u proba pnpm proba stop || true
sudo -u proba env $(grep -v '^#' .env | xargs) sh -c 'cd apps/server && node --import tsx src/cli/ckb-relay.ts stop' || true
systemctl enable --now proba-ckb-relay proba-check.timer proba-node@hub proba-node@merchant proba-node@builder proba-node@custody proba-api caddy
systemctl reload caddy
echo "Proba is up at https://${APP_HOST}"
