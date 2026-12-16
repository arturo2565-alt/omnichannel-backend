import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { minimalDecodablePng } from '../calibration-image-archive.service';
import { IS_PUBLIC_KEY } from '../../auth/decorators/public.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { SqlRunner } from '../relational/calibration-relational';
import { clearSemanticInterpretationCache } from '../intake-semantic';
import { CalibrationV2IngestController } from './calibration-v2-ingest.module';
import {
  applyCitedCorrections,
  archiveSyntheticV2Photo,
  assertV2SyntheticSql,
  assertV2SyntheticTarget,
  draftV2Ingest,
  registerSyntheticV2Case,
} from './calibration-v2-ingest';
import { recoverV2Orphans, V2_PHOTO_PREFIX } from './calibration-v2';

const FIAT = [
  'Fiat Uno 2020 rojo',
  '',
  'Reparación y pintura:',
  '- Puerta trasera derecha: $3,800',
  '- Estribo lateral derecho: $1,900',
  '',
  'TOTAL ESTIMADO: $5,700 MXN',
].join('\n');

const FIAT_PROPUESTA = {
  vehicle: { declared: { make: 'Fiat', model: 'Uno', year: 2020 }, inferred: null },
  color: { exterior: 'rojo', paintSystem: null, evidence: 'Fiat Uno 2020 rojo' },
  lines: [
    line('Puerta trasera derecha', 'repair_paint', 3800, 'Puerta trasera derecha: $3,800'),
    line('Estribo lateral derecho', 'repair_paint', 1900, 'Estribo lateral derecho: $1,900'),
  ],
  conditions: [],
  ambiguities: [],
};

const GOLF = [
  'Volkswagen Golf MK2 1988 blanco',
  'Reparación y pintura:',
  '- Salpicadera delantera izquierda: $2,400',
  'Total: $2,400',
].join('\n');

const ML = [
  'Mercedes-Benz ML 350 2010 negro',
  'Reparación y pintura:',
  '- Cofre: $6,200',
  'Total: $6,200',
].join('\n');

const KIA = [
  'Kia K4 2025 gris',
  'Reparación y pintura:',
  '- Puerta delantera izquierda: $3,100',
  'Total: $3,100',
].join('\n');

const JOINT = [
  'Nissan Versa 2021 blanco',
  'Reparación y pintura:',
  '- Fascia y puerta: $7,500',
  'Total: $7,500',
].join('\n');

const PARTS = [
  'Puerta trasera derecha, refacción genérica: $4,500',
  'Montaje y pintura de puerta trasera derecha: $4,000',
  'Total: $8,500',
].join('\n');

const PAINT = 'Baño de pintura exterior\nTotal: $4,500';

const DISCOUNT = [
  'Seat Ibiza 2017 negro',
  'Reparación y pintura:',
  '- Cofre: $3,800',
  'Descuento: $300',
  'Total: $3,500',
].join('\n');

const CONFLICT = [
  'Reparación y pintura de salpicadera derecha daño fuerte: $4,900',
  'Reparación y pintura de salpicadera derecha daño fuerte: $5,100',
  'Total: $10,000',
].join('\n');

const REPEATED = [
  'Seat Ibiza 2017 negro',
  'Reparación y pintura:',
  '- Cofre: $3,800',
  '- Cofre: $3,800',
  'Total: $3,800',
].join('\n');

const owner = { userId: 'u', email: 'dueno@ensayo.test', tallerId: 't', role: 'owner' as const };
const openEnv = {
  PEGAZUZ_ENV: 'staging',
  CALIBRATION_READ_ENABLED: 'true',
  CALIBRATION_INGEST_ENABLED: 'false',
  CALIBRATION_INTAKE_SEMANTIC: 'evaluate',
  CALIBRATION_READ_ACTORS: 'dueno@ensayo.test',
  RAILWAY_ENVIRONMENT_NAME: 'staging',
  RAILWAY_SERVICE_NAME: 'pegazuz-backend-staging',
  DB_SYNCHRONIZE: 'false',
};
const recordedAt = '2026-12-16T18:00:00.000Z';

