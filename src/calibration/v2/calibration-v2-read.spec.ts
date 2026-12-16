import { ForbiddenException, NotFoundException, BadRequestException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import type { SqlRunner } from '../relational/calibration-relational';
import { IS_PUBLIC_KEY } from '../../auth/decorators/public.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CalibrationV2ReadController, CalibrationV2ReadService } from './calibration-v2-read.module';
import {
  assertV2ReadSql,
  assertV2ReadTarget,
  listV2Cases,
  measureV2Read,
  parseV2ListQuery,
  readV2CaseFile,
  readV2Outbox,
  readV2Photos,
  readV2Summary,
} from './calibration-v2-read';

const owner = { userId: 'u', email: 'dueno@ensayo.test', tallerId: 't', role: 'owner' as const };
const openEnv = {
  PEGAZUZ_ENV: 'staging',
  CALIBRATION_READ_ENABLED: 'true',
  CALIBRATION_INGEST_ENABLED: 'false',
  CALIBRATION_READ_ACTORS: 'dueno@ensayo.test',
  RAILWAY_ENVIRONMENT_NAME: 'staging',
  RAILWAY_SERVICE_NAME: 'pegazuz-backend-staging',
};

function script(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

function db(answer: (sql: string, params?: readonly unknown[]) => unknown[]): SqlRunner & { sql: string[] } {
  const sql: string[] = [];
  return {
    sql,
    async query<T>(text: string, params?: readonly unknown[]): Promise<T> {
      sql.push(script(text));
      if (/\b(insert|update|delete|drop|truncate|alter|create|grant)\b/i.test(text)) {
        throw new Error('write');
      }
      return answer(script(text), params) as T;
    },
  };
}

function present(sql: string): unknown[] {
  if (sql.includes('to_regclass')) return [{ present: 'calibration_v2.v2_case' }];
  if (sql.includes('v2_heritage_identity') && sql.includes('FILTER')) return [{ documents: 71, af: 55, rq: 5, cq: 11 }];
  if (sql.includes('v2_case c') && sql.includes('v2_heritage_identity h')) return [{ n: 0 }];
  if (sql.includes("provenance = 'synthetic'")) return [{ synthetic: 1, human: 0 }];
  if (sql.includes('v2_photo') && sql.includes('FILTER')) return [{ verified: 0, pending: 1, failed: 0 }];
  if (sql.includes('v2_outbox') && sql.includes('FILTER')) return [{ pending: 0, retrying: 0, exported: 1 }];
  if (sql.includes('FROM calibration_v2.v2_case c')) {
    return [{
      subject_id: 'CQ-800050', channel: 'cq', provenance: 'synthetic', archive_status: 'not_required',
      declared_total_mxn: 4500, calculated_total_mxn: 0, outbox_status: 'exported',
    }];
  }
  if (sql.includes('FROM calibration_v2.v2_case') && sql.includes('discount_mxn')) {
    return [{
      subject_id: 'CQ-800050', provenance: 'synthetic', channel: 'cq',
      version: 1, make: null, model: null, year: null, declared_total_mxn: 4500, calculated_total_mxn: 0,
      discount_mxn: 0, joint_prices: 0, approval_state: 'human_confirmed', archive_status: 'not_required',
      recorded_at: '2026-12-16T15:40:00.000Z',
    }];
  }
  if (sql.includes('v2_line')) return [];
  if (sql.includes('v2_joint_part')) return [];
  if (sql.includes('v2_joint')) return [];
  if (sql.includes('v2_photo')) return [];
  if (sql.includes('v2_outbox')) return [{ status: 'exported', attempts: 2, last_error: null, claim_clear: true }];
  return [];
}

describe('lectura V2', () => {
  const previous = { ...process.env };

  afterEach(() => {
    process.env = { ...previous };
  });

  it('resume el laboratorio sin mezclar el corpus V1', async () => {
    const runner = db(present);
    const summary = await readV2Summary(runner);
    expect(summary).toMatchObject({
      available: true,
      heritage: { documents: 71, af: 55, rq: 5, cq: 11 },
      cases: { synthetic: 1, human: 0 },
      photos: { pending: 1 },
      outbox: { exported: 1 },
      duplicateSubjects: 0,
    });
    expect(runner.sql.join('\n')).not.toMatch(/source_document|price_matrix|contracted_works/i);
    expect(runner.sql.every((sql) => sql.startsWith('SELECT'))).toBe(true);
  });

  it('lista y abre CQ-800050 sin inventar datos faltantes', async () => {
    const list = await listV2Cases(db(present), { q: 'CQ-800050', limit: '20' });
    expect(list).toMatchObject({ available: true, nextCursor: null, items: [{ subjectId: 'CQ-800050', provenance: 'synthetic' }] });
    const file = await readV2CaseFile(db(present), 'CQ-800050');
    expect(file).toMatchObject({
      subjectId: 'CQ-800050',
      provenance: 'synthetic',
      make: null,
      model: null,
      year: null,
      declaredTotalMxn: 4500,
      calculatedTotalMxn: 0,
      lines: [],
      joints: [],
    });
    expect(JSON.stringify(file)).not.toMatch(/review_token|document_sha256|origin_text|sourceCaseKey|source_case_key/);
    const photos = await readV2Photos(db(present), 'CQ-800050');
    expect(photos).toEqual({ available: true, photos: [] });
    const outbox = await readV2Outbox(db(present), 'CQ-800050');
    expect(outbox).toEqual({ available: true, status: 'exported', attempts: 2, lastError: null, claimClear: true });
  });

  it('no convierte un error interno en texto visible', async () => {
    const runner = db((sql) => {
      if (sql.includes('to_regclass')) return [{ present: 'calibration_v2.v2_case' }];
      if (sql.includes('v2_outbox')) return [{ status: 'retrying', attempts: 1, last_error: 'password=secret token', claim_clear: false }];
      return [];
    });
    const outbox = await readV2Outbox(runner, 'CQ-800050');
    expect(outbox).toMatchObject({ status: 'retrying', lastError: 'unrecognized', claimClear: false });
    expect(JSON.stringify(outbox)).not.toMatch(/secret|token|password/);
    expect(() => assertV2ReadSql('INSERT INTO calibration_v2.v2_case VALUES (1)')).toThrow(/no escribe/);
    expect(() => assertV2ReadSql('SELECT 1; SELECT 2')).toThrow(/no escribe/);
  });

  it('exige JWT en el controlador y no marca la ruta como pública', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, CalibrationV2ReadController)).toContain(JwtAuthGuard);
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, CalibrationV2ReadController)).toBeUndefined();
    for (const method of ['summary', 'casesList', 'detail', 'photos', 'outbox'] as const) {
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, CalibrationV2ReadController.prototype[method])).toBeUndefined();
    }
  });

  it('entrega el cursor de la última identidad visible', async () => {
    const runner = db((sql) => {
      if (sql.includes('to_regclass')) return [{ present: 'calibration_v2.v2_case' }];
      if (sql.includes('FROM calibration_v2.v2_case c')) {
        return ['CQ-800050', 'CQ-800051'].map((subject_id) => ({
          subject_id,
          channel: 'cq',
          provenance: 'synthetic',
          archive_status: 'not_required',
          declared_total_mxn: 4500,
          calculated_total_mxn: 0,
          outbox_status: 'exported',
        }));
      }
      return [];
    });
    const page = await listV2Cases(runner, { limit: '1' });
    expect(page).toMatchObject({
      available: true,
      nextCursor: 'CQ-800050',
      items: [{ subjectId: 'CQ-800050', declaredTotalMxn: 4500, calculatedTotalMxn: 0 }],
    });
  });

  it('pagina y rechaza filtros inseguros', () => {
    expect(parseV2ListQuery({ limit: '20', cursor: 'CQ-800050' })).toMatchObject({ limit: 20, cursor: 'CQ-800050' });
    expect(() => parseV2ListQuery({ limit: '500' })).toThrow('invalid');
    expect(() => parseV2ListQuery({ q: "CQ-800050' OR 1=1" })).toThrow('invalid');
    expect(() => parseV2ListQuery({ channel: 'human' })).toThrow('invalid');
  });

  it('responde controlado si el esquema no está', async () => {
    const absent = db(() => [{ present: null }]);
    await expect(readV2Summary(absent)).resolves.toEqual({ available: false, reason: 'schema_absent' });
    await expect(readV2CaseFile(absent, 'CQ-800050')).resolves.toEqual({ available: false, reason: 'schema_absent' });
    expect(absent.sql.every((sql) => sql.startsWith('SELECT'))).toBe(true);
  });

  it('exige staging, owner y no abre producción', async () => {
    expect(() => assertV2ReadTarget({
      ...openEnv,
      DB_SYNCHRONIZE: 'false',
      STAGING_DB_HOST: 'postgres-9yd6.railway.internal',
    }, 'postgres://postgres-9yd6.railway.internal/railway')).not.toThrow();
    expect(() => assertV2ReadTarget(openEnv, 'postgres://caboose.proxy.rlwy.net/railway')).toThrow(/producción/);
    expect(() => assertV2ReadTarget({ ...openEnv, PEGAZUZ_ENV: 'production' }, 'postgres://127.0.0.1/railway')).toThrow(/staging/);
    const controller = new CalibrationV2ReadController(new CalibrationV2ReadService(db(present)));
    process.env = { ...openEnv, CALIBRATION_READ_ENABLED: 'false' };
    await expect(controller.summary(owner)).rejects.toBeInstanceOf(NotFoundException);
    process.env = { ...openEnv };
    await expect(controller.summary({ ...owner, role: 'agent' })).rejects.toBeInstanceOf(ForbiddenException);
    process.env = { ...openEnv };
    await expect(controller.detail(owner, 'no-es-id')).rejects.toBeInstanceOf(BadRequestException);
    const missing = new CalibrationV2ReadController(new CalibrationV2ReadService(db((sql) => (
      sql.includes('to_regclass') ? [{ present: 'calibration_v2.v2_case' }] : []
    ))));
    process.env = { ...openEnv };
    await expect(missing.detail(owner, 'CQ-800099')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('mide la lectura sin escribir', async () => {
    const measured = await measureV2Read(async () => readV2Summary(db(present)));
    expect(measured.ms).toBeGreaterThanOrEqual(0);
    expect(measured.result).toMatchObject({ available: true, cases: { human: 0 } });
  });
});
