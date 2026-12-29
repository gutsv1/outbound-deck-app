"""Raw BuiltWith / StoreLeads export -> the 18-column production schema (plan A13).

WHY: AutomaticPipelineV2 only maps lowercase `domain` to Website and drops `Emails`
when `Email` also exists, so a raw BuiltWith export fails the Website check and loses
every email; raw StoreLeads multi-emails (`a:b`) reach ELV as one string. Production
inputs are pre-normalized to SCHEMA, so the agent does the same. Pure: no I/O but csv text.
"""
import csv
import io
import re

SCHEMA = ['website', 'email', 'first_name', 'last_name', 'company_name', 'title', 'phone',
          'industry', 'country', 'city', 'state', 'headcount', 'revenue', 'instagram',
          'facebook_url', 'twitter', 'linkedin_url', 'category']

# target -> source header (first non-empty wins, in order)
BW = {'website': ['Domain'], 'email': ['Emails', 'Email'], 'company_name': ['Company Name'],
      'title': ['Title'], 'phone': ['Telephones'], 'industry': ['Vertical'], 'country': ['Country'],
      'city': ['City'], 'state': ['State'], 'headcount': ['Employees'], 'revenue': ['Revenue'],
      'instagram': ['Instagram'], 'facebook_url': ['Facebook'], 'twitter': ['Twitter'],
      'linkedin_url': ['Linkedin']}
SL = {'website': ['domain'], 'email': ['emails'], 'company_name': ['merchant_name'],
      'industry': ['categories'], 'phone': ['phones'], 'country': ['country_code'],
      'city': ['city'], 'state': ['state'], 'headcount': ['employee_count'],
      'revenue': ['estimated_monthly_sales'], 'instagram': ['instagram'],
      'facebook_url': ['facebook_url'], 'twitter': ['twitter'], 'linkedin_url': ['linkedin_url']}
EMAILS = re.compile(r'[;:,\s]+')  # BW joins emails with `;`, SL with `:`
PHONES = re.compile(r'\s*[;:]\s*')


class NormalizeError(ValueError):
    pass


def detect(header):
    """'builtwith' | 'storeleads' | 'normalized' from a header row, else NormalizeError."""
    h = set(header)
    if {'website', 'email', 'company_name'} <= h:
        return 'normalized'
    if 'Domain' in h and ({'Emails', 'Email'} & h):
        return 'builtwith'
    if {'domain', 'emails'} <= h:
        return 'storeleads'
    raise NormalizeError('unknown_header')


def first(value, sep=EMAILS):
    """First item of a `;`/`:`-joined multi-value cell ('' when empty)."""
    for part in sep.split((value or '').strip()):
        if part:
            return part
    return ''


def _pick(row, names):
    for n in names:
        v = (row.get(n) or '').strip()
        if v:
            return v
    return ''


def norm_row(row, kind):
    """One raw row (dict) -> SCHEMA dict."""
    if kind == 'normalized':
        out = {k: (row.get(k) or '').strip() for k in SCHEMA}
        out['email'] = first(out['email'])
        return out
    out = {k: _pick(row, src) for k, src in (BW if kind == 'builtwith' else SL).items()}
    out['email'] = first(out['email'])
    out['phone'] = first(out['phone'], PHONES)
    out['website'] = out['website'].lower()
    if kind == 'builtwith':
        name = (row.get('Name') or '').split(None, 1)
        out['first_name'] = name[0] if name else ''
        out['last_name'] = name[1] if len(name) > 1 else ''
    return {k: out.get(k, '') for k in SCHEMA}


CLEANED_REQUIRED = ('website', 'company_name', 'email')
# Canonical cleaned names the legacy pipeline / loader read.
CLEANED_CANON = ('website', 'company_name', 'email', 'linkedin', 'facebook_url', 'customers',
                 'phone', 'title', 'contact_name')
# alias -> canonical, applied only when the canonical column is absent.
# Keep in sync with CLEANED_ALIASES in src/czcore.ts.
CLEANED_ALIASES = {
    'company': 'company_name', 'companyname': 'company_name', 'business_name': 'company_name',
    'organization': 'company_name',
    'domain': 'website', 'url': 'website', 'website_url': 'website', 'site': 'website',
    # ZoomInfo exports (2026-11-18): "Company URL".
    'company_url': 'website', 'company_website': 'website', 'company_domain': 'website',
    'email_address': 'email', 'e_mail': 'email',
    'linkedin_url': 'linkedin', 'linkedin_profile': 'linkedin',
    'facebook': 'facebook_url',
    # SDR lead lists (2026-11-16): phones ride through to review + Cold Calling.
    'phone_number': 'phone', 'telephone': 'phone', 'mobile': 'phone', 'phone_1': 'phone',
}
_SEP = re.compile(r'[\s-]+')


