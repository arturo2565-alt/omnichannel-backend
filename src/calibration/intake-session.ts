import { createHash } from 'node:crypto';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import { calibrationQueryAccess } from './calibration-access';
import { confirmVehicleColor, type ColorFiles } from './color-annotation';
import type { CalibrationPhotoStore } from './calibration-engine';
import { importCalibrationCase, type CalibrationImportInput } from './calibration-import';
import { imageContainsPersonalMetadata, validateCalibrationImage } from './calibration-image-archive.service';
import { importCommercialQuote } from './commercial-quote-import';
import type { CommercialArchive } from './commercial-quote-writer';
import {
  applyGroundedExtraction,
  applyIntakeCorrections,
  extractHumanIntake,
  readGroundedExtraction,
  readIntakeCorrections,
  readModelSuggestion,
  reviewTokenOf,
  type IntakeDraft,
  type ModelSuggestion,
} from './intake-extract';
import { isAgentIntake } from './intake-origin';
import { importRepairQuote } from './repair-quote-import';
import type { RepairArchive } from './repair-quote-writer';
import type { ColorImportReport } from './color-import';
import { approveIntakeSummary, SeverityError, type SeverityFiles, type SeverityLevel } from './severity-annotation';
import type { SeverityRequest } from './severity-import';
import { openSeverityFiles } from './severity-review.module';
import { importPaintScope } from './paint-scope-annotation';
import { openPaintScopeFiles } from './paint-scope-review.module';
import { importPartIntervention, interventionReading, openInterventionFiles, type InterventionFiles } from './part-intervention';
import {
  intakeInternalDamageItems,
  recordInternalDamageReview,
  type InternalDamageFiles,
} from './internal-damage';
import { openInternalDamageFiles } from './internal-damage-review.module';
import { openColorFiles } from './color-review.module';
import { classifyPaintColor, type BaseColor, type PaintSystem } from './paint-class';
import {
  applySemanticReading,
  compareIntakeReadings,
  interpretSemanticProposal,
  semanticModeOf,
  semanticUsage,
  type SemanticView,
} from './intake-semantic';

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
  totalSource: 'human_declaration' | 'calculated_from_lines' | null;
  conditions: string[];
  service: IntakeDraft['service'];
  paintScope: IntakeDraft['paintScope'];
  gaps: string[];
  notes: string[];
  internalDamage: IntakeDraft['internalDamage'];
  sourceKey: string;
  reviewToken: string;
  photoCount: number;
  privacyWithheld: number;
  suggestion: ModelSuggestion | null;
  semantic: SemanticView | null;
  disposition: IntakeDisposition;
  recordId?: string;
  photoArchive: 'sin_fotografias' | 'pendiente' | 'archivado';
  severityApproval: 'no_aplica' | 'propuesto' | 'validado';
  colorRecord: 'no_aplica' | 'registrado' | 'pendiente';
  cause?: string;
  pendingNote?: string;
  timings: IntakeTimings;
  externalCalls: IntakeCalls;
};

export type IntakeBody = {
  text?: unknown;
  photos?: unknown;
  corrections?: unknown;
  reviewToken?: unknown;
  intakeReviewed?: unknown;
  internalDamage?: unknown;
  paintClass?: unknown;
  origin?: unknown;
  intake_origin?: unknown;
};