function line(part: string, treatment: string, priceMxn: number, evidence: string) {
  return { part, scope: null, treatment, charge: 'work', severity: null, viability: null, priceMxn, customerSupplied: false, evidence };
}

type Row = Record<string, unknown>;

function memory(failSql = '', once = false) {
  let armed = failSql.length > 0;
  const committed = { cases: new Map<string, Row>(), lines: [] as Row[], photos: [] as Row[] };
  let tx: typeof committed | null = null;
  const view = () => tx ?? committed;
  let turn: Promise<unknown> = Promise.resolve();
  const execute = async (sql: string, params: readonly unknown[] = []) => {
    if (failSql && armed && sql.includes(failSql)) {
      if (once) armed = false;
      throw new Error('corte');
    }
    if (sql === 'BEGIN') {
      tx = {
        cases: new Map(committed.cases),
        lines: [...committed.lines],
        photos: [...committed.photos],
      };
      return [];
    }
    if (sql === 'ROLLBACK') {
      tx = null;
      return [];
    }
    if (sql === 'COMMIT') {
      if (tx) {
        committed.cases = tx.cases;
        committed.lines = tx.lines;
        committed.photos = tx.photos;
      }
      tx = null;
      return [];
    }
    if (sql.includes('pg_advisory_xact_lock')) return [];
    const book = view();
    if (sql.includes('FROM calibration_v2.v2_heritage_identity')) return [];
    if (sql.includes('UPDATE calibration_v2.v2_photo')) {
      const row = book.photos.find((item) => item.subject_id === params[0] && item.photo_id === params[1] && item.content_sha256 === params[3]);
      if (row) row.storage_status = params[2];
      return [];
    }
    if (sql.includes('UPDATE calibration_v2.v2_case')) {
      const row = book.cases.get(String(params[0]));
      if (row) row.archive_status = params[1];
      return [];
    }
    if (sql.includes('FROM calibration_v2.v2_case WHERE subject_id = $1 OR source_case_key = $2')) {
      return [...book.cases.values()].filter((row) => row.subject_id === params[0] || row.source_case_key === params[1]);
    }
    if (sql.includes("provenance = 'synthetic'")) {
      const row = book.cases.get(String(params[0]));
      return row ? [row] : [];
    }
    if (sql.includes('INSERT INTO calibration_v2.v2_case')) {
      const duplicate = [...book.cases.values()].some((row) => row.subject_id === params[0] || row.source_case_key === params[1]);
      if (duplicate) {
        const err = new Error('duplicate key') as Error & { code: string };
        err.code = '23505';
        throw err;
      }
      book.cases.set(String(params[0]), {
        subject_id: params[0],
        source_case_key: params[1],
        document_sha256: params[2],
        provenance: params[4],
        channel: params[5],
        version: params[6],
        make: params[7],
        model: params[8],
        year: params[9],
        declared_total_mxn: params[10],
        calculated_total_mxn: params[11],
        archive_status: params[16],
      });
      return [];
    }
    if (sql.includes('INSERT INTO calibration_v2.v2_line')) {
      book.lines.push({ subject_id: params[0], part: params[2], price_mxn: params[4], evidence: params[5] });
      return [];
    }
    if (sql.includes('INSERT INTO calibration_v2.v2_joint')) return [];
    if (sql.includes('INSERT INTO calibration_v2.v2_outbox')) return [];
    if (sql.includes('INSERT INTO calibration_v2.v2_photo')) {
      book.photos.push({ subject_id: params[0], photo_id: params[1], content_sha256: params[2], storage_status: params[3] });
      return [];
    }
    if (sql.includes('FROM calibration_v2.v2_photo')) {
      return book.photos.filter((row) => row.subject_id === params[0]);
    }
    throw new Error(`sql no reconocida: ${sql}`);
  };
  return {
    committed,
    calls: 0,
    query(sql: string, params: readonly unknown[] = []) {
      this.calls += 1;
      const run = turn.then(() => execute(sql, params));
      turn = run.then(() => undefined, () => undefined);
      return run;
    },
  };
}

