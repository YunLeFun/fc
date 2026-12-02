-- A single MVCC snapshot, after all API transactions have released their source row locks.
SELECT jsonb_build_object(
  'authority', authority, 'baseline', source_sha256,
  'saves', coalesce((SELECT jsonb_agg(jsonb_build_object('doc',doc,'encoded',encoded_strings) ORDER BY save_key)
                     FROM fc.saves),'[]'::jsonb),
  'quotas', coalesce((SELECT jsonb_agg(doc ORDER BY owner_uid) FROM fc.quotas),'[]'::jsonb)
) FROM fc.source_control WHERE singleton AND authority='saves-frozen';
