import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CalibrationQueryError,
  listCalibrationCases,
  listCalibrationOpportunities,
  listCalibrationRepairWork,
  readCalibrationCase,
  readCalibrationQuote,
  readCalibrationRepair,
  readCalibrationSummary,
  type CalibrationArchive,
  type PhotoLocator,
  type QueryList,
} from '../calibration-query';
import { evidencePublicIdAllowed } from '../evidence-cloudinary';
import { evidenceByteTarget, evidenceReviewMatches } from '../evidence-link';
import { colorSubjectPath } from '../color-annotation';
import { internalDamageSubjectPath } from '../internal-damage';
import { paintScopeSubjectPath } from '../paint-scope-annotation';
import {
  INTERVENTION_CONTRACT_VERSION,
  INTERVENTION_SCHEMA_VERSION,
  VIABILITY_SCALE_VERSION,
  interventionSubjectPath,
} from '../part-intervention';
import { severitySubjectPath } from '../severity-annotation';
import { resolveCalibrationStores, type SqlRunner } from './calibration-relational';

/**
 * El lector oficial sigue en GitHub.
 * Esta proyección y el adaptador preparan la comparación; no cambian la bandera.
 * La tabla approval no sustituye las decisiones guardadas en cada cuerpo.
 */

export const STAGING_HUMAN_REVISION = '61b9dda4e504d4cb6c09be208325bb275403b8aa';
export const STAGING_HUMAN_FINGERPRINT = '80974a79fb85f2aca18cf8e0637df746551af334c6dc5e00215c6ad15513eded';
export const SYNTHETIC_SUBJECT_BAND = 800_000;

export const HUMAN_CORPUS_CONTRACT = {
  af: 54,
  rq: 5,
  cq: 11,
  documents: 70,
  lines: 158,
  photographs: 120,
  evidencePhotographs: 3,
  summaryPhotographs: 123,
  pendingCases: 1,
  proposed: 127,
  pending: 51,
  recorded: 251,
  approvalRows: 127,
  zones: 3,
  parts: 3,
} as const;

const HUMAN_DOCUMENTS_SQL = `SELECT subject_id, channel, corpus, document_sha256
  FROM calibration.source_document
 WHERE record_class = 'human_verified'
 ORDER BY subject_id`;

export type HumanCorpusProjection = {
  complete: boolean;
  corpus: 'human' | 'synthetic' | 'mixed' | 'empty';
  ids: string[];
  totals: Record<string, number | null>;
  parts: Record<string, string[]>;
  treatments: Record<string, string[]>;
  severities: Record<string, string[]>;
  viabilities: Record<string, string[]>;
  colors: Record<string, string[]>;
  photographs: Record<string, string[]>;
  approvals: Record<string, string[]>;
  channels: { af: number; rq: number; cq: number };
  fingerprint: string;
  storedRevision: string | null;
  syntheticBand: number;
};

export type HumanDocument = {
  subjectId: string;
  channel: 'af' | 'rq' | 'cq';
  documentSha256: string;
  original: Record<string, unknown>;
};

export type HumanAnnotation = {
  subjectId: string;
  kind: 'severity' | 'viability' | 'color' | 'intervention' | 'internal_damage' | 'paint_scope';
  key: string;
  state: 'proposed' | 'recorded' | 'conflict' | 'pending';
  body: Record<string, unknown>;
};

export type HumanPhotograph = {
  subjectId: string;
  photoId: string;
  contentSha256: string;
  storageStatus: string;
  assetPublicId: string | null;
  assetVersion: number | null;
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp' | null;
  sizeBytes: number | null;
  deliveryType: string | null;
  storageProvider: string | null;
};

export type EvidenceTally = Record<string, { verified: number; pending: number }>;

export type HumanReadSnapshot = {
  documents: HumanDocument[];
  annotations: HumanAnnotation[];
  photographs: HumanPhotograph[];
  evidence: { commercial: EvidenceTally; repairs: EvidenceTally } | null;
  sources?: Record<string, string> | null;
};

export type ReadOnlyArchive = {
  read(path: string): Promise<string | null>;
};

export type PhotographLocator = {
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
  assetVersion: number;
  sizeBytes: number;
  deliveryType: 'authenticated';
  storageProvider: 'cloudinary';
  assetPublicId: string;
};

const READ_SOURCE_PATHS = [
  'data/evidence/index.json',
  'data/commercial/index.json',
  'data/repairs/index.json',
] as const;

export function readProjectionIsOpen(env: NodeJS.ProcessEnv): boolean {
  const value = (name: string) => String(env[name] ?? '').trim().toLowerCase();
  const read = value('CALIBRATION_READ_STORE');
  const write = value('CALIBRATION_WRITE_STORE');
  return value('PEGAZUZ_ENV') === 'staging'
    && value('CALIBRATION_READ_PROJECTION') === 'yes'
    && value('CALIBRATION_READ_PROJECTION_CONFIRMED') === 'github-readonly'
    && value('DB_SYNCHRONIZE') === 'false'
    && value('CALIBRATION_PG_HUMAN_COPY') !== 'yes'
    && value('CALIBRATION_HUMAN_COPY_CONFIRMED') !== 'github-readonly'
    && (read === '' || read === 'github')
    && (write === '' || write === 'github')
    && value('CALIBRATION_DUAL_WRITE') !== 'yes'
    && value('CALIBRATION_PG_WRITE') !== 'yes'
    && value('RAILWAY_ENVIRONMENT_NAME') !== 'production'
    && value('RAILWAY_SERVICE_NAME') !== 'omnichannel-backend'
    && value('CRM_PRODUCTION_MIGRATE') === '';
}

export type HumanInventory = {
  af: number;
  rq: number;
  cq: number;
  lines: number;
  duplicateLines: number;
  irLines: number;
  photographs: number;
  zones: number;
  parts: number;
  proposed: number;
  pending: number;
  recorded: number;
  approvalRows: number;
};

export type ApiDivergence = {
  endpoint: string;
  folio: string | null;
  field: string;
  github?: number | string | boolean | null;
  postgres?: number | string | boolean | null;
};

export type EquivalenceVerdict = {
  reader: 'github';
  equivalent: boolean;
  reason: 'match' | 'revision' | 'fingerprint' | 'coverage' | 'inventory' | 'drift';
  divergences: ApiDivergence[];
};

export type CentroRequest =
  | { endpoint: 'summary' }
  | { endpoint: 'repair-work' | 'opportunities' | 'cases'; query?: QueryList }
  | { endpoint: 'case'; caseId: string }
  | { endpoint: 'repair' | 'quote'; quoteId: string };

type DocumentRow = {
  subject_id: string;
  channel: string;
  corpus: string;
  document_sha256: string;
};

const EMPTY_LISTS = {
  totals: {},
  parts: {},
  treatments: {},
  severities: {},
  viabilities: {},
  colors: {},
  photographs: {},
  approvals: {},
};

export function corpusFingerprint(rows: Array<{ subjectId: string; documentSha256: string }>): string {
  const ordered = [...rows].sort((left, right) => left.subjectId.localeCompare(right.subjectId));
  return createHash('sha256').update(ordered.map((row) => `${row.subjectId}:${row.documentSha256}`).join(',')).digest('hex');
}

export function summaryPhotoCount(afArchivedPhotos: number, evidenceVerified: number): number {
  return afArchivedPhotos + evidenceVerified;
}

export function summaryPendingCases(afPendingArchive: number): number {
  return afPendingArchive;
}

export function explicitQuotedTotal(original: Record<string, unknown>): number | null {
  if (!Object.prototype.hasOwnProperty.call(original, 'quoted_total_mxn')) return null;
  const amount = original.quoted_total_mxn;
  return Number.isInteger(amount) && Number(amount) >= 0 ? Number(amount) : null;
}

export function explicitCommercialAmount(original: Record<string, unknown>): number | null {
  const prices = original.prices;
  if (!prices || typeof prices !== 'object' || Array.isArray(prices)) return null;
  const quoted = (prices as { quoted?: { amount_mxn?: unknown; validation?: unknown } }).quoted;
  if (!quoted || quoted.validation !== 'human_confirmed' || !Number.isInteger(quoted.amount_mxn)) return null;
  return Number(quoted.amount_mxn);
}

