BEGIN;
CREATE TABLE IF NOT EXISTS fc.account_read_source (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  mode text NOT NULL DEFAULT 'shadow' CHECK (mode IN ('shadow','live','frozen')),
  observed_ms bigint NOT NULL DEFAULT 0,
  snapshot_hash text CHECK (snapshot_hash ~ '^[a-f0-9]{64}$')
);
INSERT INTO fc.account_read_source(singleton) VALUES(true) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS fc.account_documents (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  kind text NOT NULL CHECK (kind IN ('user_profiles','user_memberships')),
  doc jsonb NOT NULL,
  source_key text COLLATE "C" GENERATED ALWAYS AS (doc->>'_id') STORED NOT NULL,
  owner_uid text COLLATE "C" GENERATED ALWAYS AS
    (CASE WHEN kind='user_memberships' THEN coalesce(nullif(doc->>'userId',''),doc->>'_id') ELSE doc->>'_id' END) STORED NOT NULL,
  UNIQUE(kind,source_key),
  CHECK (jsonb_typeof(doc->'_id')='string' AND source_key<>''),
  CHECK (kind<>'user_memberships' OR NOT doc ? 'userId' OR jsonb_typeof(doc->'userId') IN ('null','string')),
  CHECK (CASE WHEN kind='user_profiles' THEN doc - ARRAY['_id','nickname','login','avatar'] = '{}'::jsonb
              ELSE doc - ARRAY['_id','userId','expireAt'] = '{}'::jsonb END)
);
CREATE INDEX IF NOT EXISTS account_docs_by_owner ON fc.account_documents(kind, owner_uid);

CREATE OR REPLACE FUNCTION fc.read_account(subject text, pinned_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM 1 FROM fc.account_read_source WHERE singleton AND snapshot_hash IS NOT NULL AND
    ((mode='live' AND pinned_hash IS NULL) OR (mode='shadow' AND snapshot_hash=pinned_hash)) FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'FC account source unavailable' USING ERRCODE='55000'; END IF;
  RETURN jsonb_build_object('profile',(SELECT doc-'_id' FROM fc.account_documents
    WHERE kind='user_profiles' AND source_key=subject),
    'expiry',(SELECT doc->'expireAt' FROM fc.account_documents
    WHERE kind='user_memberships' AND owner_uid=subject ORDER BY (source_key=subject) DESC,source_key LIMIT 1));
END $$;
REVOKE ALL ON FUNCTION fc.read_account(text,text) FROM PUBLIC;
COMMIT;
