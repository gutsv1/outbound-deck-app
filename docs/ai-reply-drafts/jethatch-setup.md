# JetHatch setup for AI reply drafts

> **The live path is untested.** JetHatch is a placeholder for your agent
> platform, and no real card has ever been made. Everything in sections 2 to 4
> needs an API key. What is tested today is the Outbound Deck side against local stubs
> (section 5).

Ship state: the master switch is **OFF** (`ai_responder.enabled = 'off'`,
seeded by migration 0061). An Admin or Super Admin turns it on in the
**AI Responder** page (`/ai-responder`). No deploy is needed for that.

## Summary

- You need: a JetHatch API key that can create cards, and the name of
  the JetHatch org the drafts board should live in.
- Do sections 2 to 4 on a separate test deployment. It takes about an hour.
- One open question is answered by that test: does a new card start on its
  own, or does someone have to move it out of backlog? If it does not start on
  its own, a small follow-up change is needed before launch.
- Nothing is ever sent to a lead by this feature. A person clicks Send.
- To stop it at any time: turn the switch OFF in the AI Responder page.

## 1. What you need

1. A JetHatch API key that can **create cards** on the drafts board
   (`POST /boards/{id}/cards`). The key the Agents page uses
   (`JETHATCH_API_KEY`) works if it has that scope. Keys can carry
   scopes; the public OpenAPI document does not list the scope names.
2. Which JetHatch org the board and the drafting agent belong to.
3. Which workspaces draft at launch. The Adam lanes still
   answer the same replies, so this is a deliberate choice, not a default.

Never paste a key into a document, a card, a chat or a commit.

## 2. Create the board, the agent and the skill

1. Create a board named **SDR Reply Drafts** in the chosen org. Keep the
   default execution mode (`queue`). Note its id: this is `AIDRAFT_BOARD_ID`.
2. Create the drafting agent and add it to that board. Note its id: this is
   `AIDRAFT_AGENT_ID`. Every card is created with `owner: "agent"` and
   `assignee_agent_id` set to this id.
3. Create a skill from the block "Skill prompt" in
   [drafting-agent-skill.md](drafting-agent-skill.md), unchanged, and attach it
   to the agent.
4. Generate the callback token and store it as the agent's secret named
   `AIDRAFT_INGEST_TOKEN`:

   ```bash
   openssl rand -hex 32     # 64 characters; copy it, do not save it to a file
   ```

5. Give the agent nothing else: no Instantly key, no Pipedrive token, no
   `OUTBOUND_DECK_INGEST_TOKEN`.

> **`AIDRAFT_INGEST_TOKEN` and `OUTBOUND_DECK_INGEST_TOKEN` MUST be different
> values.** `OUTBOUND_DECK_INGEST_TOKEN` authorises `/api/ingest/send-reply`, which
> sends real email. `AIDRAFT_INGEST_TOKEN` authorises `/api/ingest/ai-draft`
> only. If the two secrets hold the same value, the drafting agent can send
> email to leads. The Worker does **not** check this for you (only the local
> E2E script refuses equal values). Always generate a fresh token; never reuse
> or copy the other one.

## 3. Worker settings

| Name | Kind | Value |
|------|------|-------|
| `JETHATCH_API_KEY` | secret (existing) | The key from section 1 |
| `AIDRAFT_INGEST_TOKEN` | secret (new) | The token from section 2, same value as on the agent |
| `AIDRAFT_BOARD_ID` | var in `wrangler.toml` | Board id from section 2 |
| `AIDRAFT_AGENT_ID` | var in `wrangler.toml` | Agent id from section 2 |
| `APP_BASE_URL` | var (existing) | Already set. The callback url on each card is built from it |

```bash
npx wrangler secret put JETHATCH_API_KEY        # paste at the prompt
npx wrangler secret put AIDRAFT_INGEST_TOKEN    # paste at the prompt
```

The two ids are not secrets. They are `[vars]` in `wrangler.toml` (both `""`
today), so changing them is a commit and a deploy. While any of the four is
blank the feature is unconfigured: no card is created and the switch
cannot be turned on (`jethatch_unconfigured`). While the token is blank the
callback answers 403.

Do not set `JETHATCH_API_BASE` in production. It is the stub override.

Rotating `AIDRAFT_INGEST_TOKEN`: the per-draft token on each card is derived
from it. Rotate with the switch OFF and no draft queued or drafting, and set
the new value on the Worker and on the agent together.

## 4. The live card test (on a test deployment, never production first)

`wrangler.toml` has no test environment. Use a separate Worker and D1
database for this test, with migration 0061 applied, the settings of section 3
and its own `APP_BASE_URL`.

Steps:

1. Sign in as an admin, open `/ai-responder`, add **one** knowledge base entry.
2. Tick **one** workspace and turn the switch ON (it asks for confirmation).
3. Post **one** test reply for that workspace to `/api/ingest/reply-sla`, the
   way the listener does. Use a test address you own as the lead.
4. Wait up to two minutes (the card is made by the minute cron).

