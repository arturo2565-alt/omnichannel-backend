import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource, type DataSourceOptions, type QueryRunner } from 'typeorm';
import { isLocalDatabaseUrl } from '../../config/db-synchronize';
import {
  CalibrationQueryError,
  capturePresentationIndex,
  listCalibrationRepairWork,
  readCalibrationSummary,
  type CalibrationArchive,
} from '../calibration-query';
import { VISUAL_PRESENTATION_PATH } from '../presentation-index';
import {
  compareCalibrationCollections,
  compareCalibrationMembership,
  shadowCertificationOrder,
  finishCalibrationRead,
  projectGithubMembership,
  projectRelationalCorpus,
  type CorpusProjection,
} from './calibration-shadow';
import {
  applyCalibrationSchema,
  assertCalibrationSqlIsolated,
  assertDisposableCalibrationDatabase,
  assertPrivateCalibrationTarget,
  calibrationSchemaIsOutsideCrmMigrations,
  documentSha256,
  dropCalibrationSchema,
  findApprovedAnnotations,
  findComparableLines,
  importCalibrationSnapshot,
  operationalCalibrationRollback,
  calibrationChangeAuthorizations,
  executeHumanCopy,
  humanCopyIsOpen,
  humanCopyProcedure,
  planCalibrationSync,
  preflightHumanCopy,
  rehearseCalibrationCopy,
  planHumanCopy,
  readRelationalDetail,
  readRelationalPage,
  readRelationalSummary,
  recordAnnotation,
  removeSyntheticSubject,
  resolveCalibrationStores,
  verifyPhotograph,
  SYNTHETIC_SUBJECT_MIN,
  type CalibrationSnapshot,
  type SqlRunner,
} from './calibration-relational';

jest.setTimeout(120_000);

const PORT = 55473;

function optionsFor(baseUrl: string, database: string): DataSourceOptions {
  const parsed = new URL(baseUrl.replace(/^postgres(ql)?:/i, 'http:'));
  return {
    type: 'postgres',
    host: parsed.hostname,
    port: Number(parsed.port || 5432),
    username: decodeURIComponent(parsed.username || 'postgres'),
    password: decodeURIComponent(parsed.password || ''),
    database,
    entities: [],
    synchronize: false,
    logging: false,
  };
}

function syntheticSubject(number: number): string {
  return `AF-${String(SYNTHETIC_SUBJECT_MIN + number).padStart(6, '0')}`;
}

function snapshot(number: number, price = 4500): CalibrationSnapshot {
  const subjectId = syntheticSubject(number);
  const recordedAt = new Date(Date.UTC(2026, 0, 1) + number * 1000).toISOString();
  const original = {
    case_id: subjectId,
    source_case_key: `synthetic:${subjectId}`,
    part: 'Puerta',
    price_mxn: price,
  };
  return {
    subjectId,
    channel: 'af',
    corpus: 'synthetic',
    sourceCaseKey: `synthetic:${subjectId}`,
    original,
    make: 'Volkswagen',
    model: 'Jetta',
    year: 2013,
    archiveStatus: 'archived_private',
    integrity: 'complete',
    quotedTotalMxn: price,
    recordedAt,
    lines: [{
      lineId: 'L1',
      part: 'Puerta',
      treatment: 'repair_paint',
      priceMxn: price,
      provenance: 'human_quote',
    }],
    photos: [{
      photoId: 'IMG-000001',
      sha256: 'a'.repeat(64),
      storageStatus: 'verified',
      assetPublicId: `pegazuz_calibration/${subjectId}/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`,
    }],
    annotations: [
      { kind: 'severity', key: 'zona-1', body: { level: 'fuerte' }, state: 'recorded', recordedAt },
      { kind: 'viability', key: 'zona-1', body: { viability: 'repairable' }, state: 'recorded', recordedAt },
      { kind: 'color', key: 'exterior', body: { color: 'gris' }, state: 'recorded', recordedAt },
    ],
    approvals: [{
      kind: 'severity',
      decision: 'validated',
      actorKey: 'owner-key',
      recordedAt,
    }],
  };
}

describe('arranque sin SQL de migración', () => {
  it('carga Nest sin los archivos SQL del build', () => {
    const names = [
      '001_calibration_schema.sql',
      '002_calibration_record_class.sql',
      '003_calibration_copy_batch.sql',
      '001_calibration_schema_down.sql',
    ];
    for (const name of names) renameSync(join(__dirname, name), join(__dirname, `${name}.aside`));
    try {
      jest.isolateModules(() => {
        require('./calibration-relational');
        require('../calibration-query.module');
      });
    } finally {
      for (const name of names) {
        const aside = join(__dirname, `${name}.aside`);
        try {
          renameSync(aside, join(__dirname, name));
        } catch {
          // El archivo ya volvió a su sitio.
        }
      }
    }
  });
});