export function annotationStateCounts(annotations: Array<{ state: string }>): {
  proposed: number;
  pending: number;
  recorded: number;
  conflict: number;
} {
  return {
    proposed: annotations.filter((item) => item.state === 'proposed').length,
    pending: annotations.filter((item) => item.state === 'pending').length,
    recorded: annotations.filter((item) => item.state === 'recorded').length,
    conflict: annotations.filter((item) => item.state === 'conflict').length,
  };
}

export function inventoryMatchesHumanCorpus(input: HumanInventory): boolean {
  const contract = HUMAN_CORPUS_CONTRACT;
  return input.af === contract.af
    && input.rq === contract.rq
    && input.cq === contract.cq
    && input.af + input.rq + input.cq === contract.documents
    && input.lines === contract.lines
    && input.duplicateLines === 0
    && input.irLines === 0
    && input.photographs === contract.photographs
    && input.zones === contract.zones
    && input.parts === contract.parts
    && input.proposed === contract.proposed
    && input.pending === contract.pending
    && input.recorded === contract.recorded
    && input.approvalRows === contract.approvalRows;
}

export function certifyHumanEquivalence(input: {
  githubRevision: string;
  storedRevision: string | null;
  fingerprint: string;
  expectedFingerprint: string;
  channels: { af: number; rq: number; cq: number };
  syntheticBand: number;
  inventory: HumanInventory | null;
  divergences: ApiDivergence[];
}): EquivalenceVerdict {
  const stopped = (reason: EquivalenceVerdict['reason']): EquivalenceVerdict => ({
    reader: 'github',
    equivalent: false,
    reason,
    divergences: [],
  });
  if (!input.storedRevision || input.githubRevision !== input.storedRevision) return stopped('revision');
  if (input.fingerprint !== input.expectedFingerprint) return stopped('fingerprint');
  const documents = input.channels.af + input.channels.rq + input.channels.cq;
  if (
    input.syntheticBand > 0
    || input.channels.af !== HUMAN_CORPUS_CONTRACT.af
    || input.channels.rq !== HUMAN_CORPUS_CONTRACT.rq
    || input.channels.cq !== HUMAN_CORPUS_CONTRACT.cq
    || documents !== HUMAN_CORPUS_CONTRACT.documents
  ) {
    return stopped('coverage');
  }
  if (!input.inventory || !inventoryMatchesHumanCorpus(input.inventory)) return stopped('inventory');
  if (input.divergences.length > 0) {
    return { reader: 'github', equivalent: false, reason: 'drift', divergences: input.divergences };
  }
  return { reader: 'github', equivalent: true, reason: 'match', divergences: [] };
}

/** Las 16 lecturas certificadas. La sombra compara la que ya se sirvió; no las vuelve a pedir a GitHub. */
export const CENTRO_SHADOW_READS = [
  'summary',
  'cases?limit=20',
  'repair-work?limit=20',
  'opportunities?limit=20',
  'cases?q=jetta',
  'repair-work?q=jetta',
  'opportunities?q=jetta',
  'cases?q=jetta&archive=archived_private',
  'case AF-000001',
  'case AF-000032',
  'case AF-000050',
  'repair RQ-000001',
  'quote CQ-000001',
  'quote CQ-000009',
  'cases?cursor',
  'repair-work?cursor',
] as const;

export type HumanFreshness = {
  status: 'current' | 'sync_pending' | 'drift' | 'unavailable';
  copy: false;
  githubRevision: string | null;
  storedRevision: string | null;
  fingerprint: string | null;
  syntheticBand: number;
  channels: { af: number; rq: number; cq: number };
  documents: number;
};

/**
 * Un commit posterior al corte puede traer expedientes o anotaciones.
 * Eso queda pendiente de sincronización. Esta función no copia nada.
 */
export function classifyHumanFreshness(input: {
  githubRevision: string | null;
  storedRevision: string | null;
  fingerprint: string;
  syntheticBand: number;
  channels: { af: number; rq: number; cq: number };
}): HumanFreshness {
  const documents = input.channels.af + input.channels.rq + input.channels.cq;
  const report: HumanFreshness = {
    status: 'unavailable',
    copy: false,
    githubRevision: input.githubRevision,
    storedRevision: input.storedRevision,
    fingerprint: input.fingerprint,
    syntheticBand: input.syntheticBand,
    channels: input.channels,
    documents,
  };
  if (!input.githubRevision || !input.storedRevision) return report;
  if (input.githubRevision !== input.storedRevision || input.githubRevision !== STAGING_HUMAN_REVISION) {
    return { ...report, status: 'sync_pending' };
  }
  const channelsMatch = input.channels.af === HUMAN_CORPUS_CONTRACT.af
    && input.channels.rq === HUMAN_CORPUS_CONTRACT.rq
    && input.channels.cq === HUMAN_CORPUS_CONTRACT.cq;
  if (input.fingerprint !== STAGING_HUMAN_FINGERPRINT || input.syntheticBand !== 0 || !channelsMatch) {
    return { ...report, status: 'drift' };
  }
  return { ...report, status: 'current' };
}

export type SyncDocument = {
  subjectId: string;
  sourceCaseKey: string;
  documentSha256: string;
  provenance?: string;
};

export type SyncAnnotation = {
  subjectId: string;
  annotationKey: string;
  bodySha256: string;
};

export type IncrementalSyncPlan = {
  execute: false;
  authority: 'github';
  direction: 'github_to_postgres';
  writer: 'github';
  secondWriter: false;
  writesGithub: 0;
  dualWrite: false;
  idempotency: 'source_case_key_and_sha256';
  preserves: ['source_case_key', 'document_sha256', 'provenance'];
  status: 'current' | 'sync_pending' | 'blocked';
  presentAsCurrent: boolean;
  fallback: 'shadow' | 'github';
  missingDocuments: SyncDocument[];
  missingAnnotations: SyncAnnotation[];
  conflicts: string[];
};

/**
 * Detecta lo que falta en PostgreSQL.
 * No copia, no escribe en GitHub y no abre un segundo escritor.
 */
export function planIncrementalSync(input: {
  audience: 'human' | 'synthetic';
  githubRevision: string;
  storedRevision: string | null;
  githubDocuments: SyncDocument[];
  storedDocuments: SyncDocument[];
  githubAnnotations: SyncAnnotation[];
  storedAnnotations: SyncAnnotation[];
  fallback?: 'shadow' | 'github';
}): IncrementalSyncPlan {
  const githubDocuments = input.githubDocuments.filter((item) => inSyncAudience(item.subjectId, input.audience));
  const storedDocuments = input.storedDocuments.filter((item) => inSyncAudience(item.subjectId, input.audience));
  const githubAnnotations = input.githubAnnotations.filter((item) => inSyncAudience(item.subjectId, input.audience));
  const storedAnnotations = input.storedAnnotations.filter((item) => inSyncAudience(item.subjectId, input.audience));
  const storedByKey = new Map(storedDocuments.map((item) => [item.sourceCaseKey, item]));
  const missingDocuments: SyncDocument[] = [];
  const conflicts: string[] = [];
  for (const document of githubDocuments) {
    const stored = storedByKey.get(document.sourceCaseKey);
    if (!stored) {
      missingDocuments.push(document);
      continue;
    }
    if (
      stored.documentSha256 !== document.documentSha256
      || stored.subjectId !== document.subjectId
      || (document.provenance != null && stored.provenance !== document.provenance)
    ) {
      conflicts.push(document.subjectId);
    }
  }
  const storedAnnotation = new Map(storedAnnotations.map((item) => [`${item.subjectId}:${item.annotationKey}`, item]));
  const missingAnnotations: SyncAnnotation[] = [];
  for (const annotation of githubAnnotations) {
    const stored = storedAnnotation.get(`${annotation.subjectId}:${annotation.annotationKey}`);
    if (!stored) {
      missingAnnotations.push(annotation);
      continue;
    }
    if (stored.bodySha256 !== annotation.bodySha256) conflicts.push(`${annotation.subjectId}:${annotation.annotationKey}`);
  }
  const revisionMatches = input.storedRevision === input.githubRevision && input.storedRevision != null;
  const status = conflicts.length > 0
    ? 'blocked'
    : revisionMatches && missingDocuments.length === 0 && missingAnnotations.length === 0
      ? 'current'
      : 'sync_pending';
  return {
    execute: false,
    authority: 'github',
    direction: 'github_to_postgres',
    writer: 'github',
    secondWriter: false,
    writesGithub: 0,
    dualWrite: false,
    idempotency: 'source_case_key_and_sha256',
    preserves: ['source_case_key', 'document_sha256', 'provenance'],
    status,
    presentAsCurrent: status === 'current',
    fallback: input.fallback ?? 'shadow',
    missingDocuments,
    missingAnnotations,
    conflicts,
  };
}

