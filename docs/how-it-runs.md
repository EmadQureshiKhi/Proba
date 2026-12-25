# How Proba runs

Everything below runs on CKB testnet unless marked otherwise.

## Live on Fiber testnet

- Every payment is a real Fiber payment on testnet: builder holds, tester payouts, app payments, refunds and custodial payments.
- Each user's wallet is a real Fiber node running in their browser tab (`@nervosnetwork/fiber-js` 0.10.1), with keys derived from their passkey.
- The hub, the sample merchant, the demo builder and the custody node are real fnn v0.10.1 nodes.
- Channel funding uses real testnet CKB, sent from Proba's treasury and claimed from the public testnet faucet.
- Passkeys are real WebAuthn credentials verified by the server.
- Evidence is uploaded, hashed (SHA-256) and stored; duplicates are rejected; the hash is bound into the payout invoice.
- Recordings are measured with `ffprobe`, and those that not every browser plays get a copy that does; the original stays as the evidence.
- An app can confirm a step itself with a signed message from its server; the step is then handed in and approved without the tester being there ([how to connect an app](builders.md#your-app-confirms-it)).
- Campaigns end by themselves on their last day, and builders can pause them; reminders are real browser notifications ([running a campaign](builders.md#while-your-campaign-runs)).
- Places, running steps and accounts per browser have limits, and builders see each tester's record and can stop taking steps from somebody ([your testers](builders.md#your-testers)).
- Testers find open campaigns on a public list with filters and tags; builders choose who can find theirs and how many approved steps a new tester needs, and anybody can report one ([who can find and join it](builders.md#who-can-find-and-join-it)).
- Testers can ask to hear about new campaigns that match their filters.
- A Google Play closed test runs over its real 14 days: testers give their Google account, the builder adds it to the test, and each day is a screenshot and a line of text that the builder approves ([a Google Play closed test](builders.md#a-google-play-closed-test)).
- On testnet Proba keeps practice campaigns of its own open, marked "Practice": a server job funds them from Proba's node with real holds, and opens the next one when one is full or over.
- Hold invoices, settlement, cancellation, refunds, the exposure rule, review timeouts, appeals and the campaign closer run as described in [architecture.md](architecture.md).

## Demo mode (labelled in the app)

Only two parts stand in for something else: the Play daily-open check and the demo clock.
Everything else below is real and runs on Fiber testnet; it is labelled so nobody mistakes it for a production setup.

- **Dollar prices.** Prices are shown in dollars and paid in testnet CKB at a rate frozen per campaign.
- **Play daily-open check.** On the demo clock a day is over in 24 seconds, so the daily open is confirmed by the server and labelled "Play check in demo mode".
  On the real clock, on testnet and on mainnet, each day is a screenshot of the app that the builder looks at.
- **Demo clock.** Demo campaigns run on a labelled fast clock (1 s = 1 h) so 48-hour review timeouts and 14-day Play tests fit in a demo.
  Recording and upload windows keep real-time minimums.
- **Sample merchant.** The app under test in the demo campaign is Proba's own fnn node and a static sample shop page, labelled "Sample merchant" and "Sample shop".
- **Demo builder.** The judge campaign is funded by Proba's own server-side builder node, labelled "Proba demo builder", so a judge can try the tester side alone.
- **Custodial wallet.** Wherever the in-browser wallet cannot start, one tap switches to a wallet held on Proba's custody node.
  It is labelled custodial and moves money over Fiber, and Proba holds the balance.
- **Free testnet top-ups.** New wallets receive testnet CKB (600 for testers, 5,000 for builders) so nobody visits a faucet.
  Mainnet works differently, below.

## Pilots and roadmap

- **Mainnet.** The same code runs on Fiber mainnet as its own deployment, with its own hub, keys and database.
  It is live at https://proba.fyi, and the network switch in the footer moves between the two.
  Its rules move real CKB carefully: a tester's 262 CKB channel deposit is paid on chain from their own first approved earnings, so Proba gives nothing away, builders deposit their own CKB, there is no custodial wallet, cash-out closes the channel to any CKB address, and the wallet comes from the passkey alone, so clearing site data brings it back.
  Each channel's keys are backed up encrypted with a key only the passkey derives, so the channel's balance comes back too.
  The pilot runs a 2-tester demo campaign funded by Proba's demo builder (https://proba.fyi/c/proba-sample-shop-first-d4pca) and grows with demand.
- **Real-value pilots.** A pilot builder funds a round in mainnet CKB, and testers are paid per verified step in mainnet CKB.
- **Local-money cash-out.** Cash-out to local money (mobile money, bank) is on the roadmap, with stablecoin payouts once a stablecoin is live on Fiber mainnet.
