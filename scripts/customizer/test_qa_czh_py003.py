"""QA extra coverage for CZH-PY-003. Not part of the PR.
Covers what test_cz_agent.py leaves out: boundaries (7 pipelines / 10.0 GB claim), the REAL
Shell with subprocess.run + shutil.disk_usage monkeypatched, {job:null} -> main() exit 0,
counter range/persistence, every profile token, and the legacy work path."""
import os
import subprocess
import types

import pytest

import cz_agent
import czresult
from test_cz_agent import FakeApi, FakeShell, JID, JOB, NOW

ULID = '01JCZ0000000000000000000AB'


@pytest.fixture
def env(tmp_path):
    dnc = tmp_path / 'dnc.txt'
    dnc.write_text(czresult.dnc_hash('nobody@example.com') + '\n')

    def make(api=None, sh=None):
        api, sh = api or FakeApi(), sh or FakeShell()
        ag = cz_agent.Agent(api, sh, root=str(tmp_path / 'cz'), state_dir=str(tmp_path / 'state'),
                            dnc_path=str(dnc), now=lambda: NOW)
        return ag, api, sh
    return make


# ── AC1-3 boundaries via FakeShell ──
@pytest.mark.parametrize('kw,claims', [
    (dict(units=['cz-a', 'cz-b', 'cz-c', 'cz-d']), False),
    (dict(units=['cz-a', 'cz-b', 'cz-c']), True),
    (dict(units=['cz-a', 'cz-b', 'cz-c', 'other-x', 'other-y']), True),  # non cz-* units not counted
    (dict(pipelines=8), False),
    (dict(pipelines=9), False),
    (dict(pipelines=7), True),
    (dict(free=9.9), False),
    (dict(free=9.999), False),
    (dict(free=10.0), True),
])
def test_czh_py_003_qa_guard_boundaries(env, kw, claims):
    ag, api, sh = env(api=FakeApi(queue=[JOB]), sh=FakeShell(**kw))
    ag.claim_loop()
    assert ('claim' in api.names()) is claims
    assert bool(sh.launched) is claims


# ── Real Shell: subprocess.run / shutil.disk_usage mocked ──
class Proc:
    def __init__(self, systemctl_out='', pgrep_out='0\n'):
        self.systemctl_out, self.pgrep_out, self.calls = systemctl_out, pgrep_out, []

    def __call__(self, cmd, **kw):
        self.calls.append((list(cmd), kw))
        out = ''
        if cmd[0] == 'systemctl' and cmd[1] == 'list-units':
            out = self.systemctl_out
        elif cmd[0] == 'pgrep':
            out = self.pgrep_out
        return subprocess.CompletedProcess(cmd, 0, stdout=out, stderr='')


SYSTEMCTL_TWO = ('cz-cz_01JAAA0000000000000000000A.service loaded active running '
                 '/usr/bin/bash run_cz.sh /x.csv\n'
                 'cz-cz_01JBBB0000000000000000000B.service loaded active running '
                 '/usr/bin/bash run_cz.sh /y.csv\n')
SYSTEMCTL_ONE = SYSTEMCTL_TWO.splitlines(True)[0]
SYSTEMCTL_FOUR = SYSTEMCTL_TWO + SYSTEMCTL_TWO.replace('AAA', 'CCC').replace('BBB', 'EEE')
SYSTEMCTL_THREE = ''.join(SYSTEMCTL_FOUR.splitlines(True)[:3])


def real(monkeypatch, tmp_path, systemctl_out='', pgrep_out='0\n', free_bytes=50e9):
    proc = Proc(systemctl_out, pgrep_out)
    monkeypatch.setattr(cz_agent.subprocess, 'run', proc)
    disk = []
    monkeypatch.setattr(cz_agent.shutil, 'disk_usage',
                        lambda p: disk.append(p) or types.SimpleNamespace(total=200e9, used=1, free=free_bytes))
    return proc, disk


