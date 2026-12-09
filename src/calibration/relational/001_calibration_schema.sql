-- CAL-052B. Esquema calibration sobre la instancia que ya usa staging.
-- No está en STAGING_MIGRATION_FILES y Nest no lo aplica: DB_SYNCHRONIZE sigue en false.
-- No altera el esquema public ni las tablas del CRM.
-- El rollback ordinario es volver a leer GitHub. Este archivo no borra el esquema.

CREATE SCHEMA IF NOT EXISTS calibration;
REVOKE ALL ON SCHEMA calibration FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM information_schema.columns
     WHERE table_schema = 'calibration'
       AND table_name = 'source_document'
       AND column_name = 'subject_id'
  ) AND NOT EXISTS (
    SELECT 1
      FROM information_schema.columns
     WHERE table_schema = 'calibration'
       AND table_name = 'source_document'
       AND column_name = 'corpus'
  ) THEN
    RAISE EXCEPTION 'calibration schema is an older prototype';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS calibration.source_document (
  subject_id text PRIMARY KEY CHECK (subject_id ~ '^(AF|RQ|CQ)-[0-9]{6}$'),
  channel text NOT NULL CHECK (channel IN ('af', 'rq', 'cq')),
  corpus text NOT NULL CHECK (corpus IN ('synthetic', 'human')),
  record_class text NOT NULL CHECK (
    (corpus = 'synthetic' AND record_class = 'synthetic')
    OR (corpus = 'human' AND record_class = 'human_verified')
  ),
  source_case_key text NOT NULL UNIQUE CHECK (char_length(source_case_key) BETWEEN 4 AND 150),
  document_sha256 char(64) NOT NULL CHECK (document_sha256 ~ '^[a-f0-9]{64}$'),
  original_json jsonb NOT NULL,
  recorded_at timestamptz NOT NULL,
  imported_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (channel = 'af' AND subject_id LIKE 'AF-%')
    OR (channel = 'rq' AND subject_id LIKE 'RQ-%')
    OR (channel = 'cq' AND subject_id LIKE 'CQ-%')
  )
);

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

DROP TRIGGER IF EXISTS source_document_immutable ON calibration.source_document;
CREATE TRIGGER source_document_immutable
  BEFORE UPDATE ON calibration.source_document
  FOR EACH ROW
  EXECUTE FUNCTION calibration.reject_source_rewrite();

CREATE OR REPLACE FUNCTION calibration.reject_human_source_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.corpus = 'human' THEN
    RAISE EXCEPTION 'calibration source is immutable';
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS source_document_no_human_delete ON calibration.source_document;
CREATE TRIGGER source_document_no_human_delete
  BEFORE DELETE ON calibration.source_document
  FOR EACH ROW
  EXECUTE FUNCTION calibration.reject_human_source_delete();

CREATE INDEX IF NOT EXISTS source_document_corpus_idx
  ON calibration.source_document (corpus, subject_id);
CREATE INDEX IF NOT EXISTS source_document_record_class_idx
  ON calibration.source_document (record_class, subject_id);

CREATE TABLE IF NOT EXISTS calibration.subject (
  subject_id text PRIMARY KEY REFERENCES calibration.source_document (subject_id) ON DELETE CASCADE,
  channel text NOT NULL CHECK (channel IN ('af', 'rq', 'cq')),
  make text,
  model text,
  year integer CHECK (year IS NULL OR year BETWEEN 1950 AND 2100),
  archive_status text NOT NULL CHECK (archive_status IN ('not_provided', 'pending_private_archive', 'archived_private')),
  integrity text NOT NULL CHECK (integrity IN ('complete', 'incomplete')),
  quoted_total_mxn integer CHECK (quoted_total_mxn IS NULL OR quoted_total_mxn >= 0),
  photo_count integer NOT NULL CHECK (photo_count >= 0),
  line_count integer NOT NULL CHECK (line_count >= 0),
  recorded_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS subject_recorded_idx
  ON calibration.subject (recorded_at DESC, subject_id DESC);
CREATE INDEX IF NOT EXISTS subject_model_idx
  ON calibration.subject (lower(model));

CREATE TABLE IF NOT EXISTS calibration.line_item (
  subject_id text NOT NULL REFERENCES calibration.source_document (subject_id) ON DELETE CASCADE,
  line_id text NOT NULL CHECK (char_length(line_id) BETWEEN 1 AND 8),
  part text NOT NULL CHECK (char_length(part) BETWEEN 1 AND 80),
  treatment text,
  price_mxn integer NOT NULL CHECK (price_mxn >= 0),
  provenance text NOT NULL CHECK (provenance IN ('human_quote', 'catalog_inference')),
  PRIMARY KEY (subject_id, line_id)
);

CREATE INDEX IF NOT EXISTS line_item_part_idx
  ON calibration.line_item (lower(part), treatment);

CREATE TABLE IF NOT EXISTS calibration.photograph (
  subject_id text NOT NULL REFERENCES calibration.source_document (subject_id) ON DELETE CASCADE,
  photo_id text NOT NULL CHECK (photo_id ~ '^IMG-[0-9]{6}$'),
  content_sha256 char(64) NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  storage_status text NOT NULL CHECK (storage_status IN ('pending', 'verified', 'orphan')),
  asset_public_id text CHECK (
    asset_public_id IS NULL
    OR (asset_public_id !~* 'https?://' AND char_length(asset_public_id) <= 240)
  ),
  asset_version integer CHECK (asset_version IS NULL OR asset_version >= 1),
  PRIMARY KEY (subject_id, photo_id)
);

CREATE TABLE IF NOT EXISTS calibration.annotation (
  subject_id text NOT NULL REFERENCES calibration.source_document (subject_id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('severity', 'viability', 'color', 'intervention', 'internal_damage', 'paint_scope')),
  annotation_key text NOT NULL CHECK (char_length(annotation_key) BETWEEN 1 AND 80),
  body jsonb NOT NULL,
  state text NOT NULL CHECK (state IN ('proposed', 'recorded', 'conflict', 'pending')),
  PRIMARY KEY (subject_id, kind, annotation_key)
);

CREATE TABLE IF NOT EXISTS calibration.annotation_event (
  subject_id text NOT NULL REFERENCES calibration.source_document (subject_id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('severity', 'viability', 'color', 'intervention', 'internal_damage', 'paint_scope')),
  annotation_key text NOT NULL CHECK (char_length(annotation_key) BETWEEN 1 AND 80),
  body jsonb NOT NULL,
  state text NOT NULL CHECK (state IN ('proposed', 'recorded', 'conflict', 'pending')),
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (subject_id, kind, annotation_key, recorded_at)
);

CREATE OR REPLACE FUNCTION calibration.reject_history_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('calibration.purge_synthetic', true) = 'yes' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'calibration annotation history is immutable';
END;
$$;

DROP TRIGGER IF EXISTS annotation_event_immutable ON calibration.annotation_event;
CREATE TRIGGER annotation_event_immutable
  BEFORE UPDATE OR DELETE ON calibration.annotation_event
  FOR EACH ROW
  EXECUTE FUNCTION calibration.reject_history_mutation();

CREATE TABLE IF NOT EXISTS calibration.approval (
  subject_id text NOT NULL REFERENCES calibration.source_document (subject_id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('severity', 'viability', 'color', 'intervention', 'internal_damage', 'paint_scope')),
  decision text NOT NULL CHECK (decision IN ('validated', 'retained', 'conflict')),
  actor_key text CHECK (actor_key IS NULL OR actor_key !~* '@'),
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (subject_id, kind, recorded_at)
);
