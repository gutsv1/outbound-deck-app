"""Shared state (state.json under an fcntl lock), jsonl audit, Outbound Deck report."""
import contextlib, datetime as dt, fcntl, json, os, sys
import requests

HOME = os.environ.get('LEADGATE_HOME', os.path.dirname(os.path.abspath(__file__)))
STATE = os.path.join(HOME, 'state.json')
AUDIT = os.path.join(HOME, 'audit.jsonl')
LOCK = os.path.join(HOME, '.state.lock')


def now():
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0)


def iso(t=None):
    return (t or now()).isoformat().replace('+00:00', 'Z')


def audit(event, **kw):
    rec = {'at': iso(), 'event': event, **kw}
    with open(AUDIT, 'a') as f:
        f.write(json.dumps(rec, default=str) + '\n')
    short = {k: v for k, v in rec.items() if k != 'ids'}
    print(json.dumps(short, default=str)[:600], flush=True)


@contextlib.contextmanager
def state(save=True):
    """Read-modify-write of state.json, serialised between the two cron jobs."""
    with open(LOCK, 'a') as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        try:
            s = json.load(open(STATE))
        except FileNotFoundError:
            s = {}
        s.setdefault('campaigns', {}); s.setdefault('buckets', {}); s.setdefault('paused', {})
        yield s
        if not save:
            return
        tmp = STATE + '.tmp'
        json.dump(s, open(tmp, 'w'), indent=1, sort_keys=True)
        os.replace(tmp, STATE)


def report(s, dry):
    """POST the full gate state to Outbound Deck (bearer LEADGEN_INGEST_TOKEN)."""
    rows = []
    for cid, c in s['campaigns'].items():
        rows.append({'campaign_id': cid, **{k: c.get(k) for k in (
            'workspace', 'name', 'bucket', 'kind', 'gate_state', 'gate_reason', 'pending', 'pending_verified',
            'catchall', 'blocked', 'moved_last', 'moved_total', 'sent', 'bounced', 'bounce_pct',
            'sent_24h', 'bounced_24h', 'bounce_pct_24h', 'bucket_bounce_pct', 'last_sweep_at',
            'last_bounce_at', 'paused_at', 'sweep_error')}})
    body = {'generated_at': iso(), 'campaigns': rows,
            'buckets': [{'bucket': b, **v} for b, v in s['buckets'].items()]}
    if dry:
        print('REPORT(dry)', json.dumps(body)[:1500]); return
    url = os.environ.get('OUTBOUND_DECK_URL', 'http://localhost:8787').rstrip('/') + '/api/ingest/lead-gate'
    try:
        r = requests.post(url, json=body, timeout=60,
                          headers={'Authorization': 'Bearer ' + os.environ.get('LEADGEN_INGEST_TOKEN', '')})
        print('report', r.status_code, r.text[:300], flush=True)
    except Exception as x:
        print('report failed', str(x)[:200], file=sys.stderr, flush=True)
