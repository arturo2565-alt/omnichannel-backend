import { createHash } from 'node:crypto';
import { detectInternalDamage, type InternalDamageFinding } from './internal-damage';
import { classifyPaintColor, type BaseColor, type PaintSystem } from './paint-class';
import { classifyPaintScope, unknownPaintScope, type PaintScopeReading } from './paint-scope';
import { interpretColorStatement } from './color-import';
import { AGENT_INTAKE_ORIGIN, HUMAN_INTAKE_ORIGIN, isAgentIntake } from './intake-origin';

/**
 * Lee el texto pegado de WhatsApp. No inventa marca, color, pieza ni precio.
 * Una sugerencia de modelo no se copia al expediente: el operador tiene que
 * pasarla a una corrección.
 */

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const PHONE = /\d{10,}/;
const PARTS = [
  'salpicadera delantera izquierda',
  'salpicadera delantera derecha',
  'salpicadera trasera izquierda',
  'salpicadera trasera derecha',
  'puerta delantera izquierda',
  'puerta delantera derecha',
  'puerta trasera izquierda',
  'puerta trasera derecha',
  'salpicadera izquierda',
  'salpicadera derecha',
  'costado izquierdo',
  'costado derecho',
  'calavera izquierda',
  'calavera derecha',
  'faro izquierdo',
  'faro derecho',
  'espejo izquierdo',
  'espejo derecho',
  'defensa delantera',
  'defensa trasera',
  'fascia delantera',
  'fascia trasera',
  'salpicadera',
  'puerta',
  'cofre',
  'cajuela',
  'toldo',
  'costado',
  'calavera',
  'faro',
  'parrilla',
  'defensa',
  'fascia',
  'ambos rines traseros',
  'ambos rines delanteros',
  'ambos rines',
  'rines traseros',
  'rines delanteros',
  'rin trasero izquierdo',
  'rin trasero derecho',
  'rin delantero izquierdo',
  'rin delantero derecho',
  'rueda trasera izquierda',
  'rueda trasera derecha',
  'rueda delantera izquierda',
  'rueda delantera derecha',
  'ruedas traseras',
  'ruedas delanteras',
  'rines',
  'ruedas',
  'rin',
  'rueda',
].sort((left, right) => right.length - left.length);
const CATALOG = new Set(PARTS);

const TREATMENTS: Array<{ pattern: RegExp; treatment: IntakeTreatment }> = [
  { pattern: /sustitucion y pintura|reemplazo y pintura|cambio y pintura/, treatment: 'replace_paint' },
  { pattern: /reparacion y pintura/, treatment: 'repair_paint' },
  { pattern: /restauracion y pintura/, treatment: 'paint' },
  { pattern: /montaje y pintura/, treatment: 'mount_and_paint' },
  { pattern: /montaje(?!\s+y\s+pintura)/, treatment: 'mount' },
  { pattern: /sustitucion|reemplazo|cambio de pieza/, treatment: 'replace' },
  { pattern: /pintura/, treatment: 'paint' },
  { pattern: /reparacion|hojalateria/, treatment: 'repair_paint' },
];

const LEVELS: Array<{ pattern: RegExp; level: IntakeSeverity }> = [
  { pattern: /(?<![a-z])(?:dano\s+)?medio[\s-]+leve(?![a-z])/, level: 'medio_leve' },
  { pattern: /(?<![a-z])(?:dano\s+)?medio[\s-]+fuerte(?![a-z])/, level: 'medio_fuerte' },
  { pattern: /(?<![a-z])(?:dano\s+)?fuerte(?![a-z])/, level: 'fuerte' },
  { pattern: /(?<![a-z])(?:dano\s+)?leve(?![a-z])/, level: 'leve' },
  { pattern: /(?<![a-z])(?:dano\s+)?medio(?![\s-]*(?:leve|fuerte))(?![a-z])/, level: 'medio' },
];

const MAKES: Array<{ name: string; label: string }> = [
  ['volkswagen', 'Volkswagen'],
  ['chevrolet', 'Chevrolet'],
  ['mitsubishi', 'Mitsubishi'],
  ['mercedes', 'Mercedes'],
  ['nissan', 'Nissan'],
  ['toyota', 'Toyota'],
  ['honda', 'Honda'],
  ['mazda', 'Mazda'],
  ['dodge', 'Dodge'],
  ['ford', 'Ford'],
  ['audi', 'Audi'],
  ['bmw', 'BMW'],
  ['kia', 'Kia'],
  ['hyundai', 'Hyundai'],
  ['seat', 'Seat'],
  ['jeep', 'Jeep'],
  ['mg', 'MG'],
  ['vw', 'Volkswagen'],
].map(([name, label]) => ({ name, label })).sort((left, right) => right.name.length - left.name.length);

const VEHICLE_COLORS = new Set([
  'blanco', 'negro', 'rojo', 'azul', 'gris', 'plata', 'plateado', 'verde', 'amarillo',
  'naranja', 'cafe', 'beige', 'dorado', 'vino', 'guinda', 'grafito', 'marfil', 'cobre',
  'bronce', 'tinto', 'arena', 'crema', 'hueso',
]);

export const INTAKE_TREATMENTS = ['repair_paint', 'paint', 'replace_paint', 'replace', 'mount_and_paint', 'mount'] as const;
export const INTAKE_SEVERITIES = ['leve', 'medio_leve', 'medio', 'medio_fuerte', 'fuerte'] as const;
export const INTAKE_VIABILITIES = ['repairable', 'non_repairable', 'uncertain', 'unknown'] as const;
export const INTAKE_PRICE_BASES = ['customer_estimate', 'acquisition_cost', 'supplier_confirmed', 'contracted', 'unknown'] as const;
export const INTAKE_REPLACEMENT_KINDS = ['generic_high_quality', 'oem', 'used_reconditioned'] as const;
export type IntakeTreatment = (typeof INTAKE_TREATMENTS)[number];
export type IntakeSeverity = (typeof INTAKE_SEVERITIES)[number];
export type IntakeViability = (typeof INTAKE_VIABILITIES)[number];
export type IntakePriceBasis = (typeof INTAKE_PRICE_BASES)[number];
export type IntakeReplacementKind = (typeof INTAKE_REPLACEMENT_KINDS)[number];
export type IntakeChannel = 'af' | 'rq' | 'cq';
export type IntakeService = 'exterior_bath' | 'bath_with_bodywork' | 'color_change';

export type IntakeLine = {
  part: string;
  treatment: IntakeTreatment;
  scope: string | null;
  severity: IntakeSeverity | null;
  severitySource: 'human_declaration' | 'visual_inference' | null;
  /** line: el daño pertenece a esta partida. original_zone: es el daño de la pieza original, no de la refacción. */
  severityRole: 'line' | 'original_zone' | null;
  priceMxn: number;
  /** canonical: la frase coincide con el catálogo. pending: se conserva el nombre declarado. */
  partNormalization: 'canonical' | 'pending';
  /** replacement_part: precio de la refacción. work: la partida de siempre. */
  charge: 'work' | 'replacement_part';
  priceBasis: IntakePriceBasis;
  commercialMarkupIncluded: true | null;
  replacementKind: IntakeReplacementKind | null;
  replacementCondition: 'new_undamaged' | null;
  zoneViability: IntakeViability;
  zoneOriginalSeverity: IntakeSeverity | null;
  zoneAuthorizedTreatment: 'replace' | null;
};

export type IntakeZone = {
  part: string;
  viability: IntakeViability;
  originalSeverity: IntakeSeverity | null;
  authorizedTreatment: 'replace' | null;
};

export type IntakeDraft = {
  origin: typeof HUMAN_INTAKE_ORIGIN;
  channel: IntakeChannel;
  vehicle: {
    make: string | null;
    model: string | null;
    year: number | null;
    variant: string | null;
  };
  colors: {
    exterior: string | null;
    exteriorSource: 'human_declaration' | 'visual_inference' | null;
    requested: string | null;
    finish: string | null;
    baseColor: BaseColor | null;
    paintSystem: PaintSystem | null;
  };
  lines: IntakeLine[];
  zones: IntakeZone[];
  internalDamage: InternalDamageFinding[];
  totalMxn: number | null;
  /** human_declaration: el texto trae el total. calculated_from_lines: se sumaron todas las partidas leídas. */
  totalSource: 'human_declaration' | 'calculated_from_lines' | null;
  conditions: string[];
  service: IntakeService | null;
  paintScope: PaintScopeReading;
  gaps: string[];
  notes: string[];
  sourceKey: string;
};

export type IntakeCorrections = {
  channel?: IntakeChannel;
  vehicle?: Partial<IntakeDraft['vehicle']>;
  colors?: Partial<Pick<IntakeDraft['colors'], 'exterior' | 'requested'>>;
  lines?: Array<Partial<IntakeLine> & { part?: string }>;
  totalMxn?: number | null;
  conditions?: string[];
  service?: IntakeService;
};