export type PreparedIntake = {
  draft: IntakeDraft;
  images: Buffer[];
  photoShas: string[];
  privacyWithheld: number;
  suggestion: ModelSuggestion | null;
  semantic: SemanticView | null;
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
    interventionFiles?: InterventionFiles;
    colorFiles?: ColorFiles;
    internalDamageFiles?: InternalDamageFiles;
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
  const internalChoice = readInternalDamageChoice(body.internalDamage, prepared.draft.internalDamage);
  const paintChoice = readPaintClass(body.paintClass);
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
  const baseTransport = deps.transport ?? fetch;
  const transport = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const cloudinary = classifyIntakeHost(intakeRequestHref(input)) === 'cloudinary';
    if (cloudinary) calls.cloudinary += 1;
    else calls.github += 1;
    const mark = Date.now();
    try {
      return await baseTransport(input, init);
    } finally {
      const elapsed = Date.now() - mark;
      if (cloudinary) uploadMs += elapsed;
      else writeMs += elapsed;
    }
  }) as typeof fetch;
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
    if (recorded.recordId && recorded.disposition !== 'requiere_correccion' && recorded.disposition !== 'error_recuperable') {
      await persistInternalDamage(env, user as AuthenticatedUser, prepared.draft, internalChoice, recorded.recordId, deps.internalDamageFiles, transport);
      await persistPaintClass(env, user as AuthenticatedUser, prepared.draft, paintChoice, recorded.recordId, deps.colorFiles, transport);
    }
    return previewOf(prepared, {
      disposition: recorded.disposition,
      recordId: recorded.recordId,
      photoArchive: recorded.photoArchive,
      severityApproval: recorded.severityApproval,
      colorRecord: recorded.colorRecord,
      cause: recorded.cause,
      pendingNote: recorded.pendingNote,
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
  let draft = applyIntakeCorrections(extracted, readIntakeCorrections(body.corrections));
  const extractMs = Date.now() - extractStarted;
  let suggestion: ModelSuggestion | null = null;
  let semantic: SemanticView | null = null;
  let model = 0;
  const semanticMode = semanticModeOf(env);
  const baseline = draft;
  if (semanticMode && deps.model && !draft.gaps.includes('dato_personal')) {
    model = 1;
    const startedModel = Date.now();
    try {
      const proposed = await deps.model(text);
      const usage = semanticUsage(proposed);
      const reading = interpretSemanticProposal(proposed, text);
      const latencyMs = usage.latencyMs ?? (Date.now() - startedModel);
      if (!reading.accepted) {
        semantic = semanticView('recovered', false, latencyMs, usage, reading, null);
      } else if (semanticMode === 'primary') {
        draft = applySemanticReading(draft, reading, images.length);
        semantic = semanticView('primary', true, latencyMs, usage, reading, compareIntakeReadings(baseline, reading));
      } else {
        semantic = semanticView('evaluate', false, latencyMs, usage, reading, compareIntakeReadings(baseline, reading));
      }
    } catch {
      semantic = {
        mode: 'recovered',
        applied: false,
        latencyMs: Date.now() - startedModel,
        inputTokens: null,
        outputTokens: null,
        inferences: [],
        ambiguities: [],
        notes: ['El intérprete no respondió. Se conservó la lectura determinista.'],
        comparison: null,
      };
    }
  }
  const unresolved = !semanticMode && draft.lines.length === 0
    && draft.gaps.includes('extraccion_insuficiente')
    && !draft.gaps.some((gap) => gap === 'pieza_ambigua' || gap === 'tratamiento_incompatible' || gap === 'precio_no_entero' || gap === 'dato_personal');
  if (unresolved && String(env.CALIBRATION_INTAKE_MODEL ?? '') === 'on' && deps.model) {
    model = 1;
    const proposed = await deps.model(text);
    suggestion = readModelSuggestion(proposed);
    draft = applyGroundedExtraction(draft, readGroundedExtraction(proposed, text));
  }
  return {
    draft,
    images,
    photoShas: shas,
    privacyWithheld: withheld,
    suggestion,
    semantic,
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
    interventionFiles?: InterventionFiles;
    colorFiles?: ColorFiles;
    repairArchive?: RepairArchive;
    commercialArchive?: CommercialArchive;
  },
): Promise<Pick<IntakePreview, 'disposition' | 'recordId' | 'photoArchive' | 'severityApproval' | 'colorRecord' | 'cause' | 'pendingNote'> & { verifyMs: number }> {
  const draft = prepared.draft;
  if (env.CALIBRATION_INGEST_ENABLED !== 'false' || env.DB_SYNCHRONIZE !== 'false') {
    return { disposition: 'error_recuperable', photoArchive: 'pendiente', severityApproval: 'no_aplica', colorRecord: 'no_aplica', verifyMs: 0 };
  }
  if (draft.channel === 'af') {
    const report = await importCalibrationCase(env, afInput(draft, prepared.images), deps);
    return finish(draft, report.result === 'ok', report.status, report.caseId, report.photoArchiveStatus, report.severity, report.color, report.category, user, env, deps.severityFiles, deps.interventionFiles, deps.transport);
  }
  if (draft.channel === 'cq') {
    const report = await importCommercialQuote(env, cqInput(draft), deps);
    const photoArchive = prepared.images.length > 0 ? 'pendiente' as const : 'sin_fotografias' as const;
    if (report.result !== 'ok') {
      return { disposition: report.status === 'already_exists' ? 'ya_existe' : report.category === 'partial' ? 'error_recuperable' : 'requiere_correccion', recordId: report.quoteId, photoArchive, severityApproval: 'no_aplica', colorRecord: 'no_aplica', cause: report.category, verifyMs: 0 };
    }
    const colorRecord = commercialColorRecord(draft, report.color);
    if (report.quoteId) await recordPaintScope(env, deps.transport, report.quoteId, draft);
    const saved = report.status === 'already_exists' ? 'ya_existe' : photoArchive === 'pendiente' ? 'evidencia_pendiente' : colorRecord === 'pendiente' ? 'enriquecimiento_pendiente' : 'registrado';
    return {
      disposition: saved,
      recordId: report.quoteId,
      photoArchive,
      severityApproval: 'no_aplica',
      colorRecord,
      cause: colorRecord === 'pendiente' ? 'color_pendiente' : undefined,
      pendingNote: colorRecord === 'pendiente' ? 'El color declarado no se pudo escribir.' : undefined,
      verifyMs: 0,
    };
  }
  const report = await importRepairQuote(env, rqInput(draft), deps);
  const photos = prepared.images.length > 0 ? 'pending_private_archive' : 'not_provided';
  return finish(draft, report.result === 'ok', report.status, report.quoteId, photos, report.severity, report.color, report.category, user, env, deps.severityFiles, deps.interventionFiles, deps.transport);
}

async function finish(
  draft: IntakeDraft,
  ok: boolean,
  status: string | undefined,
  recordId: string | undefined,
  photos: string | undefined,
  severity: { items?: Array<{ lineId: string; annotationId?: string; status: string }> } | undefined,
  color: ColorImportReport | undefined,
  cause: string | undefined,
  user: AuthenticatedUser,
  env: NodeJS.ProcessEnv,
  files: SeverityFiles | undefined,
  interventionFiles: InterventionFiles | undefined,
  transport: typeof fetch | undefined,
): Promise<Pick<IntakePreview, 'disposition' | 'recordId' | 'photoArchive' | 'severityApproval' | 'colorRecord' | 'cause' | 'pendingNote'> & { verifyMs: number }> {
  const photoArchive: IntakePreview['photoArchive'] = photos === 'archived_private' ? 'archivado' : photos === 'not_provided' ? 'sin_fotografias' : 'pendiente';
  const colorRecord = colorRecordOf(draft, color);
  if (!ok) {
      return {
        disposition: status === 'already_exists' ? 'ya_existe' : status === 'partial' ? 'error_recuperable' : 'requiere_correccion',
        recordId,
        photoArchive,
        severityApproval: 'no_aplica',
        colorRecord: 'no_aplica',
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
  let approvalCause = cause;
  let pendingNote: string | undefined;
  const humanDeclared = draft.lines.some((line) => line.severity && line.severitySource === 'human_declaration');
  if (reviewed.length > 0 && recordId) {
    const writer = await severityWriter(env, transport, files);
    if (!writer.files) {
      severityApproval = 'propuesto';
      approvalCause = writer.cause;
      pendingNote = writer.note;
    } else {
      const verifyStarted = Date.now();
      try {
        const approved = await approveIntakeSummary(writer.files, env, user, {
          subjectId: recordId,
          summaryReviewed: true,
          items: reviewed,
        });
        severityApproval = approved.complete ? 'validado' : 'propuesto';
        if (!approved.complete) {
          approvalCause = 'severidad_conflicto';
          const names = approved.conflicts.map((item) => lineName(draft, item.lineId));
          pendingNote = `La severidad de ${names.join(', ')} no coincide con la anotación guardada.`;
        }
      } catch (err) {
        severityApproval = 'propuesto';
        approvalCause = severityCause(err);
        pendingNote = severityNote(err);
      } finally {
        verifyMs = Date.now() - verifyStarted;
      }
    }
  } else if (humanDeclared) {
    severityApproval = 'propuesto';
    approvalCause = 'severidad_almacenamiento';
    pendingNote = 'La severidad declarada no quedó guardada.';
  }
  if (colorRecord === 'pendiente') {
    approvalCause = approvalCause ?? 'color_pendiente';
    pendingNote = [pendingNote, 'El color declarado no se pudo escribir.'].filter(Boolean).join(' ');
  }
  if (recordId) await recordIntervention(env, transport, interventionFiles, recordId, draft, user);
  const shared = { recordId, photoArchive, severityApproval, colorRecord, cause: approvalCause, pendingNote, verifyMs };
  if (status === 'already_exists') return { disposition: 'ya_existe', ...shared };
  if (photoArchive === 'pendiente') return { disposition: 'evidencia_pendiente', ...shared };
  if (severityApproval === 'propuesto' || colorRecord === 'pendiente') {
    return { disposition: 'enriquecimiento_pendiente', ...shared };
  }
  return { disposition: 'registrado', ...shared };
}

async function severityWriter(
  env: NodeJS.ProcessEnv,
  transport: typeof fetch | undefined,
  files: SeverityFiles | undefined,
): Promise<{ files?: SeverityFiles; cause?: string; note?: string }> {
  if (files) return { files };
  try {
    return { files: openSeverityFiles(env, transport ?? fetch) };
  } catch (err) {
    return { cause: severityCause(err), note: severityNote(err) };
  }
}

function severityCause(err: unknown): string {
  if (err instanceof SeverityError) {
    if (err.code === 'forbidden' || err.code === 'hidden') return 'severidad_permiso';
    if (err.code === 'unauthorized') return 'severidad_sesion';
    if (err.code === 'conflict') return 'severidad_conflicto';
  }
  return 'severidad_almacenamiento';
}

function severityNote(err: unknown): string {
  const cause = severityCause(err);
  if (cause === 'severidad_permiso') return 'No hay permiso para confirmar la severidad.';
  if (cause === 'severidad_sesion') return 'La sesión no autoriza la confirmación de la severidad.';
  if (cause === 'severidad_conflicto') return 'La severidad declarada no coincide con la anotación guardada.';
  return 'No se pudo guardar la confirmación de la severidad.';
}

function colorRecordOf(draft: IntakeDraft, color: ColorImportReport | undefined): IntakePreview['colorRecord'] {
  const requested = draft.colors.exteriorSource === 'human_declaration' || Boolean(draft.colors.requested);
  if (!requested) return 'no_aplica';
  if (!color || color.status === 'pending' || color.enriched === false) return 'pendiente';
  return 'registrado';
}

function commercialColorRecord(draft: IntakeDraft, color: { enriched?: boolean; status?: string } | undefined): IntakePreview['colorRecord'] {
  return colorRecordOf(draft, color as ColorImportReport | undefined);
}

function lineId(index: number): string {
  return `L${String(index + 1).padStart(2, '0')}`;
}

function lineName(draft: IntakeDraft, id: string): string {
  const index = Number(id.slice(1)) - 1;
  return draft.lines[index]?.part || id;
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
      treatment: line.treatment,
      price_mxn: line.priceMxn,
      damage_severity: 'unknown',
      validation: 'human_confirmed',
    })),
    visual_observations: [...(draft.totalSource === 'calculated_from_lines' && draft.lines.length > 1
      ? ['Total calculado de las partidas. No es un total declarado por AutoFix.']
      : []), ...workScopeNotes(draft), ...normalizationNotes(draft)],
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
    conditions: quoteConditions(draft),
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

function severityInput(draft: IntakeDraft): SeverityRequest[] | null {
  const items: SeverityRequest[] = [];
  draft.lines.forEach((line, index) => {
    if (line.charge === 'replacement_part') return;
    if (line.severity && line.severitySource === 'human_declaration') {
      items.push({ lineId: lineId(index), assessment: 'human_declaration', level: line.severity });
      return;
    }
    if (!line.severity) items.push({ lineId: lineId(index), assessment: 'insufficient_evidence' });
  });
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
      line.scope ?? treatmentWords(line.treatment),
      line.severity && line.severitySource === 'human_declaration' ? `Daño ${line.severity.replace('_', ' ')}` : '',
      `$${line.priceMxn}`,
    ]),
    ...draft.conditions,
  ].filter(Boolean).join('\n');
}

