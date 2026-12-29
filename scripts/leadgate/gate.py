#!/usr/bin/env python3
"""Lead quality gate for every Instantly campaign named 'NEW · *' (westpeak + pelicaniq).

  gate.py bounce [--dry-run]   bounce stop-rule (pauses, never resumes) + safe-settings guard
  gate.py sweep  [--dry-run]   verify never-emailed leads; non-ok -> bucket HOLD
  gate.py status               print state.json summary

Runbook: DEPLOY.md, 'Python jobs'. Env: gate.env (0600) + ../loader/report.env.
"""
import json, sys, traceback
import lg_api, lg_bounce, lg_sweep
from lg_common import discover
from lg_state import audit, iso, report, state


def main(argv):
    cmd = argv[1] if len(argv) > 1 else 'status'
    dry = '--dry-run' in argv
    lg_api.DRY['on'] = dry
    if cmd == 'status':
        with state() as s:
            for cid, c in sorted(s['campaigns'].items(), key=lambda x: x[1].get('name', '')):
                print(c.get('gate_state'), c.get('name'), {k: c.get(k) for k in ('pending', 'pending_verified', 'catchall', 'moved_total', 'bounce_pct', 'bounce_pct_24h', 'bucket_bounce_pct')})
            print('paused:', json.dumps(s['paused'], indent=1))
        return 0
    if cmd not in ('bounce', 'sweep'):
        print(__doc__); return 2
    news, holds = discover()
    audit('run_start', cmd=cmd, dry=dry, campaigns={ws: [c['name'] for c in cs] for ws, cs in news.items()}, holds=holds)
    rc = 0
    with state(save=not dry) as s:
        try:
            if cmd == 'bounce':
                acts = lg_bounce.run(s, news)
                audit('bounce_done', paused=[a['c']['name'] for a in acts], buckets=s['buckets'])
            else:
                out = lg_sweep.run(s, news, holds)
                audit('sweep_done', campaigns={v['name']: {k: v.get(k) for k in ('pending_seen', 'ok', 'catchall', 'blocked', 'moved_last', 'pending', 'sweep_error')} for v in out.values()})
        except Exception as x:
            rc = 1
            audit('run_error', cmd=cmd, error=str(x)[:300], tb=traceback.format_exc()[-1500:])
        if not dry:
            s['last_' + cmd] = {'at': iso(), 'rc': rc}
        report(s, dry)
    return rc


if __name__ == '__main__':
    sys.exit(main(sys.argv))