export function planPostgresReadPilot(): {
  activate: false;
  serviceChange: false;
  read: 'shadow';
  write: 'github';
  whenAuthorized: {
    read: 'postgres';
    write: 'github';
    pgWrite: false;
    dualWrite: false;
    copy: false;
    window: 'sin expedientes ni anotaciones nuevas';
    browser: ['resumen', 'reparaciones', 'pintura integral', 'busquedas', 'paginacion', 'fichas', 'fotografias', 'historial', 'aprobaciones'];
  };
  rollback: ['shadow', 'github'];
  permanentReadRequires: [
    'misma revision y huella',
    'sincronizacion incremental en current',
    '16 lecturas HTTP servidas por PostgreSQL',
    'latencia y conexiones del CRM dentro de la pasada',
    'rollback ensayado a shadow o github',
    'autorizacion distinta de esta preparacion',
  ];
} {
  return {
    activate: false,
    serviceChange: false,
    read: 'shadow',
    write: 'github',
    whenAuthorized: {
      read: 'postgres',
      write: 'github',
      pgWrite: false,
      dualWrite: false,
      copy: false,
      window: 'sin expedientes ni anotaciones nuevas',
      browser: ['resumen', 'reparaciones', 'pintura integral', 'busquedas', 'paginacion', 'fichas', 'fotografias', 'historial', 'aprobaciones'],
    },
    rollback: ['shadow', 'github'],
    permanentReadRequires: [
      'misma revision y huella',
      'sincronizacion incremental en current',
      '16 lecturas HTTP servidas por PostgreSQL',
      'latencia y conexiones del CRM dentro de la pasada',
      'rollback ensayado a shadow o github',
      'autorizacion distinta de esta preparacion',
    ],
  };
}

export type CoverageReason =
  | 'revision'
  | 'sha_conflict'
  | 'missing_document'
  | 'annotation_pending'
  | 'incomplete_comparison'
  | 'unavailable';

export type CoverageDecision = {
  open: boolean;
  reason: CoverageReason | null;
};

/**
 * La cobertura es el corte humano certificado y sincronizado.
 * Los estados proposed o unknown de una anotación no son un faltante documental.
 */
export function certifyHumanCoverage(input: {
  githubRevision: string | null;
  storedRevision: string | null;
  fingerprint: string | null;
  channels: { af: number; rq: number; cq: number } | null;
  syntheticBand: number | null;
  sync: IncrementalSyncPlan | null;
  contractsEquivalent: boolean | null;
}): CoverageDecision {
  if (
    input.githubRevision == null
    || input.storedRevision == null
    || input.fingerprint == null
    || input.channels == null
    || input.syntheticBand == null
    || input.sync == null
    || input.contractsEquivalent == null
  ) {
    return { open: false, reason: 'unavailable' };
  }
  if (
    input.githubRevision !== input.storedRevision
    || input.githubRevision !== STAGING_HUMAN_REVISION
    || input.storedRevision !== STAGING_HUMAN_REVISION
  ) {
    return { open: false, reason: 'revision' };
  }
  if (input.sync.status === 'blocked' || input.sync.conflicts.length > 0) {
    return { open: false, reason: 'sha_conflict' };
  }
  if (input.sync.missingDocuments.length > 0) {
    return { open: false, reason: 'missing_document' };
  }
  if (input.sync.missingAnnotations.length > 0) {
    return { open: false, reason: 'annotation_pending' };
  }
  const channelsMatch = input.channels.af === HUMAN_CORPUS_CONTRACT.af
    && input.channels.rq === HUMAN_CORPUS_CONTRACT.rq
    && input.channels.cq === HUMAN_CORPUS_CONTRACT.cq;
  if (
    !channelsMatch
    || input.syntheticBand !== 0
    || input.fingerprint !== STAGING_HUMAN_FINGERPRINT
    || input.contractsEquivalent !== true
    || input.sync.status !== 'current'
    || input.sync.presentAsCurrent !== true
  ) {
    return { open: false, reason: 'incomplete_comparison' };
  }
  return { open: true, reason: null };
}

export async function evaluatePostgresCoverage(
  db: SqlRunner,
  githubRevision: string | null,
  origin?: {
    documents?: SyncDocument[];
    annotations?: SyncAnnotation[];
    contractsEquivalent?: boolean;
  },
): Promise<CoverageDecision> {
  if (githubRevision == null) return { open: false, reason: 'unavailable' };
  try {
    const corpus = await projectHumanCorpus(db);
    const documents = await db.query<Array<{ subject_id: string; source_case_key: string; document_sha256: string }>>(
      `SELECT subject_id, source_case_key, document_sha256
         FROM calibration.source_document
        WHERE record_class = 'human_verified' AND corpus = 'human'
        ORDER BY subject_id`,
    );
    const annotations = await db.query<Array<{ subject_id: string; annotation_key: string; body: unknown }>>(
      `SELECT a.subject_id, a.kind || ':' || a.annotation_key AS annotation_key, a.body
         FROM calibration.annotation a
         JOIN calibration.source_document d ON d.subject_id = a.subject_id
        WHERE d.record_class = 'human_verified' AND d.corpus = 'human'
        ORDER BY a.subject_id, a.kind, a.annotation_key`,
    );
    const storedDocuments = documents
      .filter((row) => row.source_case_key && !row.source_case_key.startsWith('synthetic:'))
      .map((row) => ({
        subjectId: row.subject_id,
        sourceCaseKey: row.source_case_key,
        documentSha256: row.document_sha256,
      }));
    const brokenDocuments = documents
      .filter((row) => !row.source_case_key || row.source_case_key.startsWith('synthetic:'))
      .map((row) => ({
        subjectId: row.subject_id,
        sourceCaseKey: row.source_case_key || `missing:${row.subject_id}`,
        documentSha256: row.document_sha256,
      }));
    const storedAnnotations = annotations.map((row) => ({
      subjectId: row.subject_id,
      annotationKey: row.annotation_key,
      bodySha256: createHash('sha256').update(JSON.stringify(row.body ?? null)).digest('hex'),
    }));
    const sync = planIncrementalSync({
      audience: 'human',
      githubRevision,
      storedRevision: corpus.storedRevision,
      githubDocuments: origin?.documents ?? [...storedDocuments, ...brokenDocuments],
      storedDocuments,
      githubAnnotations: origin?.annotations ?? storedAnnotations,
      storedAnnotations,
    });
    const cutMatches = githubRevision === STAGING_HUMAN_REVISION
      && corpus.storedRevision === STAGING_HUMAN_REVISION
      && corpus.fingerprint === STAGING_HUMAN_FINGERPRINT
      && corpus.syntheticBand === 0
      && corpus.channels.af === HUMAN_CORPUS_CONTRACT.af
      && corpus.channels.rq === HUMAN_CORPUS_CONTRACT.rq
      && corpus.channels.cq === HUMAN_CORPUS_CONTRACT.cq;
    return certifyHumanCoverage({
      githubRevision,
      storedRevision: corpus.storedRevision,
      fingerprint: corpus.fingerprint,
      channels: corpus.channels,
      syntheticBand: corpus.syntheticBand,
      sync,
      contractsEquivalent: origin?.contractsEquivalent ?? (cutMatches && sync.status === 'current'),
    });
  } catch {
    return { open: false, reason: 'unavailable' };
  }
}

/** La variable postgres no abre el piloto. Hace falta la cobertura certificada. */
export function postgresReadPilotIsOpen(env: NodeJS.ProcessEnv = {}, coverage?: CoverageDecision): boolean {
  if (!coverage?.open) return false;
  const value = (name: string) => String(env[name] ?? '').trim().toLowerCase();
  if (value('PEGAZUZ_ENV') !== 'staging') return false;
  if (value('CALIBRATION_READ_STORE') !== 'postgres') return false;
  if (value('CALIBRATION_WRITE_STORE') !== 'github' && value('CALIBRATION_WRITE_STORE') !== '') return false;
  if (value('CALIBRATION_PG_WRITE') === 'yes') return false;
  if (value('CALIBRATION_DUAL_WRITE') === 'yes') return false;
  if (value('CALIBRATION_PG_HUMAN_COPY') === 'yes') return false;
  if (value('RAILWAY_ENVIRONMENT_NAME') === 'production') return false;
  if (value('RAILWAY_SERVICE_NAME') === 'omnichannel-backend') return false;
  return true;
}

