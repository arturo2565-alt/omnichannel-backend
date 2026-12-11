import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isLocalDatabaseUrl } from '../../config/db-synchronize';
import { STAGING_MIGRATION_FILES } from '../../config/staging-bootstrap';

/**
 * Esquema relacional de calibración. El Centro sigue respondiendo desde GitHub.
 * La lectura postgres solo se configura en staging. Servirla exige la cobertura certificada.
 * La escritura dual queda rechazada.
 */

export const SYNTHETIC_SUBJECT_MIN = 800_000;
export const SYNTHETIC_SUBJECT_MAX = 899_999;

export const CALIBRATION_SCHEMA_FILE = '001_calibration_schema.sql';
export const CALIBRATION_RECORD_CLASS_FILE = '002_calibration_record_class.sql';

export type SqlRunner = {
  query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T>;
};

export type CalibrationChannel = 'af' | 'rq' | 'cq';
export type ImportOutcome = 'created' | 'already_present' | 'conflict';

export type AnnotationKind = 'severity' | 'viability' | 'color' | 'intervention' | 'internal_damage' | 'paint_scope';

export type CalibrationSnapshot = {
  subjectId: string;
  channel: CalibrationChannel;
  corpus: 'synthetic';
  sourceCaseKey: string;
  original: Record<string, unknown>;
  make: string | null;
  model: string | null;
  year: number | null;
  archiveStatus: 'not_provided' | 'pending_private_archive' | 'archived_private';
  integrity: 'complete' | 'incomplete';
  quotedTotalMxn: number | null;
  recordedAt: string;
  lines: Array<{
    lineId: string;
    part: string;
    treatment: string | null;
    priceMxn: number;
    provenance: 'human_quote' | 'catalog_inference';
  }>;
  photos: Array<{
    photoId: string;
    sha256: string;
    storageStatus: 'pending' | 'verified' | 'orphan';
    assetPublicId: string | null;
  }>;
  annotations: Array<{
    kind: AnnotationKind;
    key: string;
    body: Record<string, unknown>;
    state: 'proposed' | 'recorded' | 'conflict' | 'pending';
    recordedAt?: string;
  }>;
  approvals?: Array<{
    kind: AnnotationKind;
    decision: 'validated' | 'retained' | 'conflict';
    actorKey: string | null;
    recordedAt: string;
  }>;
};

export type CalibrationStores = {
  read: 'github' | 'shadow' | 'postgres';
  write: 'github' | 'postgres';
};

function readSchema(name: string): string {
  return readFileSync(join(__dirname, name), 'utf8');
}

export function calibrationSchemaIsOutsideCrmMigrations(): boolean {
  return !STAGING_MIGRATION_FILES.some((file) => file.includes('calibration'));
}

export function assertDisposableCalibrationDatabase(databaseUrl: string): void {
  if (!isLocalDatabaseUrl(databaseUrl)) {
    throw new Error('calibration relational: la base de prueba tiene que ser local.');
  }
}

export function resolveCalibrationStores(env: NodeJS.ProcessEnv): CalibrationStores {
  if (String(env.CALIBRATION_DUAL_WRITE ?? '').trim().toLowerCase() === 'yes') {
    throw new Error('calibration relational: la escritura dual no está autorizada.');
  }
  const readRaw = String(env.CALIBRATION_READ_STORE ?? 'github').trim().toLowerCase();
  const writeRaw = String(env.CALIBRATION_WRITE_STORE ?? 'github').trim().toLowerCase();
  if (readRaw !== 'github' && readRaw !== 'shadow' && readRaw !== 'postgres') {
    throw new Error('calibration relational: CALIBRATION_READ_STORE no es válido.');
  }
  if (writeRaw !== 'github' && writeRaw !== 'postgres') {
    throw new Error('calibration relational: CALIBRATION_WRITE_STORE no es válido.');
  }
  const staging = String(env.PEGAZUZ_ENV ?? '').trim().toLowerCase() === 'staging';
  if ((readRaw !== 'github' || writeRaw !== 'github') && !staging) {
    throw new Error('calibration relational: PostgreSQL solo se evalúa en staging.');
  }
  if (readRaw === 'postgres' && writeRaw !== 'github') {
    throw new Error('calibration relational: la lectura PostgreSQL conserva la escritura en GitHub.');
  }
  if (writeRaw === 'postgres' && String(env.CALIBRATION_PG_WRITE ?? '').trim().toLowerCase() !== 'yes') {
    throw new Error('calibration relational: la escritura exige CALIBRATION_PG_WRITE=yes.');
  }
  return { read: readRaw, write: writeRaw };
}