Check, in this order, and write down each answer:

| # | Check | Expected |
|---|-------|----------|
| a | The key can create cards | Exactly **one** card on the board, titled `Reply draft · <email> · LR-<id> a1` |
| b | The card starts on its own (GAP-2) | The agent picks it up without anyone moving it out of `backlog` |
| c | The callback arrives | Worker log shows the `POST /api/ingest/ai-draft`; answer is 200 |
| d | The row updates | The Lead Dashboard row shows **Draft ready**, the draft is in the reply box |
| e | The card is closed (GAP-12) | The agent marked its card done or archived it |
| f | Shape of `GET /boards/{id}/cards` | `{ data: [...] }` or a bare array; does it accept `limit`; is it paged |

What to do with the answers:

- **a fails** with `jethatch_key_rejected` (401/403): the key cannot create
  cards. Ask for one that can. `jethatch_board_not_found` (404): wrong board
  id or wrong org. `jethatch_card_invalid` (422): stop and read the response.
  The row shows the failure and its reason; the connection line on
  `/ai-responder` shows the last error.
- **b fails** (the card stays in `backlog`): **stop. Do not launch.** Build
  `startBoardCard()` in `src/jethatch.ts` as a follow-up
  (`PATCH /boards/{id}/cards/{card_id}`). It is a third write function and
  must meet the same four gates as the others (listed at the top of that file) and
  extend the AID-U-073 source scan. Until then every draft ends as
  "timed out" after 15 minutes.
- **e fails**: cards pile up. That matters because of the known limit below.
- **f**: `listBoardCards()` accepts both shapes today, asks for `limit=100`
  and sends the `next_cursor` of a page back as `cursor`. The public OpenAPI
  document lists no `limit` or cursor for this route. Note the order of the
  list, whether `limit` is honoured and the name of the cursor parameter. If
  the real route differs, fix the client before launch.

**Known limit.** When a card create times out, Outbound Deck looks for the card by
its `LR-<id> a<n>` title before trying again. That lookup pages through the
board (`next_cursor`, at most 20 pages of 100) and never creates a second card
on a guess: when the list cannot be read to its end (more than 2,000 cards, a
full page without a cursor, or a cursor the API ignores) the card counts as
unknown, no card is created on that try, and after three tries the draft ends
as failed (`jethatch_unavailable`) for a person to Redraft. Not checked against
the real API (check f). Keeping the board small (check e) keeps the lookup
short.

Also confirm by hand that a second callback for the same draft answers
`duplicate: true`, and that the agent did not post again after its first
answer.

Write the outcome of checks a, b, e and f at the top of this file, with the
date. Then turn the switch OFF on the test deployment.

## 5. Testing today, without a key

Everything runs on 127.0.0.1 against stubs. No real service is called.

```bash
cd <repo>
npm run test:e2e:ui -- -g AID-E2E      # Playwright; needs Node 22
```

- `scripts/jethatch-dev-stub.py` plays JetHatch: it accepts
  `POST` and `GET /boards/{id}/cards`, lists what it received on `GET /_cards`,
  and can fail the card create on demand (`/_knobs?fail_cards=401|404|422|429|500|503|drop|ok`; `drop` stores the card and loses the answer). Its card list is paged (`limit`, `cursor`), oldest first.
  With `--auto-draft=<seconds> --callback-token=<token>` it also plays the
  drafting agent: it reads `draft_id`, `draft_token`, the callback line and the
  knowledge base ids from the card and posts a draft to the callback. It only calls loopback hosts.
- `scripts/instantly-dev-stub.py` serves the thread read.
- `scripts/seed-aidrafts.mjs` seeds fictional leads in every draft state.
- A local instance for a person to click through:

  ```bash
  E2E_SERVE=1 E2E_AUTO_DRAFT=3 E2E_AID_SEED_ARGS="--on" bash e2e/playwright/run.sh
  ```

  App on port 8787, ready when the output says `== serving`. The tokens in
  that instance are fake literals from `run.sh`.
- Unit and route tests (one file at a time):
  `npx vitest run src/__tests__/aidraft.drain.test.ts` and its neighbours
  `aidraftcore`, `aidraft.enqueue`, `aidraft.ingest`, `aidraft.routes`,
  `airesponder.routes`, `jethatch.cards`.

What these do **not** prove: that the real key may create cards, that a real
card starts on its own, that a real agent follows the skill, and the real
shape of the card list. Those are section 4.

## 6. Rollback

1. **Turn the switch OFF** in `/ai-responder`. It takes effect at once, with no
   deploy. No new draft is queued, and drafts still waiting for a card are
   cancelled by the next cron run. A card the agent already holds may still
   post its draft; that only stores text for a person to read.
2. Harder stop: `npx wrangler secret delete AIDRAFT_INGEST_TOKEN`. The feature
   is then unconfigured: no card is created and the callback answers 403.
3. Code rollback is a revert PR. Leave the 0061 tables in place.

The Lead Dashboard, the send path and the Adam lanes do not depend on this
feature. With the switch OFF they behave as before.