export function rollbackCalibrationRead(target: 'shadow' | 'github'): {
  read: 'shadow' | 'github';
  write: 'github';
  pgWrite: false;
  dualWrite: false;
  copy: false;
  dropSchema: false;
} {
  return {
    read: target,
    write: 'github',
    pgWrite: false,
    dualWrite: false,
    copy: false,
    dropSchema: false,
  };
}

function inSyncAudience(subjectId: string, audience: 'human' | 'synthetic'): boolean {
  const number = Number(subjectId.slice(3));
  const synthetic = Number.isInteger(number) && number >= SYNTHETIC_SUBJECT_BAND;
  return audience === 'synthetic' ? synthetic : !synthetic;
}

export async function projectHumanCorpus(db: SqlRunner): Promise<HumanCorpusProjection> {
  const [documents, batch] = await Promise.all([
    db.query<DocumentRow[]>(HUMAN_DOCUMENTS_SQL),
    db.query<Array<{ github_revision: string }>>(`SELECT github_revision FROM calibration.copy_batch`),
  ]);
  const human = documents.filter((row) => row.corpus === 'human');
  const ids = human.map((row) => row.subject_id);
  const channels = { af: 0, rq: 0, cq: 0 };
  let syntheticBand = 0;
  for (const row of human) {
    if (row.channel === 'af' || row.channel === 'rq' || row.channel === 'cq') channels[row.channel] += 1;
    const number = Number(row.subject_id.slice(3));
    if (number >= SYNTHETIC_SUBJECT_BAND) syntheticBand += 1;
  }
  return {
    complete: true,
    corpus: human.length > 0 ? 'human' : 'empty',
    ids,
    ...EMPTY_LISTS,
    channels,
    fingerprint: corpusFingerprint(human.map((row) => ({
      subjectId: row.subject_id,
      documentSha256: row.document_sha256,
    }))),
    storedRevision: batch[0]?.github_revision ?? null,
    syntheticBand,
  };
}

export async function loadHumanInventory(db: SqlRunner): Promise<HumanInventory> {
  const rows = await db.query<Array<Record<string, number | string>>>(
    `SELECT
       count(*) FILTER (WHERE d.channel = 'af')::int AS af,
       count(*) FILTER (WHERE d.channel = 'rq')::int AS rq,
       count(*) FILTER (WHERE d.channel = 'cq')::int AS cq,
       (SELECT count(*)::int FROM calibration.line_item l
          JOIN calibration.source_document s ON s.subject_id = l.subject_id
         WHERE s.record_class = 'human_verified') AS lines,
       (SELECT count(*)::int FROM (
          SELECT l.subject_id, l.line_id
            FROM calibration.line_item l
            JOIN calibration.source_document s ON s.subject_id = l.subject_id
           WHERE s.record_class = 'human_verified'
           GROUP BY l.subject_id, l.line_id
          HAVING count(*) > 1
        ) duplicated) AS duplicate_lines,
       (SELECT count(*)::int FROM calibration.line_item l
          JOIN calibration.source_document s ON s.subject_id = l.subject_id
         WHERE s.record_class = 'human_verified' AND l.line_id LIKE 'IR-%') AS ir_lines,
       (SELECT count(*)::int FROM calibration.photograph p
          JOIN calibration.source_document s ON s.subject_id = p.subject_id
         WHERE s.record_class = 'human_verified') AS photographs,
       (SELECT count(*)::int FROM calibration.annotation a
          JOIN calibration.source_document s ON s.subject_id = a.subject_id
         WHERE s.record_class = 'human_verified' AND a.kind = 'viability' AND a.annotation_key LIKE 'IV-%') AS zones,
       (SELECT count(*)::int FROM calibration.annotation a
          JOIN calibration.source_document s ON s.subject_id = a.subject_id
         WHERE s.record_class = 'human_verified' AND a.kind = 'intervention' AND a.annotation_key LIKE 'IR-%') AS parts,
       (SELECT count(*)::int FROM calibration.annotation a
          JOIN calibration.source_document s ON s.subject_id = a.subject_id
         WHERE s.record_class = 'human_verified' AND a.state = 'proposed') AS proposed,
       (SELECT count(*)::int FROM calibration.annotation a
          JOIN calibration.source_document s ON s.subject_id = a.subject_id
         WHERE s.record_class = 'human_verified' AND a.state = 'pending') AS pending,
       (SELECT count(*)::int FROM calibration.annotation a
          JOIN calibration.source_document s ON s.subject_id = a.subject_id
         WHERE s.record_class = 'human_verified' AND a.state = 'recorded') AS recorded,
       (SELECT count(*)::int FROM calibration.approval a
          JOIN calibration.source_document s ON s.subject_id = a.subject_id
         WHERE s.record_class = 'human_verified') AS approval_rows
     FROM calibration.source_document d
    WHERE d.record_class = 'human_verified'`,
  );
  const row = rows[0] ?? {};
  return {
    af: Number(row.af ?? 0),
    rq: Number(row.rq ?? 0),
    cq: Number(row.cq ?? 0),
    lines: Number(row.lines ?? 0),
    duplicateLines: Number(row.duplicate_lines ?? 0),
    irLines: Number(row.ir_lines ?? 0),
    photographs: Number(row.photographs ?? 0),
    zones: Number(row.zones ?? 0),
    parts: Number(row.parts ?? 0),
    proposed: Number(row.proposed ?? 0),
    pending: Number(row.pending ?? 0),
    recorded: Number(row.recorded ?? 0),
    approvalRows: Number(row.approval_rows ?? 0),
  };
}

export async function loadHumanReadSnapshot(db: SqlRunner): Promise<HumanReadSnapshot> {
  const documents = await db.query<Array<DocumentRow & { original_json: unknown }>>(
    `SELECT subject_id, channel, corpus, document_sha256, original_json
       FROM calibration.source_document
      WHERE record_class = 'human_verified'
      ORDER BY subject_id`,
  );
  const annotations = await db.query<Array<{ subject_id: string; kind: HumanAnnotation['kind']; annotation_key: string; state: HumanAnnotation['state']; body: unknown }>>(
    `SELECT a.subject_id, a.kind, a.annotation_key, a.state, a.body
       FROM calibration.annotation a
       JOIN calibration.source_document d ON d.subject_id = a.subject_id
      WHERE d.record_class = 'human_verified'
      ORDER BY a.subject_id, a.kind, a.annotation_key`,
  );
  const photographs = await db.query<Array<{
    subject_id: string;
    photo_id: string;
    content_sha256: string;
    storage_status: string;
    asset_public_id: string | null;
    asset_version: number | null;
    mime_type: HumanPhotograph['mimeType'];
    size_bytes: number | null;
    delivery_type: string | null;
    storage_provider: string | null;
  }>>(
    `SELECT p.subject_id, p.photo_id, p.content_sha256, p.storage_status, p.asset_public_id, p.asset_version,
            p.mime_type, p.size_bytes, p.delivery_type, p.storage_provider
       FROM calibration.photograph p
       JOIN calibration.source_document d ON d.subject_id = p.subject_id
      WHERE d.record_class = 'human_verified'
      ORDER BY p.subject_id, p.photo_id`,
  );
  const sources = await db.query<Array<{ path: string; body: string }>>(
    `SELECT path, body FROM calibration.read_source ORDER BY path`,
  );
  const sourceMap = Object.fromEntries(sources.map((row) => [row.path, row.body]));
  return {
    documents: documents.filter((row) => row.corpus === 'human').map((row) => ({
      subjectId: row.subject_id,
      channel: row.channel as HumanDocument['channel'],
      documentSha256: row.document_sha256,
      original: objectOf(row.original_json) ?? {},
    })),
    annotations: annotations.map((row) => ({
      subjectId: row.subject_id,
      kind: row.kind,
      key: row.annotation_key,
      state: row.state,
      body: objectOf(row.body) ?? {},
    })),
    photographs: photographs.map((row) => ({
      subjectId: row.subject_id,
      photoId: row.photo_id,
      contentSha256: row.content_sha256,
      storageStatus: row.storage_status,
      assetPublicId: row.asset_public_id,
      assetVersion: row.asset_version == null ? null : Number(row.asset_version),
      mimeType: row.mime_type,
      sizeBytes: row.size_bytes == null ? null : Number(row.size_bytes),
      deliveryType: row.delivery_type,
      storageProvider: row.storage_provider,
    })),
    evidence: null,
    sources: Object.keys(sourceMap).length > 0 ? sourceMap : null,
  };
}