def header_key(h):
    """' Company Name' / 'e-mail' -> 'company_name' / 'e_mail' (detection only)."""
    return _SEP.sub('_', h.lstrip('\ufeff').strip().lower())


def cleaned_header(header):
    """Header -> same-length header with canonical / aliased columns renamed to
    the canonical cleaned names; every other name is kept (trimmed)."""
    keys = [header_key(h) for h in header]
    out = [h.strip() for h in header]
    taken = set()
    for i, k in enumerate(keys):  # exact canonical names (any case/spacing) first
        if k in CLEANED_CANON and k not in taken:
            out[i] = k
            taken.add(k)
    for i, k in enumerate(keys):
        t = CLEANED_ALIASES.get(k)
        if t and t not in taken:
            out[i] = t
            taken.add(t)
    return out


PHONE_FALLBACKS = ('phone_2', 'phone_3')


def passthrough(text, customer=None):
    """A cleaned list (source 'cleaned') -> (CSV text, row count, 'cleaned').

    The team feeds these to the legacy pipeline directly, so every column and
    value is kept as-is. Only: no BOM, header names trimmed, aliased headers
    renamed to the canonical names (cleaned_header), blank header cells named
    from their values (name_unnamed: phone / contact_name / title / col_X),
    blank rows dropped, the first address kept when an email cell holds
    several, and a `customers` column (the profile's customer token) added
    when the file has none. SDR lead lists (2026-11-16): `phone` becomes E.164
    (best of phone, phone_2, phone_3; '' + phone_flag 'invalid' when unusable)
    and a placeholder first_name ("Ask for Decision maker") moves to
    contact_name, so it is never greeted as a name.
    """
    reader = csv.reader(io.StringIO(text.lstrip('\ufeff'), newline=''))
    raw_header = next(reader, [])
    rows = [r for r in reader if any(c.strip() for c in r)]
    header = name_unnamed(cleaned_header(raw_header), rows)
    missing = [c for c in CLEANED_REQUIRED if c not in header]
    if missing:
        raise NormalizeError('missing_columns: ' + ','.join(missing))
    keys = [header_key(h) for h in header]
    at = {k: i for i, k in reversed(list(enumerate(keys)))}
    ei, pi, ci, fi = at['email'], at.get('phone'), at.get('country'), at.get('first_name')
    alt = [at[k] for k in PHONE_FALLBACKS if k in at]
    flag_col = pi is not None and 'phone_flag' not in at
    move_cn = fi is not None and 'contact_name' not in at and any(
        fi < len(r) and is_name_placeholder(r[fi]) for r in rows)
    add_customers = bool(customer) and 'customers' not in header
    extra = (['phone_flag'] if flag_col else []) + (['contact_name'] if move_cn else []) + \
        (['customers'] if add_customers else [])
    buf = io.StringIO()
    w = csv.writer(buf, lineterminator='\n')
    w.writerow(header + extra)
    get = (lambda r, i: r[i] if i is not None and i < len(r) else '')
    for row in rows:
        if ei < len(row):
            row[ei] = first(row[ei])
        tail = []
        if pi is not None:
            phone, flag = best_phone([get(row, pi)] + [get(row, a) for a in alt], get(row, ci))
            if pi < len(row):
                row[pi] = phone
            if flag_col:
                tail.append(flag or '')
        cn = ''
        if fi is not None and is_name_placeholder(get(row, fi)):
            cn, row[fi] = row[fi].strip(), ''
        if move_cn:
            tail.append(cn)
        if add_customers:
            tail.append(customer)
        if extra:
            row = row + [''] * (len(header) - len(row)) + tail
        w.writerow(row)
    return buf.getvalue(), len(rows), 'cleaned'


def normalize(text, source=None, customer=None):
    """Raw CSV text -> (normalized CSV text, row count, detected kind).

    source 'cleaned' (from the claim) skips normalization: see passthrough();
    customer is the profile's token (customers / clients / patients).
    """
    if source == 'cleaned':
        return passthrough(text, customer)
    reader = csv.DictReader(io.StringIO(text.lstrip('\ufeff'), newline=''))
    kind = detect([h.strip() for h in (reader.fieldnames or [])])
    reader.fieldnames = [h.strip() for h in reader.fieldnames]
    buf = io.StringIO()
    w = csv.DictWriter(buf, fieldnames=SCHEMA, lineterminator='\n')
    w.writeheader()
    n = 0
    for row in reader:
        if not any((v or '').strip() for v in row.values() if isinstance(v, str)):
            continue
        w.writerow(norm_row(row, kind))
        n += 1
    return buf.getvalue(), n, kind


