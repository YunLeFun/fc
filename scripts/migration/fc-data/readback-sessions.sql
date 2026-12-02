SELECT coalesce(jsonb_agg(doc ORDER BY record_key), '[]'::jsonb) FROM fc.sessions;