export type ModelSuggestion = { year: number | null };

const CORRECTION_KEYS = new Set(['channel', 'vehicle', 'colors', 'lines', 'totalMxn', 'conditions', 'service']);
const VEHICLE_KEYS = new Set(['make', 'model', 'year', 'variant']);
const COLOR_KEYS = new Set(['exterior', 'requested']);
const LINE_KEYS = new Set(['part', 'treatment', 'severity', 'priceMxn']);
const AUTHORITY = new Set([
  'origin', 'intake_origin', 'validated', 'operatorrole', 'operator_role', 'human_verified',
  'humanvalidated', 'authorization', 'authenticated_owner', 'email', 'role', 'price',
]);

export function extractHumanIntake(text: string, photoCount: number, photoMark: string): IntakeDraft {
  const gaps: string[] = [];
  const notes: string[] = [];
  const body = quoteBody(text);
  if (EMAIL.test(body) || PHONE.test(body)) {
    return emptyDraft(photoMark, ['dato_personal']);
  }
  const read = readVehicle(body, notes);
  if (read.conflict) gaps.push('vehiculo_contradictorio');
  const colors = readColors(body, read.color, read.colorConflict, notes);
  if (colors.conflict) gaps.push('color_contradictorio');
  const intervention = enrichIntervention(body, readLines(body, gaps, notes));
  const lines = intervention.lines;
  for (const part of intervention.conflicts) {
    gaps.push('viabilidad_contradictoria');
    notes.push(`Hay dos viabilidades distintas para ${part}. Corrige la declaración antes de registrar.`);
  }
  const declaredTotal = readTotal(body);
  if (declaredTotal.cents) {
    gaps.push('precio_no_entero');
    notes.push('El total tiene centavos. El contrato solo admite pesos enteros.');
  }
  if (declaredTotal.conflict) {
    gaps.push('total_distinto');
    notes.push('Hay dos totales declarados distintos. Corrige el total antes de registrar.');
  }
  const conditions = readConditions(body);
  const service = readService(body, colors.colors.requested);
  const channel = chooseChannel(body, lines.length, photoCount, service);
  if (channel === 'ambiguous') gaps.push('canal_ambiguo');
  const lost = gaps.some((gap) => LOST_LINE.has(gap));
  const withhold = lost && lines.length > 0 && declaredTotal.value == null && !declaredTotal.conflict && !declaredTotal.cents;
  const resolvedTotal = declaredTotal.conflict || declaredTotal.cents || withhold
    ? { value: null, source: null as IntakeDraft['totalSource'] }
    : resolveTotal(lines, declaredTotal.value, service != null, gaps, notes);
  const totalMxn = resolvedTotal.value;
  const totalSource = totalMxn == null ? null : resolvedTotal.source;
  if (totalSource === 'calculated_from_lines' && lines.length > 1) {
    notes.push('El total se calculó sumando las partidas. No fue declarado en la cotización.');
  }
  if (withhold) {
    notes.push('Hay una partida con importe que no pudo interpretarse. El total no se calcula con las partidas restantes.');
  }
  if (lost && lines.length > 0 && declaredTotal.value != null && !declaredTotal.conflict && !declaredTotal.cents) {
    const sum = lines.reduce((total, line) => total + line.priceMxn, 0);
    if (sum === declaredTotal.value) {
      gaps.push('extraccion_incompleta');
      notes.push('El total declarado coincide solo con las partidas leídas. Quedó un importe sin interpretar.');
    }
  }
  const explained = gaps.some((gap) => gap === 'precio_no_entero' || gap === 'pieza_ambigua' || gap === 'tratamiento_incompatible' || gap === 'sin_precio' || gap === 'sin_tratamiento');
  if (lines.length === 0 && service == null && !explained) gaps.push('extraccion_insuficiente');
  const draft: IntakeDraft = {
    origin: HUMAN_INTAKE_ORIGIN,
    channel: channel === 'ambiguous' ? (photoCount > 0 ? 'af' : 'rq') : channel,
    vehicle: read.vehicle,
    colors: colors.colors,
    lines: lines.filter((line): line is IntakeLine => line.treatment != null && line.priceMxn != null),
    zones: intervention.zones,
    internalDamage: [],
    totalMxn,
    totalSource,
    conditions,
    service,
    paintScope: classifyPaintScope(body),
    gaps: unique(gaps),
    notes,
    sourceKey: sourceKey(body, photoMark),
  };
  if (channel === 'ambiguous') draft.gaps = unique([...draft.gaps, 'canal_ambiguo']);
  draft.internalDamage = detectInternalDamage(body, draft.lines.map((line) => line.part));
  return draft;
}

export function applyIntakeCorrections(draft: IntakeDraft, corrections: IntakeCorrections | undefined): IntakeDraft {
  if (!corrections) return draft;
  const next: IntakeDraft = {
    ...draft,
    vehicle: { ...draft.vehicle },
    colors: { ...draft.colors },
    lines: draft.lines.map((line) => ({ ...line })),
    conditions: [...draft.conditions],
    gaps: draft.gaps.filter((gap) => gap !== 'canal_ambiguo' && gap !== 'total_distinto' && gap !== 'total_no_declarado'),
    notes: [...(draft.notes ?? [])],
  };
  if (corrections.vehicle) next.gaps = next.gaps.filter((gap) => gap !== 'vehiculo_contradictorio');
  if (corrections.colors) next.gaps = next.gaps.filter((gap) => gap !== 'color_contradictorio');
  if (corrections.channel) next.channel = corrections.channel;
  if (corrections.service) next.service = corrections.service;
  if (corrections.vehicle) {
    next.vehicle = {
      make: corrections.vehicle.make === undefined ? next.vehicle.make : blank(corrections.vehicle.make),
      model: corrections.vehicle.model === undefined ? next.vehicle.model : blank(corrections.vehicle.model),
      year: corrections.vehicle.year === undefined ? next.vehicle.year : corrections.vehicle.year,
      variant: corrections.vehicle.variant === undefined ? next.vehicle.variant : blank(corrections.vehicle.variant),
    };
  }
  if (corrections.colors) {
    if (corrections.colors.exterior !== undefined) {
      next.colors.exterior = blank(corrections.colors.exterior);
      next.colors.exteriorSource = next.colors.exterior ? 'human_declaration' : null;
    }
    if (corrections.colors.requested !== undefined) next.colors.requested = blank(corrections.colors.requested);
  }
  if (corrections.lines) {
    next.lines = corrections.lines.flatMap((line, index) => {
      if (!line.part?.trim() || !line.treatment || !INTAKE_TREATMENTS.includes(line.treatment)) return [];
      if (!Number.isInteger(line.priceMxn) || (line.priceMxn ?? 0) < 1) return [];
      const severity = line.severity ?? null;
      const level = severity && INTAKE_SEVERITIES.includes(severity) ? severity : null;
      const prior = draft.lines[index];
      const part = line.part.trim();
      const keptVisual = prior?.severitySource === 'visual_inference'
        && prior.severity === level
        && prior.part === part;
      const sameWork = prior?.part === part && prior?.treatment === line.treatment;
      return [{
        part,
        treatment: line.treatment,
        scope: sameWork ? prior?.scope ?? null : null,
        severity: level,
        severitySource: level ? (keptVisual ? 'visual_inference' as const : 'human_declaration' as const) : null,
        severityRole: sameWork ? prior?.severityRole ?? (level ? 'line' as const : null) : (level ? 'line' as const : null),
        priceMxn: line.priceMxn as number,
        partNormalization: isCatalogPart(part) ? 'canonical' as const : 'pending' as const,
        charge: sameWork ? prior?.charge ?? 'work' : 'work',
        priceBasis: sameWork ? prior?.priceBasis ?? 'unknown' : 'unknown',
        commercialMarkupIncluded: sameWork ? prior?.commercialMarkupIncluded ?? null : null,
        replacementKind: sameWork ? prior?.replacementKind ?? null : null,
        replacementCondition: sameWork ? prior?.replacementCondition ?? null : null,
        zoneViability: sameWork ? prior?.zoneViability ?? 'unknown' : 'unknown',
        zoneOriginalSeverity: sameWork ? prior?.zoneOriginalSeverity ?? null : null,
        zoneAuthorizedTreatment: sameWork ? prior?.zoneAuthorizedTreatment ?? null : null,
      }];
    });
  }
  if (corrections.totalMxn !== undefined) {
    next.totalMxn = corrections.totalMxn;
    next.totalSource = corrections.totalMxn == null ? null : 'human_declaration';
  }
  if (corrections.conditions) next.conditions = corrections.conditions.map((item) => item.trim()).filter(Boolean).slice(0, 8);
  const sum = next.lines.reduce((total, line) => total + line.priceMxn, 0);
  if (next.channel !== 'cq' && next.lines.length > 0 && next.totalMxn !== sum) next.gaps = unique([...next.gaps, 'total_distinto']);
  if (next.channel === 'cq' && (next.totalMxn == null || next.totalMxn < 1)) next.gaps = unique([...next.gaps, 'total_no_declarado']);
  if (next.lines.length === 0 && next.service == null && next.channel !== 'cq') {
    next.gaps = unique([...next.gaps, 'extraccion_insuficiente']);
  }
  next.notes = (next.notes ?? []).filter((note) => {
    if ((note.startsWith('El total declarado') || note.startsWith('Hay dos totales')) && !next.gaps.includes('total_distinto')) return false;
    if (note.startsWith('Hay dos declaraciones') && !next.gaps.includes('vehiculo_contradictorio')) return false;
    if (note.startsWith('Hay dos colores') && !next.gaps.includes('color_contradictorio')) return false;
    if (note.startsWith('El tratamiento') && !next.gaps.includes('tratamiento_incompatible')) return false;
    return true;
  });
  if (next.gaps.includes('total_distinto') && next.totalMxn != null && !next.notes.some((note) => note.startsWith('El total declarado'))) {
    next.notes.push(totalNote(next.totalMxn, sum));
  }
  const classified = classifyPaintColor(next.colors.exterior, next.colors.finish);
  next.colors.baseColor = classified.baseColor;
  next.colors.paintSystem = classified.paintSystem;
  return next;
}

