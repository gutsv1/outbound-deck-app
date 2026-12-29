"""TASK-004-013 host hardening: DNC fails closed (missing / empty / too small list), the
failure reason is the log's real ERROR line(s), failed job dirs are kept 3 days."""
import os

import pytest

import cz_agent
import czjobdir
import czresult
from test_cz_agent import FakeApi, FakeShell, JID, JOB, NAME, NOW, job

OK_LOG = 'EXIT 0 2026-11-12T20:00:00Z\n'


@pytest.fixture(autouse=True)
def _real_floor(monkeypatch):
    monkeypatch.setattr(czresult, 'DNC_MIN', 1000)


def write_dnc(path, n, extra=''):
    hashes = [czresult.dnc_hash('x%d@example.com' % i) for i in range(n)]
    path.write_text(extra + ''.join(h + '\n' for h in hashes))
    return str(path)


def agent(tmp_path, dnc_path, api=None, sh=None, now=NOW):
    api, sh = api or FakeApi(), sh or FakeShell()
    ag = cz_agent.Agent(api, sh, root=str(tmp_path / 'cz'), state_dir=str(tmp_path / 'st'),
                        dnc_path=dnc_path, now=lambda: now)
    return ag, api, sh


def completes(api):
    return [c[1] for c in api.calls if c[0] == 'complete']


# ── 1. DNC fails closed ──
@pytest.mark.parametrize('n,extra', [(0, ''), (999, ''), (0, 'garbage\n# comment\n' * 2000)])
def test_dnc_too_small_or_empty_is_refused(tmp_path, n, extra):
    p = write_dnc(tmp_path / 'dnc.txt', n, extra)
    for fn in (czresult.load_dnc, czresult.check_dnc):
        with pytest.raises(czresult.DncError) as e:
            fn(p)
        assert e.value.code == 'dnc_list_empty'


def test_dnc_at_floor_loads(tmp_path):
    p = write_dnc(tmp_path / 'dnc.txt', 1000, '# header\n')
    assert czresult.check_dnc(p) == 1000 and len(czresult.load_dnc(p)) == 1000


def test_dnc_missing_is_refused(tmp_path):
    with pytest.raises(czresult.DncError) as e:
        czresult.check_dnc(str(tmp_path / 'nope.txt'))
    assert e.value.code == 'dnc_list_missing'


@pytest.mark.parametrize('kind,code', [('missing', 'dnc_list_missing'), ('empty', 'dnc_list_empty')])
def test_done_job_without_valid_dnc_fails_explicitly_no_rows(tmp_path, kind, code):
    d, _ = job(tmp_path, state={'personalization': True}, log=OK_LOG, success=True, result=True)
    p = str(tmp_path / 'nope.txt') if kind == 'missing' else write_dnc(tmp_path / 'dnc.txt', 0)
    ag, api, _ = agent(tmp_path, p, sh=FakeShell(units=['cz-a', 'cz-b', 'cz-c', 'cz-d']))
    ag.run()
    assert not {'result', 'rows', 'progress'} & set(api.names())
    (body,) = completes(api)
    assert body['ok'] is False and body['error'].startswith(code)
    assert not d.exists() and (tmp_path / 'cz' / 'failed' / JID / NAME).exists()


def test_done_job_with_valid_dnc_posts_rows(tmp_path):
    d, _ = job(tmp_path, state={'personalization': True}, log=OK_LOG, success=True, result=True)
    ag, api, _ = agent(tmp_path, write_dnc(tmp_path / 'dnc.txt', 1500), sh=FakeShell(units=['cz-a', 'cz-b', 'cz-c', 'cz-d']))
    ag.run()
    assert 'rows' in api.names() and completes(api) == [{'ok': True, 'rows': 20, 'chunks': 1,
                                                           'funnel': {'personalized': 20, 'personalized_crawled': 3}}]
    assert not (tmp_path / 'cz' / 'failed').exists()


@pytest.mark.parametrize('kind,code', [('missing', 'dnc_list_missing'), ('empty', 'dnc_list_empty')])
def test_claim_without_valid_dnc_fails_before_launch(tmp_path, kind, code):
    p = str(tmp_path / 'nope.txt') if kind == 'missing' else write_dnc(tmp_path / 'dnc.txt', 5)
    ag, api, sh = agent(tmp_path, p, api=FakeApi(queue=[JOB]))
    ag.run()
    assert sh.launched == []
    (body,) = completes(api)
    assert body['ok'] is False and body['error'].startswith(code)


