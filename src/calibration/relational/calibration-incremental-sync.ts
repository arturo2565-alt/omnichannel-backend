import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SYNTHETIC_SUBJECT_BAND } from './calibration-api-equivalence';
import type { AnnotationKind, SqlRunner } from './calibration-relational';

/**
 * GitHub confirma el cambio y sigue siendo el único escritor.
 * PostgreSQL recibe después una réplica sintética idempotente.
 * Un SHA distinto no reemplaza el documento. El corte humano no se reescribe.
 * La caché de abajo solo decide si hace falta volver a leer la revisión.
 */

export const REPLICA_PATH = 'data/synthetic/replica.json';
export const CERTIFICATION_FRESHNESS_MS = 15_000;

export const STABLE_READ_CRITERIA = [
  'cursor humano y sintético en current con la misma revisión de GitHub',
  'un SHA distinto conserva el documento anterior y bloquea esa lectura',
  'la certificación omite GitHub solo dentro de la frescura y se invalida al escribir el Ingestor',
  '16 lecturas y las fotografías privadas siguen equivalentes',
  'la réplica usa una transacción y no deja conexiones abiertas',
  'autorización distinta de esta preparación',
] as const;

type AnnotationState = 'proposed' | 'recorded' | 'conflict' | 'pending';
type PhotoStatus = 'pending' | 'verified' | 'orphan';

export type ReplicaDocument = {
  subjectId: string;
  sourceCaseKey: string;
  documentSha256: string;
  provenance: string;
  original: Record<string, unknown>;
  recordedAt: string;
};

export type ReplicaAnnotation = {
  subjectId: string;
  kind: AnnotationKind;
  annotationKey: string;
  body: Record<string, unknown>;
  state: AnnotationState;
  recordedAt: string;
};

export type ReplicaPhoto = {
  subjectId: string;
  photoId: string;
  contentSha256: string;
  storageStatus: PhotoStatus;
};

export type ReplicaApproval = {
  subjectId: string;
  kind: AnnotationKind;
  decision: 'validated' | 'retained' | 'conflict';
  actorKey: string | null;
  recordedAt: string;
};

export type ReplicaIndex = {
  path: string;
  body: string;
};

export type ReplicaBundle = {
  githubRevision: string;
  documents: ReplicaDocument[];
  annotations: ReplicaAnnotation[];
  photos: ReplicaPhoto[];
  approvals: ReplicaApproval[];
  indexes: ReplicaIndex[];
};

export type StoredReplica = {
  revision: string | null;
  documents: Array<{ subjectId: string; sourceCaseKey: string; documentSha256: string; provenance: string }>;
  annotations: Array<{ subjectId: string; kind: AnnotationKind; annotationKey: string; bodySha256: string }>;
  photos: ReplicaPhoto[];
  approvals: ReplicaApproval[];
  indexes: ReplicaIndex[];
};

export type ReplicaAssessment = {
  status: 'current' | 'sync_pending' | 'blocked' | 'unavailable';
  presentAsCurrent: boolean;
  missingDocuments: string[];
  revisions: string[];
  missingPhotos: string[];
  photoRevisions: string[];
  missingApprovals: string[];
  missingIndexes: string[];
  conflicts: string[];
};

export type ReplicaReceipt = {
  reader: 'github';
  writer: 'github';
  githubWrites: 0;
  dualWrite: false;
  secondWriter: false;
  status: ReplicaAssessment['status'];
  presentAsCurrent: boolean;
  stored: number;
  reused: number;
  blocked: number;
  conflicts: string[];
  cursorAdvanced: boolean;
  lag: boolean;
  durationMs: number;
};

export type CertificationDecision = {
  serve: 'postgres' | 'github';
  queryGithubRevision: boolean;
  reason: 'fresh' | 'ingest' | 'expired' | 'sync_pending' | 'blocked' | 'unavailable';
};

