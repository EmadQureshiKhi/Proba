# Deploying the hosted demo

One small Linux VPS runs everything: the hub fnn (plus the labelled sample merchant and demo builder nodes), PostgreSQL, the API with its workers, and the built web app.
Hub RPC stays on 127.0.0.1; only Caddy listens publicly (80 and 443).

## Needs
- A VPS (2 vCPU, 4 GB RAM is plenty) with Ubuntu 24.04, ports 80 and 443 open.
- Two hostnames pointing at it: one for the app, one for the hub's WebSocket endpoint.
  Without a domain, `app.<ip>.sslip.io` and `hub.<ip>.sslip.io` work and get real certificates.

## Steps
1. `sudo deploy/provision.sh APP_HOST HUB_HOST` on the server, from a checkout at /opt/proba.
   It installs Node 22, pnpm, PostgreSQL, ffmpeg and Caddy, creates the `proba` user, builds the web app, writes `.env`, runs `pnpm proba bootstrap` (testnet faucet, node funding, sponsor pools, channels), and enables the services.
2. Open `https://APP_HOST` in desktop Chrome and run the judge path in the README.

## Operating rules
- The Fiber nodes ask the CKB chain through `proba-ckb-relay` on this host, which has both public CKB nodes behind it.
  It changes to the other one when one does not answer or falls behind; `cd apps/server && npx tsx src/cli/ckb-relay.ts status` shows which one is in use.
- `proba-check.timer` looks at the public site every 15 minutes, from outside the API: the page and its isolation headers, the API, the hub's WebSocket, the certificates, and the campaigns named in `PROBA_CHECK_CAMPAIGNS`.
  The result is on the Ops screen, and what is wrong goes to every operator's browser that takes notifications, also when the API is down.
- The API watches the rest every minute: the nodes, the hub's CKB for new channels, the top-up pools, the relay, and payouts that wait for the hub.
- Back up `/opt/proba/.data/hub` and `/opt/proba/keys` before any upgrade.
- `pnpm proba status` shows nodes, balances and sponsor pools.
- `ffmpeg` (installed by `provision.sh`) measures recordings and makes the copies browsers play; new files are refused while less than `PROBA_DISK_RESERVE_GB` (3 by default) of disk is free, and the Ops screen warns at three times that.
- Every new wallet's channel takes the hub's auto-accept amount (6,000 testnet CKB) from the hub's on-chain wallet.
- One channel uses up one of the hub's cells until the next block, so the server keeps the hub's testnet CKB in `PROBA_HUB_CELLS` cells (8) that can each fund one; on mainnet it leaves them alone unless you set it.
  The Ops screen shows how many channels the hub can still fund; below that, new top-ups are refused with a pointer to the custodial wallet.
  Top up from the treasury with `cd apps/server && npx tsx src/cli/transfer.ts hub 6200 <cells>` (no hub restart needed).

## Restarting the hub
A node reads its config only at the start, so a new `ckb.rpc_url` or a new version needs a restart.
Budgets that are locked at that moment come back as they were: `npx tsx tests/e2e/hub-restart.ts` proves it on the local nodes, with paying nodes that are away and a CKB node that hangs.
1. Pick a quiet moment: no payout is `sending`, no tranche is `settling`, and every hold is hours away from its settle deadline.
2. Write the config with `cd apps/server && npx tsx src/cli/fnn.ts config hub`, and compare it with the one before.
3. Copy `.data/hub` while the hub is stopped, then start it.
   `proba-api` requires the hub, so it restarts with it.
4. Compare `list_channels` from before and after: the same channels, the same `pending_tlcs`.

## Mainnet beside testnet
The same VM runs a second, independent stack for Fiber mainnet: `/opt/proba-mainnet`, ports offset by 50, database `proba_mainnet`, its own keys and fnn data.
It runs the hub, the sample merchant and Proba's demo builder; other builders bring their own CKB, and there is no custodial wallet.
1. Check out the same commit at `/opt/proba-mainnet` and run `sudo deploy/mainnet/provision.sh https://<mainnet-frontend> api-mainnet.<ip>.sslip.io hub-mainnet.<ip>.sslip.io`.
   It creates the database, `.env` (with `PROBA_NETWORK=mainnet`, `PROBA_PORT_OFFSET=50`, `PROBA_RATE_SOURCE=coingecko`) and the keys, then stops: bootstrap never claims a faucet on mainnet and prints the treasury address and the CKB it needs.
2. Send that CKB to the treasury (about 5,700 CKB for the default pilot of 3 testers; `PROBA_PILOT_TESTERS` scales it), back up `keys/`, and run the script again.
   It funds the hub, merchant and demo builder, opens their channels and waits until they are ready, fills the deposit pool, installs `proba-mainnet-node@*`, `proba-mainnet-api`, `proba-mainnet-ckb-relay` and `proba-mainnet-check.timer`, and adds the two hosts to Caddy.
   On nodes already running under systemd, `pnpm proba channels` opens (or waits for) the merchant's and builder's channels.
3. Seed the demo campaign: `cd /opt/proba-mainnet && sudo -u proba env $(grep -v '^#' .env | xargs) pnpm proba:seed-demo`.
   It refuses (and closes the draft) when the budget at today's CKB price does not fit in the demo builder's channel; lower the testers or prices, or open a bigger channel.
4. Deploy the mainnet frontend: `PROBA_DEPLOY=mainnet PROBA_OTHER_URL=https://<testnet-frontend> deploy/vercel/deploy.sh --prod`, and the testnet one again with `PROBA_OTHER_URL=https://<mainnet-frontend>` so both show the switcher.

The mainnet frontend's domain is the passkey relying party (`PUBLIC_ORIGIN` sets it): every mainnet wallet's keys depend on it.
Moving to a new domain needs the server to accept passkeys for both domains, so wallets made on the old one keep working there; never just swap `PUBLIC_ORIGIN`.
A tester's 262 CKB deposit is paid from their own approved earnings and comes back to the treasury as the builder's tranches settle.
