"""QA extra coverage for CZH-PY-004 (qa-tester, not part of PR #171).
Drives the real cz_agent.Agent + real cz_api.Api over a recording fake HTTP session."""
import builtins
import csv
import io
import json
import os

import pytest

import cz_agent
import cz_api
import czjobdir
import czresult

JID = 'cz_01JCZ0000000000000000000AB'
TOKEN = '_clients_builtwith_pelican_plq_'
NAME = '9800.CZ-cz-01JCZ0000000000000000000AB' + TOKEN + '9800.csv'
STEM = NAME[:-4]
NOW = 1_800_000_000.0
SECRET_URL = 'https://elv.example/signed?x=1'
RESULT_TXT = 'job: https://elv.example/download?X-Amz-Signature=deadbeefSECRETRESULTTXT'
BEARER = 'tok_SUPERSECRETBEARERTOKEN_0123456789abcdef'
HDR = ['elv result', 'website', 'email', 'first_name', 'company_name', 'services', 'examples', 'industry']


class Resp:
    def __init__(self, code, body=None):
        self.status_code, self._b = code, body if body is not None else {'ok': True}
        self.content = json.dumps(self._b).encode()

    def json(self):
        return self._b


class Session:
    """Records (method, path, json, data, headers). `script` maps path-suffix -> list of codes."""

    def __init__(self, progress=None, script=None):
        self.reqs, self.progress, self.script = [], progress or {'ok': True, 'cancel': False}, script or {}

    def request(self, method, url, json=None, data=None, headers=None, timeout=None):
        path = url.split('/api/ingest/customizer', 1)[1]
        self.reqs.append((method, path, json, data, dict(headers or {})))
        for suffix, codes in self.script.items():
            if path.endswith(suffix) and codes:
                c = codes.pop(0)
                if c != 200:
                    return Resp(c, {'ok': False, 'error': 'x'})
        if path.endswith('/progress'):
            return Resp(200, self.progress)
        if path.endswith('/claim'):
            return Resp(200, {'ok': True, 'job': None, 'reason': 'none_queued'})
        if path.endswith('/complete'):
            return Resp(200, {'ok': True, 'state': 'ready'})
        return Resp(200, {'ok': True})


class Shell:
    def __init__(self, units=()):
        self._u, self.stopped = list(units), []

    def units(self):
        return list(self._u)

    def pipelines(self):
        return 0

    def free_gb(self, p):
        return 99.0

    def launch(self, u, c):
        raise AssertionError('no launch expected')

    def stop(self, u):
        self.stopped.append(u)


@pytest.fixture
def mk(tmp_path):
    dnc = tmp_path / 'dnc.txt'
    dnc.write_text(czresult.dnc_hash('c7@d7.com') + '\n')
    clock = {'t': NOW}
    sleeps = []

    def make(session, units=('cz-' + JID,)):
        api = cz_api.Api(base='https://sdr.test', token=BEARER, session=session, sleep=sleeps.append)
        sh = Shell(units)
        ag = cz_agent.Agent(api, sh, root=str(tmp_path / 'cz'), state_dir=str(tmp_path / 'st'),
                            dnc_path=str(dnc), now=lambda: clock['t'])
        return ag, sh
    make.clock, make.sleeps = clock, sleeps
    return make


def job(tmp_path, state=None, log=None, success=False, nrows=0, lock=True):
    d = tmp_path / 'cz' / JID
    p = d / STEM
    p.mkdir(parents=True)
    (d / NAME).write_text('website,email\n')
    (d / 'job.json').write_text(json.dumps({'id': JID, 'csv': NAME, 'launched_at': NOW - 3600}))
    if state is not None:
        (p / 'pipeline_state.json').write_text(json.dumps(state))
    if log is not None:
        (d / (NAME + '.log')).write_text(log)
    if success:
        (d / (NAME + '.success')).write_text('')
    if lock:
        (d / (NAME + '.lock')).write_text('')
        os.utime(d / (NAME + '.lock'), (NOW - 5, NOW - 5))
    (p / 'result.txt').write_text(RESULT_TXT)
    # decoy CSVs that must never be uploaded
    (p / 'VerifiedEmailLeads.csv').write_text('email\nDECOYVERIFIED@x.com\n')
    if nrows:
        (p / 'Results').mkdir()
        (p / 'Results' / 'DECOY_other.csv').write_text('DECOYRESULTS\n')
        with open(p / 'Results' / (STEM + '_personalized.csv'), 'w', newline='', encoding='utf-8') as f:
            w = csv.writer(f)
            w.writerow(HDR)
            for i in range(nrows):
                w.writerow(['ok', 'd%d.com' % i, 'c%d@d%d.com' % (i, i), 'F', 'Co %d' % i, 's', 'e', 'x'])
    return d, p


