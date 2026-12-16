import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Client } from 'pg';
import { minimalDecodablePng } from '../calibration-image-archive.service';
import type { SqlRunner } from '../relational/calibration-relational';
import {
  archiveV2Photo,
  commitV2Case,
  drainV2Outbox,
  ensureV2Schema,
  installHeritageCatalog,
  prepareV2Intake,
  readHeritageDocument,
  readV2Case,
  recoverV2Orphans,
  v2AdvisoryKeys,
  type HeritageIdentity,
  type V2Preparation,
} from './calibration-v2';

jest.setTimeout(30_000);

/** GitHub no tiene este socket. PEGAZUZ_V2_PG=1 enciende la certificación local. */
const describePg = process.env.PEGAZUZ_V2_PG === '1' ? describe : describe.skip;

const database = 'pegazuz_v2c';
const port = process.env.PEGAZUZ_V2_PG_PORT ?? '55434';
const pgHost = process.env.PEGAZUZ_V2_PG_HOST ?? '/tmp/pegazuz-v2d-pg18';
const heritageRoot = process.env.PEGAZUZ_V2_HERITAGE_ROOT ?? '/tmp/pegazuz-heritage-v2c';
const recordedAt = '2026-12-15T21:00:00.000Z';

function client(): Client {
  return new Client({
    host: pgHost,
    port: Number(port),
    user: 'pegazuz',
    database,
  });
}

function runner(connection: Client): SqlRunner {
  return {
    async query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T> {
      const result = await connection.query(sql, params ? [...params] : []);
      return result.rows as T;
    },
  };
}

function loadHeritage(): { entries: HeritageIdentity[]; excluded: string[] } {
  const files = [
    ...readdirSync(`${heritageRoot}/data/cases`).map((name) => `${heritageRoot}/data/cases/${name}`),
    ...readdirSync(`${heritageRoot}/data/repairs/quotes`).map((name) => `${heritageRoot}/data/repairs/quotes/${name}`),
    ...readdirSync(`${heritageRoot}/data/commercial/quotes`).map((name) => `${heritageRoot}/data/commercial/quotes/${name}`),
  ];
  const entries: HeritageIdentity[] = [];
  const excluded: string[] = [];
  for (const file of files) {
    const read = readHeritageDocument(readFileSync(file, 'utf8'));
    if ('excluded' in read) excluded.push(read.excluded);
    else entries.push(read);
  }
  return { entries, excluded };
}

function inputOf(subjectId: string, sourceCaseKey: string, text: string, preparation: V2Preparation) {
  return {
    subjectId,
    sourceCaseKey,
    text,
    preparation,
    reviewToken: preparation.reviewToken,
    humanConfirmed: true,
    provenance: 'synthetic' as const,
    recordedAt,
  };
}

function percentile(values: number[], ratio: number): number {
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(ratio * sorted.length) - 1));
  return sorted[index];
}

const paint = 'Baño de pintura exterior\nTotal: $4,500';

