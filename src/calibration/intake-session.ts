import { createHash } from 'node:crypto';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import { calibrationQueryAccess } from './calibration-access';
import type { ColorFiles } from './color-annotation';
import type { CalibrationPhotoStore } from './calibration-engine';
import { importCalibrationCase, type CalibrationImportInput } from './calibration-import';
import { imageContainsPersonalMetadata, validateCalibrationImage } from './calibration-image-archive.service';
import { importCommercialQuote } from './commercial-quote-import';
import type { CommercialArchive } from './commercial-quote-writer';
import {
  applyIntakeCorrections,
  extractHumanIntake,
  readIntakeCorrections,
  readModelSuggestion,
  reviewTokenOf,
  type IntakeDraft,
  type ModelSuggestion,
} from './intake-extract';
import { isAgentIntake } from './intake-origin';
import { importRepairQuote } from './repair-quote-import';
import type { RepairArchive } from './repair-quote-writer';
import { approveIntakeSummary, type SeverityFiles, type SeverityLevel } from './severity-annotation';

/**
 * Prepara y registra un expediente humano por vez.
 * Preparar no abre GitHub ni Cloudinary. Registrar reutiliza AF, RQ o CQ.
 */

export type IntakeDisposition =
  | 'listo_para_revisar'
  | 'registrado'
  | 'ya_existe'
  | 'requiere_correccion'
  | 'evidencia_pendiente'
  | 'enriquecimiento_pendiente'
  | 'error_recuperable';

export type IntakeTimings = {
  extractMs: number;
  validateMs: number;
  privacyMs: number;
  uploadMs: number;
  writeMs: number;
  verifyMs: number;
  totalMs: number;
};

export type IntakeCalls = { github: number; cloudinary: number; model: number };

export type IntakePreview = {
  origin: 'autofix_human';
  channel: IntakeDraft['channel'];
  vehicle: IntakeDraft['vehicle'];
  colors: IntakeDraft['colors'];
  lines: IntakeDraft['lines'];
  totalMxn: number | null;
  conditions: string[];
  service: IntakeDraft['service'];
  gaps: string[];
  sourceKey: string;
  reviewToken: string;
  photoCount: number;
  privacyWithheld: number;
  suggestion: ModelSuggestion | null;
  disposition: IntakeDisposition;
  recordId?: string;
  photoArchive: 'sin_fotografias' | 'pendiente' | 'archivado';
  severityApproval: 'no_aplica' | 'propuesto' | 'validado';
  cause?: string;
  timings: IntakeTimings;
  externalCalls: IntakeCalls;
};

export type IntakeBody = {
  text?: unknown;
  photos?: unknown;
  corrections?: unknown;
  reviewToken?: unknown;
  intakeReviewed?: unknown;
  origin?: unknown;
  intake_origin?: unknown;
};

export type PreparedIntake = {
  draft: IntakeDraft;
  images: Buffer[];
  photoShas: string[];
  privacyWithheld: number;
  suggestion: ModelSuggestion | null;
  calls: IntakeCalls;
  timings: Pick<IntakeTimings, 'extractMs' | 'validateMs' | 'privacyMs'>;
};

export class IntakeAccessError extends Error {
  readonly code: 'hidden' | 'forbidden' | 'unauthorized' | 'rejected' | 'invalid';
  constructor(code: IntakeAccessError['code']) {
    super(code);
    this.name = 'IntakeAccessError';
    this.code = code;
  }
}

export function assertOwner(env: NodeJS.ProcessEnv, user: AuthenticatedUser | undefined): void {
  const access = calibrationQueryAccess(env, user);
  if (access === 'hidden') throw new IntakeAccessError('hidden');
  if (!user) throw new IntakeAccessError('unauthorized');
  if (access !== 'open' || user.role !== 'owner') throw new IntakeAccessError('forbidden');
}

export async function prepareHumanIntake(
  env: NodeJS.ProcessEnv,
  user: AuthenticatedUser | undefined,
  body: IntakeBody,
  deps: { model?: (text: string) => Promise<unknown> } = {},
): Promise<IntakePreview> {
  assertOwner(env, user);
  const started = Date.now();
  const prepared = await composeIntake(env, body, deps);
  const ready = prepared.draft.gaps.length === 0;
  return previewOf(prepared, {
    disposition: ready ? 'listo_para_revisar' : 'requiere_correccion',
    photoArchive: prepared.images.length > 0 || prepared.privacyWithheld > 0 ? 'pendiente' : 'sin_fotografias',
    severityApproval: 'no_aplica',
    timings: { ...prepared.timings, uploadMs: 0, writeMs: 0, verifyMs: 0, totalMs: Date.now() - started },
    calls: prepared.calls,
  });
}