# ── Phones + placeholder contacts (2026-11-16, SDR lead lists) ──────────────
# Mirrors src/czphone.ts 1:1; fixtures/phone_vectors.json is run by both suites.
COUNTRY_CODES = {
    'US': '1', 'CA': '1', 'GB': '44', 'UK': '44', 'AU': '61', 'NZ': '64', 'IE': '353', 'DE': '49',
    'FR': '33', 'ES': '34', 'IT': '39', 'NL': '31', 'MX': '52', 'BR': '55', 'IN': '91', 'ZA': '27',
    'CN': '86',
}
_PH_SPLIT = re.compile(r'[;,/|]|\s+or\s+', re.I)
_PH_EXT = re.compile(r'\s*(?:ext\.?|extension|x|#)\s*\d{1,6}\s*$', re.I)
_NANP = re.compile(r'^[2-9]\d{2}[2-9]\d{6}$')
_BAD = ('', 'invalid')


def is_nanp10(d):
    return bool(_NANP.match(d)) and d[1:3] != '11' and len(set(d)) > 1


def _intl(d):
    if d.startswith('1'):
        return ('+' + d, None) if len(d) == 11 and is_nanp10(d[1:]) else _BAD
    if len(d) < 8 or len(d) > 15 or d.startswith('0') or len(set(d)) <= 2:
        return _BAD
    return ('+' + d, None)


def normalize_phone(raw, country=''):
    """One cell -> (E.164 or '', flag None|'invalid'). Blank in -> ('', None)."""
    cell = (raw or '').strip()
    if not cell:
        return ('', None)
    part = next((p.strip() for p in _PH_SPLIT.split(cell) if re.search(r'\d', p or '')), None)
    if not part:
        return _BAD
    s = _PH_EXT.sub('', part)
    d = re.sub(r'\D', '', s)
    if s.startswith('+'):
        return _intl(d)
    if d.startswith('00'):
        return _intl(d[2:])
    if d.startswith('011') and len(d) > 11:
        return _intl(d[3:])
    if len(d) == 10 and is_nanp10(d):
        return ('+1' + d, None)
    if len(d) == 11 and d.startswith('1') and is_nanp10(d[1:]):
        return ('+' + d, None)
    cc = COUNTRY_CODES.get((country or '').strip().upper())
    if not cc or cc == '1':
        return _BAD
    d = d.lstrip('0')
    return _intl(d) if d.startswith(cc) and len(d) > 10 else _intl(cc + d)


def best_phone(cells, country=''):
    """First candidate that normalizes; 'invalid' when cells were present but none usable."""
    seen = False
    for c in cells:
        if not c or not c.strip():
            continue
        seen = True
        p = normalize_phone(c, country)
        if p[0]:
            return p
    return _BAD if seen else ('', None)


_NAME_PH = re.compile(r'^(?:ask\s+for\s+(?:the\s+)?)?(?:decision[\s-]*makers?|owner|business\s+owner|manager|gatekeeper)$', re.I)
_TITLE_PH = re.compile(r'^(?:c[\s-]*(?:suite|level)|executive|executives|management|decision[\s-]*makers?)$', re.I)
_PHONE_LIKE = re.compile(r'^\+?[\d\s().\-/]+$')
UNNAMED_SAMPLE = 200


def is_name_placeholder(v):
    return bool(_NAME_PH.match((v or '').strip()))


def looks_like_phone(v):
    s = (v or '').strip()
    if not _PHONE_LIKE.match(s):
        return False
    return 7 <= len(re.sub(r'\D', '', s)) <= 15


def unnamed_role(values):
    """'phone' | 'contact_name' | 'title' | None for an unnamed column's sampled values
    (same thresholds as czphone.unnamedRole)."""
    vals = [v.strip() for v in values if v and v.strip()]
    if not vals:
        return None

    def share(f):
        return sum(1 for v in vals if f(v)) / len(vals)
    if share(looks_like_phone) >= 0.6:
        return 'phone'
    if share(is_name_placeholder) >= 0.8:
        return 'contact_name'
    if share(lambda v: bool(_TITLE_PH.match(v))) >= 0.8:
        return 'title'
    return None


def column_letter(i):
    s = ''
    n = i + 1
    while n > 0:
        n, r = divmod(n - 1, 26)
        s = chr(65 + r) + s
    return s


def name_unnamed(header, rows):
    """Blank header cells -> phone / contact_name / title (from sampled rows) or col_<LETTER>."""
    out = list(header)
    taken = set(out)
    for i, h in enumerate(out):
        if h:
            continue
        role = unnamed_role([r[i] if i < len(r) else '' for r in rows[:UNNAMED_SAMPLE]])
        out[i] = role if role and role not in taken else 'col_' + column_letter(i)
        taken.add(out[i])
    return out