export function reviewTokenOf(draft: IntakeDraft, photoShas: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify({
    origin: draft.origin,
    channel: draft.channel,
    vehicle: draft.vehicle,
    colors: draft.colors,
    lines: draft.lines,
    zones: draft.zones,
    totalMxn: draft.totalMxn,
    conditions: draft.conditions,
    service: draft.service,
    paintScope: draft.paintScope,
    sourceKey: draft.sourceKey,
    photoShas,
  })).digest('hex');
}

export function readIntakeCorrections(value: unknown): IntakeCorrections {
  if (value == null) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new IntakeExtractError('rejected');
  const record = value as Record<string, unknown>;
  if (forbiddenKey(record)) throw new IntakeExtractError('rejected');
  if (Object.keys(record).some((key) => !CORRECTION_KEYS.has(key))) throw new IntakeExtractError('rejected');
  if (isAgentIntake(record)) throw new IntakeExtractError('rejected');
  const corrections: IntakeCorrections = {};
  if (record.channel != null) {
    if (record.channel !== 'af' && record.channel !== 'rq' && record.channel !== 'cq') throw new IntakeExtractError('invalid');
    corrections.channel = record.channel;
  }
  if (record.service != null) {
    if (record.service !== 'exterior_bath' && record.service !== 'bath_with_bodywork' && record.service !== 'color_change') {
      throw new IntakeExtractError('invalid');
    }
    corrections.service = record.service;
  }
  if (record.vehicle != null) corrections.vehicle = readVehicleCorrection(record.vehicle);
  if (record.colors != null) corrections.colors = readColorCorrection(record.colors);
  if (record.lines != null) corrections.lines = readLineCorrections(record.lines);
  if (record.totalMxn != null) {
    const total = record.totalMxn;
    if (typeof total !== 'number' || !Number.isInteger(total) || total < 1) throw new IntakeExtractError('invalid');
    corrections.totalMxn = total;
  }
  if (record.conditions != null) {
    if (!Array.isArray(record.conditions) || record.conditions.some((item) => typeof item !== 'string')) {
      throw new IntakeExtractError('invalid');
    }
    corrections.conditions = record.conditions;
  }
  return corrections;
}

const GROUNDED_LINE_KEYS = new Set(['part', 'treatment', 'priceMxn', 'severity']);
const TREATMENT_EVIDENCE: Record<IntakeTreatment, RegExp> = {
  repair_paint: /reparacion y pintura|reparacion|hojalateria/,
  paint: /restauracion y pintura|montaje y pintura|pintura/,
  replace_paint: /(?:reemplazo|cambio|sustitucion) y pintura/,
  replace: /reemplazo|cambio de pieza|sustitucion/,
  mount_and_paint: /montaje y pintura/,
  mount: /montaje(?!\s+y\s+pintura)/,
};

/**
 * Una propuesta de modelo solo entra si cada pieza, tratamiento e importe
 * aparece en el texto. No autoriza validaciones ni completa un total inventado.
 */
export function readGroundedExtraction(value: unknown, source: string): IntakeLine[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const record = value as Record<string, unknown>;
  if (forbiddenKey(record) || !Array.isArray(record.lines) || record.lines.length > 30) return [];
  const folded = fold(source);
  const lines: IntakeLine[] = [];
  for (const item of record.lines) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const line = item as Record<string, unknown>;
    if (forbiddenKey(line) || Object.keys(line).some((key) => !GROUNDED_LINE_KEYS.has(key))) return [];
    if (typeof line.part !== 'string' || !INTAKE_TREATMENTS.includes(line.treatment as IntakeTreatment)) return [];
    if (typeof line.priceMxn !== 'number' || !Number.isInteger(line.priceMxn) || line.priceMxn < 1) return [];
    const part = line.part.trim();
    if (!part || !folded.includes(fold(part)) || cutPart(part) === 'ambiguous') return [];
    if (!TREATMENT_EVIDENCE[line.treatment as IntakeTreatment].test(folded)) return [];
    if (!amountAppears(source, line.priceMxn)) return [];
    const severity = line.severity == null ? null : line.severity;
    const spoken = typeof severity === 'string' ? severity.replace(/_/g, ' ') : '';
    if (severity != null && (!INTAKE_SEVERITIES.includes(severity as IntakeSeverity) || !folded.replace(/-/g, ' ').includes(spoken))) {
      return [];
    }
    lines.push({
      part,
      treatment: line.treatment as IntakeTreatment,
      scope: null,
      severity: severity as IntakeSeverity | null,
      severitySource: severity ? 'human_declaration' : null,
      severityRole: severity ? 'line' : null,
      priceMxn: line.priceMxn,
      partNormalization: isCatalogPart(part) ? 'canonical' : 'pending',
      charge: 'work',
      priceBasis: 'unknown',
      commercialMarkupIncluded: null,
      replacementKind: null,
      replacementCondition: null,
      zoneViability: 'unknown',
      zoneOriginalSeverity: null,
      zoneAuthorizedTreatment: null,
    });
  }
  return lines;
}

export function applyGroundedExtraction(draft: IntakeDraft, proposal: IntakeLine[]): IntakeDraft {
  if (proposal.length === 0 || draft.lines.length > 0 || !draft.gaps.includes('extraccion_insuficiente')) return draft;
  if (draft.gaps.some((gap) => gap === 'pieza_ambigua' || gap === 'tratamiento_incompatible' || gap === 'precio_no_entero' || gap === 'dato_personal')) {
    return draft;
  }
  const lines = proposal;
  const gaps = draft.gaps.filter((gap) => gap !== 'extraccion_insuficiente');
  const sum = lines.reduce((total, line) => total + line.priceMxn, 0);
  const totalMxn = draft.totalMxn ?? (lines.length > 0 ? sum : null);
  const totalSource = draft.totalMxn != null ? draft.totalSource : totalMxn == null ? null : 'calculated_from_lines';
  return {
    ...draft,
    lines,
    gaps,
    notes: [...draft.notes],
    totalMxn,
    totalSource,
  };
}

function amountAppears(source: string, amount: number): boolean {
  const plain = String(amount);
  const grouped = amount.toLocaleString('en-US');
  const pattern = new RegExp(`(?:\\$\\s*${grouped}|\\$\\s*${plain}|\\b${plain}\\s*mxn\\b)(?:\\.00)?(?!\\d|,\\d|\\.\\d)`, 'i');
  return pattern.test(source);
}

/** Una salida de modelo solo puede proponer un año. No autoriza precio ni severidad. */
export function readModelSuggestion(value: unknown): ModelSuggestion | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (forbiddenKey(record) || isAgentIntake(record)) return null;
  if (Object.keys(record).some((key) => key !== 'year')) return null;
  if (record.year == null) return { year: null };
  const year = record.year;
  if (typeof year !== 'number' || !Number.isInteger(year) || year < 1900 || year > 2100) return null;
  return { year };
}

export class IntakeExtractError extends Error {
  readonly code: 'rejected' | 'invalid';
  constructor(code: 'rejected' | 'invalid') {
    super(code);
    this.name = 'IntakeExtractError';
    this.code = code;
  }
}

function quoteBody(text: string): string {
  return text.split(/\n/).map((raw) => {
    const plain = raw
      .replace(/[\u200e\u200f\ufeff]/g, '')
      .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '')
      .replace(/[*_~]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    return plain
      .replace(/^\[[^[\]]{1,90}\]\s*/, '')
      .replace(/^\+\d[\d\s().-]{6,}\d\s*:\s*/, '')
      .replace(/^Autofix\s*:\s*/i, '')
      .trim();
  }).filter(Boolean).join('\n');
}

