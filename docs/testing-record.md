# Testing record

Proba was built against the real Fiber network from day one.
Every number below comes from a run on CKB testnet with fnn v0.10.1 nodes and fiber-js 0.10.1 browser nodes, through the real screens unless it says otherwise.
Runs happened between 13 and 25 December 2026, on a local stack and on the hosted deployment (Vercel frontend, one GCP VM for the API and the Fiber nodes).

## Automated suites

- Server: 720 tests against a real PostgreSQL and a fake hub, covering the payout outbox, tranches, review, appeals, evidence, signed confirmations from apps, pauses and late work, a Google Play closed test over its 14 days, the public list and its tags, reminders, sponsorship, channels that close by themselves, reconciliation, the network switch, mainnet rules, the read-only MCP endpoint and passkeys on more than one domain.
- Web: 212 unit tests (including the channel-key backup, the choice of a public CKB node that answers, a claim matched against a real testnet settlement, a wallet whose channel closes in every state it can be in, which passkey route each browser gets, and what the notification worker shows), plus screenshots of every screen at 1440 and 390 pixels wide in mock mode (more than 170 screens), and a check of every one of them at six widths from 1440 down to 360 pixels that nothing sticks out sideways.
- `pnpm verify`: typecheck, lint, both suites, the production build (no mock code shipped), no secrets tracked, no em dashes, ports in range, isolation headers, and the latest kill-test verdict.
- A flaky tranche test turned out to be a real race (two tranches fronted while a builder was offline); it was fixed by reading the totals and the next tranche in one SQL statement, then passed 45 of 45 runs under heavy CPU load.

## The kill test (payments under stress)

- Three fresh browser profiles went from campaign link to a ready receiving channel: 122 s alone, about 186 s for three at once.
- 60 payouts of 1 CKB each on evidence-hash invoices issued by the browser nodes: every one paid exactly once.
- Each channel's balance fell by exactly the sum paid.
- A tab closed with payouts queued: all five waited, then paid within 4 to 6 s of reopening.
- A tab closed 40, 120 and 250 ms after the hub started a payout, offline for 25 s: one send each time, paid on reopen, no force-close.
- A burst of 30 approvals at once: 1.4 s median and 2.7 s p95 from approval to paid, no HTTP 429.

## Fourteen days in a Google Play closed test (25 Dec)

- `journey-real.ts play-run` on local testnet, on the real clock with the days moved back one by one in the local database: a campaign for 2 testers with wallets on phones.
- Both testers gave their Google account. The database held neither address in clear text, and the builder read both, downloaded them as a file and said that they were added.
- Both joined the test with two pictures of the app, and each step was paid 0.4 s or less after approval.
- One tester handed in a new picture every day for 14 days. The builder approved each day from its picture, and all 14 days and the bonus were paid.
- The other one stayed away. After three days the page said so and named what was missing; the builder locked one more hold, and a new tester took the place. The first one could not take the run up again.
- On day 10 the three first holds ran out: 1,650 testnet CKB were collected, because the testers could still earn it, and the fourth hold stayed locked.
- At the close the fourth hold was cancelled. Collected: 1,650 CKB. Paid: 905 CKB. Set aside as the builder's refund: 745 CKB.
- Server tests run the same 14 days with 12 testers, and cover one account written in two ways, an address corrected after the builder copied the list, a run on pause, a first step refused for good, a budget that does not pay for a whole new run, and addresses deleted with the place or 30 days after the close.

## The hub restarted with budgets locked (25 Dec)

`tests/e2e/hub-restart.ts` restarts the hub's node on CKB testnet while campaigns hold money in it, the way the hosted hub gets a new setting.

- 46 channels with 70 held payments were compared one by one before and after: nothing changed, right after the start, 20 seconds later, and once the paying node was back.
- The hub started on the new relay to the CKB network while the first of its two CKB nodes hung: it answered again after 3.8 s.
- After the restart one hold was settled, one was cancelled, and a new campaign locked its budget and went live.
- The relay was taken away for 30 s: the hub kept running and payments went on.
- A second restart with holds older than the first one: the same result, and a hold that lived through both was settled.
- Then the hosted hub: 45 channels with 18 held payments were identical before and after, and it answered again after 6 s. A new builder and a new tester went through a whole campaign on it afterwards.
- And the mainnet hub: 3 channels and one held payment of 275 CKB were identical before and after, and it answered again after 6 s, now with two mainnet CKB nodes behind it.

## Forged payment proofs (22 Dec)