def paths(s):
    return [(m, p) for m, p, *_ in s.reqs]


# AC1: stage mapping
@pytest.mark.parametrize('state,extra,want', [
    ({'email_deduplication': True}, None, ('verifying', 0, 1)),
    ({'email_verification': True}, None, 'customizing'),
    ({'email_verification': True, 'customization': True, 'ai_sequence': False}, None, ('personalizing', 0, 1)),
    ({'email_verification': True, 'customization': True, 'personalization': True, 'ai_sequence': False},
     None, ('personalizing', 1, 1)),
    ({}, 'crawl', ('crawling', 2, 3)),
])
def test_czh_py_004_qa_stage(tmp_path, state, extra, want):
    d, p = job(tmp_path, state=state)
    if extra == 'crawl':
        nb = p / 'NoEmail' / 'batches'
        nb.mkdir(parents=True)
        (p / 'NoEmail' / 'NoEmailLeads.csv').write_text('h\n' + 'r\n' * 7000)  # 3 chunks of 3000
        for i in (1, 2):
            (nb / ('crawled-%d_completed.txt' % i)).write_text('')
    got = czjobdir.stage(str(d / NAME))
    if isinstance(want, str):
        assert got[0] == want
        order = ['crawling', 'verifying', 'customizing', 'personalizing', 'importing']
        assert order.index(got[0]) >= order.index('verifying')
    else:
        assert got == want


def test_czh_py_004_qa_ai_sequence_false_never_blocks_done(mk, tmp_path):
    job(tmp_path, state={'personalization': True, 'ai_sequence': False}, log='EXIT 0 2026-11-12T00:00:00Z\n',
        success=True, nrows=3)
    ag, _ = mk(Session(), units=())
    assert czjobdir.status(str(tmp_path / 'cz' / JID / NAME)) == 'done'


# AC2: progress throttle 5 min unless stage changed
def test_czh_py_004_qa_progress_throttle(mk, tmp_path):
    d, p = job(tmp_path, state={'email_deduplication': True})
    s = Session()
    ag, _ = mk(s)
    ag.run()
    mk.clock['t'] = NOW + 299
    os.utime(d / (NAME + '.lock'), (mk.clock['t'] - 5,) * 2)
    mk(s)[0].run()
    prog = [r for r in s.reqs if r[1].endswith('/progress')]
    assert len(prog) == 1, 'reposted within 5 min, same stage'
    # stage change inside the window -> posts
    (p / 'pipeline_state.json').write_text(json.dumps({'email_verification': True}))
    mk(s)[0].run()
    prog = [r for r in s.reqs if r[1].endswith('/progress')]
    assert len(prog) == 2 and prog[1][2]['stage'] == 'customizing'
    # same stage, > 5 min later -> posts again
    mk.clock['t'] = NOW + 299 + 301
    os.utime(d / (NAME + '.lock'), (mk.clock['t'] - 5,) * 2)
    mk(s)[0].run()
    assert len([r for r in s.reqs if r[1].endswith('/progress')]) == 3


# AC3 + AC4: done flow, default 500 chunk, order, 503x2 retry same seq, secrets never sent/logged
def test_czh_py_004_qa_done_full_flow(mk, tmp_path, capsys, monkeypatch):
    opened = []
    real_open = builtins.open

    def spy(f, *a, **k):
        opened.append(str(f))
        return real_open(f, *a, **k)
    monkeypatch.setattr(builtins, 'open', spy)
    d, p = job(tmp_path, state={'personalization': True}, log='step\nEXIT 0 2026-11-12T00:00:00Z\n',
               success=True, nrows=1201)
    s = Session(script={'/rows': [200, 503, 503, 200]})  # seq 1 fails twice then OK
    ag, sh = mk(s)
    want = (p / 'Results' / (STEM + '_personalized.csv')).read_bytes()
    ag.run()
    seq = paths(s)
    jp = '/jobs/%s' % JID
    assert seq == [('PUT', jp + '/result'), ('POST', jp + '/progress'),
                   ('POST', jp + '/rows'), ('POST', jp + '/rows'), ('POST', jp + '/rows'), ('POST', jp + '/rows'),
                   ('POST', jp + '/rows'), ('POST', jp + '/complete'), ('POST', '/claim')], seq
    assert s.reqs[0][3] == want and s.reqs[0][4]['Content-Type'] == 'text/csv'
    rows = [r for r in s.reqs if r[1].endswith('/rows')]
    assert [r[2]['seq'] for r in rows] == [0, 1, 1, 1, 2]
    assert [len(r[2]['rows']) for r in rows] == [500, 500, 500, 500, 201]
    assert mk.sleeps == [2, 4]  # backoff
    flat = [x for r in (rows[0], rows[3], rows[4]) for x in r[2]['rows']]
    assert [x['idx'] for x in flat] == list(range(1201))
    assert [x['idx'] for x in flat if x['dnc']] == [7]
    assert s.reqs[-2][2] == {'ok': True, 'rows': 1201, 'chunks': 3,
                             'funnel': {'personalized': 1201, 'personalized_crawled': 0}}
    assert not d.exists()
    out = capsys.readouterr()
    blob = repr(s.reqs) + out.out + out.err
    for secret in ('SECRETRESULTTXT', 'elv.example', 'DECOYVERIFIED', 'DECOYRESULTS'):
        assert secret not in blob, secret
    assert BEARER not in out.out + out.err
    assert not any(f.endswith('result.txt') for f in opened), 'result.txt was opened'


