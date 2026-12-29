"""Outbound Deck Customizer agent for the leadgen host (cron every minute).

WHY: Outbound Deck queues uploaded BuiltWith/StoreLeads exports; this agent pulls them,
runs AutomaticPipelineV2 on each as a root system unit `cz-<id>` (run_cz.sh), reports
progress, and returns `_personalized.csv` + its rows. One pass per run:
  1. reap every job dir under ROOT (progress / cancel / done / failed); failed dirs are
     moved to ROOT/failed/ and kept FAILED_KEEP (3 days) so the full log survives;
  2. claim new jobs while local cz-* units < 4, host-wide pipelines < 8, disk >= 10 GB.
Jobs live in ROOT/<id>/, outside legacy_20261105/work/ (the legacy runner's MAXJ count).
`cz_agent.py import <x_personalized.csv>... --profile P` (manual) turns an
already-personalized legacy batch into a ready job without running the pipeline.
Never logs env, the token, or result.txt (signed ELV URLs).
"""
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import time

import cznorm
import czfunnel
import czjobdir
import czresult

ROOT = os.environ.get('CZ_ROOT', '/srv/leadgen/leadcustomization_data/customizer')
HOME = os.path.dirname(os.path.abspath(__file__))
DNC = os.environ.get('CZ_DNC', '/srv/leadgen/delivery/dnc.txt')
MAX_UNITS, MAX_PIPELINES, MIN_FREE_GB = 4, 8, 10
PROGRESS_EVERY, LOCK_FRESH, START_GRACE = 300, 300, 600
CHUNK = 500
FAILED_DIR, FAILED_KEEP = 'failed', 3 * 86400
# Keep each rows request near 1 MB (the Worker accepts 8 MB): wide raw fields shrink a chunk
# below CHUNK rows. Chunking is deterministic, so a retry re-sends the same seq -> rows.
CHUNK_BYTES = 1_000_000
JOB_ID = re.compile(r'^cz_[0-9A-HJKMNP-TV-Z]{26}$')
TOKEN = re.compile(r'^_[a-z]+_[a-z]+_[a-z]+_[a-z-]+_$')


class AgentError(RuntimeError):
    pass


def log(msg):
    print('%s %s' % (time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), msg), flush=True)


def chunk_rows(rows, max_rows=None, max_bytes=None):
    """Split rows (in order) into chunks of <= max_rows rows and ~<= max_bytes of JSON.
    A single row over max_bytes goes alone. Rows keep their own idx; seq = chunk index."""
    max_rows = max_rows or CHUNK
    max_bytes = max_bytes or CHUNK_BYTES
    chunks, cur, size = [], [], 64  # 64: room for {"seq":N,"rows":[...]}
    for row in rows:
        n = len(json.dumps(row).encode('utf-8')) + 1
        if cur and (len(cur) >= max_rows or size + n > max_bytes):
            chunks.append(cur)
            cur, size = [], 64
        cur.append(row)
        size += n
    if cur:
        chunks.append(cur)
    return chunks


def post_result(api, jid, result, rows, funnel=None):
    """Upload the personalized CSV, its rows and `complete` for a running job.
    -> (gone, message): gone=True when the server says the job is no longer ours
    (404/409). Other HTTP errors raise AgentError (the next pass retries).
    Shared by the pipeline path (Agent.finish) and `import`."""
    with open(result, 'rb') as f:
        code, r = api.result(jid, f.read())
    if code in (404, 409):
        return True, 'server says %s' % r.get('error', code)
    if code != 200:
        raise AgentError('result upload http %d' % code)
    api.progress(jid, 'importing', 0, len(rows))
    chunks = chunk_rows(rows)
    for attempt in (1, 2):
        for seq, chunk in enumerate(chunks):
            code, r = api.rows(jid, seq, chunk)
            if code in (404, 409):
                return True, 'server says %s' % r.get('error', code)
            if code != 200:
                raise AgentError('rows seq %d http %d %s' % (seq, code, r.get('error', '')))
        body = {'ok': True, 'rows': len(rows), 'chunks': len(chunks)}
        if funnel:  # per-list counts for the Outbound Deck list ledger (czfunnel)
            body['funnel'] = funnel
        code, r = api.complete(jid, body)
        if code == 200:
            return False, 'ready, %d rows' % len(rows)
        if not (code == 409 and r.get('error') == 'rows_mismatch' and r.get('state') == 'running'):
            break  # second mismatch fails the job server-side; other 409/404 = not ours any more
    if code in (404, 409):
        return True, 'complete: %s' % r.get('error', code)
    raise AgentError('complete http %d' % code)


