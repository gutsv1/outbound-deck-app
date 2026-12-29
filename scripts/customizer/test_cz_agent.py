"""CZH-PY-003 (claim guards + launch) and CZH-PY-004 (job dir -> progress/done/failed/cancel).
No network, no systemd: FakeApi / FakeShell record every call."""
import json
import os
import shutil

import pytest

import cz_agent
import czresult

FX = os.path.join(os.path.dirname(__file__), 'fixtures')
JID = 'cz_01JCZ0000000000000000000AB'
TOKEN = '_clients_builtwith_pelican_plq_'
NOW = 1_800_000_000.0
JOB = {'id': JID, 'profile': 'plq', 'source': 'builtwith', 'filename_token': TOKEN, 'input_rows': 3}


class FakeApi:
    def __init__(self, queue=(), **resp):
        self.calls = []
        self.resp = resp
        self.queue = [dict(j) for j in queue]

    def _r(self, name, default):
        r = self.resp.get(name, default)
        return r.pop(0) if isinstance(r, list) else r

    def claim(self, host, running):
        self.calls.append(('claim', running))
        job = self.queue.pop(0) if self.queue else None
        return 200, {'ok': True, 'job': job, 'reason': None if job else 'none_queued'}

    def input(self, jid):
        self.calls.append(('input', jid))
        with open(os.path.join(FX, 'bw_raw.csv'), 'rb') as f:
            return 200, f.read()

    def progress(self, jid, stage, done, total):
        self.calls.append(('progress', stage, done, total))
        return self._r('progress', (200, {'ok': True, 'cancel': False}))

    def rows(self, jid, seq, rows):
        self.calls.append(('rows', seq, len(rows)))
        return 200, {'ok': True, 'inserted': len(rows)}

    def result(self, jid, body):
        self.calls.append(('result', body))
        return 200, {'ok': True}

    def complete(self, jid, body):
        self.calls.append(('complete', body))
        return self._r('complete', (200, {'ok': True, 'state': 'ready'}))

    def names(self):
        return [c[0] for c in self.calls]


class FakeShell:
    def __init__(self, units=(), pipelines=0, free=50.0):
        self._units, self._pipes, self._free = list(units), pipelines, free
        self.launched, self.stopped = [], []

    def units(self):
        return list(self._units)

    def pipelines(self):
        return self._pipes

    def free_gb(self, path):
        return self._free

    def launch(self, unit, csv_path):
        self.launched.append((unit, csv_path))

    def stop(self, unit):
        self.stopped.append(unit)


@pytest.fixture
def env(tmp_path):
    dnc = tmp_path / 'dnc.txt'
    dnc.write_text(czresult.dnc_hash('contact5@example-05.com') + '\n')

    def make(api=None, sh=None):
        api, sh = api or FakeApi(), sh or FakeShell()
        ag = cz_agent.Agent(api, sh, root=str(tmp_path / 'cz'), state_dir=str(tmp_path / 'state'),
                            dnc_path=str(dnc), now=lambda: NOW)
        return ag, api, sh
    return make


# ── CZH-PY-003: claim guards ──
@pytest.mark.parametrize('sh,why', [
    (FakeShell(units=['cz-a', 'cz-b', 'cz-c', 'cz-d']), 'local cz units 4'),
    (FakeShell(pipelines=8), 'host pipelines 8'),
    (FakeShell(free=9.9), 'free disk 9.9 GB'),
])
def test_czh_py_003_refuses_to_claim(env, sh, why):
    ag, api, sh = env(sh=sh)
    assert ag.claim_loop() == why
    assert api.calls == [] and sh.launched == []


