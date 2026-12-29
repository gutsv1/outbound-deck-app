"""Read one AutomaticPipelineV2 job from its files (recon §3). No network, no writes.

WHY: the pipeline has no API; its state lives in marker files. Input `<dir>/<stem>.csv`
gives `<stem>.csv.log` (ends with `EXIT <rc> <iso>` from run_cz.sh), `<stem>.csv.success`,
`<stem>.csv.lock` (rewritten every 60 s = heartbeat) and the job dir `<dir>/<stem>/`.
`ai_sequence` is ignored (false for PLQ/WP/Bryt).
"""
import glob
import json
import os
import re

CRAWL_CHUNK = 3000
URLISH = re.compile(r'(?i)\b(?:https?|s3|gs|ftp)://\S+|\bwww\.\S+|\b[\w.-]+\.(?:com|net|io|org|ai|co)\S*')
LONGTOK = re.compile(r'\b[A-Za-z0-9_\-]{32,}\b')
# Pipeline logger lines (`[hh:mm:ss] ERROR: ...`) and the last line of a Python traceback
# (`KeyError: ...`, `apify_client.errors.ApifyApiError: ...`).
ERROR_LINE = re.compile(r'\b(?:ERROR|CRITICAL|FATAL)\b|^\s*(?:[A-Za-z_][\w.]*\.)?[A-Za-z_]\w*(?:Error|Exception)\b:?')


def paths(csv_path):
    stem = os.path.basename(csv_path)[:-4]
    pdir = os.path.join(os.path.dirname(csv_path), stem)
    return {'log': csv_path + '.log', 'success': csv_path + '.success', 'lock': csv_path + '.lock',
            'pdir': pdir, 'result': os.path.join(pdir, 'Results', stem + '_personalized.csv')}


def exit_code(log_path):
    """rc from the last `EXIT <rc>` line, or None while still running."""
    try:
        with open(log_path, 'rb') as f:
            f.seek(0, 2)
            f.seek(max(0, f.tell() - 8192))
            tail = f.read().decode('utf-8', 'replace')
    except OSError:
        return None
    m = re.findall(r'(?m)^EXIT (-?\d+)\b', tail)
    return int(m[-1]) if m else None


def status(csv_path):
    """'running' | 'done' | ('failed', reason)."""
    p = paths(csv_path)
    rc = exit_code(p['log'])
    if rc is None:
        return 'running'
    if rc == 0 and os.path.exists(p['success']):
        return 'done'
    # exit 0 without .success = the pipeline's own sys.exit() on an error (e.g. an Apify
    # failure in the Facebook crawl); the cause is in the log, see error_lines().
    return ('failed', 'exit %d' % rc if rc else 'exit 0 without .success')


def _count_rows(path):
    try:
        with open(path, 'rb') as f:
            return max(0, sum(1 for _ in f) - 1)
    except OSError:
        return 0


def stage(csv_path):
    """(stage, done, total) for the progress POST (real pipeline order, plan A4a)."""
    pdir = paths(csv_path)['pdir']
    try:
        with open(os.path.join(pdir, 'pipeline_state.json')) as f:
            st = json.load(f)
    except (OSError, ValueError):
        st = {}
    if st.get('personalization'):
        return 'personalizing', 1, 1
    if st.get('customization'):
        return 'personalizing', 0, 1
    if st.get('email_verification'):
        batches = glob.glob(os.path.join(pdir, 'WithEmailBatches', '*', ''))
        done = glob.glob(os.path.join(pdir, 'WithEmailBatches', '*', 'Results', 'customization_completed.txt'))
        return 'customizing', len(done), max(len(batches), len(done), 1)
    if st.get('email_deduplication'):
        return 'verifying', 0, 1
    nb = os.path.join(pdir, 'NoEmail', 'batches')
    done = len(glob.glob(os.path.join(nb, '*_completed.txt')))
    rows = _count_rows(os.path.join(pdir, 'NoEmail', 'NoEmailLeads.csv'))
    total = max(-(-rows // CRAWL_CHUNK), len(glob.glob(os.path.join(nb, 'crawled-*.csv'))), done)
    return 'crawling', done, total


def redact(line):
    return LONGTOK.sub('[redacted]', URLISH.sub('[url]', line))


def log_tail(log_path, n=20):
    try:
        with open(log_path, encoding='utf-8', errors='replace') as f:
            lines = f.read().splitlines()[-n:]
    except OSError:
        return []
    return [redact(ln) for ln in lines]


def error_lines(log_path, n=3):
    """The last n distinct ERROR / exception lines of the log (redacted), oldest first.
    Empty when the log has none (callers then fall back to log_tail)."""
    try:
        with open(log_path, encoding='utf-8', errors='replace') as f:
            hits = [ln.strip() for ln in f if ERROR_LINE.search(ln)]
    except OSError:
        return []
    out = []
    for ln in reversed(hits):
        if ln and ln not in out:
            out.append(ln)
        if len(out) >= n:
            break
    return [redact(ln) for ln in reversed(out)]
