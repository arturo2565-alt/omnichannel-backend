/**
 * Índice derivado de presentación. Copia metadatos que ya están en los
 * documentos. No es un expediente, no autoriza y no se publica al cliente
 * como si fuera la fuente.
 */

export const PRESENTATION_SCHEMA = '1.0.0';
export const VISUAL_PRESENTATION_PATH = 'data/presentation/visual.json';
export const REPAIR_PRESENTATION_PATH = 'data/presentation/repairs.json';
export const COMMERCIAL_PRESENTATION_PATH = 'data/presentation/commercial.json';
export const PRESENTATION_BYTE_LIMIT = 1_048_576;

const CASE_ID = /^AF-\d{6}$/;
const REPAIR_ID = /^RQ-\d{6}$/;
const QUOTE_ID = /^CQ-\d{6}$/;
const ARCHIVE = new Set(['not_provided', 'pending_private_archive', 'archived_private']);
const PAINT_CATEGORY = new Set(['exterior_repaint', 'exterior_with_interiors', 'color_change_full']);

export type VisualPresentationCard = {
  make: string | null;
  model: string | null;
  year: number | null;
  archiveStatus: 'not_provided' | 'pending_private_archive' | 'archived_private';
  integrity: 'complete' | 'incomplete';
  quotedTotalMxn: number;
  photoCount: number;
  lineCount: number;
  recordedAt: string;
};

export type RepairPresentationCard = {
  make: string | null;
  model: string | null;
  year: number | null;
  quotedTotalMxn: number | null;
  revisionCount: number;
  integrity: 'complete' | 'incomplete';
  recordedAt: string;
  parts: string[];
};

export type CommercialPresentationCard = {
  opportunityKey: string;
  make: string | null;
  model: string | null;
  year: number | null;
  service: string | null;
  quotedMxn: number | null;
  currentColor: string | null;
  revisionCount: number;
  integrity: 'complete' | 'incomplete';
  recordedAt: string;
  paintCategory: string | null;
  paintScope: Record<string, unknown> | null;
};

export type VisualPresentation = { schema_version: typeof PRESENTATION_SCHEMA; cards: Record<string, VisualPresentationCard> };
export type RepairPresentation = { schema_version: typeof PRESENTATION_SCHEMA; cards: Record<string, RepairPresentationCard> };
export type CommercialPresentation = { schema_version: typeof PRESENTATION_SCHEMA; cards: Record<string, CommercialPresentationCard> };

export function sameIdSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const known = new Set(left);
  return right.every((id) => known.has(id));
}

/**
 * Un archivo ausente cubre una colección vacía. Una colección con expedientes
 * y sin archivo no está cubierta: el lector vuelve al recorrido completo.
 */
export function presentationCovers(cards: Record<string, unknown> | null, ids: readonly string[]): boolean {
  if (ids.length === 0) return cards == null || sameIdSet(Object.keys(cards), []);
  if (!cards) return false;
  return sameIdSet(Object.keys(cards), ids);
}

export function canonicalVisual(cards: Record<string, VisualPresentationCard>): string {
  return canonical(cards);
}

export function canonicalRepairs(cards: Record<string, RepairPresentationCard>): string {
  return canonical(cards);
}

export function canonicalCommercial(cards: Record<string, CommercialPresentationCard>): string {
  return canonical(cards);
}

export function parseVisualPresentation(text: string): VisualPresentation | null {
  return parseCollection(text, CASE_ID, visualCard);
}

export function parseRepairPresentation(text: string): RepairPresentation | null {
  return parseCollection(text, REPAIR_ID, repairCard);
}

export function parseCommercialPresentation(text: string): CommercialPresentation | null {
  return parseCollection(text, QUOTE_ID, commercialCard);
}

export function applyPresentationDocument(
  captured: { document: string | null; complete: boolean; missing: string[] },
  current: string | null,
): { write: string | null; reason: 'incomplete' | 'unchanged' | 'written' } {
  if (!captured.complete || captured.document == null) return { write: null, reason: 'incomplete' };
  if (current === captured.document) return { write: null, reason: 'unchanged' };
  return { write: captured.document, reason: 'written' };
}

