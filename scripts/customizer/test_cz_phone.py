"""SDR lead lists (2026-11-16): phone normalization + Rue's sheet shape in the cleaned
passthrough. Vectors are shared with src/__tests__/customizer.phone.test.ts so the
two implementations cannot drift. All data is synthetic."""
import csv
import io
import json
import os

import pytest

import cznorm

FX = os.path.join(os.path.dirname(__file__), 'fixtures')
with open(os.path.join(FX, 'phone_vectors.json'), encoding='utf-8') as f:
    VECTORS = json.load(f)['cases']

# Rue's "Westpeak Source" tab: A, C and D have blank headers.
RUE = (',company name,,,email,website\n'
       'Ask for Decision maker,Acme Roofing,C Suite,+1 415 555 0100,owner@acme-roofing.example,acme-roofing.example\n'
       'Ask for Decision maker,Dongguan Parts,C Suite,+86 769 5550 0109,sales@dg-parts.example,dg-parts.example\n'
       'Ask for Decision maker,No Phone Co,C Suite,,hi@nophone.example,nophone.example\n'
       'Ask for Decision maker,Bad Phone Co,C Suite,+1 555 43 33 30,hi@badphone.example,badphone.example\n')


@pytest.mark.parametrize('raw,country,phone,flag', VECTORS)
def test_normalize_phone_vectors(raw, country, phone, flag):
    assert cznorm.normalize_phone(raw, country) == (phone, flag)


def test_best_phone_prefers_first_usable():
    assert cznorm.best_phone(['junk 12', '(415) 555-0100']) == ('+14155550100', None)
    assert cznorm.best_phone(['', '  ']) == ('', None)
    assert cznorm.best_phone(['12']) == ('', 'invalid')


def test_unnamed_role():
    assert cznorm.unnamed_role(['+1 415 555 0100', '', '(416) 555-0101', 'n/a']) == 'phone'
    assert cznorm.unnamed_role(['Ask for Decision maker'] * 5) == 'contact_name'
    assert cznorm.unnamed_role(['C Suite', 'C-Suite', 'c suite']) == 'title'
    assert cznorm.unnamed_role(['', '']) is None
    assert cznorm.unnamed_role(['Retail', 'Food']) is None


def test_rue_sheet_passthrough_names_columns_and_cleans_phones():
    text, n, kind = cznorm.normalize(RUE, 'cleaned', 'customers')
    assert (n, kind) == (4, 'cleaned')
    rows = list(csv.DictReader(io.StringIO(text)))
    assert list(rows[0].keys()) == ['contact_name', 'company_name', 'title', 'phone', 'email', 'website',
                                    'phone_flag', 'customers']
    assert [r['phone'] for r in rows] == ['+14155550100', '+8676955500109', '', '']
    assert [r['phone_flag'] for r in rows] == ['', '', '', 'invalid']
    assert rows[0]['contact_name'] == 'Ask for Decision maker' and rows[0]['title'] == 'C Suite'


def test_phone_aliases_and_fallback_columns():
    text, _, _ = cznorm.normalize(
        'Company,Website,Email,Phone 1,Phone 2,Country\n'
        'A,a.example,a@a.example,n/a,020 7946 0958,GB\n', 'cleaned')
    r = next(csv.DictReader(io.StringIO(text)))
    assert r['phone'] == '+442079460958' and r['phone_flag'] == ''


def test_placeholder_first_name_moves_to_contact_name():
    text, _, _ = cznorm.normalize(
        'website,company_name,email,first_name\n'
        'a.example,A,a@a.example,Ask for Decision maker\n'
        'b.example,B,b@b.example,Maria\n', 'cleaned')
    a, b = csv.DictReader(io.StringIO(text))
    assert (a['first_name'], a['contact_name']) == ('', 'Ask for Decision maker')
    assert (b['first_name'], b['contact_name']) == ('Maria', '')


def test_list_without_phone_is_unchanged():
    src = 'website,company_name,email\na.example,A,a@a.example\n'
    text, n, _ = cznorm.normalize(src, 'cleaned')
    assert n == 1 and text == src


def test_aliases_in_sync_with_worker():
    ts = open(os.path.join(os.path.dirname(__file__), '..', '..', 'src', 'czcore.ts'), encoding='utf-8').read()
    for alias, target in cznorm.CLEANED_ALIASES.items():
        assert '%s: "%s"' % (alias, target) in ts, alias