def test_czh_py_003_claims_into_empty_dir_and_launches(env, tmp_path):
    ag, api, sh = env(api=FakeApi(queue=[JOB]), sh=FakeShell(units=['cz-o1', 'cz-o2', 'cz-o3', 'not-ours']))
    stale = tmp_path / 'cz' / JID / 'Results'
    stale.mkdir(parents=True)
    (stale / 'old_personalized.csv').write_text('stale')
    ag.claim_loop()
    assert api.names() == ['claim', 'input']  # 4 units after launch -> no second claim
    assert api.calls[0] == ('claim', 3)
    ((unit, path),) = sh.launched
    assert unit == 'cz-' + JID
    name = os.path.basename(path)
    assert name == '9800.CZ-cz-01JCZ0000000000000000000AB_clients_builtwith_pelican_plq_9800.csv'
    parts = name[:-4].split('_')
    assert parts[-5:-1] == ['clients', 'builtwith', 'pelican', 'plq'] and len(parts) == 6
    assert sorted(os.listdir(tmp_path / 'cz' / JID)) == sorted(['job.json', name])
    with open(path) as f:
        assert f.readline().strip().startswith('website,email,first_name')
    # second claim in the same pass: 4 units now -> stops, counter advanced
    assert ag.can_claim() == 'local cz units 4'
    assert ag.next_num() == 9801


def test_czh_py_003_bad_token_fails_job(env):
    ag, api, sh = env(api=FakeApi(queue=[JOB]))
    api.queue[0]['filename_token'] = '_../../etc_'
    ag.claim_loop()
    assert sh.launched == []
    complete = [c for c in api.calls if c[0] == 'complete'][0][1]
    assert complete['ok'] is False and 'normalize_failed' in complete['error']


# ── CZH-PY-004: job dirs ──
NAME = '9800.CZ-cz-01JCZ0000000000000000000AB' + TOKEN + '9800.csv'
STEM = NAME[:-4]


def job(tmp_path, state=None, log=None, success=False, lock_age=10, meta=None, result=False):
    d = tmp_path / 'cz' / JID
    p = d / STEM
    p.mkdir(parents=True)
    (d / NAME).write_text('website,email\n')
    (d / 'job.json').write_text(json.dumps(dict({'id': JID, 'csv': NAME, 'launched_at': NOW - 3600}, **(meta or {}))))
    if state is not None:
        (p / 'pipeline_state.json').write_text(json.dumps(state))
    if log is not None:
        (d / (NAME + '.log')).write_text(log)
    if success:
        (d / (NAME + '.success')).write_text('')
    if lock_age is not None:
        (d / (NAME + '.lock')).write_text('')
        os.utime(d / (NAME + '.lock'), (NOW - lock_age, NOW - lock_age))
    (p / 'result.txt').write_text('https://signed.example/secret?sig=x')
    if result:
        (p / 'Results').mkdir()
        shutil.copy(os.path.join(FX, 'personalized_9101.csv'), p / 'Results' / (STEM + '_personalized.csv'))
    return d, p


def test_czh_py_004_stage_markers_to_progress(env, tmp_path):
    d, p = job(tmp_path, state={'email_deduplication': True, 'email_verification': True, 'ai_sequence': False})
    for i in (1, 2):
        (p / 'WithEmailBatches' / str(i) / 'Results').mkdir(parents=True)
    (p / 'WithEmailBatches' / '1' / 'Results' / 'customization_completed.txt').write_text('')
    ag, api, sh = env(sh=FakeShell(units=['cz-' + JID]))
    ag.run()
    assert api.calls == [('progress', 'customizing', 1, 2), ('claim', 1)]
    # same stage within 5 min -> no repeat post
    ag.run()
    assert api.names() == ['progress', 'claim', 'claim'] and d.exists()