export type CalibrationAudience = 'human' | 'synthetic';

export async function applyCalibrationSchema(db: SqlRunner): Promise<void> {
  await db.query(readSchema(CALIBRATION_SCHEMA_FILE));
  await db.query(readSchema(CALIBRATION_RECORD_CLASS_FILE));
}

export function operationalCalibrationRollback(): { read: 'github'; write: 'github'; dropSchema: false } {
  return { read: 'github', write: 'github', dropSchema: false };
}

export function planCalibrationSync(): {
  authority: 'github';
  direction: 'github_to_postgres';
  dualWrite: false;
  transaction: 'one_document';
  idempotency: 'source_case_key_and_sha256';
  humanImport: false;
  responseStore: 'github';
} {
  return {
    authority: 'github',
    direction: 'github_to_postgres',
    dualWrite: false,
    transaction: 'one_document',
    idempotency: 'source_case_key_and_sha256',
    humanImport: false,
    responseStore: 'github',
  };
}

export function planHumanCopy(): {
  execute: false;
  source: 'github-readonly';
  writesGithub: false;
  identity: 'source_case_key_and_sha256';
  keeps: ['original_json', 'document_sha256', 'source_case_key', 'provenance', 'photographs', 'annotations'];
  recordClass: 'human_verified';
  responseStore: 'github';
} {
  return {
    execute: false,
    source: 'github-readonly',
    writesGithub: false,
    identity: 'source_case_key_and_sha256',
    keeps: ['original_json', 'document_sha256', 'source_case_key', 'provenance', 'photographs', 'annotations'],
    recordClass: 'human_verified',
    responseStore: 'github',
  };
}

export function calibrationChangeAuthorizations(): {
  copy: {
    flag: 'CALIBRATION_PG_HUMAN_COPY';
    confirmation: 'github-readonly';
    granted: false;
    changesReader: false;
    changesWriter: false;
  };
  reader: { flag: 'CALIBRATION_READ_STORE'; granted: false; requires: 'shadow_match_after_authorized_human_copy' };
  writer: { flag: 'CALIBRATION_PG_WRITE'; granted: false; requires: 'separate_authorization' };
} {
  return {
    copy: {
      flag: 'CALIBRATION_PG_HUMAN_COPY',
      confirmation: 'github-readonly',
      granted: false,
      changesReader: false,
      changesWriter: false,
    },
    reader: { flag: 'CALIBRATION_READ_STORE', granted: false, requires: 'shadow_match_after_authorized_human_copy' },
    writer: { flag: 'CALIBRATION_PG_WRITE', granted: false, requires: 'separate_authorization' },
  };
}

export { executeHumanCopy, humanCopyIsOpen, humanCopyProcedure, preflightHumanCopy } from './calibration-human-copy';

