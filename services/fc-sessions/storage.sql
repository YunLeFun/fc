BEGIN;
CREATE OR REPLACE FUNCTION fc.require_session_source() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  PERFORM 1 FROM fc.source_control WHERE singleton AND session_authority='postgres' AND session_sha256 IS NOT NULL
    FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'FC sessions not adopted' USING ERRCODE='55000'; END IF;
END $$;
REVOKE ALL ON FUNCTION fc.require_session_source() FROM PUBLIC;
CREATE INDEX IF NOT EXISTS sessions_active_owner ON fc.sessions
  (owner_uid, fc.integer_value(doc->'createdAt'), record_key) WHERE kind='session' AND doc->>'status'='active';
COMMIT;
