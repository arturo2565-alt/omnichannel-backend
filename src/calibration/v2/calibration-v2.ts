import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { confirmArchiveChecksum } from '../calibration-engine';
import { validateCalibrationImage } from '../calibration-image-archive.service';
import type { CloudinaryGateway, CloudinaryReceipt } from '../calibration-cloudinary-archive';
import { extractHumanIntake, readQuotedJoints } from '../intake-extract';
import { auditQuoteMoney, interpretSemanticProposal, semanticPayload, type SemanticReading } from '../intake-semantic';
import type { SqlRunner } from '../relational/calibration-relational';

/**
 * PEG-CAL-V2. Flujo aislado para expedientes nuevos.
 * No está registrado en Nest, no escribe el corpus Heritage y no llama a un modelo en red.
 * El esquema se aplica solo cuando un ensayo invoca ensureV2Schema.
 */

export const V2_SYNTHETIC_FLOOR = 800_000;
/** Namespace del lock. El segundo argumento es la identidad, no un candado global. */
export const V2_ADVISORY_LOCK = 80202;
export const V2_KEY_LOCK = 80203;

export const BACKUP_BOUNDARY = {
  innerMagic: 'PGZ1',
  envelopeMagic: 'PGZ2',
  aad: 'pegazuz-staging-postgres-v1',
  cipher: 'AES-256-GCM',
  keyWrap: 'RSA-OAEP-SHA256',
  outboxIsBackup: false,
} as const;

export const V1_REGISTER_STEPS = [
  'preparar',
  'escribir expediente en GitHub',
  'escribir índice en GitHub',
  'verificar fotografía',
  'invalidar frescura',
] as const;

export const V2_REUSE = {
  keep: [
    'extractHumanIntake',
    'interpretSemanticProposal',
    'validateCalibrationImage',
    'staging-backup-crypto',
    'quote-authority',
    'calibration-human-incremental',
  ],
  adapt: [
    'certifyDynamicCoverage',
    'intake session review token',
    'Cloudinary authenticated archive',
  ],
  retireFromHotPath: [
    'fixed STAGING_HUMAN_REVISION as the only readable cut',
    'GitHub as the transactional writer of new V2 cases',
    'full human migration after every registration',
  ],
} as const;

export const V2_SCHEMA_FILE = '008_calibration_v2.sql';
export const V2_SCHEMA_SQL = readFileSync(join(__dirname, V2_SCHEMA_FILE), 'utf8');

export type V2Preparation = {
  disposition: 'listo_para_revision' | 'requiere_correccion';
  reviewToken: string;
  originTextSha256: string;
  make: string | null;
  model: string | null;
  year: number | null;
  channel: 'af' | 'rq' | 'cq';
  lines: Array<{ lineId: string; part: string; treatment: string | null; priceMxn: number; evidence: string; charge: 'work' | 'replacement_part' }>;
  declaredTotalMxn: number | null;
  calculatedTotalMxn: number;
  discountMxn: number;
  jointPrices: number;
  joints: Array<{ jointId: string; priceMxn: number; evidence: string; treatment: string | null; parts: string[] }>;
  conditionMxn: number;
  requiredPhotos: number;
  gaps: string[];
  proposals: Array<{ field: string; value: string | number; authority: 'model_proposal' | 'catalog_inference' }>;
  modelAuthority: false;
};

export const V2_PHOTO_PREFIX = 'pegazuz_calibration_v2';

export type V2PhotoGateway = {
  upload(input: { publicId: string; bytes: Buffer }): Promise<{ publicId: string; type?: string; resourceType?: string }>;
  download(publicId: string): Promise<Buffer>;
  list?(): Promise<string[]>;
  remove?(publicId: string): Promise<void>;
};

export type V2PhotoStore = V2PhotoGateway | CloudinaryGateway;

type StoredCase = {
  subjectId: string;
  sourceCaseKey: string;
  documentSha256: string;
  declaredTotalMxn: number | null;
  calculatedTotalMxn: number;
  make: string | null;
  model: string | null;
  year: number | null;
  provenance: 'human' | 'synthetic';
  channel: 'af' | 'rq' | 'cq';
  version: number;
  discountMxn: number;
  jointPrices: number;
  archiveStatus: string;
  approvalState: string;
};

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function subjectNumber(subjectId: string): number | null {
  const match = /^(AF|RQ|CQ)-(\d{6})$/.exec(subjectId);
  return match ? Number(match[2]) : null;
}

export function classifyV2Subject(input: {
  subjectId: string;
  provenance: 'human' | 'synthetic';
  sourceCaseKey: string;
  heritageIds?: readonly string[];
}): 'heritage' | 'v2' | 'rejected' {
  if (subjectNumber(input.subjectId) == null) return 'rejected';
  if (
    input.provenance === 'human'
    || input.sourceCaseKey.startsWith('human:')
    || (input.heritageIds ?? []).includes(input.subjectId)
  ) return 'heritage';
  if (input.provenance === 'synthetic' && input.sourceCaseKey.startsWith('synthetic:')) return 'v2';
  return 'rejected';
}

