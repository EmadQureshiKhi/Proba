# Sample partner app

A small app of the kind Proba tests, to copy from: a game and a shop with a wallet of its own, in two files and no dependencies.

- `proba.mjs` tells Proba that a tester did something, with a signed message. This is the part to copy into your app's server.
- `server.mjs` shows where to call it: when a player reaches level 3, and when they buy a minute from their balance in the app.
- With a Fiber node of its own (`FIBER_RPC_URL`), it also sells for an invoice that carries the tester's code, which is what payment steps check.

## Run it

1. Write a campaign on Proba whose steps ask for "Your app confirms it", with the events `level_3` and `paid_minute`, and `http://localhost:42095` as the app's address.
2. On the campaign's "Connect your app" page, copy the address and the key.
3. Start the app:

```bash
PROBA_CONFIRM_URL="https://testnet.proba.fyi/api/app/confirm/<campaign id>" PROBA_APP_KEY="<key>" node server.mjs
```

4. Open the test link on the same page, reach level 3 and buy a minute: both events turn green there, and the campaign can be published.

The builder's guide has the full contract: [docs/builders.md](../../docs/builders.md).