describe('banderas de la migración relacional', () => {
  it('permanece en GitHub y rechaza la escritura dual', async () => {
    expect(calibrationSchemaIsOutsideCrmMigrations()).toBe(true);
    expect(resolveCalibrationStores({})).toEqual({ read: 'github', write: 'github' });
    expect(() => resolveCalibrationStores({ CALIBRATION_DUAL_WRITE: 'yes' })).toThrow(/dual/);
    expect(() => resolveCalibrationStores({
      PEGAZUZ_ENV: 'staging',
      CALIBRATION_WRITE_STORE: 'postgres',
    })).toThrow(/CALIBRATION_PG_WRITE/);
    expect(() => resolveCalibrationStores({
      PEGAZUZ_ENV: 'production',
      CALIBRATION_READ_STORE: 'postgres',
    })).toThrow(/staging/);
    expect(resolveCalibrationStores({
      PEGAZUZ_ENV: 'staging',
      CALIBRATION_READ_STORE: 'shadow',
      CALIBRATION_WRITE_STORE: 'github',
    })).toEqual({ read: 'shadow', write: 'github' });
    expect(resolveCalibrationStores({
      PEGAZUZ_ENV: 'staging',
      CALIBRATION_READ_STORE: 'postgres',
      CALIBRATION_WRITE_STORE: 'github',
    })).toEqual({ read: 'postgres', write: 'github' });
    expect(() => resolveCalibrationStores({
      PEGAZUZ_ENV: 'staging',
      CALIBRATION_READ_STORE: 'postgres',
      CALIBRATION_WRITE_STORE: 'postgres',
      CALIBRATION_PG_WRITE: 'yes',
    })).toThrow(/escritura en GitHub/);
    expect(() => assertDisposableCalibrationDatabase('postgres://db.railway.internal:5432/railway')).toThrow(/local/);
    expect(operationalCalibrationRollback()).toEqual({ read: 'github', write: 'github', dropSchema: false });
    expect(planHumanCopy()).toMatchObject({ execute: false, source: 'github-readonly', recordClass: 'human_verified' });
    expect(shadowCertificationOrder().steps).toEqual([
      'authorized_human_copy',
      'shadow_compare',
      'reader_authorization',
      'writer_authorization',
    ]);
    expect(calibrationChangeAuthorizations().copy).toMatchObject({ granted: false, changesReader: false, changesWriter: false });
    expect(calibrationChangeAuthorizations().reader.granted).toBe(false);
    expect(calibrationChangeAuthorizations().writer.granted).toBe(false);
    expect(() => executeHumanCopy({ CALIBRATION_PG_HUMAN_COPY: 'yes' })).toThrow(/no está autorizada/);
    expect(planCalibrationSync()).toMatchObject({
      authority: 'github',
      direction: 'github_to_postgres',
      dualWrite: false,
      humanImport: false,
      responseStore: 'github',
    });
    const sql = readFileSync(join(__dirname, '001_calibration_schema.sql'), 'utf8');
    expect(() => assertCalibrationSqlIsolated(sql)).not.toThrow();
    expect(() => assertCalibrationSqlIsolated(`${sql}\nDROP TABLE public.appointments`)).toThrow(/CRM/);
    const staging = {
      CALIBRATION_PG_MIGRATE: 'yes',
      DB_SYNCHRONIZE: 'false',
      PEGAZUZ_ENV: 'staging',
      CRM_MIGRATE_TARGET: 'staging',
      CRM_STAGING_MIGRATE: 'yes',
      RAILWAY_SERVICE_NAME: 'pegazuz-backend-staging',
      RAILWAY_ENVIRONMENT_NAME: 'staging',
      STAGING_DB_HOST: 'postgres.railway.internal',
    };
    expect(() => assertPrivateCalibrationTarget(staging, 'postgres://postgres.railway.internal/railway')).not.toThrow();
    expect(() => assertPrivateCalibrationTarget(staging, 'postgres://caboose.proxy.rlwy.net/railway')).toThrow(/privada/);
    expect(() => assertPrivateCalibrationTarget({ ...staging, DB_SYNCHRONIZE: 'true' }, 'postgres://postgres.railway.internal/railway')).toThrow(/DB_SYNCHRONIZE/);
    expect(() => assertPrivateCalibrationTarget({ ...staging, RAILWAY_SERVICE_NAME: 'omnichannel-backend' }, 'postgres://postgres.railway.internal/railway')).toThrow(/producción/);
    const uncovered = await projectGithubMembership({
      async read(path: string) {
        if (path === 'data/index.json') return JSON.stringify({ cases: { 'AF-000001': 'data/cases/AF-000001.json' } });
        return null;
      },
      async photo() {
        return Buffer.from('fotografia');
      },
    });
    expect(uncovered.complete).toBe(false);
    expect(compareCalibrationMembership(uncovered, humanProjection(['AF-000001'], { 'AF-000001': 4500 })).reason).toBe('coverage');
    const served = await finishCalibrationRead(
      { PEGAZUZ_ENV: 'staging', CALIBRATION_READ_STORE: 'shadow', CALIBRATION_WRITE_STORE: 'github' },
      { ok: true },
      async () => { throw new Error('postgres://secret@db.railway.internal/railway'); },
    );
    expect(served.body).toEqual({ ok: true });
    expect(served.shadow).toMatchObject({ served: 'github', equivalent: false, reason: 'unavailable' });
    await expect(finishCalibrationRead(
      { PEGAZUZ_ENV: 'staging', CALIBRATION_READ_STORE: 'postgres', CALIBRATION_WRITE_STORE: 'github' },
      { ok: true },
      async () => null,
    )).rejects.toThrow(/cobertura unavailable/);
  });
});