export async function rehearseCalibrationCopy(
  archive: { read(path: string): Promise<string | null> },
  db: SqlRunner,
): Promise<{ imported: string[]; githubWrites: 0 }> {
  const guarded = {
    async read(path: string) {
      return archive.read(path);
    },
  };
  const indexText = await guarded.read('data/index.json');
  const cases = indexText ? (JSON.parse(indexText) as { cases?: Record<string, string> }).cases : null;
  const ids = Object.keys(cases ?? {});
  if (ids.length === 0 || ids.some((id) => !syntheticSubjectId(id))) {
    throw new Error('calibration relational: la copia humana no está autorizada.');
  }
  for (const subjectId of ids) {
    const casePath = cases?.[subjectId];
    const caseText = casePath ? await guarded.read(casePath) : null;
    const manifestText = await guarded.read(`data/photos/${subjectId}/IMG-000001.json`);
    const noteText = await guarded.read(`data/annotations/severity/visual/${subjectId}/index.json`);
    const approvalText = await guarded.read(`data/approvals/${subjectId}.json`);
    if (!caseText || !manifestText || !noteText || !approvalText) {
      throw new Error('calibration relational: el ensayo no tiene el expediente completo.');
    }
    const record = JSON.parse(caseText) as {
      source?: { source_case_key?: string };
      vehicle?: { make?: string; model?: string; year?: number };
      line_items?: Array<{ line_id: string; part: string; treatment: string | null; price_mxn: number; validation?: string }>;
      photo_archive_status?: CalibrationSnapshot['archiveStatus'];
      updated_at?: string;
    };
    const manifest = JSON.parse(manifestText) as { sha256?: string; asset_public_id?: string };
    const note = JSON.parse(noteText) as { level?: string };
    const approval = JSON.parse(approvalText) as { decision?: 'validated' | 'retained' | 'conflict'; actor_key?: string; recorded_at?: string };
    const lines = record.line_items ?? [];
    const recordedAt = record.updated_at ?? new Date(0).toISOString();
    const sourceCaseKey = String(record.source?.source_case_key ?? '');
    if (!sourceCaseKey.startsWith('synthetic:')) {
      throw new Error('calibration relational: la copia humana no está autorizada.');
    }
    const original = JSON.parse(caseText) as Record<string, unknown>;
    await importCalibrationSnapshot(db, {
      subjectId,
      channel: 'af',
      corpus: 'synthetic',
      sourceCaseKey,
      original,
      make: record.vehicle?.make ?? null,
      model: record.vehicle?.model ?? null,
      year: record.vehicle?.year ?? null,
      archiveStatus: record.photo_archive_status ?? 'not_provided',
      integrity: 'complete',
      quotedTotalMxn: lines.reduce((sum, line) => sum + line.price_mxn, 0),
      recordedAt,
      lines: lines.map((line) => ({
        lineId: line.line_id,
        part: line.part,
        treatment: line.treatment,
        priceMxn: line.price_mxn,
        provenance: line.validation === 'human_confirmed' ? 'human_quote' : 'catalog_inference',
      })),
      photos: [{
        photoId: 'IMG-000001',
        sha256: String(manifest.sha256 ?? ''),
        storageStatus: 'verified',
        assetPublicId: manifest.asset_public_id ?? null,
      }],
      annotations: [{
        kind: 'severity',
        key: 'zona-1',
        body: { level: note.level ?? 'unknown' },
        state: 'recorded',
        recordedAt,
      }],
      approvals: [{
        kind: 'severity',
        decision: approval.decision ?? 'retained',
        actorKey: approval.actor_key ?? null,
        recordedAt: approval.recorded_at ?? recordedAt,
      }],
    });
  }
  return { imported: ids, githubWrites: 0 };
}

/**
 * Eliminar el esquema es una operación destructiva aparte.
 * Exige la confirmación explícita y cero documentos humanos.
 */
export async function dropCalibrationSchema(db: SqlRunner, env: NodeJS.ProcessEnv): Promise<void> {
  if (String(env.CALIBRATION_SCHEMA_DROP ?? '').trim().toLowerCase() !== 'yes') {
    throw new Error('calibration relational: eliminar el esquema no es el rollback ordinario.');
  }
  if (String(env.CALIBRATION_SCHEMA_DROP_CONFIRMED ?? '').trim().toLowerCase() !== 'synthetic-only') {
    throw new Error('calibration relational: falta la confirmación de que solo hay sintéticos.');
  }
  const rows = await db.query<Array<{ human: string }>>(
    `SELECT count(*) FILTER (WHERE corpus = 'human') AS human FROM calibration.source_document`,
  );
  if (Number(rows[0]?.human ?? 0) > 0) {
    throw new Error('calibration relational: el esquema contiene documentos humanos.');
  }
  const downSql = readSchema('001_calibration_schema_down.sql');
  await db.query(
    `SELECT set_config('calibration.allow_schema_drop', 'yes', false);\n${downSql}\nSELECT set_config('calibration.allow_schema_drop', '', false);`,
  );
}

export function assertCalibrationSqlIsolated(sql: string): void {
  const text = String(sql ?? '');
  if (!text.includes('CREATE SCHEMA IF NOT EXISTS calibration') || !text.includes('reject_source_rewrite')) {
    throw new Error('calibration migrate ERROR: el SQL no es el esquema calibration.');
  }
  if (
    /\bpublic\./i.test(text)
    || /\bCREATE\s+ROLE\b/i.test(text)
    || /\bALTER\s+ROLE\b/i.test(text)
    || /\bDROP\s+SCHEMA\b/i.test(text)
    || /\bDROP\s+TABLE\b/i.test(text)
    || /\bDELETE\s+FROM\b/i.test(text)
    || /\bTRUNCATE\b/i.test(text)
    || /appointment|talleres|price_matrix/i.test(text)
    || /GRANT\s+ALL/i.test(text)
  ) {
    throw new Error('calibration migrate ERROR: el SQL no puede tocar el CRM ni crear roles.');
  }
}

