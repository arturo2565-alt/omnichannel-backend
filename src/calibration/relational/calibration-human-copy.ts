import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AnnotationKind, ImportOutcome, SqlRunner } from './calibration-relational';

/**
 * Copia GitHub → PostgreSQL. GitHub solo se lee.
 * La función no cambia el lector ni el escritor.
 * Sin la confirmación explícita no importa expedientes.
 */

const CONFIRMATION = 'github-readonly';
const SHA = /^[0-9a-f]{40}$/;
const SUBJECT = /^(AF|RQ|CQ)-(\d{6})$/;
const HEX64 = /^[a-f0-9]{64}$/;
const SYNTHETIC_MIN = 800_000;
const SYNTHETIC_MAX = 899_999;

export type HumanCopySource = {
  read(path: string): Promise<string | null>;
  revision(): Promise<string>;
};

export type HumanCopyPreflight = {
  execute: false;
  revision: string;
  cases: { af: number; rq: number; cq: number };
  annotations: number;
  photographs: number;
  expectedPhotographs: number;
  postgresHuman: number;
  incomplete: string[];
  gapCounts: Record<string, number>;
  conflicts: string[];
  excludedSynthetic: string[];
  operations: { transactions: number; reads: number };
  interrupt: string;
  resume: string;
};

export type HumanCopyReceipt = {
  executed: true;
  equivalent: false;
  copyComplete: boolean;
  revision: string;
  endRevision: string;
  drift: boolean;
  arrived: string[];
  created: string[];
  alreadyPresent: string[];
  conflicts: string[];
  incomplete: string[];
  excludedSynthetic: string[];
  githubWrites: 0;
  readStore: 'github';
  writeStore: 'github';
};

type PreparedDocument = {
  subjectId: string;
  channel: 'af' | 'rq' | 'cq';
  sourceCaseKey: string;
  raw: string;
  sha256: string;
  original: Record<string, unknown>;
  make: string | null;
  model: string | null;
  year: number | null;
  archiveStatus: 'not_provided' | 'pending_private_archive' | 'archived_private';
  integrity: 'complete' | 'incomplete';
  quotedTotalMxn: number | null;
  recordedAt: string;
  lines: Array<{ lineId: string; part: string; treatment: string | null; priceMxn: number; provenance: 'human_quote' }>;
  photos: Array<{ photoId: string; sha256: string; storageStatus: 'verified' | 'pending'; assetPublicId: string | null }>;
  annotations: Array<{ kind: AnnotationKind; key: string; body: Record<string, unknown>; state: 'proposed' | 'recorded' | 'conflict' | 'pending'; recordedAt: string }>;
  approvals: Array<{ kind: AnnotationKind; decision: 'validated' | 'retained' | 'conflict'; actorKey: string | null; recordedAt: string }>;
  gaps: string[];
};

export function humanCopyProcedure(): {
  source: 'github-readonly';
  destination: 'postgresql-staging';
  transaction: 'one_document';
  idempotency: 'source_case_key_and_sha256';
  interrupt: string;
  resume: string;
  changesReader: false;
  changesWriter: false;
} {
  return {
    source: 'github-readonly',
    destination: 'postgresql-staging',
    transaction: 'one_document',
    idempotency: 'source_case_key_and_sha256',
    interrupt: 'Detener entre documentos. Lo ya confirmado permanece. Los sintéticos no se borran.',
    resume: 'Volver a llamar la copia con la misma revisión. Una clave con el mismo SHA-256 no se duplica.',
    changesReader: false,
    changesWriter: false,
  };
}

export function humanCopyIsOpen(env: NodeJS.ProcessEnv): boolean {
  const value = (name: string) => String(env[name] ?? '').trim().toLowerCase();
  const read = value('CALIBRATION_READ_STORE');
  const write = value('CALIBRATION_WRITE_STORE');
  return value('PEGAZUZ_ENV') === 'staging'
    && value('CALIBRATION_PG_HUMAN_COPY') === 'yes'
    && value('CALIBRATION_HUMAN_COPY_CONFIRMED') === CONFIRMATION
    && value('DB_SYNCHRONIZE') === 'false'
    && (read === '' || read === 'github')
    && (write === '' || write === 'github')
    && value('CALIBRATION_DUAL_WRITE') !== 'yes'
    && value('CALIBRATION_PG_WRITE') !== 'yes'
    && value('RAILWAY_ENVIRONMENT_NAME') !== 'production'
    && value('RAILWAY_SERVICE_NAME') !== 'omnichannel-backend'
    && value('CRM_PRODUCTION_MIGRATE') === '';
}

