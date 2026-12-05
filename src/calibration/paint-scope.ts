/**
 * Alcance comercial de pintura integral. No cambia el servicio CQ ni el precio.
 * La hojalatería, la cobertura y el cambio de color se leen por separado.
 */

export type PaintMode = 'same_color' | 'color_change' | 'unknown';
export type PaintCoverage = 'exterior' | 'exterior_and_interiors' | 'unknown';
export type PaintBodywork = 'included' | 'not_included' | 'unknown';
export type PaintCategory = 'exterior_repaint' | 'exterior_with_interiors' | 'color_change_full';
export type PaintProvenance = 'human_declaration' | 'insufficient_evidence' | 'authenticated_owner';

export type PaintScopeReading = {
  mode: PaintMode;
  coverage: PaintCoverage;
  bodywork: PaintBodywork;
  category: PaintCategory | null;
  provenance: 'human_declaration' | 'insufficient_evidence';
};

const COLOR_CHANGE = /cambio de color|cambio de [a-z]+ a [a-z]+/;
const EXTERIOR_ONLY = /solo exterior|unicamente exterior|exterior solamente/;
const INTERIOR_BODY = /exterior e interiores|con interiores|e interiores|interiores visibles|marcos(?: de puertas| interiores)?|zonas interiores/;
const ENGINE = /vano(?: del)? motor|compartimento del motor/;
const CABIN = /tapiceri|tablero|habitaculo|vestidur|asientos/;
const EXTERIOR_SCOPE = /bano de pintura exterior|bano exterior|repintado completo exterior|repintado exterior|solo exterior/;
const SAME_COLOR = /repintado|bano de pintura|bano exterior/;
const BODY_INCLUDED = /hojalateria incluida|con hojalateria|incluye hojalateria/;
const BODY_EXCLUDED = /sin hojalateria|no incluye hojalateria/;

export function classifyPaintScope(text: string): PaintScopeReading {
  const folded = fold(text);
  const colorChange = COLOR_CHANGE.test(folded);
  const interiors = INTERIOR_BODY.test(folded);
  const exteriorOnly = EXTERIOR_ONLY.test(folded);
  const exterior = EXTERIOR_SCOPE.test(folded);
  const engine = ENGINE.test(folded);
  const cabin = CABIN.test(folded);
  const engineOnly = engine && !interiors && !exterior;
  const cabinOnly = cabin && !interiors && !exterior;
  let coverage: PaintCoverage = 'unknown';
  if (exteriorOnly && interiors) coverage = 'unknown';
  else if (interiors && !engineOnly && !cabinOnly) coverage = 'exterior_and_interiors';
  else if ((exterior || exteriorOnly) && !engineOnly && !cabinOnly) coverage = 'exterior';
  const mode: PaintMode = colorChange
    ? 'color_change'
    : coverage !== 'unknown' && SAME_COLOR.test(folded)
      ? 'same_color'
      : 'unknown';
  const category = paintCategory(mode, coverage);
  const documented = category != null || (mode === 'color_change' && coverage === 'exterior');
  return {
    mode,
    coverage,
    bodywork: BODY_EXCLUDED.test(folded) ? 'not_included' : BODY_INCLUDED.test(folded) ? 'included' : 'unknown',
    category,
    provenance: documented ? 'human_declaration' : 'insufficient_evidence',
  };
}

export function paintCategory(mode: PaintMode, coverage: PaintCoverage): PaintCategory | null {
  if (mode === 'same_color' && coverage === 'exterior') return 'exterior_repaint';
  if (mode === 'same_color' && coverage === 'exterior_and_interiors') return 'exterior_with_interiors';
  if (mode === 'color_change' && coverage === 'exterior_and_interiors') return 'color_change_full';
  return null;
}

export function unknownPaintScope(): PaintScopeReading {
  return {
    mode: 'unknown',
    coverage: 'unknown',
    bodywork: 'unknown',
    category: null,
    provenance: 'insufficient_evidence',
  };
}

function fold(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('es-MX');
}
