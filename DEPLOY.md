# Deploying

You need a Cloudflare account and a Google OAuth client. Everything else is optional: a feature without its key says it is not configured and calls nothing.

## 1. Cloudflare

```bash
npm ci
npx wrangler login
npx wrangler d1 create outbound-deck
npx wrangler r2 bucket create outbound-deck-media
```

In `wrangler.toml` set:

| Setting | Value |
|---|---|
| `database_id` | The id `d1 create` printed |
| `APP_BASE_URL` | The address the app will have, such as `https://outbound-deck.<your-subdomain>.workers.dev` |
| `routes` | Only for your own domain |
| `GOOGLE_CLIENT_ID` | From step 2 |
| `MAILGUN_FROM` | A From address on your Mailgun domain, for invite emails |
| `ADMIN_EMAIL_DOMAIN` | Optional: only invite admins at this domain |

## 2. Google sign-in

In the Google Cloud console create an OAuth client of type **Web application** with this redirect URI:

```
<APP_BASE_URL>/auth/google/callback
```

Put the client ID in `wrangler.toml` and store the secret:

```bash
npx wrangler secret put GOOGLE_CLIENT_SECRET
```

## 3. Migrate, deploy, add yourself

```bash
npm run migrate
npm run deploy
npm run admin:add -- you@example.com --remote
```

Check that `<APP_BASE_URL>/api/health` answers `"ok": true`, then sign in with that Google account. Invite everyone else from the app.

On later releases, always run `npm run migrate` before `npm run deploy`.

## 4. Secrets

Add each one with `npx wrangler secret put <NAME>`. Never commit a secret. `src/types.ts` (`Env`) documents every setting.

**Tokens for programs that post to the app.** Make each with `openssl rand -hex 32` and use a different value for each. An endpoint refuses every request until its token is set.

| Secret | Who uses it |
|---|---|
| `OUTBOUND_DECK_INGEST_TOKEN` | The SDR agents: replies, events, bookings. **It can send email.** |
| `LEADGEN_INGEST_TOKEN` | The lead scripts and Python jobs |
| `LEADS_API_INGEST_TOKEN` | A service that queues Customizer jobs |
| `CALL_STATS_TOKEN` | The dialer's daily call counts |
| `AIDRAFT_INGEST_TOKEN` | The drafting agent. Must differ from `OUTBOUND_DECK_INGEST_TOKEN`. |

**Services**

| Secret | For |
|---|---|
| `MAILGUN_API_KEY`, `MAILGUN_DOMAIN` | Invite emails |
| `INSTANTLY_KEY_<WORKSPACE>` | Sending replies |
| `INSTANTLY_READ_KEY_<WORKSPACE>` | Mailbox health. See below. |
| `PIPEDRIVE_API_TOKEN` | Deals, notes and the CRM audit |
| `CALENDLY_PAT`, `CALENDLY_WEBHOOK_SIGNING_KEY` | Bookings. See below. |
| `JETHATCH_API_KEY` | The Agents page and AI reply drafts |
| `BUILTWITH_API_KEY`, `ELV_API_KEY` | Pulling and verifying leads |
| `LA_ENGINE_AVAILABLE` | Set to `1` to make the lead automation engine available |
| `GSA_CLIENT_EMAIL`, `GSA_PRIVATE_KEY` | [AE demo reminders](docs/ae-demo-reminders.md) |

**Slack webhooks:** `SLACK_WEBHOOK_URL` is the default channel. `SLACK_WEBHOOK_MAILBOX_HEALTH`, `SLACK_WEBHOOK_LEAD_GATE`, `SLACK_WEBHOOK_LEAD_AUTOMATION`, `SLACK_WEBHOOK_AE_REMINDERS` and `SLACK_WEBHOOK_BOOKINGS_<OUTBOUND|PLQ|INLUME|NODEAL>` are for single topics.

## 5. Replace the sample company

The sales setup is in the code, with made-up values. Change these before you connect a real CRM, calendar or sending account.

| What | Where |
|---|---|
| Pipedrive and JetHatch addresses | `PIPEDRIVE_API_BASE_DEFAULT`, `JETHATCH_API_BASE_DEFAULT` in `src/types.ts` |
| Pipedrive owners | `SDR_OWNER_ID`, `HUMAN_SDR_USER_ID` in `src/types.ts` |
| Booking routes, stages and Slack channels | `CALENDLY_BOOKING_ROUTES`, `BOOKING_NODEAL_CHANNEL` in `src/types.ts` |
| Calendly organization | `CALENDLY_ORGANIZATION_URI` in `src/types.ts` |
| Booking links and app listing sent to leads | `src/autobook.ts`, `src/replyguard.ts`, `src/scpolicy.ts` |
| Instantly workspaces | `INSTANTLY_WORKSPACES` in `src/instantly.ts`, `MH_WORKSPACES` in `src/types.ts` |
| Pipeline ids | `autobook.ts`, `bookedcore.ts`, `brandguard.ts`, `democore.ts`, `earlyheld.ts`, `linkseq.ts`, `callcore.ts`, `callweekcore.ts`, `replyguard.ts`, `scpolicy.ts` in `src/` |
| Client, account executives and lanes | Seeded by migrations `0001`, `0006` and `0011`. Change the rows with a new migration. |

