# Mailbox health: checking the Instantly key scopes

The `outbound-deck-sender` keys (`INSTANTLY_KEY_<WS>`)
are known to send (`emails:create`); `accounts:read` / `emails:read` are unverified.
Without them the Mailbox Health sweep reads nothing (the workspace goes `scope_missing`,
a designed degraded state).

No real key has been checked yet. The script itself was tested against a local
stub: GET only, the read key is preferred over the send key, 401 and 403 are
reported per endpoint, and no key appears in the output.

## How to run (on a machine that holds the keys)

```bash
export INSTANTLY_KEY_WESTPEAK=…        # and/or INSTANTLY_READ_KEY_<WS>, per workspace
node scripts/mh-scope-check.mjs
```

It issues, per workspace that has a key (`INSTANTLY_READ_KEY_<WS>` preferred, else
`INSTANTLY_KEY_<WS>`), **GET only**:

- `GET /api/v2/accounts?limit=1`
- `GET /api/v2/accounts/analytics/daily?start_date=<D-2>&end_date=<D-1>[&emails=<first account>]`
- `GET /api/v2/emails?limit=1`

Output: `ok` | `401` | `403` | `http_<n>` | `network_error` | `no-key` per endpoint,
and the env var *name* used. Keys and response bodies are never printed. Exit code 1
if any endpoint returned 401/403.

## Next steps by result

- **all `ok`** — nothing to do; the sweep uses `INSTANTLY_KEY_<WS>`.
- **401/403 on a workspace** — in that Instantly workspace mint a key named exactly
  **`outbound-deck-mh-reader`** with `accounts:read` + `emails:read`, then
  `wrangler secret put INSTANTLY_READ_KEY_<WS>`. The name is already in `KEY_KEEP`
  (`src/keyguard.ts`, test KG-U-003); the key guard deletes any other `sdr*`
  name when `KEY_GUARD_MODE` is `active`.
- **`bryt` `no-key`** — expected (GAP-3): no bryt key exists; the bry lane shows the
  `unconfigured` banner until one is added.