export async function registerHumanIntake(
  env: NodeJS.ProcessEnv,
  user: AuthenticatedUser | undefined,
  body: IntakeBody,
  deps: {
    transport?: typeof fetch;
    photos?: CalibrationPhotoStore;
    clock?: () => string;
    severityFiles?: SeverityFiles;
    colorFiles?: ColorFiles;
    repairArchive?: RepairArchive;
    commercialArchive?: CommercialArchive;
    model?: (text: string) => Promise<unknown>;
  } = {},
): Promise<IntakePreview> {
  assertOwner(env, user);
  const started = Date.now();
  const prepared = await composeIntake(env, body, deps);
  const validateStarted = Date.now();
  const token = reviewTokenOf(prepared.draft, prepared.photoShas);
  const reviewed = body.intakeReviewed === true && body.reviewToken === token && prepared.draft.gaps.length === 0;
  const validateMs = prepared.timings.validateMs + (Date.now() - validateStarted);
  if (!reviewed) {
    return previewOf(prepared, {
      disposition: 'requiere_correccion',
      photoArchive: prepared.images.length > 0 ? 'pendiente' : 'sin_fotografias',
      severityApproval: 'no_aplica',
      timings: { ...prepared.timings, validateMs, uploadMs: 0, writeMs: 0, verifyMs: 0, totalMs: Date.now() - started },
      calls: prepared.calls,
    });
  }
  const calls = { ...prepared.calls };
  let uploadMs = 0;
  let writeMs = 0;
  const transport = deps.transport
    ? (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      calls.github += 1;
      const mark = Date.now();
      try {
        return await deps.transport!(input, init);
      } finally {
        writeMs += Date.now() - mark;
      }
    }) as typeof fetch
    : undefined;
  const photos = deps.photos
    ? {
      async store(input: Parameters<CalibrationPhotoStore['store']>[0]) {
        calls.cloudinary += 1;
        const mark = Date.now();
        try {
          return await deps.photos!.store(input);
        } finally {
          uploadMs += Date.now() - mark;
        }
      },
    }
    : undefined;
  try {
    const recorded = await writeIntake(env, user as AuthenticatedUser, prepared, { ...deps, transport, photos });
    return previewOf(prepared, {
      disposition: recorded.disposition,
      recordId: recorded.recordId,
      photoArchive: recorded.photoArchive,
      severityApproval: recorded.severityApproval,
      cause: recorded.cause,
      timings: { ...prepared.timings, validateMs, uploadMs, writeMs, verifyMs: recorded.verifyMs, totalMs: Date.now() - started },
      calls,
    });
  } catch {
    return previewOf(prepared, {
      disposition: 'error_recuperable',
      photoArchive: 'pendiente',
      severityApproval: 'propuesto',
      timings: { ...prepared.timings, validateMs, uploadMs, writeMs, verifyMs: 0, totalMs: Date.now() - started },
      calls,
    });
  }
}

export async function composeIntake(
  env: NodeJS.ProcessEnv,
  body: IntakeBody,
  deps: { model?: (text: string) => Promise<unknown> } = {},
): Promise<PreparedIntake> {
  if (isAgentIntake(body) || isAgentIntake(body.corrections)) throw new IntakeAccessError('rejected');
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text || text.length > TEXT_LIMIT) throw new IntakeAccessError('invalid');
  const images = decodePhotos(body.photos);
  let validateMs = 0;
  let privacyMs = 0;
  let withheld = 0;
  const shas: string[] = [];
  for (const bytes of images) {
    const validateStarted = Date.now();
    try {
      const checked = validateCalibrationImage(bytes);
      validateMs += Date.now() - validateStarted;
      shas.push(checked.sha256);
      const privacyStarted = Date.now();
      if (imageContainsPersonalMetadata(bytes)) withheld += 1;
      privacyMs += Date.now() - privacyStarted;
    } catch {
      validateMs += Date.now() - validateStarted;
      withheld += 1;
    }
  }
  const extractStarted = Date.now();
  const extracted = extractHumanIntake(text, images.length, shas.join(','));
  const draft = applyIntakeCorrections(extracted, readIntakeCorrections(body.corrections));
  const extractMs = Date.now() - extractStarted;
  let suggestion: ModelSuggestion | null = null;
  let model = 0;
  if (draft.gaps.length > 0 && String(env.CALIBRATION_INTAKE_MODEL ?? '') === 'on' && deps.model) {
    model = 1;
    suggestion = readModelSuggestion(await deps.model(text));
  }
  return {
    draft,
    images,
    photoShas: shas,
    privacyWithheld: withheld,
    suggestion,
    calls: { github: 0, cloudinary: 0, model },
    timings: { extractMs, validateMs, privacyMs },
  };
}

