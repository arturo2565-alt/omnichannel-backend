import {
  ColorGithub,
  importColorReading,
  type ColorFiles,
  type ColorReading,
} from './color-annotation';
import { explicitFinishToken, explicitPaintPair, paintSystemOfFinish } from './paint-class';

/**
 * El color es opcional. Si el expediente ya quedó guardado y la anotación
 * falla, la importación sigue en pie y un reintento la completa sin un
 * identificador nuevo. No confirma la corrección del propietario.
 */

const HISTORICAL = new Set(['AF-000001', 'AF-000002', 'AF-000003']);
const COLORS = new Set([
  'blanco', 'negro', 'rojo', 'azul', 'gris', 'plata', 'plateado', 'verde', 'amarillo',
  'naranja', 'cafe', 'beige', 'dorado', 'vino', 'guinda', 'grafito', 'marfil', 'cobre',
  'bronce', 'tinto', 'arena', 'crema', 'hueso',
]);
const TOKEN = /[0-9A-Za-zÁÉÍÓÚÜÑáéíóúüñ]+(?:-[0-9A-Za-zÁÉÍÓÚÜÑáéíóúüñ]+)*/gu;
const CHANGE = /cambio de\s+([0-9A-Za-zÁÉÍÓÚÜÑáéíóúüñ-]+)\s+a\s+([0-9A-Za-zÁÉÍÓÚÜÑáéíóúüñ-]+)/giu;
const BATH = /ba[nñ]o de pintura(?:\s+en(?:\s+color)?)?\s+([0-9A-Za-zÁÉÍÓÚÜÑáéíóúüñ-]+)/giu;
const BATH_EXTERIOR = /ba[nñ]o exterior\s+en(?:\s+color)?\s+([0-9A-Za-zÁÉÍÓÚÜÑáéíóúüñ-]+)/giu;
const KEEP = /conserv(?:ar|ando)(?:\s+el)?\s+(?:color|tono)|mismo\s+(?:color|tono)/iu;
const ORIGINAL = /color original\s+([0-9A-Za-zÁÉÍÓÚÜÑáéíóúüñ-]+)/giu;
const VISUAL = /se observa de color\s+([0-9A-Za-zÁÉÍÓÚÜÑáéíóúüñ-]+)/giu;
const EXPLICIT = /en color\s+([0-9A-Za-zÁÉÍÓÚÜÑáéíóúüñ-]+)/giu;
const EXTERIOR_LABEL = /color exterior\s*:?\s+([0-9A-Za-zÁÉÍÓÚÜÑáéíóúüñ-]+)/giu;
const REQUESTED_LABEL = /color solicitado\s*:?\s+([0-9A-Za-zÁÉÍÓÚÜÑáéíóúüñ-]+)/giu;
const CODE = /(?:c[oó]digo(?:\s+de\s+pintura)?|clave)\s+([A-Za-z0-9]{2,12})/giu;
const FINISH = /(?:acabado|terminado)\s+(mate|satinado|brillante|perlado|met[aá]lico|metalizado|s[oó]lido|tricapa|bicapa)/giu;

export type ColorImportReport = {
  status: 'recorded' | 'already_recorded' | 'retained' | 'conflict' | 'pending' | 'rejected';
  enriched: boolean;
  subjectId: string;
  clarification?: boolean;
};

