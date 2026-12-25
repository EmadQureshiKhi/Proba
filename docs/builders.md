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
You can add a note that only the tester reads, for example what was missing.
The money for the step stays set aside for a day, so an appeal can always be paid; after that it goes back into the campaign.
An appeal nobody decides in 48 hours is paid.

A campaign from scratch runs up to 7 days.
Your review time and one more day come on top, and all of it has to fit in the 8 days a budget hold can last, so a longer review leaves fewer days.
A step done once a day needs the real clock: on the demo clock a day is over in 24 seconds.

## Kinds of proof

| Proof | What the tester does | What Proba checks by itself |
| --- | --- | --- |
| Screen recording | Records in the page or uploads a file, 5 seconds to 10 minutes, with or without their voice | Length, and that nobody handed in the same file before |
| Screenshots or photos | Adds 1 to 6 pictures, with their code visible | That it is a real picture nobody handed in before; you look at each one, and a picture that looks like another tester's is pointed out |
| Written answer | Types a sentence, a number, an email address, or a text in a pattern you set (`AAA-9999`) | The form of the answer |
| One of your answers | Types the word or number your app shows | That it is on your list |
| A single-use code | Types the code your app gave them | That it is on your list and unused; each works once |
| Link | Pastes a web address, on a site you name if you like | The form and the site; Proba never opens the link, you do |
| Your app confirms it | Nothing: they do the step in your app | A signed message from your server, with the tester's code |
| Payment in the app | Pays an invoice from your app's own Fiber node | That your node signed the invoice, that it was paid, the amount, and the tester's code |

### What happens to files

- Recordings can be MP4, MOV or WebM, up to 250 MB. Pictures can be PNG, JPEG or WebP, up to 15 MB each.
- Proba reads the real length of every recording. One that is too short or too long is refused before the tester submits.
- An iPhone's recording often does not play in other browsers, so Proba makes a copy that does. The original stays, its hash is the evidence, and you can download it.
- Location and camera details are removed from pictures before they leave the tester's device.
- A broken upload goes on from where it stopped.
- Only you, the tester and Proba's operator can open the files. They are deleted 30 days after the campaign closes, and a tester can delete theirs as soon as the step is decided.

"Proba alone" is offered when a proof can only come from doing the step: your app's confirmation, a payment that carries the tester's code, or single-use codes.
Your list of answers and codes is never shown to testers, and five wrong answers end that try.

## The one-time code

Every time a tester starts a step they get a code of 6 letters and digits.
Proba opens your app with it at the end of the address:

```
https://your-app.example/play?proba=K7MPQ4
```

- In a recording, the tester shows the code first, so a reviewer knows the recording is theirs and new.
- In a screenshot, the tester keeps the code beside your app, or writes it on the picture with their phone's markup tool.
  You can turn this off for a picture that already shows something personal, such as their account name in your app.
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

## Your app confirms it

Your app knows best whether somebody reached level 3, finished the tutorial or bought a minute from their balance.
With this proof your server says so in one signed message, and the tester has nothing to hand in.
If it is the step's only proof and Proba checks it alone, the step is approved the moment the message arrives, even if the tester closed Proba long ago.
Their wallet then collects the pay the next time they open Proba.

1. In the step, pick **Your app confirms it** and give the event a name, such as `level_3`.
   Each event name is used by one step of the campaign.
2. Lock the budget, then open **Connect your app**.
   Make the key there and save it on your server as `PROBA_APP_KEY`.
3. Keep the tester's code from `?proba=CODE` with their session or account.
4. When they have done it, send the message from your server.
   The page has code to copy for Node.js, Python and the terminal, and [examples/partner-app](../examples/partner-app/README.md) is a small app that does all of this.
5. Open your app from the page with the test code `TEST00` and do each step once.
   The page shows every message as it arrives, and publishing opens when each event has been tested.

### The message

```
POST https://proba.fyi/api/app/confirm/<campaign id>
content-type: application/json
proba-signature: t=<unix time in seconds>,v1=<signature>

{"code":"K7MPQ4","event":"level_3","note":"Reached level 3 in 4 minutes"}
```

- The signature is the HMAC-SHA256, in hex, of the time, a dot and the exact body, with your campaign's key.
- `note` is optional, up to 200 characters, and is shown to you beside the step in your review queue.
- A message is good for 5 minutes, so sign it when you send it and keep your server's clock right.
- Testnet and mainnet have their own addresses and keys.

| Answer | Meaning |
| --- | --- |
| 200 `confirmed` | Counted |
| 200 `already_confirmed` | It was counted before; sending twice is safe and pays once |
| 200 `early` | The tester has not started this step yet; it counts the moment they do |
| 200 `late` | Their time had run out; it counts when they start the step again |
| 200 `test_received` | The test code arrived, signed right |
| 400 `bad_body` | The body is not the JSON above; the message says what is wrong |
| 401 `signature_missing`, `signature_unreadable`, `signature_wrong`, `signature_old` | Not signed right; the message says how |
| 404 `unknown_campaign`, `unknown_code` | No such campaign, or no tester of it has this code |
| 409 `unknown_event` | No step waits for this event; the message lists the ones that do |
| 409 `not_started` | The step can be done more than once, and this code belongs to another step; the tester opens your app from the step itself |
| 409 `day_over` | The step is done once a day and the day of this code is over; the next day has its own code |
| 409 `campaign_over` | The campaign has ended |
| 429 | More than 300 messages in a minute |

