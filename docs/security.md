# Security and safety of funds

How Proba keeps users' keys, money and evidence safe.
The mechanics behind each point are in [how the money moves](architecture.md).

## Keys stay with the user

- Each user's Fiber node runs in their own browser tab (fiber-js 0.10.1).
- One passkey ceremony signs the user in and unlocks the wallet: the passkey's PRF output derives the node's Fiber key and CKB key in the browser with HKDF-SHA-256.
  Proba's server verifies the passkey but never sees the PRF output or the keys.
- On mainnet the derivation is fixed per passkey, so clearing site data or signing in on another device with a synced passkey brings back the same wallet.
  A mainnet wallet runs on one device at a time, so its channel never splits into two diverging copies.
- On mainnet the server never swaps an account's wallet for another: if a passkey answers with a different key (some phones do when used by QR code instead of on the phone itself), the wallet stays locked, its balance untouched, and the page asks to unlock the way the account was made.
- Unlocking asks only for the signed-in account's own passkeys, so a second account's passkey never opens its wallet here.
- A passkey without PRF cannot hold a mainnet wallet, so no mainnet account is made with one; on testnet such a device keeps a random key in that browser only and says so.

## Channel keys are backed up, encrypted

- A Fiber channel signs with its own keys, which fnn derives from a random seed and keeps only in the node's store, here the browser's IndexedDB.
  The passkey restores the node, but not those channel keys.
- As soon as a channel is ready, the wallet reads the channel's four keys from its store and encrypts them with AES-256-GCM.
  The encryption key is derived (HKDF-SHA-256) from the wallet's own node key, so only the user's passkey can open the backup; the channel id is bound in as associated data, so a backup cannot be swapped onto another channel.
- Proba stores only the ciphertext, once per channel.
  The keys never change during a channel's life, so a backup never goes stale, and restoring one can never replay an old channel state.
- If the browser's data is cleared, the user signs in, confirms, and Proba's hub force-closes the channel.
  Fiber holds a force-closed channel's balance on chain for one CKB epoch (about four hours), so neither side can publish an old state.
  Then the wallet decrypts its backup, checks the keys against their own derivation chain, and spends its side of the channel back to its own address; a new channel opens from it.
- The claim is verified before signing: the wallet only spends a cell whose settlement script names its own channel key and hashes to the cell's lock, and it pays only its own address.
- Recovery closes a channel, so it always needs the owner's confirmation: the same wallet may still be running on another device.
  It waits while a payment is in flight, and a builder's channel holding campaign budget is never closed this way.
- When the hub closes a channel by itself, for example because a laptop fell asleep with a payment on its way, nothing has to be confirmed: the wallet opens a new channel and claims the old balance the same way.
- Tested end to end on testnet: cleared site data, the same passkey, the force-close, and the claim of the tester's 264 CKB side to their own address [0xf8a48f8c…61df](https://testnet.explorer.nervos.org/transaction/0xf8a48f8c2b01f8ee884815018bafeacc455bfa2d94ad0e6c15d6f1e22cee61df) one epoch later.

## Money moves exactly once, and only when earned

- A builder's budget is locked as Fiber hold invoices: pending payments that stay in the builder's own channel and are settled only as testers are paid.
  Unused budget is cancelled and never leaves the builder.
- Every hold is settled or cancelled hours before its hold window ends, so a builder's money is never stuck.
- A payout is never sent twice: one payment hash per payout, a `get_payment` check before every send, and a timeout treated as "outcome unknown", never as a failure to retry blindly. fnn refuses a repeat send as a second guard.
- The hub fronts at most one tranche of a builder's budget before it settles, and reconciliation freezes all payouts if Fiber and the database ever disagree.
- On mainnet, Proba hands out no free money: a tester's wallet deposit is paid from their own approved earnings.
- The hub's RPC listens on 127.0.0.1 only; browsers reach it over a WebSocket peer connection, never over RPC.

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

## Evidence and privacy

- A payment step passes only with an invoice the app's own node signed; an unsigned invoice, one signed by another key, or one that names the app as a second payee is refused.
  So is a receipt from before the tester started the step.