const SHA = /^[a-f0-9]{64}$/;
const REVISION = /^[a-f0-9]{40}$/;
const SYNTHETIC_INDEX = /^data\/synthetic\/[a-z0-9./-]{1,160}\.json$/;

export function incrementalSyncIsOpen(env: NodeJS.ProcessEnv): boolean {
  const value = (name: string) => String(env[name] ?? '').trim().toLowerCase();
  const write = value('CALIBRATION_WRITE_STORE');
  const read = value('CALIBRATION_READ_STORE');
  return value('PEGAZUZ_ENV') === 'staging'
    && value('DB_SYNCHRONIZE') === 'false'
    && value('CALIBRATION_PG_WRITE') !== 'yes'
    && value('CALIBRATION_DUAL_WRITE') !== 'yes'
    && value('CALIBRATION_PG_HUMAN_COPY') !== 'yes'
    && value('CALIBRATION_HUMAN_COPY_CONFIRMED') !== 'yes'
    && (write === 'github' || write === '')
    && (read === 'shadow' || read === 'github' || read === 'postgres' || read === '')
    && value('RAILWAY_ENVIRONMENT_NAME') !== 'production'
    && value('RAILWAY_SERVICE_NAME') !== 'omnichannel-backend';
}

export function bodySha256(body: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

export function assessReplica(github: ReplicaBundle, stored: StoredReplica): ReplicaAssessment {
  const missingDocuments: string[] = [];
  const revisions: string[] = [];
  const missingPhotos: string[] = [];
  const photoRevisions: string[] = [];
  const missingApprovals: string[] = [];
  const missingIndexes: string[] = [];
  const conflicts: string[] = [];
  const storedDocuments = new Map(stored.documents.map((item) => [item.subjectId, item]));
  for (const document of github.documents) {
    const prior = storedDocuments.get(document.subjectId);
    if (!prior) {
      missingDocuments.push(document.subjectId);
      continue;
    }
    if (
      prior.documentSha256 !== document.documentSha256
      || prior.sourceCaseKey !== document.sourceCaseKey
      || prior.provenance !== document.provenance
    ) {
      conflicts.push(document.subjectId);
    }
  }
  const storedAnnotations = new Map(stored.annotations.map((item) => [`${item.subjectId}:${item.kind}:${item.annotationKey}`, item]));
  for (const annotation of github.annotations) {
    const key = `${annotation.subjectId}:${annotation.kind}:${annotation.annotationKey}`;
    const prior = storedAnnotations.get(key);
    if (!prior) revisions.push(key);
    else if (prior.bodySha256 !== bodySha256(annotation.body)) revisions.push(key);
  }
  const storedPhotos = new Map(stored.photos.map((item) => [`${item.subjectId}:${item.photoId}`, item]));
  for (const photo of github.photos) {
    const prior = storedPhotos.get(`${photo.subjectId}:${photo.photoId}`);
    const key = `${photo.subjectId}:${photo.photoId}`;
    if (!prior) missingPhotos.push(key);
    else if (prior.contentSha256 !== photo.contentSha256) conflicts.push(key);
    else if (prior.storageStatus !== photo.storageStatus) photoRevisions.push(key);
  }
  const storedApprovals = new Set(stored.approvals.map((item) => `${item.subjectId}:${item.kind}:${item.recordedAt}`));
  for (const approval of github.approvals) {
    const key = `${approval.subjectId}:${approval.kind}:${approval.recordedAt}`;
    if (!storedApprovals.has(key)) missingApprovals.push(key);
  }
  const storedIndexes = new Map(stored.indexes.map((item) => [item.path, item.body]));
  for (const index of github.indexes) {
    const prior = storedIndexes.get(index.path);
    if (prior == null) missingIndexes.push(index.path);
    else if (prior !== index.body) conflicts.push(index.path);
  }
  const revisionMatches = stored.revision === github.githubRevision && stored.revision != null;
  const pending = missingDocuments.length + revisions.length + missingPhotos.length + photoRevisions.length + missingApprovals.length + missingIndexes.length;
  const status = conflicts.length > 0
    ? 'blocked'
    : !revisionMatches || pending > 0
      ? 'sync_pending'
      : 'current';
  return {
    status,
    presentAsCurrent: status === 'current',
    missingDocuments,
    revisions,
    missingPhotos,
    photoRevisions,
    missingApprovals,
    missingIndexes,
    conflicts,
  };
}

export function decideReadCertification(input: {
  nowMs: number;
  certifiedAtMs: number | null;
  ingestAtMs: number | null;
  syncStatus: ReplicaAssessment['status'];
  maxAgeMs: number;
}): CertificationDecision {
  if (input.syncStatus === 'unavailable') {
    return { serve: 'github', queryGithubRevision: true, reason: 'unavailable' };
  }
  if (input.syncStatus === 'blocked') {
    return { serve: 'github', queryGithubRevision: true, reason: 'blocked' };
  }
  if (input.syncStatus !== 'current') {
    return { serve: 'github', queryGithubRevision: true, reason: 'sync_pending' };
  }
  const fresh = input.certifiedAtMs != null && input.nowMs - input.certifiedAtMs >= 0 && input.nowMs - input.certifiedAtMs <= input.maxAgeMs;
  const ingested = input.ingestAtMs != null && (input.certifiedAtMs == null || input.ingestAtMs > input.certifiedAtMs);
  if (ingested) return { serve: 'github', queryGithubRevision: true, reason: 'ingest' };
  if (!fresh || input.maxAgeMs <= 0) return { serve: 'github', queryGithubRevision: true, reason: 'expired' };
  return { serve: 'postgres', queryGithubRevision: false, reason: 'fresh' };
}

function subjectNumber(subjectId: string): number {
  return Number(subjectId.slice(3));
}

function syntheticSubject(subjectId: string): boolean {
  return /^(AF|RQ|CQ)-\d{6}$/.test(subjectId) && subjectNumber(subjectId) >= SYNTHETIC_SUBJECT_BAND;
}

function bundleIsSynthetic(bundle: ReplicaBundle): boolean {
  const ids = [
    ...bundle.documents.map((item) => item.subjectId),
    ...bundle.annotations.map((item) => item.subjectId),
    ...bundle.photos.map((item) => item.subjectId),
    ...bundle.approvals.map((item) => item.subjectId),
  ];
  return REVISION.test(bundle.githubRevision)
    && ids.every(syntheticSubject)
    && bundle.documents.every((item) => SHA.test(item.documentSha256) && item.provenance.length > 0)
    && bundle.photos.every((item) => SHA.test(item.contentSha256) && /^IMG-\d{6}$/.test(item.photoId))
    && bundle.indexes.every((item) => SYNTHETIC_INDEX.test(item.path) && item.body.length > 1 && item.body.length <= 262_144)
    && bundle.approvals.every((item) => item.actorKey == null || !item.actorKey.includes('@'));
}

function emptyReceipt(status: ReplicaAssessment['status'], started: number, conflicts: string[] = []): ReplicaReceipt {
  return {
    reader: 'github',
    writer: 'github',
    githubWrites: 0,
    dualWrite: false,
    secondWriter: false,
    status,
    presentAsCurrent: false,
    stored: 0,
    reused: 0,
    blocked: conflicts.length,
    conflicts,
    cursorAdvanced: false,
    lag: status !== 'current',
    durationMs: Date.now() - started,
  };
}

async function applySchema(db: SqlRunner): Promise<void> {
  const sql = readFileSync(join(__dirname, '006_calibration_sync_cursor.sql'), 'utf8');
  for (const statement of sql.split(';')) {
    const command = statement.trim();
    if (command) await db.query(command);
  }
}

export async function replicateSyntheticRevision(
  env: NodeJS.ProcessEnv,
  source: { read(path: string): Promise<string | null> },
  db: SqlRunner,
  stored: StoredReplica,
): Promise<ReplicaReceipt> {
  const started = Date.now();
  if (!incrementalSyncIsOpen(env)) return emptyReceipt('unavailable', started);
  let text: string | null;
  try {
    text = await source.read(REPLICA_PATH);
  } catch {
    return emptyReceipt('unavailable', started);
  }
  if (!text) return emptyReceipt('unavailable', started);
  let bundle: ReplicaBundle;
  try {
    bundle = JSON.parse(text) as ReplicaBundle;
  } catch {
    return emptyReceipt('unavailable', started);
  }
  if (!bundleIsSynthetic(bundle)) return emptyReceipt('blocked', started, ['not_synthetic']);
  const assessment = assessReplica(bundle, stored);
  if (assessment.conflicts.length > 0) return emptyReceipt('blocked', started, assessment.conflicts);
  if (assessment.status === 'current') {
    return { ...emptyReceipt('current', started), presentAsCurrent: true, lag: false, reused: countBundle(bundle) };
  }
  let storedCount = 0;
  let reusedCount = 0;
  try {
    await db.query('BEGIN');
    await applySchema(db);
    await db.query(
      `INSERT INTO calibration.sync_cursor (audience, github_revision, status, applied_at, document_count)
       VALUES ('synthetic', $1, 'running', now(), $2)
       ON CONFLICT (audience) DO UPDATE
         SET status = 'running', applied_at = now()`,
      [bundle.githubRevision, bundle.documents.length],
    );
    for (const document of bundle.documents) {
      const existing = await db.query<Array<{ document_sha256: string }>>(
        `SELECT document_sha256 FROM calibration.source_document WHERE subject_id = $1 AND corpus = 'synthetic'`,
        [document.subjectId],
      );
      if (existing.length === 0) {
        const channel = document.subjectId.slice(0, 2).toLowerCase();
        await db.query(
          `INSERT INTO calibration.source_document
            (subject_id, channel, corpus, record_class, source_case_key, document_sha256, original_json, recorded_at)
           VALUES ($1, $2, 'synthetic', 'synthetic', $3, $4, $5::jsonb, $6)`,
          [document.subjectId, channel, document.sourceCaseKey, document.documentSha256, JSON.stringify({
            ...document.original,
            provenance: document.provenance,
          }), document.recordedAt],
        );
        storedCount += 1;
      } else if (existing[0].document_sha256 === document.documentSha256) {
        reusedCount += 1;
      } else {
        throw new Error('sha_conflict');
      }
    }
    for (const annotation of bundle.annotations) {
      const existing = await db.query<Array<{ annotation_key: string }>>(
        `SELECT annotation_key FROM calibration.annotation
          WHERE subject_id = $1 AND kind = $2 AND annotation_key = $3`,
        [annotation.subjectId, annotation.kind, annotation.annotationKey],
      );
      const prior = stored.annotations.find((item) => item.subjectId === annotation.subjectId && item.kind === annotation.kind && item.annotationKey === annotation.annotationKey);
      if (!prior && existing.length === 0) {
        await db.query(
          `INSERT INTO calibration.annotation_event (subject_id, kind, annotation_key, body, state, recorded_at)
           VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
          [annotation.subjectId, annotation.kind, annotation.annotationKey, JSON.stringify(annotation.body), annotation.state, annotation.recordedAt],
        );
        await db.query(
          `INSERT INTO calibration.annotation (subject_id, kind, annotation_key, body, state)
           VALUES ($1, $2, $3, $4::jsonb, $5)`,
          [annotation.subjectId, annotation.kind, annotation.annotationKey, JSON.stringify(annotation.body), annotation.state],
        );
        storedCount += 1;
      } else if (prior && prior.bodySha256 === bodySha256(annotation.body)) {
        reusedCount += 1;
      } else {
        await db.query(
          `INSERT INTO calibration.annotation_event (subject_id, kind, annotation_key, body, state, recorded_at)
           VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
          [annotation.subjectId, annotation.kind, annotation.annotationKey, JSON.stringify(annotation.body), annotation.state, annotation.recordedAt],
        );
        await db.query(
          `UPDATE calibration.annotation
              SET body = $4::jsonb, state = $5
            WHERE subject_id = $1 AND kind = $2 AND annotation_key = $3`,
          [annotation.subjectId, annotation.kind, annotation.annotationKey, JSON.stringify(annotation.body), annotation.state],
        );
        storedCount += 1;
      }
    }
    for (const photo of bundle.photos) {
      const existing = await db.query<Array<{ content_sha256: string }>>(
        `SELECT content_sha256 FROM calibration.photograph WHERE subject_id = $1 AND photo_id = $2`,
        [photo.subjectId, photo.photoId],
      );
      if (existing.length === 0) {
        await db.query(
          `INSERT INTO calibration.photograph (subject_id, photo_id, content_sha256, storage_status)
           VALUES ($1, $2, $3, $4)`,
          [photo.subjectId, photo.photoId, photo.contentSha256, photo.storageStatus],
        );
        storedCount += 1;
      } else if (existing[0].content_sha256 !== photo.contentSha256) {
        throw new Error('sha_conflict');
      } else {
        const prior = stored.photos.find((item) => item.subjectId === photo.subjectId && item.photoId === photo.photoId);
        if (prior && prior.storageStatus !== photo.storageStatus) {
          await db.query(
            `UPDATE calibration.photograph SET storage_status = $3
              WHERE subject_id = $1 AND photo_id = $2 AND content_sha256 = $4`,
            [photo.subjectId, photo.photoId, photo.storageStatus, photo.contentSha256],
          );
          storedCount += 1;
        } else {
          reusedCount += 1;
        }
      }
    }
    for (const approval of bundle.approvals) {
      const existing = await db.query<Array<{ ok: number }>>(
        `SELECT 1 AS ok FROM calibration.approval WHERE subject_id = $1 AND kind = $2 AND recorded_at = $3`,
        [approval.subjectId, approval.kind, approval.recordedAt],
      );
      if (existing.length === 0) {
        await db.query(
          `INSERT INTO calibration.approval (subject_id, kind, decision, actor_key, recorded_at)
           VALUES ($1, $2, $3, $4, $5)`,
          [approval.subjectId, approval.kind, approval.decision, approval.actorKey, approval.recordedAt],
        );
        storedCount += 1;
      } else {
        reusedCount += 1;
      }
    }
    for (const index of bundle.indexes) {
      const existing = await db.query<Array<{ body: string }>>(
        `SELECT body FROM calibration.sync_index WHERE path = $1`,
        [index.path],
      );
      if (existing.length === 0) {
        await db.query(
          `INSERT INTO calibration.sync_index (path, body) VALUES ($1, $2)`,
          [index.path, index.body],
        );
        storedCount += 1;
      } else if (existing[0].body === index.body) {
        reusedCount += 1;
      } else {
        throw new Error('sha_conflict');
      }
    }
    await db.query(
      `UPDATE calibration.sync_cursor
          SET github_revision = $1, status = 'current', applied_at = now(), document_count = $2
        WHERE audience = 'synthetic'`,
      [bundle.githubRevision, bundle.documents.length],
    );
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK').catch(() => undefined);
    const conflict = err instanceof Error && err.message === 'sha_conflict';
    return emptyReceipt(conflict ? 'blocked' : 'unavailable', started, conflict ? ['sha_conflict'] : []);
  }
  return {
    ...emptyReceipt('current', started),
    presentAsCurrent: true,
    stored: storedCount,
    reused: reusedCount,
    blocked: 0,
    cursorAdvanced: stored.revision !== bundle.githubRevision,
    lag: false,
  };
}

function countBundle(bundle: ReplicaBundle): number {
  return bundle.documents.length + bundle.annotations.length + bundle.photos.length + bundle.approvals.length + bundle.indexes.length;
}