function readVehicle(text: string, notes: string[]): { vehicle: IntakeDraft['vehicle']; color: string | null; conflict: boolean; colorConflict: boolean } {
  const labeled = (name: string) => new RegExp(`^${name}\\s*:\\s*(.+)$`, 'im').exec(text)?.[1]?.trim() ?? null;
  const yearText = labeled('a(?:n|ñ)o');
  const labeledYear = yearText && /^\d{4}$/.test(yearText) ? Number(yearText) : null;
  const vehicleLine = labeled('veh(?:i|í)culo');
  const labeledModel = labeled('modelo');
  const fromLabel = vehicleLine ? phraseVehicle(vehicleLine) : null;
  const naturals = [fromLabel, ...text.split(/\n/).flatMap((line) => {
    if (/^(?:marca|modelo|ano|version|vehiculo|color)\b/.test(fold(line))) return [];
    const found = naturalVehicle(line);
    if (!found) return [];
    if (/se observa/.test(fold(line))) found.color = null;
    return [found];
  })].filter((item): item is NonNullable<typeof fromLabel> => item != null);
  const make = agree(naturals.map((item) => item.make), labeled('marca'));
  const model = agree(naturals.map((item) => item.model), labeledModel);
  const yearValues = naturals.map((item) => item.year);
  const yearConflict = conflictingNumbers([labeledYear, ...yearValues]);
  const variant = agreeVariant([labeled('versi(?:o|ó)n'), ...naturals.map((item) => item.variant)]);
  const color = agree(naturals.map((item) => item.color), null);
  const conflict = make.conflict || model.conflict || yearConflict || variant.conflict;
  if (conflict) notes.push('Hay dos declaraciones distintas del vehículo. Corrige marca, modelo, año o versión antes de registrar.');
  return {
    vehicle: {
      make: make.conflict ? null : make.value,
      model: model.conflict ? null : model.value,
      year: yearConflict ? null : labeledYear ?? yearValues.find((item) => item != null) ?? yearIn(vehicleLine),
      variant: variant.conflict ? null : variant.value,
    },
    color: color.conflict ? null : color.value,
    conflict,
    colorConflict: color.conflict,
  };
}

function phraseVehicle(phrase: string): { make: string | null; model: string | null; year: number | null; variant: string | null; color: string | null } | null {
  const parsed = naturalVehicle(phrase);
  if (parsed) return parsed;
  const year = yearIn(phrase);
  const model = phrase.replace(/\b(?:19|20)\d{2}\b/g, '').replace(/\s+/g, ' ').trim() || null;
  if (!model && year == null) return null;
  return { make: null, model, year, variant: null, color: null };
}

function vehicleColorName(token: string): string | null {
  if (VEHICLE_COLORS.has(token)) return token;
  if (!token.endsWith('a')) return null;
  const masculine = `${token.slice(0, -1)}o`;
  return VEHICLE_COLORS.has(masculine) ? masculine : null;
}

function naturalVehicle(line: string): { make: string | null; model: string | null; year: number | null; variant: string | null; color: string | null } | null {
  const tokens = line.match(/[0-9A-Za-zÁÉÍÓÚÜÑáéíóúüñ.]+/g) ?? [];
  const index = tokens.findIndex((token) => MAKES.some((make) => fold(token) === make.name));
  if (index < 0) return null;
  const make = MAKES.find((item) => fold(tokens[index]) === item.name);
  if (!make) return null;
  const modelTokens: string[] = [];
  const variantTokens: string[] = [];
  let year: number | null = null;
  let color: string | null = null;
  let modelClosed = false;
  for (const token of tokens.slice(index + 1)) {
    const folded = fold(token);
    if (folded === 'ano' || folded === 'color' || folded === 'exterior' || folded === 'version' || folded === 'modelo') continue;
    if (PARTS.includes(folded) || folded === 'dano' || folded === 'reparacion' || folded === 'pintura') break;
    if (/^(?:19|20)\d{2}$/.test(token)) {
      year = Number(token);
      modelClosed = true;
      continue;
    }
    const colorName = vehicleColorName(folded);
    if (colorName) {
      color = colorName;
      modelClosed = true;
      continue;
    }
    if (!modelClosed) {
      modelTokens.push(token);
      if (looksLikeVariant(token) && modelTokens.length > 1) {
        variantTokens.push(modelTokens.pop() as string);
        modelClosed = true;
      }
      continue;
    }
    if (looksLikeVariant(token)) variantTokens.push(token);
  }
  if (modelTokens.length === 0 && year == null && variantTokens.length === 0 && color == null) return null;
  return {
    make: make.label,
    model: modelTokens.join(' ') || null,
    year,
    variant: variantTokens.join(' ') || null,
    color,
  };
}

function looksLikeVariant(token: string): boolean {
  return /\d/.test(token) || /^[a-z]\d/i.test(token);
}

function agree(values: Array<string | null>, labeled: string | null): { value: string | null; conflict: boolean } {
  const present = [labeled, ...values].filter((item): item is string => Boolean(item?.trim()));
  const keys = new Set(present.map((item) => fold(item)));
  if (keys.size > 1) return { value: null, conflict: true };
  return { value: present[0] ?? null, conflict: false };
}

function agreeVariant(values: Array<string | null>): { value: string | null; conflict: boolean } {
  const sets = values.filter((item): item is string => Boolean(item?.trim())).map((item) => item.split(/\s+/));
  if (sets.length === 0) return { value: null, conflict: false };
  const longest = sets.reduce((left, right) => (left.length >= right.length ? left : right));
  const conflict = sets.some((set) => set.some((token) => !longest.some((item) => fold(item) === fold(token))));
  return { value: conflict ? null : longest.join(' '), conflict };
}

function conflictingNumbers(values: Array<number | null>): boolean {
  const present = values.filter((item): item is number => item != null);
  return new Set(present).size > 1;
}

function yearIn(value: string | null): number | null {
  const match = value?.match(/\b((?:19|20)\d{2})\b/);
  return match ? Number(match[1]) : null;
}

function readColors(text: string, vehicleColor: string | null, vehicleColorConflict: boolean, notes: string[]): { colors: IntakeDraft['colors']; conflict: boolean } {
  const reading = interpretColorStatement(text);
  const spokenSource = reading?.exteriorProvenance === 'human_declaration' || reading?.exteriorProvenance === 'visual_inference'
    ? reading.exteriorProvenance
    : null;
  const spoken = spokenSource ? reading?.exteriorColor?.toLocaleLowerCase('es-MX') ?? null : null;
  const requested = reading?.requestedProvenance === 'human_declaration' ? reading.requestedColor?.toLocaleLowerCase('es-MX') ?? null : null;
  const labeled = /(?:^|\n)\s*color exterior\s*:\s*([^\n]+)/i.exec(text)?.[1]?.trim().split(/\s+/).at(-1) ?? null;
  const labeledColor = labeled && VEHICLE_COLORS.has(fold(labeled)) ? fold(labeled) : null;
  const conflict = vehicleColorConflict
    || Boolean(vehicleColor && labeledColor && fold(vehicleColor) !== labeledColor)
    || Boolean(vehicleColor && spoken && fold(vehicleColor) !== fold(spoken))
    || Boolean(labeledColor && spoken && labeledColor !== fold(spoken));
  if (conflict) notes.push('Hay dos colores declarados. Corrige el color exterior antes de registrar.');
  const exterior = conflict ? null : vehicleColor ?? spoken;
  const source = exterior ? (vehicleColor ? 'human_declaration' : spokenSource) : null;
  const classified = classifyPaintColor(exterior, reading?.finish ?? null);
  return {
    colors: {
      exterior,
      exteriorSource: source && exterior ? source : null,
      requested,
      finish: reading?.finish ?? null,
      baseColor: classified.baseColor,
      paintSystem: classified.paintSystem,
    },
    conflict,
  };
}

