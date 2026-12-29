"""Cleaned lists (source 'cleaned'): the host passes the team's file through
as-is instead of normalizing it to the 18-column schema."""
import os

import pytest

import cznorm
from test_cz_agent import FakeApi, JID, env  # noqa: F401 (env is a fixture)

JULIO = ('website,category,tech_spend,monthly_revenue,company_name,email,industry,headcount,'
         'facebook_url,linkedin,city,state,country,customers')
ROWS = [
    'highbrow.example,cart new sites,,,High Brow,,Food And Drink,,facebook.com/hb,,Franklin,TN,US,customers',
    'zen.example,cart new sites,,,"Zen Dog, Training",a@zen.example:b@zen.example,Pets,,,,Somerville,MA,US,customers',
]


def test_passthrough_keeps_every_column_and_value():
    text = '﻿' + JULIO + '\r\n' + '\r\n'.join(ROWS) + '\r\n\r\n'
    out, n, kind = cznorm.normalize(text, 'cleaned')
    assert (n, kind) == (2, 'cleaned')
    lines = out.splitlines()
    assert lines[0] == JULIO  # no BOM, no rename, customers column kept
    assert lines[1] == ROWS[0]
    assert lines[2] == ROWS[1].replace('a@zen.example:b@zen.example', 'a@zen.example')


def test_passthrough_accepts_the_18_column_legacy_prep_layout():
    head = ','.join(cznorm.SCHEMA)
    fill = {'email': 'x@y.example', 'phone': '+14155550100'}
    row = ','.join(fill.get(c, c + '1') for c in cznorm.SCHEMA)
    out, n, _ = cznorm.normalize(head + '\n' + row + '\n', 'cleaned')
    want = head.replace('linkedin_url', 'linkedin')  # canonical cleaned name
    # A phone column gains phone_flag (2026-11-16): '' when the phone is usable.
    assert n == 1 and out == want + ',phone_flag\n' + row + ',\n'


def test_passthrough_requires_the_pipeline_columns():
    with pytest.raises(cznorm.NormalizeError, match='company_name'):
        cznorm.normalize('website,email\na.example,a@a.example\n', 'cleaned')


def test_raw_sources_still_normalize():
    text = 'Domain,Emails,Company Name,Vertical,Telephones\nA.example,a@a.example;b@a.example,A,Shop,1\n'
    out, n, kind = cznorm.normalize(text, 'builtwith')
    assert kind == 'builtwith' and out.splitlines()[0] == ','.join(cznorm.SCHEMA)


class CleanedApi(FakeApi):
    def input(self, jid):
        self.calls.append(('input', jid))
        return 200, ('﻿' + JULIO + '\r\n' + '\r\n'.join(ROWS) + '\r\n').encode('utf-8')


def test_agent_launches_a_cleaned_job_unnormalized(env, tmp_path):  # noqa: F811
    job = {'id': JID, 'profile': 'westpeak', 'source': 'cleaned',
           'filename_token': '_customers_builtwith_westpeak_wp-general_', 'input_rows': 2}
    ag, api, sh = env(api=CleanedApi(queue=[job]))
    ag.claim_loop()
    assert len(sh.launched) == 1
    path = sh.launched[0][1]
    assert path.endswith('_customers_builtwith_westpeak_wp-general_9800.csv')
    with open(path, encoding='utf-8') as f:
        assert f.read().splitlines()[0] == JULIO
    assert 'complete' not in api.names()
    assert os.path.isfile(os.path.join(str(tmp_path / 'cz'), JID, 'job.json'))
