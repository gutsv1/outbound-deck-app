# AE demo reminders (sent as each AE)

For every booked demo on an enabled route, Outbound Deck sends two reminders
**from the assigned AE's own westpeak.example Gmail**. They show up in the AE's
Sent folder, and replies go to the AE.

| Reminder | Sent | Content |
|---|---|---|
| 24h | 24h05m before the demo, or right away if booked less than 24h out but more than 2h out | Confirmation, meeting link, reschedule link |
| 1h | 65 to 10 min before the demo; skipped if the demo was booked less than 2h before it | Short reminder with the meeting link |

Code: `src/aereminders.ts` (minute cron). Table: `ae_demo_reminders`
(migration 0073). Bookings come from `sdr_booking_events`, which is the
Calendly webhook that already exists.

## Who gets a reminder

- The route is listed in `ae_reminders.routes`. The default is `outbound`,
  which is the Westpeak demo page. `plq` and `inlume` are branded PelicanIQ and
  InlumeMedia and stay off unless they're added.
- The sender is the booking's AE (or the Calendly host), and is an
  **active** AE in the roster (`/ae-load`) **on a westpeak.example address**.
  Hosts on pelicaniq.example or bryt.example are skipped. The westpeak.example grant can't
  send as them.
- The booking hasn't been canceled. A reschedule cancels the old slot.
- The invitee isn't on westpeak.example, which rules out internal test bookings.

## One-time setup (a westpeak.example Workspace super admin)

1. In Google Cloud, enable the **Gmail API**. Create a service account (no IAM
   roles) and a **JSON key**. Note the numeric **Client ID**.
2. In the Admin console, go to Security → Access and data control → API controls → **Manage
   Domain-Wide Delegation** → Add new. Enter the Client ID with this scope **only**:
   `https://www.googleapis.com/auth/gmail.send`
3. Store the key as Worker secrets:
   ```
   wrangler secret put GSA_CLIENT_EMAIL   # client_email from the JSON key
   wrangler secret put GSA_PRIVATE_KEY    # private_key from the JSON key (literal \n is fine)
   wrangler secret put SLACK_WEBHOOK_AE_REMINDERS   # optional; falls back to SLACK_WEBHOOK_URL
   ```

Delegation changes can take up to 24h to take effect. Until then Google
answers `unauthorized_client`, which is retried.

## The switch (no deploy needed)

`sdr_settings` keys:

| Key | Values | Default |
|---|---|---|
| `ae_reminders.mode` | `off`, `shadow`, `live` | `off` |
| `ae_reminders.routes` | comma list of `outbound`, `plq`, `inlume` | `outbound` |
| `ae_reminders.bcc` | an address that gets a Bcc of every reminder | none |

Recommended rollout:

1. **shadow** for a few days. Rows land with `status = 'shadow'` and the
   subject that would have gone out. Nothing is sent.
2. Run **live** with `ae_reminders.bcc` set for a week, then clear it.
3. Turn off any other reminder (Calendly workflows, n8n) for the same event
   types, or invitees get two.

## Safety

- The key can send as **anyone** at westpeak.example. Delegation can't be scoped to
  users. The roster check (active AE, westpeak.example) is the allowlist. The scope
  is send-only, so it can't read or delete mail.
- **Kill switch:** set `ae_reminders.mode = off`, or remove the Client ID from
  Domain-Wide Delegation, which stops sending immediately.
- Rotate the key every 90 days, and right away if someone with Worker-secret
  access leaves.
- A row is claimed before Gmail is called and marked `sent` only after Gmail
  returns 200, so reminders are never duplicated. A Gmail 5xx/429 is retried
  (3 attempts in total, 5 and 10 minutes apart). `invalid_grant` (the AE is
  suspended or deleted) is final. Every final failure, and every reminder
  refused because the AE isn't in the roster, posts one Slack alert.
