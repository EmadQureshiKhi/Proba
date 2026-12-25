<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/hero-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/hero-light.png">
    <img src="assets/readme/hero-light.png" alt="Proba" width="960">
  </picture>
</p>

<p align="center">
  <a href="https://proba.fyi"><img alt="Fiber mainnet: live" src="https://img.shields.io/badge/Fiber%20mainnet-live-b33a08"></a>
  <a href="https://testnet.proba.fyi"><img alt="CKB testnet: live" src="https://img.shields.io/badge/CKB%20testnet-live-b33a08"></a>
  <img alt="fnn and fiber-js v0.10.1" src="https://img.shields.io/badge/fnn%20%7C%20fiber--js-v0.10.1-121110">
  <img alt="pnpm verify: 15 of 15" src="https://img.shields.io/badge/pnpm%20verify-15%2F15-b33a08">
  <img alt="Tests: 635 server, 199 web" src="https://img.shields.io/badge/tests-635%20server%20%C2%B7%20199%20web-b33a08">
  <img alt="TypeScript 6" src="https://img.shields.io/badge/TypeScript-6.0-121110">
</p>

<p align="center">
  <a href="https://youtu.be/u2zxTSj4gsg">Demo video</a> ·
  <a href="https://proba.fyi">Mainnet app</a> ·
  <a href="https://testnet.proba.fyi">Testnet app</a> ·
  <a href="https://proba.fyi/c/proba-sample-shop-first-d4pca">Mainnet demo campaign</a> ·
  <a href="https://testnet.proba.fyi/c/proba-sample-shop-first-4h4fk">Testnet judge campaign</a> ·
  <a href="https://demo.proba.fyi">Demo with sample data</a> ·
  <a href="docs/testing-record.md">Testing record</a> ·
  <a href="https://x.com/TryProba">Proba on X</a>
</p>

Proba pays real testers per verified step, in seconds, in any country, and builders pay only for steps that pass.

