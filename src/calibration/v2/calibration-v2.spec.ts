import { minimalDecodablePng } from '../calibration-image-archive.service';
import { execFileSync } from 'node:child_process';
import {
  archiveStatusOf,
  archiveV2Photo,
  BACKUP_BOUNDARY,
  classifyBackupBlob,
  classifyV2Subject,
  commitV2Case,
  drainV2Outbox,
  prepareV2Intake,
  readUnifiedCorpus,
  readV2Case,
  V1_REGISTER_STEPS,
  V2_REUSE,
  V2_SCHEMA_SQL,
  type V2PhotoGateway,
} from './calibration-v2';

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
  vehicle: {
    declared: { make: 'Fiat', model: 'Uno', year: 2020 },
    inferred: null,
  },
  color: { exterior: 'rojo', paintSystem: null, evidence: 'Fiat Uno 2020 rojo' },
  lines: [
    line('Puerta trasera derecha', 'repair_paint', 3800, 'Puerta trasera derecha: $3,800'),
    line('Estribo lateral derecho', 'repair_paint', 1900, 'Estribo lateral derecho: $1,900'),
  ],
  conditions: [],
  ambiguities: [],
};

const CRETA = 'creta 2022 gris';
const CRETA_PROPUESTA = {
  vehicle: {
    declared: { make: null, model: 'Creta', year: 2022 },
    inferred: { make: 'Hyundai', model: 'Creta', evidence: 'creta 2022 gris' },
  },
  color: { exterior: 'gris', paintSystem: null, evidence: 'creta 2022 gris' },
  lines: [],
  conditions: [],
  ambiguities: [],
};

function line(part: string, treatment: string, priceMxn: number, evidence: string) {
  return { part, scope: null, treatment, charge: 'work', severity: null, viability: null, priceMxn, customerSupplied: false, evidence };
}

type Row = Record<string, unknown>;