- Finding: fnn v0.10.1's `parse_invoice` accepts an unsigned invoice, so a tester could write one in the app's name with a secret of their own. A second forgery signed the invoice with the tester's key and named the app as a second payee.
- Reproduced on the local testnet stack with invoices built by Fiber's own library: both were approved and paid 815 testnet CKB. None of the payment proofs on the hosted networks was forged.
- Fix: a proof counts only when the app's node signed the invoice, and a repeated invoice field is read as fnn reads it.
- The same drill after the fix: unsigned, two payees (in both orders), another signer and no payee were all refused, for the sample shop and for an app with its own node; a browser wallet that really paid the app was approved and paid.
- Server tests replay the node's recorded answers to each forgery.
- A payment step also refuses an invoice from before the tester started the step, and one that asks for another token.
- An independent review of the change led to fixes for moments when a Fiber node does not answer: closing a lost wallet's channel is recorded first and retried until done, a restarted funding cancels the half-made holds first, and a top-up that was sent is never sent twice.

## A second look at everything new (22 Dec)

- Two independent reviews of pausing, late work, limits, reminders, custom steps, uploads and app confirmations looked for ways to lose money, work or time, and a third one read the fixes.
- They confirmed that holds, payouts, payment proofs, app signatures, lock order and resumed uploads hold up, and led to 24 fixes.
- An appeal that is won can always be paid: a rejected step keeps its money and place for a day, and a closing campaign waits for it.
- Late work is no longer refused because of the tester's own reservation, and the page never promises more time than the campaign has.
- A top-up whose answer is lost is looked up on the chain, never sent again.
- A server restart in the middle of checking a recording keeps the file, and pressing Upload again is enough.
- Listed answers have five tries, also when many are sent at the same moment.
- Work that was handed in can no longer be deleted before it is decided, also when both happen at once.
- A reminder that could not be delivered is sent again when the notification service is back.
- `journey-real.ts running` now ends with it on local testnet: a step rejected on the last day, a campaign that ended by itself and waited, an appeal after the end that the operator granted, and the payout on the tester's screen.
- Looking at those screens showed that a builder's note with a rejection never reached the tester; it now stands under the reason.
- Every new page was then opened in WebKit 26 and Firefox too, on a computer and at phone size, and the click-through journeys were walked in both.
- That found a date that Safari writes differently, so a running step there did not say until when its pay is reserved, and a refused tag explained twice.

## Everybody at once (22 Dec)

