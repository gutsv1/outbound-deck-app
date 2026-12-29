# Outbound Deck

One app for running an outbound sales team. It covers lead sourcing, cold email replies, demo booking, CRM checks, mailbox health and reporting. It runs on Cloudflare Workers (TypeScript, D1, R2).

> Every company, person, ID, domain and customer in this repo is made up. "Westpeak", "PelicanIQ", "Inlume", "SalesCanyon" and "Bryt" are placeholder brands, and "JetHatch" is a placeholder agent platform.

## What it does

- **Lead automation:** rules that pull, verify and load leads into campaigns, with daily caps and a quality gate that can stop a bad campaign.
- **Customizer:** takes a CSV of leads, cleans it, personalizes the copy and hands it over for review before loading.
- **Lead dashboard:** every reply in one inbox, sorted by intent, with response-time tracking.
- **Reply safety:** checks each outgoing reply for the wrong brand, existing customers, duplicates and paused workspaces before it is sent.
- **AI reply drafts:** an agent drafts replies, a guard checks them, and a person approves them. Off by default.
- **Demo booking:** offers open slots, books the demo, updates the CRM and reminds the account executive.
- **Mailbox health:** watches sending accounts, domains, DNS and blocklists.
- **CRM audit:** compares what was said in replies and notes with what the CRM records.
- **Reports:** funnel, bookings, cold calling, campaign steps and A/B tests.
- **MCP server:** lets AI agents query the same data at `/mcp`.

## Run it

Needs Node 22 or later and Python 3.9 or later.

```bash
npm ci
npm run dev
```

Open http://localhost:8787, choose **Sign in with Google** and pick a sample user: Jasper is an admin, Riley is a team member. Use Chrome or Firefox, because Safari does not keep the sign-in cookie on localhost.

The app runs with sample data and local stand-ins for Google, Instantly, JetHatch, BuiltWith and EmailListVerify. No real service is called and no key is needed. Pages that depend on Pipedrive, Calendly or the dialer show "not configured".

| Command | What it does |
|---|---|
| `npm run dev -- --reset` | Start again from fresh sample data |
| `PORT=9000 npm run dev` | Use another port (and the four after it) |
| `npm run dev:worker` | Run only the Worker, with your own settings. The steps are in `.dev.vars.example`. |

## Checks

```bash
npm run typecheck
npm test                  # the full suite, about 15 minutes
npx vitest run src/__tests__/health.test.ts   # one file
npm run test:py           # Python helpers, needs pytest
npm run test:classify     # reply classifier regression set
npm run test:e2e:ui       # browser tests; first: npx playwright install chromium
```

GitHub runs the type check, the unit tests, the Python tests and the browser tests on every pull request and every push to `main`.

## Layout

| Path | Contents |
|---|---|
| `src/index.ts` | Routes and scheduled jobs. Start here. |
| `src/` | One module per feature |
| `src/__tests__/` | Vitest tests, run against a local Miniflare |
| `public/` | Dashboard front end, plain JavaScript |
| `migrations/` | D1 schema |
| `scripts/` | Local setup, stand-ins for outside services, and the Python jobs |
| `e2e/playwright/` | Browser tests |
| `docs/` | Setup notes for single features |

To put it online with your own accounts, see [DEPLOY.md](DEPLOY.md).