function normalizationNotes(draft: IntakeDraft): string[] {
  return draft.lines.flatMap((line) => (
    line.partNormalization === 'pending'
      ? [`La cotización declara la pieza ${line.part}. No hay equivalencia canónica; la normalización queda pendiente.`]
      : []
  ));
}

async function recordIntervention(
  env: NodeJS.ProcessEnv,
  transport: typeof fetch | undefined,
  files: InterventionFiles | undefined,
  recordId: string,
  draft: IntakeDraft,
  user: AuthenticatedUser,
): Promise<void> {
  if (!interventionReading(draft)) return;
  try {
    const writer = files ?? openInterventionFiles(env, transport ?? fetch);
    await importPartIntervention(writer, recordId, draft, user);
  } catch {
    return;
  }
}

async function recordPaintScope(
  env: NodeJS.ProcessEnv,
  transport: typeof fetch | undefined,
  quoteId: string,
  draft: IntakeDraft,
): Promise<void> {
  try {
    await importPaintScope(openPaintScopeFiles(env, transport ?? fetch), quoteId, draft.paintScope);
  } catch {
    return;
  }
}

function semanticView(
  mode: SemanticView['mode'],
  applied: boolean,
  latencyMs: number | null,
  usage: { inputTokens: number | null; outputTokens: number | null },
  reading: { inferences: SemanticView['inferences']; ambiguities: string[]; notes: string[] },
  comparison: SemanticView['comparison'],
): SemanticView {
  return {
    mode,
    applied,
    latencyMs,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    inferences: reading.inferences,
    ambiguities: reading.ambiguities,
    notes: mode === 'recovered'
      ? ['La respuesta del intérprete no cumple el contrato. Se conservó la lectura determinista.']
      : reading.notes,
    comparison,
  };
}

