/**
 * Clase de pintura sobre color-v1. El nombre literal y el código siguen
 * guardados. La agrupación no los borra. El recargo es una propuesta
 * comercial, no una verdad técnica ni un precio del expediente.
 */

export const BASE_COLORS = ['WHITE', 'BLACK', 'GRAY_SILVER', 'RED', 'BLUE', 'GREEN_YELLOW', 'OTHER'] as const;
export const PAINT_SYSTEMS = ['STANDARD', 'PEARL_TRICOAT', 'SPECIAL_MATTE'] as const;
export type BaseColor = (typeof BASE_COLORS)[number];
export type PaintSystem = (typeof PAINT_SYSTEMS)[number];

export const PAINT_SURCHARGE_PROPOSAL = {
  id: 'paint-surcharge-proposal-v1',
  authorized: false,
  rates: { STANDARD: 0, PEARL_TRICOAT: 0.2, SPECIAL_MATTE: 0.25 },
} as const;

const BASE_WORDS: Record<Exclude<BaseColor, 'OTHER'>, string[]> = {
  WHITE: ['blanco', 'marfil', 'hueso', 'crema'],
  BLACK: ['negro'],
  GRAY_SILVER: ['gris', 'plata', 'plateado', 'grafito'],
  RED: ['rojo', 'guinda', 'vino', 'tinto'],
  BLUE: ['azul'],
  GREEN_YELLOW: ['verde', 'amarillo'],
};
const OTHER_WORDS = ['naranja', 'cafe', 'beige', 'dorado', 'cobre', 'bronce', 'arena'];
const EFFECT_FINISH = new Set(['metalico', 'metalizado', 'solido', 'brillante']);
const FINISH_WORDS = new Set([...EFFECT_FINISH, 'bicapa', 'mate', 'satinado', 'tricapa', 'perlado']);
type FinishKind = 'process' | 'effect' | 'descriptive';
type FinishHit = { token: string; system: PaintSystem | null; kind: FinishKind };
const SYSTEM_PHRASES: Array<FinishHit & { pattern: RegExp }> = [
  { token: 'tricapa', system: 'PEARL_TRICOAT', kind: 'process', pattern: /(?:\btri[\s-]?capa\b|\bpearl[\s-]?tricoat\b)/iu },
  { token: 'satinado', system: 'SPECIAL_MATTE', kind: 'process', pattern: /\bsatinado\b/iu },
  { token: 'mate', system: 'SPECIAL_MATTE', kind: 'process', pattern: /\bmate\b/iu },
  { token: 'bicapa', system: 'STANDARD', kind: 'process', pattern: /\bbicapa\b/iu },
  { token: 'metálico', system: 'STANDARD', kind: 'effect', pattern: /\bmet[aá]lico\b|\bmetalizado\b/iu },
  { token: 'sólido', system: 'STANDARD', kind: 'effect', pattern: /\bs[oó]lido\b/iu },
  { token: 'brillante', system: 'STANDARD', kind: 'effect', pattern: /\bbrillante\b/iu },
];

export type PaintClass = {
  literalColor: string | null;
  baseColor: BaseColor | null;
  paintSystem: PaintSystem | null;
};

export type OemColorGuess = {
  code: string | null;
  name: string | null;
  provenance: 'visual_inference';
  authoritative: false;
};

export function classifyPaintColor(literal: string | null, finish: string | null): PaintClass {
  const text = literal?.trim() || null;
  const resolved = resolveFinish(text, [finish]);
  return {
    literalColor: text,
    baseColor: baseColorOfLiteral(text),
    paintSystem: resolved.status === 'resolved' ? resolved.system : null,
  };
}

