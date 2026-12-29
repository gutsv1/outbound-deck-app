"""Pipeline `Results/<stem>_personalized.csv` -> NormalizedRow dicts (plan §3, CZH-PY-001).

WHY: the Worker stores one row per lead with a fixed set of fields; everything else
rides along in `raw` (capped at 40 keys, as the Worker also caps). The personalized
file already carries `elv result`, so no join with VerifiedEmailLeads is needed.
DNC is decided here because the hashed list only exists on the host.
Pure apart from reading the two files it is given.
"""
import csv
import hashlib
import os
import re

MAX_RAW = 40
FIELDS = {'company_name': 'company', 'website': 'website', 'email': 'email',
          'first_name': 'first_name', 'services': 'services', 'examples': 'examples',
          'elv result': 'elv_result'}
# The real list is ~1.5M hashes (31 MB). Fewer than this means a truncated/empty file:
# loading it would let every row pass DNC, so it is refused (fail closed).
DNC_MIN = int(os.environ.get('CZ_DNC_MIN') or 1000)
DNC_LINE = re.compile(r'^[0-9a-f]{20}$')


class DncError(RuntimeError):
    """code: 'dnc_list_missing' | 'dnc_list_empty' (sent as the job's failure reason)."""

    def __init__(self, code, detail=''):
        super().__init__(code + (': ' + detail if detail else ''))
        self.code = code


def dnc_hash(email):
    """Same key as ab_load.py's DNC list: sha256(email)[:20], email trimmed + lowercased."""
    return hashlib.sha256((email or '').strip().lower().encode('utf-8')).hexdigest()[:20]


def _dnc_hashes(path):
    try:
        f = open(path, encoding='utf-8', errors='replace')
    except FileNotFoundError:
        raise DncError('dnc_list_missing')
    except OSError as e:
        raise DncError('dnc_list_missing', type(e).__name__)
    with f:
        for ln in f:
            h = ln.strip().lower()
            if DNC_LINE.match(h):
                yield h


def _check_size(n, min_hashes):
    floor = DNC_MIN if min_hashes is None else min_hashes
    if n < floor:
        raise DncError('dnc_list_empty', '%d hashes < %d' % (n, floor))


def check_dnc(path, min_hashes=None):
    """Hash count of a usable list (no set built), else DncError."""
    n = sum(1 for _ in _dnc_hashes(path))
    _check_size(n, min_hashes)
    return n


def load_dnc(path, min_hashes=None):
    """Set of DNC hashes. Missing/unreadable or < DNC_MIN valid hashes raises DncError
    (compliance filter: fail closed, never post rows without a valid list)."""
    hashes = set(_dnc_hashes(path))
    _check_size(len(hashes), min_hashes)
    return hashes


def map_row(idx, row, dnc):
    out = {'idx': idx}
    for src, dst in FIELDS.items():
        out[dst] = (row.get(src) or '').strip()
    raw = {}
    for k, v in row.items():
        if k is None or k in FIELDS:
            continue
        if len(raw) >= MAX_RAW:
            break
        raw[k] = (v or '').strip() if isinstance(v, str) else ''
    out['raw'] = raw
    # Top-level too (2026-11-16): the Worker normalizes it into lg_cz_rows.phone
    # and must not depend on it surviving the raw cap on wide files.
    out['phone'] = (row.get('phone') or '').strip()
    out['dnc'] = bool(out['email']) and dnc_hash(out['email']) in dnc
    return out


def read_result(path, dnc):
    """All rows of a personalized CSV, idx = 0-based position in the file."""
    with open(path, encoding='utf-8-sig', newline='') as f:
        return [map_row(i, r, dnc) for i, r in enumerate(csv.DictReader(f))]