function quoteConditions(draft: IntakeDraft): string[] {
  const calculated = draft.totalSource === 'calculated_from_lines' && draft.lines.length > 1
    ? ['Total calculado de las partidas. No es un total declarado por AutoFix.']
    : [];
  return [...calculated, ...normalizationNotes(draft), ...workScopeNotes(draft), ...colorConditions(draft)].slice(0, 8);
}

function workScopeNotes(draft: IntakeDraft): string[] {
  return draft.lines.flatMap((line) => (
    line.scope
      ? [`La cotización declara restauración y pintura en ${line.part}. El tratamiento canónico registrado es pintura.`]
      : []
  ));
}

function treatmentWords(treatment: IntakeDraft['lines'][number]['treatment']): string {
  if (treatment === 'replace_paint') return 'Reemplazo y pintura';
  if (treatment === 'repair_paint') return 'Reparación y pintura';
  if (treatment === 'mount_and_paint') return 'Montaje y pintura';
  if (treatment === 'mount') return 'Montaje';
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

function laborOf(treatment: IntakeDraft['lines'][number]['treatment']): 'repair' | 'paint' | 'mount_and_paint' | 'mount' {
  if (treatment === 'paint') return 'paint';
  if (treatment === 'mount_and_paint') return 'mount_and_paint';
  if (treatment === 'mount') return 'mount';
  return 'repair';
}

function colorConditions(draft: IntakeDraft): string[] {
  const color = draft.colors.exteriorSource === 'human_declaration' && draft.colors.exterior
    ? [`Color exterior: ${draft.colors.exterior}`]
    : [];
  return [...color, ...draft.conditions].slice(0, 8);
}

const BASE_LABEL: Record<BaseColor, string> = {
  WHITE: 'blanco',
  BLACK: 'negro',
  GRAY_SILVER: 'gris',
  RED: 'rojo',
  BLUE: 'azul',
  GREEN_YELLOW: 'verde',
  OTHER: 'otro',
};

function readPaintClass(value: unknown): { baseColor: BaseColor; paintSystem: PaintSystem | null } | null {
  if (value == null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new IntakeAccessError('rejected');
  const record = value as Record<string, unknown>;
  if (record.reviewed !== true) throw new IntakeAccessError('rejected');
  if (Object.keys(record).some((key) => key !== 'reviewed' && key !== 'baseColor' && key !== 'paintSystem')) {
    throw new IntakeAccessError('rejected');
  }
  const bases = new Set(['WHITE', 'BLACK', 'GRAY_SILVER', 'RED', 'BLUE', 'GREEN_YELLOW', 'OTHER']);
  const systems = new Set(['STANDARD', 'PEARL_TRICOAT', 'SPECIAL_MATTE']);
  if (typeof record.baseColor !== 'string' || !bases.has(record.baseColor)) throw new IntakeAccessError('rejected');
  if (record.paintSystem != null && (typeof record.paintSystem !== 'string' || !systems.has(record.paintSystem))) {
    throw new IntakeAccessError('rejected');
  }
  return {
    baseColor: record.baseColor as BaseColor,
    paintSystem: (record.paintSystem ?? null) as PaintSystem | null,
  };
}

async function persistPaintClass(
  env: NodeJS.ProcessEnv,
  user: AuthenticatedUser,
  draft: IntakeDraft,
  choice: { baseColor: BaseColor; paintSystem: PaintSystem | null } | null,
  subjectId: string,
  files: ColorFiles | undefined,
  transport: typeof fetch | undefined,
): Promise<void> {
  if (!choice) return;
  const literal = classifyPaintColor(draft.colors.exterior, null).baseColor === choice.baseColor
    ? draft.colors.exterior ?? BASE_LABEL[choice.baseColor]
    : BASE_LABEL[choice.baseColor];
  try {
    const writer = files ?? openColorFiles(env, transport ?? fetch);
    await confirmVehicleColor(writer, env, user, {
      subjectId,
      exteriorColor: literal,
      requestedColor: draft.colors.requested,
      baseColor: choice.baseColor,
      paintSystem: choice.paintSystem,
      colorReviewed: true,
    });
  } catch {
    return;
  }
}

function readInternalDamageChoice(value: unknown, findings: IntakeDraft['internalDamage']): boolean | null {
  if (value == null) return findings.length > 0 ? true : null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new IntakeAccessError('rejected');
  const record = value as Record<string, unknown>;
  if (record.reviewed !== true || typeof record.registered !== 'boolean') throw new IntakeAccessError('rejected');
  if (Object.keys(record).some((key) => key !== 'reviewed' && key !== 'registered')) throw new IntakeAccessError('rejected');
  return record.registered;
}

async function persistInternalDamage(
  env: NodeJS.ProcessEnv,
  user: AuthenticatedUser,
  draft: IntakeDraft,
  registered: boolean | null,
  subjectId: string,
  files: InternalDamageFiles | undefined,
  transport: typeof fetch | undefined,
): Promise<void> {
  if (registered == null) return;
  const items = intakeInternalDamageItems(draft.internalDamage, registered, draft.lines);
  if (items.length === 0) return;
  try {
    const writer = files ?? openInternalDamageFiles(env, transport ?? fetch);
    await recordInternalDamageReview(writer, env, user, { subjectId, warningReviewed: true, items });
  } catch {
    return;
  }
}

export function classifyIntakeHost(href: string): 'cloudinary' | 'github' {
  return href.includes('cloudinary.com') ? 'cloudinary' : 'github';
}

function intakeRequestHref(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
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
    colorRecord?: IntakePreview['colorRecord'];
    timings: IntakeTimings;
    calls: IntakePreview['externalCalls'];
    recordId?: string;
    cause?: string;
    pendingNote?: string;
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
    totalSource: draft.totalSource,
    conditions: draft.conditions,
    service: draft.service,
    paintScope: draft.paintScope,
    gaps: draft.gaps,
    notes: draft.notes,
    internalDamage: draft.internalDamage,
    sourceKey: draft.sourceKey,
    reviewToken: reviewTokenOf(draft, prepared.photoShas),
    photoCount: prepared.images.length,
    privacyWithheld: prepared.privacyWithheld,
    suggestion: prepared.suggestion,
    semantic: prepared.semantic,
    disposition: extra.disposition,
    recordId: extra.recordId,
    photoArchive: extra.photoArchive,
    severityApproval: extra.severityApproval,
    colorRecord: extra.colorRecord ?? 'no_aplica',
    cause: extra.cause,
    pendingNote: extra.pendingNote,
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