class Shell:
    """Everything that touches systemd / processes / disk. Tests swap in a fake."""

    def units(self):
        out = subprocess.run(['systemctl', 'list-units', '--plain', '--no-legend', 'cz-*'],
                             capture_output=True, text=True).stdout
        return [ln.split()[0][:-8] for ln in out.splitlines()
                if ln.split() and ln.split()[0].endswith('.service')]

    def pipelines(self):
        out = subprocess.run(['pgrep', '-fc', 'python AutomaticPipelineV2.py'],
                             capture_output=True, text=True).stdout.strip()
        return int(out or 0)

    def free_gb(self, path):
        return shutil.disk_usage(path).free / 1e9

    def launch(self, unit, csv_path):
        cmd = ['systemd-run', '--unit=' + unit, '--collect', '--quiet']
        if os.environ.get('CZ_ROWS'):
            cmd.append('--setenv=CZ_ROWS=' + os.environ['CZ_ROWS'])
        subprocess.run(cmd + ['bash', os.path.join(HOME, 'run_cz.sh'), csv_path], check=True)

    def stop(self, unit):
        subprocess.run(['systemctl', 'stop', unit], capture_output=True)


class Agent:
    def __init__(self, api, sh, root=ROOT, state_dir=None, dnc_path=DNC, now=time.time, host='leadgen'):
        self.api, self.sh, self.root, self.dnc_path, self.now, self.host = api, sh, root, dnc_path, now, host
        self.state_dir = state_dir or os.path.join(HOME, 'state')
        self._units = None
        self._pipes_seen = None  # pgrep count at the first check of this pass
        self._launched = 0  # pipelines this pass started (pgrep may not see them yet)

    def units(self):
        if self._units is None:
            self._units = [u for u in self.sh.units() if u.startswith('cz-')]
        return self._units

    def run(self):
        os.makedirs(self.root, exist_ok=True)
        self.prune_failed()
        for jid in sorted(os.listdir(self.root)):
            d = os.path.join(self.root, jid)
            if jid.startswith('.') or jid == FAILED_DIR or not os.path.isdir(d):
                continue
            try:
                self.reap(jid, d)
            except Exception as e:  # one bad job must not stop the others
                log('%s reap error: %s' % (jid, type(e).__name__ + ': ' + czjobdir.redact(str(e))))
        self.claim_loop()

    # ── job dir metadata ──
    def meta(self, d):
        try:
            with open(os.path.join(d, 'job.json')) as f:
                return json.load(f)
        except (OSError, ValueError):
            return None

    def save_meta(self, d, m):
        tmp = os.path.join(d, 'job.json.tmp')
        with open(tmp, 'w') as f:
            json.dump(m, f)
        os.replace(tmp, os.path.join(d, 'job.json'))

    def stop_unit(self, jid):
        unit = 'cz-' + jid
        if unit in self.units():
            self.sh.stop(unit)
            self.units().remove(unit)

    def drop(self, jid, d, why):
        """Cancelled / not ours any more / stray: delete the dir."""
        self.stop_unit(jid)
        shutil.rmtree(d, ignore_errors=True)
        log('%s dropped: %s' % (jid, why))

    def park(self, jid, d, why):
        """Failed: keep the dir (full pipeline log) under ROOT/failed/ for FAILED_KEEP."""
        self.stop_unit(jid)
        dest = os.path.join(self.root, FAILED_DIR, jid)
        try:
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            shutil.rmtree(dest, ignore_errors=True)  # an earlier failure of a requeued job
            os.replace(d, dest)
            t = self.now()
            os.utime(dest, (t, t))  # prune clock starts at the failure, not at the launch
            log('%s failed, kept in %s/: %s' % (jid, FAILED_DIR, why))
        except OSError as e:
            shutil.rmtree(d, ignore_errors=True)
            log('%s failed, dir removed (keep failed: %s): %s' % (jid, type(e).__name__, why))

    def prune_failed(self):
        fdir = os.path.join(self.root, FAILED_DIR)
        if not os.path.isdir(fdir):
            return
        for name in os.listdir(fdir):
            p = os.path.join(fdir, name)
            try:
                if self.now() - os.path.getmtime(p) > FAILED_KEEP:
                    shutil.rmtree(p) if os.path.isdir(p) else os.remove(p)
                    log('%s pruned from %s/' % (name, FAILED_DIR))
            except OSError as e:
                log('%s prune error: %s' % (name, type(e).__name__))

    # ── 1. reap ──
    def reap(self, jid, d):
        m = self.meta(d)
        if not JOB_ID.match(jid) or not m:
            if 'cz-' + jid not in self.units() and self.now() - os.path.getmtime(d) > START_GRACE:
                self.drop(jid, d, 'stray dir')
            return
        csv = os.path.join(d, m['csv'])
        st = czjobdir.status(csv)
        if st == 'done':
            return self.finish(jid, d, csv)
        if st != 'running':
            return self.fail(jid, d, 'pipeline_failed: ' + st[1], self.why(csv))
        if 'cz-' + jid not in self.units() and self.now() - m['launched_at'] > START_GRACE:
            return self.fail(jid, d, 'pipeline_died: unit gone without EXIT line', self.why(csv))
        self.progress(jid, d, m, csv)

    def progress(self, jid, d, m, csv):
        lock = csv + '.lock'
        if os.path.exists(lock):
            fresh = self.now() - os.path.getmtime(lock) < LOCK_FRESH
        else:
            fresh = self.now() - m['launched_at'] < START_GRACE
        stage = list(czjobdir.stage(csv))
        if not fresh:  # hung pipeline: stop heart-beating so Outbound Deck shows it stale
            return
        if stage == m.get('last_stage') and self.now() - m.get('last_post', 0) < PROGRESS_EVERY:
            return
        code, r = self.api.progress(jid, *stage)
        if code in (404, 409) or (code == 200 and r.get('cancel')):
            return self.drop(jid, d, 'cancelled' if code == 200 else 'server says %s' % r.get('error', code))
        if code == 200:
            m.update(last_stage=stage, last_post=self.now())
            self.save_meta(d, m)
            if stage != m.get('logged_stage'):
                log('%s %s %d/%d' % (jid, *stage))
                m['logged_stage'] = stage
                self.save_meta(d, m)

    @staticmethod
    def why(csv):
        """The log's last ERROR / exception lines; the plain tail only when there are none."""
        return czjobdir.error_lines(csv + '.log') or czjobdir.log_tail(csv + '.log')

    def fail(self, jid, d, reason, tail=()):
        err = reason
        if tail:
            room = max(0, 490 - len(reason) - 3)
            err = reason + ' | ' + ' | '.join(tail)[-room:]
        code, r = self.api.complete(jid, {'ok': False, 'error': err})
        if code not in (200, 404, 409):
            raise AgentError('complete(fail) http %d' % code)
        self.park(jid, d, reason)

    def finish(self, jid, d, csv):
        result = czjobdir.paths(csv)['result']
        if not os.path.exists(result):
            return self.fail(jid, d, 'pipeline_failed: no _personalized.csv')
        try:
            dnc = czresult.load_dnc(self.dnc_path)
        except czresult.DncError as e:  # never post rows without a valid DNC list
            return self.fail(jid, d, str(e))
        rows = czresult.read_result(result, dnc)
        funnel = czfunnel.safe(czjobdir.paths(csv)['pdir'], result)
        _gone, why = post_result(self.api, jid, result, rows, funnel)
        return self.drop(jid, d, why)

    # ── 2. claim ──
    def can_claim(self):
        """None when a new pipeline may start, else the reason (CZH-PY-003)."""
        if len(self.units()) >= MAX_UNITS:
            return 'local cz units %d' % len(self.units())
        n = self.pipelines()
        if n >= MAX_PIPELINES:
            return 'host pipelines %d' % n
        gb = self.sh.free_gb(self.root)
        if gb < MIN_FREE_GB:
            return 'free disk %.1f GB' % gb
        return None

    def pipelines(self):
        """Host-wide pipelines, counting the ones this pass launched even before pgrep sees
        them: 7 running + 1 just launched is 8, so a second claim in the same pass waits."""
        n = self.sh.pipelines()
        if self._pipes_seen is None:
            self._pipes_seen = n
        return max(n, self._pipes_seen + self._launched)

    def claim_loop(self):
        for _ in range(MAX_UNITS):
            why = self.can_claim()
            if why:
                return why
            code, r = self.api.claim(self.host, len(self.units()))
            job = r.get('job') if code == 200 else None
            if not job:
                return r.get('reason') or 'claim http %d' % code
            self.start(job)

    def next_num(self):
        os.makedirs(self.state_dir, exist_ok=True)
        p = os.path.join(self.state_dir, 'counter')
        try:
            with open(p) as f:
                c = int(f.read().strip() or 0)
        except (OSError, ValueError):
            c = 0
        with open(p, 'w') as f:
            f.write(str(c + 1))
        return 9800 + c % 100

    def start(self, job):
        jid, token = str(job.get('id', '')), str(job.get('filename_token', ''))
        if not JOB_ID.match(jid):
            log('claim returned a bad job id, ignored')
            return
        d = os.path.join(self.root, jid)
        shutil.rmtree(d, ignore_errors=True)  # always start empty: stale Results/ get reused
        os.makedirs(d)
        try:
            if not TOKEN.match(token):
                raise cznorm.NormalizeError('bad filename_token')
            code, data = self.api.input(jid)
            if code != 200:
                raise AgentError('input http %d' % code)
            czresult.check_dnc(self.dnc_path)  # no pipeline spend if rows could never be posted
            text, n, kind = cznorm.normalize(data.decode('utf-8', 'replace'), job.get('source'),
                                             token.split('_')[1])
            if not n:
                raise cznorm.NormalizeError('no_rows')
            num = self.next_num()
            name = '%d.CZ-%s%s%d.csv' % (num, jid.replace('_', '-'), token, num)
            with open(os.path.join(d, name), 'w', encoding='utf-8', newline='') as f:
                f.write(text)
            self.save_meta(d, {'id': jid, 'csv': name, 'launched_at': self.now(), 'rows': n, 'kind': kind})
            self.sh.launch('cz-' + jid, os.path.join(d, name))
            self._launched += 1
            self.units().append('cz-' + jid)
            log('%s started %s (%s, %d rows)' % (jid, name, kind, n))
        except czresult.DncError as e:
            self.fail(jid, d, str(e))
        except Exception as e:
            reason = ('normalize_failed: ' if isinstance(e, cznorm.NormalizeError) else 'start_failed: ') + str(e)
            self.fail(jid, d, czjobdir.redact(reason)[:200])


