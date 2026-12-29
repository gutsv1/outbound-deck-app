-- Daily "Lead Contacted" per company (Outbound Deck /reports).
-- Same rules as /srv/sdr-ops/daily-report/report_tpl.sql (fmt.py's source),
-- plus sent/bounced and the "NEW · <bucket>" sub-rows. @d0/@d1 are replaced
-- by dailyreport.py with validated 'YYYY-MM-DD' literals.
WITH c AS (SELECT id, ANY_VALUE(name) name FROM `@dataset.raw_campaigns` GROUP BY 1),
dd AS (
  SELECT d.*, c.name FROM `@dataset.raw_campaign_daily` d LEFT JOIN c ON c.id = d.campaign_id
  WHERE date BETWEEN @d0 AND @d1 QUALIFY ROW_NUMBER() OVER (PARTITION BY campaign_id, date ORDER BY _synced_at DESC) = 1),
l AS (
  SELECT r.workspace, c.name, r.email,
    DATE(TIMESTAMP(COALESCE(JSON_VALUE(SAFE.PARSE_JSON(JSON_VALUE(r._payload)), '$.timestamp_last_interest_change'),
                            JSON_VALUE(r._payload, '$.timestamp_last_interest_change')))) date
  FROM `@dataset.raw_leads` r LEFT JOIN c ON c.id = r.campaign_id
  WHERE r.lt_interest_status IN (1, 2, 3, 4)),
x AS (
  SELECT date, workspace, name, new_leads_contacted contacted, replies, opportunities oldpos, sent, bounced, CAST(NULL AS STRING) email FROM dd
  UNION ALL
  SELECT date, workspace, name, NULL, NULL, NULL, NULL, NULL, email FROM l WHERE date BETWEEN @d0 AND @d1),
y AS (
  SELECT *, CASE
    WHEN workspace = 'salescanyon' THEN 'SC'
    WHEN LOWER(name) LIKE '%bryt%' THEN 'Bryt'
    WHEN LOWER(name) LIKE 'wayback%' THEN 'Wayback'
    WHEN LOWER(name) LIKE '%inlume%' THEN 'Inlume'
    WHEN LOWER(name) LIKE '%be%series%' THEN 'BigShelf'
    WHEN workspace = 'pelicaniq' OR name LIKE 'PLQ%' THEN 'PLQ'
    ELSE 'Westpeak' END co,
    IF(STARTS_WITH(name, 'NEW · '), 'NEW · ' || TRIM(SPLIT(name, '·')[SAFE_OFFSET(1)]), NULL) sub
  FROM x)
SELECT 'main' k, CAST(date AS STRING) date, co, CAST(NULL AS STRING) parent, SUM(contacted) contacted, SUM(replies) replies,
  SUM(oldpos) oldpos, COUNT(DISTINCT email) newpos, SUM(sent) sent, SUM(bounced) bounced
FROM y GROUP BY 2, 3
UNION ALL
SELECT 'sub', CAST(date AS STRING), sub, ANY_VALUE(co), SUM(contacted), SUM(replies), SUM(oldpos), COUNT(DISTINCT email), SUM(sent), SUM(bounced)
FROM y WHERE sub IS NOT NULL GROUP BY 2, 3
ORDER BY 2, 1, 3