To look around every screen without signing up, the [demo](https://demo.proba.fyi) runs the same app on sample data in your browser, with a bar to view it as a builder, a tester or Proba's operator; nothing in it is real or touches a wallet.

It is a testing marketplace on [Fiber Network](https://www.fiber.world), the payment channel network of Nervos CKB.
A builder locks a test budget as Fiber hold invoices that stay in the builder's own channel.
Testers complete steps and submit evidence: a screen recording, a bug report, a payment made inside the app under test, a signed confirmation from the app's own server, or whatever proof the builder asks for in a step of their own.
Each approved step is paid within about a second to an invoice the tester's own in-browser Fiber node issued, with the evidence hash in the invoice description.
Unused budget is cancelled and never leaves the builder.

The first use case is Google Play's rule that personal developer accounts created after 13 November 2023 must run a closed test with at least 12 testers opted in continuously for 14 days before they can apply for production access.
Proba pays per verified day of use, so a tester who stops opening the app stops earning and the builder stops paying, and somebody new takes their place.
It collects the testers' Google accounts for the test's list and shows the builder the day they can apply ([how a run works](docs/builders.md#a-google-play-closed-test)).
Hard policy line, enforced in code: no step may ever reward a rating, a review, a follow or a public install.

<p align="center"><img src="assets/readme/pipeline.png" alt="How one step gets paid: the builder locks budget as Fiber hold invoices from their own browser node, the tester submits evidence and a payout invoice that binds its hash, then approval pays it over Fiber in about a second, settles the tranche and refunds unused budget at close" width="960"></p>

## Live on Fiber mainnet

Proba runs on Fiber mainnet with real CKB, beside the free testnet deployment.
Its pilot is funded and tested end to end: a new tester with no CKB earned, was paid and cashed out, and every on-chain step is public.

| What happened on mainnet | Transaction |
| --- | --- |
| Proba's demo builder opened its 1,900 CKB channel to the hub | [0x10180998…d263](https://explorer.nervos.org/transaction/0x10180998d431ad8e5defb96df5f8131ba0f6630e5e4be76e42d91a837021d263) |
| The sample shop opened its 200 CKB channel to the hub | [0xad12d69c…7c4f](https://explorer.nervos.org/transaction/0xad12d69c35fbb62f79403cc38ac0e309cee9232f14a0bc15d4b08972fdf67c4f) |
| A new tester's first approved step paid their 262 CKB wallet deposit on chain, from their own earnings | [0xc92b3cdc…3a8b](https://explorer.nervos.org/transaction/0xc92b3cdc14c3e86b4abd1e673634dda3f459a6a748c9ce9624e70ada53463a8b) |
| Their browser node opened its 200 CKB channel to the hub; the other 60 CKB of the step arrived over Fiber | [0x967df804…ddee](https://explorer.nervos.org/transaction/0x967df80465c6bf2a276a8a44cce88c017a4fba52dd6f2589c5aaa67a4e8eddee) |
| They cashed out: the channel closed and 260 CKB went to the address they chose | [0x7e545af1…477b](https://explorer.nervos.org/transaction/0x7e545af159358c6af2d7e6a536a8c97a090e6379994338763e32cf97c835477b) |

Payouts over Fiber are off chain by design: each receipt in the app shows the payment hash and the preimage that proves it.
Fiber's own scripts on mainnet: the [funding lock](https://explorer.nervos.org/script/0xe45b1f8f21bff23137035a3ab751d75b36a981deec3e7820194b9c042967f4f1/type) and the [commitment lock](https://explorer.nervos.org/script/0x2d45c4d3ed3e942f1945386ee82a5d1b7e4bb16d7fe1ab015421174ab747406c/type).

Mainnet rules protect real money:
- **Testers need no money to start, and Proba gives none away.** Their first 262 CKB of approved earnings are paid on chain to their wallet as its deposit, which opens a 200 CKB channel; every payout after that goes over Fiber in about a second.
  Cash-out returns the channel's balance, and the other 62 CKB stays at the wallet's address for its next channel.
- **A builder is never locked in.** Until a campaign is published, its budget can be changed (every hold is cancelled and the money is free again at once) or the campaign deleted; after that, its wording, its tags and who can find it can still change, while prices, steps and places stay as testers joined them, and closing returns the unused budget.
- **Builders bring their own CKB.** If a campaign needs more than their channel holds, more CKB sent to their wallet opens a further channel by itself.
- **The wallet comes from the passkey alone.** Clearing site data, or a synced passkey on another device, brings the same wallet back; it runs on one device at a time.
- **Channel balances come back too.** A Fiber channel signs with its own keys, which Fiber keeps in the node that opened it.
  As soon as a channel opens, the wallet encrypts those keys with a key only its passkey can derive, and Proba stores the ciphertext.
  If the browser's data is cleared, the user signs in and confirms; the hub closes the channel, and after Fiber's one-epoch safety delay (about four hours) the wallet claims its balance back with the restored key and opens a new channel from it.
- **A closed channel** repairs itself: if a laptop falls asleep with a payment on its way, Fiber closes its channel.
  The open page notices within seconds, says what happens to the money, opens the next channel by itself and collects the old balance on chain; approved steps wait for that channel, and a builder's locked budget keeps paying testers.
- **Cash-out** closes the channel straight to an exchange or any CKB address. There is no custodial wallet on mainnet.

The same rules run on testnet with `PROBA_POLICY=mainnet`, which is how each one is rehearsed before it handles real CKB.

## Try it (about 4 minutes, desktop Chrome or Android Chrome)

Do this, and you should see this.

1. Open the testnet judge campaign link above.
   You see a funded campaign, what each step pays in dollars and testnet CKB, and "Paid per approved step, in about a second".
2. Tap **Join with a passkey**, enter any name, and confirm with your device's passkey (Touch ID, Windows Hello, Android screen lock).
   One passkey ceremony signs you in and unlocks your wallet; the passkey's PRF output derives your Fiber node keys in your browser.
   Proba checks what the browser can do before you tap: a computer without its own unlock is offered the phone and a QR code first, and a page opened inside Telegram, X or Instagram gets a link to Chrome or Safari.
   PRF comes with passkeys saved to Google Password Manager, to iCloud Keychain on iOS 18.4 or macOS 15.4, to Windows Hello on an up-to-date Windows 11, or on a security key; any other passkey still works on testnet, with the wallet key kept in that browser.
3. Stay on the page.
   A checklist shows your wallet starting, getting free testnet CKB, and opening a private payment channel to the Proba hub.
   The wallet chip (in the sidebar, or the top bar on a phone) turns to **Wallet ready** in about 2 to 3 minutes; most of that is the funding transaction confirming on chain.
4. Open **Tasks**, start **Make a payment**, then **Get the app's invoice** and **Pay with my wallet**.
   Your node pays the sample shop through the hub, and the preimage it receives proves the payment.
5. **Submit step**.
   The step verifies itself and you land on **Paid**, with the seconds from approval to payment, the payment hash, the preimage and the evidence hash.
6. **My payouts** lists every receipt.
   A receipt appears only once Fiber reports the payment as Success.

The mainnet demo campaign pays real CKB: its first run pays enough to cover your wallet's deposit, so one approved step opens your channel.

To see the builder side, use a second Chrome profile (one browser profile runs one wallet): **I build apps**, pick a template, fund it from your wallet (holds show **Locked, not sent**), publish, approve a submission in the **Review queue**, follow each payment in the **Payouts ledger**, then close the campaign and watch the unused budget return.

## Tested on both networks

Every run below went through the real screens with a real passkey flow (a virtual authenticator with PRF) against real Fiber nodes, unless it says otherwise.
The full record, with every number and more transaction links, is in [docs/testing-record.md](docs/testing-record.md).

Both live sites ran a full journey on 15 Dec: on mainnet a new tester was paid 177 s after submitting, and on testnet a new builder funded, published, approved, paid and closed a campaign with the unused budget refunded.
Both stored their encrypted channel-key backups.
On 16 and 17 Dec the redesigned front end passed the builder and failure journeys on local testnet, and a sign-in journey and a full builder journey on the live testnet site.

**Mainnet, real CKB**
- A new tester went from the link to a submitted step in 20 s, with no CKB and no channel; 296 s later the automatic approval had paid it: the deposit on chain, a new channel, and the rest over Fiber.
- They cashed out 260 CKB to the treasury, 69 s after confirming.
- Setup: the hub, the sample shop and the demo builder funded from one treasury, channels opened, and two demo campaigns funded; the first closed with its used budget settled and the rest refunded.

**Testnet**
- Link to a ready receiving channel: 122 s for one new tester, about 186 s with three at once (mostly the funding transaction confirming).
- Approval to payment: about 0.2 to 0.5 s for one payout; 1.4 s median and 2.7 s p95 for a burst of 30 at once.
- 60 kill-test payouts with one tab closed mid-run: every one paid exactly once, no HTTP 429.
- Tab closed while a payout was in flight, offline for 25 s: one send, paid on reopen, channel never force-closed (3 of 3).
- Production tester journey, link to paid in 133 to 163 s, run again after every deploy; phones with a passkey: Pixel 7 profile 163 s, iPhone 14 profile 144 s.
- A step recorded in the page with Chrome's screen capture: 1:05 recorded, uploaded, reviewed, approved and paid.
- Payout approved while the tester's tab was closed: on screen as queued, paid 8.2 s after they reopened Proba.
- Close with a partly used tranche: the tester's 407 CKB paid, the other 408 CKB refunded to the builder's browser wallet 0.35 s after it was queued, two unused tranches cancelled.
- Mainnet rules rehearsed on testnet: the earned deposit (121 s from approval to paid), a builder top-up into a second channel, cash-out, and cleared site data: the browser claimed its 264 CKB side back from the encrypted key backup ([0xf8a48f8c…61df](https://testnet.explorer.nervos.org/transaction/0xf8a48f8c2b01f8ee884815018bafeacc455bfa2d94ad0e6c15d6f1e22cee61df)) one epoch after the hub force-closed the channel, and opened a new channel from it.
- Testnet transactions, for example a tester's free top-up [0x829bc589…831d](https://testnet.explorer.nervos.org/transaction/0x829bc589bdbae1da605a20ab49b1a03d9c5708c6cfee070ce72ade00ecff831d) and their channel [0xa0d51d44…3856](https://testnet.explorer.nervos.org/transaction/0xa0d51d44bbc20d339437c6105fd98505c1d470953cc083fc72bc6234fb053856).

## Who controls each payment

In Fiber, the node that issues an invoice holds its secret (the preimage) and decides whether to complete or cancel it.
So the question for each payment is whose node issued it.

| Payment | Paid by | Invoice issued by, so secret held by | Why it is safe |
| --- | --- | --- | --- |
| Budget hold (a tranche) | The builder's browser node | Proba's hub | Proba cannot spend it: it stays a pending payment in the builder's own channel, and if Proba neither settles nor cancels it, the hold expires back to the builder. |
| Step payout | Proba's hub | The tester's own browser node | The builder is not on this payment: once a step is approved, only the tester's node can complete it. |
| Payment step inside the app | The tester's browser node | The app's own node | The preimage the app returns is the tester's proof, so the step verifies itself. |
| Refund of a part-used tranche | Proba's hub | The builder's own browser node | It can only reach the builder: only their node can complete it. |
| Mainnet wallet deposit | Proba, on chain, from the tester's approved earnings | No invoice: it goes to the tester's own address | Only the tester's passkey-derived key can spend it. |

What each side trusts Proba to do, and how it is checked:
- Builders trust Proba to settle a tranche only once paid receipts cover it; every settlement and payout is in a hash-chained ledger and on the campaign's public report.
- Testers trust Proba to send an approved payout; the outbox sends it exactly once, and a step nobody reviews is approved automatically when its timeout passes.
- Unused tranches are cancelled by Proba's hub, which returns them to the builder's channel.

## Security and safety of funds

- **Keys stay in the user's browser.** One passkey signs the user in and derives their Fiber node keys in the page; Proba never sees them.
- **Channel keys are backed up, encrypted.** Each channel's keys are encrypted with a key only the user's passkey can derive (AES-256-GCM, bound to the channel id), and Proba stores only the ciphertext.
  After cleared site data, the user signs in, confirms, and the wallet claims the channel's balance back on chain after Fiber's one-epoch safety delay.
- **A builder's budget never leaves their channel until it is earned.** Hold invoices lock it; unused budget is cancelled.
- **Never paid twice.** One payment hash per payout, a status check before every send, and fnn refuses a repeat as a second guard; reconciliation freezes payouts if Fiber and the database ever disagree.
- **Evidence is bound to the payment.** The payout invoice carries the evidence hash, so the paid preimage proves what was paid for; recordings are deleted 30 days after a campaign closes, or earlier on request.

Details: [docs/security.md](docs/security.md).

## How it is built

<p align="center"><img src="assets/readme/repository.png" alt="What is in the repository: apps/server (payout outbox, tranches, review, reconciliation, hub RPC), apps/web (the browser Fiber node, passkey-derived keys, encrypted channel-key backup and restore) and packages/shared (step rules, policy, invoice descriptions)" width="960"></p>

- `apps/web`: React 19 and Vite.
  Runs the user's own Fiber node in the page with `@nervosnetwork/fiber-js` 0.10.1, unlocked by a passkey, and backs up each channel's keys encrypted.
- `apps/server`: Fastify and PostgreSQL (Kysely).
  It holds campaigns, claims, evidence, review, appeals and the hash-chained ledger, plus background jobs: the exactly-once payout outbox, the tranche watcher and deadline guard, review timeouts, the campaign closer and reconciliation.
- `packages/shared`: the API contract, step rules, templates, the policy checker and money helpers.
- Fiber nodes run fnn v0.10.1: the hub, a sample merchant, a demo builder and (testnet only) a custody node for the custodial fallback.
  Hub RPC never leaves 127.0.0.1.
- Every node Proba runs and every browser node is on Fiber v0.10.1, with no hosted LSP (Fiber's LSP is in the v0.11 release candidates).
  A payout to a tester whose browser is closed waits in the outbox and is paid within seconds of them reopening Proba.
- Hosting: each network's frontend is a static Vercel deployment that proxies `/api` to one VM (Caddy, systemd), which runs both stacks side by side; see `deploy/`.

<p align="center"><img src="assets/readme/tree.png" alt="Annotated file tree with the browser wallet subtree in apps/web/src/wallet highlighted" width="960"></p>

More detail: [how the money moves](docs/architecture.md), [building a campaign](docs/builders.md), [security and safety of funds](docs/security.md), [the judges' guide](docs/judges-guide.md), [what runs live and what runs in demo mode](docs/how-it-runs.md).

## For AI agents

Proba is built to be read and checked by an agent as well as a person.
- [`llms.txt`](llms.txt) is the whole project on one page, also served at https://proba.fyi/llms.txt and https://testnet.proba.fyi/llms.txt.
- A read-only MCP server (Streamable HTTP) gives live data: https://proba.fyi/api/mcp for mainnet and https://testnet.proba.fyi/api/mcp for testnet.
  Its tools return the overview, live counters, the hub, the step rules, the open campaigns, any public campaign and its report, and check that a receipt's preimage hashes to its payment hash.
  Its resources are this README and every file in `docs/`.

```bash
claude mcp add --transport http proba https://testnet.proba.fyi/api/mcp
```

- The same live data is plain JSON: `/api/stats`, `/api/hub`, `/api/market`, `/api/c/<slug>` and `/api/campaigns/<slug>/report` (add `?format=csv`).
- Each site has `robots.txt` (everything allowed) and `sitemap.xml`.
- To check the code itself, run `pnpm verify` (below), or run every screen on sample data with no backend: `cd apps/web && VITE_PROBA_MOCK=1 PROBA_WEB_PORT=42050 PROBA_API_PORT=42059 npx vite`, then open http://localhost:42050/?mock-as=builder (or `tester`, `operator`).

## Run it locally

Needs Node.js 22.12 or newer, pnpm 10, and the PostgreSQL server binaries (`initdb`, `pg_ctl`) on your PATH (for example `brew install postgresql@17`).
No Docker.
Every port is in 42000-42099.

```bash
pnpm install
```

```bash
pnpm dev
```

The first run bootstraps a private testnet setup:
1. it downloads the fnn v0.10.1 release binary;
2. it creates wallets in `keys/` and claims testnet CKB from the public faucet;
3. it funds a hub, a labelled sample merchant, a demo builder and a custody node, and opens their channels.

This takes about 5 minutes the first time (261 s from a fresh clone, install included).
Later runs start PostgreSQL, the four nodes, the API and the web app in seconds.
Open http://localhost:42000.

- `pnpm proba status` shows nodes, balances and sponsor pools.
- `pnpm proba stop` stops what `pnpm dev` started, by PID, and nothing else.
- `pnpm proba:seed-demo` publishes a demo campaign funded by the demo builder node (`--fresh` closes the live one first).

## Tests and checks

```bash
pnpm verify
```

`pnpm verify` runs:
- the typecheck of every package;
- ESLint;
- the server suite (real PostgreSQL, a fake hub);
- the web unit tests, including the channel-key backup and a claim checked against a real testnet settlement;
- the production build, checking that no mock code ships in it;
- mechanical checks of claims made in this README: ports, isolation headers, no secrets tracked, no em dashes, the latest kill-test verdict.

Against testnet (needs `pnpm dev` with `PROBA_LAB=1`):
- `pnpm killtest`: three fresh browser profiles go from link to a receiving channel, take 20 payouts each on evidence-hash invoices, and one closes its tab mid-run.
  It checks exactly-once payment four ways, including each channel's balance falling by exactly the sum paid.
- `npx tsx tests/e2e/journey-real.ts tester <campaign-slug>`: the tester journey through the real screens with a virtual passkey.
- `npx tsx tests/e2e/journey-real.ts builder <app-node-pubkey>`: sign-up, funding from the browser wallet, publishing, a recorded step reviewed and paid, and close with a paid refund of the unused part of a tranche.
- `npx tsx tests/e2e/journey-real.ts failures <app-node-pubkey>`: a payout approved while the tester's tab is closed lands when they reopen Proba; a rejected step shows its reason and takes an appeal, which an operator decides on the appeals screen; the public report keeps the rejection and the appeal's outcome.
- `npx tsx tests/e2e/journey-real.ts bugbash <app-node-pubkey>`: a bug filed with a recording, rejected, appealed, reproduced by a second tester, then both testers paid.
- `npx tsx tests/e2e/journey-real.ts playpass <app-node-pubkey>`: three daily opens on the demo clock, each paid, then the completion bonus.
- `npx tsx tests/e2e/journey-real.ts play-run`: a Google Play closed test with 14 days moved back one by one: two phone wallets, their Google accounts, a day's pictures approved each day and paid, a tester who stays away and is replaced, budget holds that run out on the way, the bonus, and a close where what was collected equals what was paid plus what goes back.
- `npx tsx tests/e2e/journey-real.ts custodial <app-node-pubkey>`: a tester on the custodial wallet earns a payout, then pays the app from that balance.
- `npx tsx tests/e2e/journey-real.ts record <app-node-pubkey>`: a step recorded in the page with Chrome's screen capture, reviewed and paid.
- `npx tsx tests/e2e/journey-real.ts signin`: sign out and back in with the same passkey; the same wallet returns.
- `npx tsx tests/e2e/journey-real.ts custom`: a campaign written from scratch: three steps of the builder's own with recordings, answers, single-use codes, links and payments that carry the tester's code, through review, an appeal and payouts.
- `npx tsx tests/e2e/journey-real.ts media`: an iPhone recording whose upload breaks and goes on after a reload, pictures that lose their hidden location, the builder's review of both, and their deletion.
- `npx tsx tests/e2e/journey-real.ts app-confirm`: the sample partner app in `examples/partner-app` confirms steps with signed messages, one of them while the tester has Proba closed.
- `npx tsx tests/e2e/journey-real.ts partner-pay`: an app with its own Fiber node, paid from the Proba wallet and from another wallet.
- `npx tsx tests/e2e/passkeys.ts`: what each kind of browser and passkey is offered, in Chromium, Firefox and WebKit.
- `npx tsx tests/e2e/journey-real.ts reload-payout <app-node-pubkey>`: the tester's page leaves (`PROBA_RACE=goto`, `reload` or `freeze`) as the builder approves; the payout waits and lands when they are back, over the same channel.
- `npx tsx tests/e2e/journey-real.ts budget-change <app-node-pubkey>`: a budget far beyond the builder's wallet fails to lock; the builder changes the tranches, goes back to the steps with everything kept, lowers the budget, funds and publishes, rewords the live campaign from the campaign list, deletes an unpublished campaign and closes.
- `npx tsx tests/e2e/journey-real.ts closed-channel`: the hub closes a tester's channel while the page is open; the wallet says so, opens a new one, is paid over it, and with `PROBA_WAIT_CLAIM=1` collects the old balance after Fiber's delay.
  With `frozen` the browser is put to sleep with a payout on its way, so that the hub closes the channel by itself.
- `npx tsx tests/e2e/journey-real.ts cash-out`: CKB at a wallet's own address, where a closed channel's balance lands, goes out to another address (same stack as the next one).
- `npx tsx tests/e2e/journey-real.ts closed-mainnet`: the same under mainnet rules, for the tester and for a builder with tranches locked in the closed channel.
- `npx tsx tests/e2e/journey-real.ts operator-invite <invite-url>`: an operator invite creates an operator account once and refuses a second use.
- `npx tsx tests/e2e/journey-real.ts mainnet-rules <app-node-pubkey>`: mainnet rules on testnet (API with `PROBA_POLICY=mainnet`, web with `VITE_PROBA_RULES=mainnet`): the builder deposits and tops up into a second channel; a tester earns with no deposit, the first approval brings the deposit and the channel, the payout lands, and the tester cashes out.
  With `PROBA_FINISH=recover` the tester instead clears site data, signs in, recovers the channel from the encrypted key backup and waits for the claim and a new channel (about four hours, Fiber's delay); run it against a built app (`vite build` and `vite preview`) so edits never reload it.
- `npx tsx tests/e2e/journey-real.ts mainnet-tester <campaign-slug>` with `PROBA_WEB_URL` set to the mainnet site: the same tester path with real CKB, ending in a cash-out.
- `PROBA_DEVICE="Pixel 7"` (or any Playwright device name) runs any journey at that phone's size, touch and user agent.
- The journeys need `ffmpeg` on the PATH, to give each run a byte-unique recording (the server refuses evidence it has seen before).

README figures: `tools/.venv/bin/python -m tools.make_readme_art` redraws them from the design tokens and the logo (Pillow in `tools/.venv`).

## Roadmap

- Dollar prices settled in a stablecoin once one is live on Fiber mainnet (prices are shown in dollars and paid in CKB at a frozen rate).
- Play Integrity tokens from the builder's app, so that a day in a closed test needs no screenshot.
- Channel keys derived from the passkey itself once Fiber accepts externally derived channel keys, so recovery needs no backup.
- Recovery after cleared browser data for a channel with payments or campaign holds in flight, which today waits for them to settle.
- A hosted LSP once Fiber v0.11 is stable, so payouts reach testers while their browser is closed.
- Stronger sybil checks for free testnet top-ups, on top of one per account, a per-network daily limit and an hourly cap.

## Licence

Proba's own code is new for this hackathon.
Proba's own code, text and images are under the [Proba Source-Available License](LICENSE).
The code is public to read, and you may run it to review or evaluate Proba, including judging it in a hackathon; any other use, copying or redistribution needs the copyright holder's written permission.

It depends on open-source packages, fonts and tools under their own licences, among them:
- `@nervosnetwork/fiber-js` (MIT), `@fiber-pay/sdk` (MIT, types and helpers only), `@ckb-ccc/core` (MIT);
- `@simplewebauthn/server` (MIT);
- Fastify, Kysely, React, Vite, Tailwind CSS and zod (MIT);
- `pg` (MIT) and `@noble/hashes` (MIT);
- the Geist, Geist Mono and Geist Pixel fonts (SIL Open Font License 1.1).

The fnn binary is downloaded from the official Fiber releases (MIT).
