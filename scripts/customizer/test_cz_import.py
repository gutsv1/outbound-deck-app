"""`cz_agent.py import`: an already-personalized legacy batch -> a ready job (2026-11-13).
FakeApi records calls; the real czresult mapper + DNC check run on the fixture."""
import os

import pytest

import cz_agent
import czresult
from test_cz_agent import FX, JID, FakeApi

PERSO = os.path.join(FX, 'personalized_9101.csv')


class ImportApi(FakeApi):
    def __init__(self, code=201, **resp):
        super().__init__(**resp)
        self.code = code

    def import_job(self, body):
        self.calls.append(('import', body))
        if self.code != 201:
            return self.code, {'ok': False, 'error': 'invalid_profile'}
        return 201, {'ok': True, 'job': {'id': JID}}


def dnc_file(tmp_path, emails=()):
    p = tmp_path / 'dnc.txt'
    p.write_text('\n'.join([czresult.dnc_hash('nobody@x.com')] + [czresult.dnc_hash(e) for e in emails]) + '\n')
    return str(p)


def test_import_posts_the_same_result_rows_complete_as_a_pipeline_job(tmp_path):
    rows = czresult.read_result(PERSO, set())
    api = ImportApi()
    jid, why = cz_agent.import_file(api, PERSO, 'inlume', dnc_file(tmp_path), host='lg')
    assert jid == JID and why == 'ready, %d rows' % len(rows)
    assert api.names() == ['import', 'result', 'progress', 'rows', 'complete']
    assert api.calls[0][1] == {'profile': 'inlume', 'rows': len(rows), 'filename': 'personalized_9101.csv', 'host': 'lg'}
    assert api.calls[-1][1] == {'ok': True, 'rows': len(rows), 'chunks': 1}
    with open(PERSO, 'rb') as f:
        assert api.calls[1][1] == f.read()


def test_dnc_is_checked_before_any_job_exists(tmp_path):
    api = ImportApi()
    with pytest.raises(czresult.DncError):
        cz_agent.import_file(api, PERSO, 'inlume', str(tmp_path / 'missing.txt'))
    assert api.calls == []


def test_dnc_rows_are_flagged(tmp_path):
    first = czresult.read_result(PERSO, set())[0]['email']
    api = ImportApi()
    sent = []
    api.rows = lambda jid, seq, rows: (sent.extend(rows), (200, {'ok': True}))[1]
    cz_agent.import_file(api, PERSO, 'inlume', dnc_file(tmp_path, [first]))
    assert sent[0]['dnc'] is True and not any(r['dnc'] for r in sent[1:])


def test_server_refusal_and_bad_profile(tmp_path):
    with pytest.raises(cz_agent.AgentError):
        cz_agent.import_file(ImportApi(code=400), PERSO, 'inlume', dnc_file(tmp_path))
    with pytest.raises(cz_agent.AgentError):
        cz_agent.import_file(ImportApi(), PERSO, 'nope', dnc_file(tmp_path))


def test_upload_error_fails_the_created_job(tmp_path):
    api = ImportApi()
    api.result = lambda jid, body: (500, {})
    with pytest.raises(cz_agent.AgentError):
        cz_agent.import_file(api, PERSO, 'inlume', dnc_file(tmp_path))
    assert api.calls[-1][0] == 'complete' and api.calls[-1][1]['ok'] is False
    assert api.calls[-1][1]['error'].startswith('import_failed: ')
