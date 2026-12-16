import { V2_SCHEMA_SQL } from './calibration-v2';

const PRODUCTION_HOST = /production|caboose\.proxy\.rlwy\.net|omnichannel-backend/i;

export function assertV2SchemaIsolated(sql = V2_SCHEMA_SQL): void {
  if (/\bDROP\b|\bTRUNCATE\b|\bsource_document\b|\bALTER TABLE calibration\./i.test(sql)) {
    throw new Error('calibration v2: la migración no puede alterar Heritage, el CRM ni source_document.');
  }
  if (!sql.includes('CREATE SCHEMA IF NOT EXISTS calibration_v2')) {
    throw new Error('calibration v2: la migración tiene que vivir en su propio esquema.');
  }
  if (/\bcrm\./i.test(sql)) {
    throw new Error('calibration v2: la migración no puede alterar el CRM.');
  }
}

export function assertV2InstallAllowed(env: NodeJS.ProcessEnv, databaseUrl: string): void {
  assertV2SchemaIsolated();
  const sync = String(env.DB_SYNCHRONIZE ?? '').trim().toLowerCase();
  if (sync === 'true' || sync === '1' || sync === 'yes') {
    throw new Error('calibration v2: DB_SYNCHRONIZE tiene que permanecer apagado.');
  }
  if (String(env.CALIBRATION_V2_HUMAN_WRITE ?? '').trim().toLowerCase() === 'yes') {
    throw new Error('calibration v2: la escritura humana permanece cerrada.');
  }
  if (String(env.CALIBRATION_PG_WRITE ?? '').trim().toLowerCase() === 'yes') {
    throw new Error('calibration v2: la escritura V1 en PostgreSQL permanece cerrada.');
  }
  const writeStore = String(env.CALIBRATION_WRITE_STORE ?? 'github').trim().toLowerCase();
  if (writeStore !== 'github') {
    throw new Error('calibration v2: el escritor V1 sigue en GitHub.');
  }
  const host = hostname(databaseUrl);
  if (PRODUCTION_HOST.test(host) || PRODUCTION_HOST.test(databaseUrl)) {
    throw new Error('calibration v2: el destino no puede ser producción.');
  }
  if (isLocalDatabase(databaseUrl, host)) return;
  if (String(env.CALIBRATION_V2_INSTALL ?? '').trim() !== 'staging-synthetic') {
    throw new Error('calibration v2: staging exige CALIBRATION_V2_INSTALL=staging-synthetic.');
  }
  if (String(env.PEGAZUZ_ENV ?? '').trim().toLowerCase() !== 'staging') {
    throw new Error('calibration v2: el entorno tiene que ser staging.');
  }
  const pinned = String(env.STAGING_DB_HOST ?? '').trim().toLowerCase();
  if (!pinned || pinned.includes('production') || host !== pinned) {
    throw new Error('calibration v2: el host no coincide con STAGING_DB_HOST.');
  }
}

export function planV2Rollback(): {
  writer: 'off';
  dropSchema: false;
  touchesHeritage: false;
  touchesSourceDocument: false;
  flag: 'CALIBRATION_V2_INSTALL=off';
} {
  return {
    writer: 'off',
    dropSchema: false,
    touchesHeritage: false,
    touchesSourceDocument: false,
    flag: 'CALIBRATION_V2_INSTALL=off',
  };
}

function isLocalDatabase(databaseUrl: string, host: string): boolean {
  return host === 'localhost'
    || host === '127.0.0.1'
    || host.endsWith('.local')
    || databaseUrl.includes('host=/tmp/')
    || databaseUrl.includes('host=/private/tmp/');
}

function hostname(databaseUrl: string): string {
  const normalized = String(databaseUrl ?? '').trim().replace(/^postgres(ql)?:\/\//i, 'http://');
  try {
    return new URL(normalized).hostname.toLowerCase();
  } catch {
    return '';
  }
}
