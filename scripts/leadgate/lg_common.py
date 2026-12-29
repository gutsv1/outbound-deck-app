"""Shared constants and NEW-campaign discovery."""
import re
from lg_api import WS, campaigns

MIN_SENT = 100
RED_PCT = 3.0
WARN_PCT = 2.0
FRESH_DAYS = 30
ACTIVE = (1, 4)  # Active, Running subsequences
HOLD_IDS = {'cloudpeak': '9f5e2a4d-7fcb-4524-a14a-88572932a8ef',
            'inlume': 'bb504c33-12e0-4e5a-aabd-6b86d77833ed',
            'pelican': '49d979f0-94ec-447a-a875-34018f8e4834'}
SAFE = {'allow_risky_contacts': False, 'disable_bounce_protect': False}
SEP = re.compile(r'\s*[·•|]\s*')


def parse(name):
    """'NEW · Pelican · Generic' -> ('pelican', 'generic')."""
    parts = SEP.split(name.strip())
    if len(parts) < 2: return None, None
    low = name.lower()
    kind = 'generic' if 'generic' in low else 'dm' if re.search(r'decision|\bdm\b', low) else 'other'
    return parts[1].strip().lower(), kind


def discover():
    """{ws: [new campaigns]}, {ws: {bucket: hold_id}} (fixed ids, else 'HOLD · <bucket>')."""
    news, holds = {}, {}
    for ws in WS:
        news[ws] = [c for c in campaigns(ws, 'NEW') if SEP.split(c['name'].strip())[0].upper() == 'NEW']
        hl = campaigns(ws, 'HOLD')
        hmap = {}
        for c in hl:
            b, _ = parse(c['name'])
            if b and SEP.split(c['name'].strip())[0].upper() == 'HOLD':
                hmap.setdefault(b, c['id'])
        ids = {c['id'] for c in hl}
        for b, hid in HOLD_IDS.items():
            if hid in ids: hmap[b] = hid  # pinned ids win
        holds[ws] = hmap
    return news, holds


def pct(b, s):
    return round(100.0 * b / s, 2) if s else None
