BEGIN;
CREATE SCHEMA IF NOT EXISTS fc;
REVOKE ALL ON SCHEMA fc FROM PUBLIC;

CREATE TABLE IF NOT EXISTS fc.source_control (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  authority text NOT NULL DEFAULT 'cloudbase' CHECK (authority IN ('cloudbase','postgres')),
  observed_ms bigint NOT NULL DEFAULT 0,
  source_sha256 text CHECK (source_sha256 ~ '^[0-9a-f]{64}$')
);
INSERT INTO fc.source_control (singleton) VALUES (true) ON CONFLICT DO NOTHING;

-- RunCommands returns MongoDB Extended JSON. Preserve that original representation in doc.
CREATE OR REPLACE FUNCTION fc.integer_value(v jsonb) RETURNS bigint
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $$
  SELECT CASE WHEN n = trunc(n) THEN n::bigint END FROM (SELECT coalesce(
    v->>'$numberInt', v->>'$numberLong', v->>'$numberDouble',
    CASE WHEN jsonb_typeof(v) = 'number' THEN v #>> '{}' END)::numeric AS n) value
$$;

CREATE TABLE IF NOT EXISTS fc.saves (
  id uuid PRIMARY KEY DEFAULT pg_catalog.uuidv7(),
  doc jsonb NOT NULL,
  save_key text COLLATE "C" GENERATED ALWAYS AS (doc->>'_id') STORED NOT NULL UNIQUE,
  owner_uid text COLLATE "C" GENERATED ALWAYS AS (doc->>'userId') STORED NOT NULL,
  updated_ms bigint GENERATED ALWAYS AS (fc.integer_value(doc->'updatedAt')) STORED NOT NULL,
  CHECK (jsonb_typeof(doc->'_id') = 'string' AND save_key <> ''),
  CHECK (jsonb_typeof(doc->'userId') = 'string' AND owner_uid <> ''),
  CHECK (doc ?& ARRAY['rom','name','state'] AND jsonb_typeof(doc->'rom') = 'string'
    AND jsonb_typeof(doc->'name') = 'string' AND jsonb_typeof(doc->'state') = 'string')
);
CREATE INDEX IF NOT EXISTS saves_owner_updated ON fc.saves (owner_uid, updated_ms DESC, save_key);

CREATE TABLE IF NOT EXISTS fc.quotas (
  doc jsonb NOT NULL,
  owner_uid text COLLATE "C" GENERATED ALWAYS AS (doc->>'userId') STORED PRIMARY KEY,
  save_count bigint GENERATED ALWAYS AS (fc.integer_value(doc->'count')) STORED NOT NULL CHECK (save_count >= 0),
  CHECK (jsonb_typeof(doc->'userId') = 'string' AND owner_uid <> '' AND doc ? '_id'
    AND jsonb_typeof(doc->'_id') = 'string' AND (doc->>'_id') COLLATE "C" = owner_uid)
);

CREATE TABLE IF NOT EXISTS fc.sessions (
  doc jsonb NOT NULL,
  record_key text COLLATE "C" GENERATED ALWAYS AS (doc->>'_id') STORED PRIMARY KEY,
  owner_uid text COLLATE "C" GENERATED ALWAYS AS (doc->>'userId') STORED NOT NULL,
  kind text GENERATED ALWAYS AS (doc->>'recordType') STORED NOT NULL CHECK (kind IN ('session','user_index')),
  CHECK (jsonb_typeof(doc->'_id') = 'string' AND record_key <> ''),
  CHECK (jsonb_typeof(doc->'userId') = 'string' AND owner_uid <> ''),
  CHECK ((doc->>'appId' = 'fc') IS TRUE),
  CHECK ((CASE WHEN kind = 'session' THEN doc->>'status' IN ('active','expired','revoked')
    ELSE jsonb_typeof(doc->'active') = 'array' END) IS TRUE)
);
CREATE INDEX IF NOT EXISTS sessions_owner_kind ON fc.sessions (owner_uid, kind);
COMMIT;