def test_czh_py_004_qa_rows_503_three_times_does_not_complete(mk, tmp_path):
    d, _ = job(tmp_path, state={'personalization': True}, log='EXIT 0 x\n', success=True, nrows=10)
    s = Session(script={'/rows': [503, 503, 503]})
    ag, _ = mk(s)
    ag.run()
    assert not any(r[1].endswith('/complete') for r in s.reqs)
    assert d.exists()  # left for the next cron pass


# AC5: silent fail / exit 1 / vanished unit -> ok:false, <=20 redacted lines
@pytest.mark.parametrize('rc,success,want', [(0, False, 'exit 0 without .success'), (1, False, 'exit 1'),
                                             (1, True, 'exit 1')])
def test_czh_py_004_qa_fail_tail_redacted(mk, tmp_path, capsys, rc, success, want):
    lines = ['line%02d' % i for i in range(30)]
    lines[25] = 'ELV fetch %s done' % SECRET_URL
    lines[26] = 'auth ' + BEARER
    log = '\n'.join(lines) + '\nEXIT %d 2026-11-12T00:00:00Z\n' % rc
    d, _ = job(tmp_path, state={}, log=log, success=success)
    s = Session()
    ag, sh = mk(s)
    ag.run()
    ((_, _, body, _, _),) = [r for r in s.reqs if r[1].endswith('/complete')]
    err = body['error']
    assert body['ok'] is False and want in err and len(err) <= 500
    assert 'elv.example' not in err and 'x=1' not in err and '[url]' in err
    assert BEARER not in err and '[redacted]' in err
    assert 'line10' not in err  # outside the last 20 (log has 31 lines incl. EXIT)
    assert len(err.split(' | ')) - 1 <= 20
    assert not d.exists()
    out = capsys.readouterr().out
    assert 'elv.example' not in out and BEARER not in out
    assert not any(r[1].endswith('/rows') or r[1].endswith('/result') for r in s.reqs)


def test_czh_py_004_qa_vanished_unit(mk, tmp_path):
    d, _ = job(tmp_path, state={}, log='working ' + SECRET_URL + '\n', lock=False)
    s = Session()
    ag, _ = mk(s, units=())
    ag.run()
    body = [r for r in s.reqs if r[1].endswith('/complete')][0][2]
    assert body['ok'] is False and body['error'].startswith('pipeline_died') and 'elv.example' not in body['error']
    assert not d.exists()


# AC6: cancel
def test_czh_py_004_qa_cancel(mk, tmp_path):
    d, _ = job(tmp_path, state={'email_verification': True})
    s = Session(progress={'ok': True, 'cancel': True})
    ag, sh = mk(s)
    ag.run()
    assert sh.stopped == ['cz-' + JID] and not d.exists()
    assert not any(r[1].endswith('/complete') or r[1].endswith('/rows') or r[1].endswith('/result') for r in s.reqs)


def test_czh_py_004_qa_no_result_txt_reference_in_code():
    here = os.path.dirname(os.path.abspath(__file__))
    for fn in ('cz_agent.py', 'czjobdir.py', 'czresult.py', 'cz_api.py'):
        src = open(os.path.join(here, fn)).read()
        code = '\n'.join(l for l in src.splitlines() if not l.lstrip().startswith('#'))
        assert "'result.txt'" not in code and '"result.txt"' not in code, fn