- Each payout invoice is issued by the tester's own node and carries the evidence hash in its description, so the paid preimage proves which evidence was paid for.
- An answer Proba checks by itself has five tries, and each is taken before the answer is compared, so sending many at once does not help.
- The server re-checks evidence hashes and lengths, refuses evidence it has seen before, and keeps a hash-chained ledger anyone can verify from its export.
- Recordings and pictures are personal data: testers can delete their own once the step is decided, operators can delete one on request, and every file is deleted 30 days after its campaign closes. The evidence hash stays on the public report.
- The Google account a tester gives for a closed test is stored encrypted, apart from everything else, and read only for that tester and that campaign's builder: not for operators, the public report, the ledger or the agents' interface.
  It is deleted with the tester's place, or 30 days after the campaign closes, and one account cannot take two places of a campaign.
- Location, camera details and any other data hidden in a picture are removed in the tester's browser, and again on the server.
- An uploaded file is judged by its first bytes, never by its name or the type the browser claims: only video containers and PNG, JPEG or WebP pictures are kept, and they are served with a fixed type and `nosniff`.
- `ffprobe` and `ffmpeg` read recordings with a time limit, a memory limit and no network access or outside files, so a crafted file cannot make the server open anything else.
- The server reads a recording's length from its last packet instead of trusting what the browser says.
- Uploads stop before the disk is full: past a reserve new files are refused with a clear message, and an operator alert opens well before that. A tester can upload 3 GB a day and 5 files per proof, and anything over 4 MB comes in parts that are counted before they are written.
- No step may reward a rating, a review, a follow or a public install, or ask for a password, a seed phrase, a private key, a card number or an identity document; the policy checker reads every title, instruction, rule and proof on both client and server.
- Proba never opens a link a tester hands in; it checks the address and shows it to the reviewer, who opens it in a tab that is told nothing about where it came from.
- An app confirms a step only with a message signed (HMAC-SHA256) by its campaign's own key, over the exact bytes sent and the time.
  A message older than five minutes is refused, a repeated one changes nothing, and one tester is never confirmed twice for the same go at a step.
- That key is random, one per campaign, stored encrypted, and shown only to the campaign's builder: not to Proba's operators, testers or the agents' interface.
  Replacing it ends the old one at once.
- A builder's list of accepted answers or single-use codes is never sent to a tester's page, and five wrong answers end the try.

## Reminders

- Notifications are off until somebody turns them on in their browser, and signing out turns them off there.
- The message is encrypted to a key only that browser has, so the push service (Google, Mozilla, Microsoft or Apple) sees when a message goes out, not what it says.
- The browser names the address messages go to, so the server accepts only the addresses of those push services: nobody can use it to call another server.
- A message says what waits and opens a page of Proba. It never holds a code, a key, an answer or a link to another site.

## Abuse limits

- Free testnet top-ups: one per account, a daily limit per address (5 for testers, 2 for builders) and a network-wide hourly cap.
- The API trusts forwarded addresses only through a configured number of proxy hops whose nearest hop is local, so per-address limits see the real client.
- One tester holds at most 3 running steps over all campaigns, and a step started 3 times without a hand-in waits until those tries are a day old, so nobody reserves a campaign's budget without working.
- A place without any work for a day goes to the next tester of a full campaign.
- One browser brings at most 3 accounts to a campaign on testnet and 1 on mainnet, and an account counts for every browser it was used in.
  Proba knows a browser by a random cookie that scripts cannot read and other sites never get; the server keeps only its hash, and deletes it when the browser has not been seen for 400 days.
- Builders see hints that two testers share a browser or a network, never the address or the cookie. Addresses noted at joining are deleted 30 days after the campaign closes.
- What a tester wants to hear about is one row of filters per account, seen by nobody else and gone when they press Stop.
- Text from testers is made harmless before it goes into a GitHub issue: it notifies nobody, refers to no other issue and shows every address in full.
- The builder's own accounts are counted too: the public report says how many testers used a browser the builder signed in from, and steps from such campaigns do not count towards a tester's record, which is also what a builder's minimum is checked against.
- A builder can stop taking new steps from a tester, in all of their campaigns. Work already handed in is still decided and paid.
- Anybody can report a campaign, signed in or not. One open report counts per account or address, and a visitor's address is kept only as a hash, for 30 days.
- Operators can take a campaign off the public list or close it, always with a written reason its builder reads, and each decision is in the campaign's ledger. Closing never takes money from a tester or a builder: work handed in is decided and paid, and the rest of the budget returns.
- A tag cannot name what a step may not ask for, such as a rating or a follow, and a tag taken out of use stays out for later campaigns.
- A running campaign shared by link only is not named anywhere in public: not on the list, in the live numbers or to agents.
- Lab mode, which relaxes limits for local tests, refuses to start unless the site's origin is a loopback address.