export function assertV2Subject(subjectId: string, provenance: 'human' | 'synthetic' = 'synthetic', sourceCaseKey = 'synthetic:v2', heritageIds: readonly string[] = []): void {
  const kind = classifyV2Subject({ subjectId, provenance, sourceCaseKey, heritageIds });
  if (kind !== 'v2') {
    throw new Error(kind === 'heritage'
      ? 'calibration v2: un expediente Heritage no se registra por esta vía.'
      : 'calibration v2: la procedencia del expediente no está declarada.');
  }
}

export function v2SchemaStatements(script = V2_SCHEMA_SQL): string[] {
  const parts: string[] = [];
  let current = '';
  let tag: string | null = null;
  for (const line of script.split('\n')) {
    current += `${line}\n`;
    if (tag) {
      if (line.includes(tag)) {
        tag = null;
        if (line.trim().endsWith(';')) {
          parts.push(current.trim());
          current = '';
        }
      }
      continue;
    }
    const open = line.match(/\$[A-Za-z0-9_]*\$/);
    if (open && line.indexOf(open[0]) === line.lastIndexOf(open[0])) {
      tag = open[0];
      continue;
    }
    if (line.trim().endsWith(';')) {
      parts.push(current.trim());
      current = '';
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

export async function ensureV2Schema(db: SqlRunner): Promise<void> {
  if (/\bDROP\b|\bTRUNCATE\b|\bsource_document\b|\bALTER TABLE calibration\./i.test(V2_SCHEMA_SQL)) {
    throw new Error('calibration v2: el esquema no puede alterar el corpus existente.');
  }
  for (const statement of v2SchemaStatements()) await db.query(statement);
}

export function prepareV2Intake(text: string, proposal: unknown | null = null, photoCount = 0): V2Preparation {
  const draft = extractHumanIntake(text, photoCount, '');
  const reading = proposal == null ? null : interpretSemanticProposal(proposal, text);
  const money = auditQuoteMoney(text);
  const quoted = readQuotedJoints(text);
  const jointEvidence = new Set(quoted.joints.map((joint) => joint.evidence));
  const channelFromJoints = quoted.joints.length > 0 && quoted.incomplete === 0;
  const channel = channelFromJoints
    ? (photoCount > 0 ? 'af' : 'rq')
    : (draft.channel === 'af' || draft.channel === 'rq' || draft.channel === 'cq' ? draft.channel : 'rq');
  const cited = assignEvidence(text, draft.lines);
  const lines = draft.lines.flatMap((line, index) => {
    const evidence = cited[index] ?? '';
    if (/^(descuento|bonificacion|anticipo|enganche)$/i.test(foldText(line.part))) return [];
    if (/^\s*(descuento|bonificacion|anticipo|enganche)\b/i.test(evidence)) return [];
    if (jointEvidence.has(evidence)) return [];
    return [{
      lineId: '',
      part: line.part,
      treatment: line.treatment,
      priceMxn: line.priceMxn,
      evidence,
      charge: line.charge,
    }];
  }).map((line, index) => ({ ...line, lineId: `L${String(index + 1).padStart(2, '0')}` }));
  const joints = quoted.joints.map((joint, index) => ({
    jointId: `J${String(index + 1).padStart(2, '0')}`,
    priceMxn: joint.priceMxn,
    evidence: joint.evidence,
    treatment: joint.treatment,
    parts: joint.parts,
  }));
  const calculatedTotalMxn = lines.reduce((sum, line) => sum + line.priceMxn, 0) + joints.reduce((sum, joint) => sum + joint.priceMxn, 0);
  const discountMxn = money.discounts.reduce((sum, amount) => sum + amount, 0);
  const conditionMxn = money.conditionAmounts.reduce((sum, amount) => sum + amount, 0);
  const declaredTotalMxn = draft.totalSource === 'human_declaration' ? draft.totalMxn : money.declared;
  const explainedByDiscount = declaredTotalMxn != null && discountMxn > 0 && declaredTotalMxn === calculatedTotalMxn - discountMxn;
  const explainedByCondition = conditionMxn > 0 && declaredTotalMxn != null && declaredTotalMxn === calculatedTotalMxn;
  const blocking = draft.gaps.filter((gap) => (
    (gap === 'total_distinto' && !explainedByDiscount && !explainedByCondition)
    || gap === 'importe_duplicado'
    || gap === 'importe_omitido'
    || gap === 'precio_no_entero'
    || (gap === 'canal_ambiguo' && !channelFromJoints)
    || ((gap === 'partida_no_leida' || gap === 'extraccion_incompleta') && !explainedByCondition && !explainedByDiscount && !channelFromJoints)
  ));
  if (lines.some((line) => line.evidence.length === 0)) blocking.push('cita_ausente');
  if (reading && (reading.omittedAmounts > 0 || reading.gaps.includes('importe_sin_respaldo') || (reading.gaps.includes('total_distinto') && !explainedByDiscount))) {
    blocking.push('lectura_sin_respaldo');
  }
  if (quoted.incomplete > 0) blocking.push('precio_conjunto');
  const ready = blocking.length === 0 && (lines.length > 0 || joints.length > 0 || (channel === 'cq' && declaredTotalMxn != null));
  const proposals = proposalsOf(reading);
  const body = {
    text: sha256(text),
    vehicle: draft.vehicle,
    lines,
    declaredTotalMxn,
    calculatedTotalMxn,
    discountMxn,
    jointPrices: money.jointPrices,
    joints,
    conditionMxn,
    proposal: proposalMark(proposal),
  };
  return {
    disposition: ready ? 'listo_para_revision' : 'requiere_correccion',
    reviewToken: sha256(JSON.stringify(body)),
    originTextSha256: body.text,
    channel,
    make: draft.vehicle.make,
    model: draft.vehicle.model,
    year: draft.vehicle.year,
    lines,
    declaredTotalMxn,
    calculatedTotalMxn,
    discountMxn,
    jointPrices: money.jointPrices,
    joints,
    conditionMxn,
    requiredPhotos: channel === 'af' ? Math.max(photoCount, 1) : 0,
    gaps: [...new Set([...draft.gaps.filter((gap) => (
      (gap !== 'total_distinto' || (!explainedByDiscount && !explainedByCondition))
      && (gap !== 'canal_ambiguo' || !channelFromJoints)
      && ((gap !== 'partida_no_leida' && gap !== 'extraccion_incompleta') || (!explainedByCondition && !explainedByDiscount && !channelFromJoints))
    )), ...blocking])],
    proposals,
    modelAuthority: false,
  };
}

function proposalMark(proposal: unknown): string {
  const payload = semanticPayload(proposal);
  if (payload == null) return 'none';
  return sha256(JSON.stringify(payload));
}

function foldText(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

function assignEvidence(text: string, lines: ReadonlyArray<{ part: string; priceMxn: number }>): string[] {
  const rows = text.split('\n').map((line) => line.trim());
  const used = new Set<number>();
  return lines.map((line) => {
    const needles = [String(line.priceMxn), line.priceMxn.toLocaleString('en-US')];
    const parts = foldText(line.part).split(/[^a-z0-9]+/).filter((token) => token.length > 3);
    const index = rows.findIndex((row, position) => {
      if (!row || used.has(position) || /^(?:total|descuento|bonificacion|anticipo|enganche)\b/i.test(row)) return false;
      if (!needles.some((needle) => row.includes(needle))) return false;
      const folded = foldText(row);
      return parts.every((token) => folded.includes(token));
    });
    if (index < 0) return '';
    used.add(index);
    return rows[index].replace(/^[\s\-*•]+/, '');
  });
}

export function syntheticPhotoPublicId(subjectId: string, photoId: string, contentSha256: string): string | null {
  if (!/^(AF|RQ|CQ)-(\d{6})$/.test(subjectId) || Number(subjectId.slice(3)) < V2_SYNTHETIC_FLOOR) return null;
  if (!/^IMG-\d{6}$/.test(photoId) || !/^[a-f0-9]{64}$/.test(contentSha256)) return null;
  const publicId = `${V2_PHOTO_PREFIX}/${subjectId}/${photoId}/${contentSha256.slice(0, 32)}`;
  return syntheticPhotoPublicIdAllowed(publicId, subjectId) ? publicId : null;
}

export function syntheticPhotoPublicIdAllowed(publicId: string, subjectId: string): boolean {
  if (publicId.includes('://') || publicId.includes('..') || publicId.includes('pegazuz_calibration/')) return false;
  if (publicId.startsWith('pegazuz_calibration_evidence/')) return false;
  return new RegExp(`^${V2_PHOTO_PREFIX}/${subjectId}/IMG-\\d{6}/[a-f0-9]{32}$`).test(publicId);
}

export function requiredPhotosFromKey(sourceCaseKey: string, channel: 'af' | 'rq' | 'cq'): number {
  const match = /:p(\d+)$/.exec(sourceCaseKey);
  if (match) return Number(match[1]);
  return channel === 'af' ? 1 : 0;
}

export function archiveStatusOf(input: {
  channel: 'af' | 'rq' | 'cq';
  requiredPhotos: number;
  photos: ReadonlyArray<{ storageStatus: string }>;
}): 'archived_private' | 'photos_pending' | 'incomplete' | 'not_required' {
  if (input.channel !== 'af' || input.requiredPhotos === 0) return 'not_required';
  if (input.photos.some((photo) => photo.storageStatus === 'failed')) return 'incomplete';
  const verified = input.photos.filter((photo) => photo.storageStatus === 'verified').length;
  return verified >= input.requiredPhotos ? 'archived_private' : 'photos_pending';
}

function proposalsOf(reading: SemanticReading | null): V2Preparation['proposals'] {
  if (!reading?.accepted) return [];
  const fields: V2Preparation['proposals'] = [];
  for (const item of reading.inferences) fields.push({ field: item.field, value: item.value, authority: 'catalog_inference' });
  const inferredMake = reading.inferences.some((item) => item.field === 'vehicle.make');
  if (reading.vehicle.make && !inferredMake) fields.push({ field: 'vehicle.make', value: reading.vehicle.make, authority: 'model_proposal' });
  if (reading.vehicle.model) fields.push({ field: 'vehicle.model', value: reading.vehicle.model, authority: 'model_proposal' });
  if (reading.vehicle.year != null) fields.push({ field: 'vehicle.year', value: reading.vehicle.year, authority: 'model_proposal' });
  return fields;
}

function acceptedIdentity(
  preparation: V2Preparation,
  acceptedFields: readonly string[],
): { make: string | null; model: string | null; year: number | null } {
  const next = { make: preparation.make, model: preparation.model, year: preparation.year };
  for (const field of acceptedFields) {
    if (preparation.proposals.some((item) => item.field === `vehicle.${field}` && item.authority === 'catalog_inference')) {
      throw new Error('calibration v2: una inferencia no recibe autoridad humana.');
    }
    const proposal = preparation.proposals.find((item) => item.field === `vehicle.${field}` && item.authority === 'model_proposal');
    if (!proposal) continue;
    if (field === 'make' && typeof proposal.value === 'string' && next.make == null) next.make = proposal.value;
    if (field === 'model' && typeof proposal.value === 'string' && next.model == null) next.model = proposal.value;
    if (field === 'year' && typeof proposal.value === 'number' && next.year == null) next.year = proposal.value;
  }
  return next;
}

export function v2AdvisoryKeys(scope: 'subject' | 'source_key', value: string): [number, number] {
  const digest = createHash('sha256').update(`${scope}\0${value}`).digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

function uniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err != null && (err as { code?: string }).code === '23505';
}

export async function commitV2Case(db: SqlRunner, input: {
  subjectId: string;
  sourceCaseKey: string;
  text: string;
  preparation: V2Preparation;
  reviewToken: string;
  humanConfirmed: boolean;
  provenance?: 'human' | 'synthetic';
  heritageIds?: readonly string[];
  acceptedFields?: readonly string[];
  recordedAt: string;
}): Promise<{ status: 'created' | 'reused'; subjectId: string; version: number; sqlOps: number }> {
  try {
    return await commitUnlocked(db, input);
  } catch (err) {
    if (!uniqueViolation(err)) throw err;
    return commitUnlocked(db, input);
  }
}

async function commitUnlocked(db: SqlRunner, input: {
  subjectId: string;
  sourceCaseKey: string;
  text: string;
  preparation: V2Preparation;
  reviewToken: string;
  humanConfirmed: boolean;
  provenance?: 'human' | 'synthetic';
  heritageIds?: readonly string[];
  acceptedFields?: readonly string[];
  recordedAt: string;
}): Promise<{ status: 'created' | 'reused'; subjectId: string; version: number; sqlOps: number }> {
  const provenance = input.provenance ?? 'synthetic';
  assertV2Subject(input.subjectId, provenance, input.sourceCaseKey, input.heritageIds ?? []);
  let sqlOps = 0;
  const query = async <T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T> => {
    sqlOps += 1;
    return db.query<T>(sql, params);
  };
  if (input.preparation.modelAuthority !== false) {
    throw new Error('calibration v2: una inferencia no recibe autoridad humana.');
  }
  const identity = acceptedIdentity(input.preparation, input.acceptedFields ?? []);
  if (!input.humanConfirmed || input.reviewToken !== input.preparation.reviewToken || input.preparation.disposition !== 'listo_para_revision') {
    throw new Error('calibration v2: el expediente no está confirmado por una persona.');
  }
  const documentSha = sha256(JSON.stringify({
    subjectId: input.subjectId,
    sourceCaseKey: input.sourceCaseKey,
    origin: input.preparation.originTextSha256,
    identity,
    lines: input.preparation.lines,
    joints: input.preparation.joints,
    declared: input.preparation.declaredTotalMxn,
    calculated: input.preparation.calculatedTotalMxn,
  }));
  const archiveStatus = archiveStatusOf({
    channel: input.preparation.channel,
    requiredPhotos: input.preparation.requiredPhotos,
    photos: [],
  });
  await query('BEGIN');
  try {
    const subjectLock = v2AdvisoryKeys('subject', input.subjectId);
    const keyLock = v2AdvisoryKeys('source_key', input.sourceCaseKey);
    await query('SELECT pg_advisory_xact_lock($1, $2)', subjectLock);
    await query('SELECT pg_advisory_xact_lock($1, $2)', keyLock);
    const reserved = await query<Array<{ subject_id: string }>>(
      `SELECT subject_id FROM calibration_v2.v2_heritage_identity WHERE subject_id = $1`,
      [input.subjectId],
    );
    if (reserved.length > 0) throw new Error('calibration v2: un expediente Heritage no se registra por esta vía.');
    const existing = await query<Array<{ source_case_key: string; document_sha256: string; version: number }>>(
      `SELECT source_case_key, document_sha256, version FROM calibration_v2.v2_case WHERE subject_id = $1 OR source_case_key = $2`,
      [input.subjectId, input.sourceCaseKey],
    );
    if (existing.length > 0) {
      const same = existing[0].document_sha256 === documentSha && existing[0].source_case_key === input.sourceCaseKey;
      if (!same) throw new Error('sha_conflict');
      await query('COMMIT');
      return { status: 'reused', subjectId: input.subjectId, version: Number(existing[0].version ?? 1), sqlOps };
    }
    await query(
      `INSERT INTO calibration_v2.v2_case
        (subject_id, source_case_key, document_sha256, origin_text_sha256, provenance, channel, version, make, model, year, declared_total_mxn, calculated_total_mxn, discount_mxn, joint_prices, review_token, approval_state, archive_status, recorded_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
      [
        input.subjectId,
        input.sourceCaseKey,
        documentSha,
        input.preparation.originTextSha256,
        provenance,
        input.preparation.channel,
        1,
        identity.make,
        identity.model,
        identity.year,
        input.preparation.declaredTotalMxn,
        input.preparation.calculatedTotalMxn,
        input.preparation.discountMxn,
        input.preparation.jointPrices,
        input.preparation.reviewToken,
        'human_confirmed',
        archiveStatus,
        input.recordedAt,
      ],
    );
    for (const line of input.preparation.lines) {
      await query(
        `INSERT INTO calibration_v2.v2_line (subject_id, line_id, part, treatment, price_mxn, evidence, charge) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [input.subjectId, line.lineId, line.part, line.treatment, line.priceMxn, line.evidence, line.charge],
      );
    }
    for (const joint of input.preparation.joints) {
      if (joint.parts.length < 2) throw new Error('calibration v2: un precio conjunto incompleto no se registra.');
      await query(
        `INSERT INTO calibration_v2.v2_joint (subject_id, joint_id, price_mxn, evidence, treatment) VALUES ($1, $2, $3, $4, $5)`,
        [input.subjectId, joint.jointId, joint.priceMxn, joint.evidence, joint.treatment],
      );
      for (const part of joint.parts) {
        await query(
          `INSERT INTO calibration_v2.v2_joint_part (subject_id, joint_id, part) VALUES ($1, $2, $3)`,
          [input.subjectId, joint.jointId, part],
        );
      }
    }
    await query(
      `INSERT INTO calibration_v2.v2_outbox (id, subject_id, document_sha256, status, attempts) VALUES ($1, $2, $3, $4, $5)`,
      [`export:${input.subjectId}:${documentSha}`, input.subjectId, documentSha, 'pending', 0],
    );
    await query('COMMIT');
    return { status: 'created', subjectId: input.subjectId, version: 1, sqlOps };
  } catch (err) {
    await query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}

export async function archiveV2Photo(db: SqlRunner, gateway: V2PhotoStore, input: {
  subjectId: string;
  photoId: string;
  bytes: Buffer;
}): Promise<{ storageStatus: 'verified' | 'failed'; sha256: string; archiveStatus: string }> {
  let checked: { sha256: string; format: 'jpg' | 'png' | 'webp' };
  try {
    checked = validateCalibrationImage(input.bytes);
  } catch {
    return { storageStatus: 'failed', sha256: '', archiveStatus: 'incomplete' };
  }
  const publicId = syntheticPhotoPublicId(input.subjectId, input.photoId, checked.sha256);
  if (!publicId) return { storageStatus: 'failed', sha256: checked.sha256, archiveStatus: 'incomplete' };
  const verified = await verifySyntheticBytes(gateway, publicId, input.bytes, checked);
  const storageStatus = verified ? 'verified' : 'failed';
  await db.query('BEGIN');
  try {
    const caseRow = await db.query<Array<{ subject_id: string; channel: 'af' | 'rq' | 'cq'; source_case_key: string }>>(
      `SELECT subject_id, channel, source_case_key FROM calibration_v2.v2_case WHERE subject_id = $1 AND provenance = 'synthetic'`,
      [input.subjectId],
    );
    if (caseRow.length !== 1) throw new Error('calibration v2: la fotografía no tiene expediente.');
    const photos = await db.query<Array<{ photo_id: string; content_sha256: string; storage_status: string }>>(
      `SELECT photo_id, content_sha256, storage_status FROM calibration_v2.v2_photo WHERE subject_id = $1`,
      [input.subjectId],
    );
    const existing = photos.find((photo) => photo.photo_id === input.photoId);
    if (existing && existing.content_sha256 !== checked.sha256) {
      const archiveStatus = archiveStatusOf({
        channel: caseRow[0].channel,
        requiredPhotos: requiredPhotosFromKey(caseRow[0].source_case_key, caseRow[0].channel),
        photos: photos.map((photo) => ({ storageStatus: photo.storage_status })),
      });
      await db.query('COMMIT');
      return { storageStatus: 'failed', sha256: checked.sha256, archiveStatus };
    }
    if (existing) existing.storage_status = storageStatus;
    else photos.push({ photo_id: input.photoId, content_sha256: checked.sha256, storage_status: storageStatus });
    if (existing) {
      await db.query(
        `UPDATE calibration_v2.v2_photo SET storage_status = $3 WHERE subject_id = $1 AND photo_id = $2 AND content_sha256 = $4`,
        [input.subjectId, input.photoId, storageStatus, checked.sha256],
      );
    } else {
      await db.query(
        `INSERT INTO calibration_v2.v2_photo (subject_id, photo_id, content_sha256, storage_status) VALUES ($1, $2, $3, $4)`,
        [input.subjectId, input.photoId, checked.sha256, storageStatus],
      );
    }
    const archiveStatus = archiveStatusOf({
      channel: caseRow[0].channel,
      requiredPhotos: requiredPhotosFromKey(caseRow[0].source_case_key, caseRow[0].channel),
      photos: photos.map((photo) => ({ storageStatus: photo.storage_status })),
    });
    await db.query(
      `UPDATE calibration_v2.v2_case SET archive_status = $2 WHERE subject_id = $1 AND provenance = 'synthetic'`,
      [input.subjectId, archiveStatus],
    );
    await db.query('COMMIT');
    return { storageStatus, sha256: checked.sha256, archiveStatus };
  } catch (err) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}

function authenticatedStore(gateway: V2PhotoStore): gateway is CloudinaryGateway {
  return typeof (gateway as CloudinaryGateway).uploadAuthenticated === 'function';
}

async function verifySyntheticBytes(
  gateway: V2PhotoStore,
  publicId: string,
  bytes: Buffer,
  checked: { sha256: string; format: 'jpg' | 'png' | 'webp' },
): Promise<boolean> {
  try {
    if (authenticatedStore(gateway)) {
      let receipt: CloudinaryReceipt | null = null;
      try {
        receipt = await gateway.uploadAuthenticated({ publicId, bytes });
      } catch {
        receipt = null;
      }
      if (receipt && !receiptAccepted(receipt, publicId, bytes.length, checked.format)) return false;
      const downloaded = await gateway.downloadAuthenticated({
        publicId,
        format: checked.format,
        ...(receipt ? { version: receipt.version } : {}),
      });
      return confirmArchiveChecksum(checked.sha256, sha256(downloaded));
    }
    const uploaded = await gateway.upload({ publicId, bytes });
    if (uploaded.publicId !== publicId) return false;
    if (uploaded.type != null && uploaded.type !== 'authenticated') return false;
    if (uploaded.resourceType != null && uploaded.resourceType !== 'image') return false;
    const downloaded = await gateway.download(publicId);
    return confirmArchiveChecksum(checked.sha256, sha256(downloaded));
  } catch {
    return false;
  }
}

function receiptAccepted(receipt: CloudinaryReceipt, publicId: string, size: number, format: string): boolean {
  const formatMatches = receipt.format === format || (format === 'jpg' && receipt.format === 'jpeg');
  return Boolean(receipt.assetId)
    && receipt.publicId === publicId
    && syntheticPhotoPublicIdAllowed(receipt.publicId, publicId.split('/')[1] ?? '')
    && receipt.type === 'authenticated'
    && receipt.resourceType === 'image'
    && receipt.bytes === size
    && Number.isInteger(receipt.version)
    && receipt.version > 0
    && formatMatches
    && !receipt.publicId.includes('://');
}

export async function readV2Case(db: SqlRunner, subjectId: string): Promise<StoredCase | null> {
  assertV2Subject(subjectId);
  const rows = await db.query<Array<{
    subject_id: string;
    source_case_key: string;
    document_sha256: string;
    make: string | null;
    model: string | null;
    year: number | null;
    declared_total_mxn: number | null;
    calculated_total_mxn: number;
    provenance: 'human' | 'synthetic';
    channel: 'af' | 'rq' | 'cq';
    version: number;
    discount_mxn: number;
    joint_prices: number;
    archive_status: string;
    approval_state: string;
  }>>(
    `SELECT subject_id, source_case_key, document_sha256, make, model, year, declared_total_mxn, calculated_total_mxn, provenance, channel, version, discount_mxn, joint_prices, archive_status, approval_state
       FROM calibration_v2.v2_case WHERE subject_id = $1`,
    [subjectId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    subjectId: row.subject_id,
    sourceCaseKey: row.source_case_key,
    documentSha256: row.document_sha256,
    declaredTotalMxn: row.declared_total_mxn,
    calculatedTotalMxn: Number(row.calculated_total_mxn),
    make: row.make,
    model: row.model,
    year: row.year,
    provenance: row.provenance,
    channel: row.channel,
    version: Number(row.version),
    discountMxn: Number(row.discount_mxn),
    jointPrices: Number(row.joint_prices),
    archiveStatus: row.archive_status,
    approvalState: row.approval_state,
  };
}

export async function drainV2Outbox(
  db: SqlRunner,
  publish: (row: { id: string; subjectId: string; documentSha256: string }) => Promise<boolean>,
): Promise<{ exported: number; pending: number }> {
  const seen: string[] = [];
  let exported = 0;
  for (;;) {
    await db.query('BEGIN');
    let claimed: { id: string; subject_id: string; document_sha256: string; attempts: number } | undefined;
    try {
      const pending = await db.query<Array<{ id: string; subject_id: string; document_sha256: string; attempts: number }>>(
        `UPDATE calibration_v2.v2_outbox
            SET status = 'retrying', attempts = attempts + 1, claimed_at = now(), last_error = NULL
          WHERE id = (
            SELECT id FROM calibration_v2.v2_outbox
             WHERE NOT (id = ANY($1::text[]))
               AND (status = 'pending' OR (status = 'retrying' AND claimed_at IS NULL))
             ORDER BY id
             FOR UPDATE SKIP LOCKED
             LIMIT 1
          )
          RETURNING id, subject_id, document_sha256, attempts`,
        [seen],
      );
      claimed = pending[0];
      if (!claimed) {
        await db.query('COMMIT');
        break;
      }
      seen.push(claimed.id);
      await db.query('COMMIT');
    } catch (err) {
      await db.query('ROLLBACK').catch(() => undefined);
      throw err;
    }
    let ok = false;
    try {
      ok = await publish({ id: claimed.id, subjectId: claimed.subject_id, documentSha256: claimed.document_sha256 });
    } catch {
      ok = false;
    }
    if (!ok) {
      await db.query(
        `UPDATE calibration_v2.v2_outbox SET last_error = $2, claimed_at = NULL WHERE id = $1 AND status = 'retrying'`,
        [claimed.id, 'export_failed'],
      );
      continue;
    }
    await db.query(
      `UPDATE calibration_v2.v2_outbox SET status = 'exported', claimed_at = NULL WHERE id = $1 AND status = 'retrying' AND attempts = $2`,
      [claimed.id, claimed.attempts],
    );
    exported += 1;
  }
  const left = await db.query<Array<{ n: number }>>(
    `SELECT count(*) AS n FROM calibration_v2.v2_outbox WHERE status = 'pending' OR status = 'retrying'`,
  );
  return { exported, pending: Number(left[0]?.n ?? 0) };
}

export type UnifiedRecord = {
  subjectId: string;
  source: 'heritage' | 'v2';
  provenance: 'human' | 'synthetic';
  documentSha256: string;
};

export function readUnifiedCorpus(heritage: readonly UnifiedRecord[], v2: readonly UnifiedRecord[]): {
  rows: UnifiedRecord[];
  duplicates: string[];
} {
  const rows = new Map<string, UnifiedRecord>();
  const duplicates: string[] = [];
  for (const item of heritage) rows.set(item.subjectId, { ...item, source: 'heritage' });
  for (const item of v2) {
    if (rows.has(item.subjectId)) {
      duplicates.push(item.subjectId);
      continue;
    }
    rows.set(item.subjectId, { ...item, source: 'v2' });
  }
  return { rows: [...rows.values()], duplicates };
}

export function classifyBackupBlob(bytes: Buffer): 'pgz1' | 'pgz2' | 'unknown' {
  if (bytes.length < 4) return 'unknown';
  const magic = bytes.subarray(0, 4).toString('utf8');
  if (magic === BACKUP_BOUNDARY.innerMagic) return 'pgz1';
  if (magic !== BACKUP_BOUNDARY.envelopeMagic || bytes.length < 11) return 'unknown';
  const wrappedLen = bytes.readUInt16BE(5);
  const innerAt = 7 + wrappedLen;
  if (bytes.length < innerAt + 4) return 'unknown';
  return bytes.subarray(innerAt, innerAt + 4).toString('utf8') === BACKUP_BOUNDARY.innerMagic ? 'pgz2' : 'unknown';
}

export type HeritageIdentity = {
  subjectId: string;
  sourceCaseKey: string;
  documentSha256: string;
  channel: 'af' | 'rq' | 'cq';
  provenance: 'human';
};

export function readHeritageDocument(raw: string): HeritageIdentity | { excluded: string } {
  let doc: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { excluded: 'invalid' };
    doc = parsed as Record<string, unknown>;
  } catch {
    return { excluded: 'invalid' };
  }
  const subjectId = typeof doc.case_id === 'string' ? doc.case_id : typeof doc.quote_id === 'string' ? doc.quote_id : '';
  const source = doc.source;
  const sourceCaseKey = source && typeof source === 'object' && !Array.isArray(source)
    && typeof (source as { source_case_key?: unknown }).source_case_key === 'string'
    ? (source as { source_case_key: string }).source_case_key
    : '';
  const number = subjectNumber(subjectId);
  const channel = subjectId.startsWith('AF-') ? 'af' : subjectId.startsWith('RQ-') ? 'rq' : subjectId.startsWith('CQ-') ? 'cq' : null;
  if (number == null || channel == null || number >= V2_SYNTHETIC_FLOOR || doc.status !== 'human_verified' || sourceCaseKey.length === 0) {
    return { excluded: subjectId || 'invalid' };
  }
  return {
    subjectId,
    sourceCaseKey,
    documentSha256: sha256(raw),
    channel,
    provenance: 'human',
  };
}

export function certifyHeritageCatalog(entries: readonly HeritageIdentity[]): {
  entries: HeritageIdentity[];
  channels: { af: number; rq: number; cq: number };
} {
  const ids = new Set<string>();
  const keys = new Set<string>();
  const channels = { af: 0, rq: 0, cq: 0 };
  for (const entry of entries) {
    const number = subjectNumber(entry.subjectId);
    const prefix = entry.subjectId.slice(0, 2).toLowerCase();
    if (entry.provenance !== 'human' || number == null || number >= V2_SYNTHETIC_FLOOR || prefix !== entry.channel) {
      throw new Error('calibration v2: el catálogo Heritage mezcla una identidad sintética.');
    }
    if (!/^[0-9a-f]{64}$/.test(entry.documentSha256) || !entry.sourceCaseKey || entry.sourceCaseKey.startsWith('synthetic:')) {
      throw new Error('calibration v2: el catálogo Heritage no trae procedencia verificable.');
    }
    if (ids.has(entry.subjectId) || keys.has(entry.sourceCaseKey)) {
      throw new Error('calibration v2: el catálogo Heritage repite una identidad.');
    }
    ids.add(entry.subjectId);
    keys.add(entry.sourceCaseKey);
    channels[entry.channel] += 1;
  }
  return { entries: [...entries], channels };
}

export function heritageCatalogSha(entries: readonly HeritageIdentity[]): string {
  const lines = entries.map((entry) => `${entry.subjectId}|${entry.sourceCaseKey}|${entry.documentSha256}|${entry.channel}`).sort();
  return sha256(lines.join('\n'));
}

export async function installHeritageCatalog(
  db: SqlRunner,
  input: { sourceRevision: string; entries: readonly HeritageIdentity[] },
): Promise<{ installed: number; documents: number; catalogSha256: string; sourceRevision: string; channels: { af: number; rq: number; cq: number } }> {
  if (!/^[0-9a-f]{40}$/.test(input.sourceRevision)) {
    throw new Error('calibration v2: la revisión Heritage no está verificada.');
  }
  const certified = certifyHeritageCatalog(input.entries);
  const catalogSha256 = heritageCatalogSha(certified.entries);
  await db.query('BEGIN');
  try {
    const priorCatalog = await db.query<Array<{ catalog_sha256: string; documents: number }>>(
      `SELECT catalog_sha256, documents FROM calibration_v2.v2_heritage_catalog WHERE source_revision = $1`,
      [input.sourceRevision],
    );
    if (priorCatalog.length === 0) {
      await db.query(
        `INSERT INTO calibration_v2.v2_heritage_catalog (source_revision, catalog_sha256, documents, installed_at) VALUES ($1, $2, $3, now())`,
        [input.sourceRevision, catalogSha256, certified.entries.length],
      );
    } else if (priorCatalog[0].catalog_sha256 !== catalogSha256 || Number(priorCatalog[0].documents) !== certified.entries.length) {
      throw new Error('calibration v2: el catálogo Heritage no se reescribe.');
    }
    for (const entry of certified.entries) {
      const prior = await db.query<Array<{ document_sha256: string; source_case_key: string }>>(
        `SELECT document_sha256, source_case_key FROM calibration_v2.v2_heritage_identity WHERE subject_id = $1`,
        [entry.subjectId],
      );
      if (prior.length === 0) {
        await db.query(
          `INSERT INTO calibration_v2.v2_heritage_identity
            (subject_id, source_case_key, document_sha256, channel, provenance, source_revision)
           VALUES ($1, $2, $3, $4, 'human', $5)`,
          [entry.subjectId, entry.sourceCaseKey, entry.documentSha256, entry.channel, input.sourceRevision],
        );
        continue;
      }
      if (prior[0].document_sha256 !== entry.documentSha256 || prior[0].source_case_key !== entry.sourceCaseKey) {
        throw new Error('calibration v2: el catálogo Heritage no se reescribe.');
      }
    }
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
  return {
    installed: certified.entries.length,
    documents: certified.entries.length,
    catalogSha256,
    sourceRevision: input.sourceRevision,
    channels: certified.channels,
  };
}

export async function recoverV2Orphans(
  db: SqlRunner,
  store: { list(): Promise<string[]>; remove(publicId: string): Promise<void> },
): Promise<string[]> {
  const stored = await store.list();
  const rows = await db.query<Array<{ subject_id: string; photo_id: string; content_sha256: string }>>(
    `SELECT subject_id, photo_id, content_sha256 FROM calibration_v2.v2_photo`,
  );
  const referenced = new Set(rows.flatMap((row) => {
    const publicId = syntheticPhotoPublicId(row.subject_id, row.photo_id, row.content_sha256);
    return publicId ? [publicId] : [];
  }));
  const orphans = stored.filter((publicId) => publicId.startsWith(`${V2_PHOTO_PREFIX}/`) && !referenced.has(publicId));
  for (const publicId of orphans) await store.remove(publicId);
  return orphans;
}
