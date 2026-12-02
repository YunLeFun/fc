BEGIN;

-- Old full-snapshot importers already require authority='cloudbase'.
ALTER TABLE fc.source_control DROP CONSTRAINT IF EXISTS source_control_authority_check;
ALTER TABLE fc.source_control ADD CONSTRAINT source_control_authority_check
  CHECK (authority IN ('cloudbase', 'saves-frozen', 'saves-postgres', 'postgres'));

-- jsonb cannot contain a zero byte. Only new saves with such strings carry JSON-string
-- encoded payloads. Legacy documents and their public keys remain untouched.
ALTER TABLE fc.saves ADD COLUMN IF NOT EXISTS encoded_strings boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION fc.require_save_source() RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  PERFORM 1 FROM fc.source_control WHERE singleton AND authority IN ('saves-postgres','postgres')
    FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FC saves not adopted' USING ERRCODE='55000';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION fc.list_saves(uid text, maximum integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  PERFORM fc.require_save_source();
  IF maximum IS NULL OR maximum < 1 THEN RAISE invalid_parameter_value; END IF;
  RETURN (SELECT coalesce(jsonb_agg(jsonb_build_object('_id',save_key,'name',doc->'name',
    'rom',doc->'rom','updatedAt',updated_ms,'encoded',encoded_strings) ORDER BY updated_ms DESC,save_key),'[]'::jsonb)
    FROM (SELECT doc,save_key,updated_ms,encoded_strings FROM fc.saves WHERE owner_uid=uid
      ORDER BY updated_ms DESC,save_key LIMIT maximum) s);
END $$;

CREATE OR REPLACE FUNCTION fc.get_save(uid text, key text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  PERFORM fc.require_save_source();
  RETURN (SELECT jsonb_build_object('state',doc->'state','encoded',encoded_strings) FROM fc.saves WHERE owner_uid=uid AND save_key=key);
END $$;

DROP FUNCTION IF EXISTS fc.create_save(text,text,text,text,integer);
CREATE OR REPLACE FUNCTION fc.create_save(uid text, name text, rom text, state text, maximum integer, encoded boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  save_id uuid := uuidv7();
  saved_ms bigint := floor(extract(epoch FROM statement_timestamp()) * 1000);
  metadata jsonb;
  existing bigint;
BEGIN
  PERFORM fc.require_save_source();
  IF uid IS NULL OR uid='' OR encoded IS NULL OR name IS NULL OR rom IS NULL OR state IS NULL
     OR length(name) NOT BETWEEN 1 AND (CASE WHEN encoded THEN 1538 ELSE 256 END)
     OR length(rom) NOT BETWEEN 1 AND (CASE WHEN encoded THEN 1538 ELSE 256 END)
     OR octet_length(state) NOT BETWEEN 1 AND (CASE WHEN encoded THEN 1700000 ELSE 1500000 END)
     OR maximum IS NULL OR maximum < 1 THEN
    RAISE invalid_parameter_value;
  END IF;
  INSERT INTO fc.quotas (doc) VALUES (jsonb_build_object('_id',uid,'userId',uid,'count',0))
    ON CONFLICT (owner_uid) DO NOTHING;
  SELECT save_count INTO STRICT existing FROM fc.quotas WHERE owner_uid=uid FOR UPDATE;
  IF existing >= maximum THEN
    RAISE EXCEPTION 'FC save limit reached' USING ERRCODE='FC001';
  END IF;
  metadata := jsonb_build_object('_id',save_id::text,'name',name,'rom',rom,'updatedAt',saved_ms);
  INSERT INTO fc.saves (id,doc,encoded_strings) VALUES (save_id, metadata || jsonb_build_object('state',state,'userId',uid),encoded);
  UPDATE fc.quotas SET doc=doc || jsonb_build_object('count',existing+1,'updatedAt',saved_ms) WHERE owner_uid=uid;
  RETURN metadata || jsonb_build_object('encoded',encoded);
END $$;

CREATE OR REPLACE FUNCTION fc.remove_save(uid text, key text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  existing bigint;
  saved_ms bigint := floor(extract(epoch FROM statement_timestamp()) * 1000);
BEGIN
  PERFORM fc.require_save_source();
  SELECT save_count INTO existing FROM fc.quotas WHERE owner_uid=uid FOR UPDATE;
  DELETE FROM fc.saves WHERE owner_uid=uid AND save_key=key;
  IF NOT FOUND THEN RETURN false; END IF;
  IF existing IS NULL OR existing < 1 THEN
    RAISE EXCEPTION 'FC quota inconsistent' USING ERRCODE='23514';
  END IF;
  UPDATE fc.quotas SET doc=doc || jsonb_build_object('count',existing-1,'updatedAt',saved_ms) WHERE owner_uid=uid;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION fc.require_save_source(), fc.list_saves(text,integer),fc.get_save(text,text),
  fc.create_save(text,text,text,text,integer,boolean),fc.remove_save(text,text) FROM PUBLIC;
COMMIT;