Many tests use the sample values, so update them together.

## Mailbox health read keys

Store one Instantly key per workspace as `INSTANTLY_READ_KEY_<WORKSPACE>`, with the scopes `accounts:read` and `emails:read`. Name the key `outbound-deck-mh-reader` in Instantly, so the key guard (below) leaves it alone. Without a read key the send key is used, if it has the scopes. [docs/mh-scope-check.md](docs/mh-scope-check.md) shows how to test them.

## Switches that start in log-only mode

These `wrangler.toml` settings can change data in your accounts, so they start safe. Read the logs first, then turn on what you want.

| Setting | When on |
|---|---|
| `MH_GUARD_MODE = "active"` | Refuses a send from an unhealthy mailbox |
| `KEY_GUARD_MODE = "active"` | **Deletes** Instantly API keys whose name looks agent-made (such as names with "agent", "monitor" or "sdr"). List the keys it must leave alone in `KEY_GUARD_KEEP` first. |
| `DUP_MERGE = "on"` | Merges duplicate Pipedrive deals |
| `ORPHAN_CREATE_DEALS = "on"` | Creates a Pipedrive deal for a booked demo that has none |

## Calendly bookings

Set both Calendly secrets, deploy, then create the webhook:

```bash
curl -X POST -H "Authorization: Bearer $OUTBOUND_DECK_INGEST_TOKEN" "$APP_BASE_URL/api/ingest/calendly-subscription"
```

`GET` on the same address lists Calendly's `/webhook_subscriptions` for the organization, which is the first thing to check when bookings do not arrive. `DELETE` removes this app's webhook.

## Lead Automation

A lead loader reports each run to `POST /api/ingest/lead-load-run` with `Authorization: Bearer <LEADGEN_INGEST_TOKEN>`: once when it starts, as often as it likes while it works, and once at the end, always with the same `run_key`.

```json
{
  "run_key": "bw-topup:2026-01-15T09:00",
  "status": "done",
  "reporter": "bw_topup.py",
  "source": "builtwith",
  "stage": "loading",
  "technologies": ["Shopify"],
  "countries": ["US"],
  "counts": { "pulled": 4200, "filtered_out": 2900, "verified": 1012, "loaded": 981 },
  "filter_breakdown": { "existing_customer": 120 }
}
```

- Required: `run_key` (letters, digits and `. _ : -`) and `status` (`running`, `done`, `partial`, `failed` or `skipped`).
- `source`: `builtwith`, `storeleads`, `lead411`, `recycled` or `other`. `stage`: `pulling`, `filtering`, `verifying` or `loading`.
- Optional: `origin`, `campaign_id`, `campaign_name`, `workspace`, `brand`, `verify_breakdown`, `load_breakdown`, `failure_code`, `failure_reason`, `started_at`, `finished_at`.
- A run with no report for 30 minutes shows as stalled, and after 6 hours as failed.

`scripts/leadload/la_report.py` does all of this from Python and never stops the loader that calls it.

The built-in engine, which pulls and loads leads by itself, also needs `BUILTWITH_API_KEY`, `ELV_API_KEY` and `LA_ENGINE_AVAILABLE`. Its rules are managed on the Lead Automation page.

## AI reply drafts

Off by default. Setup is in [docs/ai-reply-drafts/jethatch-setup.md](docs/ai-reply-drafts/jethatch-setup.md).

## Python jobs

These run from cron on a separate Linux machine, not in the Worker. All of them read `LEADGEN_INGEST_TOKEN` and `OUTBOUND_DECK_URL` (the app's address) from the environment. The `run.sh` files expect to be installed under `/srv/leadgen/delivery` with those values in `loader/report.env`, so change the paths if yours differ.

| Folder or script | Job | Also needs |
|---|---|---|
| `scripts/leadgate/` | Pauses campaigns that bounce too much and holds back unverified leads. Try it with `gate.py bounce --dry-run`. | `requests`; `ELV_API_KEY`; Instantly keys as `IR_<WORKSPACE>` (read) and `IW_<WORKSPACE>` (write) in `gate.env` |
| `scripts/dailyreport/` | Posts yesterday's sending numbers from BigQuery | `requests`, `google-auth`; `BIGQUERY_DATASET` (`<project>.<dataset>`) and a service account file in `GOOGLE_APPLICATION_CREDENTIALS` |
| `scripts/mh-dbl-check.py` | Checks sending domains against the Spamhaus DBL | `requests`; `dig` |
| `scripts/customizer/` | Picks up Customizer jobs and returns the results | Root access, `systemd-run` and your own personalization pipeline |

## CR-5 rollup repair

`scripts/repair-sla-rollups.sql` rebuilds the reply-time stamps of every CRM audit row from the stored notes. A new database does not need it. Run it once if you imported audit data from an older version, or if the audit shows reply times that do not match the notes. Running it again changes nothing.

```bash
npx wrangler d1 execute DB --remote --file scripts/repair-sla-rollups.sql
```