export function assertPrivateCalibrationTarget(env: NodeJS.ProcessEnv, databaseUrl: string): void {
  if (String(env.CALIBRATION_PG_MIGRATE ?? '').trim().toLowerCase() !== 'yes') {
    throw new Error('calibration migrate ERROR: falta CALIBRATION_PG_MIGRATE=yes.');
  }
  if (String(env.DB_SYNCHRONIZE ?? '').trim().toLowerCase() !== 'false') {
    throw new Error('calibration migrate ERROR: DB_SYNCHRONIZE tiene que ser false.');
  }
  if (String(env.PEGAZUZ_ENV ?? '').trim().toLowerCase() !== 'staging') {
    throw new Error('calibration migrate ERROR: PEGAZUZ_ENV tiene que ser staging.');
  }
  if (String(env.CRM_PRODUCTION_MIGRATE ?? '').trim()) {
    throw new Error('calibration migrate ERROR: este comando no acepta la confirmación de producción.');
  }
  if (String(env.CRM_MIGRATE_TARGET ?? '').trim().toLowerCase() !== 'staging') {
    throw new Error('calibration migrate ERROR: el destino tiene que ser staging.');
  }
  if (String(env.CRM_STAGING_MIGRATE ?? '').trim().toLowerCase() !== 'yes') {
    throw new Error('calibration migrate ERROR: falta CRM_STAGING_MIGRATE=yes.');
  }
  const service = String(env.RAILWAY_SERVICE_NAME ?? '').trim();
  const environment = String(env.RAILWAY_ENVIRONMENT_NAME ?? '').trim();
  if (service === 'omnichannel-backend' || environment === 'production') {
    throw new Error('calibration migrate ERROR: el contenedor es de producción.');
  }
  if (service && service !== 'pegazuz-backend-staging') {
    throw new Error('calibration migrate ERROR: el contenedor no es pegazuz-backend-staging.');
  }
  if (environment && environment !== 'staging') {
    throw new Error('calibration migrate ERROR: el contenedor no es el entorno staging.');
  }
  const host = postgresHost(databaseUrl);
  const pinned = String(env.STAGING_DB_HOST ?? '').trim().toLowerCase();
  if (
    !host
    || !pinned
    || !host.endsWith('.railway.internal')
    || !pinned.endsWith('.railway.internal')
    || host !== pinned
    || host.includes('production')
    || host.includes('rlwy.net')
    || pinned.includes('production')
  ) {
    throw new Error('calibration migrate ERROR: la conexión tiene que ser la red privada de staging.');
  }
}

export function documentSha256(original: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalJson(original)).digest('hex');
}