function canonical(cards: Record<string, unknown>): string {
  const ordered = Object.fromEntries(Object.keys(cards).sort().map((id) => [id, cards[id]]));
  return JSON.stringify({ schema_version: PRESENTATION_SCHEMA, cards: ordered });
}

function parseCollection<T>(
  text: string,
  pattern: RegExp,
  readCard: (value: unknown) => T | null,
): { schema_version: typeof PRESENTATION_SCHEMA; cards: Record<string, T> } | null {
  if (text.length > PRESENTATION_BYTE_LIMIT) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  const body = objectOf(parsed);
  if (!body || body.schema_version !== PRESENTATION_SCHEMA) return null;
  if (Object.keys(body).some((key) => key !== 'schema_version' && key !== 'cards')) return null;
  const cards = objectOf(body.cards);
  if (!cards) return null;
  const read: Record<string, T> = {};
  for (const [id, value] of Object.entries(cards)) {
    if (!pattern.test(id)) return null;
    const card = readCard(value);
    if (!card) return null;
    read[id] = card;
  }
  return { schema_version: PRESENTATION_SCHEMA, cards: read };
}

function visualCard(value: unknown): VisualPresentationCard | null {
  const card = objectOf(value);
  if (!card || !exactKeys(card, ['make', 'model', 'year', 'archiveStatus', 'integrity', 'quotedTotalMxn', 'photoCount', 'lineCount', 'recordedAt'])) {
    return null;
  }
  const archiveStatus = card.archiveStatus;
  if (typeof archiveStatus !== 'string' || !ARCHIVE.has(archiveStatus)) return null;
  const integrity = integrityOf(card.integrity);
  const make = nullableText(card.make, 80);
  const model = nullableText(card.model, 80);
  const year = nullableYear(card.year);
  const quotedTotalMxn = money(card.quotedTotalMxn);
  const photoCount = count(card.photoCount);
  const lineCount = count(card.lineCount);
  const recordedAt = stamp(card.recordedAt);
  if (
    !integrity
    || make === undefined
    || model === undefined
    || year === undefined
    || quotedTotalMxn == null
    || photoCount == null
    || lineCount == null
    || recordedAt == null
  ) return null;
  return {
    make,
    model,
    year,
    archiveStatus: archiveStatus as VisualPresentationCard['archiveStatus'],
    integrity,
    quotedTotalMxn,
    photoCount,
    lineCount,
    recordedAt,
  };
}

function repairCard(value: unknown): RepairPresentationCard | null {
  const card = objectOf(value);
  if (!card || !exactKeys(card, ['make', 'model', 'year', 'quotedTotalMxn', 'revisionCount', 'integrity', 'recordedAt', 'parts'])) {
    return null;
  }
  const integrity = integrityOf(card.integrity);
  const make = nullableText(card.make, 80);
  const model = nullableText(card.model, 80);
  const year = nullableYear(card.year);
  const quotedTotalMxn = card.quotedTotalMxn === null ? null : money(card.quotedTotalMxn);
  const revisionCount = count(card.revisionCount);
  const recordedAt = stamp(card.recordedAt);
  const parts = textList(card.parts, 40, 80);
  if (
    !integrity
    || make === undefined
    || model === undefined
    || year === undefined
    || quotedTotalMxn === undefined
    || revisionCount == null
    || recordedAt == null
    || !parts
  ) return null;
  return { make, model, year, quotedTotalMxn, revisionCount, integrity, recordedAt, parts };
}