export function executeHumanCopy(
  env: NodeJS.ProcessEnv = {},
  source?: HumanCopySource,
  db?: SqlRunner,
): Promise<HumanCopyReceipt> {
  if (!humanCopyIsOpen(env) || source == null || db == null) {
    throw new Error('calibration relational: la copia humana no está autorizada.');
  }
  return performHumanCopy(guardSource(source), db);
}

export async function preflightHumanCopy(source: HumanCopySource, db: SqlRunner): Promise<HumanCopyPreflight> {
  const guarded = guardSource(source);
  let reads = 0;
  const counting: HumanCopySource = {
    read: async (path) => {
      reads += 1;
      return guarded.read(path);
    },
    revision: async () => {
      reads += 1;
      return guarded.revision();
    },
  };
  const revision = await captureRevision(counting);
  const ids = await listSubjects(counting);
  const humans = await db.query<Array<{ n: string }>>(
    `SELECT count(*)::text AS n FROM calibration.source_document WHERE record_class = 'human_verified'`,
  );
  const stored = await db.query<Array<{ source_case_key: string; document_sha256: string }>>(
    `SELECT source_case_key, document_sha256 FROM calibration.source_document WHERE corpus = 'human'`,
  );
  const byKey = new Map(stored.map((row) => [row.source_case_key, row.document_sha256]));
  const cases = { af: 0, rq: 0, cq: 0 };
  let annotations = 0;
  let photographs = 0;
  let expectedPhotographs = 0;
  const incomplete: string[] = [];
  const gapCounts: Record<string, number> = {};
  const conflicts: string[] = [];
  const excludedSynthetic: string[] = [];
  for (const subjectId of ids) {
    if (syntheticSubject(subjectId)) {
      excludedSynthetic.push(subjectId);
      continue;
    }
    cases[channelOf(subjectId)] += 1;
    const prepared = await prepareDocument(counting, subjectId);
    if (!prepared) {
      incomplete.push(subjectId);
      gapCounts.document = (gapCounts.document ?? 0) + 1;
      continue;
    }
    annotations += prepared.annotations.length;
    photographs += prepared.photos.length;
    expectedPhotographs += Array.isArray(prepared.original.photo_refs) ? prepared.original.photo_refs.length : 0;
    if (prepared.gaps.length > 0) {
      incomplete.push(subjectId);
      for (const gap of new Set(prepared.gaps)) gapCounts[gap] = (gapCounts[gap] ?? 0) + 1;
    }
    const prior = byKey.get(prepared.sourceCaseKey);
    if (prior && prior !== prepared.sha256) conflicts.push(subjectId);
  }
  const procedure = humanCopyProcedure();
  return {
    execute: false,
    revision,
    cases,
    annotations,
    photographs,
    expectedPhotographs,
    postgresHuman: Number(humans[0]?.n ?? 0),
    incomplete,
    gapCounts,
    conflicts,
    excludedSynthetic,
    operations: { transactions: ids.length - excludedSynthetic.length, reads: reads + 1 },
    interrupt: procedure.interrupt,
    resume: procedure.resume,
  };
}

