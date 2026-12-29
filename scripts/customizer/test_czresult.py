"""CZH-PY-001 (result mapping + DNC + raw cap) and CZH-PY-002 (raw export normalizer).
Fixtures: fixtures/personalized_9101.csv = 20 redacted rows of the real 9101 A/B output;
bw_raw.csv / sl_raw.csv = the real raw export header lines with synthetic rows."""
import csv
import io
import os

import pytest

import cznorm
import czresult

FX = os.path.join(os.path.dirname(__file__), 'fixtures')


def fx(name):
    return os.path.join(FX, name)


def test_czh_py_001_maps_real_personalized_fixture():
    rows = czresult.read_result(fx('personalized_9101.csv'), set())
    assert len(rows) == 20
    assert [r['idx'] for r in rows] == list(range(20))
    r = rows[0]
    assert set(r) == {'idx', 'company', 'website', 'email', 'first_name', 'services', 'examples',
                      'elv_result', 'dnc', 'raw', 'phone'}
    assert r['company'] == 'Example Co 01' and r['website'] == 'example-01.com'
    assert r['email'] == 'contact1@example-01.com'
    assert r['services'] == 'land properties'
    assert r['examples'].lower().startswith('we recently worked with')
    assert {x['elv_result'] for x in rows} == {'ok', 'ok_for_all', 'smtp_protocol'}
    assert r['raw']['source'] == 'builtwith' and r['raw']['customers'] == 'clients'
    assert 'elv result' not in r['raw'] and 'examples' not in r['raw']
    assert not any(x['dnc'] for x in rows)


def test_czh_py_001_dnc_flag(tmp_path):
    dnc = tmp_path / 'dnc.txt'
    dnc.write_text('# hashed\n%s\n' % czresult.dnc_hash('  CONTACT3@Example-03.com '))
    rows = czresult.read_result(fx('personalized_9101.csv'), czresult.load_dnc(str(dnc)))
    assert [x['idx'] for x in rows if x['dnc']] == [2]
    assert czresult.dnc_hash('a@b.com') == __import__('hashlib').sha256(b'a@b.com').hexdigest()[:20]


def test_czh_py_001_missing_dnc_list_fails_closed(tmp_path):
    with pytest.raises(czresult.DncError) as e:
        czresult.load_dnc(str(tmp_path / 'nope.txt'))
    assert e.value.code == 'dnc_list_missing'


def test_czh_py_001_raw_capped_at_40(tmp_path):
    p = tmp_path / 'wide.csv'
    head = ['elv result', 'email', 'company_name'] + ['x%02d' % i for i in range(60)]
    with open(p, 'w', newline='') as f:
        w = csv.writer(f)
        w.writerow(head)
        w.writerow(['ok', 'a@b.com', 'Co'] + ['v'] * 60)
    (r,) = czresult.read_result(str(p), set())
    assert len(r['raw']) == 40 and r['elv_result'] == 'ok' and r['company'] == 'Co'


def norm(name):
    with open(fx(name), encoding='utf-8', newline='') as f:
        text, n, kind = cznorm.normalize(f.read())
    return list(csv.DictReader(io.StringIO(text))), n, kind, text


def test_czh_py_002_builtwith():
    rows, n, kind, text = norm('bw_raw.csv')
    assert kind == 'builtwith' and n == 3
    assert text.split('\n', 1)[0] == ','.join(cznorm.SCHEMA)
    a, b, c = rows
    assert a['website'] == 'shop-a.example' and a['email'] == 'alex@shop-a.example'  # `;` -> first
    assert (a['first_name'], a['last_name'], a['company_name']) == ('Alex', 'Doe', 'Shop A')
    assert a['phone'] == '+1 555 0101' and a['industry'] == 'Shopping'
    assert a['facebook_url'] == 'https://facebook.example/shopa'
    assert b['email'] == 'other@shop-b.example' and b['company_name'] == 'Shop B, Inc.'
    assert c['email'] == '' and c['website'] == 'shop-c.example'


def test_czh_py_002_storeleads():
    rows, n, kind, _ = norm('sl_raw.csv')
    assert kind == 'storeleads' and n == 2
    a, b = rows
    assert a['website'] == 'store-a.example' and a['email'] == 'hi@store-a.example'  # `:` -> first
    assert (a['company_name'], a['industry'], a['country']) == ('Store A', '/Home & Garden/Decor', 'US')
    assert b['company_name'] == 'Store "B"'


def test_czh_py_002_unknown_header_and_passthrough():
    with pytest.raises(cznorm.NormalizeError):
        cznorm.normalize('foo,bar\n1,2\n')
    text, n, kind = cznorm.normalize('website,email,company_name\nx.com,a@x.com;b@x.com,X\n')
    assert kind == 'normalized' and n == 1 and 'a@x.com,' in text and 'b@x.com' not in text
