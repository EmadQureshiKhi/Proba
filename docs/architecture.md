# How Proba moves money over Fiber

This document explains the payment design: who holds what, which Fiber calls happen when, and why nothing is ever paid twice.
Every number below was measured on CKB testnet with fnn v0.10.1 and fiber-js 0.10.1 unless marked otherwise.

## Parts

```
 Builder: desktop Chrome                       Tester: desktop or Android Chrome
 Proba web app + fiber-js node (passkey)        Proba web app + fiber-js node (passkey)
 pays tranche hold invoices                     issues payout invoices, pays app invoices
            \  private channel, WebSocket          /  private channel, WebSocket
             +--------- Proba hub (fnn) ----------+-------- sample merchant (fnn, labelled)
                        RPC on 127.0.0.1 only              custody node (fnn, custodial fallback)
                                 |
              Proba API + workers (Node, TypeScript, Fastify)
              PostgreSQL: campaigns, outbox, hash-chained ledger
```

- Every user runs their own Fiber node inside the page (fiber-js, WebAssembly, IndexedDB), unlocked by a passkey.
- The hub is an ordinary fnn node; its RPC never leaves the server.
- The backend keeps business state and the outbox; user funds sit in the users' own channels.

## Wallet setup (testnet)

1. Sign up with a passkey.
   The same WebAuthn ceremony logs in (verified on the server) and returns the authenticator's PRF output, which derives the node keys in the browser.
   The PRF output never reaches the server.
2. The browser node starts and connects to the hub over WebSocket.
3. Proba sends a one-time testnet top-up (600 CKB for testers, 5,000 CKB for builders) from pre-split treasury cells.
   Its transaction hash is stored before it is sent, so a lost answer is looked up on the chain and never answered with a second top-up.
4. The node opens a private channel to the hub (500 CKB for testers); the hub auto-accepts and adds 6,000 CKB on its side, which is the tester's inbound liquidity.
   When the hub's coins are all in use for a moment, the wallet notices within seconds and opens again by itself.

Measured: link to a ready receiving channel took 122 s for one fresh profile and about 186 s with three in parallel; most of it is waiting for the funding transaction to confirm.
The tester starts step 1 while this runs in the background.

## Builder budget: hold-invoice tranches

- The builder's budget is split into up to 10 tranches.
- For each tranche the API generates a 32-byte preimage, seals it at rest (AES-256-GCM, key outside the database), commits it, and only then asks the hub for a hold invoice on its SHA-256 hash.
- The builder's own node pays each tranche invoice.
  The money becomes a pending TLC in the builder's own channel: locked, not sent.
- The hold window is pinned so it is predictable: invoice `final_expiry_delta = H + 220 min`, and the builder's `send_payment` uses `tlc_expiry_limit = final_expiry_delta + 4 h`.
  Measured: the TLC expiry landed exactly at send time + final_expiry_delta + 4 h (0 s deviation).
- The hub fails a held TLC back about 161 minutes before its expiry, so Proba settles or cancels every tranche at least 3 hours before that point.

## Paying a tester

1. At submission the tester's node issues an invoice for the step's payout.
   Its description is `proba:v1:base:<campaign>:<claim>:<sha256 of the evidence>`, so the signed invoice binds the evidence it pays for.
2. The API checks the invoice: network, exact amount, exact description, payee equals the tester's registered node, SHA-256 hash algorithm, enough time left, and a payment hash never used before.
3. On approval (by the builder, automatically, or by timeout) a payout row is created in the outbox.
4. The outbox sends it from the hub over the direct channel and records the preimage as the receipt.
5. It only starts a payment to a browser wallet that is there.
   fnn force-closes a channel whose peer leaves a payment unacknowledged for 30 s, and the hub can still list a peer for a moment after its page has gone.
   So the wallet says goodbye when its page closes or reloads, and reports presence every 30 s while it runs; a payout to a wallet that said goodbye, or has been quiet for 90 s, waits (`waiting_payee`) until its next presence.
   The check runs again inside the transaction that claims the send.
   Settling or cancelling a budget hold needs an answer from the builder's wallet too, so the hub hangs up on one that has gone quiet first: fnn's 30 s only run while a peer is connected, and the answer waits until the wallet is back.