async function performHumanCopy(source: HumanCopySource, db: SqlRunner): Promise<HumanCopyReceipt> {
  const revision = await captureRevision(source);
  const before = await listSubjects(source);
  const eligible = before.filter((id) => !syntheticSubject(id));
  await db.query(readFileSync(join(__dirname, '003_calibration_copy_batch.sql'), 'utf8'));
  await db.query(
    `INSERT INTO calibration.copy_batch (github_revision, started_at, document_count, status)
     VALUES ($1, now(), $2, 'running')
     ON CONFLICT (github_revision) DO UPDATE
       SET started_at = now(), document_count = EXCLUDED.document_count, status = 'running'`,
    [revision, eligible.length],
  );
  const created: string[] = [];
  const alreadyPresent: string[] = [];
  const conflicts: string[] = [];
  const incomplete: string[] = [];
  const excludedSynthetic = before.filter((id) => syntheticSubject(id));
  for (const subjectId of eligible) {
    const prepared = await prepareDocument(source, subjectId);
    if (!prepared) {
      incomplete.push(subjectId);
      continue;
    }
    if (prepared.gaps.length > 0) incomplete.push(subjectId);
    const outcome = await importHumanDocument(db, prepared);
    if (outcome === 'created') created.push(subjectId);
    else if (outcome === 'already_present') alreadyPresent.push(subjectId);
    else conflicts.push(subjectId);
  }
  const endRevision = await captureRevision(source);
  const after = await listSubjects(source);
  const started = new Set(before);
  const arrived = after.filter((id) => !started.has(id));
  const drift = endRevision !== revision || arrived.length > 0;
  await db.query(
    `UPDATE calibration.copy_batch SET status = $2 WHERE github_revision = $1`,
    [revision, drift ? 'drift' : 'stored'],
  );
  const copyComplete = !drift
    && incomplete.length === 0
    && conflicts.length === 0
    && excludedSynthetic.length === 0
    && eligible.length > 0
    && created.length + alreadyPresent.length === eligible.length;
  return {
    executed: true,
    equivalent: false,
    copyComplete,
    revision,
    endRevision,
    drift,
    arrived,
    created,
    alreadyPresent,
    conflicts,
    incomplete,
    excludedSynthetic,
    githubWrites: 0,
    readStore: 'github',
    writeStore: 'github',
  };
}

function guardSource(source: HumanCopySource): HumanCopySource {
  const record = source as HumanCopySource & { write?: unknown; photo?: unknown };
  if (typeof record.write === 'function' || typeof record.photo === 'function') {
    throw new Error('calibration relational: la fuente GitHub es de solo lectura.');
  }
  return {
    read: (path) => source.read(assertReadable(path)),
    revision: () => source.revision(),
  };
}

function assertReadable(path: string): string {
  if (path.includes('..') || path.startsWith('data/probes') || path.includes('/probes/')) {
    throw new Error('calibration relational: la fuente GitHub es de solo lectura.');
  }
  return path;
}

async function captureRevision(source: HumanCopySource): Promise<string> {
  const revision = (await source.revision()).trim().toLowerCase();
  if (!SHA.test(revision)) {
    throw new Error('calibration relational: la revisión de GitHub no está capturada.');
  }
  return revision;
}

async function listSubjects(source: HumanCopySource): Promise<string[]> {
  const ids = new Set<string>();
  const visual = jsonOf(await source.read('data/index.json'));
  const cases = objectOf(visual?.cases);
  for (const id of Object.keys(cases ?? {})) if (SUBJECT.test(id)) ids.add(id);
  collectQuotes(ids, jsonOf(await source.read('data/repairs/index.json')));
  collectQuotes(ids, jsonOf(await source.read('data/commercial/index.json')));
  return [...ids].sort();
}

function collectQuotes(ids: Set<string>, index: Record<string, unknown> | null): void {
  const opportunities = objectOf(index?.opportunities);
  for (const value of Object.values(opportunities ?? {})) {
    const quoteIds = objectOf(value)?.quote_ids;
    if (!Array.isArray(quoteIds)) continue;
    for (const id of quoteIds) if (typeof id === 'string' && SUBJECT.test(id)) ids.add(id);
  }
}

