-- CAL-052V. Marca durable de la revisión GitHub ya replicada.
-- No está en las migraciones del CRM. Nest no la aplica.
-- No modifica source_document ni el corte humano.

CREATE TABLE IF NOT EXISTS calibration.sync_index (
  path text PRIMARY KEY CHECK (path ~ '^data/synthetic/[a-z0-9./-]{1,160}\\.json$'),
  body text NOT NULL CHECK (char_length(body) BETWEEN 2 AND 262144)
);

CREATE TABLE IF NOT EXISTS calibration.sync_cursor (
  audience text PRIMARY KEY CHECK (audience IN ('human', 'synthetic')),
  github_revision char(40) NOT NULL CHECK (github_revision ~ '^[0-9a-f]{40}$'),
  status text NOT NULL CHECK (status IN ('running', 'current', 'sync_pending', 'blocked')),
  applied_at timestamptz NOT NULL,
  document_count integer NOT NULL CHECK (document_count >= 0)
);