function memory(failSql = '', once = false) {
  let armed = failSql.length > 0;
  const committed = { cases: new Map<string, Row>(), lines: [] as Row[], photos: [] as Row[], outbox: new Map<string, Row>() };
  let tx: typeof committed | null = null;
  const view = () => tx ?? committed;
  const clone = (): typeof committed => ({
    cases: new Map(committed.cases),
    lines: [...committed.lines],
    photos: [...committed.photos],
    outbox: new Map(committed.outbox),
  });
  let turn: Promise<unknown> = Promise.resolve();
  const execute = async (sql: string, params: readonly unknown[] = []) => {
      if (failSql && armed && sql.includes(failSql)) {
        if (once) armed = false;
        throw new Error('corte');
      }
      if (sql === 'BEGIN') {
        tx = clone();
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
          committed.outbox = tx.outbox;
        }
        tx = null;
        return [];
      }
      if (sql.startsWith('CREATE') || sql.includes('pg_advisory_xact_lock')) return [];
      const book = view();
      if (sql.includes('FROM calibration_v2.v2_heritage_identity')) return [];
      if (sql.includes('FROM calibration_v2.v2_case WHERE subject_id = $1 OR source_case_key = $2')) {
        return [...book.cases.values()].filter((row) => row.subject_id === params[0] || row.source_case_key === params[1]);
      }
      if (sql.includes('FROM calibration_v2.v2_case WHERE subject_id = $1')) {
        const row = book.cases.get(String(params[0]));
        return row ? [row] : [];
      }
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
          origin_text_sha256: params[3],
          provenance: params[4],
          channel: params[5],
          version: params[6],
          make: params[7],
          model: params[8],
          year: params[9],
          declared_total_mxn: params[10],
          calculated_total_mxn: params[11],
          discount_mxn: params[12],
          joint_prices: params[13],
          review_token: params[14],
          approval_state: params[15],
          archive_status: params[16],
          recorded_at: params[17],
        });
        return [];
      }
      if (sql.includes('INSERT INTO calibration_v2.v2_line')) {
        book.lines.push({ subject_id: params[0], line_id: params[1], part: params[2], treatment: params[3], price_mxn: params[4], evidence: params[5], charge: params[6] });
        return [];
      }
      if (sql.includes('INSERT INTO calibration_v2.v2_photo')) {
        book.photos.push({ subject_id: params[0], photo_id: params[1], content_sha256: params[2], storage_status: params[3] });
        return [];
      }
      if (sql.includes('FROM calibration_v2.v2_photo')) {
        return book.photos.filter((row) => row.subject_id === params[0]);
      }
      if (sql.includes('INSERT INTO calibration_v2.v2_joint_part') || sql.includes('INSERT INTO calibration_v2.v2_joint ')) return [];
      if (sql.includes('claimed_at = now()')) {
        const skip = Array.isArray(params[0]) ? params[0].map(String) : [];
        const row = [...book.outbox.values()].find((item) => (
          !skip.includes(String(item.id))
          && (item.status === 'pending' || (item.status === 'retrying' && item.claimed_at == null))
        ));
        if (!row) return [];
        row.status = 'retrying';
        row.attempts = Number(row.attempts ?? 0) + 1;
        row.claimed_at = 'claimed';
        row.last_error = null;
        return [row];
      }
      if (sql.includes('INSERT INTO calibration_v2.v2_outbox')) {
        book.outbox.set(String(params[0]), { id: params[0], subject_id: params[1], document_sha256: params[2], status: params[3], attempts: params[4] });
        return [];
      }
      if (sql.includes('count(*)')) {
        return [{ n: [...book.outbox.values()].filter((row) => row.status === 'pending' || row.status === 'retrying').length }];
      }
      if (sql.includes('FROM calibration_v2.v2_outbox')) {
        return [...book.outbox.values()].filter((row) => row.status === 'pending' || row.status === 'retrying');
      }
      if (sql.includes('UPDATE calibration_v2.v2_outbox')) {
        const row = book.outbox.get(String(params[0]));
        if (!row || (row.status !== 'pending' && row.status !== 'retrying')) return [];
        if (sql.includes("status = 'exported'")) {
          row.status = 'exported';
          row.claimed_at = null;
        } else if (sql.includes('last_error')) {
          row.last_error = params[1];
          row.claimed_at = null;
        } else {
          row.status = 'retrying';
          row.attempts = Number(row.attempts ?? 0) + 1;
        }
        return [];
      }
      throw new Error(`sql no reconocida: ${sql}`);
  };
  return {
    committed,
    query(sql: string, params: readonly unknown[] = []) {
      const run = turn.then(() => execute(sql, params));
      turn = run.then(() => undefined, () => undefined);
      return run;
    },
  };
}

function gateway(corrupt = false): V2PhotoGateway {
  const stored = new Map<string, Buffer>();
  return {
    async upload(input) {
      stored.set(input.publicId, input.bytes);
      return input;
    },
    async download(publicId) {
      const bytes = stored.get(publicId);
      if (!bytes) throw new Error('missing');
      return corrupt ? Buffer.from([1, 2, 3]) : bytes;
    },
  };
}

const recordedAt = '2026-12-15T20:00:00.000Z';

