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

const TREATMENTS: Array<{ pattern: RegExp; treatment: IntakeTreatment }> = [
  { pattern: /reemplazo y pintura|cambio y pintura/, treatment: 'replace_paint' },
  { pattern: /reparacion y pintura/, treatment: 'repair_paint' },
  { pattern: /restauracion y pintura/, treatment: 'paint' },
  { pattern: /montaje y pintura/, treatment: 'mount_and_paint' },
  { pattern: /reemplazo|cambio de pieza/, treatment: 'replace' },
  { pattern: /pintura/, treatment: 'paint' },
  { pattern: /reparacion|hojalateria/, treatment: 'repair_paint' },
];

const LEVELS: Array<{ pattern: RegExp; level: IntakeSeverity }> = [
  { pattern: /(?<![a-z])(?:dano\s+)?medio[\s-]+leve(?![a-z])/, level: 'medio_leve' },
  { pattern: /(?<![a-z])(?:dano\s+)?medio[\s-]+fuerte(?![a-z])/, level: 'medio_fuerte' },
  { pattern: /(?<![a-z])(?:dano\s+)?fuerte(?![a-z])/, level: 'fuerte' },
  { pattern: /(?<![a-z])(?:dano\s+)?leve(?![a-z])/, level: 'leve' },
  { pattern: /(?<![a-z])(?:dano\s+)?medio(?![a-z-])/, level: 'medio' },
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

export const INTAKE_TREATMENTS = ['repair_paint', 'paint', 'replace_paint', 'replace', 'mount_and_paint'] as const;
export const INTAKE_SEVERITIES = ['leve', 'medio_leve', 'medio', 'medio_fuerte', 'fuerte'] as const;
export type IntakeTreatment = (typeof INTAKE_TREATMENTS)[number];
export type IntakeSeverity = (typeof INTAKE_SEVERITIES)[number];
export type IntakeChannel = 'af' | 'rq' | 'cq';
export type IntakeService = 'exterior_bath' | 'bath_with_bodywork' | 'color_change';

export type IntakeLine = {
  part: string;
  treatment: IntakeTreatment;
  scope: string | null;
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
  const lines = readLines(body, gaps, notes);
  const declaredTotal = readTotal(body);
  if (declaredTotal.conflict) {
    gaps.push('total_distinto');
    notes.push('Hay dos totales declarados distintos. Corrige el total antes de registrar.');
  }
  const conditions = readConditions(body);
  const service = readService(body, colors.colors.requested);
  const channel = chooseChannel(body, lines.length, photoCount, service);
  if (channel === 'ambiguous') gaps.push('canal_ambiguo');
  const totalMxn = declaredTotal.conflict ? null : resolveTotal(lines, declaredTotal.value, service != null, gaps, notes);
  if (lines.length === 0 && service == null) gaps.push('extraccion_insuficiente');
  const draft: IntakeDraft = {
    origin: HUMAN_INTAKE_ORIGIN,
    channel: channel === 'ambiguous' ? (photoCount > 0 ? 'af' : 'rq') : channel,
    vehicle: read.vehicle,
    colors: colors.colors,
    lines: lines.filter((line): line is IntakeLine => line.treatment != null && line.priceMxn != null),
    totalMxn,
    conditions,
    service,
    gaps: unique(gaps),
    notes,
    sourceKey: sourceKey(body, photoMark),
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
    if (VEHICLE_COLORS.has(folded)) {
      color = folded;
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
  return {
    colors: {
      exterior,
      exteriorSource: source && exterior ? source : null,
      requested,
    },
    conflict,
  };
}

function readLines(text: string, gaps: string[], notes: string[]): IntakeLine[] {
  type Block = {
    part: string;
    treatment: IntakeTreatment | null;
    severity: IntakeSeverity | null;
    severitySource: 'human_declaration' | 'visual_inference' | null;
    priceMxn: number | null;
    raw: string;
  };
  const blocks: Block[] = [];
  let current: Block | null = null;
  const close = () => {
    if (!current) return;
    blocks.push(current);
    current = null;
  };
  for (const raw of text.split(/\n/)) {
    const line = raw.trim();
    if (!line || /^(?:marca|modelo|ano|version|vehiculo|color)\b/.test(fold(line))) continue;
    if (/^total\b/i.test(line) || isCondition(line)) {
      close();
      continue;
    }
    const part = matchPart(line);
    if (part) {
      close();
      current = { part, treatment: treatmentOf(line), severity: null, severitySource: null, priceMxn: priceOf(line), raw: line };
      const severity = severityOf(line);
      if (severity) {
        current.severity = severity.level;
        current.severitySource = severity.source;
      }
      continue;
    }
    if (/\d{1,2}:\d{2}/.test(line) && priceOf(line) == null && naturalVehicle(line) == null) continue;
    if (!current) continue;
    current.raw = `${current.raw}\n${line}`;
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
  close();
  const complete: IntakeLine[] = [];
  for (const block of blocks) {
    if (block.priceMxn == null) gaps.push('sin_precio');
    if (block.treatment == null) {
      if (unmappedTreatment(block.raw)) {
        gaps.push('tratamiento_incompatible');
        notes.push(`El tratamiento de ${block.part} no corresponde a reparación, pintura, reemplazo ni montaje. Corrígelo antes de registrar.`);
      } else {
        gaps.push('sin_tratamiento');
      }
    }
    if (block.treatment != null && block.priceMxn != null) {
      complete.push({
        part: block.part,
        treatment: block.treatment,
        scope: scopeOf(block.raw, block.treatment),
        severity: block.severity,
        severitySource: block.severitySource,
        priceMxn: block.priceMxn,
      });
    }
  }
  return complete;
}

function readTotal(text: string): { value: number | null; conflict: boolean } {
  const matches = [...text.matchAll(/(?:^|\n)\s*total(?:\s+(?:estimado|cotizado|mxn))?(?:\s+mxn)?\s*:?\s*\$?\s*(\d{1,3}(?:,\d{3})+|\d{3,6})(?:\s*mxn)?/gi)];
  const values = matches
    .map((match) => Number(match[1].replace(/,/g, '')))
    .filter((value) => Number.isInteger(value) && value > 0);
  if (values.length === 0) return { value: null, conflict: false };
  if (values.some((value) => value !== values[0])) return { value: null, conflict: true };
  return { value: values[0], conflict: false };
}

function resolveTotal(
  lines: Array<{ priceMxn: number | null }>,
  declared: number | null,
  commercial: boolean,
  gaps: string[],
  notes: string[],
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
  if (prices.length > 0 && declared !== sum) {
    gaps.push('total_distinto');
    notes.push(totalNote(declared, sum));
  }
  return declared;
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
