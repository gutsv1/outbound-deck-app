"""QA supplementary checks for CZH-PY-002 (not committed; detached QA worktree)."""
import csv
import io
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))
import cznorm  # noqa: E402

FX = os.path.join(os.path.dirname(__file__), 'fixtures')
LITERAL = ('website,email,first_name,last_name,company_name,title,phone,industry,country,city,'
           'state,headcount,revenue,instagram,facebook_url,twitter,linkedin_url,category')


def run(text):
    out, n, kind = cznorm.normalize(text)
    return list(csv.DictReader(io.StringIO(out))), n, kind, out


def fx(name):
    with open(os.path.join(FX, name), encoding='utf-8', newline='') as f:
        return f.read()


# --- AC1: exact header literal (recon §6 / legacy_prep.py), for both sources
def test_czh_py_002_qa_ac1_header_literal_both_sources():
    for name in ('bw_raw.csv', 'sl_raw.csv'):
        _, _, _, out = run(fx(name))
        assert out.split('\n', 1)[0] == LITERAL
        assert len(LITERAL.split(',')) == 18


# --- AC2: BuiltWith mapping incl. Linkedin, Vertical, Emails-preferred, BOM
def test_czh_py_002_qa_ac2_builtwith_full_mapping():
    raw = fx('bw_raw.csv')
    assert raw.startswith('﻿Name')  # fixture really carries a BOM
    rows, n, kind, out = run(raw)
    assert kind == 'builtwith' and n == 3
    a = rows[0]
    assert a['website'] == 'shop-a.example'
    assert a['email'] == 'alex@shop-a.example'          # Email empty -> Emails, ';' -> first
    assert 'sales@shop-a.example' not in out
    assert (a['first_name'], a['last_name']) == ('Alex', 'Doe')  # BOM didn't eat 'Name'
    assert a['company_name'] == 'Shop A' and a['title'] == 'Owner'
    assert a['industry'] == 'Shopping'
    assert a['facebook_url'] == 'https://facebook.example/shopa'
    assert a['linkedin_url'] == 'https://linkedin.example/shopa'
    assert a['instagram'] == 'https://instagram.example/shopa'
    assert (a['city'], a['state'], a['country']) == ('Springfield', 'XX', 'US')
    assert not any(k.startswith('﻿') for k in rows[0].keys())
    assert '﻿' not in out


def test_czh_py_002_qa_ac2_jane_doe_inline_bom_and_semicolon():
    text = ('﻿Name,Title,Email,Domain,Company Name,Vertical,Facebook,Linkedin,Emails\r\n'
            'Jane Doe,CEO,,Shop.Example,Shop Co,Retail,fb/x,li/x,a@x.com;b@x.com\r\n')
    (r,), n, kind, out = run(text)
    assert kind == 'builtwith'
    assert r['website'] == 'shop.example' and r['email'] == 'a@x.com'
    assert (r['first_name'], r['last_name']) == ('Jane', 'Doe')
    assert (r['company_name'], r['industry'], r['facebook_url'], r['linkedin_url']) == \
        ('Shop Co', 'Retail', 'fb/x', 'li/x')
    assert 'b@x.com' not in out


def test_czh_py_002_qa_ac2_multi_email_with_spaces():
    text = 'Domain,Email,Emails,Company Name\nx.com,,a@x.com; b@x.com ;c@x.com,X\n'
    (r,), _, _, _ = run(text)
    assert r['email'] == 'a@x.com'


def test_czh_py_002_qa_ac2_email_fallback_when_emails_empty():
    text = 'Domain,Email,Emails,Company Name\nx.com,solo@x.com,,X\n'
    (r,), _, _, _ = run(text)
    assert r['email'] == 'solo@x.com'


# --- AC3: StoreLeads mapping incl. phones
def test_czh_py_002_qa_ac3_storeleads_full_mapping():
    rows, n, kind, out = run(fx('sl_raw.csv'))
    assert kind == 'storeleads' and n == 2
    a, b = rows
    assert a['website'] == 'store-a.example'
    assert a['email'] == 'hi@store-a.example' and 'help@store-a.example' not in out
    assert a['company_name'] == 'Store A'
    assert a['industry'] == '/Home & Garden/Decor'
    assert a['phone'] == '+1 555 0102'
    assert a['country'] == 'US'
    assert b['company_name'] == 'Store "B"' and b['email'] == 'b@store-b.example'


def test_czh_py_002_qa_ac3_sl_multi_phone_first():
    text = 'domain,emails,merchant_name,phones,country_code\nx.com,a@y.com:b@y.com,M,+1 1:+1 2,CA\n'
    (r,), _, _, _ = run(text)
    assert (r['email'], r['phone'], r['country']) == ('a@y.com', '+1 1', 'CA')


# --- AC4: quoted commas / newlines survive round trip
def test_czh_py_002_qa_ac4_quoted_comma_newline_roundtrip():
    text = ('Domain,Emails,Company Name,Title\r\n'
            'x.com,a@x.com,"Acme, Inc.","Head of\nGrowth, EU"\r\n'
            'y.com,b@y.com,"Line1\r\nLine2","He said ""hi"""\r\n')
    rows, n, _, out = run(text)
    assert n == 2
    assert rows[0]['company_name'] == 'Acme, Inc.'
    assert rows[0]['title'] == 'Head of\nGrowth, EU'
    assert rows[1]['company_name'] == 'Line1\r\nLine2'
    assert rows[1]['title'] == 'He said "hi"'
    for r in rows:
        assert len(r) == 18 and None not in r


# --- Pipeline required-column check (recon §6, AutomaticPipelineV2 L228-303 rename rules)
EMAIL_SRC = ['Email', 'Emails', 'emails', 'Email 1', 'Email Address', 'email']
WEBSITE_SRC = ['websites', 'website', 'Websites', 'Wesbite', 'domain']
COMPANY_SRC = ['company_name', 'merchant_name', 'Company Name', 'Company name', 'Company',
               'Company Name - Cleaned', 'COMPANY_NAME']


def pipeline_required_ok(header):
    h = set(header)
    return bool(h & set(EMAIL_SRC)) and bool(h & set(WEBSITE_SRC)) and bool(h & set(COMPANY_SRC))


def test_czh_py_002_qa_pipeline_required_columns():
    raw_bw = next(csv.reader(io.StringIO(fx('bw_raw.csv').lstrip('﻿'))))
    assert not pipeline_required_ok(raw_bw)  # recon: raw BW fails (Domain unmapped)
    for name in ('bw_raw.csv', 'sl_raw.csv'):
        _, _, _, out = run(fx(name))
        hdr = next(csv.reader(io.StringIO(out)))
        assert pipeline_required_ok(hdr), name
        assert 'Emails' not in hdr and 'Domain' not in hdr