def run_real(tmp_path, api):
    dnc = tmp_path / 'dnc_real.txt'
    dnc.write_text(czresult.dnc_hash('nobody@example.com') + '\n')
    ag = cz_agent.Agent(api, cz_agent.Shell(), root=str(tmp_path / 'cz'),
                        state_dir=str(tmp_path / 'state'), dnc_path=str(dnc), now=lambda: NOW)
    return ag, ag.claim_loop()


def test_czh_py_003_qa_real_shell_four_units_no_claim(monkeypatch, tmp_path):
    proc, _ = real(monkeypatch, tmp_path, systemctl_out=SYSTEMCTL_FOUR)
    api = FakeApi(queue=[JOB])
    ag, why = run_real(tmp_path, api)
    assert why == 'local cz units 4' and api.calls == []
    assert proc.calls[0][0] == ['systemctl', 'list-units', '--plain', '--no-legend', 'cz-*']
    assert not any(c[0][0] == 'systemd-run' for c in proc.calls)


def test_czh_py_003_qa_real_shell_pgrep_8_no_claim_7_claims(monkeypatch, tmp_path):
    proc, _ = real(monkeypatch, tmp_path, pgrep_out='8\n')
    api = FakeApi(queue=[JOB])
    _, why = run_real(tmp_path, api)
    assert why == 'host pipelines 8' and api.calls == []
    assert ['pgrep', '-fc', 'python AutomaticPipelineV2.py'] in [c[0] for c in proc.calls]

    proc, _ = real(monkeypatch, tmp_path, pgrep_out='7\n')
    api = FakeApi(queue=[JOB])
    run_real(tmp_path, api)
    assert api.names()[:2] == ['claim', 'input']


def test_czh_py_003_qa_real_shell_pgrep_empty_output_is_zero(monkeypatch, tmp_path):
    # pgrep -c prints "0" and rc 1 when nothing matches; empty stdout must not crash
    real(monkeypatch, tmp_path, pgrep_out='')
    assert cz_agent.Shell().pipelines() == 0


def test_czh_py_003_qa_real_shell_disk(monkeypatch, tmp_path):
    _, disk = real(monkeypatch, tmp_path, free_bytes=9.9e9)
    api = FakeApi(queue=[JOB])
    _, why = run_real(tmp_path, api)
    assert why == 'free disk 9.9 GB' and api.calls == []
    assert disk == [str(tmp_path / 'cz')]  # measured on the job root's filesystem

    real(monkeypatch, tmp_path, free_bytes=10e9)
    api = FakeApi(queue=[JOB])
    run_real(tmp_path, api)
    assert 'claim' in api.names()


def test_czh_py_003_qa_real_shell_launch_argv(monkeypatch, tmp_path):
    proc, _ = real(monkeypatch, tmp_path, systemctl_out=SYSTEMCTL_THREE)
    monkeypatch.delenv('CZ_ROWS', raising=False)
    api = FakeApi(queue=[JOB, dict(JOB, id='cz_01JDDD0000000000000000000D')])
    ag, _ = run_real(tmp_path, api)
    runs = [c for c in proc.calls if c[0][0] == 'systemd-run']
    assert len(runs) == 1, 'second job must not be claimed: 3 existing + 1 launched = 4'
    argv, kw = runs[0]
    assert argv[:2] == ['systemd-run', '--unit=cz-' + JID]
    assert '--collect' in argv
    i = argv.index('bash')
    assert argv[i + 1] == os.path.join(cz_agent.HOME, 'run_cz.sh') and os.path.isabs(argv[i + 1])
    csv = argv[i + 2]
    assert os.path.isabs(csv) and os.path.isfile(csv) and len(argv) == i + 3
    assert kw.get('check') is True
    assert 'legacy_20261105/work' not in csv
    assert api.calls[0] == ('claim', 3)