function enrichIntervention(text: string, lines: IntakeLine[]): { lines: IntakeLine[]; zones: IntakeZone[]; conflicts: string[] } {
  type Decision = {
    part: string;
    viability: IntakeViability | null;
    originalSeverity: IntakeSeverity | null;
    authorizedTreatment: 'replace' | null;
    kind: IntakeReplacementKind | null;
    condition: 'new_undamaged' | null;
    priceBasis: IntakePriceBasis | null;
    markup: true | null;
    denyAcquisition: boolean;
    viabilityConflict: boolean;
  };
  const decisions = new Map<string, Decision>();
  let lastPart: string | null = null;
  const ensure = (part: string): Decision => {
    const key = fold(part);
    const current = decisions.get(key);
    if (current) return current;
    const created: Decision = {
      part,
      viability: null,
      originalSeverity: null,
      authorizedTreatment: null,
      kind: null,
      condition: null,
      priceBasis: null,
      markup: null,
      denyAcquisition: false,
      viabilityConflict: false,
    };
    decisions.set(key, created);
    return created;
  };
  for (const raw of text.split(/\n/)) {
    const pieces = raw.split(/(?<=\.)\s+/).map((item) => item.trim()).filter(Boolean);
    for (const sentence of pieces) {
      if (!sentence || /^total\b/i.test(sentence)) continue;
      if (isPricedWork(sentence)) {
        const priced = matchPart(sentence) ?? phrasePart(sentence);
        const zonePart = typeof priced === 'string' ? priced : null;
        if (zonePart) lastPart = zonePart;
        if (zonePart && /refaccion|viabilidad|irrecuperable|irreparable|reparable/.test(fold(sentence))) {
          const decision = ensure(canonicalPart(zonePart, lines));
          recordZoneFacts(decision, sentence);
        }
        continue;
      }
      const named = matchPart(sentence);
      const folded = fold(sentence);
      const bound = named ?? ((/refaccion|sustituir|reemplazar|precio estimado|incremento comercial|irrecuperable|irreparable|reparable|reparar|viabilidad/.test(folded)) ? lastPart : null);
      if (named) lastPart = named;
      if (!bound && !/refaccion|precio estimado|incremento comercial|costo real|costo de adquisicion/.test(folded)) continue;
      const targetName = bound ?? (lines.filter((line) => line.charge === 'replacement_part').length === 1
        ? lines.find((line) => line.charge === 'replacement_part')?.part ?? null
        : null);
      if (!targetName) continue;
      const decision = ensure(canonicalPart(targetName, lines));
      recordZoneFacts(decision, sentence);
    }
  }
  const zones: IntakeZone[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    if (line.charge !== 'replacement_part') continue;
    const key = fold(line.part);
    if (seen.has(key)) continue;
    seen.add(key);
    const decision = decisions.get(key);
    zones.push({
      part: line.part,
      viability: decision?.viability ?? 'unknown',
      originalSeverity: decision?.originalSeverity ?? null,
      authorizedTreatment: decision?.authorizedTreatment ?? 'replace',
    });
  }
  for (const decision of decisions.values()) {
    const key = fold(decision.part);
    if (seen.has(key)) continue;
    if (!decision.viability && !decision.originalSeverity) continue;
    seen.add(key);
    zones.push({
      part: canonicalPart(decision.part, lines),
      viability: decision.viability ?? 'unknown',
      originalSeverity: decision.originalSeverity,
      authorizedTreatment: decision.authorizedTreatment,
    });
  }
  for (const zone of zones) {
    const decision = decisions.get(fold(zone.part));
    const siblings = lines.filter((line) => fold(line.part) === fold(zone.part));
    for (const line of siblings) {
      line.zoneViability = zone.viability;
      line.zoneOriginalSeverity = zone.originalSeverity;
      line.zoneAuthorizedTreatment = zone.authorizedTreatment;
    }
    const anchor = siblings.find((line) => line.charge !== 'replacement_part');
    if (anchor && zone.originalSeverity && !anchor.severity) {
      anchor.severity = zone.originalSeverity;
      anchor.severitySource = 'human_declaration';
      anchor.severityRole = 'original_zone';
    }
    if (anchor && zone.originalSeverity && anchor.severity && anchor.severity !== zone.originalSeverity) {
      zone.originalSeverity = anchor.severity;
      for (const line of siblings) line.zoneOriginalSeverity = anchor.severity;
    }
    for (const line of siblings) {
      if (line.charge !== 'replacement_part' || !decision) continue;
      if (!line.replacementKind && decision.kind) line.replacementKind = decision.kind;
      if (!line.replacementCondition && decision.condition) line.replacementCondition = decision.condition;
      if (line.priceBasis === 'unknown' && decision.priceBasis) line.priceBasis = decision.priceBasis;
      if (decision.markup) line.commercialMarkupIncluded = true;
    }
  }
  const conflicts = [...decisions.values()].filter((item) => item.viabilityConflict).map((item) => item.part);
  return { lines, zones, conflicts };
}

function canonicalPart(part: string, lines: IntakeLine[]): string {
  return lines.find((line) => fold(line.part) === fold(part))?.part ?? part;
}

function isBarePart(line: string, part: string): boolean {
  const rest = fold(line).replace(fold(part), ' ').replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const leftover = rest.split(' ').filter((word) => word && !PART_STOPWORD.has(word) && !PART_LATERALITY.has(word));
  return leftover.length === 0;
}

function isNarrative(line: string): boolean {
  if (readMoney(line)) return false;
  const folded = fold(line);
  if (!matchPart(line) && !/refaccion/.test(folded)) return false;
  return /\b(?:tiene|requiere|requerida|importe|estimado|cliente|costo|compra|adquisicion|incremento|irrecuperable|irreparable|reparable|reparar|viabilidad|original|sustituir|reemplazar)\b/.test(folded);
}

function isPricedWork(line: string): boolean {
  if (readMoney(line)?.kind !== 'amount') return false;
  return Boolean(readReplacement(line) || treatmentOf(line) || phrasePart(line) || matchPart(line));
}

function readReplacement(line: string): { part: string; kind: IntakeReplacementKind | null; scope: string | null } | null {
  if (readMoney(line)?.kind !== 'amount' || !/refaccion/.test(fold(line))) return null;
  const described = /refacci[oó]n\s*:\s*(.+?)(?:\s*:\s*\$|\s+\$)/i.exec(line)?.[1]?.trim() ?? null;
  const comma = /^(.+?),\s*refacci[oó]n\b/i.exec(line.trim());
  const led = /^refacci[oó]n(?:\s+gen[eé]rica(?:\s+de\s+alta\s+calidad)?|\s+oem|\s+original|\s+usada|\s+reacondicionada)?\s+de\s+(.+)/i.exec(line.trim());
  const before = described ? line.slice(0, line.toLocaleLowerCase('es-MX').indexOf('refacci')) : null;
  const anchor = (before ? matchPart(before) : null) ?? (described ? matchPart(described) : null);
  const raw = anchor ?? comma?.[1] ?? led?.[1] ?? described;
  if (!raw) return null;
  const part = typeof raw === 'string' && anchor ? anchor : cutPart(raw);
  if (typeof part !== 'string') return null;
  const scope = described && fold(described) !== fold(part) && /\bcon\b/.test(fold(described)) ? described : null;
  return { part, kind: replacementKindOf(fold(line)), scope };
}

function replacementKindOf(folded: string): IntakeReplacementKind | null {
  if (/generica de alta calidad/.test(folded)) return 'generic_high_quality';
  if (/\boem\b/.test(folded) || /refaccion original/.test(folded)) return 'oem';
  if (/usada|reacondicionada/.test(folded)) return 'used_reconditioned';
  return null;
}

function replacementConditionOf(folded: string): boolean {
  const supply = folded.includes('refaccion') ? folded.slice(folded.indexOf('refaccion')) : '';
  return /sin dano|nueva y sin dano|nueva, sin dano/.test(supply);
}

const VIABILITY_NEGATIVE = /irrecuperable|irreparable|no\s+es\s+reparable|no\s+reparable|no\s+se\s+puede\s+reparar|no\s+puede\s+repararse/;
const VIABILITY_UNCERTAIN = /viabilidad\s+incierta/;
const VIABILITY_POSITIVE = /(?<![a-z])reparable(?![a-z])/;

function viabilityClause(folded: string): string {
  const head = folded.split(/refaccion/)[0] ?? folded;
  if (head === folded) return folded;
  if (VIABILITY_NEGATIVE.test(head) || VIABILITY_UNCERTAIN.test(head) || VIABILITY_POSITIVE.test(head)) return head;
  return '';
}

function viabilityOf(folded: string): IntakeViability | 'conflict' | null {
  const clause = viabilityClause(folded);
  if (!clause) return null;
  const negative = VIABILITY_NEGATIVE.test(clause);
  const uncertain = VIABILITY_UNCERTAIN.test(clause);
  const stripped = clause
    .replace(/irrecuperable/g, ' ')
    .replace(/irreparable/g, ' ')
    .replace(/no\s+es\s+reparable/g, ' ')
    .replace(/no\s+reparable/g, ' ')
    .replace(/no\s+se\s+puede\s+reparar/g, ' ')
    .replace(/no\s+puede\s+repararse/g, ' ')
    .replace(/viabilidad\s+incierta/g, ' ');
  const positive = VIABILITY_POSITIVE.test(stripped);
  if ([negative, uncertain, positive].filter(Boolean).length > 1) return 'conflict';
  if (negative) return 'non_repairable';
  if (uncertain) return 'uncertain';
  if (positive) return 'repairable';
  return null;
}

