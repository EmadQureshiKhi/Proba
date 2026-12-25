#!/usr/bin/env bash
# Add the mainnet stack beside a provisioned testnet stack on the same VM. Run as root from /opt/proba-mainnet,
# a checkout of the same commit as /opt/proba.
# Usage: deploy/mainnet/provision.sh APP_ORIGIN API_HOST HUB_HOST
#   APP_ORIGIN  the mainnet frontend (its own Vercel project), e.g. https://proba.fyi
#   API_HOST    e.g. api-mainnet.203.0.113.7.sslip.io (the frontend rewrites /api here)
#   HUB_HOST    e.g. hub-mainnet.203.0.113.7.sslip.io (browser Fiber nodes dial the mainnet hub here)
#
# The mainnet stack has its own keys (keys/ here), database (proba_mainnet), fnn data (.data/ here) and ports
# (PROBA_PORT_OFFSET=50). It runs the hub, the sample merchant and Proba's demo builder (which funds the demo
# campaign); other builders bring their own CKB, and there is no custodial wallet on mainnet. Bootstrap never claims a faucet; it stops and names the treasury address and the
# CKB it needs, and is rerun once the treasury is funded.
set -euo pipefail
APP_ORIGIN="${1:?app origin}"
API_HOST="${2:?api hostname}"
HUB_HOST="${3:?hub hostname}"
DIR=/opt/proba-mainnet
cd "$DIR"
[ -d /opt/proba/.data/bin ] || { echo "provision the testnet stack first (deploy/provision.sh)"; exit 1; }

sudo -u postgres psql -tc "SELECT 1 FROM pg_database WHERE datname='proba_mainnet'" | grep -q 1 || sudo -u postgres createdb -O proba proba_mainnet

if [ ! -f .env ]; then
  cat > .env <<ENV
NODE_ENV=production
PROBA_NETWORK=mainnet
PROBA_PORT_OFFSET=50
DATABASE_URL=postgres://proba@/proba_mainnet?host=/var/run/postgresql
PUBLIC_ORIGIN=${APP_ORIGIN}
PUBLIC_ORIGINS_EXTRA=${APP_ORIGIN}
HUB_PUBLIC_WS=/dns4/${HUB_HOST}/tcp/443/wss
CKB_RPC_URL=https://mainnet.ckbapp.dev/
FIBER_SECRET_KEY_PASSWORD=
PROBA_LAB=0
PROBA_TRUST_PROXY=2
PROBA_SPONSOR_PER_HOUR=10
PROBA_RATE_SOURCE=coingecko
PROBA_CKB_RELAY=1
ENV
fi
# Campaign prices use the live CKB/USD rate on mainnet.
grep -q '^PROBA_RATE_SOURCE=' .env || echo 'PROBA_RATE_SOURCE=coingecko' >> .env
# The fnn binary is the same file for both networks.
mkdir -p .data/bin && [ -e .data/bin/fnn-v0.10.1 ] || cp -R /opt/proba/.data/bin/fnn-v0.10.1 .data/bin/
chown -R proba:proba "$DIR"
sudo -u proba pnpm install --frozen-lockfile
sudo -u proba env $(grep -v '^#' .env | xargs) sh -c 'cd apps/server && node --import tsx src/cli/ckb-relay.ts start'
set +e
sudo -u proba env $(grep -v '^#' .env | xargs) pnpm proba bootstrap
BOOT=$?
set -e
if [ -f keys/fnn-password ]; then
  sed -i "s#^FIBER_SECRET_KEY_PASSWORD=.*#FIBER_SECRET_KEY_PASSWORD=$(cat keys/fnn-password)#" .env
fi
if [ "$BOOT" -ne 0 ]; then
  echo "Bootstrap stopped (see above): fund the mainnet treasury, then rerun this script."
  exit 0
fi

for unit in proba-node@.service proba-api.service proba-ckb-relay.service proba-check.service proba-check.timer; do
  sed -e "s#/opt/proba#${DIR}#g" -e "s#Proba #Proba mainnet #" -e "s#proba-node@hub#proba-mainnet-node@hub#" -e "s#proba-ckb-relay#proba-mainnet-ckb-relay#g" \
    "deploy/${unit}" > "/etc/systemd/system/${unit/proba-/proba-mainnet-}"
done
if ! grep -q "${API_HOST}" /etc/caddy/Caddyfile; then
  cat >> /etc/caddy/Caddyfile <<CADDY

${API_HOST} {
	encode zstd gzip
	reverse_proxy 127.0.0.1:42051 {
		flush_interval -1
	}
}

${HUB_HOST} {
	reverse_proxy 127.0.0.1:42071 {
		stream_timeout 24h
		stream_close_delay 5m
	}
}
CADDY
fi
systemctl daemon-reload
sudo -u proba env $(grep -v '^#' .env | xargs) pnpm proba stop || true
sudo -u proba env $(grep -v '^#' .env | xargs) sh -c 'cd apps/server && node --import tsx src/cli/ckb-relay.ts stop' || true
systemctl enable --now proba-mainnet-ckb-relay proba-mainnet-check.timer proba-mainnet-node@hub proba-mainnet-node@merchant proba-mainnet-node@builder proba-mainnet-api
systemctl reload caddy
echo "Proba mainnet API is up at https://${API_HOST}"
