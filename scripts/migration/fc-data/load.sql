-- The caller holds the source_control row lock for the full import and verification.
DELETE FROM fc.saves t WHERE NOT EXISTS (SELECT FROM incoming i WHERE i.collection='fc_saves' AND i.doc->>'_id'=t.save_key);
INSERT INTO fc.saves AS t (doc) SELECT doc FROM incoming WHERE collection='fc_saves'
  ON CONFLICT (save_key) DO UPDATE SET doc=excluded.doc WHERE t.doc IS DISTINCT FROM excluded.doc;

DELETE FROM fc.quotas t WHERE NOT EXISTS (SELECT FROM incoming i WHERE i.collection='fc_save_quotas' AND i.doc->>'_id'=t.owner_uid);
INSERT INTO fc.quotas AS t (doc) SELECT doc FROM incoming WHERE collection='fc_save_quotas'
  ON CONFLICT (owner_uid) DO UPDATE SET doc=excluded.doc WHERE t.doc IS DISTINCT FROM excluded.doc;

DELETE FROM fc.sessions t WHERE NOT EXISTS (SELECT FROM incoming i WHERE i.collection='ylf_app_sessions' AND i.doc->>'_id'=t.record_key);
INSERT INTO fc.sessions AS t (doc) SELECT doc FROM incoming WHERE collection='ylf_app_sessions'
  ON CONFLICT (record_key) DO UPDATE SET doc=excluded.doc WHERE t.doc IS DISTINCT FROM excluded.doc;

DO $$
BEGIN
  IF EXISTS (
    SELECT FROM (SELECT owner_uid, count(*) AS n FROM fc.saves GROUP BY owner_uid) s
    FULL JOIN fc.quotas q USING (owner_uid) WHERE coalesce(s.n, 0) IS DISTINCT FROM q.save_count
  ) THEN RAISE EXCEPTION 'FC save count and source quota disagree'; END IF;
  IF EXISTS (
    WITH stored AS (
      SELECT 'fc_saves' AS collection, doc FROM fc.saves UNION ALL
      SELECT 'fc_save_quotas', doc FROM fc.quotas UNION ALL SELECT 'ylf_app_sessions', doc FROM fc.sessions
    )
    (SELECT * FROM stored EXCEPT ALL SELECT collection, doc FROM incoming)
    UNION ALL (SELECT collection, doc FROM incoming EXCEPT ALL SELECT * FROM stored)
  ) THEN RAISE EXCEPTION 'FC document readback mismatch'; END IF;
END $$;
