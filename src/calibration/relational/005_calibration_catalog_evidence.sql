-- CAL-052S. Evidencia de diagnóstico del catálogo.
-- No está en las migraciones del CRM. No modifica source_document.
-- Nest no la aplica. Solo corre dentro de la proyección autorizada de staging.

ALTER TABLE calibration.read_source DROP CONSTRAINT IF EXISTS read_source_path_check;

ALTER TABLE calibration.read_source ADD CONSTRAINT read_source_path_check CHECK (
  path IN (
    'data/evidence/index.json',
    'data/commercial/index.json',
    'data/repairs/index.json'
  )
  OR path ~ '^data/commercial/quotes/CQ-9000(01|24)\.json$'
  OR path ~ '^data/evidence/commercial/CQ-9000(01|24)/(index\.json|manifests/EV-[0-9]{6}\.json|reviews/RV-[0-9]{6}\.json)$'
);
