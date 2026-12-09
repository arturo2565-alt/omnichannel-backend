import test from 'node:test';
import assert from 'node:assert/strict';
import { planRealCalibrationDump } from './calibration-staging-backup-plan.mjs';

test('el volcado real no enciende el worker ni crea el rol', () => {
  const plan = planRealCalibrationDump();
  assert.equal(plan.workerExecution, 'plan-only');
  assert.equal(plan.connectsFromWorker, false);
  assert.equal(plan.createsRoleInThisBuild, false);
  assert.equal(plan.uploadsObject, false);
  assert.equal(plan.restoreHost, '127.0.0.1');
  assert.equal(plan.environment, 'staging');
  assert.equal(plan.source, 'Postgres-9yd6');
});
