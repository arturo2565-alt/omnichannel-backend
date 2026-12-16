CREATE SCHEMA IF NOT EXISTS calibration_v2;
CREATE TABLE IF NOT EXISTS calibration_v2.v2_heritage_catalog (
  source_revision char(40) PRIMARY KEY,
  catalog_sha256 char(64) NOT NULL UNIQUE,
  documents integer NOT NULL CHECK (documents > 0),
  installed_at timestamptz NOT NULL,
  CHECK (source_revision ~ '^[0-9a-f]{40}$'),
  CHECK (catalog_sha256 ~ '^[0-9a-f]{64}$')
);
CREATE TABLE IF NOT EXISTS calibration_v2.v2_heritage_identity (
  subject_id text PRIMARY KEY,
  source_case_key text NOT NULL UNIQUE,
  document_sha256 char(64) NOT NULL,
  channel text NOT NULL CHECK (channel IN ('af', 'rq', 'cq')),
  provenance text NOT NULL CHECK (provenance = 'human'),
  source_revision char(40) NOT NULL,
  CHECK (subject_id ~ '^(AF|RQ|CQ)-[0-9]{6}$'),
  CHECK (document_sha256 ~ '^[0-9a-f]{64}$')
);
CREATE TABLE IF NOT EXISTS calibration_v2.v2_case (
  subject_id text PRIMARY KEY,
  source_case_key text NOT NULL UNIQUE,
  document_sha256 char(64) NOT NULL,
  origin_text_sha256 char(64) NOT NULL,
  provenance text NOT NULL CHECK (provenance = 'synthetic'),
  channel text NOT NULL CHECK (channel IN ('af', 'rq', 'cq')),
  version integer NOT NULL CHECK (version >= 1),
  make text,
  model text,
  year integer,
  declared_total_mxn integer,
  calculated_total_mxn integer NOT NULL CHECK (calculated_total_mxn >= 0),
  discount_mxn integer NOT NULL CHECK (discount_mxn >= 0),
  joint_prices integer NOT NULL CHECK (joint_prices >= 0),
  review_token char(64) NOT NULL,
  approval_state text NOT NULL CHECK (approval_state = 'human_confirmed'),
  archive_status text NOT NULL CHECK (archive_status IN ('archived_private', 'photos_pending', 'incomplete', 'not_required')),
  recorded_at timestamptz NOT NULL,
  CHECK (subject_id ~ '^(AF|RQ|CQ)-[0-9]{6}$')
);
CREATE TABLE IF NOT EXISTS calibration_v2.v2_line (
  subject_id text NOT NULL REFERENCES calibration_v2.v2_case (subject_id),
  line_id text NOT NULL,
  part text NOT NULL,
  treatment text,
  price_mxn integer NOT NULL CHECK (price_mxn >= 0),
  evidence text NOT NULL CHECK (length(evidence) > 0),
  charge text NOT NULL CHECK (charge IN ('work', 'replacement_part')),
  PRIMARY KEY (subject_id, line_id)
);
CREATE TABLE IF NOT EXISTS calibration_v2.v2_joint (
  subject_id text NOT NULL REFERENCES calibration_v2.v2_case (subject_id),
  joint_id text NOT NULL,
  price_mxn integer NOT NULL CHECK (price_mxn >= 0),
  evidence text NOT NULL CHECK (length(evidence) > 0),
  treatment text,
  PRIMARY KEY (subject_id, joint_id)
);
CREATE TABLE IF NOT EXISTS calibration_v2.v2_joint_part (
  subject_id text NOT NULL,
  joint_id text NOT NULL,
  part text NOT NULL,
  PRIMARY KEY (subject_id, joint_id, part),
  FOREIGN KEY (subject_id, joint_id) REFERENCES calibration_v2.v2_joint (subject_id, joint_id)
);
CREATE TABLE IF NOT EXISTS calibration_v2.v2_photo (
  subject_id text NOT NULL REFERENCES calibration_v2.v2_case (subject_id),
  photo_id text NOT NULL,
  content_sha256 char(64) NOT NULL,
  storage_status text NOT NULL CHECK (storage_status IN ('pending', 'verified', 'failed')),
  PRIMARY KEY (subject_id, photo_id)
);
CREATE TABLE IF NOT EXISTS calibration_v2.v2_outbox (
  id text PRIMARY KEY,
  subject_id text NOT NULL REFERENCES calibration_v2.v2_case (subject_id),
  document_sha256 char(64) NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'retrying', 'exported')),
  attempts integer NOT NULL CHECK (attempts >= 0),
  claimed_at timestamptz,
  last_error text
);
CREATE OR REPLACE FUNCTION calibration_v2.v2_reject_heritage()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM calibration_v2.v2_heritage_identity
    WHERE subject_id = NEW.subject_id
  ) THEN
    RAISE EXCEPTION 'heritage_identity' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE OR REPLACE FUNCTION calibration_v2.v2_joint_complete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF (
    SELECT count(*) FROM calibration_v2.v2_joint_part
    WHERE subject_id = NEW.subject_id AND joint_id = NEW.joint_id
  ) < 2 THEN
    RAISE EXCEPTION 'joint_incomplete' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
DO $v2heritage$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'v2_case_heritage') THEN
    CREATE TRIGGER v2_case_heritage
    BEFORE INSERT OR UPDATE OF subject_id ON calibration_v2.v2_case
    FOR EACH ROW
    EXECUTE FUNCTION calibration_v2.v2_reject_heritage();
  END IF;
END
$v2heritage$;
DO $v2joint$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'v2_joint_complete') THEN
    CREATE CONSTRAINT TRIGGER v2_joint_complete
    AFTER INSERT ON calibration_v2.v2_joint
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW
    EXECUTE FUNCTION calibration_v2.v2_joint_complete();
  END IF;
END
$v2joint$;