# ── AC4: {job:null} -> nothing launched, main() exits 0 ──
def test_czh_py_003_qa_main_job_null_exit_0(monkeypatch, tmp_path):
    proc, _ = real(monkeypatch, tmp_path)
    claims = []

    class NullApi(FakeApi):
        def __init__(self):
            super().__init__()

    def fake_api():
        a = NullApi()
        claims.append(a)
        return a

    import cz_api
    monkeypatch.setattr(cz_api, 'Api', fake_api)
    monkeypatch.setattr(cz_agent, 'ROOT', str(tmp_path / 'cz'))
    # Agent default root is bound at def time; patch the default as main() would use it
    monkeypatch.setattr(cz_agent.Agent.__init__, '__defaults__',
                        (str(tmp_path / 'cz'), str(tmp_path / 'state')) + cz_agent.Agent.__init__.__defaults__[2:])
    assert cz_agent.main() == 0
    assert claims[0].names() == ['claim']
    assert not any(c[0][0] == 'systemd-run' for c in proc.calls)
    assert os.listdir(tmp_path / 'cz') == []


# ── AC5: counter range + persistence, label has no '_', tokens per profile ──
def test_czh_py_003_qa_counter_range_and_persisted(env, tmp_path):
    ag, _, _ = env()
    (tmp_path / 'state').mkdir()
    (tmp_path / 'state' / 'counter').write_text('99')
    assert ag.next_num() == 9899
    assert (tmp_path / 'state' / 'counter').read_text() == '100'
    assert ag.next_num() == 9800
    nums = [ag.next_num() for _ in range(250)]
    assert all(9800 <= n <= 9899 for n in nums)


@pytest.mark.parametrize('profile,source,token', [
    ('plq', 'builtwith', '_clients_builtwith_pelican_plq_'),
    ('plq', 'storeleads', '_clients_storeleads_pelican_plq_'),
    ('wp', 'builtwith', '_customers_builtwith_westpeak_wp-general_'),
    ('wp', 'storeleads', '_customers_storeleads_westpeak_wp-general_'),
    ('bryt', 'builtwith', '_customers_builtwith_bryt_bryt_'),
    ('bryt', 'storeleads', '_customers_storeleads_bryt_bryt_'),
])
def test_czh_py_003_qa_filename_per_profile(env, tmp_path, profile, source, token):
    job = dict(JOB, profile=profile, source=source, filename_token=token)
    ag, api, sh = env(api=FakeApi(queue=[job]))
    (tmp_path / 'state').mkdir()
    (tmp_path / 'state' / 'counter').write_text('5')
    ag.claim_loop()
    ((unit, path),) = sh.launched
    name = os.path.basename(path)
    assert name == '9805.CZ-cz-' + ULID + token + '9805.csv'
    label = name.split('_')[0]
    assert label == '9805.CZ-cz-' + ULID and '_' not in label
    parts = name[:-4].split('_')
    assert parts[1:5] == token.strip('_').split('_') and parts[5] == '9805'
    assert (tmp_path / 'state' / 'counter').read_text() == '6'


def test_czh_py_003_qa_stale_dir_fully_emptied(env, tmp_path):
    """Every stale artefact (Results/, WithEmailBatches/, .success, .log) is gone before launch."""
    ag, api, sh = env(api=FakeApi(queue=[JOB]))
    d = tmp_path / 'cz' / JID
    old = d / '9800.CZ-cz-x_clients_builtwith_pelican_plq_9800'
    (old / 'Results').mkdir(parents=True)
    (old / 'WithEmailBatches').mkdir()
    (d / 'Results').mkdir()
    (d / 'Results' / 'x_personalized.csv').write_text('stale')
    for f in ('old.csv.success', 'old.csv.log', 'job.json'):
        (d / f).write_text('stale')
    ag.claim_loop()
    ((_, path),) = sh.launched
    assert sorted(os.listdir(d)) == sorted(['job.json', os.path.basename(path)])
    assert '"stale"' not in (d / 'job.json').read_text()


# ── AC6: never the legacy work dir ──
def test_czh_py_003_qa_default_root_not_legacy():
    assert 'legacy_20261105/work' not in cz_agent.ROOT
    assert cz_agent.ROOT.rstrip('/').endswith('leadcustomization_data/customizer')
