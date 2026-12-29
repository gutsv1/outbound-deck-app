"""Instantly v2 client for the lead quality gate (read key for reads, write key for writes)."""
import json, os, time, urllib.error, urllib.parse, urllib.request

BASE = 'https://api.instantly.ai/api/v2/'
WS = ('westpeak', 'pelicaniq')
DRY = {'on': False}


def key(ws, write=False):
    return os.environ[('IW_' if write else 'IR_') + ws.upper()]


def call(m, path, ws, q=None, b=None, write=False, tries=8):
    u = BASE + path + ('?' + urllib.parse.urlencode(q, doseq=True) if q else '')
    last = None
    for a in range(tries):
        r = urllib.request.Request(u, method=m, data=json.dumps(b).encode() if b is not None else None, headers={
            'Authorization': 'Bearer ' + key(ws, write), 'User-Agent': 'OutboundDeck-leadgate/1.0', 'Content-Type': 'application/json'})
        try:
            with urllib.request.urlopen(r, timeout=90) as x:
                return x.status, json.load(x)
        except urllib.error.HTTPError as e:
            last = e.read()[:300].decode('utf-8', 'replace')
            if e.code in (409, 429, 500, 502, 503, 504):  # 409/5xx also during move jobs
                time.sleep(min(60, 3 * 2 ** a)); continue
            return e.code, last
        except Exception as e:
            last = str(e)[:200]; time.sleep(5)
    return 0, 'retries exhausted: %s' % last


def ok(s, r, what):
    if s != 200:
        raise RuntimeError('%s failed http %s %s' % (what, s, str(r)[:200]))
    return r


def campaigns(ws, prefix):
    """All campaigns whose name starts with prefix (search + paginate)."""
    out, after = [], None
    while True:
        q = {'limit': 100, 'search': prefix.split()[0]}
        if after: q['starting_after'] = after
        d = ok(*call('GET', 'campaigns', ws, q), 'campaigns')
        out += [c for c in d.get('items', []) if c['name'].strip().upper().startswith(prefix.upper())]
        after = d.get('next_starting_after')
        if not after or not d.get('items'): return out


def leads(ws, cid):
    out, after = [], None
    while True:
        b = {'campaign': cid, 'limit': 100}
        if after: b['starting_after'] = after
        d = ok(*call('POST', 'leads/list', ws, b=b), 'leads/list')
        it = d.get('items', []); out += it; after = d.get('next_starting_after')
        if not after or not it: return out


def analytics(ws, ids, start=None, end=None):
    q = {'ids': ids}
    if start: q.update(start_date=start, end_date=end)
    d = ok(*call('GET', 'campaigns/analytics', ws, q), 'analytics')
    return {x['campaign_id']: x for x in d}


def sent_new(ws, cid, known_ids):
    """Sent emails newer than the cache: pages newest-first until a known id."""
    out, after = [], None
    while True:
        q = {'campaign_id': cid, 'email_type': 'sent', 'limit': 100}
        if after: q['starting_after'] = after
        d = ok(*call('GET', 'emails', ws, q), 'emails')
        it = d.get('items', [])
        hit = False
        for e in it:
            if e['id'] in known_ids: hit = True; continue
            out.append({'id': e['id'], 'lead': (e.get('lead') or '').strip().lower(), 'lead_id': e.get('lead_id')})
        after = d.get('next_starting_after')
        if hit or not after or not it: return out


def move(ws, ids, src, dst, log):
    """Guarded move: non-empty ids, <=500 per job, poll each job to success."""
    ids = [i for i in ids if i]
    assert ids, 'REFUSE: empty id list (an empty list moves ALL leads)'
    assert src and dst and src != dst
    moved = 0
    for i in range(0, len(ids), 500):
        chunk = ids[i:i + 500]
        assert chunk and len(chunk) <= 500
        if DRY['on']:
            log('move_dry', n=len(chunk), src=src, dst=dst, ids=chunk); continue
        s, r = call('POST', 'leads/move', ws, b={'ids': chunk, 'campaign': src, 'to_campaign_id': dst}, write=True)
        jid = r.get('id') if isinstance(r, dict) else None
        st, data = 'no_job', None
        if s == 200 and jid:
            for _ in range(100):
                time.sleep(3)
                s2, j = call('GET', 'background-jobs/' + jid, ws, write=True)
                if isinstance(j, dict) and j.get('status') in ('success', 'failed'):
                    st, data = j['status'], j.get('data'); break
            else:
                st = 'timeout'
        log('move', n=len(chunk), src=src, dst=dst, http=s, job=jid, status=st, data=data, ids=chunk)
        if st != 'success':
            raise RuntimeError('move job %s status %s http %s' % (jid, st, s))
        moved += len(chunk)
    return moved


def pause(ws, cid, log, **why):
    if DRY['on']:
        log('pause_dry', campaign=cid, **why); return True
    s, r = call('POST', 'campaigns/%s/pause' % cid, ws, b={}, write=True)
    log('pause', campaign=cid, http=s, **why)
    return s == 200


def patch_vars(ws, lid, cv):
    """Merge-safe: Instantly PATCH merges custom_variables (checked 2026-11-02)."""
    if DRY['on']: return 200
    s, r = call('PATCH', 'leads/' + lid, ws, b={'custom_variables': cv}, write=True)
    return s


def patch_campaign(ws, cid, body, log):
    if DRY['on']:
        log('settings_dry', campaign=cid, body=body); return True
    s, r = call('PATCH', 'campaigns/' + cid, ws, b=body, write=True)
    log('settings', campaign=cid, body=body, http=s)
    return s == 200