async function writeIntake(
  env: NodeJS.ProcessEnv,
  user: AuthenticatedUser,
  prepared: PreparedIntake,
  deps: {
    transport?: typeof fetch;
    photos?: CalibrationPhotoStore;
    clock?: () => string;
    severityFiles?: SeverityFiles;
    colorFiles?: ColorFiles;
    repairArchive?: RepairArchive;
    commercialArchive?: CommercialArchive;
  },
): Promise<Pick<IntakePreview, 'disposition' | 'recordId' | 'photoArchive' | 'severityApproval' | 'cause'> & { verifyMs: number }> {
  const draft = prepared.draft;
  if (env.CALIBRATION_INGEST_ENABLED !== 'false' || env.DB_SYNCHRONIZE !== 'false') {
    return { disposition: 'error_recuperable', photoArchive: 'pendiente', severityApproval: 'no_aplica', verifyMs: 0 };
  }
  if (draft.channel === 'af') {
    const report = await importCalibrationCase(env, afInput(draft, prepared.images), deps);
    return finish(draft, report.result === 'ok', report.status, report.caseId, report.photoArchiveStatus, report.severity, report.enriched, report.category, user, env, deps.severityFiles);
  }
  if (draft.channel === 'cq') {
    const report = await importCommercialQuote(env, cqInput(draft), deps);
    const photoArchive = prepared.images.length > 0 ? 'pendiente' as const : 'sin_fotografias' as const;
    if (report.result !== 'ok') {
      return { disposition: report.status === 'already_exists' ? 'ya_existe' : report.category === 'partial' ? 'error_recuperable' : 'requiere_correccion', recordId: report.quoteId, photoArchive, severityApproval: 'no_aplica', cause: report.category, verifyMs: 0 };
    }
    const saved = report.status === 'already_exists' ? 'ya_existe' : photoArchive === 'pendiente' ? 'evidencia_pendiente' : 'registrado';
    return { disposition: saved, recordId: report.quoteId, photoArchive, severityApproval: 'no_aplica', verifyMs: 0 };
  }
  const report = await importRepairQuote(env, rqInput(draft), deps);
  const photos = prepared.images.length > 0 ? 'pending_private_archive' : 'not_provided';
  return finish(draft, report.result === 'ok', report.status, report.quoteId, photos, report.severity, report.enriched, report.category, user, env, deps.severityFiles);
}

async function finish(
  draft: IntakeDraft,
  ok: boolean,
  status: string | undefined,
  recordId: string | undefined,
  photos: string | undefined,
  severity: { items?: Array<{ lineId: string; annotationId?: string; status: string }> } | undefined,
  enriched: boolean | undefined,
  cause: string | undefined,
  user: AuthenticatedUser,
  env: NodeJS.ProcessEnv,
  files: SeverityFiles | undefined,
): Promise<Pick<IntakePreview, 'disposition' | 'recordId' | 'photoArchive' | 'severityApproval' | 'cause'> & { verifyMs: number }> {
  const photoArchive = photos === 'archived_private' ? 'archivado' : photos === 'not_provided' ? 'sin_fotografias' : 'pendiente';
  if (!ok) {
      return {
        disposition: status === 'already_exists' ? 'ya_existe' : status === 'partial' ? 'error_recuperable' : 'requiere_correccion',
        recordId,
        photoArchive,
        severityApproval: 'no_aplica',
        cause,
        verifyMs: 0,
      };
  }
  const reviewed = (severity?.items ?? []).flatMap((item) => {
    const level = declaredLevel(draft, item.lineId);
    if (!item.annotationId || !level || (item.status !== 'recorded' && item.status !== 'already_recorded')) return [];
    return [{ lineId: item.lineId, annotationId: item.annotationId, level }];
  });
  let severityApproval: IntakePreview['severityApproval'] = reviewed.length > 0 ? 'propuesto' : 'no_aplica';
  let verifyMs = 0;
  if (reviewed.length > 0 && files && recordId) {
    const verifyStarted = Date.now();
    try {
      const approved = await approveIntakeSummary(files, env, user, {
        subjectId: recordId,
        summaryReviewed: true,
        items: reviewed,
      });
      severityApproval = approved.complete ? 'validado' : 'propuesto';
    } catch {
      severityApproval = 'propuesto';
    } finally {
      verifyMs = Date.now() - verifyStarted;
    }
  }
  if (status === 'already_exists') return { disposition: 'ya_existe', recordId, photoArchive, severityApproval, verifyMs };
  if (photoArchive === 'pendiente') return { disposition: 'evidencia_pendiente', recordId, photoArchive, severityApproval, verifyMs };
  if (enriched === false || severityApproval === 'propuesto') {
    return { disposition: 'enriquecimiento_pendiente', recordId, photoArchive, severityApproval, verifyMs };
  }
  return { disposition: 'registrado', recordId, photoArchive, severityApproval, verifyMs };
}

