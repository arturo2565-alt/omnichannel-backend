-- CAL-052L. Proyección de lectura. No está en las migraciones del CRM.
-- No modifica source_document ni descarga fotografías.
-- Nest no la aplica. Solo corre dentro de la operación autorizada de staging.

ALTER TABLE calibration.photograph
  ADD COLUMN IF NOT EXISTS mime_type text,
  ADD COLUMN IF NOT EXISTS size_bytes integer,
  ADD COLUMN IF NOT EXISTS delivery_type text,
  ADD COLUMN IF NOT EXISTS storage_provider text;

CREATE TABLE IF NOT EXISTS calibration.read_source (
  path text PRIMARY KEY CHECK (path IN (
    'data/evidence/index.json',
    'data/commercial/index.json',
    'data/repairs/index.json'
  )),
  body text NOT NULL CHECK (char_length(body) BETWEEN 2 AND 262144)
);