describe('prototipo PostgreSQL con expedientes sintéticos', () => {
  let dataDir = '';
  let adminUrl = '';
  let disposable = '';
  let db: DataSource;

  beforeAll(async () => {
    const shared = String(process.env.CRM008_DATABASE_URL ?? '').trim();
    if (shared) {
      if (!isLocalDatabaseUrl(shared)) {
        throw new Error('calibration relational: CRM008_DATABASE_URL tiene que ser local.');
      }
      adminUrl = shared;
      disposable = `cal052${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const admin = new DataSource(optionsFor(shared, 'postgres'));
      await admin.initialize();
      await admin.query(`CREATE DATABASE ${disposable}`);
      await admin.destroy();
      db = new DataSource(optionsFor(shared, disposable));
    } else {
      dataDir = mkdtempSync(join(tmpdir(), 'cal052-'));
      const locale = { ...process.env, LC_ALL: 'en_US.UTF-8', LANG: 'en_US.UTF-8' };
      const init = spawnSync('initdb', ['-D', dataDir, '-U', 'pegazuz', '--auth=trust', '-E', 'UTF8'], {
        env: locale,
        encoding: 'utf8',
      });
      if (init.status !== 0) throw new Error(String(init.stderr || init.stdout).slice(0, 400));
      const start = spawnSync('pg_ctl', ['-D', dataDir, '-l', join(dataDir, 'server.log'), '-o', `-p ${PORT} -h 127.0.0.1`, 'start'], {
        env: locale,
        encoding: 'utf8',
      });
      if (start.status !== 0) throw new Error(String(start.stderr || start.stdout).slice(0, 400));
      const url = `postgres://pegazuz@127.0.0.1:${PORT}/postgres`;
      assertDisposableCalibrationDatabase(url);
      db = new DataSource({
        type: 'postgres',
        host: '127.0.0.1',
        port: PORT,
        username: 'pegazuz',
        database: 'postgres',
        entities: [],
        synchronize: false,
        logging: false,
      });
    }
    await db.initialize();
    await applyCalibrationSchema(db);
    await applyCalibrationSchema(db);
    await db.query(`CREATE TABLE IF NOT EXISTS public.cal052_crm_marker (id integer PRIMARY KEY)`);
    await db.query(`INSERT INTO public.cal052_crm_marker (id) VALUES (1) ON CONFLICT DO NOTHING`);
  });

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    if (disposable && adminUrl) {
      const admin = new DataSource(optionsFor(adminUrl, 'postgres'));
      await admin.initialize();
      await admin.query(`DROP DATABASE IF EXISTS ${disposable}`);
      await admin.destroy();
    }
    if (dataDir) {
      spawnSync('pg_ctl', ['-D', dataDir, 'stop', '-m', 'fast'], { encoding: 'utf8' });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  function databaseUrl(): string {
    if (adminUrl && disposable) {
      const parsed = new URL(adminUrl.replace(/^postgres(ql)?:/i, 'http:'));
      parsed.pathname = `/${disposable}`;
      return parsed.toString().replace(/^http:/i, 'postgres:');
    }
    return `postgres://pegazuz@127.0.0.1:${PORT}/postgres`;
  }

  async function restoreCalibrationDump(source: DataSource): Promise<void> {
    const dumpDir = mkdtempSync(join(tmpdir(), 'cal052b-dump-'));
    const dumpFile = join(dumpDir, 'calibration.dump');
    const target = `cal052r${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const sourceUrl = databaseUrl();
    assertDisposableCalibrationDatabase(sourceUrl);
    const parsed = new URL(sourceUrl.replace(/^postgres(ql)?:/i, 'http:'));
    const commandEnv = { ...process.env, PGPASSWORD: decodeURIComponent(parsed.password || '') };
    const base = ['-h', parsed.hostname, '-p', parsed.port || '5432', '-U', decodeURIComponent(parsed.username || 'pegazuz')];
    try {
      const dump = spawnSync('pg_dump', [...base, '-d', parsed.pathname.replace(/^\//, ''), '-Fc', '-n', 'calibration', '-f', dumpFile], {
        encoding: 'utf8',
        env: commandEnv,
      });
      if (dump.status !== 0) throw new Error(String(dump.stderr || dump.stdout).slice(0, 400));
      const admin = new DataSource(optionsFor(sourceUrl, 'postgres'));
      await admin.initialize();
      await admin.query(`CREATE DATABASE ${target}`);
      await admin.destroy();
      const restoredDump = spawnSync('pg_restore', [...base, '-d', target, '--no-owner', '--exit-on-error', dumpFile], {
        encoding: 'utf8',
        env: commandEnv,
      });
      if (restoredDump.status !== 0) throw new Error(String(restoredDump.stderr || restoredDump.stdout).slice(0, 400));
      const restored = new DataSource(optionsFor(sourceUrl, target));
      await restored.initialize();
      const row = await restored.query(
        `SELECT document_sha256, original_json->>'price_mxn' AS price FROM calibration.source_document WHERE subject_id = $1`,
        [syntheticSubject(1)],
      ) as Array<{ document_sha256: string; price: string }>;
      const decoy = await restored.query(`SELECT to_regclass('public.cal052_crm_marker') AS name`) as Array<{ name: string | null }>;
      await restored.destroy();
      expect(row[0]?.document_sha256).toHaveLength(64);
      expect(row[0]?.price).toBe('4500');
      expect(decoy[0]?.name).toBeNull();
      const marker = await source.query(`SELECT count(*)::int AS n FROM public.cal052_crm_marker`) as Array<{ n: number }>;
      expect(Number(marker[0]?.n)).toBe(1);
    } finally {
      const admin = new DataSource(optionsFor(sourceUrl, 'postgres'));
      await admin.initialize().catch(() => undefined);
      if (admin.isInitialized) {
        await admin.query(`DROP DATABASE IF EXISTS ${target}`).catch(() => undefined);
        await admin.destroy();
      }
      rmSync(dumpDir, { recursive: true, force: true });
    }
  }

  async function transaction<T>(work: (sql: SqlRunner) => Promise<T>): Promise<T> {
    const runner: QueryRunner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    const sql: SqlRunner = {
      query: (text, params) => runner.query(text, params ? [...params] : []),
    };
    try {
      const result = await work(sql);
      await runner.commitTransaction();
      return result;
    } catch (err) {
      await runner.rollbackTransaction();
      throw err;
    } finally {
      await runner.release();
    }
  }

  it('importa una vez, conserva el documento y recupera la fotografía', async () => {
    const first = snapshot(1);
    expect(await transaction((sql) => importCalibrationSnapshot(sql, first))).toBe('created');
    expect(await transaction((sql) => importCalibrationSnapshot(sql, first))).toBe('already_present');
    const changed = snapshot(1, 9999);
    expect(await transaction((sql) => importCalibrationSnapshot(sql, changed))).toBe('conflict');
    const subjectId = syntheticSubject(1);
    const stored = await db.query(
      `SELECT original_json, document_sha256, corpus FROM calibration.source_document WHERE subject_id = $1`,
      [subjectId],
    ) as Array<{ original_json: { price_mxn: number }; document_sha256: string; corpus: string }>;
    expect(stored[0]?.original_json.price_mxn).toBe(4500);
    expect(stored[0]?.document_sha256).toBe(documentSha256(first.original));
    expect(stored[0]?.corpus).toBe('synthetic');
    await expect(db.query(
      `UPDATE calibration.source_document SET original_json = '{"price_mxn":1}'::jsonb WHERE subject_id = $1`,
      [subjectId],
    )).rejects.toThrow(/immutable/);
    await expect(importCalibrationSnapshot(db, { ...first, corpus: 'human' } as unknown as CalibrationSnapshot)).rejects.toThrow(/humanos/);
    await expect(importCalibrationSnapshot(db, { ...first, subjectId: 'AF-000053', sourceCaseKey: 'synthetic:AF-000053' })).rejects.toThrow(/800000/);
    await expect(importCalibrationSnapshot(db, { ...snapshot(2), quotedTotalMxn: 1 })).rejects.toThrow(/cuadra/);
    expect(await verifyPhotograph(
      db,
      subjectId,
      'IMG-000001',
      'b'.repeat(64),
      `pegazuz_calibration/${subjectId}/${'b'.repeat(32)}`,
    )).toBe('checksum_mismatch');
    expect(await verifyPhotograph(
      db,
      subjectId,
      'IMG-000001',
      'a'.repeat(64),
      `pegazuz_calibration/${subjectId}/${'a'.repeat(32)}`,
    )).toBe('already_verified');
    await transaction((sql) => recordAnnotation(sql, {
      subjectId,
      kind: 'severity',
      key: 'zona-1',
      body: { level: 'leve' },
      state: 'recorded',
      recordedAt: new Date(Date.UTC(2026, 0, 2)).toISOString(),
    }));
    const history = await db.query(
      `SELECT count(*)::int AS n FROM calibration.annotation_event WHERE subject_id = $1 AND kind = 'severity'`,
      [subjectId],
    ) as Array<{ n: number }>;
    expect(Number(history[0]?.n)).toBe(2);
    await expect(db.query(
      `UPDATE calibration.annotation_event SET state = 'conflict' WHERE subject_id = $1`,
      [subjectId],
    )).rejects.toThrow(/immutable/);
    const comparable = await findComparableLines(db, {
      model: 'Jetta',
      part: 'Puerta',
      treatment: 'repair_paint',
    });
    expect(comparable).toEqual([]);
    expect((await readRelationalSummary(db)).caseCount).toBe(0);
    expect((await readRelationalPage(db, { limit: 20, q: 'jetta' })).ids).toEqual([]);
    await transaction(async (sql) => {
      await sql.query(
        `INSERT INTO calibration.source_document
          (subject_id, channel, corpus, record_class, source_case_key, document_sha256, original_json, recorded_at)
         VALUES ('AF-000010', 'af', 'human', 'human_verified', 'fuente-AF-000010', $1, '{"price_mxn":4500}'::jsonb, $2)`,
        ['c'.repeat(64), first.recordedAt],
      );
      await sql.query(
        `INSERT INTO calibration.subject
          (subject_id, channel, make, model, year, archive_status, integrity, quoted_total_mxn, photo_count, line_count, recorded_at)
         VALUES ('AF-000010', 'af', 'Volkswagen', 'Jetta', 2013, 'archived_private', 'complete', 4500, 0, 1, $1)`,
        [first.recordedAt],
      );
      await sql.query(
        `INSERT INTO calibration.line_item (subject_id, line_id, part, treatment, price_mxn, provenance)
         VALUES ('AF-000010', 'L1', 'Puerta', 'repair_paint', 4500, 'human_quote')`,
      );
      const humanComparable = await findComparableLines(sql, {
        model: 'Jetta',
        part: 'Puerta',
        treatment: 'repair_paint',
      });
      expect(humanComparable).toEqual([{ subjectId: 'AF-000010', priceMxn: 4500, provenance: 'human_quote' }]);
      expect((await readRelationalPage(sql, { limit: 20, q: 'jetta' })).ids).toEqual(['AF-000010']);
      expect((await readRelationalPage(sql, { limit: 20, q: 'jetta', audience: 'synthetic' })).ids.includes('AF-000010')).toBe(false);
      throw new Error('rollback-human-probe');
    }).catch((err: Error) => {
      if (!/rollback-human-probe/.test(err.message)) throw err;
    });
    await transaction(async (sql) => {
      const rehearsalId = 'AF-890001';
      const rehearsed = await rehearseCalibrationCopy({
        write() {
          throw new Error('github-write');
        },
        async read(path: string) {
          if (path === 'data/index.json') {
            return JSON.stringify({ cases: { [rehearsalId]: `data/cases/${rehearsalId}.json` } });
          }
          if (path === `data/cases/${rehearsalId}.json`) {
            return JSON.stringify({
              case_id: rehearsalId,
              source: { kind: 'autofix_human_quote', source_case_key: `synthetic:${rehearsalId}` },
              vehicle: { make: 'Volkswagen', model: 'Jetta', year: 2013 },
              line_items: [{ line_id: 'L1', part: 'Puerta', treatment: 'repair_paint', price_mxn: 4500, validation: 'human_confirmed' }],
              photo_archive_status: 'archived_private',
              updated_at: '2026-02-01T00:00:00.000Z',
            });
          }
          if (path === `data/photos/${rehearsalId}/IMG-000001.json`) {
            return JSON.stringify({ sha256: 'd'.repeat(64), asset_public_id: `pegazuz_calibration/${rehearsalId}/${'d'.repeat(32)}` });
          }
          if (path === `data/annotations/severity/visual/${rehearsalId}/index.json`) {
            return JSON.stringify({ level: 'fuerte' });
          }
          if (path === `data/approvals/${rehearsalId}.json`) {
            return JSON.stringify({ decision: 'validated', actor_key: 'owner-key', recorded_at: '2026-02-01T00:00:00.000Z' });
          }
          return null;
        },
      }, sql);
      expect(rehearsed).toEqual({ imported: [rehearsalId], githubWrites: 0 });
      const detail = await readRelationalDetail(sql, rehearsalId, 'synthetic');
      expect(detail?.sourceCaseKey).toBe(`synthetic:${rehearsalId}`);
      expect(detail?.sha256).toHaveLength(64);
      expect(detail?.lines).toBe(1);
      expect(detail?.photos).toBe(1);
      expect(detail?.annotations).toBe(1);
      expect(await findComparableLines(sql, { model: 'Jetta', part: 'Puerta', treatment: 'repair_paint' })).toEqual([]);
      throw new Error('rollback-rehearsal');
    }).catch((err: Error) => {
      if (!/rollback-rehearsal/.test(err.message)) throw err;
    });
    expect((await readRelationalSummary(db)).caseCount).toBe(0);
    await expect(rehearseCalibrationCopy({
      async read(path: string) {
        if (path === 'data/index.json') return JSON.stringify({ cases: { 'AF-000010': 'data/cases/AF-000010.json' } });
        return null;
      },
    }, db)).rejects.toThrow(/no está autorizada/);
    const projected = await projectRelationalCorpus(db);
    expect(projected.corpus).toBe('synthetic');
    expect(projected.severities[subjectId]).toEqual(['leve']);
    expect(projected.viabilities[subjectId]).toEqual(['repairable']);
    expect(projected.colors[subjectId]).toEqual(['gris']);
    expect(projected.approvals[subjectId]).toEqual(['validated']);
    expect(projected.parts[subjectId]).toEqual(['Puerta']);
    expect(projected.treatments[subjectId]).toEqual(['repair_paint']);
    const github = humanProjection([subjectId], { [subjectId]: 4500 });
    const postgres = humanProjection([subjectId], { [subjectId]: 4500 });
    expect(compareCalibrationCollections(github, postgres).reason).toBe('match');
    postgres.totals[subjectId] = 1;
    expect(compareCalibrationCollections(github, postgres).differences?.totals).toBe(1);
    expect(compareCalibrationCollections(github, { ...postgres, ids: [] }).differences).toBeNull();
    expect(compareCalibrationMembership(github, projected).reason).toBe('human_copy_required');
    await transaction((sql) => importCalibrationSnapshot(sql, snapshot(99999)));
    await transaction((sql) => removeSyntheticSubject(sql, syntheticSubject(99999)));
    await expect(dropCalibrationSchema(db, {})).rejects.toThrow(/ordinario/);
    const marker = await db.query(`SELECT id FROM public.cal052_crm_marker`) as Array<{ id: number }>;
    expect(marker).toEqual([{ id: 1 }]);
  });

  it('prepara la copia humana y la ensaya sin dejar expedientes reales', async () => {
    const revision = 'a'.repeat(40);
    let driftArmed = false;
    let indexReads = 0;
    const subjectId = 'AF-000064';
    const caseBody = JSON.stringify({
      case_id: subjectId,
      status: 'human_verified',
      source: { kind: 'autofix_human_quote', source_case_key: 'fuente-AF-000064' },
      vehicle: { make: 'Volkswagen', model: 'Jetta', year: 2013 },
      line_items: [{ line_id: 'L1', part: 'Puerta', treatment: 'repair_paint', price_mxn: 4500, validation: 'human_confirmed' }],
      quoted_total_mxn: 4500,
      photo_refs: ['IMG-000001'],
      photo_archive_status: 'archived_private',
      updated_at: '2026-03-01T00:00:00.000Z',
    });
    const files = new Map<string, string>([
      ['data/index.json', JSON.stringify({ cases: { [subjectId]: `data/cases/${subjectId}.json` } })],
      [`data/cases/${subjectId}.json`, caseBody],
      ['data/repairs/index.json', JSON.stringify({ opportunities: {} })],
      ['data/commercial/index.json', JSON.stringify({ opportunities: { pintura: { quote_ids: ['CQ-000008'] } } })],
      ['data/commercial/quotes/CQ-000008.json', JSON.stringify({
        quote_id: 'CQ-000008',
        status: 'human_verified',
        source: { source_case_key: 'fuente-CQ-000008' },
        service: 'exterior_bath',
        prices: { quoted: { amount_mxn: 1800, validation: 'human_confirmed' } },
        updated_at: '2026-03-01T00:00:00.000Z',
      })],
      [`data/photos/${subjectId}/IMG-000001.json`, JSON.stringify({
        content_sha256: 'e'.repeat(64),
        asset_public_id: `pegazuz_calibration/${subjectId}/${'e'.repeat(32)}`,
        storage_status: 'verified',
      })],
      [`data/annotations/severity/visual/${subjectId}/index.json`, JSON.stringify({
        items: [{
          annotation_id: 'SV-000001',
          level: 'fuerte',
          viability: 'repairable',
          status: 'validated',
          actor_key: 'owner-key',
          part: 'Puerta',
          treatment: 'repair_paint',
        }],
      })],
      ['data/annotations/color/commercial/CQ-000008/index.json', JSON.stringify({
        items: [{ annotation_id: 'CL-000001', exterior_color: 'blanco', status: 'validated', actor_key: 'owner-key' }],
      })],
    ]);
    let writes = 0;
    const source = {
      async read(path: string) {
        if (driftArmed && path === 'data/index.json') {
          indexReads += 1;
          if (indexReads > 1) {
            return JSON.stringify({
              cases: {
                [subjectId]: `data/cases/${subjectId}.json`,
                'AF-000065': 'data/cases/AF-000065.json',
              },
            });
          }
        }
        return files.get(path) ?? null;
      },
      async revision() {
        return revision;
      },
      write() {
        writes += 1;
        throw new Error('github-write');
      },
    };
    const openEnv = {
      PEGAZUZ_ENV: 'staging',
      CALIBRATION_PG_HUMAN_COPY: 'yes',
      CALIBRATION_HUMAN_COPY_CONFIRMED: 'github-readonly',
      CALIBRATION_READ_STORE: 'github',
      CALIBRATION_WRITE_STORE: 'github',
      DB_SYNCHRONIZE: 'false',
      RAILWAY_ENVIRONMENT_NAME: 'staging',
      RAILWAY_SERVICE_NAME: 'pegazuz-backend-staging',
    };
    expect(humanCopyIsOpen({})).toBe(false);
    expect(humanCopyIsOpen(openEnv)).toBe(true);
    expect(humanCopyProcedure()).toMatchObject({ source: 'github-readonly', changesReader: false, changesWriter: false });
    expect(resolveCalibrationStores(openEnv)).toEqual({ read: 'github', write: 'github' });
    const readable = { read: source.read, revision: source.revision };
    const plan = await preflightHumanCopy(readable, db);
    expect(plan.execute).toBe(false);
    expect(plan.cases).toEqual({ af: 1, rq: 0, cq: 1 });
    expect(plan.postgresHuman).toBe(0);
    expect(plan.expectedPhotographs).toBe(1);
    expect(plan.operations.transactions).toBe(2);
    expect(plan.revision).toBe(revision);
    expect(plan.omittedAnnotations).toBe(0);
    expect(plan.duplicateAmounts).toBe(0);
    expect(plan.pending).toEqual([]);
    expect(plan.preserved).toEqual({ zones: 0, parts: 0, approvals: 2 });
    expect(() => executeHumanCopy(openEnv, source, db)).toThrow(/solo lectura/);
    await transaction(async (sql) => {
      const first = await executeHumanCopy(openEnv, readable, sql);
      expect(first.equivalent).toBe(false);
      expect(first.copyComplete).toBe(true);
      expect(first.created).toEqual(['AF-000064', 'CQ-000008']);
      expect(first.githubWrites).toBe(0);
      expect(first.readStore).toBe('github');
      const detail = await readRelationalDetail(sql, subjectId, 'human');
      expect(detail).toMatchObject({ sourceCaseKey: 'fuente-AF-000064', lines: 1, photos: 1, annotations: 2 });
      const price = await sql.query(
        `SELECT price_mxn, treatment, provenance FROM calibration.line_item WHERE subject_id = $1`,
        [subjectId],
      ) as Array<{ price_mxn: number; treatment: string; provenance: string }>;
      expect(price).toEqual([{ price_mxn: 4500, treatment: 'repair_paint', provenance: 'human_quote' }]);
      expect((await readRelationalPage(sql, { limit: 20, audience: 'synthetic' })).ids.includes(subjectId)).toBe(false);
      expect((await readRelationalPage(sql, { limit: 20 })).ids.slice().sort()).toEqual(['AF-000064', 'CQ-000008']);
      const second = await executeHumanCopy(openEnv, readable, sql);
      expect(second.alreadyPresent).toEqual(['AF-000064', 'CQ-000008']);
      files.set(`data/cases/${subjectId}.json`, caseBody.replace('4500', '4501'));
      const conflicted = await executeHumanCopy(openEnv, readable, sql);
      expect(conflicted.conflicts).toContain(subjectId);
      files.set(`data/cases/${subjectId}.json`, caseBody);
      driftArmed = true;
      indexReads = 0;
      const drifted = await executeHumanCopy(openEnv, readable, sql);
      expect(drifted.drift).toBe(true);
      expect(drifted.arrived).toContain('AF-000065');
      expect(drifted.equivalent).toBe(false);
      expect(drifted.copyComplete).toBe(false);
      throw new Error('rollback-human-copy');
    }).catch((err: Error) => {
      if (!/rollback-human-copy/.test(err.message)) throw err;
    });
    expect(writes).toBe(0);
    expect((await readRelationalSummary(db)).caseCount).toBe(0);
    const script = readFileSync(join(process.cwd(), 'scripts/calibration-human-preflight.mjs'), 'utf8');
    expect(script).not.toContain('executeHumanCopy(');
    expect(script).toContain("argv[2] !== 'plan'");
  });

  it('representa intervention-v1 y la autorización de cada contrato sin copiar el precio de la refacción', async () => {
    const actor = 'cd'.repeat(32);
    const photoSha = 'ab'.repeat(32);
    const revision = 'b'.repeat(40);
    const recordedAt = '2026-04-01T00:00:00.000Z';
    const files = new Map<string, string>();
    const put = (path: string, body: unknown) => files.set(path, JSON.stringify(body));
    const quote = (subjectId: string, lines: Array<{ lineId: string; part: string; treatment: string; price: number }>) => {
      const raw = JSON.stringify({
        case_id: subjectId,
        status: 'human_verified',
        source: { source_case_key: `fuente-${subjectId}` },
        vehicle: { make: 'Volkswagen', model: 'Jetta', year: 2014 },
        line_items: lines.map((line) => ({
          line_id: line.lineId,
          part: line.part,
          treatment: line.treatment,
          price_mxn: line.price,
          validation: 'human_confirmed',
        })),
        quoted_total_mxn: lines.reduce((sum, line) => sum + line.price, 0),
        photo_refs: subjectId === 'AF-000001' || subjectId === 'AF-000019' || subjectId === 'AF-000098' ? [] : ['IMG-000001'],
        photo_archive_status: 'not_provided',
        updated_at: recordedAt,
      });
      files.set(`data/cases/${subjectId}.json`, raw);
      return raw;
    };
    const intervention = (subjectId: string, zone: string, lineId: string, amount: number) => put(
      `data/annotations/intervention/visual/${subjectId}/index.json`,
      {
        schema_version: '1.0.0',
        contract_version: 'intervention-v1',
        viability_scale: 'viability-v1',
        subject_id: subjectId,
        zones: [{
          annotation_id: 'IV-000001',
          zone,
          viability: 'non_repairable',
          original_severity: 'fuerte',
          authorized_treatment: 'replace',
          provenance: 'human_declaration',
          authorization: 'authorized_intake',
          actor_key: actor,
          current: true,
          supersedes: null,
        }],
        parts: [{
          annotation_id: 'IR-000001',
          line_id: lineId,
          zone,
          kind: 'oem',
          condition: 'new_undamaged',
          price_basis: 'customer_estimate',
          commercial_markup_included: true,
          amount_mxn: amount,
          provenance: 'human_declaration',
          authorization: 'authorized_intake',
          actor_key: actor,
          current: true,
          supersedes: null,
        }],
      },
    );
    const raw032 = quote('AF-000032', [
      { lineId: 'L01', part: 'puerta trasera derecha', treatment: 'replace', price: 4500 },
      { lineId: 'L02', part: 'puerta trasera derecha', treatment: 'mount_and_paint', price: 4000 },
      { lineId: 'L03', part: 'puerta delantera derecha', treatment: 'repair_paint', price: 4500 },
      { lineId: 'L04', part: 'salpicadera trasera derecha', treatment: 'repair_paint', price: 6500 },
    ]);
    quote('AF-000036', [
      { lineId: 'L01', part: 'fascia delantera', treatment: 'replace', price: 2400 },
      { lineId: 'L02', part: 'fascia delantera', treatment: 'mount_and_paint', price: 3300 },
    ]);
    quote('AF-000050', [
      { lineId: 'L01', part: 'fascia trasera', treatment: 'replace', price: 7500 },
      { lineId: 'L02', part: 'fascia trasera', treatment: 'mount', price: 2000 },
      { lineId: 'L03', part: 'tapa cajuela', treatment: 'repair_paint', price: 10500 },
    ]);
    quote('AF-000001', [
      { lineId: 'L1', part: 'salpicadera', treatment: 'repair_paint', price: 3900 },
      { lineId: 'L2', part: 'fascia', treatment: 'repair_paint', price: 1900 },
    ]);
    quote('AF-000019', [
      { lineId: 'L01', part: 'fascia delantera', treatment: 'repair_paint', price: 3800 },
      { lineId: 'L02', part: 'salpicadera izquierda', treatment: 'repair_paint', price: 3400 },
    ]);
    quote('AF-000098', [
      { lineId: 'L1', part: 'cofre', treatment: 'repair_paint', price: 1000 },
    ]);
    for (const subjectId of ['AF-000032', 'AF-000036', 'AF-000050']) {
      put(`data/photos/${subjectId}/IMG-000001.json`, {
        content_sha256: photoSha,
        storage_status: 'verified',
        asset_public_id: `private/${subjectId}/IMG-000001`,
      });
    }
    intervention('AF-000032', 'puerta trasera derecha', 'L01', 4500);
    intervention('AF-000036', 'fascia delantera', 'L01', 2400);
    intervention('AF-000050', 'fascia trasera', 'L01', 7500);
    put('data/annotations/intervention/visual/AF-000098/index.json', { contract_version: 'intervention-v1' });
    put(`data/annotations/severity/visual/AF-000019/index.json`, {
      items: [
        { annotation_id: 'SV-000001', status: 'proposed', provenance: 'visual_inference', authorization: null, current: true },
        { annotation_id: 'SV-000002', status: 'proposed', provenance: 'visual_inference', authorization: null, current: false },
      ],
    });
    put('data/annotations/color/visual/AF-000019/index.json', {
      items: [{ annotation_id: 'CL-000001', status: 'proposed', provenance: 'human_declaration', authorization: null, current: true }],
    });
    const paint = (id: string, provenance: string, authorization: string | null, current = true) => ({
      annotation_id: id,
      contract_version: 'paint-scope-v1',
      mode: 'same_color',
      coverage: 'exterior',
      bodywork: 'included',
      provenance,
      authorization,
      actor_key: authorization ? actor : null,
      current,
      supersedes: null,
    });
    put('data/annotations/paint-scope/commercial/CQ-000001/index.json', {
      contract_version: 'paint-scope-v1',
      subject_id: 'CQ-000001',
      items: [paint('PS-000001', 'authenticated_owner', 'authenticated_owner', false), paint('PS-000002', 'authenticated_owner', 'authenticated_owner', true)],
    });
    put('data/annotations/color/commercial/CQ-000007/index.json', {
      items: [{ annotation_id: 'CL-000001', status: 'unknown', provenance: 'unknown', authorization: null, current: true }],
    });
    put('data/annotations/paint-scope/commercial/CQ-000007/index.json', {
      contract_version: 'paint-scope-v1',
      subject_id: 'CQ-000007',
      items: [paint('PS-000002', 'authenticated_owner', 'authenticated_owner')],
    });
    put('data/annotations/paint-scope/commercial/CQ-000009/index.json', {
      contract_version: 'paint-scope-v1',
      subject_id: 'CQ-000009',
      items: [paint('PS-000001', 'human_declaration', null)],
    });
    const commercial = (subjectId: string, service: string, amount: number) => put(`data/commercial/quotes/${subjectId}.json`, {
      quote_id: subjectId,
      status: 'human_verified',
      source: { source_case_key: `fuente-${subjectId}` },
      service,
      vehicle: { make: 'Volkswagen', model: 'Jetta', year: 2014 },
      prices: { quoted: { amount_mxn: amount, validation: 'human_confirmed' } },
      photo_archive_status: 'not_provided',
      updated_at: recordedAt,
    });
    commercial('CQ-000001', 'exterior_bath', 36000);
    commercial('CQ-000007', 'bath_with_bodywork', 29000);
    commercial('CQ-000009', 'color_change', 35000);
    put('data/index.json', {
      cases: Object.fromEntries(['AF-000001', 'AF-000019', 'AF-000032', 'AF-000036', 'AF-000050', 'AF-000098'].map((id) => [id, `data/cases/${id}.json`])),
    });
    put('data/repairs/index.json', { opportunities: {} });
    put('data/commercial/index.json', { opportunities: { pintura: { quote_ids: ['CQ-000001', 'CQ-000007', 'CQ-000009'] } } });
    const source = {
      async read(path: string) {
        return files.get(path) ?? null;
      },
      async revision() {
        return revision;
      },
    };
    const openEnv = {
      PEGAZUZ_ENV: 'staging',
      CALIBRATION_PG_HUMAN_COPY: 'yes',
      CALIBRATION_HUMAN_COPY_CONFIRMED: 'github-readonly',
      CALIBRATION_READ_STORE: 'github',
      CALIBRATION_WRITE_STORE: 'github',
      DB_SYNCHRONIZE: 'false',
      RAILWAY_ENVIRONMENT_NAME: 'staging',
      RAILWAY_SERVICE_NAME: 'pegazuz-backend-staging',
    };
    const plan = await preflightHumanCopy(source, db);
    expect(plan.execute).toBe(false);
    expect(plan.cases).toEqual({ af: 6, rq: 0, cq: 3 });
    expect(plan.incomplete).toEqual(['AF-000098']);
    expect(plan.omittedAnnotations).toBe(1);
    expect(plan.duplicateAmounts).toBe(0);
    expect(plan.preserved).toEqual({ zones: 3, parts: 3, approvals: 9 });
    expect(plan.conflicts).toEqual([]);
    expect(plan.pending.map((item) => `${item.subjectId}:${item.dimension}:${item.reason}`).sort()).toEqual([
      'AF-000019:color:proposed',
      'AF-000019:severity:proposed',
      'AF-000019:severity:proposed',
      'CQ-000007:color:unknown',
      'CQ-000009:paint_scope:unauthorized',
    ]);
    expect(plan.pending.some((item) => item.subjectId === 'AF-000001' || item.subjectId === 'CQ-000001')).toBe(false);
    await transaction(async (sql) => {
      const receipt = await executeHumanCopy(openEnv, source, sql);
      expect(receipt.githubWrites).toBe(0);
      expect(receipt.readStore).toBe('github');
      expect(receipt.writeStore).toBe('github');
      expect(receipt.equivalent).toBe(false);
      expect(receipt.incomplete).toEqual(['AF-000098']);
      expect(receipt.copyComplete).toBe(false);
      expect(resolveCalibrationStores(openEnv)).toEqual({ read: 'github', write: 'github' });
      const lines = await sql.query(
        `SELECT line_id, price_mxn, provenance FROM calibration.line_item WHERE subject_id = 'AF-000032' ORDER BY line_id`,
      ) as Array<{ line_id: string; price_mxn: number; provenance: string }>;
      expect(lines).toEqual([
        { line_id: 'L01', price_mxn: 4500, provenance: 'human_quote' },
        { line_id: 'L02', price_mxn: 4000, provenance: 'human_quote' },
        { line_id: 'L03', price_mxn: 4500, provenance: 'human_quote' },
        { line_id: 'L04', price_mxn: 6500, provenance: 'human_quote' },
      ]);
      const notes = await sql.query(
        `SELECT kind, annotation_key, state, body FROM calibration.annotation WHERE subject_id = 'AF-000032' ORDER BY kind, annotation_key`,
      ) as Array<{ kind: string; annotation_key: string; state: string; body: Record<string, unknown> }>;
      expect(notes).toEqual([
        expect.objectContaining({ kind: 'intervention', annotation_key: 'IR-000001', state: 'recorded' }),
        expect.objectContaining({ kind: 'viability', annotation_key: 'IV-000001', state: 'recorded' }),
      ]);
      const zone = notes.find((item) => item.annotation_key === 'IV-000001')?.body;
      const part = notes.find((item) => item.annotation_key === 'IR-000001')?.body;
      expect(zone).toMatchObject({
        viability: 'non_repairable',
        authorized_treatment: 'replace',
        provenance: 'human_declaration',
        authorization: 'authorized_intake',
        actor_key: actor,
        zone: 'puerta trasera derecha',
      });
      expect(part).toMatchObject({
        line_id: 'L01',
        zone: 'puerta trasera derecha',
        amount_mxn: 4500,
        provenance: 'human_declaration',
        authorization: 'authorized_intake',
        actor_key: actor,
      });
      const stored = await sql.query(
        `SELECT document_sha256, integrity FROM calibration.subject s JOIN calibration.source_document d USING (subject_id) WHERE s.subject_id = 'AF-000032'`,
      ) as Array<{ document_sha256: string; integrity: string }>;
      expect(stored[0]).toEqual({
        document_sha256: createHash('sha256').update(raw032).digest('hex'),
        integrity: 'complete',
      });
      expect(await findComparableLines(sql, { model: 'Jetta', part: 'salpicadera', treatment: 'repair_paint' })).toEqual([
        { subjectId: 'AF-000001', priceMxn: 3900, provenance: 'human_quote' },
      ]);
      expect(await findComparableLines(sql, { model: 'Jetta', part: 'color_change', treatment: 'color_change' })).toEqual([
        { subjectId: 'CQ-000009', priceMxn: 35000, provenance: 'human_quote' },
      ]);
      expect(await findApprovedAnnotations(sql, { subjectId: 'AF-000032', kind: 'viability' })).toEqual([
        { key: 'IV-000001', classification: 'non_repairable' },
      ]);
      expect(await findApprovedAnnotations(sql, { subjectId: 'AF-000032', kind: 'intervention' })).toEqual([
        { key: 'IR-000001', classification: 'authorized_intake' },
      ]);
      expect(await findApprovedAnnotations(sql, { subjectId: 'AF-000019', kind: 'severity' })).toEqual([]);
      expect(await findApprovedAnnotations(sql, { subjectId: 'CQ-000007', kind: 'color' })).toEqual([]);
      expect(await findApprovedAnnotations(sql, { subjectId: 'CQ-000001', kind: 'paint_scope' })).toEqual([
        { key: 'PS-000001', classification: 'authenticated_owner' },
        { key: 'PS-000002', classification: 'authenticated_owner' },
      ]);
      expect(await findApprovedAnnotations(sql, { subjectId: 'CQ-000009', kind: 'paint_scope' })).toEqual([]);
      const states = await sql.query(
        `SELECT subject_id, kind, state FROM calibration.annotation WHERE subject_id IN ('AF-000019', 'CQ-000007', 'CQ-000009') ORDER BY subject_id, kind, annotation_key`,
      ) as Array<{ subject_id: string; kind: string; state: string }>;
      expect(states).toEqual([
        { subject_id: 'AF-000019', kind: 'color', state: 'proposed' },
        { subject_id: 'AF-000019', kind: 'severity', state: 'proposed' },
        { subject_id: 'AF-000019', kind: 'severity', state: 'proposed' },
        { subject_id: 'CQ-000007', kind: 'color', state: 'pending' },
        { subject_id: 'CQ-000007', kind: 'paint_scope', state: 'recorded' },
        { subject_id: 'CQ-000009', kind: 'paint_scope', state: 'pending' },
      ]);
      const untouched = await sql.query(
        `SELECT integrity FROM calibration.subject WHERE subject_id IN ('AF-000001', 'AF-000036', 'AF-000050', 'AF-000098') ORDER BY subject_id`,
      ) as Array<{ integrity: string }>;
      expect(untouched.map((row) => row.integrity)).toEqual(['complete', 'complete', 'complete', 'incomplete']);
      throw new Error('rollback-contract-fidelity');
    }).catch((err: Error) => {
      if (!/rollback-contract-fidelity/.test(err.message)) throw err;
    });
    expect((await readRelationalSummary(db)).caseCount).toBe(0);
  });

  it('mide resumen, página, búsqueda, detalle y alta frente al lector de GitHub', async () => {
    const marks = [50, 150, 200, 1000];
    let loaded = 1;
    const bench: Array<Record<string, number>> = [];
    for (const count of marks) {
      const writeStarted = Date.now();
      for (let number = loaded + 1; number <= count; number += 1) {
        await transaction((sql) => importCalibrationSnapshot(sql, snapshot(number)));
      }
      const writeMs = Date.now() - writeStarted;
      loaded = count;
      const summaryStarted = Date.now();
      const summary = await readRelationalSummary(db, 'synthetic');
      expect((await readRelationalSummary(db)).caseCount).toBe(0);
      const summaryMs = Date.now() - summaryStarted;
      const pageStarted = Date.now();
      const page = await readRelationalPage(db, { limit: 20, audience: 'synthetic' });
      const pageMs = Date.now() - pageStarted;
      const nextStarted = Date.now();
      const next = await readRelationalPage(db, { limit: 20, cursor: page.nextCursor, audience: 'synthetic' });
      const nextMs = Date.now() - nextStarted;
      const searchStarted = Date.now();
      const found = await readRelationalPage(db, { limit: 20, q: 'jetta', audience: 'synthetic' });
      const searchMs = Date.now() - searchStarted;
      const detailStarted = Date.now();
      const connections = await db.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database()`,
      ) as Array<{ n: number }>;
      const crmStarted = Date.now();
      await db.query(`SELECT count(*) FROM public.cal052_crm_marker`);
      const crmMs = Date.now() - crmStarted;
      const detail = await readRelationalDetail(db, syntheticSubject(1), 'synthetic');
      expect(await readRelationalDetail(db, syntheticSubject(1))).toBeNull();
      const detailMs = Date.now() - detailStarted;
      const github = await githubReads(count);
      bench.push({
        count,
        summaryMs,
        pageMs,
        nextMs,
        searchMs,
        detailMs,
        writeMs,
        postgresCaseReads: 0,
        githubCaseReads: github.caseReads,
        cal051IndexedCaseReads: github.indexedCaseReads,
        connections: Number(connections[0]?.n ?? 0),
        crmMs,
      });
      expect(summary.caseCount).toBe(count);
      expect(summary.photoCount).toBe(count);
      expect(page.ids).toHaveLength(20);
      expect(next.ids.some((id) => page.ids.includes(id))).toBe(false);
      expect(found.ids).toHaveLength(20);
      expect(detail?.sha256).toHaveLength(64);
      expect(detail?.sourceCaseKey).toBe(`synthetic:${syntheticSubject(1)}`);
      expect(Number(connections[0]?.n ?? 0)).toBeLessThan(12);
      expect(summaryMs).toBeLessThan(1000);
      expect(pageMs).toBeLessThan(1000);
      expect(nextMs).toBeLessThan(1000);
      expect(detailMs).toBeLessThan(1000);
      expect(github.caseReads).toBe(Math.min(count, 200) * 2);
      expect(github.indexedCaseReads).toBe(0);
    }
    await restoreCalibrationDump(db);
    await dropCalibrationSchema(db, {
      CALIBRATION_SCHEMA_DROP: 'yes',
      CALIBRATION_SCHEMA_DROP_CONFIRMED: 'synthetic-only',
    });
    const gone = await db.query(
      `SELECT 1 FROM information_schema.tables WHERE table_schema = 'calibration'`,
    ) as unknown[];
    expect(gone).toHaveLength(0);
    console.log(`CAL052_BENCH ${JSON.stringify(bench)}`);
  });
});

