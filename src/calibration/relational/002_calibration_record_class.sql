-- CAL-052C. Distingue synthetic de human_verified dentro de calibration.
-- No toca el esquema public ni las tablas del CRM.
-- La base que ya tiene 001 recibe esta sentencia; una base nueva ya trae la columna en 001.

ALTER TABLE calibration.source_document
  ADD COLUMN IF NOT EXISTS record_class text;

UPDATE calibration.source_document
   SET record_class = CASE corpus
     WHEN 'synthetic' THEN 'synthetic'
     WHEN 'human' THEN 'human_verified'
   END
 WHERE record_class IS NULL;

ALTER TABLE calibration.source_document
  ALTER COLUMN record_class SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'source_document_record_class_check'
       AND conrelid = 'calibration.source_document'::regclass
  ) THEN
    ALTER TABLE calibration.source_document
      ADD CONSTRAINT source_document_record_class_check
      CHECK (
        (corpus = 'synthetic' AND record_class = 'synthetic')
        OR (corpus = 'human' AND record_class = 'human_verified')
      );
  END IF;
END $$;

CREATE OR REPLACE FUNCTION calibration.reject_source_rewrite()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.subject_id IS DISTINCT FROM OLD.subject_id
     OR NEW.channel IS DISTINCT FROM OLD.channel
     OR NEW.corpus IS DISTINCT FROM OLD.corpus
     OR NEW.record_class IS DISTINCT FROM OLD.record_class
     OR NEW.source_case_key IS DISTINCT FROM OLD.source_case_key
     OR NEW.document_sha256 IS DISTINCT FROM OLD.document_sha256
     OR NEW.original_json IS DISTINCT FROM OLD.original_json
     OR NEW.recorded_at IS DISTINCT FROM OLD.recorded_at THEN
    RAISE EXCEPTION 'calibration source is immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE INDEX IF NOT EXISTS source_document_record_class_idx
  ON calibration.source_document (record_class, subject_id);