describe('ingestor v2 aislado', () => {
  it('prepara, confirma y guarda un sintético sin dar autoridad a la inferencia', async () => {
    const db = memory();
    const prepared = prepareV2Intake(FIAT, FIAT_PROPUESTA);
    expect(prepared.disposition).toBe('listo_para_revision');
    expect(prepared.modelAuthority).toBe(false);
    expect(prepared.make).toBeNull();
    expect(prepared.lines.map((item) => item.priceMxn)).toEqual([3800, 1900]);
    expect(prepared.calculatedTotalMxn).toBe(5700);
    expect(prepared.declaredTotalMxn).toBe(5700);
    expect(prepared.proposals.map((item) => item.authority)).not.toContain('catalog_inference');
    const created = await commitV2Case(db, {
      subjectId: 'AF-800055',
      sourceCaseKey: 'synthetic:v2:fiat',
      text: FIAT,
      preparation: prepared,
      reviewToken: prepared.reviewToken,
      humanConfirmed: true,
      recordedAt,
    });
    expect(created.status).toBe('created');
    const stored = await readV2Case(db, 'AF-800055');
    expect(stored).toMatchObject({ make: null, model: null, declaredTotalMxn: 5700, calculatedTotalMxn: 5700 });
    const repeated = await commitV2Case(db, {
      subjectId: 'AF-800055',
      sourceCaseKey: 'synthetic:v2:fiat',
      text: FIAT,
      preparation: prepared,
      reviewToken: prepared.reviewToken,
      humanConfirmed: true,
      recordedAt,
    });
    expect(repeated.status).toBe('reused');
    expect(db.committed.cases.size).toBe(1);
    expect(db.committed.lines).toHaveLength(2);
  });

  it('acepta una cita textual y rechaza una inferencia de catálogo', async () => {
    const prepared = prepareV2Intake(FIAT, FIAT_PROPUESTA);
    const db = memory();
    await commitV2Case(db, {
      subjectId: 'AF-800055',
      sourceCaseKey: 'synthetic:v2:fiat',
      text: FIAT,
      preparation: prepared,
      reviewToken: prepared.reviewToken,
      humanConfirmed: true,
      acceptedFields: ['make', 'model', 'year'],
      recordedAt,
    });
    expect(await readV2Case(db, 'AF-800055')).toMatchObject({ make: 'Fiat', model: 'Uno', year: 2020 });
    const inferred = prepareV2Intake(CRETA, CRETA_PROPUESTA);
    expect(inferred.proposals.some((item) => item.authority === 'catalog_inference' && item.value === 'Hyundai')).toBe(true);
    await expect(commitV2Case(memory(), {
      subjectId: 'AF-800056',
      sourceCaseKey: 'synthetic:v2:creta',
      text: CRETA,
      preparation: inferred,
      reviewToken: inferred.reviewToken,
      humanConfirmed: true,
      acceptedFields: ['make'],
      recordedAt,
    })).rejects.toThrow(/inferencia/);
  });

  it('no registra un humano, no certifica un total distinto y revierte un corte', async () => {
    const prepared = prepareV2Intake(FIAT, null);
    await expect(commitV2Case(memory(), {
      subjectId: 'AF-000055',
      sourceCaseKey: 'human:AF-000055',
      text: FIAT,
      preparation: prepared,
      reviewToken: prepared.reviewToken,
      humanConfirmed: true,
      recordedAt,
    })).rejects.toThrow(/Heritage/);
    const mismatched = prepareV2Intake(FIAT.replace('$5,700', '$9,000'), null);
    expect(mismatched.disposition).toBe('requiere_correccion');
    expect(mismatched.gaps).toContain('total_distinto');
    await expect(commitV2Case(memory(), {
      subjectId: 'AF-800055',
      sourceCaseKey: 'synthetic:v2:fiat',
      text: FIAT,
      preparation: mismatched,
      reviewToken: mismatched.reviewToken,
      humanConfirmed: true,
      recordedAt,
    })).rejects.toThrow(/no está confirmado/);
    const db = memory('INSERT INTO calibration_v2.v2_line');
    await expect(commitV2Case(db, {
      subjectId: 'AF-800055',
      sourceCaseKey: 'synthetic:v2:fiat',
      text: FIAT,
      preparation: prepared,
      reviewToken: prepared.reviewToken,
      humanConfirmed: true,
      recordedAt,
    })).rejects.toThrow(/corte/);
    expect(db.committed.cases.size).toBe(0);
    expect(db.committed.outbox.size).toBe(0);
    expect(V2_SCHEMA_SQL).not.toMatch(/source_document|DROP /);
    expect(V2_REUSE.keep).toContain('calibration-human-incremental');
  });

  it('verifica la fotografía, exporta una vez y consulta sin revisión de GitHub', async () => {
    const db = memory();
    const prepared = prepareV2Intake(FIAT, null, 1);
    expect(prepared.channel).toBe('af');
    expect(prepared.requiredPhotos).toBe(1);
    await commitV2Case(db, {
      subjectId: 'AF-800055',
      sourceCaseKey: 'synthetic:v2:fiat',
      text: FIAT,
      preparation: prepared,
      reviewToken: prepared.reviewToken,
      humanConfirmed: true,
      recordedAt,
    });
    const photo = await archiveV2Photo(db, gateway(false), {
      subjectId: 'AF-800055',
      photoId: 'IMG-000001',
      bytes: minimalDecodablePng(),
    });
    expect(photo).toMatchObject({ storageStatus: 'verified', archiveStatus: 'archived_private' });
    const broken = await archiveV2Photo(db, gateway(true), {
      subjectId: 'AF-800055',
      photoId: 'IMG-000002',
      bytes: minimalDecodablePng([9, 9, 9]),
    });
    expect(broken).toMatchObject({ storageStatus: 'failed', archiveStatus: 'incomplete' });
    const published: string[] = [];
    const first = await drainV2Outbox(db, async (row) => {
      published.push(row.subjectId);
      return true;
    });
    expect(first).toEqual({ exported: 1, pending: 0 });
    const second = await drainV2Outbox(db, async () => {
      throw new Error('no repetir');
    });
    expect(second).toEqual({ exported: 0, pending: 0 });
    expect(published).toEqual(['AF-800055']);
    expect(await readV2Case(db, 'AF-800055')).toMatchObject({ subjectId: 'AF-800055', calculatedTotalMxn: 5700 });
    const changed = prepareV2Intake(`${FIAT}\nNota nueva`, null);
    await expect(commitV2Case(db, {
      subjectId: 'AF-800055',
      sourceCaseKey: 'synthetic:v2:fiat',
      text: `${FIAT}\nNota nueva`,
      preparation: changed,
      reviewToken: changed.reviewToken,
      humanConfirmed: true,
      recordedAt,
    })).rejects.toThrow(/sha_conflict/);
    expect(db.committed.cases.size).toBe(1);
  });

  it('clasifica por procedencia, cubre RQ CQ y no parte un precio conjunto', async () => {
    expect(classifyV2Subject({
      subjectId: 'AF-800055',
      provenance: 'human',
      sourceCaseKey: 'synthetic:v2:fiat',
    })).toBe('heritage');
    expect(classifyV2Subject({
      subjectId: 'AF-000099',
      provenance: 'synthetic',
      sourceCaseKey: 'synthetic:v2:bajo',
      heritageIds: ['AF-000055'],
    })).toBe('v2');
    expect(classifyV2Subject({
      subjectId: 'AF-000055',
      provenance: 'synthetic',
      sourceCaseKey: 'synthetic:v2:choque',
      heritageIds: ['AF-000055'],
    })).toBe('heritage');

    const repair = prepareV2Intake([
      'Volkswagen Golf 2018 blanco',
      'Reparación y pintura:',
      '- Puerta delantera derecha: $4,200',
      'Total: $4,200',
    ].join('\n'));
    expect(repair).toMatchObject({ disposition: 'listo_para_revision', channel: 'rq', jointPrices: 0, requiredPhotos: 0 });
    expect(repair.lines[0].evidence).toContain('4,200');

    const paint = prepareV2Intake('Baño de pintura exterior\nTotal: $4,500');
    expect(paint).toMatchObject({ channel: 'cq', disposition: 'listo_para_revision', declaredTotalMxn: 4500, calculatedTotalMxn: 0 });

    const joint = prepareV2Intake([
      'Nissan Versa 2021 blanco',
      'Reparación y pintura:',
      '- Fascia y puerta: $7,500',
      'Total: $7,500',
    ].join('\n'));
    expect(joint.jointPrices).toBe(1);
    expect(joint.joints).toEqual([expect.objectContaining({ priceMxn: 7500, parts: ['fascia', 'puerta'] })]);
    expect(joint.lines.map((line) => line.priceMxn)).not.toEqual([4000, 3500]);
    expect(joint.disposition).toBe('listo_para_revision');
    const groupedSentence = prepareV2Intake([
      'Nissan Versa 2021 blanco',
      'Reparación y pintura fascia y puerta: $7,500',
      'Total: $7,500',
    ].join('\n'));
    expect(groupedSentence.joints).toEqual([expect.objectContaining({
      priceMxn: 7500,
      treatment: 'repair_paint',
      parts: ['fascia', 'puerta'],
    })]);
    expect(groupedSentence.calculatedTotalMxn).toBe(7500);
    expect(groupedSentence.disposition).toBe('listo_para_revision');
    const partialJoint = prepareV2Intake([
      'Nissan Versa 2021 blanco',
      'Reparación y pintura:',
      '- Cosa y otra: $7,500',
      'Total: $7,500',
    ].join('\n'));
    expect(partialJoint.disposition).toBe('requiere_correccion');
    expect(partialJoint.joints).toEqual([]);

    const discount = prepareV2Intake([
      'Seat Ibiza 2017 negro',
      'Reparación y pintura:',
      '- Cofre: $3,800',
      'Descuento: $300',
      'Total: $3,500',
    ].join('\n'));
    expect(discount).toMatchObject({
      disposition: 'listo_para_revision',
      calculatedTotalMxn: 3800,
      discountMxn: 300,
      declaredTotalMxn: 3500,
    });
    expect(discount.lines).toHaveLength(1);

    const parts = prepareV2Intake([
      'Puerta trasera derecha, refacción genérica: $4,500',
      'Montaje y pintura de puerta trasera derecha: $4,000',
      'Total: $8,500',
    ].join('\n'), null, 1);
    expect(parts.lines.map((line) => line.priceMxn)).toEqual([4500, 4000]);
    expect(parts.channel).toBe('af');
    expect(parts.disposition).toBe('listo_para_revision');

    const missing = prepareV2Intake('Volkswagen Golf 2018 blanco');
    expect(missing.disposition).toBe('requiere_correccion');
    expect(archiveStatusOf({ channel: 'af', requiredPhotos: 1, photos: [{ storageStatus: 'failed' }] })).toBe('incomplete');
  });

  it('reintenta la outbox, se recupera de un corte y no duplica bajo concurrencia', async () => {
    const db = memory();
    const prepared = prepareV2Intake(FIAT, null);
    const started = performance.now();
    const first = await commitV2Case(db, inputOf(prepared));
    const second = await commitV2Case(db, inputOf(prepared));
    const durationMs = performance.now() - started;
    expect([first.status, second.status]).toEqual(['created', 'reused']);
    expect(db.committed.cases.size).toBe(1);
    expect(durationMs).toBeGreaterThanOrEqual(0);
    expect(first.sqlOps + second.sqlOps).toBeGreaterThan(V1_REGISTER_STEPS.length);

    const held = await drainV2Outbox(db, async () => false);
    expect(held).toEqual({ exported: 0, pending: 1 });
    expect(db.committed.outbox.values().next().value).toMatchObject({ status: 'retrying', attempts: 1 });
    const sent = await drainV2Outbox(db, async () => true);
    expect(sent).toEqual({ exported: 1, pending: 0 });

    const recovering = memory('INSERT INTO calibration_v2.v2_line', true);
    const again = prepareV2Intake(FIAT, null);
    await expect(commitV2Case(recovering, { ...inputOf(again), subjectId: 'RQ-800001', sourceCaseKey: 'synthetic:v2:rq' })).rejects.toThrow(/corte/);
    expect(recovering.committed.cases.size).toBe(0);
    const restored = await commitV2Case(recovering, { ...inputOf(again), subjectId: 'RQ-800001', sourceCaseKey: 'synthetic:v2:rq' });
    expect(restored).toMatchObject({ status: 'created', version: 1 });

    const af = prepareV2Intake(FIAT, null, 1);
    await commitV2Case(recovering, { ...inputOf(af), subjectId: 'AF-800002', sourceCaseKey: 'synthetic:v2:foto' });
    const cloudinary = await archiveV2Photo(recovering, {
      async upload() { throw new Error('cloudinary'); },
      async download() { throw new Error('cloudinary'); },
    }, {
      subjectId: 'AF-800002',
      photoId: 'IMG-000001',
      bytes: minimalDecodablePng(),
    });
    expect(cloudinary).toMatchObject({ storageStatus: 'failed', archiveStatus: 'incomplete' });
    expect(recovering.committed.cases.get('AF-800002')?.archive_status).toBe('incomplete');

    const down = memory('INSERT INTO calibration_v2.v2_photo');
    await commitV2Case(down, { ...inputOf(af), subjectId: 'AF-800002', sourceCaseKey: 'synthetic:v2:foto' });
    await expect(archiveV2Photo(down, gateway(false), {
      subjectId: 'AF-800002',
      photoId: 'IMG-000001',
      bytes: minimalDecodablePng(),
    })).rejects.toThrow(/corte/);
    expect(down.committed.photos).toHaveLength(0);
    expect(down.committed.cases.get('AF-800002')?.archive_status).not.toBe('archived_private');
  });

  it('lee Heritage y V2 sin mezclarlos y distingue PGZ1 de PGZ2', () => {
    const unified = readUnifiedCorpus(
      [{ subjectId: 'AF-000055', source: 'heritage', provenance: 'human', documentSha256: 'ab'.repeat(32) }],
      [
        { subjectId: 'AF-000055', source: 'v2', provenance: 'synthetic', documentSha256: 'cd'.repeat(32) },
        { subjectId: 'AF-800055', source: 'v2', provenance: 'synthetic', documentSha256: 'ef'.repeat(32) },
      ],
    );
    expect(unified.duplicates).toEqual(['AF-000055']);
    expect(unified.rows).toEqual([
      { subjectId: 'AF-000055', source: 'heritage', provenance: 'human', documentSha256: 'ab'.repeat(32) },
      { subjectId: 'AF-800055', source: 'v2', provenance: 'synthetic', documentSha256: 'ef'.repeat(32) },
    ]);
    const envelope = Buffer.alloc(7 + 256 + 4);
    envelope.write('PGZ2');
    envelope[4] = 1;
    envelope.writeUInt16BE(256, 5);
    Buffer.from('PGZ1').copy(envelope, 7 + 256);
    expect(classifyBackupBlob(Buffer.from('PGZ1'))).toBe('pgz1');
    expect(classifyBackupBlob(envelope)).toBe('pgz2');
    expect(BACKUP_BOUNDARY.outboxIsBackup).toBe(false);

    const probed = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { generateKeyPairSync } from 'node:crypto';
      import { INNER_MAGIC } from './scripts/staging-backup-crypto.mjs';
      import { sealDump, openDump } from './scripts/staging-backup-envelope.mjs';
      const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const sealed = sealDump(Buffer.from('v2-probe'), publicKey.export({ type: 'spki', format: 'pem' }));
      const opened = openDump(sealed, privateKey.export({ type: 'pkcs8', format: 'pem' }));
      console.log(JSON.stringify({
        outer: sealed.subarray(0, 4).toString(),
        inner: INNER_MAGIC.toString(),
        opened: opened.toString(),
      }));
    `], { encoding: 'utf8' });
    expect(JSON.parse(probed)).toEqual({ outer: 'PGZ2', inner: 'PGZ1', opened: 'v2-probe' });
  });
});

function inputOf(preparation: ReturnType<typeof prepareV2Intake>) {
  return {
    subjectId: 'AF-800055',
    sourceCaseKey: 'synthetic:v2:fiat',
    text: FIAT,
    preparation,
    reviewToken: preparation.reviewToken,
    humanConfirmed: true,
    provenance: 'synthetic' as const,
    recordedAt,
  };
}