function commercialCard(value: unknown): CommercialPresentationCard | null {
  const card = objectOf(value);
  if (!card || !exactKeys(card, [
    'opportunityKey', 'make', 'model', 'year', 'service', 'quotedMxn', 'currentColor',
    'revisionCount', 'integrity', 'recordedAt', 'paintCategory', 'paintScope',
  ])) return null;
  const opportunityKey = requiredText(card.opportunityKey, 150);
  const make = nullableText(card.make, 80);
  const model = nullableText(card.model, 80);
  const year = nullableYear(card.year);
  const service = card.service === null ? null : requiredText(card.service, 40);
  const quotedMxn = card.quotedMxn === null ? null : money(card.quotedMxn);
  const currentColor = nullableText(card.currentColor, 80);
  const revisionCount = count(card.revisionCount);
  const integrity = integrityOf(card.integrity);
  const recordedAt = stamp(card.recordedAt);
  const paintCategory = card.paintCategory === null
    ? null
    : (typeof card.paintCategory === 'string' && PAINT_CATEGORY.has(card.paintCategory) ? card.paintCategory : undefined);
  const paintScope = paintScopeOf(card.paintScope);
  if (
    !opportunityKey
    || make === undefined
    || model === undefined
    || year === undefined
    || service === undefined
    || quotedMxn === undefined
    || currentColor === undefined
    || revisionCount == null
    || !integrity
    || recordedAt == null
    || paintCategory === undefined
    || paintScope === undefined
  ) return null;
  return {
    opportunityKey,
    make,
    model,
    year,
    service,
    quotedMxn,
    currentColor,
    revisionCount,
    integrity,
    recordedAt,
    paintCategory,
    paintScope,
  };
}

const PAINT_KEYS = [
  'annotationId', 'contractVersion', 'mode', 'coverage', 'bodywork',
  'bodyworkIntensity', 'category', 'provenance', 'historyCount',
];

function paintScopeOf(value: unknown): Record<string, unknown> | null | undefined {
  if (value == null) return null;
  const scope = objectOf(value);
  if (!scope || !exactKeys(scope, PAINT_KEYS)) return undefined;
  if (typeof scope.annotationId !== 'string' || scope.annotationId.length < 1 || scope.annotationId.length > 80) return undefined;
  if (typeof scope.contractVersion !== 'string' || scope.contractVersion.length > 40) return undefined;
  if (typeof scope.mode !== 'string' || typeof scope.coverage !== 'string') return undefined;
  if (typeof scope.bodywork !== 'string' || typeof scope.bodyworkIntensity !== 'string') return undefined;
  if (typeof scope.provenance !== 'string') return undefined;
  if (scope.category !== null && (typeof scope.category !== 'string' || !PAINT_CATEGORY.has(scope.category))) return undefined;
  if (!Number.isInteger(scope.historyCount) || Number(scope.historyCount) < 0) return undefined;
  return {
    annotationId: scope.annotationId,
    contractVersion: scope.contractVersion,
    mode: scope.mode,
    coverage: scope.coverage,
    bodywork: scope.bodywork,
    bodyworkIntensity: scope.bodyworkIntensity,
    category: scope.category,
    provenance: scope.provenance,
    historyCount: scope.historyCount,
  };
}

function exactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).length === keys.length && Object.keys(value).every((key) => allowed.has(key));
}

function objectOf(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function integrityOf(value: unknown): 'complete' | 'incomplete' | null {
  return value === 'complete' || value === 'incomplete' ? value : null;
}

function nullableText(value: unknown, max: number): string | null | undefined {
  if (value === null) return null;
  return requiredText(value, max);
}

function requiredText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text || text.length > max || text !== value) return undefined;
  return text;
}

function nullableYear(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (!Number.isInteger(value) || Number(value) < 1900 || Number(value) > 2100) return undefined;
  return Number(value);
}

function money(value: unknown): number | undefined {
  if (!Number.isInteger(value) || Number(value) < 0 || Number(value) > 100_000_000) return undefined;
  return Number(value);
}

function count(value: unknown): number | null {
  if (!Number.isInteger(value) || Number(value) < 0 || Number(value) > 10_000) return null;
  return Number(value);
}

function stamp(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 40) return null;
  return value;
}

function textList(value: unknown, maxItems: number, maxText: number): string[] | null {
  if (!Array.isArray(value) || value.length > maxItems) return null;
  const parts: string[] = [];
  for (const item of value) {
    const text = requiredText(item, maxText);
    if (!text) return null;
    parts.push(text);
  }
  return parts;
}