export function baseColorOfLiteral(literal: string | null): BaseColor | null {
  const tokens = fold(literal ?? '').split(/[^a-z0-9]+/).filter(Boolean);
  if (tokens.length === 0) return null;
  for (const [base, words] of Object.entries(BASE_WORDS) as Array<[Exclude<BaseColor, 'OTHER'>, string[]]>) {
    if (tokens.some((token) => words.includes(token))) return base;
  }
  if (tokens.some((token) => OTHER_WORDS.includes(token))) return 'OTHER';
  return null;
}

export function paintSystemOfFinish(finish: string | null): PaintSystem | null {
  return classifyFinishToken(finish)?.system ?? null;
}

/** El metálico describe el efecto. Un proceso explícito, como tricapa, lo prevalece. Dos procesos distintos quedan pendientes. */
export function explicitPaintSystem(text: string | null): PaintSystem | null {
  const resolved = resolveFinish(text);
  return resolved.status === 'resolved' ? resolved.system : null;
}

export function explicitFinishToken(text: string | null): string | null {
  const resolved = resolveFinish(text);
  return resolved.status === 'resolved' ? resolved.token : null;
}

export function paintFinishConflict(text: string | null): boolean {
  return resolveFinish(text).status === 'conflict';
}

export function resolveFinish(text: string | null, extra: Array<string | null> = []):
  { status: 'resolved'; token: string; system: PaintSystem | null } | { status: 'conflict' } | { status: 'absent' } {
  const found = new Map<string, FinishHit>();
  for (const phrase of systemPhrases(text)) found.set(fold(phrase.token), phrase);
  for (const token of extra) {
    const hit = classifyFinishToken(token);
    if (hit) found.set(fold(hit.token), hit);
  }
  const items = [...found.values()];
  if (items.length === 0) return { status: 'absent' };
  const processes = items.filter((item) => item.kind === 'process');
  if (new Set(processes.map((item) => item.system)).size > 1 || new Set(processes.map((item) => fold(item.token))).size > 1) {
    return { status: 'conflict' };
  }
  if (processes.length === 1) return { status: 'resolved', token: processes[0].token, system: processes[0].system };
  const effects = items.filter((item) => item.kind === 'effect');
  if (new Set(effects.map((item) => item.system)).size > 1) return { status: 'conflict' };
  if (effects.length > 0) return { status: 'resolved', token: effects[0].token, system: effects[0].system };
  const descriptive = items.filter((item) => item.kind === 'descriptive');
  if (descriptive.length === 1) return { status: 'resolved', token: descriptive[0].token, system: null };
  return descriptive.length > 1 ? { status: 'conflict' } : { status: 'absent' };
}

export function finishTokenForSystem(system: PaintSystem | null): string | null {
  if (system === 'STANDARD') return 'sólido';
  if (system === 'PEARL_TRICOAT') return 'tricapa';
  if (system === 'SPECIAL_MATTE') return 'mate';
  return null;
}

export function explicitPaintPair(text: string): { color: string; finish: string | null } | null {
  const pairs: Array<{ color: string; finish: string | null }> = [];
  for (const clause of text.split(/[\n.;]+/)) {
    const tokens = clause.match(/[0-9A-Za-zÁÉÍÓÚÜÑáéíóúüñ]+/gu) ?? [];
    for (let index = 0; index < tokens.length; index += 1) {
      if (!baseColorOfLiteral(tokens[index])) continue;
      const next = tokens[index + 1] ?? '';
      pairs.push({ color: tokens[index], finish: FINISH_WORDS.has(fold(next)) ? next : null });
    }
  }
  const unique = new Map<string, { color: string; finish: string | null }>();
  for (const pair of pairs) unique.set(`${fold(pair.color)}|${fold(pair.finish ?? '')}`, pair);
  if (unique.size !== 1) return null;
  return [...unique.values()][0];
}

/** Una semejanza visual no autoriza un código OEM. La hipótesis no sustituye la declaración. */
export function visualOemHypothesis(input: { name?: string | null; code?: string | null }): OemColorGuess {
  return {
    code: null,
    name: input.name?.trim() || null,
    provenance: 'visual_inference',
    authoritative: false,
  };
}