# ── 2. Real failure reason ──
APIFY_LOG = ''.join('[18:%02d:24] ERROR: ScrapingDog returned status 400\n' % i for i in range(10)) + (
    '[21:57:40] INFO: Rescrape Facebook crawling started https://api.apify.com/v2/acts?token=%s\n'
    '[21:58:01] ERROR: Rescrape Facebook crawling failed: ApifyApiError '
    "('Too many outstanding invoices',)\n" % ('T' * 40)) + 'x\n' * 30 + OK_LOG


def test_exit_0_reports_apify_error_not_guessed_label(tmp_path):
    job(tmp_path, state={}, log=APIFY_LOG)
    ag, api, _ = agent(tmp_path, write_dnc(tmp_path / 'dnc.txt', 1000))
    ag.run()
    (body,) = completes(api)
    err = body['error']
    assert err.startswith('pipeline_failed: exit 0 without .success | ')
    assert 'bad company' not in err and 'Too many outstanding invoices' in err
    assert err.endswith("('Too many outstanding invoices',)") and len(err) <= 490
    assert 'TTTT' not in err and 'apify.com' not in err


def test_error_lines_last_n_distinct_redacted(tmp_path):
    p = tmp_path / 'a.log'
    p.write_text('ERROR: a\nINFO ok\nERROR: b www.secret.com/x\nTraceback (most recent call last):\n'
                 '  File "x.py", line 1\napify_client.errors.ApifyApiError: c\nERROR: a\nEXIT 1 z\n')
    assert czjobdir.error_lines(str(p)) == ['ERROR: b [url]', 'apify_client.errors.ApifyApiError: c',
                                            'ERROR: a']
    assert czjobdir.error_lines(str(tmp_path / 'none.log')) == []


def test_no_error_lines_falls_back_to_tail(tmp_path):
    job(tmp_path, state={}, log='step one\nstep two\nEXIT 2 2026-11-12T20:00:00Z\n')
    ag, api, _ = agent(tmp_path, write_dnc(tmp_path / 'dnc.txt', 1000))
    ag.run()
    assert completes(api)[0]['error'] == 'pipeline_failed: exit 2 | step one | step two | EXIT 2 2026-11-12T20:00:00Z'


# ── 3. Failed dirs kept 3 days, cancelled dirs deleted ──
def test_failed_dir_moved_with_full_log_and_not_reaped_again(tmp_path):
    d, _ = job(tmp_path, state={}, log=APIFY_LOG)
    dnc = write_dnc(tmp_path / 'dnc.txt', 1000)
    ag, api, sh = agent(tmp_path, dnc, sh=FakeShell(units=['cz-' + JID]))
    ag.run()
    kept = tmp_path / 'cz' / 'failed' / JID
    assert not d.exists() and (kept / (NAME + '.log')).read_text() == APIFY_LOG
    assert sh.stopped == ['cz-' + JID]
    ag2, api2, _ = agent(tmp_path, dnc, now=NOW + 2 * 86400)  # later passes leave it alone
    ag2.run()
    assert 'complete' not in api2.names() and kept.exists()


def test_refailure_of_requeued_job_replaces_kept_dir(tmp_path):
    old = tmp_path / 'cz' / 'failed' / JID
    old.mkdir(parents=True)
    (old / 'stale.txt').write_text('x')
    job(tmp_path, state={}, log=APIFY_LOG)
    agent(tmp_path, write_dnc(tmp_path / 'dnc.txt', 1000))[0].run()
    assert not (old / 'stale.txt').exists() and (old / (NAME + '.log')).exists()


def test_prune_after_three_days(tmp_path):
    fdir = tmp_path / 'cz' / 'failed'
    for name, age in (('cz_old', 3 * 86400 + 60), ('cz_new', 3 * 86400 - 60)):
        (fdir / name).mkdir(parents=True)
        (fdir / name / 'x.log').write_text('x')
        os.utime(fdir / name, (NOW - age, NOW - age))
    agent(tmp_path, write_dnc(tmp_path / 'dnc.txt', 1000))[0].run()
    assert sorted(os.listdir(fdir)) == ['cz_new']


def test_cancelled_job_still_deleted(tmp_path):
    d, _ = job(tmp_path, state={})
    ag, _, _ = agent(tmp_path, write_dnc(tmp_path / 'dnc.txt', 1000),
                     api=FakeApi(progress=(200, {'ok': True, 'cancel': True})),
                     sh=FakeShell(units=['cz-' + JID]))
    ag.run()
    assert not d.exists() and not (tmp_path / 'cz' / 'failed').exists()