export async function importCalibrationSnapshot(
  db: SqlRunner,
  snapshot: CalibrationSnapshot,
): Promise<ImportOutcome> {
  assertSyntheticSnapshot(snapshot);
  const sha = documentSha256(snapshot.original);
  const existing = await db.query<Array<{ document_sha256: string }>>(
    `SELECT document_sha256 FROM calibration.source_document WHERE source_case_key = $1`,
    [snapshot.sourceCaseKey],
  );
  const prior = existing[0];
  if (prior) return prior.document_sha256 === sha ? 'already_present' : 'conflict';
    await db.query(
      `INSERT INTO calibration.source_document
        (subject_id, channel, corpus, record_class, source_case_key, document_sha256, original_json, recorded_at)
       VALUES ($1, $2, 'synthetic', 'synthetic', $3, $4, $5::jsonb, $6)`,
      [snapshot.subjectId, snapshot.channel, snapshot.sourceCaseKey, sha, JSON.stringify(snapshot.original), snapshot.recordedAt],
    );
    await db.query(
      `INSERT INTO calibration.subject
        (subject_id, channel, make, model, year, archive_status, integrity, quoted_total_mxn, photo_count, line_count, recorded_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        snapshot.subjectId,
        snapshot.channel,
        snapshot.make,
        snapshot.model,
        snapshot.year,
        snapshot.archiveStatus,
        snapshot.integrity,
        snapshot.quotedTotalMxn,
        snapshot.photos.filter((photo) => photo.storageStatus === 'verified').length,
        snapshot.lines.length,
        snapshot.recordedAt,
      ],
    );
    for (const line of snapshot.lines) {
      await db.query(
        `INSERT INTO calibration.line_item
          (subject_id, line_id, part, treatment, price_mxn, provenance)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [snapshot.subjectId, line.lineId, line.part, line.treatment, line.priceMxn, line.provenance],
      );
    }
    for (const photo of snapshot.photos) {
      await db.query(
        `INSERT INTO calibration.photograph
          (subject_id, photo_id, content_sha256, storage_status, asset_public_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [snapshot.subjectId, photo.photoId, photo.sha256, photo.storageStatus, photo.assetPublicId],
      );
    }
    for (const note of snapshot.annotations) {
      await recordAnnotation(db, {
        subjectId: snapshot.subjectId,
        kind: note.kind,
        key: note.key,
        body: note.body,
        state: note.state,
        recordedAt: note.recordedAt ?? snapshot.recordedAt,
      });
    }
    for (const approval of snapshot.approvals ?? []) {
      await db.query(
        `INSERT INTO calibration.approval (subject_id, kind, decision, actor_key, recorded_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [snapshot.subjectId, approval.kind, approval.decision, approval.actorKey, approval.recordedAt],
      );
    }
  return 'created';
}

export async function removeSyntheticSubject(db: SqlRunner, subjectId: string): Promise<void> {
  const match = /^[A-Z]{2}-(\d{6})$/.exec(subjectId);
  const number = Number(match?.[1] ?? 0);
  if (number < SYNTHETIC_SUBJECT_MIN || number > SYNTHETIC_SUBJECT_MAX) {
    throw new Error('calibration relational: solo se retira un expediente de la banda sintética.');
  }
  await db.query(`SELECT set_config('calibration.purge_synthetic', 'yes', true)`);
  const removed = await db.query<Array<{ subject_id: string }>>(
    `DELETE FROM calibration.source_document
      WHERE subject_id = $1 AND corpus = 'synthetic'
      RETURNING subject_id`,
    [subjectId],
  );
  if (!removed[0]) {
    throw new Error('calibration relational: el expediente sintético no está.');
  }
}

