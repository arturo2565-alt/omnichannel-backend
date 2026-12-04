import { createHash } from 'node:crypto';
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
].sort((left, right) => right.length - left.length);

const TREATMENTS: Array<{ pattern: RegExp; treatment: IntakeTreatment }> = [
  { pattern: /reemplazo y pintura|cambio y pintura/, treatment: 'replace_paint' },
  { pattern: /reparaci[oó]n y pintura/, treatment: 'repair_paint' },
  { pattern: /montaje y pintura/, treatment: 'mount_and_paint' },
  { pattern: /reemplazo|cambio de pieza/, treatment: 'replace' },
  { pattern: /pintura/, treatment: 'paint' },
  { pattern: /reparaci[oó]n|hojalater[ií]a/, treatment: 'repair_paint' },
];

const LEVELS: Array<{ pattern: RegExp; level: IntakeSeverity }> = [
  { pattern: /da[nñ]o medio[\s-]+leve/, level: 'medio_leve' },
  { pattern: /da[nñ]o medio[\s-]+fuerte/, level: 'medio_fuerte' },
  { pattern: /da[nñ]o leve/, level: 'leve' },
  { pattern: /da[nñ]o fuerte/, level: 'fuerte' },
  { pattern: /da[nñ]o medio/, level: 'medio' },
];

export const INTAKE_TREATMENTS = ['repair_paint', 'paint', 'replace_paint', 'replace', 'mount_and_paint'] as const;
export const INTAKE_SEVERITIES = ['leve', 'medio_leve', 'medio', 'medio_fuerte', 'fuerte'] as const;
export type IntakeTreatment = (typeof INTAKE_TREATMENTS)[number];
export type IntakeSeverity = (typeof INTAKE_SEVERITIES)[number];
export type IntakeChannel = 'af' | 'rq' | 'cq';
export type IntakeService = 'exterior_bath' | 'bath_with_bodywork' | 'color_change';

export type IntakeLine = {
  part: string;
  treatment: IntakeTreatment;
  severity: IntakeSeverity | null;
  severitySource: 'human_declaration' | 'visual_inference' | null;
  priceMxn: number;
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
  };
  lines: IntakeLine[];
  totalMxn: number | null;
  conditions: string[];
  service: IntakeService | null;
  gaps: string[];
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
  if (EMAIL.test(text) || PHONE.test(text)) {
    return emptyDraft(photoMark, ['dato_personal']);
  }
  const vehicle = readVehicle(text);
  const colors = readColors(text);
  const lines = readLines(text, gaps);
  const declaredTotal = readTotal(text);
  const conditions = readConditions(text);
  const service = readService(text, colors.requested);
  const channel = chooseChannel(text, lines.length, photoCount, service);
  if (channel === 'ambiguous') gaps.push('canal_ambiguo');
  const totalMxn = resolveTotal(lines, declaredTotal, service != null, gaps);
  if (lines.length === 0 && service == null) gaps.push('extraccion_insuficiente');
  if (lines.some((line) => line.treatment == null)) gaps.push('sin_tratamiento');
  const draft: IntakeDraft = {
    origin: HUMAN_INTAKE_ORIGIN,
    channel: channel === 'ambiguous' ? (photoCount > 0 ? 'af' : 'rq') : channel,
    vehicle,
    colors,
    lines: lines.filter((line): line is IntakeLine => line.treatment != null && line.priceMxn != null),
    totalMxn,
    conditions,
    service,
    gaps: unique(gaps),
    sourceKey: sourceKey(text, photoMark),
  };
  if (channel === 'ambiguous') draft.gaps = unique([...draft.gaps, 'canal_ambiguo']);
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
  };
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
      const keptVisual = prior?.severitySource === 'visual_inference'
        && prior.severity === level
        && prior.part === line.part.trim();
      return [{
        part: line.part.trim(),
        treatment: line.treatment,
        severity: level,
        severitySource: level ? (keptVisual ? 'visual_inference' as const : 'human_declaration' as const) : null,
        priceMxn: line.priceMxn as number,
      }];
    });
  }
  if (corrections.totalMxn !== undefined) next.totalMxn = corrections.totalMxn;
  if (corrections.conditions) next.conditions = corrections.conditions.map((item) => item.trim()).filter(Boolean).slice(0, 8);
  const sum = next.lines.reduce((total, line) => total + line.priceMxn, 0);
  if (next.channel !== 'cq' && next.lines.length > 0 && next.totalMxn !== sum) next.gaps = unique([...next.gaps, 'total_distinto']);
  if (next.channel === 'cq' && (next.totalMxn == null || next.totalMxn < 1)) next.gaps = unique([...next.gaps, 'total_no_declarado']);
  if (next.lines.length === 0 && next.service == null && next.channel !== 'cq') {
    next.gaps = unique([...next.gaps, 'extraccion_insuficiente']);
  }
  return next;
}