function humanProjection(ids: string[], totals: Record<string, number>): CorpusProjection {
  const rows = Object.fromEntries(ids.map((id) => [id, ['Puerta']]));
  return {
    complete: true,
    corpus: 'human',
    ids,
    totals,
    parts: rows,
    treatments: Object.fromEntries(ids.map((id) => [id, ['repair_paint']])),
    severities: Object.fromEntries(ids.map((id) => [id, ['fuerte']])),
    viabilities: Object.fromEntries(ids.map((id) => [id, ['repairable']])),
    colors: Object.fromEntries(ids.map((id) => [id, ['gris']])),
    photographs: Object.fromEntries(ids.map((id) => [id, ['a'.repeat(64)]])),
    approvals: Object.fromEntries(ids.map((id) => [id, ['validated']])),
  };
}

async function githubReads(count: number): Promise<{ caseReads: number; indexedCaseReads: number }> {
  const files = githubPopulation(count);
  return {
    caseReads: await countReads(files, false),
    indexedCaseReads: await countReads(files, true),
  };
}

function githubPopulation(count: number): Record<string, string> {
  const files: Record<string, string> = {
    'data/commercial/index.json': JSON.stringify({ opportunities: {} }),
    'data/repairs/index.json': JSON.stringify({ opportunities: {} }),
    'data/evidence/index.json': JSON.stringify({ commercial: {}, repairs: {} }),
  };
  const cases: Record<string, string> = {};
  for (let number = 1; number <= count; number += 1) {
    const id = `AF-${String(number).padStart(6, '0')}`;
    cases[id] = `data/cases/${id}.json`;
    files[`data/cases/${id}.json`] = JSON.stringify({
      schema_version: '1.0.0',
      case_id: id,
      source: { kind: 'autofix_human_quote', source_case_key: `fuente-${id}`, quoted_at: null },
      vehicle: {
        make: 'Volkswagen',
        make_evidence: 'customer_provided',
        model: 'Jetta',
        model_evidence: 'customer_provided',
        year: 2013,
        year_evidence: 'customer_provided',
        variant: null,
        variant_evidence: 'unknown',
      },
      line_items: [{
        line_id: 'L1',
        part: 'Puerta',
        treatment: 'repair_paint',
        price_mxn: 4500,
        damage_severity: 'unknown',
        validation: 'human_confirmed',
      }],
      visual_observations: [],
      status: 'human_verified',
      photo_refs: ['IMG-000001'],
      photo_archive_status: 'archived_private',
      updated_at: new Date(Date.UTC(2026, 0, 1) + number * 1000).toISOString(),
    });
  }
  files['data/index.json'] = JSON.stringify({ cases });
  return files;
}