export function filesOfHumanSnapshot(snapshot: HumanReadSnapshot): Record<string, string> {
  const files: Record<string, string> = {};
  const cases: Record<string, string> = {};
  for (const document of [...snapshot.documents].sort((left, right) => left.subjectId.localeCompare(right.subjectId))) {
    const path = documentPath(document.subjectId);
    files[path] = JSON.stringify(document.original);
    if (document.channel === 'af') cases[document.subjectId] = path;
  }
  files['data/index.json'] = JSON.stringify({ cases });
  files['data/repairs/index.json'] = snapshot.sources?.['data/repairs/index.json']
    ?? JSON.stringify(opportunityIndex(snapshot.documents, 'rq'));
  files['data/commercial/index.json'] = snapshot.sources?.['data/commercial/index.json']
    ?? JSON.stringify(opportunityIndex(snapshot.documents, 'cq'));
  if (snapshot.sources) {
    for (const [path, body] of Object.entries(snapshot.sources)) {
      if (files[path] == null && (EVIDENCE_ARCHIVE_PATH.test(path) || catalogEvidenceReadPath(path))) {
        files[path] = body;
      }
    }
  }
  if (snapshot.sources?.['data/evidence/index.json']) {
    files['data/evidence/index.json'] = snapshot.sources['data/evidence/index.json'];
  } else if (snapshot.evidence) {
    files['data/evidence/index.json'] = JSON.stringify({
      commercial: snapshot.evidence.commercial,
      repairs: snapshot.evidence.repairs,
    });
  }
  for (const document of snapshot.documents) {
    writeAnnotations(files, document.subjectId, snapshot.annotations.filter((item) => item.subjectId === document.subjectId));
  }
  for (const photo of snapshot.photographs) {
    files[`data/photos/${photo.subjectId}/${photo.photoId}.json`] = JSON.stringify(photoManifest(photo));
  }
  return files;
}

const EVIDENCE_ARCHIVE_PATH = /^data\/evidence\/(?:repairs|commercial)\/(?:RQ|CQ)-\d{6}\/(?:manifests\/EV-\d{6}|reviews\/RV-\d{6})\.json$/;

export function relationalPhotoLocatorAllowed(locator: PhotoLocator | null | undefined): boolean {
  if (!locator) return false;
  const sha = locator.sha256;
  if (!/^[a-f0-9]{64}$/.test(sha)) return false;
  if (locator.format !== 'jpg' && locator.format !== 'png' && locator.format !== 'webp') return false;
  if (!Number.isInteger(locator.version) || locator.version < 1) return false;
  const id = locator.publicId;
  if (id.includes('probe') || id.includes('AF-900') || id.includes('..') || id.includes('://')) return false;
  const prefix = sha.slice(0, 32);
  const card = id.match(/^pegazuz_calibration\/(AF-\d{6})\/([a-f0-9]{32})$/);
  if (card) {
    const number = Number(card[1].slice(3));
    return number > 0 && number < SYNTHETIC_SUBJECT_BAND && card[2] === prefix;
  }
  return evidencePublicIdAllowed(id) && id.endsWith(`/${prefix}`);
}

export function archiveFromHumanSnapshot(
  snapshot: HumanReadSnapshot,
  download?: (locator: PhotoLocator) => Promise<Buffer>,
): CalibrationArchive {
  const files = filesOfHumanSnapshot(snapshot);
  return {
    async read(path: string) {
      return files[path] ?? null;
    },
    async photo(locator: PhotoLocator) {
      if (!download || !relationalPhotoLocatorAllowed(locator)) {
        throw new CalibrationQueryError('unavailable');
      }
      try {
        return await download(locator);
      } catch (err) {
        if (err instanceof CalibrationQueryError) throw err;
        throw new CalibrationQueryError('unavailable');
      }
    },
  };
}

export async function captureCentroResponse(archive: CalibrationArchive, request: CentroRequest): Promise<unknown> {
  try {
    if (request.endpoint === 'summary') return await readCalibrationSummary(archive);
    if (request.endpoint === 'repair-work') return await listCalibrationRepairWork(archive, request.query ?? {});
    if (request.endpoint === 'opportunities') return await listCalibrationOpportunities(archive, request.query ?? {});
    if (request.endpoint === 'cases') return await listCalibrationCases(archive, request.query ?? {});
    if (request.endpoint === 'case') return await readCalibrationCase(archive, request.caseId);
    if (request.endpoint === 'repair') return await readCalibrationRepair(archive, request.quoteId);
    if (request.endpoint === 'quote') return await readCalibrationQuote(archive, request.quoteId);
    return { error: 'invalid' };
  } catch (err) {
    if (err instanceof CalibrationQueryError) return { error: err.code };
    throw err;
  }
}

export function diffCalibrationPayloads(endpoint: string, github: unknown, postgres: unknown): ApiDivergence[] {
  const divergences: ApiDivergence[] = [];
  walk(endpoint, '', github, postgres, null, divergences);
  return divergences;
}

function walk(
  endpoint: string,
  field: string,
  github: unknown,
  postgres: unknown,
  folio: string | null,
  divergences: ApiDivergence[],
): void {
  if (divergences.length >= 40) return;
  if (sameScalar(github, postgres)) return;
  if (Array.isArray(github) && Array.isArray(postgres)) {
    const githubKeys = github.map((item, index) => childKey(item, index));
    const postgresKeys = postgres.map((item, index) => childKey(item, index));
    if (githubKeys.join(',') !== postgresKeys.join(',')) {
      push(divergences, endpoint, folio, field ? `${field}.order` : 'order', githubKeys.join(','), postgresKeys.join(','));
    }
    const postgresByKey = new Map(postgres.map((item, index) => [childKey(item, index), item]));
    for (let index = 0; index < github.length; index += 1) {
      const key = githubKeys[index];
      if (!postgresByKey.has(key)) continue;
      walk(endpoint, joinField(field, key), github[index], postgresByKey.get(key), folioOf(github[index], folio), divergences);
    }
    return;
  }
  if (isRecord(github) && isRecord(postgres)) {
    const nextFolio = folioOf(github, folio);
    const keys = [...new Set([...Object.keys(github), ...Object.keys(postgres)])].sort();
    for (const key of keys) {
      walk(endpoint, joinField(field, key), github[key], postgres[key], nextFolio, divergences);
    }
    return;
  }
  push(divergences, endpoint, folio, field || '$', github, postgres);
}

function push(
  divergences: ApiDivergence[],
  endpoint: string,
  folio: string | null,
  field: string,
  github: unknown,
  postgres: unknown,
): void {
  if (divergences.length >= 40) return;
  const row: ApiDivergence = { endpoint, folio, field };
  if (isReportable(github) && isReportable(postgres)) {
    row.github = github;
    row.postgres = postgres;
  }
  divergences.push(row);
}

function isReportable(value: unknown): value is number | string | boolean | null {
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return true;
  return typeof value === 'string' && value.length <= 120 && !value.includes('@');
}