describe('ingestor sintético V2', () => {
  const previous = { ...process.env };

  beforeEach(() => {
    clearSemanticInterpretationCache();
  });

  afterEach(() => {
    process.env = { ...previous };
    clearSemanticInterpretationCache();
  });

  it('arma Fiat, Golf, Mercedes y Kia desde el texto y conserva la evidencia', async () => {
    const seen: string[] = [];
    const fiat = await draftV2Ingest({
      text: `${FIAT}\ndata:image/png;base64,AAAA https://files.example/foto.jpg`,
      interpret: async (text) => {
        seen.push(text);
        return { interpretation: FIAT_PROPUESTA, usage: { latencyMs: 18, inputTokens: 40, outputTokens: 20 } };
      },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toMatch(/base64|files\.example/);
    expect(fiat.modelStatus).toBe('ok');
    expect(fiat.modelMs).toBe(18);
    expect(fiat.registerable).toBe(true);
    expect(fiat.preparation.modelAuthority).toBe(false);
    expect(fiat.preparation.lines.map((item) => item.priceMxn)).toEqual([3800, 1900]);
    expect(fiat.preparation.lines.every((item) => item.evidence.includes('$'))).toBe(true);
    expect(fiat.preparation.calculatedTotalMxn).toBe(5700);
    expect(fiat.preparation.declaredTotalMxn).toBe(5700);

    const golf = await draftV2Ingest({ text: GOLF });
    const ml = await draftV2Ingest({ text: ML });
    const kia = await draftV2Ingest({ text: KIA });
    expect(golf.registerable).toBe(true);
    expect(golf.preparation.lines[0].evidence).toContain('2,400');
    expect(ml.registerable).toBe(true);
    expect(ml.preparation.lines[0].priceMxn).toBe(6200);
    expect(kia.registerable).toBe(true);
    expect(kia.preparation.lines[0].evidence).toContain('3,100');
  });

  it('conserva el conjunto, la refacción, el baño global y el descuento', async () => {
    const joint = await draftV2Ingest({ text: JOINT });
    expect(joint.preparation.joints).toEqual([expect.objectContaining({ priceMxn: 7500, parts: ['fascia', 'puerta'] })]);
    expect(joint.preparation.lines.map((item) => item.priceMxn)).not.toEqual([4000, 3500]);
    expect(joint.registerable).toBe(true);

    const parts = await draftV2Ingest({ text: PARTS, photoCount: 1 });
    expect(parts.preparation.channel).toBe('af');
    expect(parts.preparation.lines.map((item) => item.priceMxn)).toEqual([4500, 4000]);
    expect(parts.registerable).toBe(true);

    const paint = await draftV2Ingest({ text: PAINT });
    expect(paint.preparation.channel).toBe('cq');
    expect(paint.preparation.lines).toEqual([]);
    expect(paint.preparation.declaredTotalMxn).toBe(4500);
    expect(paint.preparation.calculatedTotalMxn).toBe(0);
    expect(paint.registerable).toBe(true);

    const discount = await draftV2Ingest({ text: DISCOUNT });
    expect(discount.preparation).toMatchObject({ discountMxn: 300, declaredTotalMxn: 3500, calculatedTotalMxn: 3800 });
    expect(discount.registerable).toBe(true);
  });

  it('deja pendiente un conflicto y no suma dos veces el mismo importe', async () => {
    const conflict = await draftV2Ingest({ text: CONFLICT });
    expect(conflict.registerable).toBe(false);
    const repeated = await draftV2Ingest({ text: REPEATED });
    expect(repeated.preparation.lines).toHaveLength(1);
    expect(repeated.preparation.calculatedTotalMxn).toBe(3800);
    const invented = await draftV2Ingest({
      text: FIAT,
      interpret: async () => ({ lines: [{ priceMxn: 99999, evidence: 'inventado' }] }),
    });
    expect(invented.preparation.lines.map((item) => item.priceMxn)).toEqual([3800, 1900]);
    clearSemanticInterpretationCache();
    const failed = await draftV2Ingest({
      text: FIAT,
      interpret: async () => { throw new Error('modelo'); },
    });
    expect(failed.modelStatus).toBe('failed');
    expect(failed.preparation.calculatedTotalMxn).toBe(5700);
    expect(failed.registerable).toBe(true);
  });

  it('registra solo lo citado, reutiliza y no abre escritura humana', async () => {
    process.env = { ...openEnv };
    const db = memory();
    const interpret = async () => FIAT_PROPUESTA;
    const draft = await draftV2Ingest({ text: FIAT, interpret });
    const silent = memory();
    await expect(registerSyntheticV2Case(silent, process.env, {
      subjectId: 'RQ-800101',
      text: FIAT,
      reviewToken: draft.preparation.reviewToken,
      corrections: { make: 'Hyundai' },
      recordedAt,
    })).rejects.toThrow('pendiente');
    expect(silent.calls).toBe(0);
    await expect(registerSyntheticV2Case(silent, process.env, {
      subjectId: 'AF-000055',
      text: FIAT,
      reviewToken: draft.preparation.reviewToken,
      recordedAt,
    })).rejects.toThrow('heritage');
    expect(silent.calls).toBe(0);
    const blocked = { ...openEnv, CALIBRATION_V2_HUMAN_WRITE: 'yes' };
    await expect(registerSyntheticV2Case(silent, blocked, {
      subjectId: 'RQ-800101',
      text: FIAT,
      reviewToken: draft.preparation.reviewToken,
      recordedAt,
    })).rejects.toThrow('humana');

    const started = performance.now();
    const created = await registerSyntheticV2Case(db, process.env, {
      subjectId: 'rq-800101',
      text: FIAT,
      reviewToken: draft.preparation.reviewToken,
      corrections: { make: 'Fiat', model: 'Uno', year: 2020 },
      recordedAt,
      interpret,
    });
    const reused = await registerSyntheticV2Case(db, process.env, {
      subjectId: 'RQ-800101',
      text: FIAT,
      reviewToken: draft.preparation.reviewToken,
      corrections: { make: 'Fiat', model: 'Uno', year: 2020 },
      recordedAt,
      interpret,
    });
    expect(performance.now() - started).toBeGreaterThanOrEqual(0);
    expect(created.status).toBe('created');
    expect(reused.status).toBe('reused');
    expect(db.committed.cases.size).toBe(1);
    expect(db.committed.cases.get('RQ-800101')).toMatchObject({
      provenance: 'synthetic',
      make: 'Fiat',
      model: 'Uno',
      year: 2020,
      declared_total_mxn: 5700,
      calculated_total_mxn: 5700,
    });
    expect(db.committed.lines.map((item) => item.price_mxn)).toEqual([3800, 1900]);
    expect(applyCitedCorrections(FIAT, draft.preparation, { make: 'Fiat' }).reviewToken).toBe(draft.preparation.reviewToken);
  });

  it('se recupera de un corte y deja la fotografía fallida sin verificarla', async () => {
    process.env = { ...openEnv };
    const recovering = memory('INSERT INTO calibration_v2.v2_line', true);
    const draft = await draftV2Ingest({ text: FIAT });
    await expect(registerSyntheticV2Case(recovering, process.env, {
      subjectId: 'RQ-800102',
      text: FIAT,
      reviewToken: draft.preparation.reviewToken,
      recordedAt,
    })).rejects.toThrow(/corte/);
    expect(recovering.committed.cases.size).toBe(0);
    const restored = await registerSyntheticV2Case(recovering, process.env, {
      subjectId: 'RQ-800102',
      text: FIAT,
      reviewToken: draft.preparation.reviewToken,
      recordedAt,
    });
    expect(restored).toMatchObject({ status: 'created', version: 1 });

    const photoDraft = await draftV2Ingest({ text: PARTS, photoCount: 1 });
    await registerSyntheticV2Case(recovering, process.env, {
      subjectId: 'AF-800103',
      text: PARTS,
      photoCount: 1,
      reviewToken: photoDraft.preparation.reviewToken,
      recordedAt,
    });
    const cloudinary = await archiveSyntheticV2Photo(recovering, process.env, {
      async upload() { throw new Error('cloudinary'); },
      async download() { throw new Error('cloudinary'); },
    }, { subjectId: 'AF-800103', photoId: 'IMG-000001', bytes: minimalDecodablePng() });
    expect(cloudinary).toMatchObject({ storageStatus: 'failed', archiveStatus: 'incomplete' });
    expect(recovering.committed.cases.get('AF-800103')?.archive_status).toBe('incomplete');
    const untouched = memory();
    const invalid = await archiveSyntheticV2Photo(untouched, process.env, {
      async upload() { throw new Error('no'); },
      async download() { throw new Error('no'); },
    }, { subjectId: 'AF-800103', photoId: 'IMG-000002', bytes: Buffer.from('no-es-imagen') });
    expect(invalid.storageStatus).toBe('failed');
    expect(untouched.calls).toBe(0);
  });

  it('conserva dos puertas al mismo precio y no suma un duplicado auténtico', async () => {
    const doors = [
      'Fiat Uno 2020 rojo',
      'Reparación y pintura:',
      '- Puerta delantera derecha: $3,800',
      '- Puerta trasera derecha: $3,800',
      'Total: $7,600',
    ].join('\n');
    const draft = await draftV2Ingest({ text: doors });
    expect(draft.registerable).toBe(true);
    expect(draft.preparation.lines.map((item) => item.priceMxn)).toEqual([3800, 3800]);
    expect(draft.preparation.calculatedTotalMxn).toBe(7600);
    expect(draft.preparation.declaredTotalMxn).toBe(7600);
    expect(new Set(draft.preparation.lines.map((item) => item.evidence)).size).toBe(2);
    expect(draft.preparation.lines[0].evidence).toContain('delantera');
    expect(draft.preparation.lines[1].evidence).toContain('trasera');

    const samePart = [
      'Audi A3 2015 negro',
      'Reparación y pintura de cofre daño leve: $3,000',
      'Reparación y pintura de cofre: $3,000',
      'Total: $3,000',
    ].join('\n');
    const ambiguous = await draftV2Ingest({ text: samePart });
    expect(ambiguous.registerable).toBe(false);
    expect(ambiguous.preparation.gaps).toContain('importe_duplicado');

    const authentic = await draftV2Ingest({ text: REPEATED });
    expect(authentic.preparation.lines).toHaveLength(1);
    expect(authentic.preparation.calculatedTotalMxn).toBe(3800);
  });

  it('reutiliza la interpretación y no registra una lectura distinta', async () => {
    process.env = { ...openEnv };
    const db = memory();
    let calls = 0;
    let mode: 'primera' | 'segunda' = 'primera';
    const interpret = async () => {
      calls += 1;
      if (mode === 'segunda') return { ...FIAT_PROPUESTA, conditions: ['otra lectura'] };
      return { interpretation: FIAT_PROPUESTA, usage: { latencyMs: 18, inputTokens: 11, outputTokens: 7 } };
    };
    const started = performance.now();
    const draft = await draftV2Ingest({ text: FIAT, interpret });
    const saved = await registerSyntheticV2Case(db, process.env, {
      subjectId: 'RQ-800121',
      text: FIAT,
      reviewToken: draft.preparation.reviewToken,
      recordedAt,
      interpret,
    });
    expect(saved.status).toBe('created');
    expect(calls).toBe(1);
    expect(draft.modelMs).toBe(18);
    expect(draft.preparation.lines.map((item) => item.priceMxn)).toEqual([3800, 1900]);
    expect(performance.now() - started).toBeGreaterThanOrEqual(0);

    clearSemanticInterpretationCache();
    mode = 'segunda';
    const silent = memory();
    await expect(registerSyntheticV2Case(silent, process.env, {
      subjectId: 'RQ-800122',
      text: FIAT,
      reviewToken: draft.preparation.reviewToken,
      recordedAt,
      interpret,
    })).rejects.toThrow('revision');
    expect(silent.calls).toBe(0);
    expect(silent.committed.cases.size).toBe(0);
  });

  it('verifica dos fotografías y no da por archivado un AF incompleto', async () => {
    process.env = { ...openEnv };
    const db = memory();
    const draft = await draftV2Ingest({ text: PARTS, photoCount: 2 });
    expect(draft.preparation.channel).toBe('af');
    expect(draft.preparation.requiredPhotos).toBe(2);
    await registerSyntheticV2Case(db, process.env, {
      subjectId: 'AF-800130',
      text: PARTS,
      photoCount: 2,
      reviewToken: draft.preparation.reviewToken,
      recordedAt,
    });
    expect(db.committed.cases.get('AF-800130')?.archive_status).toBe('photos_pending');

    const stored = new Map<string, Buffer>();
    const heritage = `${'pegazuz_calibration'}/AF-000055/secreto`;
    stored.set(heritage, Buffer.from('ajeno'));
    const gateway = {
      async upload(input: { publicId: string; bytes: Buffer }) {
        if (input.publicId.includes('AF-000055')) throw new Error('ajeno');
        stored.set(input.publicId, input.bytes);
        return { publicId: input.publicId, type: 'authenticated' as const, resourceType: 'image' as const };
      },
      async download(publicId: string) {
        const bytes = stored.get(publicId);
        if (!bytes) throw new Error('missing');
        return bytes;
      },
      async list() { return [...stored.keys()]; },
      async remove(publicId: string) { stored.delete(publicId); },
    };
    const firstBytes = minimalDecodablePng([8, 8, 8]);
    const secondBytes = minimalDecodablePng([9, 9, 9]);
    const first = await archiveSyntheticV2Photo(db, process.env, gateway, {
      subjectId: 'AF-800130', photoId: 'IMG-000001', bytes: firstBytes,
    });
    expect(first).toMatchObject({ storageStatus: 'verified', archiveStatus: 'photos_pending' });
    expect(db.committed.cases.get('AF-800130')?.archive_status).not.toBe('archived_private');
    const second = await archiveSyntheticV2Photo(db, process.env, gateway, {
      subjectId: 'AF-800130', photoId: 'IMG-000002', bytes: secondBytes,
    });
    expect(second).toMatchObject({ storageStatus: 'verified', archiveStatus: 'archived_private' });
    expect(db.committed.photos).toHaveLength(2);
    const repeated = await archiveSyntheticV2Photo(db, process.env, gateway, {
      subjectId: 'AF-800130', photoId: 'IMG-000001', bytes: firstBytes,
    });
    expect(repeated.storageStatus).toBe('verified');
    expect(db.committed.photos).toHaveLength(2);

    const mismatch = await archiveSyntheticV2Photo(db, process.env, {
      async upload(input: { publicId: string }) {
        return { publicId: input.publicId, type: 'authenticated', resourceType: 'image' };
      },
      async download() { return Buffer.from([1, 2, 3]); },
    }, { subjectId: 'AF-800130', photoId: 'IMG-000003', bytes: minimalDecodablePng([4, 4, 4]) });
    expect(mismatch).toMatchObject({ storageStatus: 'failed', archiveStatus: 'incomplete' });

    const foreign = await archiveSyntheticV2Photo(db, process.env, {
      async upload() {
        return { publicId: 'pegazuz_calibration/AF-000055/IMG-000004/abc', type: 'authenticated', resourceType: 'image' };
      },
      async download() { throw new Error('no debe leerse'); },
    }, { subjectId: 'AF-800130', photoId: 'IMG-000004', bytes: minimalDecodablePng([5, 5, 5]) });
    expect(foreign.storageStatus).toBe('failed');
    expect(stored.has(heritage)).toBe(true);

    const down = memory('INSERT INTO calibration_v2.v2_photo');
    await registerSyntheticV2Case(down, process.env, {
      subjectId: 'AF-800131',
      text: PARTS,
      photoCount: 1,
      reviewToken: (await draftV2Ingest({ text: PARTS, photoCount: 1 })).preparation.reviewToken,
      recordedAt,
    });
    const orphanGateway = {
      stored: new Map<string, Buffer>(),
      async upload(input: { publicId: string; bytes: Buffer }) {
        this.stored.set(input.publicId, input.bytes);
        return { publicId: input.publicId, type: 'authenticated' as const, resourceType: 'image' as const };
      },
      async download(publicId: string) {
        const bytes = this.stored.get(publicId);
        if (!bytes) throw new Error('missing');
        return bytes;
      },
      async list() { return [...this.stored.keys()]; },
      async remove(publicId: string) { this.stored.delete(publicId); },
    };
    orphanGateway.stored.set(heritage, Buffer.from('ajeno'));
    await expect(archiveSyntheticV2Photo(down, process.env, orphanGateway, {
      subjectId: 'AF-800131', photoId: 'IMG-000001', bytes: firstBytes,
    })).rejects.toThrow(/corte/);
    expect(down.committed.cases.get('AF-800131')?.archive_status).not.toBe('archived_private');
    expect(down.committed.photos).toHaveLength(0);
    const recovered = await recoverV2Orphans({
      async query() { return []; },
    }, orphanGateway);
    expect(recovered.every((item) => item.startsWith(`${V2_PHOTO_PREFIX}/`))).toBe(true);
    expect(orphanGateway.stored.has(heritage)).toBe(true);
    expect([...orphanGateway.stored.keys()].some((item) => item.startsWith(`${V2_PHOTO_PREFIX}/`))).toBe(false);

    const controller = new CalibrationV2IngestController();
    controller.runner = db;
    controller.photoGateway = gateway;
    const uploaded = await controller.photos(owner, {
      subjectId: 'AF-800130',
      photoId: 'IMG-000001',
      contentBase64: firstBytes.toString('base64'),
    });
    expect(uploaded).toMatchObject({ storageStatus: 'verified', photoId: 'IMG-000001' });
    expect(JSON.stringify(uploaded)).not.toMatch(/https?:|cloudinary/i);
  });

  it('expone la preparación al owner y no escribe un pendiente', async () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, CalibrationV2IngestController)).toContain(JwtAuthGuard);
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, CalibrationV2IngestController)).toBeUndefined();
    expect(() => assertV2SyntheticSql('INSERT INTO calibration_v2.v2_case (subject_id) VALUES ($1)')).not.toThrow();
    expect(() => assertV2SyntheticSql('DELETE FROM talleres')).toThrow('heritage');
    expect(() => assertV2SyntheticSql('DROP TABLE calibration_v2.v2_case')).toThrow('heritage');
    expect(() => assertV2SyntheticTarget(openEnv, 'postgres://caboose.proxy.rlwy.net/railway')).toThrow(/producción/);
    expect(() => assertV2SyntheticTarget({ ...openEnv, CALIBRATION_V2_HUMAN_WRITE: 'yes' }, 'postgres://127.0.0.1/railway')).toThrow('humana');

    const runner = memory();
    const controller = new CalibrationV2IngestController();
    controller.runner = runner;
    process.env = { ...openEnv, CALIBRATION_READ_ENABLED: 'false' };
    await expect(controller.prepare(owner, { text: FIAT })).rejects.toBeInstanceOf(NotFoundException);
    process.env = { ...openEnv };
    await expect(controller.register({ ...owner, role: 'agent' }, { text: FIAT, subjectId: 'RQ-800101', reviewToken: 'x' })).rejects.toBeInstanceOf(ForbiddenException);

    process.env = { ...openEnv, CALIBRATION_INTAKE_SEMANTIC: 'off' };
    const prepared = await controller.prepare(owner, { text: FIAT, photoCount: 0 });
    expect(prepared.registerable).toBe(true);
    expect(prepared.modelStatus).toBe('absent');
    expect(prepared.preparation.lines).toHaveLength(2);
    await expect(controller.register(owner, {
      text: 'Volkswagen Golf 2018 blanco',
      subjectId: 'RQ-800109',
      reviewToken: prepared.preparation.reviewToken,
    })).rejects.toBeInstanceOf(BadRequestException);
    expect(runner.committed.cases.size).toBe(0);

    const saved = await controller.register(owner, {
      text: FIAT,
      subjectId: 'RQ-800101',
      reviewToken: prepared.preparation.reviewToken,
      corrections: { make: 'Fiat', model: 'Uno', year: 2020 },
    });
    expect(saved).toMatchObject({ status: 'created', subjectId: 'RQ-800101', version: 1 });
    expect(runner.committed.cases.get('RQ-800101')?.provenance).toBe('synthetic');
  });
});
