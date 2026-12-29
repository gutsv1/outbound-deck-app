"""Bounce stop-rule (Usman section 8). Never resumes anything."""
import datetime as dt
from lg_api import analytics, pause, patch_campaign
from lg_common import ACTIVE, MIN_SENT, RED_PCT, SAFE, WARN_PCT, parse, pct
from lg_state import audit, iso, now


def _rate(sent, bounced):
    """Percent when there is enough volume to judge, else None."""
    return pct(bounced, sent) if sent >= MIN_SENT else None


def run(s, news):
    t = now(); today = t.date(); y = today - dt.timedelta(days=1)
    rows = {}
    for ws, cs in news.items():
        if not cs: continue
        ids = [c['id'] for c in cs]
        life = analytics(ws, ids)
        day = analytics(ws, ids, y.isoformat(), today.isoformat())
        for c in cs:
            # drift guard: safe Instantly settings on every NEW campaign
            bad = {k: v for k, v in SAFE.items() if c.get(k) is not v}
            if bad: patch_campaign(ws, c['id'], SAFE, audit)
            b, kind = parse(c['name'])
            L = life.get(c['id'], {}); D = day.get(c['id'], {})
            p = s['paused'].get(c['id'])
            if p and not p.get('resumed_at') and c['status'] in ACTIVE:
                p['resumed_at'] = iso(t)
                p['baseline'] = {'sent': L.get('emails_sent_count', 0), 'bounced': L.get('bounced_count', 0)}
                audit('human_resume_ack', campaign=c['id'], name=c['name'], baseline=p['baseline'])
            base = (p or {}).get('baseline') or {'sent': 0, 'bounced': 0}
            r = {'ws': ws, 'c': c, 'bucket': b, 'kind': kind,
                 'sent': max(0, L.get('emails_sent_count', 0) - base['sent']),
                 'bounced': max(0, L.get('bounced_count', 0) - base['bounced']),
                 'sent_24h': D.get('emails_sent_count', 0), 'bounced_24h': D.get('bounced_count', 0)}
            ack = (p or {}).get('resumed_at')
            if ack and (t - dt.datetime.fromisoformat(ack.replace('Z', '+00:00'))).total_seconds() < 48 * 3600:
                r['sent_24h'] = r['bounced_24h'] = 0  # window still holds pre-resume sends
            rows[c['id']] = r
    return _decide(s, rows, t)


def _worst(sent, bounced, s24, b24):
    v = [x for x in (_rate(sent, bounced), _rate(s24, b24)) if x is not None]
    return max(v) if v else None


def _decide(s, rows, t):
    buckets = {}
    for r in rows.values():
        a = buckets.setdefault(r['bucket'], {'sent': 0, 'bounced': 0, 'sent_24h': 0, 'bounced_24h': 0})
        for k in a: a[k] += r[k]
    actions = []
    for b, a in buckets.items():
        worst = _worst(a['sent'], a['bounced'], a['sent_24h'], a['bounced_24h'])
        a.update(bounce_pct=pct(a['bounced'], a['sent']), bounce_pct_24h=pct(a['bounced_24h'], a['sent_24h']),
                 worst_pct=worst, red=worst is not None and worst >= RED_PCT,
                 warn=worst is not None and worst >= WARN_PCT,
                 catchall_release_ok=a['sent'] >= MIN_SENT and worst is not None and worst < WARN_PCT,
                 checked_at=iso(t))
        mine = [r for r in rows.values() if r['bucket'] == b]
        for r in mine:
            r['worst'] = _worst(r['sent'], r['bounced'], r['sent_24h'], r['bounced_24h'])
            if a['red']:
                why = 'bucket %s bounce %.2f%% >= %.0f%%' % (b, worst, RED_PCT)
            elif r['kind'] == 'generic' and r['worst'] is not None and r['worst'] >= RED_PCT:
                why = 'generic bounce %.2f%% >= %.0f%%' % (r['worst'], RED_PCT)
            else:
                continue
            r['red_reason'] = why
            if r['c']['status'] in ACTIVE:
                actions.append(r)
    for r in actions:
        c = r['c']
        snap = {k: r[k] for k in ('sent', 'bounced', 'sent_24h', 'bounced_24h')}
        if pause(r['ws'], c['id'], audit, name=c['name'], reason=r['red_reason'], **snap):
            s['paused'][c['id']] = {'at': iso(t), 'name': c['name'], 'workspace': r['ws'],
                                    'reason': r['red_reason'], 'counts': snap, 'by': 'lead-quality-gate'}
            c['status'] = 2
    s['buckets'] = {b: {k: v for k, v in a.items()} for b, a in buckets.items()}
    for cid, r in rows.items():
        c = r['c']; p = s['paused'].get(cid); b = buckets[r['bucket']]
        cur = s['campaigns'].setdefault(cid, {})
        if p and not p.get('resumed_at'):
            st, why = 'PAUSED-BY-GATE', p['reason']
        elif r.get('red_reason'):
            st, why = 'WARN', r['red_reason'] + ' (campaign not active, nothing paused)'
        elif (r['worst'] or 0) >= WARN_PCT or b['warn']:
            st, why = 'WARN', 'bounce >= %.0f%%: alert, catch-all release blocked' % WARN_PCT
        else:
            st, why = 'OK', None
        if cur.get('sweep_error') and st == 'OK':
            st, why = 'WARN', 'sweep: ' + cur['sweep_error']
        cur.update(workspace=r['ws'], name=c['name'], bucket=r['bucket'], kind=r['kind'], status=c['status'],
                   gate_state=st, gate_reason=why, sent=r['sent'], bounced=r['bounced'],
                   bounce_pct=pct(r['bounced'], r['sent']), sent_24h=r['sent_24h'], bounced_24h=r['bounced_24h'],
                   bounce_pct_24h=pct(r['bounced_24h'], r['sent_24h']), bucket_bounce_pct=b['worst_pct'],
                   last_bounce_at=iso(t), paused_at=p['at'] if p and not p.get('resumed_at') else None)
    return actions