async function prepareIndexed(files: Record<string, string>): Promise<void> {
  const archive: CalibrationArchive = {
    async read(path: string) {
      if (!(path in files)) return null;
      return files[path] ?? null;
    },
    async photo() {
      throw new CalibrationQueryError('unavailable');
    },
  };
  const captured = await capturePresentationIndex(archive);
  if (!captured.visual.document || !captured.repairs.document || !captured.commercial.document) {
    throw new Error('el índice de presentación no cubrió la población sintética');
  }
  files[VISUAL_PRESENTATION_PATH] = captured.visual.document;
  files['data/presentation/repairs.json'] = captured.repairs.document;
  files['data/presentation/commercial.json'] = captured.commercial.document;
}

async function countReads(files: Record<string, string>, indexed: boolean): Promise<number> {
  if (indexed) {
    const copy = { ...files };
    return prepareIndexed(copy).then(() => measure(copy));
  }
  return measure(files);
}

function measure(files: Record<string, string>): Promise<number> {
  const calls: string[] = [];
  const archive: CalibrationArchive = {
    async read(path: string) {
      calls.push(path);
      return path in files ? files[path] ?? null : null;
    },
    async photo() {
      return Buffer.from('fotografia');
    },
  };
  return Promise.all([
    readCalibrationSummary(archive),
    listCalibrationRepairWork(archive, { limit: '20' }),
  ]).then(() => calls.filter((path) => path.startsWith('data/cases/')).length);
}
