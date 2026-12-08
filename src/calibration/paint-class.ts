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
const STANDARD_FINISH = new Set(['metalico', 'metalizado', 'solido', 'brillante', 'bicapa']);
const FINISH_WORDS = new Set([...STANDARD_FINISH, 'mate', 'satinado', 'tricapa', 'perlado']);
const SYSTEM_PHRASES: Array<{ token: string; system: PaintSystem; pattern: RegExp }> = [
  { token: 'tricapa', system: 'PEARL_TRICOAT', pattern: /(?:\btri[\s-]?capa\b|\bpearl[\s-]?tricoat\b)/iu },
  { token: 'satinado', system: 'SPECIAL_MATTE', pattern: /\bsatinado\b/iu },
  { token: 'mate', system: 'SPECIAL_MATTE', pattern: /\bmate\b/iu },
  { token: 'bicapa', system: 'STANDARD', pattern: /\bbicapa\b/iu },
  { token: 'metálico', system: 'STANDARD', pattern: /\bmet[aá]lico\b|\bmetalizado\b/iu },
  { token: 'sólido', system: 'STANDARD', pattern: /\bs[oó]lido\b/iu },
  { token: 'brillante', system: 'STANDARD', pattern: /\bbrillante\b/iu },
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
  const fromFinish = paintSystemOfFinish(finish);
  const fromLiteral = explicitPaintSystem(text);
  return {
    literalColor: text,
    baseColor: baseColorOfLiteral(text),
    paintSystem: fromFinish && fromLiteral && fromFinish !== fromLiteral ? null : fromFinish ?? fromLiteral,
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
  const token = fold(finish ?? '');
  if (!token) return null;
  if (token === 'mate' || token === 'satinado') return 'SPECIAL_MATTE';
  if (token === 'tricapa') return 'PEARL_TRICOAT';
  if (STANDARD_FINISH.has(token)) return 'STANDARD';
  return null;
}

/** El perlado se conserva como acabado escrito. No autoriza tricapa por sí solo. */
export function explicitPaintSystem(text: string | null): PaintSystem | null {
  const found = systemPhrases(text);
  const systems = new Set(found.map((item) => item.system));
  if (systems.size !== 1) return null;
  return [...systems][0];
}

export function explicitFinishToken(text: string | null): string | null {
  const found = systemPhrases(text);
  if (found.length !== 1) return null;
  return found[0].token;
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

function systemPhrases(text: string | null): Array<{ token: string; system: PaintSystem }> {
  const source = text ?? '';
  return SYSTEM_PHRASES.filter((phrase) => phrase.pattern.test(source)).map((phrase) => ({ token: phrase.token, system: phrase.system }));
}

function fold(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('es-MX');
}