export function interpretColorStatement(value: string, options?: { paintRequest?: boolean }): ColorReading | null {
  const text = value.replace(/[^\S\n]+/g, ' ').replace(/ *\n */g, '\n').trim();
  if (!text) return null;
  const paintRequest = options?.paintRequest === true;
  const changes = uniquePairs([...text.matchAll(CHANGE)].map((match) => [match[1], match[2]] as const));
  const baths = uniqueTokens([
    ...[...text.matchAll(BATH)].map((match) => match[1]),
    ...[...text.matchAll(BATH_EXTERIOR)].map((match) => match[1]),
    ...(paintRequest ? [...text.matchAll(EXPLICIT)].map((match) => match[1]) : []),
  ]);
  const visuals = uniqueTokens([...text.matchAll(VISUAL)].map((match) => match[1]));
  const originals = uniqueTokens([...text.matchAll(ORIGINAL)].map((match) => match[1]));
  const explicit = paintRequest ? [] : uniqueTokens([...text.matchAll(EXPLICIT)]
    .filter((match) => !coveredBy(match.index ?? 0, [
      ...text.matchAll(BATH),
      ...text.matchAll(BATH_EXTERIOR),
      ...text.matchAll(CHANGE),
      ...text.matchAll(ORIGINAL),
    ]))
    .map((match) => match[1]));
  const labeledExterior = uniqueTokens([...text.matchAll(EXTERIOR_LABEL)].map((match) => match[1]));
  const labeledRequested = uniqueTokens([...text.matchAll(REQUESTED_LABEL)].map((match) => match[1]));
  const currents = uniqueTokens([...explicit.filter(isColor), ...vehicleColors(text)]);
  const keeping = KEEP.test(text);
  let ambiguous = false;
  if (changes.some(([from, to]) => !isColor(from) || !isColor(to))) ambiguous = true;
  if ([...baths, ...visuals, ...originals, ...explicit, ...labeledExterior, ...labeledRequested].some((token) => !isColor(token))) ambiguous = true;
  if (changes.length > 1 || baths.length > 1 || visuals.length > 1 || originals.length > 1 || currents.length > 1 || labeledExterior.length > 1 || labeledRequested.length > 1) {
    ambiguous = true;
  }
  const exteriorLabel = labeledExterior.length === 1 && isColor(labeledExterior[0]) ? labeledExterior[0] : null;
  const requestedLabel = labeledRequested.length === 1 && isColor(labeledRequested[0]) ? labeledRequested[0] : null;
  if (exteriorLabel && !(requestedLabel && fold(requestedLabel) !== fold(exteriorLabel)) && !currents.some((token) => fold(token) === fold(exteriorLabel))) {
    currents.push(exteriorLabel);
  }
  if (currents.length > 1) ambiguous = true;
  const knownChanges = changes.filter(([from, to]) => isColor(from) && isColor(to));
  const knownBaths = baths.filter(isColor);
  const knownVisuals = visuals.filter(isColor);
  const knownOriginals = originals.filter(isColor);
  if (knownChanges.length === 1) {
    const [from, to] = knownChanges[0];
    if (currents.some((token) => fold(token) !== fold(from))) ambiguous = true;
    if (knownBaths.some((token) => fold(token) !== fold(to))) ambiguous = true;
    if (knownVisuals.some((token) => fold(token) !== fold(from))) ambiguous = true;
    if (exteriorLabel && fold(exteriorLabel) !== fold(from)) ambiguous = true;
    if (requestedLabel && fold(requestedLabel) !== fold(to)) ambiguous = true;
  }
  if (keeping && knownChanges.length > 0) ambiguous = true;
  if (keeping && knownBaths.some((token) => knownOriginals.some((original) => fold(original) !== fold(token)) || currents.some((current) => fold(current) !== fold(token)) || (knownOriginals.length === 0 && currents.length === 0))) {
    ambiguous = true;
  }
  const pairedColor = explicitPaintPair(text);
  if (currents.length === 0 && pairedColor && isColor(pairedColor.color) && knownChanges.length === 0 && knownBaths.length === 0 && knownVisuals.length === 0) {
    currents.push(pairedColor.color);
  }
  const phraseFinish = explicitFinishToken(text);
  const accounted = new Set([...knownChanges.flat(), ...knownBaths, ...knownVisuals, ...knownOriginals, ...currents, exteriorLabel, requestedLabel].filter((token): token is string => Boolean(token)).map(fold));
  if ((text.match(TOKEN) ?? []).some((token) => isColor(token) && !accounted.has(fold(token)))) ambiguous = true;
  const labeledChange = Boolean(exteriorLabel && requestedLabel && fold(exteriorLabel) !== fold(requestedLabel));
  const known = knownChanges.length + currents.length + knownBaths.length + knownVisuals.length + knownOriginals.length + (labeledChange ? 2 : 0) + (requestedLabel && !labeledChange ? 1 : 0);
  if (ambiguous || (mentionsColor(text) && known === 0 && !phraseFinish)) return unknownReading();
  if (exteriorLabel && requestedLabel && fold(exteriorLabel) !== fold(requestedLabel)) {
    return compose(exteriorLabel, 'human_declaration', requestedLabel, knownOriginals[0] ?? null, text);
  }
  if (currents.length === 1 && requestedLabel && fold(requestedLabel) !== fold(currents[0])) {
    return compose(currents[0], 'human_declaration', requestedLabel, knownOriginals[0] ?? null, text);
  }
  if (knownChanges.length === 1) {
    const [from, to] = knownChanges[0];
    return compose(from, 'human_declaration', to, knownOriginals[0] ?? null, text);
  }
  if (currents.length === 1) {
    const bath = knownBaths[0] ?? null;
    const requested = paintRequest && bath && fold(bath) === fold(currents[0]) ? null : bath;
    return compose(currents[0], 'human_declaration', requested, knownOriginals[0] ?? null, text);
  }
  if (knownBaths.length === 1) {
    const seen = knownVisuals[0] ?? null;
    return compose(seen, seen ? 'visual_inference' : 'unknown', knownBaths[0], knownOriginals[0] ?? null, text);
  }
  if (knownOriginals.length === 1) {
    const seen = knownVisuals[0] ?? null;
    return compose(seen, seen ? 'visual_inference' : 'unknown', null, knownOriginals[0], text);
  }
  if (knownVisuals.length === 1) return compose(knownVisuals[0], 'visual_inference', null, null, text);
  if (requestedLabel) return compose(null, 'unknown', requestedLabel, knownOriginals[0] ?? null, text);
  if (phraseFinish) return compose(null, 'unknown', null, null, text);
  return null;
}