def test_czh_py_004_crawl_progress_and_stale_lock(env, tmp_path):
    d, p = job(tmp_path, state={'email_crawling': False})
    (p / 'NoEmail' / 'batches').mkdir(parents=True)
    (p / 'NoEmail' / 'NoEmailLeads.csv').write_text('h\n' + 'x\n' * 4500)
    (p / 'NoEmail' / 'batches' / 'crawled-1_completed.txt').write_text('')
    ag, api, _ = env(sh=FakeShell(units=['cz-' + JID]))
    ag.run()
    assert api.calls == [('progress', 'crawling', 1, 2), ('claim', 1)]
    os.utime(d / (NAME + '.lock'), (NOW - 900, NOW - 900))  # hung: no heartbeat
    ag2, api2, _ = env(sh=FakeShell(units=['cz-' + JID]))
    meta = json.loads((d / 'job.json').read_text())
    meta['last_stage'] = None
    (d / 'job.json').write_text(json.dumps(meta))
    ag2.run()
    assert api2.names() == ['claim']


def test_czh_py_004_cancel_stops_unit_and_removes_dir(env, tmp_path):
    d, _ = job(tmp_path, state={})
    ag, api, sh = env(api=FakeApi(progress=(200, {'ok': True, 'cancel': True})),
                      sh=FakeShell(units=['cz-' + JID]))
    ag.run()
    assert sh.stopped == ['cz-' + JID] and not d.exists()


def test_czh_py_004_done_uploads_result_rows_complete(env, tmp_path, monkeypatch):
    monkeypatch.setattr(cz_agent, 'CHUNK', 8)
    d, p = job(tmp_path, state={'personalization': True}, log='x\nEXIT 0 2026-11-12T20:00:00Z\n',
               success=True, result=True)
    sent = []
    api = FakeApi(complete=[(409, {'ok': False, 'error': 'rows_mismatch', 'have': 19, 'want': 20,
                                   'state': 'running'}), (200, {'ok': True, 'state': 'ready'})])
    orig = api.rows
    api.rows = lambda jid, seq, rows: (sent.append(rows), orig(jid, seq, rows))[1]
    ag, _, sh = env(api=api)
    want = (p / 'Results' / (STEM + '_personalized.csv')).read_bytes()
    ag.run()
    assert api.calls[0] == ('result', want)  # only the personalized file, never result.txt
    assert api.calls[1] == ('progress', 'importing', 0, 20)
    assert [c for c in api.calls if c[0] == 'rows'] == [('rows', 0, 8), ('rows', 1, 8), ('rows', 2, 4)] * 2
    assert api.calls[-2:] == [('complete', {'ok': True, 'rows': 20, 'chunks': 3,
                                            'funnel': {'personalized': 20, 'personalized_crawled': 3}}), ('claim', 0)]
    flat = [r for ch in sent[:3] for r in ch]
    assert [r['idx'] for r in flat] == list(range(20)) and [r['idx'] for r in flat if r['dnc']] == [4]
    assert not d.exists()


@pytest.mark.parametrize('log,success,want', [
    ('boom https://elv.example/job?sig=abc123 failed\nEXIT 0 2026-11-12T20:00:00Z\n', False, 'without .success'),
    ('Traceback\nKeyError: www.secret-host.com/x\nEXIT 1 2026-11-12T20:00:00Z\n', False, 'exit 1'),
])
def test_czh_py_004_failure_reports_redacted_tail(env, tmp_path, log, success, want):
    d, _ = job(tmp_path, state={}, log=log, success=success)
    ag, api, sh = env(sh=FakeShell(units=['cz-' + JID]))
    ag.run()
    ((name, body),) = [c for c in api.calls if c[0] == 'complete']
    assert body['ok'] is False and want in body['error'] and '[url]' in body['error']
    assert 'sig=abc123' not in body['error'] and 'secret-host' not in body['error']
    assert len(body['error']) <= 500 and not d.exists() and sh.stopped == ['cz-' + JID]


def test_czh_py_004_unit_gone_without_exit_is_failed(env, tmp_path):
    d, _ = job(tmp_path, state={}, log='working\n')
    ag, api, _ = env(sh=FakeShell(units=[]))
    ag.run()
    body = [c for c in api.calls if c[0] == 'complete'][0][1]
    assert body['ok'] is False and body['error'].startswith('pipeline_died') and not d.exists()