function lineId(index: number): string {
  return `L${String(index + 1).padStart(2, '0')}`;
}

function declaredLevel(draft: IntakeDraft, id: string): SeverityLevel | null {
  const index = Number(id.slice(1)) - 1;
  const line = draft.lines[index];
  if (!line || line.severitySource !== 'human_declaration' || !line.severity) return null;
  return line.severity;
}

function afInput(draft: IntakeDraft, images: Buffer[]): CalibrationImportInput {
  return {
    source_case_key: draft.sourceKey,
    quoted_at: null,
    human_verified: true,
    vehicle: {
      make: draft.vehicle.make,
      make_evidence: draft.vehicle.make ? 'customer_provided' : 'unknown',
      model: draft.vehicle.model,
      model_evidence: draft.vehicle.model ? 'customer_provided' : 'unknown',
      year: draft.vehicle.year,
      year_evidence: draft.vehicle.year ? 'customer_provided' : 'unknown',
      variant: draft.vehicle.variant,
    },
    line_items: draft.lines.map((line, index) => ({
      line_id: lineId(index),
      part: line.part,
      treatment: line.treatment === 'mount_and_paint' ? 'repair_paint' : line.treatment,
      price_mxn: line.priceMxn,
      damage_severity: 'unknown',
      validation: 'human_confirmed',
    })),
    visual_observations: [],
    images,
    operator_statement: reviewedStatement(draft),
    severity: severityInput(draft),
  };
}

function rqInput(draft: IntakeDraft): unknown {
  return {
    schema_version: '1.0.0',
    status: 'human_verified',
    evidence: 'text_only',
    photo_status: 'not_provided',
    source: {
      kind: 'autofix_human_repair_quote',
      source_case_key: draft.sourceKey,
      opportunity_key: draft.sourceKey,
      prior_quote_id: null,
      quoted_at: null,
    },
    vehicle: quotedVehicle(draft),
    lines: draft.lines.map((line, index) => ({
      line_id: lineId(index),
      part: line.part,
      role: line.treatment === 'replace' ? 'part' : 'labor',
      labor: line.treatment === 'replace' ? null : laborOf(line.treatment),
      prices: money(line.priceMxn),
    })),
    quoted_total_mxn: draft.totalMxn,
    conditions: colorConditions(draft),
    severity: severityInput(draft),
  };
}

function cqInput(draft: IntakeDraft): unknown {
  const service = draft.service ?? 'exterior_bath';
  const humanExterior = draft.colors.exteriorSource === 'human_declaration' ? draft.colors.exterior : null;
  return {
    schema_version: '1.0.0',
    status: 'human_verified',
    source: {
      kind: 'autofix_human_commercial_quote',
      source_case_key: draft.sourceKey,
      opportunity_key: draft.sourceKey,
      prior_quote_id: null,
      quoted_at: null,
    },
    vehicle: quotedVehicle(draft),
    service,
    colors: {
      current: humanExterior,
      current_evidence: humanExterior ? 'customer_provided' : 'unknown',
      requested: service === 'color_change' ? draft.colors.requested : null,
      requested_evidence: service === 'color_change' && draft.colors.requested ? 'customer_provided' : 'unknown',
    },
    work_scope: service === 'bath_with_bodywork' ? ['bodywork'] : [],
    prices: {
      quoted: { amount_mxn: draft.totalMxn, validation: 'human_confirmed' },
      contracted: { amount_mxn: null, validation: 'not_provided' },
      collected: { amount_mxn: null, validation: 'not_provided' },
    },
    operator_statement: reviewedStatement(draft),
  };
}

function severityInput(draft: IntakeDraft) {
  const items = draft.lines.flatMap((line, index) => (
    line.severity && line.severitySource === 'human_declaration'
      ? [{ lineId: lineId(index), assessment: 'human_declaration' as const, level: line.severity }]
      : []
  ));
  return items.length > 0 ? items : null;
}

