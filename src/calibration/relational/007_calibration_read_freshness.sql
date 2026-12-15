-- CAL-052W. Certificación compartida entre réplicas del backend.
-- No está en las migraciones del CRM. Nest no la aplica.
-- No modifica source_document.

CREATE TABLE IF NOT EXISTS calibration.read_freshness (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  github_revision char(40) CHECK (github_revision IS NULL OR github_revision ~ '^[0-9a-f]{40}$'),
  fingerprint char(64) CHECK (fingerprint IS NULL OR fingerprint ~ '^[0-9a-f]{64}$'),
  coverage_open boolean NOT NULL DEFAULT false,
  certified_at timestamptz,
  invalidated_at timestamptz,
  writer text
);
