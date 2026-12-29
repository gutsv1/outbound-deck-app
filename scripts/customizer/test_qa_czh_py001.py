"""QA extra checks for CZH-PY-001 (independent of the dev's test_czresult.py)."""
import csv
import hashlib
import json
import os

import pytest

import cz_agent
import czresult
from test_cz_agent import FakeApi, FakeShell, JID, NOW

FX = os.path.join(os.path.dirname(__file__), 'fixtures', 'personalized_9101.csv')
MAPPED = {'company_name', 'website', 'email', 'first_name', 'services', 'examples', 'elv result'}
KEYS = {'idx', 'company', 'website', 'email', 'first_name', 'services', 'examples', 'elv_result', 'dnc', 'raw', 'phone'}


def src_rows():
    with open(FX, encoding='utf-8-sig', newline='') as f:
        return list(csv.DictReader(f))


def ab_load_hash(email):
    # exact ab_load.py expression: rows() strips values, then e = r.get('email','').lower()
    e = (email or '').strip().lower()
    return hashlib.sha256(e.encode()).hexdigest()[:20]


def test_czh_py_001_qa_every_row_maps_field_by_field():
    src = src_rows()
    out = czresult.read_result(FX, set())
    assert len(out) == len(src) == 20
    assert [r['idx'] for r in out] == list(range(len(src)))
    for s, r in zip(src, out):
        assert set(r) == KEYS
        assert r['company'] == s['company_name'].strip()
        assert r['website'] == s['website'].strip()
        assert r['email'] == s['email'].strip()
        assert r['first_name'] == s['first_name'].strip()
        assert r['services'] == s['services'].strip()
        assert r['examples'] == s['examples'].strip()
        assert r['elv_result'] == s['elv result'].strip()  # value preserved verbatim
        assert r['dnc'] is False
        assert not (set(r['raw']) & MAPPED)
        assert set(r['raw']) == set(s) - MAPPED and len(r['raw']) <= 40
        for k in r['raw']:
            assert r['raw'][k] == s[k].strip()
    assert {r['elv_result'] for r in out} == {'ok', 'ok_for_all', 'smtp_protocol'}
    json.dumps(out)  # must be JSON-serialisable for the rows POST


def test_czh_py_001_qa_dnc_hash_parity_with_ab_load_all_fixture_emails(tmp_path):
    src = src_rows()
    for s in src:
        e = s['email']
        for variant in (e, e.upper(), ' %s ' % e.title()):
            assert czresult.dnc_hash(variant) == ab_load_hash(e)
    hits = {1, 7, 19}
    dnc = tmp_path / 'dnc.txt'
    # ab_load reads with .read().split(): whitespace-separated hashes, no comments
    dnc.write_text('\n'.join(ab_load_hash(src[i]['email'].upper()) for i in hits) + '\n')
    out = czresult.read_result(FX, czresult.load_dnc(str(dnc)))
    assert {r['idx'] for r in out if r['dnc']} == hits
    ab_set = set(open(dnc).read().split())
    assert {i for i, s in enumerate(src) if ab_load_hash(s['email']) in ab_set} == hits


def test_czh_py_001_qa_mixed_case_email_in_csv_is_flagged(tmp_path):
    p = tmp_path / 'p.csv'
    p.write_text('elv result,website,email,company_name,services,examples\r\n'
                 'ok,x.com, Jane.DOE@X.com ,X,s,e\r\nok,y.com,,Y,s,e\r\n', encoding='utf-8')
    dnc = tmp_path / 'dnc.txt'
    dnc.write_text(hashlib.sha256(b'jane.doe@x.com').hexdigest()[:20] + '\n'
                   + hashlib.sha256(b'').hexdigest()[:20] + '\n')
    a, b = czresult.read_result(str(p), czresult.load_dnc(str(dnc)))
    assert a['dnc'] is True and a['email'] == 'Jane.DOE@X.com'
    assert b['dnc'] is False  # empty email never flagged


def test_czh_py_001_qa_missing_dnc_behaviour_through_agent(tmp_path):
    """Missing dnc.txt: no rows posted, the job is failed explicitly."""
    with pytest.raises(czresult.DncError):
        czresult.load_dnc(str(tmp_path / 'nope.txt'))
    ag, api, d = _done_job(tmp_path, 3, dnc_path=str(tmp_path / 'nope.txt'))
    ag.run()  # must not crash the poller
    assert 'rows' not in api.names() and 'result' not in api.names()
    assert [c[1] for c in api.calls if c[0] == 'complete'] == [{'ok': False, 'error': 'dnc_list_missing'}]
    assert not os.path.isdir(d)  # parked under failed/


def _done_job(tmp_path, n, dnc_path):
    root = tmp_path / 'cz'
    d = root / JID
    stem = '9800.CZ-x_clients_builtwith_pelican_plq_9800'
    res = d / stem / 'Results'
    res.mkdir(parents=True)
    with open(res / (stem + '_personalized.csv'), 'w', newline='') as f:
        w = csv.writer(f)
        w.writerow(['elv result', 'website', 'email', 'company_name', 'services', 'examples'])
        for i in range(n):
            w.writerow(['ok', 'd%d.com' % i, 'a%d@d%d.com' % (i, i), 'C%d' % i, 's', 'e'])
    (d / (stem + '.csv')).write_text('x')
    (d / (stem + '.csv.log')).write_text('EXIT 0 2026-11-12T00:00:00Z\n')
    (d / (stem + '.csv.success')).write_text('')
    (d / 'job.json').write_text(json.dumps({'id': JID, 'csv': stem + '.csv', 'launched_at': NOW, 'rows': n,
                                            'kind': 'normalized'}))
    api = FakeApi()
    sh = FakeShell(units=['cz-a', 'cz-b'])  # block claims
    ag = cz_agent.Agent(api, sh, root=str(root), state_dir=str(tmp_path / 'st'), dnc_path=dnc_path,
                        now=lambda: NOW)
    return ag, api, str(d)


@pytest.mark.parametrize('n,chunks', [(1, 1), (500, 1), (501, 2), (1201, 3)])
def test_czh_py_001_qa_chunking_le_500_seq_0_to_k(tmp_path, n, chunks):
    dnc = tmp_path / 'dnc.txt'
    dnc.write_text(czresult.dnc_hash('nobody@example.com') + '\n')
    ag, api, d = _done_job(tmp_path, n, str(dnc))
    ag.run()
    rows = [c for c in api.calls if c[0] == 'rows']
    assert [c[1] for c in rows] == list(range(chunks))
    assert all(c[2] <= 500 for c in rows) and sum(c[2] for c in rows) == n
    comp = [c for c in api.calls if c[0] == 'complete'][-1][1]
    assert comp == {'ok': True, 'rows': n, 'chunks': chunks, 'funnel': {'personalized': n, 'personalized_crawled': 0}}
    assert not os.path.exists(d)