- Finding: two of four people who joined in the same second waited six and a half minutes and then read "Setup stopped", although the hub held 290,000 testnet CKB.
- Cause: a Fiber node spends a whole coin on each channel and gets its change back with the next block, so a hub with one or two large coins turns the third person down, and the wallet kept waiting for a channel that was already gone.
- Fix: the wallet notices within seconds and opens again by itself, the server drops channels that were left half made (a closed page used to block one of the hub's coins for a day), and the hub keeps its testnet CKB in eight coins.
- `journey-real.ts crowd` on local testnet: four people join in the same second and one of them reloads the page in the middle.
- With a single coin on the hub all four wallets got ready without a click, after 119, 158, 206 and 253 s; with eight coins after 120 to 130 s, as fast as one person alone.
- Later the same day the live hub showed that its coins were cut only once per server start: the CKB library went on listing the coins of the last cut after the hub's node had spent them.
- The server now reads them from the chain; checked on testnet by spending every coin from another process between two cuts.

## Signing out and straight back in (22 Dec)

- Finding on the live site: after signing out and in again the wallet said "Open in another tab", with no other tab open.
- Cause: while the wallet's code was still downloading the page showed it as locked, and a click on Unlock started it a second time; signing out then left it held by nobody.
- Fix: the page says that the wallet is starting, one wallet is started once, signing out in the middle leaves nothing behind, and a failed start can be tried again.
- A second tab now opens the wallet by itself as soon as the first one closes; checked with real browser locks in Chromium, Firefox and WebKit.
- `journey-real.ts signin` delays that download by 8 s, signs out and back in, and signs out three more times while the wallet is still starting: the same wallet was ready within 3 s each time.

## Practice campaigns, and hearing about new ones (25 Dec)

- `journey-real.ts practice` on local testnet, with Google Chrome: the server opened, funded and published the practice campaigns by itself, each with two holds from Proba's own node.
- Somebody without an account found "Make your first Fiber payment" on the list, had a wallet after 134 s, paid the shop and was paid 0.3 s after approval. An answer nobody looked at was approved by its hour and paid.
- They asked to hear about new campaigns with one tag. Two campaigns opened, one with the tag: Chrome showed that one, with Proba closed.
- The third practice campaign did not open, because the paying node could then no longer have renewed a hold of the demo campaign, and the operators' overview said so.
- Finding: that warning came only after a fix, because the job forgot the problem for a moment at the start of each run, which is when the watch looked.

## The public list (22 Dec)

- `journey-real.ts market` on local testnet: a builder with a locked budget listed a campaign and tagged it, and all three holds stayed locked. A tag that promised a five-star rating was refused.
- Somebody without an account found it by its tag, joined, opened a wallet in 144 s, handed in the step and was paid. The builder then set it to Link only, and it left the list.
- A visitor reported it, and an operator read the report and stopped the campaign with a reason: the tester and the builder saw the reason at once, the used hold settled, the other two were cancelled, and the rest returned to the builder.
- The operator took the builder's own tag out of use, and it was gone from the campaign.
- Server tests cover a list read while a place or the last of the budget is taken, two spellings of a tag used and merged at the same moment, reports from one person several times, an operator's decision while a payout is on its way, and what a running link-only campaign must not give away.
- An independent review of the change led to fixes for a listing change on the demo clock, a tag typed but not added when Save is pressed, and words hidden from the rules with invisible characters.
- Finding: a hold that was cancelled at the moment the watcher looked at it was written down as lost as well. The first run of this journey showed it; the hosted ledger had it six times, always for holds that were returned correctly.
- Finding: when a builder's channel closes on chain with a settled hold in it, the hub collects that hold some hours later, but Proba had already given it up, so the builder's unused part was not refunded.
  Proba now waits for the chain, counts the money when it arrives, and refunds the rest, also for the four holds on the hosted testnet where this had happened.

## Places, limits and a block list (22 Dec)

- `journey-real.ts limits` on local testnet, on the real clock with hours moved in the local database: a campaign with 3 places and 4 steps.
- A tester started three steps; the fourth said that three were running. Starting and stopping one step three times made it wait until the next day, and the fourth opened.
- A second account joined in the same browser, and the builder's list said so for both of them.
- With all 3 places taken, one of them unused for a day, the campaign's page offered 1 place and the next tester got it.
  The first tester had a step open on screen at that moment and read that the place had gone; when another place was free they took it with one click.
- The builder blocked a tester who had one step in review and one in progress: the tester could start nothing new, handed in the second step, and both were approved and paid.
  A new account in the same browser was refused. After unblocking, the tester's open page offered steps again.
- Server tests cover several testers asking for the last unused place at once, a step started at the moment its place is being taken, many steps started at once in different campaigns, a place kept by a running step, a report or a pause, a step stopped at the moment it is handed in, and a blocked tester who comes back as somebody else in the same browser.

## A campaign on the real clock (22 Dec)

- `journey-real.ts running` on local testnet, with the builder in Google Chrome and notifications going through Google's own push service; hours were moved in the local database.
- The builder turned reminders on, and the test message arrived in 2 to 30 s in a browser that had never been used before.
- A tester started a step and reported that the app did not open: with every Proba page closed, the builder's browser showed the notification.
- The builder paused with a note (one that asked for five stars was refused first). The tester's page followed at once, kept the answer already typed and said how much time was left; a guest could not join and read why.
- After a day on pause the builder answered and went on: the campaign's end had moved by 24.0 h, the tester read the answer, and handed the step in with the time they had left.
- The next step's time ran out with its answer half done: the tester handed it in 40 minutes late, the builder saw that it was late and approved it, and both steps were paid 0.2 s or less after approval.
- On its last day the campaign ended by itself: one tranche settled, two cancelled, and the builder was notified.
- Server tests cover pausing twice, pausing somebody else's campaign, a pause of more than three days, a pause near the end of a budget hold, daily steps around a pause, two late hand-ins for the last of the budget, late work on a step that checks itself, and reminders that must not repeat after a restart.
- Finding: starting an expired step again keeps its code when the step has proofs of its own, so the page must not tell tries apart by code; each try now carries the time it began.
- Finding: a page on a device whose clock runs ahead kept a step open that was over; it now asks the server again.

## An app that confirms steps itself (22 Dec)

- `journey-real.ts app-confirm` on local testnet, with the sample arcade in `examples/partner-app` running as its own server.
- The builder made a key and replaced it, as after a leak: a message signed with the old key was refused, and the builder's page said why.
  With the new key both events were tested, and only then could the campaign be published.
- A tester opened the arcade from Proba, closed Proba and reached level 3: the arcade's message handed the step in and approved it, and the pay arrived 8.3 s after the tester opened Proba again.
- With Proba open, buying a minute from the arcade balance ticked the proof by itself; the tester added an answer, and the builder saw both and paid.
- Server tests cover a message that arrives twice, at the same moment, before the step was started, after the time ran out, with the code of another step, after the campaign ended, signed by another campaign, changed on the way, or signed too long ago, and a server that stops between the message and the payout.
- Finding: leaving a field that had a problem showed the message at once, which moved the button being pressed and lost the click; messages now wait until the press has ended.

## Files as proof (22 Dec)

- `journey-real.ts media` on local testnet: a campaign that asks for a recording and for screenshots, done by a new tester with files as phones make them.
- An iPhone-style recording (HEVC in a .mov, large enough to go up in parts): the connection was cut in the middle of the upload and the page reloaded; choosing the same file again went on from the part the server already had.
- The builder's page showed the recording as being prepared, then played the copy every browser can read; the evidence hash is still the hash of the file the tester sent, which stays available to download.
- A photo chosen from the device and two pasted pictures, one of them removed again: the page kept them over a reload, and the place the photo was taken was gone from the file the builder opened. A text file named `notes.png` was refused with the reason.
- The builder reviewed both proofs and approved, and the tester was paid; the tester then deleted the files, and both pages said so.
- Server tests cover files that lie about what they are, pictures that hide other data, a recording that claims a length it does not have, parts that arrive twice or out of order, a file that changes between parts, a full disk, the daily limit, a picture saved again to pass as a new one, and deletion of every copy.
- Finding: pasting a picture while a recording was uploading put the step's answers back to what they were when the page opened, so the finished recording was lost from the form; each proof now changes only its own answer.
- Finding: converting a phone's 60 frames a second recording takes about three times its length on the server's two processors, so the time limit now follows the length and the copy is made at 30 frames a second.

## Steps a builder writes themself (22 Dec)

- `journey-real.ts custom` on local testnet: a builder wrote a campaign from scratch in the editor (three steps, each with proofs, a rule and a price of its own), locked its budget and published it, and a new tester did all three.
- Single-use code, checked by Proba alone: a wrong code was refused with "4 tries left", the right one (typed in small letters with spaces around it) was approved and paid 0.2 s later.
- Recording and a number, reviewed by the builder: the page kept both over a reload; the builder rejected it with a note, the tester appealed, the operator overturned it, and it was paid.
- Payment and a link, checked by Proba and then the builder: an invoice without the tester's code and one below the smallest amount were each refused with the reason before anything was paid; the right one was paid from the Proba wallet, approved and paid out.
- Server tests cover every refusal: swapped files, a file handed in twice, codes used twice at the same moment, five wrong answers, the wrong device, a second go on the same day, and days that do not fit a budget hold.
- Finding: a page opened before its campaign was created did not follow that campaign's events, so holds paid from another wallet only showed after a reload; open pages now follow campaigns created or joined later.
- Finding: a tester's note was stored but never shown to the builder; it now appears with the evidence of every step.

## Apps with their own Fiber node (22 Dec)

- `journey-real.ts partner-pay` on local testnet: the app under test sells through its own node, so the tester pastes the invoice the app shows.
- A text that is not an invoice, an invoice from another app and one without the tester's code were each refused with the reason, before anything was paid.
- First purchase: a 3 CKB invoice paid from the Proba wallet through the hub, approved and paid.
- Second purchase: a 2 CKB invoice paid from another wallet, as inside the app, and proven by pasting its preimage; a preimage with one wrong byte was refused.
- The editor asks the network's public graph about the app's node and says at once when testers' wallets cannot reach it.

## Passkeys in every browser (22 Dec)

- `passkeys.ts` drives the real sign-up, sign-in and unlock screens with virtual passkeys: a computer with its own unlock, one without (phone first), Telegram on Android and Instagram on iPhone (a link to a full browser before the form), a passkey without key support on testnet and under mainnet rules, a passkey Proba does not know, a refused unlock that offers another way, and a passkey that opens another wallet.
- The same pages opened without errors in Firefox and in WebKit 26 at Mac and iPhone sizes.
- Finding: under mainnet rules, a passkey that answered with a different key would have replaced the account's wallet with an empty one. No mainnet account was affected; the server now refuses the swap and the page says how to unlock the right wallet.
- Finding: Retry on a wallet that failed to start did nothing; it now restarts the node.

## A channel that closes by itself (23 Dec)

- Finding: fnn closes a channel by force when a connected wallet leaves a payment unanswered for 30 s, which is what a laptop does that falls asleep at the wrong moment.
  The hub then had no channel to the tester, and the tester's open page went on saying "Wallet ready" for minutes, with every payout waiting.
- Fix: the hub's channel list is compared every 5 s, the open page is told at once, and the wallet says what happens to the money, opens its next channel by itself and collects the old balance on chain after Fiber's delay.
- `journey-real.ts closed-channel` on local testnet, before the fix: the page still said "Wallet ready" 8 minutes after the close, when the test gave up.
  After it: the page said "Opening a new channel" 5 s after the close, the new one was ready after 113 s with nothing pressed, and the step approved meanwhile was paid over it in the same second.
  The page stayed open, and 248 minutes after the close the wallet collected the old balance by itself, 581 CKB in [0x4903b2f3…0f19](https://testnet.explorer.nervos.org/transaction/0x4903b2f3d7f8490e6d54c570b54e9ea08c9f623ef7d8fd437fd5dba0520e0f19).
- On the live testnet site after the release, with a new wallet and the live hub: noticed after 2 s, the next channel ready after 98 s, nothing pressed.
- With `frozen` the browser really is put to sleep with a payout on its way: the hub closed the channel by itself after 31 s; on waking up the page said so at once and had a new channel after 157 s, and the payout caught in the old one says that it is not lost and is not sent twice.
  The wallet had the old balance back 248 minutes after the close, 581 CKB in [0x1cad630c…28a5](https://testnet.explorer.nervos.org/transaction/0x1cad630cbad6786b16766bd9f57c106d2cb85003a9880bc02d9a73d8a60828a5).
- Finding of that run: the caught payout stayed "on its way", because fnn v0.10.1 never gives up a payment that its closing transaction left out.
  Fix: Proba reads the closing transaction on chain, and sends the payout again only when that proves the first one never arrived.
  On the same open page, 14 s after the server had the fix, the payout was paid on a new invoice, once.
  The rule was then checked against every closed channel of the test hub: two payments that never arrived pass it, one that had arrived just before its channel closed does not, and none of 85 budget holds does.
  An independent review of the rule found one more case, an invoice paid in parts of which only one was left out, and the rule now asks for the whole amount.
- Finding during these runs: the public CKB testnet node that wallets used turned down about half of all requests for hours, and a wallet whose start met that stopped with an error.
  Fix: a wallet asks two public nodes first, starts on the one that answers, and moves to the other when it stops answering.
  With the same node still failing 4 requests in 10, `journey-real.ts signin` then passed twice in a row, the wallet ready 15 s after sign-up.
- `journey-real.ts closed-mainnet`, the same under mainnet rules, where nobody gets a free deposit: the tester read within 1 s that the balance comes back and how to go on sooner, and the next approved step paid for the deposit of a new channel, 147 s after its approval.
  The old balance was back 243 minutes after the close, 264 CKB in [0xaadca24a…48c9](https://testnet.explorer.nervos.org/transaction/0xaadca24a437782376eebf3c98c29da470586ecf695cf0ee0f1388f0b4df848c9).
- `journey-real.ts cash-out`, mainnet rules: CKB at the wallet's own address, where a returned balance lands, went out to another address: 150 CKB less a fee of 533 shannons, nothing left behind.
  Finding: for some seconds after it the page offered the same 150 CKB again, because the chain's index still showed them.
  Fix: the wallet leaves out what it has just sent until the chain shows that it has gone.
- `closed-mainnet` also closes a builder's channel with three tranches locked in it: 6 s later the wallet says what comes back and until when the tranches are locked, also after a reload, and a step approved after that was still paid, 7 s after the close, because the hub can still collect those tranches on chain.
  It really does: 75 minutes after such a close the hub collected a tranche that had been settled only afterwards, 326 CKB in [0x20081a3b…b674](https://testnet.explorer.nervos.org/transaction/0x20081a3b960e5de1f26639bbd7446d6a6aaf834b84e34372de9905839d48b674), and the campaign counted it as received within half a minute.
  Two more tranches in the closed channels of two other builders were collected the same way.
  With the last of its tranches spent, one of those wallets collected its own 104 CKB 88 minutes after the close, in [0xfbd3429b…7067](https://testnet.explorer.nervos.org/transaction/0xfbd3429bc902f749ca5558407a444d7238c22877b1034e09b1a280983bd67067).
- The release build then passed again on local testnet: `closed-channel` (noticed after 3 s, new channel after 81 s), `closed-channel frozen`, `builder`, `signin`, `failures`, `app-confirm`, `custom`, `running` and `crowd`.
- Two independent reviews of the change led to 17 fixes, among them a wallet that stopped waiting when the network was away for a moment, a returned balance that was one network fee too small for the next channel, and a cash-out that was written down before anything had been sent.

## A page that leaves as a payout starts (17 Dec)

- Found while recording the demo video: a tester's page navigated away 2 s before the hub started a payout, the hub still listed the tester's node, and exactly 30 s later fnn force-closed the channel ("inactive for a time, shutting down it forcefully").
- fnn v0.10.1 force-closes a channel whose peer leaves a payment unacknowledged for 30 s (`PEER_CHANNEL_RESPONSE_TIMEOUT`), counting while the peer is away.
- Fix: the wallet says goodbye when its page hides or freezes and reports presence every 30 s; the outbox starts no payment to a browser wallet that said goodbye or has been quiet for 90 s, and checks again inside the transaction that claims the send.
- Server tests cover a goodbye, a quiet wallet, a goodbye that lands during the pre-send checks, and server-run nodes that never report presence.
- `journey-real.ts reload-payout` on production testnet after the fix: the builder approved as the tester's page navigated away, the goodbye reached the server 47 ms after approval, the payout waited while the tester was away for 75 s, the channel stayed ready, and the payout landed 0.8 s after the tester's presence returned.

## Changing or deleting a campaign before it is live (19 Dec)

- Reported by the founder: on the funding page, after creating 5 hold invoices that the wallet could not cover, there was no way back to the steps and no way to change the number of tranches.
- Reproduced in a server test (once holds existed, edits were refused) and through the real screens on local testnet: 20 testers at $5 a step, 5 hold invoices, the wallet's payment failed.
- Fix: before publishing, the builder can change the budget (every hold is cancelled, paid or not, and the campaign is a draft again with everything kept) or delete the campaign; the campaign list has a menu per campaign; a live campaign's wording can be corrected (the ledger keeps the old text), its prices, steps and places cannot.
- If the hub does not answer a cancel, nothing changes and the builder is asked to try again; holds that never locked money no longer count as returned.
- `journey-real.ts budget-change` on local testnet: the first of 5 tranches locked and the rest did not fit the wallet; change tranches (the locked hold cancelled), back to the steps, lower the budget, both new tranches locked 14 s after funding again with no failed attempt, publish, reword from the list, delete an unpublished campaign, close; every hold ended cancelled.

## Journeys through the real screens

- Tester: link to paid in 86 to 163 s on production, including passkey sign-up, the browser wallet's channel, a real app payment and the payout.
- Phones on production with a passkey: Pixel 7 profile link to paid in 163 s, iPhone 14 profile in 144 s.
- Builder: sign-up to a live campaign in 132 s, three holds funded from the builder's browser wallet, a recorded step reviewed and paid 0.2 s after approval, close settling one tranche and cancelling two.
- Refund: a partly used tranche at close paid the tester 407 CKB and refunded the other 408 CKB to the builder's browser wallet 0.35 s after it was queued.
- Failures: a payout approved with the tester's tab closed showed as queued and paid 8.2 s after reopening; a rejected step was appealed and decided by an operator on the appeals screen.
- Bug bash: a bug filed with a recording, rejected, appealed, reproduced by a second tester, then both testers paid.
- Play pass: three daily opens on the demo clock, each paid, then the completion bonus.
- Custodial wallet: a stopped setup switched to the custodial wallet, which was paid and then paid the app.
- In-page recording: 1 minute 5 seconds captured with Chrome's screen capture, uploaded, reviewed and paid.
- Sign out and back in with the same passkey: the same wallet returned.
- Operator invite: created an operator account once and refused a second use.
- Recording deletion (server suite and screens): an operator deletes a tester's recording on request, and a tester deletes their own once the step is decided; the evidence hash stays on the public report.
- Fresh clone: `pnpm install` then `pnpm dev` went from nothing to a running stack (faucet claim, four nodes, three channels, API and web) in 261 s.

- 15 Dec, the release of that day on production testnet (`journey-real.ts builder` against the live testnet site (then at https://proba-fiber.vercel.app, now https://testnet.proba.fyi), a campaign of its own): a new builder signed up, funded three holds from the browser wallet and published in 117 s; a new tester's wallet was ready in 119 s; the approval reached the tester's screen as a receipt 2.7 s later (407 CKB); the close paid the builder's 408 CKB refund to their browser wallet.
  Both browser wallets stored their encrypted channel-key backups on the production server.
- 16 Dec, the redesigned front end:
  - local testnet (`journey-real.ts builder`): a new builder funded from the browser wallet, published, approved a recorded step, and the tester saw the receipt 1.4 s after approval; the close settled tranche 1, cancelled the rest and paid the refund.
  - local testnet (`journey-real.ts failures`): a payout approved while the tester's tab was closed landed 8.9 s after reopening; a rejection was appealed, the operator upheld it on the appeals screen, and the public report kept both.
  - production testnet (`journey-real.ts signin` against the live testnet site (then at https://proba-fiber.vercel.app, now https://testnet.proba.fyi)): a new tester's wallet was ready 111 s after sign-up, and signing out and back in brought back the same wallet.
  - production testnet (`journey-real.ts builder` against the live testnet site (then at https://proba-fiber.vercel.app, now https://testnet.proba.fyi), a campaign of its own, 17 Dec 01:05 UTC): a new builder was live 119 s after opening the site, the tester saw the receipt 2.2 s after approval, and the close returned the unused budget as a paid refund.
- After the mainnet work (15 Dec), on testnet rules: the builder journey passed locally (wallet ready 122 s, recorded step paid, close with a paid refund), and the production tester journey passed, link to paid in 152 s.

## Fiber behaviour measured for the design

- A browser node pays a merchant through the hub with trampoline routing: success in 686 ms.
- Hold invoices: the pinned hold window matched the formula to the second; settle works with the payer offline and after the invoice expiry; cancel restores the payer's balance exactly.
- Repeating a send on a paid payment hash is refused by fnn, a second guard behind Proba's outbox.
- Channel reserves: each side keeps 100 CKB; a channel needs at least 100 CKB from each side.
- A tester channel of 200 CKB against a 1,000 CKB hub side was ready in 25 s.
- Cash-out by closing the channel to an outside address: the whole side arrived 26 s later.

## Mainnet rules rehearsed on testnet

The mainnet rules (deposits paid from the tester's first earnings, builders bringing their own CKB, cash-out, one device per wallet, recovery after cleared site data) run on the testnet stack with `PROBA_POLICY=mainnet`, so the code paths are the ones mainnet uses.

- 15 Dec: the first rehearsal found that a builder's deposit was sized for one channel, not for the campaign; the funding page now asks for what the campaign locks, and more CKB opens a further channel.
- 15 Dec: the next found that fnn's channel balance still counts a locked hold; balances on screen and the hub's payout check now subtract TLCs in flight.
- 15 Dec, full pass (`journey-real.ts mainnet-rules`): the builder's funding page asked for 2,611 CKB for a 3 x 815 CKB budget; with 1,100 CKB sent, the first channel was ready 123 s after opening the site and locked one tranche; the page then asked for exactly 1,735 CKB more, the second channel was ready 99 s later, and the other two tranches locked.
- The tester joined and submitted 8 s after opening the link, with no deposit and no channel; approval to paid took 150 s, including the 262 CKB deposit, the 200 CKB channel and the payout.
- Cash-out: 281 CKB (the channel's 200 plus the payout) arrived at an outside address 26 s after the tester confirmed.
- Cleared site data (`PROBA_FINISH=recover`): after the payout, the tester's site data was cleared; signing in with the same passkey brought back the same wallet address; the wallet found the hub's channel it had no data for and asked first; on confirmation the hub force-closed it.
  Four hours later (one CKB epoch) the hub's watchtower settled: the hub's 919 CKB went back to the hub, and the tester's 281 CKB moved to a new cell under Fiber's commitment lock, claimable only with the channel's own key.
  Fiber v0.10.1 derives a channel's keys from a random seed kept in the node's store, not from the node key, so a wallet restored from the passkey cannot sign for it: that 281 testnet CKB stays locked.
  This led to the channel-key backup: at channel open the browser encrypts the channel's keys with a key derived from its passkey and Proba keeps the ciphertext; after a force-close the browser claims its side back with the restored key.
  The claim code was checked against this very settlement: the successor settlement script it builds hashes exactly to the live cell's lock args.
- 15 Dec, channel-key backup on a real channel (`journey-real.ts mainnet-rules`, `PROBA_FINISH=recover`): after an earned-deposit payout, the browser found the channel's four keys in fiber-js's IndexedDB store by their derivation chain, encrypted them, and Proba stored the ciphertext.
- 15 Dec, full recovery from the backup (`journey-real.ts mainnet-rules`, `PROBA_FINISH=recover`, against a built app): after an earned payout the tester's site data was cleared and the same passkey brought back the same wallet, which offered to recover the channel.
  On confirmation the hub force-closed the 1,200 CKB channel at 07:39 UTC ([0xb07bb7be…9bff](https://testnet.explorer.nervos.org/transaction/0xb07bb7be5050a18b44c138d5bfc67eb819d344863b19fccf62ac0fd349989bff)).
  One epoch later, at 11:33 UTC, the hub's watchtower took back its own side ([0x283a37b3…3f18](https://testnet.explorer.nervos.org/transaction/0x283a37b38efcfa25eca23171ac5e5d9c4c89010bb10d92e1e337b1b6f93a3f18)) and left the tester's 264 CKB under Fiber's commitment lock.
  52 s later the browser decrypted its backup and claimed 263.999 CKB to its own address ([0xf8a48f8c…61df](https://testnet.explorer.nervos.org/transaction/0xf8a48f8c2b01f8ee884815018bafeacc455bfa2d94ad0e6c15d6f1e22cee61df)), 239 min after the close.
  The wallet then opened a new 200 CKB channel from that balance by itself; nothing was lost but the 0.001 CKB claim fee.
- 15 Dec, deposits paid from earnings (after the redesign that stopped the deposit being a gift): the tester submitted with no money and no channel; the builder approved a 326 CKB step; the first 262 CKB went on chain as the wallet's deposit, the channel opened, and the other 64 CKB arrived over Fiber, 121 s after approval in all; the receipt says which part went which way.
- 15 Dec, before the channel-key backup existed, a builder with three tranches locked cleared site data: the same passkey brought the wallet back, but the force-close of both channels left the builder's side without its channel keys.
  A builder whose channel holds campaign budget is now refused a new channel and sent back to the browser that funded it; nothing is closed.
- The same runs found that a cleared browser also loses its device id; the wallet now takes over by itself once the old session has been quiet for 90 s.
- A deposit was one per account, so after a cash-out a mainnet tester would have had to bring their own CKB for the next channel; a closed channel's deposit now counts as spent, and the next one is again paid from new earnings (server test).

## Mainnet runs

Real-money runs on Fiber mainnet, against the live mainnet site (then at https://proba-mainnet.vercel.app, now https://proba.fyi) and the mainnet hub on the VM.

- 15 Dec, setup: the treasury received 8,028.96 CKB; bootstrap funded the hub (2,550 CKB), the sample shop (310), Proba's demo builder (1,970) and three 262 CKB deposit cells, and opened the shop's 200 CKB and the demo builder's 1,900 CKB channels to the hub.
- The demo campaign locked three 563 CKB holds from the demo builder's channel: three tester places, a $0.40 first run (322 CKB at the frozen $0.00124153 rate), a $0.10 payment step and one $0.20 bug report each.
- The first tester run found that a browser wallet issued its payout invoice in testnet currency, which mainnet refuses; invoices now use the build's network currency.
- 15 Dec, tester run (`journey-real.ts mainnet-tester`): a new tester joined with no CKB and no channel and submitted the first run 20 s after opening the link; 296 s after submitting, the demo clock's automatic approval had paid it: 262 CKB on chain as the wallet's deposit, the channel opened, and the other 60 CKB arrived over Fiber.
- The tester then cashed out: 260 CKB (the 200 CKB channel's balance and reserve, plus the 60 CKB payout) reached the mainnet treasury 69 s after confirming; the 62 CKB leftover cell stays at the wallet's address for its next channel.
- On-chain record of that run: the earned deposit [0xc92b3cdc…3a8b](https://explorer.nervos.org/transaction/0xc92b3cdc14c3e86b4abd1e673634dda3f459a6a748c9ce9624e70ada53463a8b), the tester's channel [0x967df804…ddee](https://explorer.nervos.org/transaction/0x967df80465c6bf2a276a8a44cce88c017a4fba52dd6f2589c5aaa67a4e8eddee), the cash-out [0x7e545af1…477b](https://explorer.nervos.org/transaction/0x7e545af159358c6af2d7e6a536a8c97a090e6379994338763e32cf97c835477b); the demo builder's channel [0x10180998…d263](https://explorer.nervos.org/transaction/0x10180998d431ad8e5defb96df5f8131ba0f6630e5e4be76e42d91a837021d263) and the shop's [0xad12d69c…7c4f](https://explorer.nervos.org/transaction/0xad12d69c35fbb62f79403cc38ac0e309cee9232f14a0bc15d4b08972fdf67c4f).
- 15 Dec, the release of that day on mainnet (`journey-real.ts mainnet-tester` on the fresh demo campaign): a new tester with no CKB and no channel submitted 21 s after opening the link; 177 s after submitting they were paid 307 CKB, 262 of it on chain as the wallet's deposit [0xf66b205a…8b0e](https://explorer.nervos.org/transaction/0xf66b205a0cf7e760313d0840feb76477a9f82ef7457f68fce78236a3a94e8b0e) and the rest over Fiber, and the wallet stored its encrypted channel-key backup on the mainnet server.
- 15 Dec, fresh demo campaign (`seed-demo --fresh`): the first demo campaign closed with tranche 1 settled for the paid step and tranches 2 and 3 cancelled; its 241 CKB of unused budget was refunded to the demo builder over Fiber.
  That close found that nothing issued refund invoices for Proba's server-side demo builder; the demo funder now does, from that node.
  The new campaign locked three 383 CKB holds for three places: a $0.40 first run that covers the deposit by itself, and the payment step.
- The run also found two display issues, both fixed: the receipt showed dollars at the reference rate instead of the campaign's frozen rate ($0.39 for a $0.40 step), and the wallet said "No channel yet" after a cash-out instead of what was sent and where.
- 17 Dec, the run filmed for the demo video (https://youtu.be/u2zxTSj4gsg): a new tester with no CKB joined the demo campaign on https://proba.fyi, uploaded the first run and was paid 5 minutes after submitting by the demo clock's automatic approval, 262 CKB of it on chain as the wallet's deposit and the rest over Fiber.
  They then cashed out 245 CKB to the mainnet treasury: [0x088eb2c9…5281](https://explorer.nervos.org/transaction/0x088eb2c9604e2d1ffe4ddcaa9a762bc9507ecb598e6e65ef0349cccd6b715281).