Try again only after a 429, a 5xx or no answer, waiting a little longer each time.
Any other answer stays the same until you change something.

### Keep the key safe

Whoever has the key can confirm steps and spend the campaign's budget.
Keep it on your server: never in a web page, a mobile app or your repository.
If it leaks, **Replace it** makes a new one and the old one stops at once.

An app without a server cannot keep a key.
Use a payment, single-use codes, or a recording there instead.

## An app with its own Fiber node

Give the campaign your node's public key.
The editor asks Fiber's public graph about it and tells you if testers' wallets cannot reach it; a public channel, or a channel to Proba's hub, fixes that.

Your app has to show the tester the full invoice, and the preimage after a payment made inside the app.
The tester pastes the invoice into Proba and pays it from their Proba wallet, or pastes the preimage of a payment they already made.

## A Google Play closed test

Google asks a personal developer account created after 13 November 2023 for a closed test with at least 12 testers who stay opted in for 14 days in a row, before the app can go to production.
The **Play 12-tester pass** runs that test: 14 testers by default, so that two can drop out, each paid for joining and for every day they open the app, with a bonus for coming all 14 days.

1. In Play Console make a closed test, not an internal one, and publish it.
   Under Testing, Closed testing, your track, Testers, make an email list and copy the web link.
2. Pick the template and paste that link as **Your closed test's web link**.
   It starts with `https://play.google.com/apps/testing/`; the form recognises a store page and offers the right link for the same app.
3. Lock the budget and publish. One tester costs $2.68 for the whole run at the template's prices.
4. Testers who join give the Google account their Android phone uses.
   You find the addresses under **Google Play test**: copy the new ones into your email list in Play Console, then press **I added these testers**.
   If you upload a file instead, take **Whole list as a file**, because an upload replaces the addresses that are there.
5. Each tester opens the test's link, taps "Become a tester", installs the app and hands in two pictures of it.
   From then on they open the app once a day and hand in a screenshot and a line about what they did.
6. **Days to approve** shows a day's screenshots side by side, so you can approve them together.
   What you do not decide is approved after 24 hours.

New testers can join for 28 days, and everybody who joined in time finishes their own 14 days, however late that is.

### When somebody leaves

Google counts days in a row, so a tester who leaves has to be replaced by somebody who starts at day one.

- A place without a Google account is free again after a day.
- Somebody you added has two days to join the test.
  A first step they have started by then keeps the place until its time is over.
- A tester who hands in nothing for three days can lose the place to somebody new, and cannot pick the run up again.
- While it is your turn to add somebody, their place is safe.
- A report that your app isn't working keeps the place until you answer it, and gives the tester three days from then.
- If you refuse somebody's first step, their place is free again as soon as they can no longer appeal.

A new tester is taken only when your budget pays for their whole run on top of everybody else's.
When it does not, the page says how much is missing, and **Lock what is missing** adds exactly that.

### The budget lasts longer than a hold

Fiber holds money for 8 days at most, and a run takes 14.
When a hold runs out during a Play run, Proba collects as much as your testers can still earn, so nobody's days go unpaid.
What nobody earned comes back to your wallet when the campaign closes.
Should the budget ever fall short of what the testers in the test can still earn, for example because you let a blocked tester back in, the campaign's page says so and how much to lock.

### When 12 testers have their 14 days

The page shows the day you can apply for production if nobody leaves, and Play Console has the last word on the count.
Google then asks how you found your testers, what they did, and what you changed because of them.
**Copy the facts** gives you the numbers, and **Findings** has what testers wrote each day.
Apply first and close the campaign afterwards: testers stay in the test until it closes.

On the demo clock the same template is a rehearsal: a day takes 24 seconds, and each open is confirmed in demo mode instead of with a screenshot.

## Who can find and join it

A new campaign is **Listed**: any tester can find it under **Find campaigns**, without an approval from Proba.
**Link only** keeps it off every list, so only people you send the link to know about it.
You can change this in the editor and on the campaign's page at any time, also with the budget locked; testers who joined keep their place.

A listed campaign is shown while a new tester could join and be paid: it is live, not paused, has a place free and has money for a step.
When a place opens or you add a tranche, it is back by itself.

Testers filter by proof, device, pay, category, tag and what their record lets them join, and search in titles, step names and tags.
A campaign has up to 5 tags of 2 to 24 characters.
Pick from the suggestions or write your own: "nervos", "Ckb" and "CKB" are one tag, and Proba's operators merge two spellings of the same thing.

A tester can press **Tell me about new ones** with any filters set.
Their browser then says when a campaign opens that matches, once per campaign and at most every four hours, so a clear title and the right tags reach people who are not on the page.

### Ask for a record