export function reviewTokenOf(draft: IntakeDraft, photoShas: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify({
    origin: draft.origin,
    channel: draft.channel,
    vehicle: draft.vehicle,
    colors: draft.colors,
    lines: draft.lines,
    totalMxn: draft.totalMxn,
    conditions: draft.conditions,
    service: draft.service,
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

function readVehicle(text: string): IntakeDraft['vehicle'] {
  const labeled = (name: string) => new RegExp(`^${name}\\s*:\\s*(.+)$`, 'im').exec(text)?.[1]?.trim() ?? null;
  const yearText = labeled('a[nñ]o');
  const year = yearText && /^\d{4}$/.test(yearText) ? Number(yearText) : null;
  const vehicleLine = labeled('veh[ií]culo');
  const model = labeled('modelo') ?? (vehicleLine ? vehicleLine.replace(/\b(?:19|20)\d{2}\b/g, '').trim() || null : null);
  return {
    make: labeled('marca'),
    model,
    year: year ?? yearIn(vehicleLine),
    variant: labeled('versi[oó]n'),
  };
}

function yearIn(value: string | null): number | null {
  const match = value?.match(/\b((?:19|20)\d{2})\b/);
  return match ? Number(match[1]) : null;
}

function readColors(text: string): IntakeDraft['colors'] {
  const reading = interpretColorStatement(text);
  const exterior = reading?.exteriorColor?.toLocaleLowerCase('es-MX') ?? null;
  const source = reading?.exteriorProvenance === 'human_declaration' || reading?.exteriorProvenance === 'visual_inference'
    ? reading.exteriorProvenance
    : null;
  return {
    exterior: source ? exterior : null,
    exteriorSource: source && exterior ? source : null,
    requested: reading?.requestedProvenance === 'human_declaration' ? reading.requestedColor?.toLocaleLowerCase('es-MX') ?? null : null,
  };
}

function readLines(text: string, gaps: string[]): IntakeLine[] {
  type Block = {
    part: string;
    treatment: IntakeTreatment | null;
    severity: IntakeSeverity | null;
    severitySource: 'human_declaration' | 'visual_inference' | null;
    priceMxn: number | null;
  };
  const blocks: Block[] = [];
  let current: Block | null = null;
  for (const raw of text.split(/\n/)) {
    const line = raw.trim();
    if (!line || /^total\b/i.test(line) || /^(marca|modelo|a[nñ]o|versi[oó]n|veh[ií]culo|color)\b/i.test(line)) continue;
    const part = matchPart(line);
    if (part) {
      if (current) blocks.push(current);
      current = { part, treatment: treatmentOf(line), severity: null, severitySource: null, priceMxn: priceOf(line) };
      const severity = severityOf(line);
      if (severity) {
        current.severity = severity.level;
        current.severitySource = severity.source;
      }
      continue;
    }
    if (!current) continue;
    const treatment = treatmentOf(line);
    const severity = severityOf(line);
    const price = priceOf(line);
    if (treatment && !current.treatment) current.treatment = treatment;
    if (severity && !current.severity) {
      current.severity = severity.level;
      current.severitySource = severity.source;
    }
    if (price != null && current.priceMxn == null) current.priceMxn = price;
    if (price != null && /\./.test(line) && !/^total\b/i.test(line)) gaps.push('precio_no_entero');
  }
  if (current) blocks.push(current);
  const complete: IntakeLine[] = [];
  for (const block of blocks) {
    if (block.priceMxn == null) gaps.push('sin_precio');
    if (block.treatment == null) gaps.push('sin_tratamiento');
    if (block.treatment != null && block.priceMxn != null) {
      complete.push({
        part: block.part,
        treatment: block.treatment,
        severity: block.severity,
        severitySource: block.severitySource,
        priceMxn: block.priceMxn,
      });
    }
  }
  return complete;
}

function readTotal(text: string): number | null {
  const match = /total(?:\s+cotizado)?\s*:?\s*\$?\s*(\d{1,3}(?:,\d{3})+|\d+)/i.exec(text);
  if (!match) return null;
  return Number(match[1].replace(/,/g, ''));
}

function resolveTotal(
  lines: Array<{ priceMxn: number | null }>,
  declared: number | null,
  commercial: boolean,
  gaps: string[],
): number | null {
  const prices = lines.map((line) => line.priceMxn).filter((price): price is number => price != null);
  const sum = prices.reduce((total, price) => total + price, 0);
  if (commercial && prices.length === 0) {
    if (declared == null) gaps.push('total_no_declarado');
    return declared;
  }
  if (declared == null) {
    if (prices.length === 1) return prices[0];
    if (prices.length > 1) gaps.push('total_no_declarado');
    return prices.length > 0 ? sum : null;
  }
  if (prices.length > 0 && declared !== sum) gaps.push('total_distinto');
  return declared;
}

function readConditions(text: string): string[] {
  return text.split(/\n/)
    .map((line) => line.trim())
    .filter((line) => /^(incluye|no incluye|garant[ií]a|tiempo|condici[oó]n)\b/i.test(line))
    .slice(0, 8);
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
  const found = PARTS.find((part) => new RegExp(`(^|\\s)${part}(\\s|$)`).test(folded));
  if (!found) return null;
  const start = folded.indexOf(found);
  return line.trim().slice(start, start + found.length);
}

function treatmentOf(line: string): IntakeTreatment | null {
  const folded = fold(line);
  return TREATMENTS.find((item) => item.pattern.test(folded))?.treatment ?? null;
}

function severityOf(line: string): { level: IntakeSeverity; source: 'human_declaration' | 'visual_inference' } | null {
  const folded = fold(line);
  const level = LEVELS.find((item) => item.pattern.test(folded))?.level;
  if (!level) return null;
  return { level, source: /se observa/.test(folded) ? 'visual_inference' : 'human_declaration' };
}

function priceOf(line: string): number | null {
  if (/\d\.\d/.test(line)) return null;
  const match = /\$\s*(\d{1,3}(?:,\d{3})+|\d+)|\b(\d{3,6})\s*mxn\b/i.exec(line);
  if (!match) return null;
  return Number((match[1] ?? match[2]).replace(/,/g, ''));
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
    colors: { exterior: null, exteriorSource: null, requested: null },
    lines: [],
    totalMxn: null,
    conditions: [],
    service: null,
    gaps,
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
