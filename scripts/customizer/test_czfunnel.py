"""czfunnel: per-list counts read from a pipeline job dir (list ledger, 2026-12-04)."""
import cz_agent
import czfunnel


def put(root, rel, rows, header='website,email,source'):
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(header + '\n' + ''.join(r + '\n' for r in rows))
    return p


def test_funnel_counts_data_rows_and_skips_missing_files(tmp_path):
    put(tmp_path, 'WithEmail/WithEmailLeads.csv', ['a.com,a@a.com,builtwith'] * 5)
    put(tmp_path, 'NoEmail/NoEmailLeads.csv', [])  # header only = 0, not missing
    put(tmp_path, 'WithEmail/DisabledEmailLeads.csv', ['a.com,a@a.com,builtwith'] * 2)
    put(tmp_path, 'Rescrape/RescrapeNoEmailLeads.csv', ['a.com,,"multi\nline"'])
    result = put(tmp_path, 'Results/x_personalized.csv',
                 ['a.com,a@a.com,builtwith', 'b.com,b@b.com,builtwith-rescrape-crawl', 'c.com,c@c.com,'])
    assert czfunnel.funnel(str(tmp_path), str(result)) == {
        'with_email': 5, 'no_email': 0, 'failed_verification': 2, 'recrawled': 1,
        'personalized': 3, 'personalized_crawled': 1}


def test_safe_never_raises_and_empty_dir_is_empty(tmp_path, monkeypatch):
    assert czfunnel.safe(str(tmp_path / 'nope')) == {}
    monkeypatch.setattr(czfunnel, 'funnel', lambda *a: 1 / 0)
    assert czfunnel.safe(str(tmp_path)) == {}


class Api:
    def __init__(self):
        self.body = None

    def result(self, jid, data):
        return 200, {}

    def progress(self, *a):
        return 200, {}

    def rows(self, jid, seq, rows):
        return 200, {}

    def complete(self, jid, body):
        self.body = body
        return 200, {'ok': True}


def test_post_result_sends_funnel_only_when_there_is_one(tmp_path):
    f = tmp_path / 'r.csv'
    f.write_text('email\n')
    api = Api()
    cz_agent.post_result(api, 'cz_x', str(f), [], {'with_email': 5})
    assert api.body == {'ok': True, 'rows': 0, 'chunks': 0, 'funnel': {'with_email': 5}}
    cz_agent.post_result(api, 'cz_x', str(f), [], {})
    assert api.body == {'ok': True, 'rows': 0, 'chunks': 0}
