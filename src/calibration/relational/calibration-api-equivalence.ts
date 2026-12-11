import { createHash } from 'node:crypto';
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
  type QueryList,
} from '../calibration-query';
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
import type { SqlRunner } from './calibration-relational';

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
};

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
  const [documents, annotations, photographs] = await Promise.all([
    db.query<Array<DocumentRow & { original_json: unknown }>>(
      `SELECT subject_id, channel, corpus, document_sha256, original_json
         FROM calibration.source_document
        WHERE record_class = 'human_verified'
        ORDER BY subject_id`,
    ),
    db.query<Array<{ subject_id: string; kind: HumanAnnotation['kind']; annotation_key: string; state: HumanAnnotation['state']; body: unknown }>>(
      `SELECT a.subject_id, a.kind, a.annotation_key, a.state, a.body
         FROM calibration.annotation a
         JOIN calibration.source_document d ON d.subject_id = a.subject_id
        WHERE d.record_class = 'human_verified'
        ORDER BY a.subject_id, a.kind, a.annotation_key`,
    ),
    db.query<Array<{ subject_id: string; photo_id: string; content_sha256: string; storage_status: string; asset_public_id: string | null; asset_version: number | null }>>(
      `SELECT p.subject_id, p.photo_id, p.content_sha256, p.storage_status, p.asset_public_id, p.asset_version
         FROM calibration.photograph p
         JOIN calibration.source_document d ON d.subject_id = p.subject_id
        WHERE d.record_class = 'human_verified'
        ORDER BY p.subject_id, p.photo_id`,
    ),
  ]);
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
      mimeType: null,
      sizeBytes: null,
      deliveryType: null,
      storageProvider: null,
    })),
    evidence: null,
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
  files['data/repairs/index.json'] = JSON.stringify(opportunityIndex(snapshot.documents, 'rq'));
  files['data/commercial/index.json'] = JSON.stringify(opportunityIndex(snapshot.documents, 'cq'));
  if (snapshot.evidence) {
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

export function archiveFromHumanSnapshot(snapshot: HumanReadSnapshot): CalibrationArchive {
  const files = filesOfHumanSnapshot(snapshot);
  return {
    async read(path: string) {
      return files[path] ?? null;
    },
    async photo() {
      throw new CalibrationQueryError('unavailable');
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
