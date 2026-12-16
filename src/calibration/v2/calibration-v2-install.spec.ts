import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CALIBRATION_SCHEMA_FILE } from '../relational/calibration-relational';
import { V2_SCHEMA_SQL, certifyHeritageCatalog, heritageCatalogSha } from './calibration-v2';
import { assertV2InstallAllowed, assertV2SchemaIsolated, planV2Rollback } from './calibration-v2-install';

describe('compuerta de instalación V2', () => {
  it('mantiene el esquema aditivo y fuera de Heritage y del CRM', () => {
    expect(() => assertV2SchemaIsolated()).not.toThrow();
    expect(V2_SCHEMA_SQL).toContain('CREATE SCHEMA IF NOT EXISTS calibration_v2');
    expect(V2_SCHEMA_SQL).not.toMatch(/\bDROP\b|\bTRUNCATE\b|source_document|\bALTER TABLE calibration\./);
    const heritage = readFileSync(join(__dirname, '..', 'relational', CALIBRATION_SCHEMA_FILE), 'utf8');
    expect(heritage).not.toContain('calibration_v2');
    expect(planV2Rollback()).toEqual({
      writer: 'off',
      dropSchema: false,
      touchesHeritage: false,
      touchesSourceDocument: false,
      flag: 'CALIBRATION_V2_INSTALL=off',
    });
  });

  it('acepta un catálogo de otro tamaño y otra revisión', () => {
    const entries = [
      identity('AF-000098'),
      identity('RQ-000009'),
    ];
    const certified = certifyHeritageCatalog(entries);
    expect(certified.entries).toHaveLength(2);
    expect(heritageCatalogSha(entries)).toHaveLength(64);
    expect(() => certifyHeritageCatalog([...entries, { ...entries[0], documentSha256: 'ab'.repeat(32) }])).toThrow(/repite/);
  });

  it('deja pasar el socket local y frena producción y la escritura humana', () => {
    expect(() => assertV2InstallAllowed({
      DB_SYNCHRONIZE: 'false',
      CALIBRATION_WRITE_STORE: 'github',
    }, 'postgresql://pegazuz@/pegazuz_v2c?host=/tmp/pegazuz-v2d-pg18')).not.toThrow();
    expect(() => assertV2InstallAllowed({
      DB_SYNCHRONIZE: 'true',
    }, 'postgresql://pegazuz@/pegazuz_v2c?host=/tmp/pegazuz-v2d-pg18')).toThrow(/DB_SYNCHRONIZE/);
    expect(() => assertV2InstallAllowed({
      DB_SYNCHRONIZE: 'false',
      CALIBRATION_V2_HUMAN_WRITE: 'yes',
    }, 'postgresql://pegazuz@/pegazuz_v2c?host=/tmp/pegazuz-v2d-pg18')).toThrow(/escritura humana/);
    expect(() => assertV2InstallAllowed({
      DB_SYNCHRONIZE: 'false',
      CALIBRATION_V2_INSTALL: 'staging-synthetic',
      PEGAZUZ_ENV: 'staging',
      STAGING_DB_HOST: 'staging.example',
    }, 'postgres://pegazuz@caboose.proxy.rlwy.net:1234/railway')).toThrow(/producción/);
  });
});

function identity(subjectId: string) {
  const channel = subjectId.startsWith('AF-') ? 'af' as const : 'rq' as const;
  return {
    subjectId,
    sourceCaseKey: `human:${subjectId}`,
    documentSha256: 'cd'.repeat(32),
    channel,
    provenance: 'human' as const,
  };
}