PROFILES = ('plq', 'westpeak', 'bryt', 'inlume')


def import_file(api, path, profile, dnc_path=DNC, host='leadgen'):
    """An ALREADY-personalized legacy batch -> a ready Customizer job, no pipeline run.
    Same mapper + DNC as a pipeline job (czresult), same result/rows/complete upload
    (post_result), so the Worker decides loadability/dedupe exactly as for any job.
    DNC is loaded before the job exists: a bad list creates nothing. -> (job_id, message)."""
    if profile not in PROFILES:
        raise AgentError('unknown profile %r' % profile)
    dnc = czresult.load_dnc(dnc_path)  # DncError propagates: fail closed
    rows = czresult.read_result(path, dnc)
    if not rows:
        raise AgentError('no rows in %s' % os.path.basename(path))
    code, r = api.import_job({'profile': profile, 'rows': len(rows),
                              'filename': os.path.basename(path), 'host': host})
    if code != 201:
        raise AgentError('import http %d %s' % (code, r.get('error', '')))
    jid = r['job']['id']
    try:
        gone, why = post_result(api, jid, path, rows)
    except Exception as e:
        api.complete(jid, {'ok': False, 'error': 'import_failed: %s' % czjobdir.redact(str(e))[:200]})
        raise
    if gone:
        raise AgentError('%s: %s' % (jid, why))
    return jid, why


def main(argv=None):
    import cz_api
    argv = sys.argv[1:] if argv is None else argv
    if argv and argv[0] == 'import':
        import argparse
        ap = argparse.ArgumentParser(prog='cz_agent.py import')
        ap.add_argument('csv', nargs='+', help='*_personalized.csv (one job per file)')
        ap.add_argument('--profile', required=True, choices=PROFILES)
        a = ap.parse_args(argv[1:])
        api, rc = cz_api.Api(), 0
        for path in a.csv:
            try:
                jid, why = import_file(api, path, a.profile, host=socket.gethostname()[:64])
                log('import %s -> %s %s' % (os.path.basename(path), jid, why))
            except (AgentError, czresult.DncError, cz_api.ApiError, OSError) as e:
                log('import %s FAILED: %s' % (os.path.basename(path), e))
                rc = 1
        return rc
    try:
        agent = Agent(cz_api.Api(), Shell(), host=socket.gethostname()[:64])
    except cz_api.ApiError as e:
        log('not started: %s' % e)
        return 1
    agent.run()
    return 0


if __name__ == '__main__':
    sys.exit(main())