export type PaintMoneyLine = {
  treatment?: string | null;
  role?: string | null;
  labor?: string | null;
  charge?: string | null;
  priceMxn?: number | null;
  quotedMxn?: number | null;
  validation?: string | null;
  quotedValidation?: string | null;
};

export function simulatePaintSurcharge(
  lines: readonly PaintMoneyLine[],
  paintSystem: PaintSystem | null,
  rates: Record<PaintSystem, number> = PAINT_SURCHARGE_PROPOSAL.rates,
) {
  const separated = lines.filter(isSeparatedPaint);
  const combined = lines.some(isCombinedPaint);
  if (paintSystem == null) {
    return { status: 'unspecified' as const, proposal: PAINT_SURCHARGE_PROPOSAL.id, replacesQuote: false as const, adjustmentMxn: null, message: null };
  }
  if (separated.length === 0 && combined) {
    return {
      status: 'not_separable' as const,
      proposal: PAINT_SURCHARGE_PROPOSAL.id,
      replacesQuote: false as const,
      adjustmentMxn: null,
      message: 'Recargo no calculable sin desglose de pintura',
    };
  }
  if (separated.length === 0 || separated.some((line) => authorizedAmount(line) == null)) {
    return { status: 'not_applicable' as const, proposal: PAINT_SURCHARGE_PROPOSAL.id, replacesQuote: false as const, adjustmentMxn: null, message: null };
  }
  const baseMxn = separated.reduce((sum, line) => sum + (authorizedAmount(line) as number), 0);
  const rate = rates[paintSystem];
  const adjustedMxn = Math.round(baseMxn * (1 + rate));
  return {
    status: 'simulated' as const,
    proposal: PAINT_SURCHARGE_PROPOSAL.id,
    replacesQuote: false as const,
    rate,
    baseMxn,
    adjustedMxn,
    adjustmentMxn: adjustedMxn - baseMxn,
    message: null,
  };
}

function isSeparatedPaint(line: PaintMoneyLine): boolean {
  if (line.charge === 'replacement_part' || line.role === 'part') return false;
  if (line.labor === 'mount_and_paint' || line.treatment === 'mount_and_paint') return false;
  return line.treatment === 'paint' || line.labor === 'paint';
}

function isCombinedPaint(line: PaintMoneyLine): boolean {
  return line.treatment === 'repair_paint'
    || line.treatment === 'replace_paint'
    || line.treatment === 'mount_and_paint'
    || line.labor === 'mount_and_paint';
}

function authorizedAmount(line: PaintMoneyLine): number | null {
  const validation = line.quotedValidation ?? line.validation;
  const amount = line.quotedMxn ?? line.priceMxn;
  if (validation !== 'human_confirmed' || typeof amount !== 'number' || !Number.isInteger(amount) || amount < 1) return null;
  return amount;
}

function systemPhrases(text: string | null): FinishHit[] {
  const source = text ?? '';
  return SYSTEM_PHRASES.filter((phrase) => phrase.pattern.test(source)).map(({ token, system, kind }) => ({ token, system, kind }));
}

function classifyFinishToken(finish: string | null): FinishHit | null {
  const token = fold(finish ?? '');
  const written = finish?.trim() || '';
  if (!token || !written) return null;
  if (token === 'perlado') return { token: written, system: null, kind: 'descriptive' };
  if (token === 'mate' || token === 'satinado') return { token: written, system: 'SPECIAL_MATTE', kind: 'process' };
  if (token === 'tricapa') return { token: written, system: 'PEARL_TRICOAT', kind: 'process' };
  if (token === 'bicapa') return { token: written, system: 'STANDARD', kind: 'process' };
  if (EFFECT_FINISH.has(token)) return { token: written, system: 'STANDARD', kind: 'effect' };
  return null;
}

function fold(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('es-MX');
}