**Who can join** is open to everybody, or to testers with at least 1, 3, 5, 10 or 25 approved steps on Proba.
The campaign's page says so before anybody signs in, and a tester who has fewer reads how many they have and where to get more.
You can change it at any time, also with the budget locked: it counts for new testers only, and whoever joined before keeps their place and can come back.
Testers see their own record on their overview, with the same numbers you see next to their work.
Steps from a campaign whose builder shares a browser with the tester do not count, and each step of Proba's own practice campaigns counts once.
New testers cannot join a campaign that asks for a record, so it can take longer to fill.

Anybody can report a campaign from its page.
An operator who finds something wrong can take it off the list, and you read why on its page; its link still works, and once you change the campaign they look again.
A campaign that harms testers is closed, with the reason shown to everybody: work already handed in is still decided and paid, and the unused budget returns to you.

## While your campaign runs

### Pause it

Open the menu beside **Review queue** and press **Pause campaign** when your app is down or you need time.
Nobody can join or start a step, and testers read your note at once.

- A step somebody had started stands still, and goes on with the time it had left, at least 30 minutes.
- Testers can still hand in what they have.
- Steps in your review queue keep their time: one you do not decide is approved and paid, paused or not.
- The end of the campaign moves by the length of the pause, as far as your locked budget lasts.
- After 3 days on pause the campaign ends by itself and what is left comes back to you.

### When testers say your app isn't working

Every step has "The app isn't working?" for its testers.
What they write is on your campaign's page within a second.
Pause if you need to, and press **It works again** when it does: everybody who reported it reads your answer on their step.

### Work that comes late

A tester whose time ran out can hand in finished work for 24 more hours, if there is still budget for it.
You always look at late work yourself, also on a step Proba normally checks alone, and it pays the same.
If you do not decide in time it is approved, like every other step.
A step done once a day takes no late work.

### What testers found

**Findings** collects on one page what is spread over the submissions: every bug with its steps and how often another tester reproduced it, written answers under their question, and notes.
Search it, or show one kind, one step or only what is not decided yet.
Rejected work is left out, and so are checked answers, codes and account names.

While you watch a recording in the review queue, write what happens under it and press **Mark**: the moment is kept with its second.
Testers never see marked moments.
Under Findings each one opens the recording where you marked it, and your words stay after the recording is deleted.

**GitHub issue** opens GitHub's own form in your repository with the text filled in.
You name the repository once, read the issue and send it yourself; Proba has no access to your account.
Mentions, issue numbers and hidden links in a tester's text do nothing there, and testers appear by their pseudonym.
**Copy all** and **Markdown file** give you everything shown, for any other tracker.

### Places

Your campaign has as many places as you chose.
A tester who does nothing for a day keeps no place from others: when the campaign is full, the next tester takes the place that was unused longest.
A step in progress, a report that your app isn't working, a pause and anything handed in all keep the place.
Somebody who lost their place can take one again while there is one.
A [Google Play closed test](#when-somebody-leaves) has its own times for this.

One tester has at most 3 steps in progress at a time, over all campaigns.
A step started 3 times without being handed in opens for that tester again once those tries are a day old, or as soon as you answer their report that the app isn't working.
A step done once a day has its own tries each day.

### Your testers

**Testers** lists everybody who joined: what they handed in, what was approved and paid, and how their steps went in all campaigns.
The same facts stand next to their work in the review queue.
Three things are pointed out, because they can mean one person with several accounts:

- they share a browser with another tester of the campaign;
- they joined from the same network as another tester;
- you have signed in from their browser yourself. The public report counts these, without saying who.

Families and offices share computers and networks, so look at the work before you decide.
One browser can bring 3 accounts to a campaign on testnet and 1 on mainnet; an account counts for every browser it was used in.

**Block tester** in the menu of a row stops somebody from joining your campaigns and from starting new steps in them, also with another account in the same browser.
It never touches pay: what they handed in still waits for your decision, and a step in progress and daily steps they began can be finished.
Their place is free for the next tester as soon as nothing of theirs is open.
Your note about it is for you alone. You can unblock them at any time.

### The end

A campaign ends by itself on the day shown at the top of its page.
Steps in progress get up to two more hours, everything handed in is still decided, and the unused budget goes back to your wallet.
If you rejected a step on the last day, the campaign waits until its tester can no longer appeal, a day at most.
A Play 12-tester pass takes no new testers after that day, and ends once everybody in it has finished their 14 days.
A campaign on the demo clock stays open until you close it.

### Reminders

Turn on notifications under **Settings**, or where a campaign offers them.
Proba then tells you when a step waits for your decision, when its time is nearly over, when testers report your app, when your wallet is needed, and when the campaign is about to end.
In a Play closed test it also says when a tester waits to be added, when somebody stopped coming, and when 12 testers have their 14 days.
They come through your browser, also with Proba closed, in Chrome, Edge, Firefox and Safari on a computer and in Chrome on Android.
News of the same kind about one campaign comes at most every half hour.

## What no step may ask

Proba refuses these on both your screen and the server:

- a reward for a rating, a review, a follow, a like or a public install;
- a password, a seed phrase, a private key, a card number or an identity document.