function recordZoneFacts(decision: {
  viability: IntakeViability | null;
  originalSeverity: IntakeSeverity | null;
  authorizedTreatment: 'replace' | null;
  kind: IntakeReplacementKind | null;
  condition: 'new_undamaged' | null;
  priceBasis: IntakePriceBasis | null;
  markup: true | null;
  denyAcquisition: boolean;
  viabilityConflict: boolean;
}, sentence: string) {
  const folded = fold(sentence);
  const viability = viabilityOf(folded);
  if (!decision.viabilityConflict && viability) {
    if (viability === 'conflict' || (decision.viability != null && decision.viability !== viability)) {
      decision.viability = null;
      decision.viabilityConflict = true;
    } else {
      decision.viability = viability;
    }
  }
  const severity = originalSeverityOf(sentence);
  if (severity && decision.originalSeverity && decision.originalSeverity !== severity) decision.originalSeverity = null;
  else if (severity) decision.originalSeverity = severity;
  if (/\bsustituir|\breemplazar|\bsustitucion\b/.test(folded)) decision.authorizedTreatment = 'replace';
  const kind = replacementKindOf(folded);
  if (kind) decision.kind = kind;
  if (replacementConditionOf(folded)) decision.condition = 'new_undamaged';
  if (/no es el costo|no es costo/.test(folded)) decision.denyAcquisition = true;
  const basis = priceBasisOf(folded, decision.denyAcquisition);
  if (basis && decision.priceBasis && decision.priceBasis !== basis) decision.priceBasis = null;
  else if (basis) decision.priceBasis = basis;
  if (/incremento comercial/.test(folded)) decision.markup = true;
}

function originalSeverityOf(sentence: string): IntakeSeverity | null {
  const folded = fold(sentence);
  const beforeSupply = folded.split(/refaccion/)[0] ?? folded;
  if (!/original|tiene dano|dano/.test(beforeSupply)) return null;
  return severityOf(beforeSupply)?.level ?? null;
}

function priceBasisOf(folded: string, denyAcquisition: boolean): IntakePriceBasis | null {
  if (/precio estimado al cliente/.test(folded)) return 'customer_estimate';
  if (/precio confirmado de proveedor|el proveedor confirma/.test(folded)) return 'supplier_confirmed';
  if (/precio contratado|precio final/.test(folded)) return 'contracted';
  if (!denyAcquisition && /costo real de (?:compra|adquisicion)|costo de adquisicion/.test(folded)) return 'acquisition_cost';
  return null;
}

function readLines(text: string, gaps: string[], notes: string[]): IntakeLine[] {
  type Block = {
    part: string;
    treatment: IntakeTreatment | null;
    severity: IntakeSeverity | null;
    severitySource: 'human_declaration' | 'visual_inference' | null;
    priceMxn: number | null;
    cents: boolean;
    raw: string;
    charge: 'work' | 'replacement_part';
    replacementKind: IntakeReplacementKind | null;
    scope: string | null;
    awaitingPrice: boolean;
  };
  const blocks: Block[] = [];
  let current: Block | null = null;
  let inherited: IntakeTreatment | null = null;
  const close = () => {
    if (!current) return;
    blocks.push(current);
    current = null;
  };
  for (const raw of text.split(/\n/)) {
    const line = raw.trim();
    if (!line || /^(?:marca|modelo|ano|version|vehiculo|color)\b/.test(fold(line))) continue;
    const heading = headingTreatment(line);
    if (/^total\b/i.test(line) || isCondition(line) || heading === 'clear') {
      close();
      inherited = null;
      continue;
    }
    if (heading) {
      close();
      inherited = heading;
      continue;
    }
    if (isNarrative(line)) {
      close();
      continue;
    }
    if (/refaccion/.test(fold(line)) && readMoney(line)?.kind === 'amount' && !readReplacement(line)) {
      close();
      gaps.push('partida_no_leida');
      notes.push(`No se pudo interpretar la refacción en: ${clip(line)}`);
      continue;
    }
    const replacement = readReplacement(line);
    if (replacement) {
      close();
      const price = readMoney(line);
      current = {
        part: replacement.part,
        treatment: 'replace',
        severity: null,
        severitySource: null,
        priceMxn: price?.kind === 'amount' ? price.amount : null,
        cents: price?.kind === 'cents',
        raw: line,
        charge: 'replacement_part',
        replacementKind: replacement.kind,
        scope: replacement.scope,
        awaitingPrice: false,
      };
      continue;
    }
    const phrased = phrasePart(line);
    if (phrased === 'ambiguous') {
      close();
      gaps.push('pieza_ambigua');
      notes.push(`No se pudo interpretar la pieza en: ${clip(line)}`);
      continue;
    }
    const unknown = phrased == null ? unknownWork(line) : null;
    if (unknown) {
      close();
      gaps.push('tratamiento_incompatible');
      notes.push(`El tratamiento de ${unknown} no corresponde a reparación, pintura, reemplazo ni montaje. No se pudo interpretar: ${clip(line)}`);
      continue;
    }
    const labeled = phrased == null ? pricedLabel(line) : null;
    if (labeled === 'ambiguous') {
      close();
      gaps.push('pieza_ambigua');
      notes.push(`No se pudo interpretar la pieza en: ${clip(line)}`);
      continue;
    }
    const part = phrased ?? matchPart(line) ?? (inherited && typeof labeled === 'string' ? labeled : null);
    if (part && !readMoney(line) && !treatmentOf(line) && !isBarePart(line, part)) {
      close();
      continue;
    }
    if (part) {
      close();
      const price = readMoney(line);
      const explicit = treatmentOf(line);
      const named = blocks.find((item) => fold(item.part) === fold(part))?.part ?? part;
      current = {
        part: named,
        treatment: explicit ?? inherited,
        severity: null,
        severitySource: null,
        priceMxn: price?.kind === 'amount' ? price.amount : null,
        cents: price?.kind === 'cents',
        raw: line,
        charge: 'work',
        replacementKind: null,
        scope: null,
        awaitingPrice: price?.kind !== 'amount' && (explicit != null || phrased != null || inherited == null),
      };
      const severity = severityOf(line);
      if (severity) {
        current.severity = severity.level;
        current.severitySource = severity.source;
      }
      continue;
    }
    const stray = readMoney(line);
    if (stray && current && current.priceMxn == null && !current.awaitingPrice) {
      gaps.push('partida_no_leida');
      notes.push(`No se pudo interpretar la partida en: ${clip(line)}`);
      continue;
    }
    if (stray && (current?.priceMxn != null || (!current && blocks.length > 0))) {
      gaps.push('partida_no_leida');
      notes.push(`No se pudo interpretar la partida en: ${clip(line)}`);
      continue;
    }
    if (/\d{1,2}:\d{2}/.test(line) && stray == null && naturalVehicle(line) == null) continue;
    if (!current) continue;
    current.raw = `${current.raw}\n${line}`;
    const treatment = treatmentOf(line);
    const severity = severityOf(line);
    const price = readMoney(line);
    if (treatment && !current.treatment) current.treatment = treatment;
    if (severity && !current.severity && current.charge !== 'replacement_part') {
      current.severity = severity.level;
      current.severitySource = severity.source;
    }
    if (price?.kind === 'cents') current.cents = true;
    if (price?.kind === 'amount' && current.priceMxn == null) current.priceMxn = price.amount;
  }
  close();
  const complete: Array<IntakeLine & { statement: string }> = [];
  for (const block of blocks) {
    if (block.cents) {
      gaps.push('precio_no_entero');
      notes.push(`El importe de ${block.part} tiene centavos. El contrato solo admite pesos enteros.`);
    } else if (block.priceMxn == null) {
      gaps.push('sin_precio');
      notes.push(`No se pudo interpretar el importe en: ${clip(block.raw)}`);
    }
    if (block.treatment == null) {
      if (unmappedTreatment(block.raw)) {
        gaps.push('tratamiento_incompatible');
        notes.push(`El tratamiento de ${block.part} no corresponde a reparación, pintura, reemplazo ni montaje. No se pudo interpretar: ${clip(block.raw)}`);
      } else {
        gaps.push('sin_tratamiento');
        notes.push(`No se pudo interpretar el tratamiento en: ${clip(block.raw)}`);
      }
    }
    if (block.treatment === 'mount' && !block.scope) {
      const sibling = blocks.find((item) => item.charge === 'replacement_part' && fold(item.part) === fold(block.part) && item.scope);
      const tail = sibling?.scope ? fold(sibling.scope).split(' con ').slice(1).join(' con ') : '';
      if (sibling?.scope && tail && fold(block.raw).includes(tail)) block.scope = sibling.scope;
    }
    if (block.treatment != null && block.priceMxn != null) {
      complete.push({
        part: block.part,
        treatment: block.treatment,
        scope: block.scope ?? scopeOf(block.raw, block.treatment),
        severity: block.charge === 'replacement_part' ? null : block.severity,
        severitySource: block.charge === 'replacement_part' ? null : block.severitySource,
        severityRole: block.charge === 'replacement_part' || !block.severity ? null : 'line',
        priceMxn: block.priceMxn,
        partNormalization: isCatalogPart(block.part) ? 'canonical' : 'pending',
        charge: block.charge,
        priceBasis: 'unknown',
        commercialMarkupIncluded: null,
        replacementKind: block.replacementKind,
        replacementCondition: null,
        zoneViability: 'unknown',
        zoneOriginalSeverity: null,
        zoneAuthorizedTreatment: null,
        statement: fold(block.raw),
      });
    }
  }
  return dedupeLines(complete, gaps, notes);
}