Measured: a single approval reaches the tester's node in about 0.5 s; a burst of 30 simultaneous approvals had a median of 1.4 s and p95 of 2.7 s.

## Never paid twice

- One payout per (submission, kind); the payment hash is unique platform-wide.
- `get_payment` is called before every send.
  A hash is sent again only if fnn has no record of it or reports the last attempt Failed.
- A timeout or HTTP 429 on `send_payment` means "outcome unknown": the outbox asks `get_payment` later and never resends blindly.
- Every send is recorded before the RPC call, so a crash between the two is visible.
- Workers lease rows with `FOR UPDATE SKIP LOCKED`; a lease lasts longer than the RPC timeout plus the polling window.
- fnn itself refuses a second send for a hash it already paid ("Payment session already exists").
- Reconciliation at boot and every 5 minutes freezes all payouts if the database and the hub disagree about money.

Measured in the kill test: 3 browsers x 20 payouts, with one tab closed while payouts were queued or in flight.
Every payout was paid exactly once, the hub's channel balance to each tester fell by exactly the sum paid, and queued payouts landed within 4 to 6 s of the tab reopening.
In a separate drill the tab closed while a payment was in flight and stayed closed for 25 s: one send, Inflight while away, Success on reopen, channel still ready (3 of 3 rounds).

## Exposure: the hub fronts at most one tranche

With S settled, P committed (sent or paid) and the next Received tranche T, a payout p is sent only if `P + p <= S + T`.
Otherwise T is settled first.
After each payout, a tranche is settled once paid receipts cover it, so every settlement is justified by published receipts.
The check and the move to "sending" run under one per-campaign lock, so concurrent workers cannot overshoot.
With no Received tranche left, nothing is fronted.

## Closing a campaign

- New claims stop; timeouts still apply, so closing cannot dodge paying approved or auto-approved steps.
- When nothing is undecided: tranches that committed payouts need are settled, the unused remainder of a partly used tranche is refunded to an invoice the builder's own node issues, and every other hold is cancelled.
  Measured: cancelling a Received hold returned the builder's funds exactly; settling while the builder was offline completed when the builder reconnected.

## Time while a campaign runs

A campaign is live from publishing to `closes_at`; a job then closes it, and the steps in progress get a closing grace of up to two hours.
`closes_at` is set so that the last review and a day more still fit in the time the budget is held; when an appeal takes longer, the hold it needs is settled in time and what is left of it is refunded.
A pause keeps the campaign live but parks its running claims: each keeps the milliseconds it had left (`claim.frozen_left_ms`), and going on gives them back with at least 30 minutes.
The pause moves `closes_at` as far as the holds' settle deadline allows, and does not count towards the days of a daily step.
Review timeouts run on during a pause, so pausing never delays a tester's pay.
A rejection keeps its money reserved and its tester's place taken for a day (`submission.appeal_until`), and a closing campaign waits for that, so an appeal that is won can always be paid.
A claim whose time ran out takes late work for 24 hours while the budget covers it, always reviewed by the builder and with an appeal, whatever the step's own rule (`services/late.ts`).
An unused place is freed only when somebody needs it: joining a full campaign takes the place that was idle longest, under the campaign's lock (`services/places.ts`), so no job has to run and nobody loses a place that nobody wants.
The public list of campaigns is worked out from the same facts a join checks: a free place and unreserved money for a step (`services/market.ts`). It is shared by everybody, read at most every five seconds, and read again as soon as a campaign changes; the sample-data site filters and sorts with the same shared functions.
Proba's practice campaigns on testnet (`services/standing.ts`, `PROBA_STANDING=1`) are ordinary campaigns that a job opens, funds, publishes and replaces; one unique index allows one open campaign of each kind.
The job opens one only while ten new testers could still get a wallet, and only if the paying node could still renew the holds of its other campaigns whichever channels Fiber picks; below eight it takes them off the list.
A campaign is news for testers who asked to hear about new ones from the moment it was first listed, and only once (`campaign.listed_at`).
How many steps one tester has running is counted under a lock per tester, taken after the campaign's, because two campaigns do not lock each other.
Every decision takes its locks in one order: campaign, enrollment, claim or submission, appeal, then the ledger's.

## A Google Play run

