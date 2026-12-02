SELECT jsonb_build_object(
  'fc_saves', coalesce((SELECT jsonb_agg(doc ORDER BY save_key) FROM fc.saves), '[]'::jsonb),
  'fc_save_quotas', coalesce((SELECT jsonb_agg(doc ORDER BY owner_uid) FROM fc.quotas), '[]'::jsonb),
  'ylf_app_sessions', coalesce((SELECT jsonb_agg(doc ORDER BY record_key) FROM fc.sessions), '[]'::jsonb)
);
