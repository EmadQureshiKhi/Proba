# Building a campaign

How to write steps of your own, choose what testers hand in, and connect your app to Proba.
The built-in steps (first run, think-aloud, bug report, payment, daily open) are the same model with the choices already made.

## A step of your own

Pick **Start from scratch**, or **Custom step** under "Add a step" in any campaign.
"Change the proof or who checks it" turns a built-in step into one of your own, with everything it already had.

| You decide | Range |
| --- | --- |
| Title, instructions, and what counts as done | Your words; testers read all three before they start, and the last one decides an approval |
| What testers hand in | 1 to 3 proofs, all required |
| Who checks it | You, Proba and then you, or Proba alone |
| Your time to review | 12 to 72 hours; a step you do not decide in time is approved and paid |
| The tester's time to finish | 30 minutes to 24 hours; the pay stays reserved that long |
| Device | Any, phones only, or desktop only |
| Pay and times per tester | $0.01 to $100 per approved step, once or several times, or once a day |

A rejection always carries a reason, and the tester can appeal it once to Proba's operator.
An appeal nobody decides in 48 hours is paid.

A campaign from scratch runs up to 7 days.
Your review time and the 48 hours for an appeal come on top, and all of it has to fit in the 8 days a budget hold can last, so a longer review leaves fewer days.

## Kinds of proof

| Proof | What the tester does | What Proba checks by itself |
| --- | --- | --- |
| Screen recording | Records in the page or uploads a file, 5 seconds to 10 minutes, with or without their voice | Length, and that nobody handed in the same file before |
| Written answer | Types a sentence, a number, an email address, or a text in a pattern you set (`AAA-9999`) | The form of the answer |
| One of your answers | Types the word or number your app shows | That it is on your list |
| A single-use code | Types the code your app gave them | That it is on your list and unused; each works once |
| Link | Pastes a web address, on a site you name if you like | The form and the site; Proba never opens the link, you do |
| Payment in the app | Pays an invoice from your app's own Fiber node | That your node signed the invoice, that it was paid, the amount, and the tester's code |

"Proba alone" is offered when a proof can only come from doing the step: a payment that carries the tester's code, or single-use codes.
Your list of answers and codes is never shown to testers, and five wrong answers end that try.

## The one-time code

Every time a tester starts a step they get a code of 6 letters and digits.
Proba opens your app with it at the end of the address:

```
https://your-app.example/play?proba=K7MPQ4
```

- In a recording, the tester shows the code first, so a reviewer knows the recording is theirs and new.
- In a payment, your app puts the code in the description of the invoice it creates.
  That ties the payment to one tester, and Proba can approve the step with nobody looking.

```js
const code = new URLSearchParams(location.search).get("proba") ?? "";
// When you create the invoice on your Fiber node:
const description = code ? `One play, ${code}` : "One play";
```

Keep the code while the tester moves between pages, for example in `sessionStorage`.
Capital and small letters count as the same.

If your app cannot do this yet, turn off "Your app writes the tester's code into its invoice".
A payment then cannot be tied to one tester by itself, so you review each one.

## An app with its own Fiber node

Give the campaign your node's public key.
The editor asks Fiber's public graph about it and tells you if testers' wallets cannot reach it; a public channel, or a channel to Proba's hub, fixes that.

Your app has to show the tester the full invoice, and the preimage after a payment made inside the app.
The tester pastes the invoice into Proba and pays it from their Proba wallet, or pastes the preimage of a payment they already made.

## What no step may ask

Proba refuses these on both your screen and the server:

- a reward for a rating, a review, a follow, a like or a public install;
- a password, a seed phrase, a private key, a card number or an identity document.