# ── TASK-004-007: a job launched this pass counts toward the 8-pipeline budget ──
def test_czh_py_003_launch_counts_toward_host_pipelines(env):
    job2 = dict(JOB, id='cz_01JCZ0000000000000000000AC')
    ag, api, sh = env(api=FakeApi(queue=[JOB, job2]), sh=FakeShell(pipelines=7))
    assert ag.claim_loop() == 'host pipelines 8'  # 7 + the one just launched; pgrep lags
    assert [u for u, _ in sh.launched] == ['cz-' + JID]
    assert api.names() == ['claim', 'input']


def test_czh_py_003_pgrep_seeing_the_launch_is_not_double_counted(env):
    class Seen(FakeShell):
        def launch(self, unit, csv_path):
            super().launch(unit, csv_path)
            self._pipes += 1
    job2 = dict(JOB, id='cz_01JCZ0000000000000000000AC')
    ag, api, sh = env(api=FakeApi(queue=[JOB, job2]), sh=Seen(pipelines=6))
    ag.claim_loop()
    assert len(sh.launched) == 2  # 6 -> 7 (seen by pgrep and counted once) -> 8


# ── TASK-004-007: rows requests are capped by size as well as by row count ──
def _wide(i, kb):
    return {'idx': i, 'email': 'a%d@x.com' % i, 'raw': {'Notes': 'x' * (kb * 1024)}}


def test_czh_py_004_chunk_rows_caps_bytes_keeps_order_and_idx():
    rows = [_wide(i, 5) for i in range(600)]  # ~5 KB each -> ~3 MB in all
    chunks = cz_agent.chunk_rows(rows)
    for ch in chunks:
        assert len(ch) <= cz_agent.CHUNK
        body = json.dumps({'seq': 999, 'rows': ch}).encode('utf-8')
        assert len(body) <= cz_agent.CHUNK_BYTES
    assert len(chunks) > 2 and all(len(c) < 500 for c in chunks)
    assert [r['idx'] for c in chunks for r in c] == list(range(600))
    assert cz_agent.chunk_rows(rows) == chunks  # deterministic -> stable seq on retry
    small = [{'idx': i} for i in range(1201)]
    assert [len(c) for c in cz_agent.chunk_rows(small)] == [500, 500, 201]
    huge = [_wide(0, 1), _wide(1, 1200), _wide(2, 1)]
    assert [[r['idx'] for r in c] for c in cz_agent.chunk_rows(huge)] == [[0], [1], [2]]
    assert cz_agent.chunk_rows([]) == []


def test_czh_py_004_finish_sends_size_capped_chunks_with_stable_seq(env, tmp_path, monkeypatch):
    monkeypatch.setattr(cz_agent, 'CHUNK_BYTES', 1500)
    d, p = job(tmp_path, state={'personalization': True}, log='x\nEXIT 0 2026-11-12T20:00:00Z\n',
               success=True, result=True)
    sent = []
    api = FakeApi(complete=[(409, {'ok': False, 'error': 'rows_mismatch', 'have': 1, 'want': 20,
                                   'state': 'running'}), (200, {'ok': True, 'state': 'ready'})])
    orig = api.rows
    api.rows = lambda jid, seq, rows: (sent.append((seq, [r['idx'] for r in rows])), orig(jid, seq, rows))[1]
    ag, _, _ = env(api=api)
    ag.run()
    half = len(sent) // 2
    assert half > 1 and sent[:half] == sent[half:]  # the retry re-sends identical seq -> idx
    assert [s for s, _ in sent[:half]] == list(range(half))
    assert [i for _, ix in sent[:half] for i in ix] == list(range(20))
    ((_, body),) = [c for c in api.calls if c[0] == 'complete'][-1:]
    assert body == {'ok': True, 'rows': 20, 'chunks': half, 'funnel': {'personalized': 20, 'personalized_crawled': 3}}
    assert not d.exists()
