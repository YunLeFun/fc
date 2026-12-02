BEGIN;
ALTER TABLE fc.source_control
  ADD COLUMN IF NOT EXISTS session_authority text NOT NULL DEFAULT 'cloudbase'
    CHECK (session_authority IN ('cloudbase','postgres','frozen')),
  ADD COLUMN IF NOT EXISTS session_observed_ms bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS session_sha256 text CHECK (session_sha256 ~ '^[0-9a-f]{64}$');

-- Older full-database importers write these two fields at the end of their transaction.
-- Refuse that complete transaction once sessions have their own checkpoint, including after a save rollback.
CREATE OR REPLACE FUNCTION fc.guard_full_import() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF OLD.session_observed_ms > 0 OR OLD.session_authority <> 'cloudbase' THEN
    RAISE EXCEPTION 'FC sessions have a separate checkpoint' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER guard_full_import BEFORE UPDATE OF observed_ms, source_sha256 ON fc.source_control
  FOR EACH ROW EXECUTE FUNCTION fc.guard_full_import();
REVOKE ALL ON FUNCTION fc.guard_full_import() FROM PUBLIC;
COMMIT;
