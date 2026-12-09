import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OPERATIONAL_ROLLBACK,
  assertCalibrationPrepare,
  assertSqlIsolated,
  syntheticSubject,
} from './calibration-staging-prepare.mjs';

const ready = {
  CALIBRATION_PG_MIGRATE: 'yes',
  DB_SYNCHRONIZE: 'false',
  PEGAZUZ_ENV: 'staging',
  CRM_MIGRATE_TARGET: 'staging',
  CRM_STAGING_MIGRATE: 'yes',
  RAILWAY_SERVICE_NAME: 'pegazuz-backend-staging',
  RAILWAY_ENVIRONMENT_NAME: 'staging',
  STAGING_DB_HOST: 'postgres.railway.internal',
};
const url = 'postgres://postgres.railway.internal/railway';

test('la preparación solo acepta la red privada de staging', () => {
  assert.deepEqual(OPERATIONAL_ROLLBACK, { read: 'github', write: 'github', dropSchema: false });
  assert.doesNotThrow(() => assertCalibrationPrepare(ready, url));
  assert.equal(syntheticSubject(1), 'AF-800001');
  assert.throws(() => syntheticSubject(100000), /banda/);
  assert.throws(() => assertCalibrationPrepare(ready, 'postgres://caboose.proxy.rlwy.net/railway'), /privada/);
  assert.throws(() => assertCalibrationPrepare({ ...ready, DB_SYNCHRONIZE: 'true' }, url), /DB_SYNCHRONIZE/);
  assert.throws(() => assertCalibrationPrepare({ ...ready, RAILWAY_ENVIRONMENT_NAME: 'production' }, url), /producción/);
  assert.throws(() => assertCalibrationPrepare({ ...ready, RAILWAY_SERVICE_NAME: 'omnichannel-backend' }, url), /producción/);
  assert.throws(() => assertCalibrationPrepare({ ...ready, CALIBRATION_PG_MIGRATE: '' }, url), /CALIBRATION_PG_MIGRATE/);
  const sql = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../src/calibration/relational/001_calibration_schema.sql'), 'utf8');
  assert.doesNotThrow(() => assertSqlIsolated(sql));
  assert.throws(() => assertSqlIsolated(`${sql}\nCREATE ROLE pegazuz_admin`), /CRM|roles/);
});