async function prepareDocument(source: HumanCopySource, subjectId: string): Promise<PreparedDocument | null> {
  const channel = channelOf(subjectId);
  const path = channel === 'af'
    ? `data/cases/${subjectId}.json`
    : channel === 'rq'
      ? `data/repairs/quotes/${subjectId}.json`
      : `data/commercial/quotes/${subjectId}.json`;
  const raw = await source.read(path);
  if (!raw) return null;
  const original = jsonOf(raw);
  if (!original) return null;
  const sourceCaseKey = readSourceKey(original);
  const gaps: string[] = [];
  if (!sourceCaseKey || sourceCaseKey.startsWith('synthetic:')) gaps.push('source_case_key');
  if (original.status !== 'human_verified') gaps.push('document');
  const recordedAt = typeof original.updated_at === 'string'
    ? original.updated_at
    : typeof original.recorded_at === 'string'
      ? original.recorded_at
      : typeof original.created_at === 'string'
        ? original.created_at
        : new Date(0).toISOString();
  const vehicle = objectOf(original.vehicle) ?? {};
  const lines = readLines(original, gaps);
  const photos = await readPhotos(source, subjectId, original, gaps);
  const { annotations, approvals } = await readAnnotations(source, subjectId, recordedAt, gaps);
  const declared = declaredTotal(original);
  const summed = lines.reduce((sum, line) => sum + line.priceMxn, 0);
  if (declared != null && declared !== summed) gaps.push('total');
  const archiveStatus = original.photo_archive_status === 'archived_private'
    || original.photo_archive_status === 'not_provided'
    || original.photo_archive_status === 'pending_private_archive'
    ? original.photo_archive_status
    : 'pending_private_archive';
  return {
    subjectId,
    channel,
    sourceCaseKey: sourceCaseKey || `missing:${subjectId}`,
    raw,
    sha256: createHash('sha256').update(raw).digest('hex'),
    original,
    make: typeof vehicle.make === 'string' ? vehicle.make : null,
    model: typeof vehicle.model === 'string' ? vehicle.model : null,
    year: Number.isInteger(vehicle.year) ? Number(vehicle.year) : null,
    archiveStatus,
    integrity: gaps.length === 0 ? 'complete' : 'incomplete',
    quotedTotalMxn: declared ?? (lines.length > 0 ? summed : null),
    recordedAt,
    lines,
    photos,
    annotations,
    approvals,
    gaps,
  };
}

function readLines(original: Record<string, unknown>, gaps: string[]): PreparedDocument['lines'] {
  const rawLines = Array.isArray(original.line_items)
    ? original.line_items
    : Array.isArray(original.lines)
      ? original.lines
      : null;
  if (!rawLines) {
    const quoted = objectOf(objectOf(original.prices)?.quoted);
    const amount = quoted?.amount_mxn;
    if (!Number.isInteger(amount)) {
      gaps.push('lines');
      return [];
    }
    return [{
      lineId: 'L1',
      part: typeof original.service === 'string' ? original.service : 'servicio',
      treatment: typeof original.service === 'string' ? original.service : null,
      priceMxn: Number(amount),
      provenance: 'human_quote',
    }];
  }
  const lines: PreparedDocument['lines'] = [];
  for (const value of rawLines) {
    const line = objectOf(value);
    const part = typeof line?.part === 'string' ? line.part : '';
    const lineId = typeof line?.line_id === 'string' ? line.line_id : '';
    const direct = line?.price_mxn;
    const quoted = objectOf(objectOf(line?.prices)?.quoted)?.amount_mxn;
    const price = Number.isInteger(direct) ? Number(direct) : Number.isInteger(quoted) ? Number(quoted) : null;
    const treatment = typeof line?.treatment === 'string'
      ? line.treatment
      : typeof line?.labor === 'string'
        ? line.labor
        : null;
    if (!part || part.length > 80 || !lineId || lineId.length > 8 || price == null || price < 0) {
      gaps.push('lines');
      continue;
    }
    lines.push({ lineId, part, treatment, priceMxn: price, provenance: 'human_quote' });
  }
  if (lines.length !== rawLines.length) gaps.push('lines');
  return lines;
}