describePg('PostgreSQL real desechable', () => {
  const admin = client();

  beforeAll(async () => {
    await admin.connect();
    const identity = await admin.query(`SELECT current_database() AS name, current_setting('port') AS port`);
    expect(identity.rows[0]).toEqual({ name: database, port });
    await admin.query('DROP SCHEMA IF EXISTS calibration_v2 CASCADE');
    await ensureV2Schema(runner(admin));
    const trigger = await admin.query(`SELECT tgname FROM pg_trigger WHERE tgname = 'v2_case_heritage'`);
    expect(trigger.rows).toHaveLength(1);
    const heritage = loadHeritage();
    const revision = execFileSync('git', ['-C', heritageRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const installed = await installHeritageCatalog(runner(admin), { sourceRevision: revision, entries: heritage.entries });
    expect(installed.documents).toBe(heritage.entries.length);
    expect(installed.channels.af + installed.channels.rq + installed.channels.cq).toBe(heritage.entries.length);
    expect(installed.sourceRevision).toBe(revision);
  });

  afterAll(async () => {
    await admin.end();
  });

  it('cataloga Heritage desde eedb98ab y deja los JSON intactos', async () => {
    const head = execFileSync('git', ['-C', heritageRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const dirty = execFileSync('git', ['-C', heritageRoot, 'status', '--short'], { encoding: 'utf8' });
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    expect(dirty).toBe('');
    const af = readHeritageDocument(readFileSync(`${heritageRoot}/data/cases/AF-000055.json`, 'utf8'));
    expect(af).toMatchObject({ subjectId: 'AF-000055', channel: 'af', provenance: 'human' });
    const stored = await admin.query(
      `SELECT channel, provenance, length(document_sha256) AS sha FROM calibration_v2.v2_heritage_identity WHERE subject_id = 'AF-000055'`,
    );
    expect(stored.rows[0]).toEqual({ channel: 'af', provenance: 'human', sha: 64 });
    const excluded = loadHeritage().excluded.sort();
    expect(excluded).toEqual(['CQ-900001', 'CQ-900024', 'RQ-900001', 'RQ-900024']);
    const channels = await admin.query(
      `SELECT channel, count(*)::int AS n FROM calibration_v2.v2_heritage_identity GROUP BY channel ORDER BY channel`,
    );
    const loaded = loadHeritage().entries;
    const counts = { af: 0, rq: 0, cq: 0 };
    for (const entry of loaded) counts[entry.channel] += 1;
    expect(channels.rows).toEqual([
      { channel: 'af', n: counts.af },
      { channel: 'cq', n: counts.cq },
      { channel: 'rq', n: counts.rq },
    ]);
    const again = await installHeritageCatalog(runner(admin), {
      sourceRevision: 'ab'.repeat(20),
      entries: [
        { subjectId: 'AF-000098', sourceCaseKey: 'human:AF-000098', documentSha256: 'aa'.repeat(32), channel: 'af', provenance: 'human' },
        { subjectId: 'RQ-000009', sourceCaseKey: 'human:RQ-000009', documentSha256: 'bb'.repeat(32), channel: 'rq', provenance: 'human' },
      ],
    });
    expect(again.documents).toBe(2);
    await expect(installHeritageCatalog(runner(admin), {
      sourceRevision: 'ab'.repeat(20),
      entries: [
        { subjectId: 'AF-000098', sourceCaseKey: 'human:AF-000098', documentSha256: 'cc'.repeat(32), channel: 'af', provenance: 'human' },
        { subjectId: 'RQ-000009', sourceCaseKey: 'human:RQ-000009', documentSha256: 'bb'.repeat(32), channel: 'rq', provenance: 'human' },
      ],
    })).rejects.toThrow(/reescribe/);
  });

  it('impide que V2 ocupe una identidad Heritage', async () => {
    const prepared = prepareV2Intake(paint);
    await expect(commitV2Case(runner(admin), inputOf('AF-000055', 'synthetic:v2:choque', paint, prepared))).rejects.toThrow(/Heritage/);
    await expect(admin.query(
      `INSERT INTO calibration_v2.v2_case
        (subject_id, source_case_key, document_sha256, origin_text_sha256, provenance, channel, version, declared_total_mxn, calculated_total_mxn, discount_mxn, joint_prices, review_token, approval_state, archive_status, recorded_at)
       VALUES ('AF-000055', 'synthetic:v2:raw', $1, $1, 'synthetic', 'cq', 1, 4500, 0, 0, 0, $1, 'human_confirmed', 'not_required', now())`,
      ['ab'.repeat(32)],
    )).rejects.toMatchObject({ code: '23514' });
    const occupied = await admin.query(`SELECT count(*)::int AS n FROM calibration_v2.v2_case WHERE subject_id = 'AF-000055'`);
    expect(occupied.rows[0].n).toBe(0);
  });

  it('serializa solo la identidad repetida y deja correr otra', async () => {
    const left = client();
    const right = client();
    const holder = client();
    await Promise.all([left.connect(), right.connect(), holder.connect()]);
    try {
      const sameText = paint;
      const same = prepareV2Intake(sameText);
      const [first, second] = await Promise.all([
        commitV2Case(runner(left), inputOf('CQ-800010', 'synthetic:v2:mismo', sameText, same)),
        commitV2Case(runner(right), inputOf('CQ-800010', 'synthetic:v2:mismo', sameText, same)),
      ]);
      expect([first.status, second.status].sort()).toEqual(['created', 'reused']);
      const one = await admin.query(`SELECT count(*)::int AS n FROM calibration_v2.v2_case WHERE subject_id = 'CQ-800010'`);
      expect(one.rows[0].n).toBe(1);

      const other = prepareV2Intake(paint);
      const wallStarted = performance.now();
      const [alpha, beta] = await Promise.all([
        commitV2Case(runner(left), inputOf('CQ-800011', 'synthetic:v2:a', paint, other)),
        commitV2Case(runner(right), inputOf('CQ-800012', 'synthetic:v2:b', paint, other)),
      ]);
      const wallMs = performance.now() - wallStarted;
      expect([alpha.status, beta.status]).toEqual(['created', 'created']);
      expect(wallMs).toBeLessThan(alpha.sqlOps + beta.sqlOps + 2_000);

      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock($1, $2)', v2AdvisoryKeys('subject', 'CQ-800020'));
      const sleeping = holder.query('SELECT pg_sleep(0.8)');
      const freeStarted = performance.now();
      const free = await commitV2Case(runner(left), inputOf('CQ-800021', 'synthetic:v2:libre', paint, prepareV2Intake(paint)));
      const freeMs = performance.now() - freeStarted;
      expect(free.status).toBe('created');
      expect(freeMs).toBeLessThan(500);

      let blockedDone = false;
      const blocked = commitV2Case(runner(right), inputOf('CQ-800020', 'synthetic:v2:espera', paint, prepareV2Intake(paint)))
        .finally(() => { blockedDone = true; });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(blockedDone).toBe(false);
      const waits = await admin.query(
        `SELECT wait_event_type FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      expect(waits.rows.length).toBeGreaterThan(0);
      await sleeping;
      await holder.query('ROLLBACK');
      await blocked;
      const backends = await admin.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database()`,
      );
      expect(backends.rows[0].n).toBeGreaterThanOrEqual(3);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await Promise.all([left.end(), right.end(), holder.end()]);
    }
  });

  it('rechaza otro SHA, revierte un corte y se recupera al reconectar', async () => {
    const db = client();
    await db.connect();
    try {
      const text = paint;
      const prepared = prepareV2Intake(text);
      await commitV2Case(runner(db), inputOf('CQ-800030', 'synthetic:v2:sha', text, prepared));
      const changed = prepareV2Intake(`${text}\nNota`);
      await expect(commitV2Case(runner(db), inputOf('CQ-800030', 'synthetic:v2:sha', `${text}\nNota`, changed))).rejects.toThrow(/sha_conflict/);
      const rows = await db.query(`SELECT count(*)::int AS n FROM calibration_v2.v2_case WHERE subject_id = 'CQ-800030'`);
      expect(rows.rows[0].n).toBe(1);

      await db.query(`ALTER TABLE calibration_v2.v2_line ADD CONSTRAINT v2c_fail_l02 CHECK (line_id <> 'L02')`);
      const fiat = [
        'Volkswagen Golf 2018 blanco',
        'Reparación y pintura:',
        '- Puerta delantera derecha: $4,200',
        '- Cofre: $3,800',
        'Total: $8,000',
      ].join('\n');
      const grouped = prepareV2Intake(fiat);
      await expect(commitV2Case(runner(db), inputOf('RQ-800031', 'synthetic:v2:corte', fiat, grouped))).rejects.toThrow();
      const gone = await db.query(
        `SELECT
           (SELECT count(*) FROM calibration_v2.v2_case WHERE subject_id = 'RQ-800031')::int AS cases,
           (SELECT count(*) FROM calibration_v2.v2_outbox WHERE subject_id = 'RQ-800031')::int AS outbox,
           (SELECT count(*) FROM calibration_v2.v2_line WHERE subject_id = 'RQ-800031')::int AS lines`,
      );
      expect(gone.rows[0]).toEqual({ cases: 0, outbox: 0, lines: 0 });
      await db.query('ALTER TABLE calibration_v2.v2_line DROP CONSTRAINT v2c_fail_l02');

      const abandoned = client();
      await abandoned.connect();
      await abandoned.query('BEGIN');
      await abandoned.query(
        `INSERT INTO calibration_v2.v2_case
          (subject_id, source_case_key, document_sha256, origin_text_sha256, provenance, channel, version, declared_total_mxn, calculated_total_mxn, discount_mxn, joint_prices, review_token, approval_state, archive_status, recorded_at)
         VALUES ('CQ-800032', 'synthetic:v2:interrumpido', $1, $1, 'synthetic', 'cq', 1, 4500, 0, 0, 0, $1, 'human_confirmed', 'not_required', now())`,
        ['cd'.repeat(32)],
      );
      await abandoned.end();
      const afterDrop = await db.query(`SELECT count(*)::int AS n FROM calibration_v2.v2_case WHERE subject_id = 'CQ-800032'`);
      expect(afterDrop.rows[0].n).toBe(0);
      const recovered = await commitV2Case(runner(db), inputOf('CQ-800032', 'synthetic:v2:reanuda', paint, prepareV2Intake(paint)));
      expect(recovered.status).toBe('created');

      await expect(db.query(
        `INSERT INTO calibration_v2.v2_line (subject_id, line_id, part, price_mxn, evidence, charge)
         VALUES ('CQ-800099', 'L01', 'Puerta', 100, 'Puerta: $100', 'work')`,
      )).rejects.toMatchObject({ code: '23503' });
      await expect(commitV2Case(runner(db), inputOf('CQ-800033', 'synthetic:v2:sha', paint, prepareV2Intake(paint)))).rejects.toThrow(/sha_conflict/);
    } finally {
      await db.query('ALTER TABLE calibration_v2.v2_line DROP CONSTRAINT IF EXISTS v2c_fail_l02').catch(() => undefined);
      await db.end();
    }
  });

  it('mantiene la outbox en la transacción y no la exporta dos veces', async () => {
    const writer = client();
    const workerA = client();
    const workerB = client();
    await Promise.all([writer.connect(), workerA.connect(), workerB.connect()]);
    try {
      await writer.query(`ALTER TABLE calibration_v2.v2_outbox ADD CONSTRAINT v2c_outbox_fail CHECK (subject_id <> 'CQ-800041')`);
      await expect(commitV2Case(runner(writer), inputOf('CQ-800041', 'synthetic:v2:outbox-rollback', paint, prepareV2Intake(paint)))).rejects.toThrow();
      const rolled = await admin.query(
        `SELECT
           (SELECT count(*) FROM calibration_v2.v2_case WHERE subject_id = 'CQ-800041')::int AS cases,
           (SELECT count(*) FROM calibration_v2.v2_outbox WHERE subject_id = 'CQ-800041')::int AS outbox`,
      );
      expect(rolled.rows[0]).toEqual({ cases: 0, outbox: 0 });
      await writer.query('ALTER TABLE calibration_v2.v2_outbox DROP CONSTRAINT v2c_outbox_fail');
      await admin.query(`UPDATE calibration_v2.v2_outbox SET status = 'exported' WHERE status <> 'exported'`);
      await commitV2Case(runner(writer), inputOf('CQ-800040', 'synthetic:v2:outbox', paint, prepareV2Intake(paint)));
      const after = await admin.query(`SELECT status, attempts FROM calibration_v2.v2_outbox WHERE subject_id = 'CQ-800040'`);
      expect(after.rows).toEqual([{ status: 'pending', attempts: 0 }]);

      const held = await drainV2Outbox(runner(writer), async () => false);
      expect(held).toEqual({ exported: 0, pending: 1 });
      const retrying = await admin.query(`SELECT status, attempts, last_error, claimed_at FROM calibration_v2.v2_outbox WHERE subject_id = 'CQ-800040'`);
      expect(retrying.rows).toEqual([{ status: 'retrying', attempts: 1, last_error: 'export_failed', claimed_at: null }]);

      let release = () => undefined;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let entered = 0;
      const first = drainV2Outbox(runner(workerA), async () => {
        entered += 1;
        await gate;
        return true;
      });
      for (let i = 0; i < 20 && entered === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(entered).toBe(1);
      const duringStarted = performance.now();
      const during = await commitV2Case(runner(writer), inputOf('CQ-800042', 'synthetic:v2:durante-export', paint, prepareV2Intake(paint)));
      expect(during.status).toBe('created');
      expect(performance.now() - duringStarted).toBeLessThan(500);
      const second = await drainV2Outbox(runner(workerB), async () => true);
      const heldRow = await admin.query(`SELECT status FROM calibration_v2.v2_outbox WHERE subject_id = 'CQ-800040'`);
      expect(heldRow.rows[0].status).toBe('retrying');
      expect(second.exported).toBe(1);
      release();
      await first;
      const exported = await admin.query(`SELECT status FROM calibration_v2.v2_outbox WHERE subject_id = 'CQ-800040'`);
      expect(exported.rows).toEqual([{ status: 'exported' }]);
      const again = await drainV2Outbox(runner(writer), async () => true);
      expect(again).toEqual({ exported: 0, pending: 0 });
    } finally {
      await writer.query('ALTER TABLE calibration_v2.v2_outbox DROP CONSTRAINT IF EXISTS v2c_outbox_fail').catch(() => undefined);
      await Promise.all([writer.end(), workerA.end(), workerB.end()]);
    }
  });

  it('archiva la foto sintética, deja incomplete si falla y recoge huérfanos', async () => {
    const db = client();
    await db.connect();
    const stored = new Map<string, Buffer>();
    const gateway = {
      async upload(input: { publicId: string; bytes: Buffer }) {
        stored.set(input.publicId, input.bytes);
        return input;
      },
      async download(publicId: string) {
        const bytes = stored.get(publicId);
        if (!bytes) throw new Error('missing');
        return bytes;
      },
      async list() { return [...stored.keys()]; },
      async remove(publicId: string) { stored.delete(publicId); },
    };
    try {
      const text = [
        'Volkswagen Golf 2018 blanco',
        'Reparación y pintura:',
        '- Puerta delantera derecha: $4,200',
        'Total: $4,200',
      ].join('\n');
      const prepared = prepareV2Intake(text, null, 1);
      expect(text.includes('data:image')).toBe(false);
      expect(prepared.proposals).toEqual([]);
      await commitV2Case(runner(db), inputOf('AF-800050', 'synthetic:v2:foto', text, prepared));
      const bytes = minimalDecodablePng();
      const photo = await archiveV2Photo(runner(db), gateway, { subjectId: 'AF-800050', photoId: 'IMG-000001', bytes });
      const row = await db.query(
        `SELECT p.content_sha256, p.storage_status, c.archive_status
           FROM calibration_v2.v2_photo p
           JOIN calibration_v2.v2_case c ON c.subject_id = p.subject_id
          WHERE p.subject_id = 'AF-800050'`,
      );
      expect(photo.storageStatus).toBe('verified');
      expect(photo.archiveStatus).toBe('archived_private');
      expect(row.rows[0]).toMatchObject({ content_sha256: photo.sha256, storage_status: 'verified', archive_status: 'archived_private' });

      const broken = await archiveV2Photo(runner(db), {
        ...gateway,
        async download() { return Buffer.from([1, 2, 3]); },
      }, { subjectId: 'AF-800050', photoId: 'IMG-000002', bytes: minimalDecodablePng([9, 9, 9]) });
      expect(broken.archiveStatus).toBe('incomplete');

      stored.set('pegazuz_calibration_v2/AF-800050/IMG-000009/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', Buffer.from('huerfano'));
      await db.query(`ALTER TABLE calibration_v2.v2_photo ADD CONSTRAINT v2c_photo_fail CHECK (photo_id <> 'IMG-000009')`);
      await expect(archiveV2Photo(runner(db), gateway, {
        subjectId: 'AF-800050',
        photoId: 'IMG-000009',
        bytes: minimalDecodablePng([4, 5, 6]),
      })).rejects.toThrow();
      expect(stored.has('pegazuz_calibration_v2/AF-800050/IMG-000009/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')).toBe(true);
      const recovered = await recoverV2Orphans(runner(db), gateway);
      expect(recovered).toContain('pegazuz_calibration_v2/AF-800050/IMG-000009/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
      expect(stored.has('pegazuz_calibration_v2/AF-800050/IMG-000009/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')).toBe(false);
      const kept = await db.query(`SELECT photo_id FROM calibration_v2.v2_photo WHERE subject_id = 'AF-800050' ORDER BY photo_id`);
      expect(kept.rows.map((item) => item.photo_id)).toEqual(['IMG-000001', 'IMG-000002']);
    } finally {
      await db.query('ALTER TABLE calibration_v2.v2_photo DROP CONSTRAINT IF EXISTS v2c_photo_fail').catch(() => undefined);
      await db.end();
    }
  });

  it('conserva precios, descuento, anticipo, conjunto y refacción', async () => {
    const db = client();
    await db.connect();
    try {
      const discountText = [
        'Seat Ibiza 2017 negro',
        'Reparación y pintura:',
        '- Cofre: $3,800',
        'Descuento: $300',
        'Total: $3,500',
      ].join('\n');
      const discount = prepareV2Intake(discountText);
      expect(discount).toMatchObject({ calculatedTotalMxn: 3800, discountMxn: 300, declaredTotalMxn: 3500, disposition: 'listo_para_revision' });
      await commitV2Case(runner(db), inputOf('RQ-800060', 'synthetic:v2:descuento', discountText, discount));

      const advanceText = [
        'Chevrolet Aveo 2020 gris',
        'Reparación y pintura:',
        '- Salpicadera izquierda: $2,900',
        'Anticipo: $1,000',
        'Total: $2,900',
      ].join('\n');
      const advance = prepareV2Intake(advanceText);
      expect(advance.conditionMxn).toBe(1000);
      expect(advance.lines.map((line) => line.priceMxn)).toEqual([2900]);
      expect(advance.disposition).toBe('listo_para_revision');
      await commitV2Case(runner(db), inputOf('RQ-800061', 'synthetic:v2:anticipo', advanceText, advance));

      const jointText = [
        'Nissan Versa 2021 blanco',
        'Reparación y pintura:',
        '- Fascia y puerta: $7,500',
        'Total: $7,500',
      ].join('\n');
      const joint = prepareV2Intake(jointText);
      expect(joint.joints.map((item) => item.priceMxn)).toEqual([7500]);
      expect(joint.joints[0].parts).toEqual(['fascia', 'puerta']);
      expect(joint.lines.map((line) => line.priceMxn)).not.toContain(3750);
      expect(joint.disposition).toBe('listo_para_revision');
      await commitV2Case(runner(db), inputOf('RQ-800062', 'synthetic:v2:conjunto', jointText, joint));
      const sentence = prepareV2Intake([
        'Nissan Versa 2021 blanco',
        'Reparación y pintura fascia y puerta: $7,500',
        'Total: $7,500',
      ].join('\n'));
      expect(sentence.joints[0]).toMatchObject({ priceMxn: 7500, treatment: 'repair_paint', parts: ['fascia', 'puerta'] });
      await commitV2Case(runner(db), inputOf('RQ-800065', 'synthetic:v2:frase', [
        'Nissan Versa 2021 blanco',
        'Reparación y pintura fascia y puerta: $7,500',
        'Total: $7,500',
      ].join('\n'), sentence));

      const partsText = [
        'Puerta trasera derecha, refacción genérica: $4,500',
        'Montaje y pintura de puerta trasera derecha: $4,000',
        'Total: $8,500',
      ].join('\n');
      const parts = prepareV2Intake(partsText, null, 1);
      expect(parts.lines.map((line) => line.priceMxn)).toEqual([4500, 4000]);
      expect(parts.lines.every((line) => partsText.includes(line.evidence))).toBe(true);
      await commitV2Case(runner(db), inputOf('AF-800063', 'synthetic:v2:refaccion', partsText, parts));
      await expect(commitV2Case(runner(db), { ...inputOf('AF-800064', 'synthetic:v2:sin-firma', partsText, parts), humanConfirmed: false })).rejects.toThrow(/confirmado/);

      const stored = await db.query(
        `SELECT c.subject_id, c.declared_total_mxn, c.calculated_total_mxn, c.discount_mxn, c.approval_state,
                array_agg(l.price_mxn ORDER BY l.line_id) AS prices
           FROM calibration_v2.v2_case c
           LEFT JOIN calibration_v2.v2_line l ON l.subject_id = c.subject_id
          WHERE c.subject_id IN ('RQ-800060', 'RQ-800061', 'AF-800063')
          GROUP BY c.subject_id, c.declared_total_mxn, c.calculated_total_mxn, c.discount_mxn, c.approval_state
          ORDER BY c.subject_id`,
      );
      expect(stored.rows).toEqual([
        { subject_id: 'AF-800063', declared_total_mxn: 8500, calculated_total_mxn: 8500, discount_mxn: 0, approval_state: 'human_confirmed', prices: [4500, 4000] },
        { subject_id: 'RQ-800060', declared_total_mxn: 3500, calculated_total_mxn: 3800, discount_mxn: 300, approval_state: 'human_confirmed', prices: [3800] },
        { subject_id: 'RQ-800061', declared_total_mxn: 2900, calculated_total_mxn: 2900, discount_mxn: 0, approval_state: 'human_confirmed', prices: [2900] },
      ]);
      expect(await readV2Case(runner(db), 'AF-800064')).toBeNull();
      const jointRows = await db.query(
        `SELECT j.subject_id, j.price_mxn, array_agg(p.part ORDER BY p.part) AS parts
           FROM calibration_v2.v2_joint j
           JOIN calibration_v2.v2_joint_part p ON p.subject_id = j.subject_id AND p.joint_id = j.joint_id
          WHERE j.subject_id IN ('RQ-800062', 'RQ-800065')
          GROUP BY j.subject_id, j.price_mxn
          ORDER BY j.subject_id`,
      );
      expect(jointRows.rows).toEqual([
        { subject_id: 'RQ-800062', price_mxn: 7500, parts: ['fascia', 'puerta'] },
        { subject_id: 'RQ-800065', price_mxn: 7500, parts: ['fascia', 'puerta'] },
      ]);
    } finally {
      await db.end();
    }
  });

  it('mide el alta local sin presentarla como latencia de Railway', async () => {
    const db = client();
    await db.connect();
    try {
      const samples: number[] = [];
      const ops: number[] = [];
      for (let index = 0; index < 30; index += 1) {
        const prepared = prepareV2Intake(paint);
        const started = performance.now();
        const saved = await commitV2Case(runner(db), inputOf(
          `CQ-${String(810000 + index)}`,
          `synthetic:v2:latencia:${index}`,
          paint,
          prepared,
        ));
        samples.push(performance.now() - started);
        ops.push(saved.sqlOps);
        expect(saved.status).toBe('created');
      }
      const version = await db.query(`SHOW server_version`);
      const metrics = {
        host: `postgresql-local-${port}`,
        serverVersion: String(version.rows[0].server_version),
        samples: samples.length,
        p50Ms: Math.round(percentile(samples, 0.5) * 10) / 10,
        p95Ms: Math.round(percentile(samples, 0.95) * 10) / 10,
        sqlOps: ops[0],
        railway: false,
      };
      expect(metrics.serverVersion.startsWith(port === '55432' ? '16' : '18')).toBe(true);
      writeFileSync('/tmp/pegazuz-v2c-metrics.json', JSON.stringify(metrics));
      expect(metrics.sqlOps).toBeGreaterThan(5);
      expect(metrics.p95Ms).toBeGreaterThan(0);
      expect(metrics.railway).toBe(false);
    } finally {
      await db.end();
    }
  });

  it('respalda solo calibration_v2 con PGZ2 y lo restaura aparte de la outbox', async () => {
    const dumpBin = process.env.PEGAZUZ_V2_PG_DUMP ?? '/opt/homebrew/opt/postgresql@18/bin/pg_dump';
    const psqlBin = process.env.PEGAZUZ_V2_PSQL ?? '/opt/homebrew/opt/postgresql@18/bin/psql';
    const dumpPath = '/tmp/pegazuz-v2d-dump.sql';
    const sealedPath = '/tmp/pegazuz-v2d-dump.pgz2';
    const plainPath = '/tmp/pegazuz-v2d-restored.sql';
    const dump = execFileSync(dumpBin, [
      '-h', pgHost, '-p', port, '-U', 'pegazuz', '-d', database,
      '--schema=calibration_v2', '--no-owner', '--no-privileges',
    ]);
    writeFileSync(dumpPath, dump);
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { readFileSync, writeFileSync } from 'node:fs';
      import { generateKeyPairSync } from 'node:crypto';
      import { sealDump, openDump } from './scripts/staging-backup-envelope.mjs';
      const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const sealed = sealDump(readFileSync('/tmp/pegazuz-v2d-dump.sql'), publicKey.export({ type: 'spki', format: 'pem' }));
      writeFileSync('/tmp/pegazuz-v2d-dump.pgz2', sealed);
      writeFileSync('/tmp/pegazuz-v2d-restored.sql', openDump(sealed, privateKey.export({ type: 'pkcs8', format: 'pem' })));
      console.log(JSON.stringify({ outer: sealed.subarray(0, 4).toString(), bytes: sealed.length }));
    `], { encoding: 'utf8' });
    const sealed = readFileSync(sealedPath);
    expect(sealed.subarray(0, 4).toString()).toBe('PGZ2');
    expect(readFileSync(plainPath).equals(dump)).toBe(true);
    execFileSync(psqlBin, ['-h', pgHost, '-p', port, '-U', 'pegazuz', '-d', 'pegazuz_v2c_restore', '-c', 'DROP SCHEMA IF EXISTS calibration_v2 CASCADE']);
    execFileSync(psqlBin, ['-h', pgHost, '-p', port, '-U', 'pegazuz', '-d', 'pegazuz_v2c_restore', '-v', 'ON_ERROR_STOP=1', '-f', plainPath]);
    const check = new Client({ host: pgHost, port: Number(port), user: 'pegazuz', database: 'pegazuz_v2c_restore' });
    await check.connect();
    try {
      const sourceCases = await admin.query(`SELECT count(*)::int AS n FROM calibration_v2.v2_case`);
      const restoredCases = await check.query(`SELECT count(*)::int AS n FROM calibration_v2.v2_case`);
      const sourceHeritage = await admin.query(`SELECT count(*)::int AS n FROM calibration_v2.v2_heritage_identity`);
      const restoredHeritage = await check.query(`SELECT count(*)::int AS n FROM calibration_v2.v2_heritage_identity`);
      const heritageTable = await check.query(`SELECT to_regclass('calibration.source_document') AS name`);
      expect(restoredCases.rows[0].n).toBe(sourceCases.rows[0].n);
      expect(restoredHeritage.rows[0].n).toBe(sourceHeritage.rows[0].n);
      expect(heritageTable.rows[0].name).toBeNull();
      const outbox = await check.query(`SELECT status FROM calibration_v2.v2_outbox LIMIT 1`);
      expect(String(outbox.rows[0]?.status ?? '')).not.toBe('PGZ2');
    } finally {
      await check.end();
    }
  });
});
