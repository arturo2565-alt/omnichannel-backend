/**
 * Plan del volcado real. El worker sigue en plan-only.
 * Esta misión no crea el rol, no sube el objeto y no arranca el cron.
 */
import { BACKUP_ROLE_SQL, BUILD_EXECUTION } from './staging-private-backup.mjs';

export function planRealCalibrationDump() {
  if (BUILD_EXECUTION !== 'plan-only') {
    throw new Error('backup ERROR: el worker no puede salir de plan-only en este build.');
  }
  if (!BACKUP_ROLE_SQL.includes('NOSUPERUSER') || !BACKUP_ROLE_SQL.includes('pg_read_all_data')) {
    throw new Error('backup ERROR: el rol de volcado no es de solo lectura.');
  }
  return {
    workerExecution: BUILD_EXECUTION,
    connectsFromWorker: false,
    role: 'pegazuz_backup',
    privileges: ['LOGIN', 'NOSUPERUSER', 'NOCREATEDB', 'NOCREATEROLE', 'pg_read_all_data'],
    createsRoleInThisBuild: false,
    source: 'Postgres-9yd6',
    environment: 'staging',
    transport: 'private-ssh-tunnel',
    client: 'pg_dump-18',
    format: 'custom',
    session: 'default_transaction_read_only',
    restoreHost: '127.0.0.1',
    uploadsObject: false,
    objectLock: false,
    envelope: 'PGZ2-AES-256-GCM',
    recovery: 'pg_restore a una base nueva en 127.0.0.1 y borrar el volcado local',
  };
}
