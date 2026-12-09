-- Operación destructiva. No es el rollback ordinario.
-- El rollback ordinario devuelve CALIBRATION_READ_STORE y CALIBRATION_WRITE_STORE a github.
-- Esta sentencia solo corre si la sesión autorizó calibration.allow_schema_drop
-- y el llamador ya comprobó que no hay documentos humanos.

DO $$
BEGIN
  IF current_setting('calibration.allow_schema_drop', true) IS DISTINCT FROM 'yes' THEN
    RAISE EXCEPTION 'calibration schema drop is not the ordinary rollback';
  END IF;
END $$;

DROP SCHEMA IF EXISTS calibration CASCADE;