The rules live in `packages/shared/src/play.ts` for the server, the pages and the sample-data demo; `services/play.ts` reads the facts for them.
Where a tester stands (gives an account, waits to be added, joins the test, day by day, done) and until when their place is kept follow from the times of five events, so nothing has to be updated as days go by.
Days are 24-hour periods from each tester's own first open.
The campaign takes a new tester only while unreserved money covers their whole run on top of what everybody in it can still earn, under the campaign's lock.
A budget hold lasts 8 days at most, so at its settle deadline the guard asks what the run still owes: a hold that is needed for that is settled, any other is cancelled as usual.
Settled money that nobody earns is refunded at the close like the rest of a partly used tranche.
`closes_at` ends the time to join; the closer then waits until every run in it is over.
The builder's "added" names the time of the address they saw, so an address a tester has just corrected is never taken for added.

## make_payment steps

The tester's node pays the app's own invoice through the hub as a trampoline (a browser node has no network graph).
The preimage it learns proves the payment; Proba checks it under the invoice's own hash algorithm (SHA-256 or CKB's blake2b), checks that the campaign's app node signed the invoice, and accepts each payment hash once.
fnn's `parse_invoice` also reads unsigned invoices, and checks a signature against the first payee key it finds, so Proba requires the signature and reads the same first key.
Measured: browser node to sample merchant through the hub in 0.69 s.

## Custom steps

A step row stores its own rules: the proofs it asks for, the reviewer, the review window, the time to finish and the device.
`stepTerms` in `packages/shared/src/custom.ts` turns a builder's choices into those columns for the server, the editor and the sample-data demo alike; a step with no proofs stored follows the built-in rules of its kind.
What a tester hands in is hashed as one list, SHA-256 over the JSON `{"v":1,"claim":"<claim id>","proofs":[...]}` with the proofs in id order (`customEvidenceSha256`), so the payout invoice binds every file, answer, link and payment at once.
The server checks each proof before it stores anything: a file has to belong to this claim and this proof, a single-use code is taken in the same transaction as the submission, and a wrong answer to a listed one counts towards the five tries.
Days plus the longest review and one more day have to fit in the 8 days a budget hold is pinned to.

## When the app confirms a step

The app's server posts the tester's one-time code and an event name to `/api/app/confirm/<campaign id>`, signed with the campaign's key over the raw bytes and the time.
The code names the tester and the event names the step, so an app that still holds the code of an earlier step means the same person.
One row per tester, step and go is written under a lock on the enrollment, so a message that arrives twice, early or late neither pays twice nor gets lost.
If the confirmation is all the step asks for, the server hands the step in and approves it itself; the payout waits as `needs_invoice` until the tester's wallet is next open and issues the invoice, which binds the app's signature through the evidence hash.
A job every 15 seconds finishes confirmed steps the server could not hand in at once, for example because it was restarting.

## Mainnet rules

- Each network is its own deployment with its own hub, keys and database; `PROBA_POLICY=mainnet` runs the same rules on testnet for rehearsal.
- A tester's wallet deposit (262 CKB: a 200 CKB channel plus a 62 CKB leftover cell) is paid on chain from their own approved, unpaid earnings, and marks those payouts paid (`payout.deposit_shannons`); Fiber pays only the rest.
- Builders fund their own channels; a budget bigger than one channel opens further channels, and each tranche hold fits inside one channel.
- Cash-out closes the channel with a `close_script` of the user's choosing.

## Channel-key backup and restore

