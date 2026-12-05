import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import { PaintScopeError, recordRetrospectiveLight, type PaintScopeFiles } from './paint-scope-annotation';
import type { PaintBodywork, PaintBodyworkIntensity, PaintCoverage, PaintMode, PaintProvenance } from './paint-scope';

/**
 * Vista previa del lote «hojalatería ligera». No escribe cotizaciones ni anotaciones.
 * La intensidad no sale del importe. Solo un propietario autenticado puede aplicarla.
 */

export type BodyworkCandidate = {
  subjectId: string;
  vehicleLabel: string;
  service: string;
  workScope: string[];
  quotedMxn: number | null;
  statement: string;
  paintScope: {
    mode: PaintMode;
    coverage: PaintCoverage;
    bodywork: PaintBodywork;
    bodyworkIntensity: PaintBodyworkIntensity;
    provenance: PaintProvenance;
  } | null;
};

export type BodyworkDecision = 'apply' | 'review' | 'exclude';

export type BodyworkPreviewRow = {
  subjectId: string;
  vehicleLabel: string;
  service: string;
  coverage: string;
  bodywork: string;
  intensity: string;
  quotedMxn: number | null;
  decision: BodyworkDecision;
  reason: string;
};

export function previewBodyworkLight(candidates: BodyworkCandidate[]): BodyworkPreviewRow[] {
  return candidates.map((candidate) => {
    const quotedMxn = candidate.quotedMxn;
    const base = {
      subjectId: candidate.subjectId,
      vehicleLabel: candidate.vehicleLabel,
      service: candidate.service,
      coverage: candidate.paintScope?.coverage ?? 'unknown',
      bodywork: candidate.paintScope?.bodywork ?? (contractBody(candidate) ? 'included' : 'unknown'),
      intensity: candidate.paintScope?.bodyworkIntensity ?? 'unknown',
      quotedMxn,
    };
    if (!/^CQ-\d{6}$/.test(candidate.subjectId)) {
      return { ...base, decision: 'review' as const, reason: 'Identificador fuera del contrato CQ' };
    }
    if (candidate.service === 'exterior_bath' && candidate.workScope.includes('bodywork')) {
      return { ...base, decision: 'review' as const, reason: 'El contrato exterior no admite hojalatería en el alcance técnico' };
    }
    const conflict = statementConflict(candidate.statement);
    if (conflict === 'other_intensity') {
      return { ...base, decision: 'review' as const, reason: 'La declaración nombra otra intensidad' };
    }
    if (conflict === 'excluded') {
      return { ...base, decision: 'review' as const, reason: 'La declaración excluye la hojalatería' };
    }
    if (candidate.paintScope?.bodywork === 'not_included' && contractBody(candidate)) {
      return { ...base, decision: 'review' as const, reason: 'La anotación y el contrato se contradicen' };
    }
    const intensity = candidate.paintScope?.bodyworkIntensity ?? 'unknown';
    if (intensity === 'moderate' || intensity === 'major') {
      return { ...base, decision: 'review' as const, reason: 'La intensidad ya registrada no es ligera' };
    }
    if (intensity === 'light') {
      return { ...base, decision: 'exclude' as const, reason: 'La intensidad ligera ya está registrada' };
    }
    if (!contractBody(candidate) && candidate.paintScope?.bodywork !== 'included') {
      return { ...base, decision: 'exclude' as const, reason: 'No hay hojalatería incluida' };
    }
    return { ...base, decision: 'apply' as const, reason: 'Hojalatería incluida sin intensidad; la declaración retrospectiva es ligera' };
  });
}

export async function applyBodyworkLight(
  files: PaintScopeFiles,
  env: NodeJS.ProcessEnv,
  user: AuthenticatedUser | undefined,
  request: { candidates: BodyworkCandidate[]; subjectIds: string[]; declarationReviewed: true },
): Promise<Array<{ subjectId: string; status: 'recorded' | 'already_recorded' }>> {
  if (request.declarationReviewed !== true) throw new PaintScopeError('rejected');
  const preview = previewBodyworkLight(request.candidates);
  const rows = new Map(preview.map((row) => [row.subjectId, row]));
  const saved: Array<{ subjectId: string; status: 'recorded' | 'already_recorded' }> = [];
  for (const subjectId of request.subjectIds) {
    const row = rows.get(subjectId);
    if (!row || row.decision !== 'apply') throw new PaintScopeError('rejected');
    const candidate = request.candidates.find((item) => item.subjectId === subjectId);
    if (!candidate) throw new PaintScopeError('rejected');
    const result = await recordRetrospectiveLight(files, env, user, {
      subjectId,
      mode: candidate.paintScope?.mode ?? 'unknown',
      coverage: candidate.paintScope?.coverage ?? 'unknown',
      declarationReviewed: true,
    });
    if (result.view.provenance !== 'retrospective_declaration' || result.view.bodyworkIntensity !== 'light') {
      throw new PaintScopeError('conflict');
    }
    saved.push({ subjectId, status: result.status });
  }
  return saved;
}

function contractBody(candidate: BodyworkCandidate): boolean {
  return candidate.service === 'bath_with_bodywork' || candidate.workScope.includes('bodywork');
}

function statementConflict(statement: string): 'other_intensity' | 'excluded' | null {
  const folded = statement.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('es-MX');
  const light = /hojalateria liger/.test(folded);
  const moderate = /hojalateria media/.test(folded);
  const major = /hojalateria mayor/.test(folded);
  if ([light, moderate, major].filter(Boolean).length > 1 || moderate || major) return 'other_intensity';
  if (/sin hojalateria|no incluye hojalateria/.test(folded)) return 'excluded';
  return null;
}
