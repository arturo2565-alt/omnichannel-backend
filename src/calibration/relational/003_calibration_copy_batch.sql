-- CAL-052E. Bitácora de una copia humana autorizada.
-- No está en las migraciones del CRM y Nest no la aplica.
-- La copia real no corre hasta una autorización posterior.

CREATE TABLE IF NOT EXISTS calibration.copy_batch (
  github_revision char(40) PRIMARY KEY CHECK (github_revision ~ '^[0-9a-f]{40}$'),
  started_at timestamptz NOT NULL,
  document_count integer NOT NULL CHECK (document_count >= 0),
  status text NOT NULL CHECK (status IN ('running', 'stored', 'drift'))
);
