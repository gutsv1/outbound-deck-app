# AI reply drafts: script for the narrated QA video

A shot-by-shot script for a video of about four minutes. It is recorded on the local demo instance, which runs only on this machine (127.0.0.1) with fictional leads on `.example` addresses and invented prices. No email is sent and no real service is called.

**The drafting agent in the recording is a local stand-in.** A small script answers each request after about 25 seconds with a prepared draft. The real JetHatch agent is not involved, because the live test is still waiting on the API key. The narration says this once, in shot 11.

## How to record

```bash
bash scripts/aidraft-demo.sh start                 # about one minute; prints the address and the sign-in
node e2e/playwright/aidraft-demo.walkthrough.mjs --out=/tmp/aidraft-video
bash scripts/aidraft-demo.sh stop
```

- Both scripts need Node 22 and Linux. `bash scripts/aidraft-demo.sh run` stays in the foreground instead of starting in the background.
- The walkthrough resets the data first, so every take starts the same way: switch OFF, empty knowledge base, twelve leads.
- It writes `walkthrough.webm` (1440x900), one PNG per shot, and `shots.json` with the start and end second of every shot. It checks the text on screen in every shot and stops with an error code if one is missing.
- `--speed=0.5` makes a quick check run. Use the default speed for the recording.
- To look around by hand: open http://127.0.0.1:8791 and sign in as shown by `bash scripts/aidraft-demo.sh login`. Admin: Jasper Avery (`jasper@example.test`). Team Member: Riley Chen (`riley@example.test`). There is no password; the session is a cookie that only works on this local instance.
- A new reply by hand: `bash scripts/aidraft-demo.sh reply pricing` (also `demo-request`, `refused`, `no-answer`, `not-interested`), then click Apply on the Lead Dashboard.
- The narrated file is built from the take by reading each shot's narration with `espeak-ng` (rate fitted to the shot's own window) and laying it under the recording with `ffmpeg`, along with a burned-in caption naming the shot, so the video also reads correctly muted. The final take is 5 m 32 s and 10 MB.
- The two waits for a draft (shots 11 and 14) are left at real speed: they are the honest duration of a draft, and the stand-in agent answers in 25 s rather than the real agent's one to three minutes.
- Recordings and screenshots are not committed to the repository.

## Shots

Shot ids are the ids in `shots.json` and in the screenshot names.

### Part 1. Setting it up (AI Responder, Admin only)

| Shot | On screen | Narration |
|------|-----------|-----------|
| 01-first-run | Jasper, an Admin, opens **AI Responder**. The switch reads "AI reply drafts are OFF". The knowledge base is empty. | "This is AI Responder, a new page for Admins. It ships switched off, and until someone turns it on, nothing is drafted." |
| 02-add-entry | Click **+ Add entry**. Type a title, pick the category FAQ, type two sentences, click **Save entry**. The entry appears in the list. | "The knowledge base is what the AI is allowed to say. You write an entry in plain language, the way you would brief a new SDR, and save it." |
| 03-knowledge-base | The filled knowledge base: eleven entries for pricing, the offer, objections, tone and things never to say. One ended promotion is marked Off. | "Here is a filled knowledge base. Each entry has a category and applies to one workspace or to all of them. An entry that is switched off is kept, but not used." |
| 04-edit-entry | Click **Westpeak pricing**. Add a sentence at the end. Click **Save entry**. | "Click an entry to change it. The change applies to the next draft. Drafts that already exist are not rewritten." |
| 05-reply-types | Tick **Follow-up Requested**. Hover **Not Interested**, which cannot be ticked. Click **Save settings**. | "Next, choose which kinds of reply get a draft, and for which workspaces. Not interested, do not contact and automatic replies can never be chosen." |
| 06-switch-on | Click the switch. A dialog asks "Turn AI reply drafts on?". Click **Turn drafts on**. The page reads "AI reply drafts are ON" with Jasper's name and the time. | "Turning it on asks for confirmation, and the page records who turned it on and when. One click turns it off again." |

### Part 2. Using a draft (Lead Dashboard)