- A channel signs with its own keys (fnn's `InMemorySigner`: funding key, tlc base key, musig2 base nonce, commitment seed), derived from a random per-node seed and kept only in the node's store. The passkey restores the node key, not these.
- When a channel is ready, the browser reads its state from fiber-js's IndexedDB store, finds the four keys by fnn's derivation chain (`tlc_base_key = blake2b_ckb("HTLC base key" || funding_key)`, then the musig2 nonce from it), and encrypts them with AES-256-GCM under a key derived (HKDF-SHA-256) from the wallet's own node key, with the channel id as associated data. Proba stores only the ciphertext (`channel_backup`), once per channel; the keys never change, so a backup never goes stale.
- A browser that finds the hub holding a channel it has no data for offers recovery. On confirmation the hub force-closes the channel; after the commitment lock's one-epoch delay its watchtower settles the hub's side, leaving the wallet's side in a commitment-lock cell whose settlement script names the wallet's tlc base key.
- The browser finds that cell by the commitment lock's args prefix, checks that its settlement script hashes to the cell's args with the hub's slot zeroed, and spends it to the wallet's own address: witness `empty WitnessArgs || 0x01 || settlement script || 0xFF or 0xFE || 0x00 || 65-byte signature` over `blake2b_ckb` of the raw transaction with its cell deps emptied. A new channel then opens from the claimed balance.
- A channel from before backups, or a builder's channel with campaign holds in it, is not closed this way: the first may only be abandoned after the owner confirms the amount left behind, the second is sent back to the browser that funded it.

## When a channel closes by itself

- The hub's `closed-channels` job compares the hub's channel list every 5 s with the one before.
  A channel that left it is looked up among the closed ones (fnn's default list drops a channel as soon as its closing transaction is out), written down in `closed_channel` and in the ledger, and its owner's open page is told over the live stream; the wallet's presence request, every 30 s, carries the same news.
  Cash-outs, which both sides signed, are none of this.
- The wallet stops using the closed channel, opens the next one by itself, and says what comes back and when.
  On testnet a new deposit pays for it; under mainnet rules it comes from the old balance, from the tester's next approved step, or from the owner's own CKB, whichever is there first.
- A payout that was on its way is not sent again until it is certain that it never arrived, so it cannot arrive twice; everything approved meanwhile goes over the new channel.
  Usually the hub reports it failed once Fiber's delay is over.
  When the channel closed while the payment was still being signed in, fnn v0.10.1 calls it under way for good.
  Proba then reads the closing transaction on chain (`ckb/settlement.ts`): the payment is sent again, on a new invoice, only if the hub never had a receipt for it, the closing transaction does not list it, and all of its money is in the hub's own share.
  Reconciliation keeps watching the old payment and freezes all payouts should it ever succeed.
- After Fiber's delay the hub takes its side, and the wallet claims the rest with the channel key from its backup, checking every minute while Proba is open and again on each start.
  It also reads the script of a channel that closed with payments in it, and claims once each of them is decided.
- A builder's holds stay good: the hub can collect each one on chain with its preimage from a third of Fiber's delay on.
  So testers are still paid from them, a used hold is settled as always and counts as received when the hub has collected it, and an unused one runs out and comes back with the builder's claim.
  A hold in a closed channel is decided at least 4 hours before it runs out, at once if there is less time left, and counts as lost only below 2 hours.

## Two CKB nodes behind the hub

A Fiber node reads the CKB chain from one address, set at its start, and public CKB nodes fail for hours at a time.
So Proba's nodes ask a small relay on the same host (`apps/server/src/ckb/relay.ts`), and the relay has both public nodes behind it.

- It stays with one node, and changes when that one is silent for 4.5 s, answers with an error of its own, or falls more than 20 blocks behind the other.
- A node that failed is left alone for 30 s, then for longer each time, up to 5 minutes.
- A transaction whose fate at the first node is unknown is offered to the second one.
  Only an acceptance or "I already have it" is passed on, because a refusal could be about a transaction that the first node took.
- The hub was restarted on it with 70 held payments in its channels, the paying nodes away and the first CKB node hanging: every hold came back as it was, and could be settled and cancelled (`tests/e2e/hub-restart.ts`).

## Watching

The server looks at what it depends on every minute: the Fiber nodes, the hub's CKB for new channels, the top-ups for new wallets, the CKB relay, disk space, and payouts that wait for the hub.
Three bad looks in a row open an alert, and the first good one closes it.
A second program, apart from the API, opens the public site every 15 minutes the way a visitor does: the page and the headers a wallet needs, the API, the hub's WebSocket, the certificates and named campaigns.
Alerts are on the operators' page and go to every operator's browser that takes notifications.

## Custodial fallback

Wherever the browser node cannot start, a tester switches in one tap to a clearly labelled custodial wallet held on Proba's custody node.
Payouts still travel over Fiber (hub to custody node); the custody node issues invoices on the tester's behalf and keeps a per-account ledger.

## Ledger

Every money event (tranche requested, received, settled, cancelled; payout approved and paid with its preimage; refunds) is appended to a per-campaign, hash-chained ledger.
Anyone with the export can recompute the chain and detect an edited or deleted row.