async function readPhotos(
  source: HumanCopySource,
  subjectId: string,
  original: Record<string, unknown>,
  gaps: string[],
): Promise<PreparedDocument['photos']> {
  const refs = Array.isArray(original.photo_refs) ? original.photo_refs : [];
  const photos: PreparedDocument['photos'] = [];
  for (const ref of refs) {
    if (typeof ref !== 'string' || !/^IMG-\d{6}$/.test(ref)) {
      gaps.push('photographs');
      continue;
    }
    const manifest = jsonOf(await source.read(`data/photos/${subjectId}/${ref}.json`));
    const sha = typeof manifest?.content_sha256 === 'string' ? manifest.content_sha256 : '';
    const publicId = typeof manifest?.asset_public_id === 'string' ? manifest.asset_public_id : null;
    if (!HEX64.test(sha) || (publicId != null && /https?:\/\//i.test(publicId))) {
      gaps.push('photographs');
      continue;
    }
    photos.push({
      photoId: ref,
      sha256: sha,
      storageStatus: manifest?.storage_status === 'verified' ? 'verified' : 'pending',
      assetPublicId: publicId,
    });
  }
  return photos;
}

async function readAnnotations(
  source: HumanCopySource,
  subjectId: string,
  recordedAt: string,
  gaps: string[],
): Promise<{ annotations: PreparedDocument['annotations']; approvals: PreparedDocument['approvals'] }> {
  const annotations: PreparedDocument['annotations'] = [];
  const approvals: PreparedDocument['approvals'] = [];
  for (const entry of annotationPaths(subjectId)) {
    const text = await source.read(entry.path);
    if (text == null) continue;
    const parsed = jsonOf(text);
    const items = Array.isArray(parsed?.items) ? parsed.items : null;
    if (!items) {
      gaps.push('annotations');
      continue;
    }
    for (const value of items) {
      const item = objectOf(value);
      if (!item) {
        gaps.push('annotations');
        continue;
      }
      const key = typeof item.annotation_id === 'string' ? item.annotation_id : '';
      if (!key || key.length > 80) {
        gaps.push('annotations');
        continue;
      }
      const state = item.status === 'validated'
        ? 'recorded'
        : item.status === 'proposed'
          ? 'proposed'
          : item.status === 'conflict'
            ? 'conflict'
            : 'pending';
      annotations.push({ kind: entry.kind, key, body: item, state, recordedAt });
      if (typeof item.viability === 'string' && item.viability) {
        annotations.push({
          kind: 'viability',
          key,
          body: { viability: item.viability },
          state: 'recorded',
          recordedAt,
        });
      }
      const decision = item.status === 'validated'
        ? 'validated'
        : item.status === 'retained'
          ? 'retained'
          : item.status === 'conflict'
            ? 'conflict'
            : null;
      if (decision) {
        const actor = typeof item.actor_key === 'string' && !item.actor_key.includes('@') ? item.actor_key : null;
        approvals.push({ kind: entry.kind, decision, actorKey: actor, recordedAt });
      }
    }
  }
  if (approvals.length === 0) gaps.push('approvals');
  return { annotations, approvals };
}

function annotationPaths(subjectId: string): Array<{ kind: AnnotationKind; path: string }> {
  if (subjectId.startsWith('AF-')) {
    return [
      { kind: 'severity', path: `data/annotations/severity/visual/${subjectId}/index.json` },
      { kind: 'color', path: `data/annotations/color/visual/${subjectId}/index.json` },
      { kind: 'intervention', path: `data/annotations/intervention/visual/${subjectId}/index.json` },
      { kind: 'internal_damage', path: `data/annotations/internal-damage/visual/${subjectId}/index.json` },
    ];
  }
  if (subjectId.startsWith('RQ-')) {
    return [
      { kind: 'severity', path: `data/annotations/severity/repairs/${subjectId}/index.json` },
      { kind: 'color', path: `data/annotations/color/repairs/${subjectId}/index.json` },
      { kind: 'intervention', path: `data/annotations/intervention/repairs/${subjectId}/index.json` },
      { kind: 'internal_damage', path: `data/annotations/internal-damage/repairs/${subjectId}/index.json` },
    ];
  }
  return [
    { kind: 'color', path: `data/annotations/color/commercial/${subjectId}/index.json` },
    { kind: 'paint_scope', path: `data/annotations/paint-scope/commercial/${subjectId}/index.json` },
  ];
}

async function importHumanDocument(db: SqlRunner, document: PreparedDocument): Promise<ImportOutcome> {
  if (syntheticSubject(document.subjectId) || document.sourceCaseKey.startsWith('synthetic:')) {
    throw new Error('calibration relational: la copia humana no mezcla sintéticos.');
  }
  const existing = await db.query<Array<{ subject_id: string; source_case_key: string; document_sha256: string }>>(
    `SELECT subject_id, source_case_key, document_sha256
       FROM calibration.source_document
      WHERE source_case_key = $1 OR subject_id = $2`,
    [document.sourceCaseKey, document.subjectId],
  );
  const prior = existing[0];
  if (prior) {
    return prior.document_sha256 === document.sha256 && prior.source_case_key === document.sourceCaseKey
      ? 'already_present'
      : 'conflict';
  }
  if (document.gaps.includes('source_case_key')) return 'conflict';
  await db.query(
    `INSERT INTO calibration.source_document
      (subject_id, channel, corpus, record_class, source_case_key, document_sha256, original_json, recorded_at)
     VALUES ($1, $2, 'human', 'human_verified', $3, $4, $5::jsonb, $6)`,
    [document.subjectId, document.channel, document.sourceCaseKey, document.sha256, JSON.stringify(document.original), document.recordedAt],
  );
  await db.query(
    `INSERT INTO calibration.subject
      (subject_id, channel, make, model, year, archive_status, integrity, quoted_total_mxn, photo_count, line_count, recorded_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      document.subjectId,
      document.channel,
      document.make,
      document.model,
      document.year,
      document.archiveStatus,
      document.integrity,
      document.quotedTotalMxn,
      document.photos.length,
      document.lines.length,
      document.recordedAt,
    ],
  );
  for (const line of document.lines) {
    await db.query(
      `INSERT INTO calibration.line_item (subject_id, line_id, part, treatment, price_mxn, provenance)
       VALUES ($1, $2, $3, $4, $5, 'human_quote')`,
      [document.subjectId, line.lineId, line.part, line.treatment, line.priceMxn],
    );
  }
  for (const photo of document.photos) {
    await db.query(
      `INSERT INTO calibration.photograph (subject_id, photo_id, content_sha256, storage_status, asset_public_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [document.subjectId, photo.photoId, photo.sha256, photo.storageStatus, photo.assetPublicId],
    );
  }
  for (const note of document.annotations) {
    await db.query(
      `INSERT INTO calibration.annotation_event (subject_id, kind, annotation_key, body, state, recorded_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
      [document.subjectId, note.kind, note.key, JSON.stringify(note.body), note.state, note.recordedAt],
    );
    await db.query(
      `INSERT INTO calibration.annotation (subject_id, kind, annotation_key, body, state)
       VALUES ($1, $2, $3, $4::jsonb, $5)
       ON CONFLICT (subject_id, kind, annotation_key)
       DO UPDATE SET body = EXCLUDED.body, state = EXCLUDED.state`,
      [document.subjectId, note.kind, note.key, JSON.stringify(note.body), note.state],
    );
  }
  for (const approval of document.approvals) {
    await db.query(
      `INSERT INTO calibration.approval (subject_id, kind, decision, actor_key, recorded_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (subject_id, kind, recorded_at) DO NOTHING`,
      [document.subjectId, approval.kind, approval.decision, approval.actorKey, approval.recordedAt],
    );
  }
  return 'created';
}

function syntheticSubject(subjectId: string): boolean {
  const number = Number(SUBJECT.exec(subjectId)?.[2] ?? 0);
  return number >= SYNTHETIC_MIN && number <= SYNTHETIC_MAX;
}

function channelOf(subjectId: string): 'af' | 'rq' | 'cq' {
  return subjectId.slice(0, 2).toLowerCase() as 'af' | 'rq' | 'cq';
}

function readSourceKey(original: Record<string, unknown>): string {
  const source = objectOf(original.source);
  return typeof source?.source_case_key === 'string' ? source.source_case_key : '';
}

function declaredTotal(original: Record<string, unknown>): number | null {
  return Number.isInteger(original.quoted_total_mxn) ? Number(original.quoted_total_mxn) : null;
}

function jsonOf(text: string | null): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function objectOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