| Shot | On screen | Narration |
|------|-----------|-----------|
| 07-lead-dashboard | Open **Lead Dashboard**. Point at the new **AI Draft** column and at a "Draft ready" badge. | "On the Lead Dashboard there is one new column, AI Draft. It shows where each reply stands." |
| 08-draft-filter | Use the new filter: **Draft ready**, then **Failed or refused**, then **No draft**, then back to all. | "A new filter narrows the list to drafts that are ready, drafts that need attention, or replies without a draft." |
| 09-open-ready-draft | Open Maya's reply. The draft is already in the reply box. Above it: "Knowledge base used" with two entries. The whole draft is readable without scrolling. | "Open a reply with a ready draft. The text is already in the reply box, and above it you see which knowledge base entries it relied on." |
| 10-edit-and-send | Type a P.S. at the end. Click **Send**. Close the conversation. The row reads "Draft sent · edited". | "Edit it like any reply. Nothing is sent until a person clicks Send. Afterwards the row shows that the draft was sent, and that it was edited first." |
| 11-new-reply | A new pricing reply arrives. Click **Apply**. The new row reads "Queued", then "Drafting…", then "Draft ready", without reloading the page. | "Now a new reply comes in. It is queued, then the agent writes, and then the draft is ready. In this recording the drafting agent is a local stand-in for the JetHatch agent, because the live test is waiting on the API key. With the real agent this takes one to three minutes." |
| 12-open-new-draft | Open the new row. The draft answers the pricing question and names the entries it used. | "The new draft answers the question with the price from the knowledge base, and nothing else." |
| 13-refused-draft | Open Omar's reply, marked "Refused by guard". A red bar gives the reason. The refused text is struck through. The reply box is empty. | "Every draft goes through the same reply guard as a reply written by hand. This draft promised a calendar invite when no meeting is booked, so it was refused. The reason is shown, and the text is not placed in the reply box." |
| 14-redraft | Click **Redraft**. The bar reads "Queued", then "Drafting…". A new draft arrives in the reply box and offers the booking link. | "Redraft asks for a new draft and passes the guard's reason to the agent. The second draft offers the booking link instead." |
| 15-failed-draft | Open Greta's reply, marked "Draft failed". The bar gives the reason, says "Nothing was sent to the lead", and offers **Try again**. | "When the knowledge base does not cover the question, the agent says so instead of guessing. Nothing was sent to the lead. You can add the missing entry and try again, or write the reply yourself." |
| 16-no-draft | Filter **No draft**. The not interested and do not contact rows show a dash. | "Replies that say no thanks, or ask not to be contacted, never get a draft." |

### Part 3. Who sees it, and the close

| Shot | On screen | Narration |
|------|-----------|-----------|
| 17-team-member | Riley, a Team Member, is signed in. There is no AI Responder item in the menu, and opening the address directly is refused. | "Only Admins and Super Admins see AI Responder. A Team Member does not." |
| 18-close | Back as Jasper on AI Responder, pointer on the switch. | "To sum up: the AI only drafts. A person reads, edits and clicks Send, every time. And the feature ships switched off, until an Admin turns it on." |

## What is seeded

- Knowledge base (ten entries, all invented): Westpeak pricing, the offer, two objections, tone of voice, do not say, PelicanIQ pricing, an Inlume offer, booking a demo, and one ended promotion that is Off. The walkthrough starts with none of them (`--empty-start`), adds one by hand, and loads the ten between shots 02 and 03.
- Lead Dashboard (twelve rows in Westpeak, PelicanIQ and Inlume): draft ready (2), drafting, queued, refused, failed because the knowledge base does not cover the question, failed because no answer came back, draft sent, draft sent after editing, and three rows without a draft (follow-up, not interested, do not contact).
- The seeded "Drafting…" row turns into "Draft failed" about 14 minutes after a start or reset, as it would with a real agent that never answers. Run `bash scripts/aidraft-demo.sh reset` before a take that is not made with the walkthrough script.

## What the stand-in agent does

It reads the request the Worker sends, waits about 25 seconds, and posts a prepared answer back, picked by the words in the prospect's message: a pricing answer, a demo answer with the booking link, an Inlume answer, or a general one. A message that asks for a "calendar invite" gets a draft that promises one, which the reply guard refuses; the Redraft after that refusal gets the booking-link answer. A sender whose address contains `no-answer` gets no answer at all. The texts are in `scripts/aidseed/demo-drafts.mjs`.

## Known limits of the recording

- A new reply shows up in the list after **Apply** or a page refresh. Only the draft status of rows already on screen updates by itself, every 20 seconds.
- A not interested reply that arrives new is stored as skipped and is not listed on the Lead Dashboard at all, so shot 16 shows the seeded rows.
- The Pipedrive column reads "Not configured" on every row: the demo instance has no Pipedrive.