export async function recordAnnotation(
  db: SqlRunner,
  input: {
    subjectId: string;
    kind: AnnotationKind;
    key: string;
    body: Record<string, unknown>;
    state: 'proposed' | 'recorded' | 'conflict' | 'pending';
    recordedAt: string;
  },
): Promise<void> {
  await db.query(
    `INSERT INTO calibration.annotation_event
      (subject_id, kind, annotation_key, body, state, recorded_at)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
    [input.subjectId, input.kind, input.key, JSON.stringify(input.body), input.state, input.recordedAt],
  );
  await db.query(
    `INSERT INTO calibration.annotation (subject_id, kind, annotation_key, body, state)
     VALUES ($1, $2, $3, $4::jsonb, $5)
     ON CONFLICT (subject_id, kind, annotation_key)
     DO UPDATE SET body = EXCLUDED.body, state = EXCLUDED.state`,
    [input.subjectId, input.kind, input.key, JSON.stringify(input.body), input.state],
  );
}

export async function verifyPhotograph(
  db: SqlRunner,
  subjectId: string,
  photoId: string,
  sha256: string,
  assetPublicId: string,
): Promise<'verified' | 'already_verified' | 'checksum_mismatch'> {
  const rows = await db.query<Array<{ content_sha256: string; storage_status: string }>>(
    `SELECT content_sha256, storage_status FROM calibration.photograph WHERE subject_id = $1 AND photo_id = $2`,
    [subjectId, photoId],
  );
  const photo = rows[0];
  if (!photo) return 'checksum_mismatch';
  if (photo.content_sha256 !== sha256) return 'checksum_mismatch';
  if (photo.storage_status === 'verified') return 'already_verified';
  await db.query(
    `UPDATE calibration.photograph
        SET storage_status = 'verified', asset_public_id = $3, asset_version = 1
      WHERE subject_id = $1 AND photo_id = $2 AND content_sha256 = $4`,
    [subjectId, photoId, assetPublicId, sha256],
  );
  return 'verified';
}

export async function readRelationalSummary(
  db: SqlRunner,
  audience: CalibrationAudience = 'human',
): Promise<{
  caseCount: number;
  photoCount: number;
  pendingCount: number;
}> {
  const rows = await db.query<Array<{ cases: string; photos: string; pending: string }>>(
    `SELECT
       count(*) FILTER (WHERE s.channel = 'af') AS cases,
       coalesce(sum(s.photo_count), 0) AS photos,
       count(*) FILTER (WHERE s.archive_status = 'pending_private_archive') AS pending
     FROM calibration.subject s
     JOIN calibration.source_document d ON d.subject_id = s.subject_id
    WHERE ($1 = 'human' AND d.record_class = 'human_verified')
       OR ($1 = 'synthetic' AND d.record_class = 'synthetic')`,
    [audience],
  );
  const row = rows[0];
  return {
    caseCount: Number(row?.cases ?? 0),
    photoCount: Number(row?.photos ?? 0),
    pendingCount: Number(row?.pending ?? 0),
  };
}

export async function readRelationalPage(
  db: SqlRunner,
  input: { limit: number; cursor?: string | null; q?: string | null; audience?: CalibrationAudience },
): Promise<{ ids: string[]; nextCursor: string | null }> {
  const limit = input.limit;
  const audience = input.audience ?? 'human';
  const q = (input.q?.trim().toLowerCase() ?? '').replace(/[%_]/g, '');
  const cursor = splitCursor(input.cursor);
  const rows = await db.query<Array<{ subject_id: string; recorded_at: Date | string }>>(
    `SELECT s.subject_id, s.recorded_at
       FROM calibration.subject s
       JOIN calibration.source_document d ON d.subject_id = s.subject_id
      WHERE (($6 = 'human' AND d.record_class = 'human_verified')
          OR ($6 = 'synthetic' AND d.record_class = 'synthetic'))
        AND ($1::timestamptz IS NULL OR (s.recorded_at, s.subject_id) < ($1::timestamptz, $2))
        AND ($3 = '' OR lower(coalesce(s.make, '')) LIKE $4
             OR lower(coalesce(s.model, '')) LIKE $4
             OR lower(s.subject_id) LIKE $4
             OR EXISTS (
               SELECT 1 FROM calibration.line_item l
                WHERE l.subject_id = s.subject_id AND lower(l.part) LIKE $4
             ))
      ORDER BY s.recorded_at DESC, s.subject_id DESC
      LIMIT $5`,
    [cursor.at, cursor.id, q, q ? `%${q}%` : '', limit + 1, audience],
  );
  const page = rows.slice(0, limit);
  const next = rows.length > limit ? page[page.length - 1] : null;
  return {
    ids: page.map((row) => row.subject_id),
    nextCursor: next ? `${stamp(next.recorded_at)}|${next.subject_id}` : null,
  };
}

export async function readRelationalDetail(
  db: SqlRunner,
  subjectId: string,
  audience: CalibrationAudience = 'human',
): Promise<{
  subjectId: string;
  sha256: string;
  sourceCaseKey: string;
  lines: number;
  photos: number;
  annotations: number;
} | null> {
  const rows = await db.query<Array<{
    subject_id: string;
    document_sha256: string;
    source_case_key: string;
    lines: string;
    photos: string;
    annotations: string;
  }>>(
    `SELECT d.subject_id, d.document_sha256, d.source_case_key,
            (SELECT count(*) FROM calibration.line_item l WHERE l.subject_id = d.subject_id) AS lines,
            (SELECT count(*) FROM calibration.photograph p WHERE p.subject_id = d.subject_id) AS photos,
            (SELECT count(*) FROM calibration.annotation a WHERE a.subject_id = d.subject_id) AS annotations
       FROM calibration.source_document d
      WHERE d.subject_id = $1
        AND (($2 = 'human' AND d.record_class = 'human_verified')
          OR ($2 = 'synthetic' AND d.record_class = 'synthetic'))`,
    [subjectId, audience],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    subjectId: row.subject_id,
    sha256: row.document_sha256,
    sourceCaseKey: row.source_case_key,
    lines: Number(row.lines),
    photos: Number(row.photos),
    annotations: Number(row.annotations),
  };
}

export async function findApprovedAnnotations(
  db: SqlRunner,
  input: { subjectId: string; kind: AnnotationKind },
): Promise<Array<{ key: string; classification: string }>> {
  const rows = await db.query<Array<{ annotation_key: string; body: Record<string, unknown> | string }>>(
    `SELECT annotation_key, body
       FROM calibration.annotation
      WHERE subject_id = $1
        AND kind = $2
        AND state = 'recorded'
      ORDER BY annotation_key`,
    [input.subjectId, input.kind],
  );
  const approved: Array<{ key: string; classification: string }> = [];
  for (const row of rows) {
    const body = typeof row.body === 'string' ? JSON.parse(row.body) as Record<string, unknown> : row.body;
    const classification = approvedClassification(body);
    if (classification) approved.push({ key: row.annotation_key, classification });
  }
  return approved;
}

function approvedClassification(body: Record<string, unknown> | null): string | null {
  if (!body || typeof body !== 'object') return null;
  if (body.status === 'unknown' || body.viability === 'unknown' || body.provenance === 'unknown') return null;
  if (typeof body.viability === 'string') return body.viability;
  if (body.authorization === 'authenticated_owner') return 'authenticated_owner';
  if (body.authorization === 'authorized_intake') return 'authorized_intake';
  if (body.status === 'validated' || body.status === 'retained') return String(body.status);
  return null;
}

export async function findComparableLines(
  db: SqlRunner,
  input: { model: string; part: string; treatment: string },
): Promise<Array<{ subjectId: string; priceMxn: number; provenance: string }>> {
  const rows = await db.query<Array<{ subject_id: string; price_mxn: number; provenance: string }>>(
    `SELECT s.subject_id, l.price_mxn, l.provenance
       FROM calibration.subject s
       JOIN calibration.source_document d ON d.subject_id = s.subject_id
       JOIN calibration.line_item l ON l.subject_id = s.subject_id
      WHERE lower(s.model) = lower($1)
        AND lower(l.part) = lower($2)
        AND l.treatment = $3
        AND s.integrity = 'complete'
        AND l.provenance = 'human_quote'
        AND d.record_class = 'human_verified'
      ORDER BY s.recorded_at DESC
      LIMIT 20`,
    [input.model, input.part, input.treatment],
  );
  return rows.map((row) => ({
    subjectId: row.subject_id,
    priceMxn: Number(row.price_mxn),
    provenance: row.provenance,
  }));
}

function syntheticSubjectId(subjectId: string): boolean {
  const match = /^(AF|RQ|CQ)-(\d{6})$/.exec(subjectId);
  const number = Number(match?.[2] ?? 0);
  return Boolean(match) && number >= SYNTHETIC_SUBJECT_MIN && number <= SYNTHETIC_SUBJECT_MAX;
}

function assertSyntheticSnapshot(snapshot: CalibrationSnapshot): void {
  if (snapshot.corpus !== 'synthetic') {
    throw new Error('calibration relational: los expedientes humanos no se importan.');
  }
  const channel = snapshot.subjectId.slice(0, 2).toLowerCase();
  if (!syntheticSubjectId(snapshot.subjectId) || channel !== snapshot.channel) {
    throw new Error('calibration relational: el sintético tiene que usar la banda 800000.');
  }
  if (!snapshot.sourceCaseKey.startsWith('synthetic:')) {
    throw new Error('calibration relational: la clave sintética tiene que declarar su procedencia.');
  }
  if (snapshot.integrity === 'complete' && snapshot.quotedTotalMxn != null) {
    const sum = snapshot.lines.reduce((total, line) => total + line.priceMxn, 0);
    if (sum !== snapshot.quotedTotalMxn) {
      throw new Error('calibration relational: el total declarado no cuadra con las partidas.');
    }
  }
  if (snapshot.lines.some((line) => !Number.isInteger(line.priceMxn) || line.priceMxn < 0)) {
    throw new Error('calibration relational: el precio tiene que ser un entero positivo.');
  }
}

function postgresHost(databaseUrl: string): string {
  const normalized = String(databaseUrl ?? '').trim().replace(/^postgres(ql)?:\/\//i, 'http://');
  try {
    return new URL(normalized).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function splitCursor(cursor: string | null | undefined): { at: string | null; id: string | null } {
  const value = cursor?.trim() ?? '';
  if (!value) return { at: null, id: null };
  const split = value.lastIndexOf('|');
  if (split <= 0) return { at: null, id: null };
  return { at: value.slice(0, split), id: value.slice(split + 1) };
}

function stamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