function sameScalar(left: unknown, right: unknown): boolean {
  return left === right || (Number.isNaN(left) && Number.isNaN(right));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function folioOf(value: unknown, parent: string | null): string | null {
  if (!isRecord(value)) return parent;
  for (const field of ['id', 'headQuoteId']) {
    const id = value[field];
    if (typeof id === 'string' && /^(AF|RQ|CQ)-\d{6}$/.test(id)) return id;
  }
  return parent;
}

function childKey(value: unknown, index: number): string {
  if (!isRecord(value)) return String(index);
  for (const field of ['lineId', 'id', 'headQuoteId', 'annotationId']) {
    const key = value[field];
    if (typeof key === 'string' && key.length > 0 && key.length <= 40) return key;
  }
  return String(index);
}

function joinField(parent: string, key: string): string {
  return parent ? `${parent}.${key}` : key;
}

function opportunityIndex(documents: HumanDocument[], channel: 'rq' | 'cq'): { opportunities: Record<string, { quote_ids: string[] }> } {
  const groups = new Map<string, Array<{ id: string; revision: number }>>();
  for (const document of documents) {
    if (document.channel !== channel) continue;
    const source = objectOf(document.original.source);
    const key = source?.opportunity_key;
    if (typeof key !== 'string' || key.length === 0) continue;
    const revision = Number(document.original.revision);
    const list = groups.get(key) ?? [];
    list.push({ id: document.subjectId, revision: Number.isInteger(revision) ? revision : 0 });
    groups.set(key, list);
  }
  const opportunities: Record<string, { quote_ids: string[] }> = {};
  for (const key of [...groups.keys()].sort((left, right) => left.localeCompare(right))) {
    const list = groups.get(key) ?? [];
    list.sort((left, right) => left.revision - right.revision || left.id.localeCompare(right.id));
    opportunities[key] = { quote_ids: list.map((item) => item.id) };
  }
  return { opportunities };
}

function writeAnnotations(files: Record<string, string>, subjectId: string, annotations: HumanAnnotation[]): void {
  const items = (kind: HumanAnnotation['kind']) => annotations
    .filter((item) => item.kind === kind && typeof item.body.annotation_id === 'string')
    .sort((left, right) => left.key.localeCompare(right.key))
    .map((item) => item.body);
  if (subjectId.startsWith('AF-') || subjectId.startsWith('RQ-')) {
    writeItemFile(files, severitySubjectPath(subjectId), subjectId, items('severity'));
    writeItemFile(files, colorSubjectPath(subjectId), subjectId, items('color'));
    writeItemFile(files, internalDamageSubjectPath(subjectId), subjectId, items('internal_damage'));
    const zones = annotations
      .filter((item) => item.kind === 'viability' && item.key.startsWith('IV-') && typeof item.body.annotation_id === 'string')
      .sort((left, right) => left.key.localeCompare(right.key))
      .map((item) => item.body);
    const parts = annotations
      .filter((item) => item.kind === 'intervention' && item.key.startsWith('IR-') && typeof item.body.annotation_id === 'string')
      .sort((left, right) => left.key.localeCompare(right.key))
      .map((item) => item.body);
    if (zones.length > 0 || parts.length > 0) {
      files[interventionSubjectPath(subjectId)] = JSON.stringify({
        schema_version: INTERVENTION_SCHEMA_VERSION,
        contract_version: INTERVENTION_CONTRACT_VERSION,
        viability_scale: VIABILITY_SCALE_VERSION,
        subject_id: subjectId,
        zones,
        parts,
      });
    }
    return;
  }
  writeItemFile(files, colorSubjectPath(subjectId), subjectId, items('color'));
  const paint = items('paint_scope');
  if (paint.length > 0) {
    files[paintScopeSubjectPath(subjectId)] = JSON.stringify({
      contract_version: 'paint-scope-v1',
      subject_id: subjectId,
      items: paint,
    });
  }
}

function writeItemFile(files: Record<string, string>, path: string, subjectId: string, items: Record<string, unknown>[]): void {
  if (items.length === 0) return;
  files[path] = JSON.stringify({ subject_id: subjectId, items });
}

function photoManifest(photo: HumanPhotograph): Record<string, unknown> {
  const manifest: Record<string, unknown> = {
    photo_id: photo.photoId,
    case_id: photo.subjectId,
    content_sha256: photo.contentSha256,
    storage_status: photo.storageStatus,
  };
  if (photo.assetPublicId) manifest.asset_public_id = photo.assetPublicId;
  if (photo.assetVersion != null) manifest.asset_version = photo.assetVersion;
  if (photo.mimeType) manifest.mime_type = photo.mimeType;
  if (photo.sizeBytes != null) manifest.size_bytes = photo.sizeBytes;
  if (photo.deliveryType) manifest.delivery_type = photo.deliveryType;
  if (photo.storageProvider) manifest.storage_provider = photo.storageProvider;
  return manifest;
}

function documentPath(subjectId: string): string {
  if (subjectId.startsWith('AF-')) return `data/cases/${subjectId}.json`;
  if (subjectId.startsWith('RQ-')) return `data/repairs/quotes/${subjectId}.json`;
  return `data/commercial/quotes/${subjectId}.json`;
}

function objectOf(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    try {
      return objectOf(JSON.parse(value) as unknown);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function photographLocator(
  manifest: Record<string, unknown>,
  subjectId: string,
  photoId: string,
  storedSha: string,
  storedPublicId: string | null,
): PhotographLocator | null {
  if (manifest.photo_id !== photoId || manifest.case_id !== subjectId) return null;
  if (manifest.content_sha256 !== storedSha || !/^[a-f0-9]{64}$/.test(storedSha)) return null;
  const mime = manifest.mime_type;
  if (mime !== 'image/jpeg' && mime !== 'image/png' && mime !== 'image/webp') return null;
  const version = Number(manifest.asset_version);
  const size = Number(manifest.size_bytes);
  const publicId = typeof manifest.asset_public_id === 'string' ? manifest.asset_public_id : '';
  const canonical = `pegazuz_calibration/${subjectId}/${storedSha.slice(0, 32)}`;
  const owned = manifest.storage_provider === 'cloudinary'
    && manifest.storage_status === 'verified'
    && manifest.delivery_type === 'authenticated'
    && Number.isInteger(version) && version > 0
    && Number.isInteger(size) && size > 0 && size <= 5_242_880
    && publicId === canonical
    && publicId === storedPublicId
    && !publicId.includes('probe')
    && !publicId.includes('AF-900');
  if (!owned) return null;
  return {
    mimeType: mime,
    assetVersion: version,
    sizeBytes: size,
    deliveryType: 'authenticated',
    storageProvider: 'cloudinary',
    assetPublicId: publicId,
  };
}

export async function prepareHumanReadProjection(
  source: ReadOnlyArchive,
  photographs: HumanPhotograph[],
): Promise<{
  sources: Record<string, string>;
  photographs: Array<{ photo: HumanPhotograph; locator: PhotographLocator | null }>;
}> {
  const sources: Record<string, string> = {};
  for (const path of READ_SOURCE_PATHS) {
    const text = await source.read(path);
    if (text == null || text.length < 2 || text.length > 262_144) {
      throw new Error('calibration relational: falta un índice de lectura.');
    }
    const parsed = objectOf(JSON.parse(text) as unknown);
    if (!parsed) throw new Error('calibration relational: el índice de lectura no es un objeto.');
    sources[path] = text;
  }
  const prepared: Array<{ photo: HumanPhotograph; locator: PhotographLocator | null }> = [];
  for (const photo of photographs) {
    if (!photo.subjectId.startsWith('AF-') || Number(photo.subjectId.slice(3)) >= SYNTHETIC_SUBJECT_BAND) continue;
    const text = await source.read(`data/photos/${photo.subjectId}/${photo.photoId}.json`);
    const manifest = text ? objectOf(JSON.parse(text) as unknown) : null;
    const locator = manifest
      ? photographLocator(manifest, photo.subjectId, photo.photoId, photo.contentSha256, photo.assetPublicId)
      : null;
    prepared.push({ photo, locator });
  }
  return { sources, photographs: prepared };
}

export async function writeHumanReadProjection(
  db: SqlRunner,
  plan: Awaited<ReturnType<typeof prepareHumanReadProjection>>,
): Promise<{ sourcesStored: number; sourcesReused: number; photosUpdated: number; photosReused: number; photosSkipped: number; photosConflict: number }> {
  await applyReadProjectionSchema(db);
  let sourcesStored = 0;
  let sourcesReused = 0;
  for (const [path, body] of Object.entries(plan.sources)) {
    const existing = await db.query<Array<{ body: string }>>(
      `SELECT body FROM calibration.read_source WHERE path = $1`,
      [path],
    );
    if (existing.length === 0) {
      await db.query(
        `INSERT INTO calibration.read_source (path, body) VALUES ($1, $2)`,
        [path, body],
      );
      sourcesStored += 1;
      continue;
    }
    if (existing[0].body === body) {
      sourcesReused += 1;
      continue;
    }
    throw new Error('calibration relational: el índice de lectura ya guardado difiere del origen.');
  }
  let photosUpdated = 0;
  let photosReused = 0;
  let photosSkipped = 0;
  let photosConflict = 0;
  for (const item of plan.photographs) {
    if (!item.locator) {
      photosSkipped += 1;
      continue;
    }
    if (item.photo.storageStatus !== 'verified') {
      photosSkipped += 1;
      continue;
    }
    const locator = item.locator;
    const filled = item.photo.mimeType != null
      || item.photo.assetVersion != null
      || item.photo.sizeBytes != null
      || item.photo.deliveryType != null
      || item.photo.storageProvider != null;
    const same = item.photo.mimeType === locator.mimeType
      && item.photo.assetVersion === locator.assetVersion
      && item.photo.sizeBytes === locator.sizeBytes
      && item.photo.deliveryType === locator.deliveryType
      && item.photo.storageProvider === locator.storageProvider;
    if (same && filled) {
      photosReused += 1;
      continue;
    }
    if (filled) {
      photosConflict += 1;
      continue;
    }
    const updated = await db.query<Array<{ subject_id: string }>>(
      `UPDATE calibration.photograph
          SET mime_type = $4,
              size_bytes = $5,
              asset_version = $6,
              delivery_type = $7,
              storage_provider = $8
        WHERE subject_id = $1
          AND photo_id = $2
          AND content_sha256 = $3
          AND asset_public_id = $9
          AND storage_status = 'verified'
          AND mime_type IS NULL
          AND size_bytes IS NULL
          AND asset_version IS NULL
          AND delivery_type IS NULL
          AND storage_provider IS NULL
          AND subject_id IN (
            SELECT subject_id FROM calibration.source_document WHERE record_class = 'human_verified'
          )
        RETURNING subject_id`,
      [
        item.photo.subjectId,
        item.photo.photoId,
        item.photo.contentSha256,
        locator.mimeType,
        locator.sizeBytes,
        locator.assetVersion,
        locator.deliveryType,
        locator.storageProvider,
        locator.assetPublicId,
      ],
    );
    if (updated.length === 1) photosUpdated += 1;
    else photosConflict += 1;
  }
  return { sourcesStored, sourcesReused, photosUpdated, photosReused, photosSkipped, photosConflict };
}

export async function applyHumanReadProjection(
  env: NodeJS.ProcessEnv,
  source: ReadOnlyArchive,
  db: SqlRunner,
  githubRevision: string,
): Promise<{
  reader: 'github';
  writer: 'github';
  githubWrites: 0;
  photoDownloads: 0;
  fingerprint: string;
  sourcesStored: number;
  sourcesReused: number;
  photosUpdated: number;
  photosReused: number;
  photosSkipped: number;
  photosConflict: number;
}> {
  if (!readProjectionIsOpen(env)) {
    throw new Error('calibration relational: la proyección de lectura no está autorizada.');
  }
  const stores = resolveCalibrationStores(env);
  if (stores.read !== 'github' || stores.write !== 'github') {
    throw new Error('calibration relational: la proyección solo corre con lectura y escritura en GitHub.');
  }
  const before = await projectHumanCorpus(db);
  const cutMatches = githubRevision === before.storedRevision
    && githubRevision === STAGING_HUMAN_REVISION
    && before.fingerprint === STAGING_HUMAN_FINGERPRINT
    && before.syntheticBand === 0
    && before.channels.af === HUMAN_CORPUS_CONTRACT.af
    && before.channels.rq === HUMAN_CORPUS_CONTRACT.rq
    && before.channels.cq === HUMAN_CORPUS_CONTRACT.cq;
  if (!cutMatches) {
    throw new Error('calibration relational: la proyección se detiene porque el corte humano cambió.');
  }
  await applyReadProjectionSchema(db);
  const photographs = await db.query<Array<{
    subject_id: string;
    photo_id: string;
    content_sha256: string;
    storage_status: string;
    asset_public_id: string | null;
    asset_version: number | null;
    mime_type: HumanPhotograph['mimeType'];
    size_bytes: number | null;
    delivery_type: string | null;
    storage_provider: string | null;
  }>>(
    `SELECT p.subject_id, p.photo_id, p.content_sha256, p.storage_status, p.asset_public_id, p.asset_version,
            p.mime_type, p.size_bytes, p.delivery_type, p.storage_provider
       FROM calibration.photograph p
       JOIN calibration.source_document d ON d.subject_id = p.subject_id
      WHERE d.record_class = 'human_verified'
      ORDER BY p.subject_id, p.photo_id`,
  );
  const plan = await prepareHumanReadProjection(source, photographs.map(photographRow));
  await db.query('BEGIN');
  try {
    const written = await writeHumanReadProjection(db, plan);
    const after = await projectHumanCorpus(db);
    if (after.fingerprint !== before.fingerprint) {
      throw new Error('calibration relational: la proyección no puede cambiar la huella de los documentos.');
    }
    await db.query('COMMIT');
    return {
      reader: 'github',
      writer: 'github',
      githubWrites: 0,
      photoDownloads: 0,
      fingerprint: after.fingerprint,
      ...written,
    };
  } catch (err) {
    await db.query('ROLLBACK');
    throw err;
  }
}

async function applyReadProjectionSchema(db: SqlRunner): Promise<void> {
  await applySqlFile(db, '004_calibration_read_projection.sql');
}

async function applySqlFile(db: SqlRunner, file: string): Promise<void> {
  const sql = readFileSync(join(__dirname, file), 'utf8');
  for (const statement of sql.split(';')) {
    const command = statement.trim();
    if (!command || !/\b(ALTER|CREATE)\b/i.test(command)) continue;
    await db.query(command);
  }
}

export const CATALOG_EVIDENCE_SUBJECTS = ['CQ-900001', 'CQ-900024'] as const;

const CATALOG_EVIDENCE_LABELS: Record<(typeof CATALOG_EVIDENCE_SUBJECTS)[number], string> = {
  'CQ-900001': 'cal-023',
  'CQ-900024': 'cal-024b',
};

export function catalogEvidenceReadPath(path: string): boolean {
  return /^data\/commercial\/quotes\/CQ-9000(01|24)\.json$/.test(path)
    || /^data\/evidence\/commercial\/CQ-9000(01|24)\/(?:index\.json|manifests\/EV-\d{6}\.json|reviews\/RV-\d{6}\.json)$/.test(path);
}

export function catalogEvidenceProjectionIsOpen(env: NodeJS.ProcessEnv): boolean {
  const value = (name: string) => String(env[name] ?? '').trim().toLowerCase();
  const read = value('CALIBRATION_READ_STORE');
  const write = value('CALIBRATION_WRITE_STORE');
  return value('PEGAZUZ_ENV') === 'staging'
    && value('DB_SYNCHRONIZE') === 'false'
    && value('CALIBRATION_PG_WRITE') !== 'yes'
    && value('CALIBRATION_DUAL_WRITE') !== 'yes'
    && value('CALIBRATION_PG_HUMAN_COPY') !== 'yes'
    && value('CALIBRATION_HUMAN_COPY_CONFIRMED') !== 'github-readonly'
    && (read === 'shadow' || read === 'github' || read === '')
    && (write === 'github' || write === '')
    && value('RAILWAY_ENVIRONMENT_NAME') !== 'production'
    && value('RAILWAY_SERVICE_NAME') === 'pegazuz-backend-staging';
}

export type CatalogEvidencePlan = {
  files: Record<string, string>;
  blocked: Array<{ subjectId: string; evidenceId: string | null; reason: 'missing' | 'contradiction' | 'not_catalog' }>;
  verified: number;
};

export async function prepareCatalogEvidenceProjection(source: ReadOnlyArchive): Promise<CatalogEvidencePlan> {
  const files: Record<string, string> = {};
  const blocked: CatalogEvidencePlan['blocked'] = [];
  let verified = 0;
  for (const subjectId of CATALOG_EVIDENCE_SUBJECTS) {
    const quoteText = await source.read(`data/commercial/quotes/${subjectId}.json`);
    const quote = quoteText ? objectOf(JSON.parse(quoteText)) : null;
    const lines = Array.isArray(quote?.lines) ? quote.lines.length : 0;
    const lineItems = Array.isArray(quote?.line_items) ? quote.line_items.length : 0;
    if (!quote) {
      blocked.push({ subjectId, evidenceId: null, reason: 'missing' });
      continue;
    }
    if (quote.synthetic !== CATALOG_EVIDENCE_LABELS[subjectId] || quote.quote_id !== subjectId || lines > 0 || lineItems > 0) {
      blocked.push({ subjectId, evidenceId: null, reason: 'not_catalog' });
      continue;
    }
    const indexText = await source.read(`data/evidence/commercial/${subjectId}/index.json`);
    const index = indexText ? objectOf(JSON.parse(indexText)) : null;
    const items = Array.isArray(index?.items) ? index.items : null;
    if (!index || index.subject_id !== subjectId || !items) {
      blocked.push({ subjectId, evidenceId: null, reason: 'missing' });
      continue;
    }
    const quotePath = `data/commercial/quotes/${subjectId}.json`;
    const indexPath = `data/evidence/commercial/${subjectId}/index.json`;
    files[quotePath] = quoteText as string;
    files[indexPath] = indexText as string;
    for (const entry of items) {
      const item = objectOf(entry);
      const evidenceId = typeof item?.evidence_id === 'string' ? item.evidence_id : null;
      if (!item || item.state !== 'verified' || !evidenceId) continue;
      const manifestPath = `data/evidence/commercial/${subjectId}/manifests/${evidenceId}.json`;
      const manifestText = await source.read(manifestPath);
      const target = manifestText ? evidenceByteTarget(manifestText, subjectId, evidenceId) : null;
      const reviewPath = target ? `data/evidence/commercial/${subjectId}/reviews/${target.reviewId}.json` : '';
      const reviewText = reviewPath ? await source.read(reviewPath) : null;
      const reviewOk = Boolean(target && reviewText && evidenceReviewMatches(
        reviewText,
        subjectId,
        target.reviewId,
        target.sha256,
        evidenceId,
        target.actorKey,
        target.receivedSha256,
      ));
      if (!manifestText || !target || !reviewText || !reviewOk || !catalogEvidenceReadPath(manifestPath) || !catalogEvidenceReadPath(reviewPath)) {
        blocked.push({ subjectId, evidenceId, reason: manifestText && target && reviewText ? 'contradiction' : 'missing' });
        continue;
      }
      files[manifestPath] = manifestText;
      files[reviewPath] = reviewText;
      verified += 1;
    }
  }
  return { files, blocked, verified };
}

export async function writeCatalogEvidenceProjection(
  db: SqlRunner,
  plan: CatalogEvidencePlan,
): Promise<{ stored: number; reused: number; blocked: number }> {
  const constraint = await db.query<Array<{ def: string }>>(
    `SELECT pg_get_constraintdef(oid) AS def
       FROM pg_constraint
      WHERE conrelid = 'calibration.read_source'::regclass AND contype = 'c'`,
  );
  const ready = constraint.some((row) => String(row.def ?? '').includes('CQ-9000(01|24)'));
  if (!ready) await applySqlFile(db, '005_calibration_catalog_evidence.sql');
  let stored = 0;
  let reused = 0;
  let blocked = plan.blocked.length;
  for (const [path, body] of Object.entries(plan.files)) {
    if (!catalogEvidenceReadPath(path) || body.length < 2 || body.length > 262_144) {
      blocked += 1;
      continue;
    }
    const existing = await db.query<Array<{ body: string }>>(
      `SELECT body FROM calibration.read_source WHERE path = $1`,
      [path],
    );
    if (existing.length === 0) {
      await db.query(
        `INSERT INTO calibration.read_source (path, body) VALUES ($1, $2)`,
        [path, body],
      );
      stored += 1;
      continue;
    }
    if (existing[0].body === body) {
      reused += 1;
      continue;
    }
    blocked += 1;
  }
  return { stored, reused, blocked };
}

export async function applyCatalogEvidenceProjection(
  env: NodeJS.ProcessEnv,
  source: ReadOnlyArchive,
  db: SqlRunner,
  githubRevision: string,
): Promise<{
  reader: 'github';
  writer: 'github';
  githubWrites: 0;
  stored: number;
  reused: number;
  blocked: number;
  verified: number;
}> {
  if (!catalogEvidenceProjectionIsOpen(env)) {
    throw new Error('calibration relational: la evidencia de catálogo no está autorizada.');
  }
  const stores = resolveCalibrationStores(env);
  if (stores.write !== 'github' || (stores.read !== 'shadow' && stores.read !== 'github')) {
    throw new Error('calibration relational: la evidencia de catálogo conserva la lectura en sombra y la escritura en GitHub.');
  }
  const before = await projectHumanCorpus(db);
  const inventory = await loadHumanInventory(db);
  const guard = await humanCorpusGuard(db);
  const cutMatches = githubRevision === before.storedRevision
    && githubRevision === STAGING_HUMAN_REVISION
    && before.fingerprint === STAGING_HUMAN_FINGERPRINT
    && before.syntheticBand === 0
    && inventory.lines === HUMAN_CORPUS_CONTRACT.lines
    && inventory.photographs === HUMAN_CORPUS_CONTRACT.photographs
    && inventory.duplicateLines === 0
    && inventory.proposed === HUMAN_CORPUS_CONTRACT.proposed
    && inventory.pending === HUMAN_CORPUS_CONTRACT.pending
    && inventory.recorded === HUMAN_CORPUS_CONTRACT.recorded
    && guard.annotations === HUMAN_CORPUS_CONTRACT.proposed + HUMAN_CORPUS_CONTRACT.pending + HUMAN_CORPUS_CONTRACT.recorded
    && guard.synthetics === 1000
    && guard.catalogSubjects === 0;
  if (!cutMatches) {
    throw new Error('calibration relational: la evidencia de catálogo se detiene porque el corte humano cambió.');
  }
  const plan = await prepareCatalogEvidenceProjection(source);
  await db.query('BEGIN');
  try {
    const written = await writeCatalogEvidenceProjection(db, plan);
    const after = await projectHumanCorpus(db);
    const afterGuard = await humanCorpusGuard(db);
    if (
      after.fingerprint !== before.fingerprint
      || afterGuard.annotations !== guard.annotations
      || afterGuard.synthetics !== guard.synthetics
      || afterGuard.catalogSubjects !== 0
      || afterGuard.lines !== guard.lines
    ) {
      throw new Error('calibration relational: la evidencia de catálogo no puede cambiar los expedientes humanos.');
    }
    await db.query('COMMIT');
    return {
      reader: 'github',
      writer: 'github',
      githubWrites: 0,
      stored: written.stored,
      reused: written.reused,
      blocked: written.blocked,
      verified: plan.verified,
    };
  } catch (err) {
    await db.query('ROLLBACK');
    throw err;
  }
}

async function humanCorpusGuard(db: SqlRunner): Promise<{
  annotations: number;
  synthetics: number;
  catalogSubjects: number;
  lines: number;
}> {
  const annotations = await db.query<Array<{ n: number }>>(
    `SELECT count(*)::int AS n
       FROM calibration.annotation a
       JOIN calibration.source_document d ON d.subject_id = a.subject_id
      WHERE d.record_class = 'human_verified'`,
  );
  const synthetics = await db.query<Array<{ n: number }>>(
    `SELECT count(*)::int AS n
       FROM calibration.source_document
      WHERE record_class <> 'human_verified'`,
  );
  const catalogSubjects = await db.query<Array<{ n: number }>>(
    `SELECT count(*)::int AS n
       FROM calibration.source_document
      WHERE subject_id IN ('CQ-900001', 'CQ-900024')`,
  );
  const lines = await db.query<Array<{ n: number }>>(
    `SELECT count(*)::int AS n
       FROM calibration.line_item l
       JOIN calibration.source_document d ON d.subject_id = l.subject_id
      WHERE d.record_class = 'human_verified'`,
  );
  return {
    annotations: Number(annotations[0]?.n ?? 0),
    synthetics: Number(synthetics[0]?.n ?? 0),
    catalogSubjects: Number(catalogSubjects[0]?.n ?? 0),
    lines: Number(lines[0]?.n ?? 0),
  };
}

function photographRow(row: {
  subject_id: string;
  photo_id: string;
  content_sha256: string;
  storage_status: string;
  asset_public_id: string | null;
  asset_version: number | null;
  mime_type: HumanPhotograph['mimeType'];
  size_bytes: number | null;
  delivery_type: string | null;
  storage_provider: string | null;
}): HumanPhotograph {
  return {
    subjectId: row.subject_id,
    photoId: row.photo_id,
    contentSha256: row.content_sha256,
    storageStatus: row.storage_status,
    assetPublicId: row.asset_public_id,
    assetVersion: row.asset_version == null ? null : Number(row.asset_version),
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes == null ? null : Number(row.size_bytes),
    deliveryType: row.delivery_type,
    storageProvider: row.storage_provider,
  };
}
