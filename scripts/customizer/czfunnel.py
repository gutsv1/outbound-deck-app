"""Per-list funnel of one AutomaticPipelineV2 run, read from its job dir. No network, no writes.

WHY: Outbound Deck only ever saw the final personalized rows, so "how many rows had no
email / failed verification / were re-crawled" was lost when the job dir was dropped.
The counts ride along on `complete` (cz_agent.post_result) and show in the list ledger.
A missing file leaves its key out (older pipeline layouts, steps that did not run);
nothing here may ever fail a job: use safe().
"""
import csv
import os

csv.field_size_limit(10 ** 9)

# key -> path under the job dir. Data rows (header excluded) of each file.
FILES = {
    'with_email': 'WithEmail/WithEmailLeads.csv',            # rows that arrived with an email
    'no_email': 'NoEmail/NoEmailLeads.csv',                  # rows that arrived without one (crawled)
    'crawl_found': 'NoEmail/batches/EmailScrapedLeads.csv',  # first crawl found an email / FB / phone
    'excluded_personal': 'WithEmail/gmail_excluded.csv',
    'excluded_country': 'WithEmail/non_demo_excluded.csv',
    'verified': 'WithEmail/VerifiedEmailLeads.csv',
    'failed_verification': 'WithEmail/DisabledEmailLeads.csv',
    'recrawled': 'Rescrape/RescrapeNoEmailLeads.csv',        # failed verification -> site re-crawled
    'recrawl_found': 'Rescrape/batches/EmailScrapedLeads.csv',
    'recrawl_verified': 'Rescrape/WithEmail/VerifiedEmailLeads.csv',
    'invalid_site': 'Results/02-invalid.csv',
    'nothing_extracted': 'Results/03-unsuccess_extraction.csv',
    'non_english': 'Results/04-non_en.csv',
    'customization_failed': 'Results/06-unsuccessful_customization.csv',
}


def count_rows(path):
    """Data rows of a CSV (quoted newlines safe), or None when it is missing/unreadable."""
    try:
        with open(path, newline='', encoding='utf-8', errors='replace') as f:
            reader = csv.reader(f)
            next(reader, None)
            return sum(1 for row in reader if row)
    except (OSError, csv.Error):
        return None


def crawled_rows(result_path):
    """(rows, rows whose email came from a crawl) of the personalized CSV: the pipeline
    marks those in `source` (`builtwith-rescrape-crawl`, `...-crawl`)."""
    try:
        with open(result_path, newline='', encoding='utf-8', errors='replace') as f:
            total = crawled = 0
            for row in csv.DictReader(f):
                total += 1
                crawled += 'crawl' in (row.get('source') or '').lower()
            return total, crawled
    except (OSError, csv.Error):
        return None


def funnel(pdir, result_path=None):
    """{key: int} for every count that could be read."""
    out = {}
    for key, rel in FILES.items():
        n = count_rows(os.path.join(pdir, rel))
        if n is not None:
            out[key] = n
    if result_path:
        got = crawled_rows(result_path)
        if got:
            out['personalized'], out['personalized_crawled'] = got
    return out


def safe(pdir, result_path=None):
    """funnel() that never raises: a job must not fail because its counts could not be read."""
    try:
        return funnel(pdir, result_path)
    except Exception:  # noqa: BLE001 - reporting only
        return {}
