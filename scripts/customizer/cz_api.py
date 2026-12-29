"""Outbound Deck host pull protocol client (/api/ingest/customizer/*, plan §3).

WHY: the Worker cannot reach this VM, so the agent pulls. Same bearer as report.py
(LEADGEN_INGEST_TOKEN) and the same base URL default. Network errors and 5xx/429 are
retried 3x with backoff; other statuses return (status, json) to the caller.
The token is never logged.
"""
import os
import time

BASE = os.environ.get('OUTBOUND_DECK_URL', 'http://localhost:8787').rstrip('/')
PREFIX = '/api/ingest/customizer'
RETRY = (429, 500, 502, 503, 504)


class ApiError(RuntimeError):
    pass


class Api:
    def __init__(self, base=BASE, token=None, session=None, sleep=time.sleep):
        self.base = base
        self.token = token if token is not None else os.environ.get('LEADGEN_INGEST_TOKEN', '')
        if not self.token:
            raise ApiError('LEADGEN_INGEST_TOKEN unset')
        if session is None:
            import requests
            session = requests.Session()
        self.s = session
        self.sleep = sleep

    def call(self, method, path, json=None, data=None, ctype=None, raw=False, tries=3):
        headers = {'Authorization': 'Bearer ' + self.token}
        if ctype:
            headers['Content-Type'] = ctype
        err = None
        for i in range(tries):
            try:
                r = self.s.request(method, self.base + PREFIX + path, json=json, data=data,
                                   headers=headers, timeout=120)
                if r.status_code not in RETRY:
                    if raw and r.status_code == 200:
                        return r.status_code, r.content
                    try:
                        return r.status_code, r.json()
                    except ValueError:
                        return r.status_code, {}
                err = 'http %d' % r.status_code
            except Exception as e:  # network: retry, never leak headers
                err = type(e).__name__
            if i < tries - 1:
                self.sleep(2 ** (i + 1))
        raise ApiError('%s %s failed: %s' % (method, path, err))

    def claim(self, host, running):
        return self.call('POST', '/claim', json={'host': host, 'running': running})

    def input(self, jid):
        return self.call('GET', '/jobs/%s/input' % jid, raw=True)

    def progress(self, jid, stage, done, total):
        return self.call('POST', '/jobs/%s/progress' % jid,
                         json={'stage': stage, 'done': done, 'total': total})

    def rows(self, jid, seq, rows):
        return self.call('POST', '/jobs/%s/rows' % jid, json={'seq': seq, 'rows': rows})

    def result(self, jid, body):
        return self.call('PUT', '/jobs/%s/result' % jid, data=body, ctype='text/csv')

    def complete(self, jid, body):
        return self.call('POST', '/jobs/%s/complete' % jid, json=body)

    def import_job(self, body):
        return self.call('POST', '/import', json=body)