function reviewedStatement(draft: IntakeDraft): string {
  return [
    draft.vehicle.make ? `Marca: ${draft.vehicle.make}` : '',
    draft.vehicle.model ? `Modelo: ${draft.vehicle.model}` : '',
    draft.vehicle.year ? `Año: ${draft.vehicle.year}` : '',
    draft.colors.exteriorSource === 'human_declaration' && draft.colors.exterior ? `Color exterior: ${draft.colors.exterior}` : '',
    draft.colors.requested ? `Color solicitado: ${draft.colors.requested}` : '',
    ...draft.lines.flatMap((line) => [
      line.part,
      treatmentWords(line.treatment),
      line.severity && line.severitySource === 'human_declaration' ? `Daño ${line.severity.replace('_', ' ')}` : '',
      `$${line.priceMxn}`,
    ]),
    ...draft.conditions,
  ].filter(Boolean).join('\n');
}

function treatmentWords(treatment: IntakeDraft['lines'][number]['treatment']): string {
  if (treatment === 'replace_paint') return 'Reemplazo y pintura';
  if (treatment === 'repair_paint') return 'Reparación y pintura';
  if (treatment === 'mount_and_paint') return 'Montaje y pintura';
  if (treatment === 'replace') return 'Reemplazo';
  return 'Pintura';
}

function quotedVehicle(draft: IntakeDraft) {
  return {
    make: draft.vehicle.make,
    make_evidence: draft.vehicle.make ? 'customer_provided' : 'unknown',
    model: draft.vehicle.model,
    model_evidence: draft.vehicle.model ? 'customer_provided' : 'unknown',
    year: draft.vehicle.year,
    year_evidence: draft.vehicle.year ? 'customer_provided' : 'unknown',
    variant: draft.vehicle.variant,
    variant_evidence: draft.vehicle.variant ? 'customer_provided' : 'unknown',
  };
}

function money(amount: number) {
  return {
    quoted: { amount_mxn: amount, validation: 'human_confirmed' },
    contracted: { amount_mxn: null, validation: 'not_provided' },
    collected: { amount_mxn: null, validation: 'not_provided' },
  };
}

function laborOf(treatment: IntakeDraft['lines'][number]['treatment']): 'repair' | 'paint' | 'mount_and_paint' {
  if (treatment === 'paint') return 'paint';
  if (treatment === 'mount_and_paint') return 'mount_and_paint';
  return 'repair';
}

function colorConditions(draft: IntakeDraft): string[] {
  const color = draft.colors.exteriorSource === 'human_declaration' && draft.colors.exterior
    ? [`Color exterior: ${draft.colors.exterior}`]
    : [];
  return [...color, ...draft.conditions].slice(0, 8);
}

function decodePhotos(value: unknown): Buffer[] {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > PHOTO_LIMIT) throw new IntakeAccessError('invalid');
  return value.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new IntakeAccessError('invalid');
    const data = (item as { dataBase64?: unknown }).dataBase64;
    if (typeof data !== 'string' || data.length < 8) throw new IntakeAccessError('invalid');
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length < 8 || bytes.length > PHOTO_BYTES) throw new IntakeAccessError('invalid');
    return bytes;
  });
}

function previewOf(
  prepared: PreparedIntake,
  extra: {
    disposition: IntakeDisposition;
    photoArchive: IntakePreview['photoArchive'];
    severityApproval: IntakePreview['severityApproval'];
    timings: IntakeTimings;
    calls: IntakePreview['externalCalls'];
    recordId?: string;
    cause?: string;
  },
): IntakePreview {
  const draft = prepared.draft;
  return {
    origin: 'autofix_human',
    channel: draft.channel,
    vehicle: draft.vehicle,
    colors: draft.colors,
    lines: draft.lines,
    totalMxn: draft.totalMxn,
    conditions: draft.conditions,
    service: draft.service,
    gaps: draft.gaps,
    sourceKey: draft.sourceKey,
    reviewToken: reviewTokenOf(draft, prepared.photoShas),
    photoCount: prepared.images.length,
    privacyWithheld: prepared.privacyWithheld,
    suggestion: prepared.suggestion,
    disposition: extra.disposition,
    recordId: extra.recordId,
    photoArchive: extra.photoArchive,
    severityApproval: extra.severityApproval,
    cause: extra.cause,
    timings: extra.timings,
    externalCalls: extra.calls,
  };
}

const PHOTO_LIMIT = 30;
const PHOTO_BYTES = 5 * 1024 * 1024;
const TEXT_LIMIT = 8000;

export function unchangedHistoricalMark(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
