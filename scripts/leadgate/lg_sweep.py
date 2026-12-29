"""Verify sweep: every never-emailed lead in a NEW campaign must be ev_ok=1
(verified <= FRESH_DAYS ago) or it is moved to its bucket's HOLD."""
import collections, concurrent.futures as cf, datetime as dt, json, os
import lg_elv
from lg_api import leads, move, patch_vars, sent_new
from lg_common import FRESH_DAYS, parse
from lg_state import HOME, audit, iso, now

CACHE = os.path.join(HOME, 'cache')


def contacted(ws, cids):
    """Lower-cased addresses ever sent by any of cids (incremental cache)."""
    os.makedirs(CACHE, exist_ok=True)
    out = set()
    for cid in cids:
        f = os.path.join(CACHE, 'sent_%s.json' % cid)
        try: c = json.load(open(f))
        except FileNotFoundError: c = {'ids': [], 'leads': []}
        new = sent_new(ws, cid, set(c['ids']))
        if new:
            c['ids'] += [e['id'] for e in new]; c['leads'] = sorted(set(c['leads']) | {e['lead'] for e in new if e['lead']})
            json.dump(c, open(f + '.tmp', 'w')); os.replace(f + '.tmp', f)
        out |= set(c['leads'])
    return out


def fresh_ok(p, today):
    """(status, fresh) from the ev_* tags already on a lead."""
    st, d = p.get('ev_status'), p.get('ev_date')
    try: age = (today - dt.date.fromisoformat(str(d)[:10])).days
    except ValueError: return None, False
    fresh = 0 <= age <= FRESH_DAYS and st not in (None, '', 'error', 'err')
    return st, fresh


def _tag(ws, items, date):
    """PATCH ev_* tags (merge-safe), 8 in parallel. Returns failure count."""
    def one(x):
        return patch_vars(ws, x[0], lg_elv.flags(x[1], date))
    with cf.ThreadPoolExecutor(8) as ex:
        codes = list(ex.map(one, items))
    bad = [c for c in codes if c != 200]
    if bad: audit('tag_failures', workspace=ws, n=len(bad), codes=dict(collections.Counter(bad)))
    return len(bad)


def run(s, news, holds):
    t = now(); today = t.date(); date = today.isoformat()
    summary = {}
    for ws, cs in news.items():
        if not cs: continue
        cids = [c['id'] for c in cs]
        sent = contacted(ws, cids)
        per = {}
        for c in cs:
            L = leads(ws, c['id'])
            pend = [l for l in L if (l.get('email') or '').strip().lower() not in sent and not l.get('timestamp_last_contact')]
            per[c['id']] = (c, L, pend)
        need = {}
        for c, L, pend in per.values():
            for l in pend:
                st, fr = fresh_ok(l.get('payload') or {}, today)
                if not fr: need[l['id']] = (l['email'] or '').strip().lower()
        res, info = lg_elv.verify(need.values(), '%s_%s' % (ws, t.strftime('%Y%m%dT%H%M')))
        if need:
            audit('elv', workspace=ws, n=len(need), info=info, results=dict(collections.Counter(res.values())))
            _tag(ws, [(lid, res.get(e, 'error')) for lid, e in need.items()], date)
        for cid, (c, L, pend) in per.items():
            summary[cid] = _campaign(s, ws, c, L, pend, need, res, holds, t)
    return summary


def _campaign(s, ws, c, L, pend, need, res, holds, t):
    b, kind = parse(c['name'])
    allow_ca = bool(s['buckets'].get(b, {}).get('catchall_release_ok'))
    final = {}
    for l in pend:
        e = (l['email'] or '').strip().lower()
        final[l['id']] = res.get(e, 'error') if l['id'] in need else (l.get('payload') or {}).get('ev_status')
    cnt = collections.Counter(final.values())
    out = [lid for lid, r in final.items() if not (r == 'ok' or (r == 'ok_for_all' and allow_ca))]
    cur = s['campaigns'].setdefault(c['id'], {})
    cur.update(workspace=ws, name=c['name'], bucket=b, kind=kind, sweep_error=None)
    moved = 0
    hold = holds[ws].get(b)
    if out and not hold:
        cur['sweep_error'] = 'no HOLD campaign for bucket %s: %d unverified leads left in place' % (b, len(out))
        audit('no_hold', campaign=c['id'], name=c['name'], bucket=b, n=len(out))
    elif out:
        # last-moment recheck: drop anything emailed since the listing
        late = contacted(ws, [c['id']])
        emails = {l['id']: (l['email'] or '').strip().lower() for l in pend}
        out = [i for i in out if emails[i] not in late]
        if out:
            try:
                moved = move(ws, out, c['id'], hold, lambda ev, **kw: audit(ev, workspace=ws, campaign=c['id'], name=c['name'], **kw))
            except Exception as x:
                cur['sweep_error'] = 'move failed: %s' % str(x)[:160]
                audit('move_error', campaign=c['id'], error=str(x)[:300])
    left = len(pend) - moved
    cur.update(pending=left, pending_verified=cnt.get('ok', 0),
               pending_seen=len(pend), leads_total=len(L), verified_now=len(need.keys() & set(final)),
               ok=cnt.get('ok', 0), catchall=cnt.get('ok_for_all', 0),
               blocked=sum(v for k, v in cnt.items() if k not in ('ok', 'ok_for_all')),
               moved_last=moved, moved_total=(cur.get('moved_total') or 0) + moved,
               catchall_allowed=allow_ca, last_sweep_at=iso(t), results=dict(cnt))
    return cur
