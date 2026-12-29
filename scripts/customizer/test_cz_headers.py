"""Cleaned lists with non-canonical headers (2026-11-13 hotfix): aliased
columns are renamed to the canonical cleaned names, everything else is kept,
and a `customers` column carrying the profile token is added when missing."""
import pytest

import cznorm
from test_cz_agent import FakeApi, JID, env  # noqa: F401 (env is a fixture)

INLUME = 'website, company name, email, industry, linkedin_url, facebook_url, notes'
ROW = 'clinic.example,"Clinic, Inc",a@clinic.example;b@clinic.example,Health,li/x,fb/x,keep me'


def test_inlume_header_is_renamed_and_values_kept():
    out, n, kind = cznorm.normalize('﻿' + INLUME + '\r\n' + ROW + '\r\n', 'cleaned', 'patients')
    assert (n, kind) == (1, 'cleaned')
    lines = out.splitlines()
    assert lines[0] == ('website,company_name,email,industry,linkedin,facebook_url,notes,customers')
    assert lines[1] == 'clinic.example,"Clinic, Inc",a@clinic.example,Health,li/x,fb/x,keep me,patients'


@pytest.mark.parametrize('head,want', [
    ('Website,Company Name,E-mail', 'website,company_name,email'),
    ('domain,company,email_address', 'website,company_name,email'),
    ('Website URL,Business Name,Email Address,LinkedIn Profile,Facebook',
     'website,company_name,email,linkedin,facebook_url'),
    ('site,organization,e-mail', 'website,company_name,email'),
    # ZoomInfo export (2026-11-18)
    ('Company URL,Company Name,Email', 'website,company_name,email'),
    ('company_website,company,email', 'website,company_name,email'),
    # an alias never shadows an existing canonical column
    ('website,domain,company_name,company,email', 'website,domain,company_name,company,email'),
])
def test_alias_variants(head, want):
    cols = len(head.split(','))
    row = ','.join('x@y.example' if i == 2 else 'v%d' % i for i in range(cols))
    if head.startswith('website,domain'):
        row = 'w,d,c,c2,x@y.example'
    out, n, _ = cznorm.normalize(head + '\n' + row + '\n', 'cleaned', 'clients')
    lines = out.splitlines()
    assert n == 1
    assert lines[0] == want + ',customers'
    assert lines[1] == row + ',clients'


def test_existing_customers_column_is_kept_untouched():
    head = 'website,company_name,email,Customers'
    out, _, _ = cznorm.normalize(head + '\nw,c,e@x.example,clients\n', 'cleaned', 'patients')
    assert out == 'website,company_name,email,customers\nw,c,e@x.example,clients\n'


def test_short_rows_are_padded_before_customers():
    out, _, _ = cznorm.normalize('website,company,email,notes\nw,c,e@x.example\n', 'cleaned', 'patients')
    assert out.splitlines()[1] == 'w,c,e@x.example,,patients'


def test_missing_required_still_raises():
    with pytest.raises(cznorm.NormalizeError, match='company_name'):
        cznorm.normalize('Website,E-mail\nw,e@x.example\n', 'cleaned', 'patients')


class InlumeApi(FakeApi):
    def input(self, jid):
        self.calls.append(('input', jid))
        return 200, ('﻿' + INLUME + '\r\n' + ROW + '\r\n').encode('utf-8')


def test_agent_writes_canonical_header_with_profile_customer(env):  # noqa: F811
    job = {'id': JID, 'profile': 'inlume', 'source': 'cleaned',
           'filename_token': '_patients_builtwith_inlume_inlume_', 'input_rows': 1}
    ag, api, sh = env(api=InlumeApi(queue=[job]))
    ag.claim_loop()
    assert len(sh.launched) == 1
    with open(sh.launched[0][1], encoding='utf-8') as f:
        head = f.read().splitlines()[0]
    assert head == 'website,company_name,email,industry,linkedin,facebook_url,notes,customers'
