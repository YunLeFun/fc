SELECT jsonb_build_object('authority',session_authority,'baseline',session_sha256,'docs',
  (SELECT coalesce(jsonb_agg(doc ORDER BY record_key),'[]'::jsonb) FROM fc.sessions))
  FROM fc.source_control WHERE singleton AND session_authority='frozen';
