"""EmailListVerify: bulk file API for > BULK_MIN emails, single API otherwise.
Fails closed: anything not verified comes back as 'error' (never 'ok')."""
import concurrent.futures as cf, csv, io, os, time, urllib.parse, urllib.request
import requests

BULK_MIN = 200
BULK_WAIT_S = 25 * 60


def _single(e):
    k = os.environ['ELV_API_KEY']
    for _ in range(3):
        try:
            u = 'https://apps.emaillistverify.com/api/verifyEmail?' + urllib.parse.urlencode({'secret': k, 'email': e})
            v = urllib.request.urlopen(u, timeout=40).read().decode().strip()
            if v: return v
        except Exception:
            time.sleep(2)
    return 'error'


def _bulk(emails, tag):
    h = {'x-api-key': os.environ['ELV_API_KEY']}
    body = 'email\n' + '\n'.join(emails) + '\n'
    r = requests.post('https://api.emaillistverify.com/api/verifyApiFile', headers=h, timeout=300,
                      files={'file_contents': ('leadgate_%s.csv' % tag, body, 'text/csv')}, data={'quality': 'standard'})
    r.raise_for_status()
    lid = r.text.strip().strip('"')
    t0 = time.time()
    while True:
        p = requests.get('https://api.emaillistverify.com/api/maillists/%s/progress' % lid, headers=h, timeout=60).json()
        if p.get('status') == 'finished': break
        if p.get('status') == 'error' or time.time() - t0 > BULK_WAIT_S:
            raise RuntimeError('ELV list %s status %s' % (lid, p.get('status')))
        time.sleep(20)
    r = requests.get('https://api.emaillistverify.com/api/maillists/%s' % lid, headers=h, timeout=300,
                     params={'format': 'csv', 'addEmail': 'true'})
    r.raise_for_status()
    res = {}
    for row in csv.DictReader(io.StringIO(r.text)):
        e = (row.get('email') or row.get('ELV Email') or '').strip().lower()
        res[e] = (row.get('ELV Result') or '').strip() or 'error'
    return lid, res


def verify(emails, tag):
    """emails -> ({email: result}, info). Never raises; failures are 'error'."""
    emails = sorted({e.strip().lower() for e in emails if e})
    if not emails: return {}, {'mode': 'none'}
    if not os.environ.get('ELV_API_KEY'):
        return {e: 'error' for e in emails}, {'mode': 'no_key'}
    if len(emails) > BULK_MIN:
        try:
            lid, res = _bulk(emails, tag)
            return {e: res.get(e, 'error') for e in emails}, {'mode': 'bulk', 'list': lid}
        except Exception as x:
            return {e: 'error' for e in emails}, {'mode': 'bulk_failed', 'error': str(x)[:200]}
    with cf.ThreadPoolExecutor(10) as ex:
        res = list(ex.map(_single, emails))
    return dict(zip(emails, res)), {'mode': 'single'}


def flags(res, date):
    return {'ev_status': res, 'ev_date': date, 'ev_ok': 1 if res == 'ok' else 0,
            'ev_catchall': 1 if res == 'ok_for_all' else 0, 'ev_block': 0 if res in ('ok', 'ok_for_all') else 1}