function headingTreatment(line: string): IntakeTreatment | 'clear' | null {
  if (readMoney(line)) return null;
  const folded = fold(line).replace(/^[^a-z]+/, '').replace(/:\s*$/, '').trim();
  if (!folded) return null;
  if (/^(?:servicios|valoracion|horario|garantia|condiciones|observaciones|notas|entrega)$/.test(folded)) return 'clear';
  if (/valoracion gratuita|que horario|entrega sujeta|posibles danos internos|cabina presurizada/.test(folded)) return 'clear';
  if (!/:\s*$/.test(line.trim())) return null;
  if (folded === 'reparacion y pintura' || folded === 'hojalateria' || folded === 'reparacion') return 'repair_paint';
  if (folded === 'montaje y pintura') return 'mount_and_paint';
  if (folded === 'restauracion y pintura' || folded === 'pintura') return 'paint';
  if (folded === 'montaje') return 'mount';
  if (folded === 'sustitucion' || folded === 'reemplazo') return 'replace';
  return null;
}

function pricedLabel(line: string): string | 'ambiguous' | null {
  if (readMoney(line)?.kind !== 'amount') return null;
  if (/^\s*(?:reparaci|restauraci|pintura|montaje|sustituci|reemplazo|cambio|hojalater|refacci)/i.test(line.replace(/^[\s\-*•]+/, ''))) return null;
  const head = line.replace(/^[\s\-*•]+/, '').split(/\s*:\s*\$|\s+\$/)[0] ?? '';
  return cutPart(head);
}

function dedupeLines(lines: Array<IntakeLine & { statement?: string }>, gaps: string[], notes: string[]): IntakeLine[] {
  const kept: Array<IntakeLine & { statement?: string }> = [];
  const index = new Map<string, number>();
  const keyOf = (line: IntakeLine) => `${fold(line.part)}|${line.treatment}|${line.charge}`;
  for (const line of lines) {
    const key = keyOf(line);
    const prior = index.get(key);
    if (prior == null) {
      index.set(key, kept.length);
      kept.push(line);
      continue;
    }
    const sameStatement = Boolean(line.statement) && kept[prior].statement === line.statement;
    if (kept[prior].priceMxn === line.priceMxn && sameStatement) {
      notes.push(`El importe de ${line.part} ya estaba contado. No se suma dos veces.`);
      continue;
    }
    gaps.push('importe_duplicado');
    notes.push(kept[prior].priceMxn === line.priceMxn
      ? `No se pudo demostrar que ${line.part} sea la misma partida. Queda pendiente.`
      : `Hay dos importes distintos para ${line.part}. Corrige la partida antes de registrar.`);
    kept.splice(prior, 1);
    index.clear();
    kept.forEach((item, position) => index.set(keyOf(item), position));
  }
  return kept.map(({ statement: _statement, ...line }) => line);
}

function readTotal(text: string): { value: number | null; conflict: boolean; cents: boolean } {
  const matches = [...text.matchAll(/(?:^|\n)\s*total(?:\s+(?:estimado|cotizado|mxn))?(?:\s+mxn)?\s*:?\s*\$?\s*(\d{1,3}(?:,\d{3})+|\d{3,6})(?:\.(\d{2}))?(?:\s*mxn)?/gi)];
  if (matches.some((match) => match[2] != null && match[2] !== '00')) return { value: null, conflict: false, cents: true };
  const values = matches
    .map((match) => Number(match[1].replace(/,/g, '')))
    .filter((value) => Number.isInteger(value) && value > 0);
  if (values.length === 0) return { value: null, conflict: false, cents: false };
  if (values.some((value) => value !== values[0])) return { value: null, conflict: true, cents: false };
  return { value: values[0], conflict: false, cents: false };
}

function resolveTotal(
  lines: Array<{ priceMxn: number | null }>,
  declared: number | null,
  commercial: boolean,
  gaps: string[],
  notes: string[],
): { value: number | null; source: IntakeDraft['totalSource'] } {
  const prices = lines.map((line) => line.priceMxn).filter((price): price is number => price != null);
  const sum = prices.reduce((total, price) => total + price, 0);
  if (commercial && prices.length === 0) {
    if (declared == null) gaps.push('total_no_declarado');
    return { value: declared, source: declared == null ? null : 'human_declaration' };
  }
  if (declared == null) {
    if (prices.length === 0) return { value: null, source: null };
    return { value: sum, source: 'calculated_from_lines' };
  }
  if (prices.length > 0 && declared !== sum) {
    gaps.push('total_distinto');
    notes.push(totalNote(declared, sum));
  }
  return { value: declared, source: 'human_declaration' };
}

function totalNote(declared: number, sum: number): string {
  const difference = Math.abs(declared - sum);
  return `El total declarado ${money(declared)} no coincide con la suma de las partidas ${money(sum)}. La diferencia es ${money(difference)}.`;
}

function money(value: number): string {
  return `$${value.toLocaleString('es-MX')}`;
}

function readConditions(text: string): string[] {
  return text.split(/\n/).map((line) => line.trim()).filter(isCondition).slice(0, 8);
}

function isCondition(line: string): boolean {
  const folded = fold(line);
  return /^(?:incluye|no incluye|garantia|tiempo|condicion)\b/.test(folded)
    || /dias habiles|cabina presurizada|sikkens|igualacion de tono|garantia de un ano|pendientes de cotizacion|sujetos a autorizacion/.test(folded);
}

function unmappedTreatment(text: string): boolean {
  const folded = fold(text);
  return /\brestauracion\b/.test(folded) && !/restauracion y pintura/.test(folded);
}

function readService(text: string, requested: string | null): IntakeService | null {
  const folded = fold(text);
  if (/cambio de [a-z]+ a [a-z]+/.test(folded) || requested) return 'color_change';
  if (/bano con hojalateria|hojalateria/.test(folded) && /bano/.test(folded)) return 'bath_with_bodywork';
  if (/bano exterior|bano de pintura/.test(folded)) return 'exterior_bath';
  return null;
}

function chooseChannel(text: string, parts: number, photos: number, service: IntakeService | null): IntakeChannel | 'ambiguous' {
  const folded = fold(text);
  const commercial = service != null || /bano exterior|bano de pintura|cambio de color/.test(folded);
  if (commercial && parts > 0) return 'ambiguous';
  if (commercial) return 'cq';
  if (parts === 0) return 'ambiguous';
  return photos > 0 ? 'af' : 'rq';
}

function matchPart(line: string): string | null {
  const folded = fold(line);
  const found = PARTS.find((part) => new RegExp(`(?:^|\\s)${part}(?=$|[\\s,.;:])`).test(folded));
  if (!found) return null;
  const start = folded.indexOf(found);
  return line.trim().slice(start, start + found.length);
}

function treatmentOf(line: string): IntakeTreatment | null {
  const folded = fold(line);
  if (/\brestauracion\b/.test(folded) && !/restauracion y pintura/.test(folded)) return null;
  return TREATMENTS.find((item) => item.pattern.test(folded))?.treatment ?? null;
}

function scopeOf(raw: string, treatment: IntakeTreatment | null): string | null {
  if (treatment === 'paint' && /restauracion y pintura/.test(fold(raw))) return 'Restauración y pintura';
  return null;
}

function severityOf(line: string): { level: IntakeSeverity; source: 'human_declaration' | 'visual_inference' } | null {
  const folded = fold(line);
  const level = LEVELS.find((item) => item.pattern.test(folded))?.level;
  if (!level) return null;
  return { level, source: /se observa/.test(folded) ? 'visual_inference' : 'human_declaration' };
}

function readMoney(line: string): { kind: 'amount'; amount: number } | { kind: 'cents' } | null {
  const match = /(?:\$\s*(\d{1,3}(?:,\d{3})+|\d{1,6})(?:\.(\d{2})(?!\d)|(?!\.\d)))|(?:\b(\d{1,3}(?:,\d{3})+|\d{3,6})(?:\.(\d{2})(?!\d)|(?!\.\d))\s*mxn\b)/i.exec(line);
  if (!match) return null;
  const cents = match[2] ?? match[4];
  if (cents != null && cents !== '00') return { kind: 'cents' };
  const amount = Number((match[1] ?? match[3]).replace(/,/g, ''));
  if (!Number.isInteger(amount) || amount < 1 || amount > 999999) return null;
  return { kind: 'amount', amount };
}