export function declaredColorReading(colors: {
  current: string | null;
  current_evidence: string;
  requested: string | null;
  requested_evidence: string;
}): ColorReading | null {
  const current = colors.current_evidence === 'customer_provided' ? colors.current : null;
  const requested = colors.requested_evidence === 'customer_provided' ? colors.requested : null;
  if (!current && !requested) return null;
  return {
    exteriorColor: current,
    exteriorProvenance: current ? 'human_declaration' : 'unknown',
    requestedColor: requested,
    requestedProvenance: requested ? 'human_declaration' : null,
    finish: null,
    finishProvenance: null,
    paintCode: null,
    paintCodeProvenance: null,
    originalColor: null,
    originalProvenance: null,
  };
}

export function commercialColorReading(input: {
  service: 'exterior_bath' | 'bath_with_bodywork' | 'color_change';
  colors: {
    current: string | null;
    current_evidence: string;
    requested: string | null;
    requested_evidence: string;
  };
  statement?: string | null;
}): ColorReading | null {
  const structured = declaredColorReading(input.colors);
  const statement = typeof input.statement === 'string' ? input.statement.trim() : '';
  const spoken = statement
    ? interpretColorStatement(statement, { paintRequest: input.service !== 'color_change' })
    : null;
  return mergeColorReadings(structured, spoken);
}

function mergeColorReadings(base: ColorReading | null, extra: ColorReading | null): ColorReading | null {
  if (!extra) return base;
  if (!base) return extra;
  if (isBlank(extra)) return base;
  if (isBlank(base)) return extra;
  const extraExterior = extra.exteriorProvenance === 'visual_inference' && base.exteriorColor ? null : extra.exteriorColor;
  if (conflicts(base.exteriorColor, extraExterior) || conflicts(base.requestedColor, extra.requestedColor) || conflicts(base.originalColor, extra.originalColor)) {
    return unknownReading();
  }
  const exterior = base.exteriorColor ?? extraExterior;
  const exteriorProvenance = base.exteriorColor
    ? base.exteriorProvenance
    : extra.exteriorColor
      ? extra.exteriorProvenance
      : 'unknown';
  const requested = base.requestedColor ?? extra.requestedColor;
  const original = base.originalColor ?? extra.originalColor;
  return {
    exteriorColor: exterior,
    exteriorProvenance,
    requestedColor: requested,
    requestedProvenance: requested ? (base.requestedColor ? base.requestedProvenance : extra.requestedProvenance) : null,
    originalColor: original,
    originalProvenance: original ? (base.originalColor ? base.originalProvenance : extra.originalProvenance) : null,
    finish: base.finish ?? extra.finish,
    finishProvenance: base.finish ? base.finishProvenance : extra.finishProvenance,
    paintCode: base.paintCode ?? extra.paintCode,
    paintCodeProvenance: base.paintCode ? base.paintCodeProvenance : extra.paintCodeProvenance,
  };
}

function isBlank(reading: ColorReading): boolean {
  return reading.exteriorColor == null && reading.requestedColor == null && reading.originalColor == null && reading.finish == null && reading.paintCode == null;
}

function conflicts(left: string | null, right: string | null): boolean {
  return left != null && right != null && fold(left) !== fold(right);
}

export function visualColorReading(input: {
  statement?: unknown;
  observations?: readonly string[];
  make?: string | null;
  model?: string | null;
  variant?: string | null;
}): ColorReading | null {
  return interpretColorStatement([
    typeof input.statement === 'string' ? input.statement : '',
    ...(input.observations ?? []),
    [input.make, input.model, input.variant].filter((item) => typeof item === 'string' && item.trim()).join(' '),
  ].filter(Boolean).join('\n'));
}

export function repairColorReading(input: {
  make?: string | null;
  model?: string | null;
  variant?: string | null;
  conditions?: readonly string[];
}): ColorReading | null {
  return interpretColorStatement([
    [input.make, input.model, input.variant].filter((item) => typeof item === 'string' && item.trim()).join(' '),
    ...(input.conditions ?? []),
  ].filter(Boolean).join('\n'));
}

