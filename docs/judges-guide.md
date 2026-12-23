# Judges' guide

The nine criteria, and where to see the evidence for each.

The 8-minute [demo video](https://youtu.be/u2zxTSj4gsg) shows all of it end to end, including a live mainnet payout and cash-out with their transactions on the CKB Explorer.

## 1. Functional completeness

- Both journeys work end to end on testnet through the real screens: [README, Try it](../README.md#try-it-about-4-minutes-desktop-chrome-or-android-chrome).
- Proba is live on Fiber mainnet with real CKB: a new tester with no CKB earned, was paid and cashed out, with every on-chain step linked in the [README](../README.md#live-on-fiber-mainnet). Mainnet demo campaign: https://proba.fyi/c/proba-sample-shop-first-d4pca
- Builders:
  - sign up with a passkey;
  - pick a template (Validation pack, Bug bash, Play 12-tester pass) and edit steps and prices;
  - lock the budget as hold invoices from their own wallet;
  - publish;
  - review recordings with approve or reject-with-reason;
  - see appeals decided by a second tester's reproduction or by Proba's operator;
  - close, getting unused budget cancelled and the remainder refunded.
- Testers:
  - join with a passkey and get a wallet and channel automatically;
  - record or upload evidence, file bugs, pay inside the app;
  - get paid per approved step;
  - appeal rejections;
  - see receipts.
- Public report per campaign, with every rejection and its reason, payment hashes and preimages, and CSV and JSON export.
- A quick look at every screen, as a builder, a tester or the operator: the [demo with sample data](https://demo.proba.fyi) runs the same app in the browser on sample data (labelled on every page); the live sites above hold only real activity.

## 2. User flow and experience

- A tester goes from link to a ready wallet in one passkey touch; channel setup runs in the background while they read the first step.
- A builder reaches a live campaign in three screens: template, editor, fund.
- Each state is visible and explained in plain words:
  - "Locked, not sent";
  - "Payment queued, it lands when Proba is open";
  - "Settling: open Proba to release";
  - "Auto-approved" on the labelled demo clock;
  - "This step is not allowed on Proba".

## 3. Relevance to Fiber Network and CKB

- Hold invoices are the escrow: a builder's budget sits as pending TLCs in the builder's own channel and is settled only as payouts happen, with a pinned hold window.
- Many small payouts land in about a second over direct channels, with no minimum payout.
- The evidence hash is bound into the payee-signed invoice, so the paid preimage proves which evidence was paid for.
- A payment step is proven by the preimage of the app's own invoice, paid through the hub as a trampoline.
- Every user runs a browser Fiber node (fiber-js 0.10.1) unlocked by a passkey.
- Details and measurements: [architecture.md](architecture.md).

## 4. Technical soundness

- Exactly-once payouts:
  - unique payment hash;
  - `get_payment` before every send;
  - timeouts treated as unknown;
  - attempts recorded before sending;
  - row leases;
  - reconciliation that freezes payouts on any money mismatch.
- The hub fronts at most one tranche, counting only settlements the hub has confirmed.
  A builder who goes offline pauses payouts at one tranche of exposure.
- Kill test on testnet: 3 x 20 payouts, a tab closed mid-run, every payout exactly once, verified against channel balances.
- About 830 automated tests (635 server tests against a real PostgreSQL, 198 web tests), plus browser journeys on testnet for every template and flow: tester, builder with refund, failures and appeals, Bug bash with reproduction, Play pass with bonus, custodial wallet, in-page recording, signing back in and operator invites, at desktop and phone sizes.
  An independent adversarial review of the money and auth core found 14 issues; every one is fixed with a regression test.

## 5. User friendliness

- There is no seed phrase, no extension and no faucet visit; the testnet funds arrive by themselves.
- Mobile-first screens are checked at 390 px.
  Accessibility: labelled forms, focus states, 44 px targets, reduced motion.
- Phones upload the file their screen recorder saved, MP4 or MOV; an upload that breaks goes on from where it stopped.
- Wherever the in-browser wallet cannot start, such as a browser without WebAssembly threads, one tap switches to a labelled custodial wallet.

## 6. Market viability

- Google Play requires personal developer accounts created after 13 November 2023 to run a closed test with at least 12 testers opted in continuously for 14 days before applying for production access.
  Developers already pay vendors for this; Proba sells verified daily engagement and charges only for verified days.
- Testers in countries that card and PayPal rails serve poorly are paid per step, with no 14-day wait.
  On testnet there is no minimum; on mainnet a new tester's first 262 CKB of earnings go on chain as their wallet's deposit, and every step after that is paid over Fiber in about a second.
- Revenue: tester payouts plus 20%, with a minimum of $5 per campaign.

## 7. Documentation quality

- [README](../README.md): a do-this-see-that walkthrough, the one-command local run, tests, measurements and the roadmap.
- [architecture.md](architecture.md): the money flow and the fnn behaviours it relies on, each measured.
- [how-it-runs.md](how-it-runs.md): what runs live and what runs in demo mode.
- `pnpm verify` checks the README's mechanical claims.

## 8. Practical usefulness

- The judge campaign is live, so anyone can earn testnet CKB for a real step within minutes; the mainnet demo campaign pays real CKB.
- A wallet survives cleared site data: the passkey restores the wallet, and an encrypted backup of each channel's keys lets it claim the channel's balance back ([security](security.md)).
- Builders get a per-step receipt ledger (hash-chained, exportable) they can show a store reviewer, a grant committee or a hackathon form.

## 9. Potential for further development

- Stablecoin payouts once one is live on Fiber mainnet.
- Card and stablecoin funding for builders who do not hold CKB.
- A real Play Integrity step.
- TestFlight.
- Just-in-time channels so testers need no channel before their first payout.
- A hosted LSP so payouts reach testers while they are offline.
- Tester reputation and ID checks for high-value campaigns.