const LOST_LINE = new Set(['pieza_ambigua', 'tratamiento_incompatible', 'precio_no_entero', 'sin_precio', 'sin_tratamiento', 'partida_no_leida', 'importe_duplicado']);
const PART_STOP = /\s*(?:,\s*)?(?:incluyendo|incluye\b|da[nñ]o\b|medio(?:[\s-]+(?:leve|fuerte))?|leve|fuerte)\b|:\s*\$|\$|\bmxn\b/i;
const WORK_LEAD = '(?:reparaci[oó]n y pintura|restauraci[oó]n y pintura|montaje y pintura|montaje|(?:sustituci[oó]n|reemplazo|cambio)(?: y pintura)?|pintura|reparaci[oó]n|hojalater[ií]a)';
const LED_PART = new RegExp(`${WORK_LEAD}\\s+de\\s+(.+)`, 'i');
const LEADING_PART = new RegExp(`^(.+?)\\s+${WORK_LEAD}\\b`, 'i');
const PART_LATERALITY = new Set(['derecho', 'derecha', 'izquierdo', 'izquierda', 'delantero', 'delantera', 'trasero', 'trasera', 'ambos', 'ambas', 'lateral', 'superior', 'inferior', 'central']);
const PART_VAGUE = new Set(['varias', 'varios', 'pieza', 'piezas', 'algo', 'otros', 'otras', 'lo', 'que', 'se', 'vea', 'observe', 'observen', 'segun', 'danos', 'dano']);
const PART_STOPWORD = new Set(['de', 'del', 'la', 'el', 'los', 'las', 'y', 'o', 'en', 'con', 'para', 'un', 'una']);

function phrasePart(line: string): string | 'ambiguous' | null {
  const led = LED_PART.exec(line);
  if (led) return cutPart(led[1]);
  if (/^\s*(?:reparaci|restauraci|pintura|montaje|sustituci|reemplazo|cambio|hojalater)/i.test(line)) return null;
  if (readMoney(line) == null) return null;
  const leading = LEADING_PART.exec(line);
  return leading ? cutPart(leading[1]) : null;
}

function cutPart(raw: string): string | 'ambiguous' | null {
  const piece = raw.split(PART_STOP)[0] ?? '';
  const trimmed = piece.replace(/^[\s,.:;-]+|[\s,.:;-]+$/g, '').replace(/\s+/g, ' ').trim();
  if (!trimmed || trimmed.length > 80 || /\d/.test(trimmed)) return null;
  const folded = fold(trimmed);
  const tokens = folded.split(' ').filter(Boolean);
  if (tokens.length === 0 || tokens.length > 8) return null;
  if (tokens.some((token) => PART_VAGUE.has(token))) return 'ambiguous';
  if (/\s(?:o|y)\s/.test(folded) && !isCatalogPart(trimmed)) return 'ambiguous';
  const content = tokens.filter((token) => !PART_STOPWORD.has(token) && !PART_LATERALITY.has(token));
  if (content.length === 0 || content.every((token) => VEHICLE_COLORS.has(token))) return null;
  if (content.some((token) => token.length < 3)) return null;
  return trimmed;
}

function unknownWork(line: string): string | null {
  if (treatmentOf(line) || phrasePart(line)) return null;
  if (readMoney(line)?.kind !== 'amount') return null;
  const match = /^([\p{L}]{4,24})\s+de\s+(.+)/u.exec(line.trim());
  if (!match) return null;
  const part = cutPart(match[2]);
  return typeof part === 'string' ? part : null;
}

function clip(line: string): string {
  const text = line.trim().replace(/\s+/g, ' ');
  return text.length > 140 ? `${text.slice(0, 137)}...` : text;
}

export function isCatalogPart(part: string): boolean {
  return CATALOG.has(fold(part));
}

function readVehicleCorrection(value: unknown): IntakeCorrections['vehicle'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new IntakeExtractError('invalid');
  const record = value as Record<string, unknown>;
  if (forbiddenKey(record) || Object.keys(record).some((key) => !VEHICLE_KEYS.has(key))) throw new IntakeExtractError('rejected');
  const vehicle: IntakeCorrections['vehicle'] = {};
  if ('make' in record) vehicle.make = textOrNull(record.make);
  if ('model' in record) vehicle.model = textOrNull(record.model);
  if ('variant' in record) vehicle.variant = textOrNull(record.variant);
  if ('year' in record) {
    const year = record.year;
    if (year != null && (typeof year !== 'number' || !Number.isInteger(year) || year < 1900 || year > 2100)) {
      throw new IntakeExtractError('invalid');
    }
    vehicle.year = year == null ? null : year;
  }
  return vehicle;
}

function readColorCorrection(value: unknown): IntakeCorrections['colors'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new IntakeExtractError('invalid');
  const record = value as Record<string, unknown>;
  if (forbiddenKey(record) || Object.keys(record).some((key) => !COLOR_KEYS.has(key))) throw new IntakeExtractError('rejected');
  return {
    ...( 'exterior' in record ? { exterior: textOrNull(record.exterior) } : {}),
    ...( 'requested' in record ? { requested: textOrNull(record.requested) } : {}),
  };
}

function readLineCorrections(value: unknown): IntakeCorrections['lines'] {
  if (!Array.isArray(value) || value.length > 30) throw new IntakeExtractError('invalid');
  return value.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new IntakeExtractError('invalid');
    const record = item as Record<string, unknown>;
    if (forbiddenKey(record) || Object.keys(record).some((key) => !LINE_KEYS.has(key))) throw new IntakeExtractError('rejected');
    if (typeof record.part !== 'string' || !INTAKE_TREATMENTS.includes(record.treatment as IntakeTreatment)) {
      throw new IntakeExtractError('invalid');
    }
    if (!Number.isInteger(record.priceMxn)) throw new IntakeExtractError('invalid');
    const severity = record.severity == null ? null : record.severity;
    if (severity != null && !INTAKE_SEVERITIES.includes(severity as IntakeSeverity)) throw new IntakeExtractError('invalid');
    return {
      part: record.part,
      treatment: record.treatment as IntakeTreatment,
      severity: severity as IntakeSeverity | null,
      priceMxn: record.priceMxn as number,
    };
  });
}

function sourceKey(text: string, photoMark: string): string {
  const normalized = `${fold(text).replace(/\s+/g, ' ').trim()}\n${photoMark}`;
  const hex = createHash('sha256').update(normalized).digest('hex').slice(0, 32);
  return `wa-${hex.match(/.{8}/g)!.join('-')}`;
}

function emptyDraft(photoMark: string, gaps: string[]): IntakeDraft {
  return {
    origin: HUMAN_INTAKE_ORIGIN,
    channel: 'rq',
    vehicle: { make: null, model: null, year: null, variant: null },
    colors: { exterior: null, exteriorSource: null, requested: null, finish: null, baseColor: null, paintSystem: null },
    lines: [],
    zones: [],
    internalDamage: [],
    totalMxn: null,
    totalSource: null,
    conditions: [],
    service: null,
    paintScope: unknownPaintScope(),
    gaps,
    notes: [],
    sourceKey: sourceKey('', photoMark),
  };
}

function forbiddenKey(record: Record<string, unknown>): boolean {
  return Object.keys(record).some((key) => AUTHORITY.has(key.toLowerCase()));
}

function textOrNull(value: unknown): string | null {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') throw new IntakeExtractError('invalid');
  return value.trim();
}

function blank(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed || null;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function fold(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

export function catalogPartsIn(text: string): string[] {
  const folded = fold(text);
  const taken: Array<[number, number, string]> = [];
  for (const part of PARTS) {
    const pattern = new RegExp(`(?:^|\\s)(${part})(?=$|[\\s,.;:])`, 'g');
    for (const match of folded.matchAll(pattern)) {
      const start = (match.index ?? 0) + match[0].lastIndexOf(part);
      const end = start + part.length;
      if (taken.some(([from, to]) => start < to && end > from)) continue;
      taken.push([start, end, part]);
    }
  }
  return taken.sort((left, right) => left[0] - right[0]).map((item) => item[2]);
}

export type QuotedJoint = {
  evidence: string;
  priceMxn: number;
  treatment: IntakeTreatment | null;
  parts: string[];
};

export function readQuotedJoints(text: string): { joints: QuotedJoint[]; incomplete: number } {
  const joints: QuotedJoint[] = [];
  let incomplete = 0;
  let heading: IntakeTreatment | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const headingRead = headingTreatment(line);
    if (headingRead === 'clear') {
      heading = null;
      continue;
    }
    if (headingRead) {
      heading = headingRead;
      continue;
    }
    const money = readMoney(line);
    if (money?.kind !== 'amount') continue;
    const parts = catalogPartsIn(line);
    const folded = fold(line.split('$')[0] ?? '')
      .replace(/reparacion y pintura|montaje y pintura|restauracion y pintura|sustitucion y pintura|reemplazo y pintura/g, ' ');
    const joined = /\sy\s/.test(folded) || /\b(?:ambas|conjunto|global|paquete)\b/.test(folded);
    if (!joined) continue;
    if (parts.length >= 2) {
      joints.push({
        evidence: line.replace(/^[\s\-*•]+/, ''),
        priceMxn: money.amount,
        treatment: treatmentOf(line) ?? heading,
        parts,
      });
      continue;
    }
    incomplete += 1;
  }
  return { joints, incomplete };
}