export async function applyColorImport(
  files: ColorFiles,
  subjectId: string,
  reading: ColorReading,
): Promise<ColorImportReport> {
  if (subjectId.startsWith('CQ-') && !/^CQ-\d{6}$/.test(subjectId)) {
    return { status: 'rejected', enriched: false, subjectId };
  }
  if (HISTORICAL.has(subjectId)) return { status: 'rejected', enriched: false, subjectId, clarification: false };
  try {
    const saved = await importColorReading(files, subjectId, reading);
    const clarified = reading.exteriorProvenance === 'unknown' && reading.requestedColor == null && reading.originalColor == null;
    return {
      status: saved.status === 'recorded' || saved.status === 'already_recorded' || saved.status === 'retained' || saved.status === 'conflict'
        ? saved.status
        : 'pending',
      enriched: saved.status === 'recorded' || saved.status === 'already_recorded' || saved.status === 'retained',
      subjectId,
      ...(clarified ? { clarification: true } : {}),
    };
  } catch {
    return { status: 'pending', enriched: false, subjectId };
  }
}

export function openImportedColorFiles(
  transport: typeof fetch,
  authorization: () => Promise<string>,
): ColorFiles {
  return new ColorGithub(transport, authorization);
}

export function pendingColor(subjectId: string): ColorImportReport {
  return { status: 'pending', enriched: false, subjectId };
}

function compose(
  exterior: string | null,
  provenance: 'human_declaration' | 'visual_inference' | 'unknown',
  requested: string | null,
  original: string | null,
  text: string,
): ColorReading {
  const labeledFinish = single(FINISH, text);
  const paired = explicitPaintPair(text);
  const trailing = paired && exterior && fold(paired.color) === fold(exterior) ? paired.finish : null;
  const phrase = explicitFinishToken(text);
  const present = [labeledFinish, trailing, phrase].filter((item): item is string => Boolean(item));
  const systems = new Set(present.map((item) => paintSystemOfFinish(item)));
  const finish = systems.size > 1 ? null : present[0] ?? null;
  const paintCode = single(CODE, text);
  return {
    exteriorColor: exterior,
    exteriorProvenance: exterior ? provenance : 'unknown',
    requestedColor: requested,
    requestedProvenance: requested ? 'human_declaration' : null,
    originalColor: original,
    originalProvenance: original ? 'human_declaration' : null,
    finish,
    finishProvenance: finish ? 'human_declaration' : null,
    paintCode,
    paintCodeProvenance: paintCode ? 'human_declaration' : null,
  };
}

function unknownReading(): ColorReading {
  return {
    exteriorColor: null,
    exteriorProvenance: 'unknown',
    requestedColor: null,
    requestedProvenance: null,
    finish: null,
    finishProvenance: null,
    paintCode: null,
    paintCodeProvenance: null,
    originalColor: null,
    originalProvenance: null,
  };
}

function vehicleColors(text: string): string[] {
  const found: string[] = [];
  for (const clause of text.split(/[.;\n]+/)) {
    const folded = fold(clause);
    if (/\b(?:observa|cambio|bano|fotografia|fotografias)\b/.test(folded) || /\ben color\b/.test(folded) || /\bcolor original\b/.test(folded) || /\bcolor exterior\b/.test(folded) || /\bcolor solicitado\b/.test(folded)) continue;
    const tokens = clause.match(TOKEN) ?? [];
    if (tokens.length < 2 || tokens.length > 6) continue;
    const last = tokens[tokens.length - 1];
    if (!isColor(last) || tokens.slice(0, -1).some(isColor)) continue;
    found.push(last);
  }
  return uniqueTokens(found);
}

function single(pattern: RegExp, text: string): string | null {
  const found = uniqueTokens([...text.matchAll(new RegExp(pattern.source, pattern.flags))].map((match) => match[1]));
  if (found.length !== 1) return null;
  if (pattern === CODE && isColor(found[0])) return null;
  return found[0];
}

function uniqueTokens(values: string[]): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const value of values) {
    const key = fold(value);
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(value);
  }
  return kept;
}

function uniquePairs(values: ReadonlyArray<readonly [string, string]>): Array<[string, string]> {
  const seen = new Set<string>();
  const kept: Array<[string, string]> = [];
  for (const [from, to] of values) {
    const key = `${fold(from)}>${fold(to)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push([from, to]);
  }
  return kept;
}

function coveredBy(index: number, matches: RegExpMatchArray[]): boolean {
  return matches.some((match) => {
    const start = match.index ?? 0;
    return index >= start && index < start + match[0].length;
  });
}

function mentionsColor(text: string): boolean {
  if (/\bcolor\b/.test(fold(text))) return true;
  return (fold(text).match(/[a-z0-9-]+/g) ?? []).some((token) => COLORS.has(token));
}

function isColor(token: string): boolean {
  return COLORS.has(fold(token));
}

function fold(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('es-MX');
}
