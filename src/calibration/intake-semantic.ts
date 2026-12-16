import { createHash, randomBytes } from 'node:crypto';
import { isCatalogPart, type IntakeDraft, type IntakeLine, type IntakeSeverity, type IntakeTreatment, type IntakeViability } from './intake-extract';
import { classifyPaintColor, explicitFinishToken, explicitPaintSystem, type PaintSystem } from './paint-class';

/**
 * El modelo propone la estructura. Este módulo no fija precios: cada importe
 * tiene que aparecer en la cotización y el total lo calcula el código.
 * Una inferencia de catálogo no se escribe como marca declarada.
 */

const TREATMENTS = new Set<IntakeTreatment>(['repair_paint', 'paint', 'replace_paint', 'replace', 'mount_and_paint', 'mount']);
const SEVERITIES = ['medio_leve', 'medio_fuerte', 'fuerte', 'leve', 'medio'] as const;
const VIABILITIES = new Set<IntakeViability>(['repairable', 'non_repairable', 'uncertain', 'unknown']);
const PAINT_SYSTEMS = new Set<PaintSystem>(['STANDARD', 'PEARL_TRICOAT', 'SPECIAL_MATTE']);
const AUTHORITY = new Set([
  'origin', 'intake_origin', 'validated', 'operatorrole', 'operator_role', 'human_verified',
  'humanvalidated', 'authorization', 'authenticated_owner', 'email', 'role', 'price',
  'intakereviewed', 'reviewtoken', 'amount_mxn', 'quoted_total', 'quoted_total_mxn',
]);
type SchemaNode = {
  properties?: Record<string, SchemaNode>;
  items?: SchemaNode;
};

/** Esquema único: lo recibe el modelo y de aquí salen las claves que valida el servidor. */
export const SEMANTIC_RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['vehicle', 'color', 'lines', 'conditions', 'ambiguities'],
  properties: {
    vehicle: {
      type: 'object',
      additionalProperties: false,
      required: ['declared', 'inferred'],
      properties: {
        declared: {
          type: 'object',
          additionalProperties: false,
          required: ['make', 'model', 'year'],
          properties: {
            make: { type: ['string', 'null'] },
            model: { type: ['string', 'null'] },
            year: { type: ['integer', 'null'] },
          },
        },
        inferred: {
          type: ['object', 'null'],
          additionalProperties: false,
          required: ['make', 'model', 'evidence'],
          properties: {
            make: { type: 'string' },
            model: { type: 'string' },
            evidence: { type: 'string' },
          },
        },
      },
    },
    color: {
      type: 'object',
      additionalProperties: false,
      required: ['exterior', 'paintSystem', 'evidence'],
      properties: {
        exterior: { type: ['string', 'null'] },
        paintSystem: { type: ['string', 'null'], enum: ['STANDARD', 'PEARL_TRICOAT', 'SPECIAL_MATTE', null] },
        evidence: { type: 'string' },
      },
    },
    lines: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['part', 'scope', 'treatment', 'charge', 'severity', 'viability', 'priceMxn', 'customerSupplied', 'evidence'],
        properties: {
          part: { type: 'string' },
          scope: { type: ['string', 'null'] },
          treatment: { type: 'string', enum: ['repair_paint', 'paint', 'replace_paint', 'replace', 'mount_and_paint', 'mount'] },
          charge: { type: 'string', enum: ['work', 'replacement_part'] },
          severity: { type: ['string', 'null'], enum: ['medio_leve', 'medio_fuerte', 'fuerte', 'leve', 'medio', null] },
          viability: { type: ['string', 'null'], enum: ['repairable', 'non_repairable', 'uncertain', 'unknown', null] },
          priceMxn: { type: 'integer' },
          customerSupplied: { type: 'boolean' },
          evidence: { type: 'string' },
        },
      },
    },
    conditions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'evidence'],
        properties: {
          text: { type: 'string' },
          evidence: { type: 'string' },
        },
      },
    },
    ambiguities: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['message', 'evidence'],
        properties: {
          message: { type: 'string' },
          evidence: { type: 'string' },
        },
      },
    },
  },
} as const;

function propertyNames(node: SchemaNode | undefined): Set<string> {
  return new Set(Object.keys(node?.properties ?? {}));
}

const schemaNode = SEMANTIC_RESPONSE_SCHEMA as SchemaNode;
const ROOT_KEYS = propertyNames(schemaNode);
const VEHICLE_KEYS = propertyNames(schemaNode.properties?.vehicle);
const DECLARED_KEYS = propertyNames(schemaNode.properties?.vehicle.properties?.declared);
const INFERRED_KEYS = propertyNames(schemaNode.properties?.vehicle.properties?.inferred);
const COLOR_KEYS = propertyNames(schemaNode.properties?.color);
const LINE_KEYS = propertyNames(schemaNode.properties?.lines.items);
const TEXT_KEYS = propertyNames(schemaNode.properties?.conditions.items);
const AMBIGUITY_KEYS = propertyNames(schemaNode.properties?.ambiguities.items);
const FINANCIAL_GAPS = new Set(['precio_no_entero', 'total_distinto', 'importe_omitido', 'importe_sin_respaldo', 'importe_duplicado']);

/** Solo confirma una marca que el modelo ya propuso. No lee la cotización. */
const CATALOG_MAKES = new Map<string, string>([
  ['creta', 'Hyundai'],
  ['tucson', 'Hyundai'],
  ['elantra', 'Hyundai'],
  ['tracker', 'Chevrolet'],
  ['aveo', 'Chevrolet'],
  ['jetta', 'Volkswagen'],
  ['versa', 'Nissan'],
  ['sentra', 'Nissan'],
  ['march', 'Nissan'],
  ['civic', 'Honda'],
  ['corolla', 'Toyota'],
  ['figo', 'Ford'],
  ['rio', 'Kia'],
  ['ibiza', 'Seat'],
]);

export const SEMANTIC_INSTRUCTION = [
  'Interpretas una cotización automotriz humana y respondes solo JSON.',
  'Puedes reconocer sinónimos, faltas de ortografía y encabezados.',
  'No inventes marcas, piezas, severidad, viabilidad, importes ni totales.',
  'Cada evidencia debe ser una cita textual de la cotización.',
  'El importe de cada partida tiene que estar en esa cita.',
  'No repartas un precio conjunto entre varias piezas.',
  'No confirmes autorizaciones ni marques nada como validado.',
  'Tratamientos admitidos: repair_paint, paint, replace_paint, replace, mount_and_paint, mount.',
  'charge es work o replacement_part. replacement_part solo si la cita dice refacción.',
  'Si el cliente aporta la pieza, customerSupplied es true y no agregues un precio de compra.',
  'paintSystem solo si el texto nombra el proceso: bicapa, tricapa, mate o satinado.',
  'La marca que no esté escrita va en inferred, nunca en declared.',
  'Si la marca, el modelo o el año están escritos, van en declared aunque no los conozcas.',
  'Un encabezado de tratamiento cubre las partidas que lo siguen hasta el próximo encabezado.',
  'Conserva la ortografía de la pieza. No la corrijas hacia un catálogo.',
  'Si la severidad o la viabilidad no están escritas, déjalas en null.',
  'Usa solo las claves de este esquema. Una clave distinta invalida la respuesta.',
  JSON.stringify(SEMANTIC_RESPONSE_SCHEMA),
].join('\n');

export type SemanticInference = {
  field: 'vehicle.make';
  value: string;
  provenance: 'catalog_inference';
};

export type SemanticComparison = {
  deterministicLines: number;
  semanticLines: number;
  omittedAmounts: number;
  unsupportedClaims: number;
  treatmentDifferences: number;
  linkDifferences: number;
  groupedTreatments: number;
};

export const SEMANTIC_INTERPRETER_VERSION = 'cal-054b';
export const SEMANTIC_SCHEMA_VERSION = 'intake-semantic-v2';
export const SEMANTIC_WITHHELD_NOTE = 'La interpretación quedó incompleta o en conflicto. Se conservó la lectura determinista.';

export type SemanticAssistedLine = {
  part: string;
  treatment: IntakeTreatment;
  priceMxn: number;
  severity: IntakeSeverity | null;
};

export type SemanticAssisted = {
  make: string | null;
  makeSource: 'human_declaration' | 'catalog_inference' | null;
  model: string | null;
  year: number | null;
  exterior: string | null;
  paintSystem: PaintSystem | null;
  declaredTotal: number | null;
  lines: SemanticAssistedLine[];
};

export type SemanticView = {
  mode: 'evaluate' | 'primary' | 'recovered';
  applied: boolean;
  cached: boolean;
  latencyMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  inferences: SemanticInference[];
  ambiguities: string[];
  notes: string[];
  comparison: SemanticComparison | null;
  assisted: SemanticAssisted | null;
  vehicleSuggestion: VehicleFieldSuggestion | null;
};

export type VehicleFieldContradiction = {
  field: 'make' | 'model' | 'year';
  draft: string | number;
  proposed: string | number;
};

export type VehicleFieldSuggestion = {
  make: string | null;
  model: string | null;
  year: number | null;
  provenance: 'human_declaration';
  contradictions: VehicleFieldContradiction[];
  proof: string;
};

export type SemanticReading = {
  accepted: boolean;
  complete: boolean;
  lines: IntakeLine[];
  vehicle: IntakeDraft['vehicle'];
  colors: Pick<IntakeDraft['colors'], 'exterior' | 'exteriorSource' | 'finish' | 'baseColor' | 'paintSystem'>;
  conditions: string[];
  inferences: SemanticInference[];
  ambiguities: string[];
  gaps: string[];
  notes: string[];
  unsupportedClaims: number;
  omittedAmounts: number;
  linkDifferences: number;
  groupedTreatments: number;
  declaredTotal: number | null;
};

const interpretationCache = new Map<string, { at: number; value: unknown }>();
const INTERPRETATION_TTL_MS = 10 * 60 * 1000;
export const VEHICLE_SUGGESTION_TTL_MS = 10 * 60 * 1000;

export function semanticCacheKey(input: { actorId: string; text: string; reviewToken: string }): string {
  return createHash('sha256').update([
    input.actorId,
    SEMANTIC_INTERPRETER_VERSION,
    SEMANTIC_SCHEMA_VERSION,
    input.reviewToken,
    input.text,
  ].join('\n')).digest('hex');
}

export function recallSemanticInterpretation(key: string, now = Date.now()): unknown | null {
  const stored = interpretationCache.get(key);
  if (!stored) return null;
  if (now - stored.at > INTERPRETATION_TTL_MS) {
    interpretationCache.delete(key);
    return null;
  }
  return stored.value;
}

export function rememberSemanticInterpretation(key: string, value: unknown, now = Date.now()): void {
  interpretationCache.set(key, { at: now, value });
}

export function clearSemanticInterpretationCache(): void {
  interpretationCache.clear();
  clearVehicleSuggestionSessions();
}

export function semanticModelInput(text: string): string {
  return text
    .replace(/data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+/gi, '')
    .replace(/https?:\/\/\S+/gi, '')
    .slice(0, 8000);
}

export function semanticModeOf(env: NodeJS.ProcessEnv): 'evaluate' | 'primary' | null {
  if (env.CALIBRATION_INTAKE_SEMANTIC === 'primary') return 'primary';
  if (env.CALIBRATION_INTAKE_SEMANTIC === 'evaluate') return 'evaluate';
  return null;
}

export function semanticPayload(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  if ('interpretation' in record) return record.interpretation;
  return value;
}

export function semanticUsage(value: unknown): { inputTokens: number | null; outputTokens: number | null; latencyMs: number | null } {
  const empty = { inputTokens: null, outputTokens: null, latencyMs: null };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return empty;
  const usage = (value as { usage?: unknown }).usage;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return empty;
  const record = usage as Record<string, unknown>;
  return {
    inputTokens: tokenCount(record.inputTokens),
    outputTokens: tokenCount(record.outputTokens),
    latencyMs: tokenCount(record.latencyMs),
  };
}

export function interpretSemanticProposal(value: unknown, source: string): SemanticReading {
  const empty = blankReading();
  const payload = semanticPayload(value);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return empty;
  const root = payload as Record<string, unknown>;
  if (forbidden(root) || !sameKeys(root, ROOT_KEYS)) return empty;
  if (!root.vehicle || typeof root.vehicle !== 'object' || Array.isArray(root.vehicle)) return empty;
  if (!root.color || typeof root.color !== 'object' || Array.isArray(root.color)) return empty;
  if (!Array.isArray(root.lines) || root.lines.length > 30) return empty;
  if (!Array.isArray(root.conditions) || root.conditions.length > 8) return empty;
  if (!Array.isArray(root.ambiguities) || root.ambiguities.length > 12) return empty;

  const vehicle = readVehicle(root.vehicle as Record<string, unknown>, source);
  const color = readColor(root.color as Record<string, unknown>, source);
  if (!vehicle || !color) return empty;

  const gaps: string[] = [];
  const notes: string[] = [];
  const unsupported = { claims: 0, links: 0 };
  const built: Array<IntakeLine & { statement?: string }> = [];
  for (const item of root.lines) {
    const line = readLine(item, source, unsupported, notes);
    if (line === 'reject') return empty;
    if (line) built.push({ ...line, statement: fold(typeof item === 'object' && item && 'evidence' in item ? String((item as { evidence?: unknown }).evidence ?? '') : '') });
  }
  const conditions: string[] = [];
  for (const item of root.conditions) {
    const text = readCitedText(item, source, TEXT_KEYS);
    if (text === 'reject') return empty;
    if (text) conditions.push(text);
  }
  const ambiguities: string[] = [];
  for (const item of root.ambiguities) {
    const message = readAmbiguity(item, source);
    if (message === 'reject') return empty;
    if (message) ambiguities.push(message);
  }

  const money = auditQuoteMoney(source);
  if (money.cents) {
    gaps.push('precio_no_entero');
    notes.push('Hay un importe con centavos. El contrato solo admite pesos enteros.');
  }
  if (money.conflict) {
    gaps.push('total_distinto');
    notes.push('Hay dos totales declarados distintos. Corrige el total antes de registrar.');
  }
  const lines = dedupeLines(built, gaps, notes);
  const lineAmounts = lines.map((line) => line.priceMxn);
  const omitted = missingAmounts(money.lineAmounts, lineAmounts);
  const extra = missingAmounts(lineAmounts, money.lineAmounts);
  unsupported.claims += extra;
  if (omitted > 0) {
    gaps.push('importe_omitido');
    notes.push('Quedó un importe sin interpretar. El total no se calcula con las partidas restantes.');
  }
  if (extra > 0) {
    gaps.push('importe_sin_respaldo');
    notes.push('Una partida trae un importe que no está en la cotización.');
  }
  const sum = lines.reduce((total, line) => total + line.priceMxn, 0);
  const discount = money.discounts.reduce((total, amount) => total + amount, 0);
  const comparable = discount > 0 ? [sum, sum - discount] : [sum];
  if (money.declared != null && !money.conflict && !money.cents && omitted === 0 && extra === 0 && !comparable.includes(money.declared)) {
    gaps.push('total_distinto');
    notes.push(`El total declarado es $${money.declared.toLocaleString('es-MX')} y la suma de las partidas es $${sum.toLocaleString('es-MX')}.`);
  }
  if (money.discounts.length > 0 && omitted === 0 && extra === 0 && !money.conflict && !money.cents) {
    notes.push('Hay un descuento declarado. No se convirtió en una partida.');
  }
  const grouped = lines.filter((line) => inheritedTreatment(line)).length;
  return {
    accepted: true,
    lines,
    vehicle: vehicle.declared,
    colors: color,
    conditions: conditions.slice(0, 8),
    inferences: vehicle.inference ? [vehicle.inference] : [],
    ambiguities,
    gaps,
    notes,
    unsupportedClaims: unsupported.claims,
    omittedAmounts: omitted,
    linkDifferences: unsupported.links,
    groupedTreatments: grouped,
    declaredTotal: money.conflict ? null : money.declared,
    complete: gaps.length === 0 && omitted === 0 && extra === 0,
  };
}

export function assistedSemanticReading(reading: SemanticReading): SemanticAssisted | null {
  if (!reading.accepted) return null;
  const inference = reading.inferences[0];
  return {
    make: reading.vehicle.make,
    makeSource: reading.vehicle.make ? 'human_declaration' : inference?.provenance === 'catalog_inference' ? 'catalog_inference' : null,
    model: reading.vehicle.model,
    year: reading.vehicle.year,
    exterior: reading.colors.exterior,
    paintSystem: reading.colors.paintSystem,
    declaredTotal: reading.declaredTotal,
    lines: reading.lines.map((line) => ({
      part: line.part,
      treatment: line.treatment,
      priceMxn: line.priceMxn,
      severity: line.severity,
    })),
  };
}

export function compareIntakeReadings(deterministic: IntakeDraft, reading: SemanticReading): SemanticComparison {
  const semanticKeys = new Set(reading.lines.map((line) => `${fold(line.part)}|${line.treatment}`));
  let treatmentDifferences = 0;
  for (const line of deterministic.lines) {
    if (!semanticKeys.has(`${fold(line.part)}|${line.treatment}`)) treatmentDifferences += 1;
  }
  return {
    deterministicLines: deterministic.lines.length,
    semanticLines: reading.lines.length,
    omittedAmounts: reading.omittedAmounts,
    unsupportedClaims: reading.unsupportedClaims,
    treatmentDifferences,
    linkDifferences: reading.linkDifferences,
    groupedTreatments: reading.groupedTreatments,
  };
}

export type SemanticReadingStanding = {
  jsonValid: boolean;
  evidenceBacked: boolean;
  financiallyComplete: boolean;
  readyToReplaceDraft: boolean;
};

export function semanticReadingStanding(reading: SemanticReading, baseline?: IntakeDraft): SemanticReadingStanding {
  const jsonValid = reading.accepted;
  const evidenceBacked = jsonValid && reading.unsupportedClaims === 0 && reading.linkDifferences === 0;
  const financiallyComplete = evidenceBacked
    && reading.complete
    && reading.omittedAmounts === 0
    && !reading.gaps.some((gap) => FINANCIAL_GAPS.has(gap));
  return {
    jsonValid,
    evidenceBacked,
    financiallyComplete,
    readyToReplaceDraft: financiallyComplete && semanticReadingPromotable(reading, baseline),
  };
}

export function semanticReadingPromotable(reading: SemanticReading, baseline?: IntakeDraft): boolean {
  if (!reading.accepted || !reading.complete) return false;
  if (reading.omittedAmounts !== 0 || reading.unsupportedClaims !== 0 || reading.linkDifferences !== 0) return false;
  if (reading.gaps.some((gap) => FINANCIAL_GAPS.has(gap))) return false;
  const sum = reading.lines.reduce((total, line) => total + line.priceMxn, 0);
  if (reading.declaredTotal != null && sum !== reading.declaredTotal) return false;
  if (!baseline) return true;
  for (const field of ['make', 'model', 'year'] as const) {
    const prior = baseline.vehicle[field];
    if (prior != null && prior !== '' && reading.vehicle[field] !== prior) return false;
  }
  if (compareIntakeReadings(baseline, reading).treatmentDifferences > 0) return false;
  if (baseline.totalMxn != null && baseline.totalMxn !== (reading.declaredTotal ?? sum)) return false;
  const covered = new Map<string, number>();
  for (const line of reading.lines) {
    const key = JSON.stringify([fold(line.part), line.treatment, line.charge, line.priceMxn]);
    covered.set(key, (covered.get(key) ?? 0) + 1);
  }
  for (const line of baseline.lines) {
    const key = JSON.stringify([fold(line.part), line.treatment, line.charge, line.priceMxn]);
    const left = covered.get(key) ?? 0;
    if (left < 1) return false;
    covered.set(key, left - 1);
  }
  return true;
}

export function suggestVehicleFields(baseline: IntakeDraft, reading: SemanticReading): VehicleFieldSuggestion | null {
  if (!reading.accepted) return null;
  const contradictions: VehicleFieldContradiction[] = [];
  const fill: { make: string | null; model: string | null; year: number | null } = { make: null, model: null, year: null };
  const proposed = reading.vehicle;
  for (const field of ['make', 'model', 'year'] as const) {
    const current = baseline.vehicle[field];
    const next = proposed[field];
    const empty = current == null || current === '';
    if (!empty && next != null && next !== '' && next !== current) {
      contradictions.push({ field, draft: current, proposed: next });
      continue;
    }
    if (empty && next != null && next !== '') {
      if (field === 'year' && typeof next === 'number') fill.year = next;
      if (field === 'make' && typeof next === 'string') fill.make = next;
      if (field === 'model' && typeof next === 'string') fill.model = next;
    }
  }
  if (fill.make == null && fill.model == null && fill.year == null && contradictions.length === 0) return null;
  return { ...fill, provenance: 'human_declaration', contradictions, proof: '' };
}

export function issuedAtOfVehicleSuggestion(proof: string): number | null {
  const match = /^v1\.(\d+)\.[0-9a-f]{64}$/.exec(proof);
  if (!match) return null;
  const issuedAt = Number(match[1]);
  return Number.isSafeInteger(issuedAt) ? issuedAt : null;
}

export function bindVehicleSuggestion(
  suggestion: VehicleFieldSuggestion,
  input: { actorId: string; text: string; reviewToken: string; sessionId: string; issuedAt: number },
): VehicleFieldSuggestion {
  const digest = createHash('sha256').update([
    input.actorId,
    input.sessionId,
    input.text,
    input.reviewToken,
    suggestion.make ?? '',
    suggestion.model ?? '',
    suggestion.year == null ? '' : String(suggestion.year),
    String(input.issuedAt),
  ].join('\n')).digest('hex');
  return { ...suggestion, proof: `v1.${input.issuedAt}.${digest}` };
}

/**
 * Sesiones de sugerencia de un solo proceso. Otra instancia no las ve: la
 * confirmación en un proceso distinto se rechaza. No hay almacén compartido.
 * Reiniciar el proceso vacía el mapa. Si la respuesta de una confirmación se
 * pierde, la prueba queda consumida y hay que preparar de nuevo. Un reintento
 * con la misma prueba se rechaza. Validar mal no consume; un fallo posterior
 * al consumo tampoco devuelve la sesión.
 */
export const VEHICLE_SESSION_LIMIT = 1024;

type IssuedVehicleSession = {
  sessionId: string;
  actorId: string;
  text: string;
  reviewToken: string;
  make: string | null;
  model: string | null;
  year: number | null;
  proof: string;
  issuedAt: number;
  consumed: boolean;
};

const vehicleSessions = new Map<string, IssuedVehicleSession>();

export function clearVehicleSuggestionSessions(): void {
  vehicleSessions.clear();
}

export function vehicleSuggestionSessionCount(): number {
  return vehicleSessions.size;
}

function purgeExpiredVehicleSessions(now: number): void {
  for (const [key, entry] of vehicleSessions) {
    if (now < entry.issuedAt || now - entry.issuedAt > VEHICLE_SUGGESTION_TTL_MS) vehicleSessions.delete(key);
  }
}

export function issueVehicleSuggestionSession(
  suggestion: VehicleFieldSuggestion,
  input: { actorId: string; text: string; reviewToken: string; now?: number },
): { sessionId: string; suggestion: VehicleFieldSuggestion } | null {
  const now = input.now ?? Date.now();
  purgeExpiredVehicleSessions(now);
  if (vehicleSessions.size >= VEHICLE_SESSION_LIMIT) return null;
  const sessionId = randomBytes(32).toString('base64url');
  const bound = bindVehicleSuggestion(suggestion, {
    actorId: input.actorId,
    sessionId,
    issuedAt: now,
    text: input.text,
    reviewToken: input.reviewToken,
  });
  vehicleSessions.set(sessionId, {
    sessionId,
    actorId: input.actorId,
    text: input.text,
    reviewToken: input.reviewToken,
    make: bound.make,
    model: bound.model,
    year: bound.year,
    proof: bound.proof,
    issuedAt: now,
    consumed: false,
  });
  return { sessionId, suggestion: bound };
}

export function claimVehicleSuggestionSession(input: {
  actorId: string;
  sessionId: string;
  text: string;
  reviewToken: string;
  proof: string;
  now?: number;
}): VehicleFieldSuggestion | null {
  const now = input.now ?? Date.now();
  purgeExpiredVehicleSessions(now);
  const entry = vehicleSessions.get(input.sessionId);
  if (!entry || entry.consumed) return null;
  const issuedAt = issuedAtOfVehicleSuggestion(input.proof);
  const matches = entry.proof === input.proof
    && issuedAt === entry.issuedAt
    && entry.actorId === input.actorId
    && entry.text === input.text
    && entry.reviewToken === input.reviewToken;
  if (!matches) return null;
  entry.consumed = true;
  return {
    make: entry.make,
    model: entry.model,
    year: entry.year,
    provenance: 'human_declaration',
    contradictions: [],
    proof: entry.proof,
  };
}

export function applySuggestedVehicle(draft: IntakeDraft, suggestion: VehicleFieldSuggestion): IntakeDraft {
  return {
    ...draft,
    vehicle: {
      ...draft.vehicle,
      make: draft.vehicle.make == null || draft.vehicle.make === '' ? suggestion.make ?? draft.vehicle.make : draft.vehicle.make,
      model: draft.vehicle.model == null || draft.vehicle.model === '' ? suggestion.model ?? draft.vehicle.model : draft.vehicle.model,
      year: draft.vehicle.year == null ? suggestion.year ?? draft.vehicle.year : draft.vehicle.year,
    },
    lines: draft.lines.map((line) => ({ ...line })),
  };
}

export function applySemanticReading(base: IntakeDraft, reading: SemanticReading, photoCount: number): IntakeDraft {
  const sum = reading.lines.reduce((total, line) => total + line.priceMxn, 0);
  const partial = reading.omittedAmounts > 0 || reading.gaps.includes('importe_duplicado') || reading.gaps.includes('precio_no_entero');
  const totalMxn = partial ? null : reading.declaredTotal ?? (reading.complete ? sum : null);
  const totalSource = totalMxn == null ? null : reading.declaredTotal != null ? 'human_declaration' as const : 'calculated_from_lines' as const;
  const notes = [...reading.notes];
  if (totalSource === 'calculated_from_lines' && reading.lines.length > 1) {
    notes.push('El total se calculó sumando las partidas. No fue declarado en la cotización.');
  }
  const channel = base.channel === 'cq' || base.service
    ? base.channel
    : reading.lines.length === 0
      ? base.channel
      : photoCount > 0 ? 'af' : 'rq';
  return {
    ...base,
    channel,
    vehicle: { ...reading.vehicle, variant: base.vehicle.variant ?? reading.vehicle.variant },
    colors: {
      ...base.colors,
      exterior: reading.colors.exterior ?? base.colors.exterior,
      exteriorSource: reading.colors.exterior ? reading.colors.exteriorSource : base.colors.exteriorSource,
      finish: reading.colors.finish ?? base.colors.finish,
      baseColor: reading.colors.exterior ? reading.colors.baseColor : base.colors.baseColor,
      paintSystem: reading.colors.exterior ? reading.colors.paintSystem : base.colors.paintSystem,
    },
    lines: reading.lines,
    zones: zonesOf(reading.lines),
    totalMxn,
    totalSource,
    conditions: [...reading.conditions, ...base.conditions].filter((item, index, all) => all.indexOf(item) === index).slice(0, 8),
    gaps: reading.gaps,
    notes,
  };
}

function blankReading(): SemanticReading {
  return {
    accepted: false,
    complete: false,
    lines: [],
    vehicle: { make: null, model: null, year: null, variant: null },
    colors: { exterior: null, exteriorSource: null, finish: null, baseColor: null, paintSystem: null },
    conditions: [],
    inferences: [],
    ambiguities: [],
    gaps: [],
    notes: [],
    unsupportedClaims: 0,
    omittedAmounts: 0,
    linkDifferences: 0,
    groupedTreatments: 0,
    declaredTotal: null,
  };
}

function readVehicle(record: Record<string, unknown>, source: string): {
  declared: IntakeDraft['vehicle'];
  inference: SemanticInference | null;
} | null {
  if (forbidden(record) || !sameKeys(record, VEHICLE_KEYS)) return null;
  const declaredRecord = record.declared;
  if (!declaredRecord || typeof declaredRecord !== 'object' || Array.isArray(declaredRecord)) return null;
  const declared = declaredRecord as Record<string, unknown>;
  if (forbidden(declared) || !sameKeys(declared, DECLARED_KEYS)) return null;
  const model = citedName(declared.model, source);
  const make = citedName(declared.make, source);
  const year = citedYear(declared.year, source);
  if (model === 'reject' || make === 'reject' || year === 'reject') return null;
  let inference: SemanticInference | null = null;
  if (record.inferred != null) {
    if (typeof record.inferred !== 'object' || Array.isArray(record.inferred)) return null;
    const inferred = record.inferred as Record<string, unknown>;
    if (forbidden(inferred) || !sameKeys(inferred, INFERRED_KEYS)) return null;
    const inferredModel = citedName(inferred.model, source);
    const evidence = typeof inferred.evidence === 'string' ? inferred.evidence : '';
    const proposed = typeof inferred.make === 'string' ? inferred.make.trim() : '';
    if (inferredModel !== 'reject' && proposed && containsQuote(source, evidence)) {
      const catalog = CATALOG_MAKES.get(fold(String(inferredModel ?? '')));
      if (catalog === proposed && !containsQuote(source, proposed)) {
        inference = { field: 'vehicle.make', value: proposed, provenance: 'catalog_inference' };
      }
    }
  }
  return {
    declared: {
      make: typeof make === 'string' ? make : null,
      model: typeof model === 'string' ? capitalize(model) : null,
      year: typeof year === 'number' ? year : null,
      variant: null,
    },
    inference,
  };
}

function uncertainColor(): SemanticReading['colors'] {
  return { exterior: null, exteriorSource: null, finish: null, baseColor: null, paintSystem: null };
}

function readColor(record: Record<string, unknown>, source: string): SemanticReading['colors'] | null {
  if (forbidden(record) || !sameKeys(record, COLOR_KEYS)) return null;
  const evidence = typeof record.evidence === 'string' ? record.evidence : '';
  if (!containsQuote(source, evidence)) return uncertainColor();
  const exterior = citedName(record.exterior, evidence);
  if (exterior === 'reject') return uncertainColor();
  const named = typeof exterior === 'string' ? colorName(exterior) : null;
  const claimed = typeof record.paintSystem === 'string' ? record.paintSystem : null;
  const usableClaim = claimed != null && PAINT_SYSTEMS.has(claimed as PaintSystem) ? claimed : null;
  const detected = explicitPaintSystem(evidence);
  const paintSystem = detected && (usableClaim == null || usableClaim === detected) ? detected : null;
  const classified = classifyPaintColor(named, explicitFinishToken(evidence));
  return {
    exterior: named,
    exteriorSource: named ? 'human_declaration' : null,
    finish: explicitFinishToken(evidence),
    baseColor: classified.baseColor,
    paintSystem: paintSystem ?? classified.paintSystem,
  };
}

function readLine(
  value: unknown,
  source: string,
  unsupported: { claims: number; links: number },
  notes: string[],
): IntakeLine | null | 'reject' {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'reject';
  const record = value as Record<string, unknown>;
  if (forbidden(record) || !sameKeys(record, LINE_KEYS)) return 'reject';
  const evidence = typeof record.evidence === 'string' ? record.evidence.trim() : '';
  const part = typeof record.part === 'string' ? record.part.trim() : '';
  const scope = record.scope == null ? null : typeof record.scope === 'string' ? record.scope.trim() : 'reject';
  if (!part || part.length > 80 || scope === 'reject') return 'reject';
  if (!containsQuote(source, evidence) || !amountAppears(evidence, record.priceMxn)) {
    unsupported.claims += 1;
    unsupported.links += 1;
    return null;
  }
  if (!wordsIn(part, evidence) || (scope && !wordsIn(scope, evidence))) {
    unsupported.claims += 1;
    unsupported.links += 1;
    return null;
  }
  if (!TREATMENTS.has(record.treatment as IntakeTreatment)) return 'reject';
  if (record.charge !== 'work' && record.charge !== 'replacement_part') return 'reject';
  if (record.customerSupplied !== true && record.customerSupplied !== false) return 'reject';
  const price = record.priceMxn;
  if (typeof price !== 'number' || !Number.isInteger(price) || price < 1) return 'reject';
  if (!amountAppears(source, price)) {
    unsupported.claims += 1;
    return null;
  }
  const charge = record.charge === 'replacement_part' && /refacci[oó]n/i.test(evidence) ? 'replacement_part' : 'work';
  if (record.charge === 'replacement_part' && charge === 'work') {
    unsupported.claims += 1;
    return null;
  }
  const severity = readSeverity(record.severity, evidence);
  if (severity === 'reject') return 'reject';
  const viability = readViability(record.viability, evidence);
  if (viability === 'reject') return 'reject';
  if (record.customerSupplied === true && !/cliente/.test(fold(evidence))) return null;
  if (record.customerSupplied === true) {
    notes.push(`${part}: la pieza la aporta el cliente. No hay precio de adquisición declarado.`);
  }
  if (record.treatment === 'mount' && !/montaje/.test(fold(evidence))) {
    notes.push(`«${clip(evidence)}» se interpretó como montaje.`);
  }
  return {
    part,
    treatment: record.treatment as IntakeTreatment,
    scope,
    severity: severity === 'absent' ? null : severity,
    severitySource: severity !== 'absent' && severity ? 'human_declaration' : null,
    severityRole: severity !== 'absent' && severity ? 'line' : null,
    priceMxn: price,
    partNormalization: isCatalogPart(part) ? 'canonical' : 'pending',
    charge,
    priceBasis: 'unknown',
    commercialMarkupIncluded: null,
    replacementKind: null,
    replacementCondition: null,
    zoneViability: viability === 'absent' ? 'unknown' : viability,
    zoneOriginalSeverity: severity !== 'absent' ? severity : null,
    zoneAuthorizedTreatment: null,
  };
}

function readCitedText(value: unknown, source: string, keys: Set<string>): string | null | 'reject' {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'reject';
  const record = value as Record<string, unknown>;
  if (forbidden(record) || !sameKeys(record, keys)) return 'reject';
  const text = typeof record.text === 'string' ? record.text.trim() : '';
  const evidence = typeof record.evidence === 'string' ? record.evidence : '';
  if (!text || text.length > 240 || !containsQuote(source, evidence) || !containsQuote(evidence, text)) return null;
  return text;
}

function readAmbiguity(value: unknown, source: string): string | null | 'reject' {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'reject';
  const record = value as Record<string, unknown>;
  if (forbidden(record) || !sameKeys(record, AMBIGUITY_KEYS)) return 'reject';
  const message = typeof record.message === 'string' ? record.message.trim() : '';
  const evidence = typeof record.evidence === 'string' ? record.evidence : '';
  if (!message || message.length > 180 || !containsQuote(source, evidence)) return null;
  if (/\$\s*\d/.test(message)) return null;
  return message;
}

function readSeverity(value: unknown, evidence: string): IntakeSeverity | 'absent' | 'reject' {
  if (value == null) return 'absent';
  if (typeof value !== 'string' || !SEVERITIES.includes(value as IntakeSeverity)) return 'reject';
  const spoken = fold(evidence).replace(/-/g, ' ');
  const needle = value.replace(/_/g, ' ');
  if (!spoken.includes(needle === 'medio' ? 'medio' : needle)) return 'absent';
  if (needle === 'medio' && /medio\s+(?:leve|fuerte)/.test(spoken)) return 'absent';
  return value as IntakeSeverity;
}

function readViability(value: unknown, evidence: string): IntakeViability | 'absent' | 'reject' {
  if (value == null) return 'absent';
  if (typeof value !== 'string' || !VIABILITIES.has(value as IntakeViability)) return 'reject';
  const spoken = fold(evidence);
  const negative = /irrecuperable|irreparable|no reparable/.test(spoken);
  const positive = /recuperable|reparable/.test(spoken) && !negative;
  if (value === 'non_repairable' && negative) return 'non_repairable';
  if (value === 'repairable' && positive) return 'repairable';
  if (value === 'uncertain' || value === 'unknown') return 'absent';
  return 'absent';
}

function dedupeLines(lines: Array<IntakeLine & { statement?: string }>, gaps: string[], notes: string[]): IntakeLine[] {
  const kept: Array<IntakeLine & { statement?: string }> = [];
  const index = new Map<string, number>();
  for (const line of lines) {
    const key = lineKey(line);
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
    kept.forEach((item, itemIndex) => index.set(lineKey(item), itemIndex));
  }
  return kept.map(({ statement: _statement, ...line }) => line);
}

export type QuoteMoneyAudit = {
  lineAmounts: number[];
  declared: number | null;
  conflict: boolean;
  cents: boolean;
  discounts: number[];
  conditionAmounts: number[];
  repeatedAmounts: number;
  jointPrices: number;
};

export function auditQuoteMoney(source: string): QuoteMoneyAudit {
  const lineAmounts: number[] = [];
  const declared: number[] = [];
  const discounts: number[] = [];
  const conditionAmounts: number[] = [];
  let cents = false;
  let jointPrices = 0;
  for (const raw of source.split(/\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const amounts = amountsIn(line);
    if (amounts.some((item) => item === 'cents')) cents = true;
    const numbers = amounts.filter((item): item is number => typeof item === 'number');
    if (numbers.length === 0) continue;
    const role = moneyRole(line);
    if (role === 'total') declared.push(...numbers);
    else if (role === 'discount') discounts.push(...numbers);
    else if (role === 'condition') conditionAmounts.push(...numbers);
    else {
      if (jointPrice(line, numbers)) jointPrices += 1;
      lineAmounts.push(...numbers);
    }
  }
  const counts = new Map<number, number>();
  let repeatedAmounts = 0;
  for (const amount of lineAmounts) {
    const seen = counts.get(amount) ?? 0;
    if (seen > 0) repeatedAmounts += 1;
    counts.set(amount, seen + 1);
  }
  const unique = [...new Set(declared)];
  return {
    lineAmounts,
    declared: unique[0] ?? null,
    conflict: unique.length > 1,
    cents,
    discounts,
    conditionAmounts,
    repeatedAmounts,
    jointPrices,
  };
}

function moneyRole(line: string): 'total' | 'discount' | 'condition' | 'line' {
  const folded = fold(line);
  if (/^total\b/.test(folded)) return 'total';
  if (/\b(?:descuento|bonificacion)\b/.test(folded)) return 'discount';
  if (/\b(?:anticipo|enganche)\b/.test(folded)) return 'condition';
  if (/^(?:garantia|tiempo|entrega|condicion)\b/.test(folded) || /\bdias habiles\b/.test(folded)) return 'condition';
  return 'line';
}

function jointPrice(line: string, amounts: number[]): boolean {
  if (amounts.length !== 1) return false;
  const folded = fold(line.split('$')[0] ?? '');
  if (/\b(?:ambas|conjunto|global|paquete)\b/.test(folded)) return true;
  const pieces = folded.split(/\sy\s|,/).map((item) => item.trim()).filter((item) => /[a-z]{4,}/.test(item));
  return pieces.length >= 2;
}

function amountsIn(line: string): Array<number | 'cents'> {
  const found: Array<number | 'cents'> = [];
  for (const match of line.matchAll(/\$\s*(\d{1,3}(?:,\d{3})+|\d+)(\.\d{2})?/g)) {
    if (match[2] && match[2] !== '.00') {
      found.push('cents');
      continue;
    }
    found.push(Number(match[1].replace(/,/g, '')));
  }
  return found;
}

function missingAmounts(wanted: number[], present: number[]): number {
  const counts = new Map<number, number>();
  for (const amount of present) counts.set(amount, (counts.get(amount) ?? 0) + 1);
  let missing = 0;
  for (const amount of wanted) {
    const left = counts.get(amount) ?? 0;
    if (left < 1) missing += 1;
    else counts.set(amount, left - 1);
  }
  return missing;
}

function amountAppears(source: string, amount: unknown): boolean {
  if (typeof amount !== 'number' || !Number.isInteger(amount)) return false;
  const grouped = amount.toLocaleString('en-US');
  const pattern = new RegExp(`(?:\\$\\s*${grouped}|\\$\\s*${amount}|\\b${amount}\\s*mxn\\b)(?:\\.00)?(?!\\d|,\\d|\\.\\d)`, 'i');
  return pattern.test(source);
}

function zonesOf(lines: IntakeLine[]): IntakeDraft['zones'] {
  const zones: IntakeDraft['zones'] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const key = fold(line.part);
    if (seen.has(key) || line.zoneViability === 'unknown') continue;
    seen.add(key);
    zones.push({
      part: line.part,
      viability: line.zoneViability,
      originalSeverity: line.zoneOriginalSeverity,
      authorizedTreatment: line.zoneAuthorizedTreatment,
    });
  }
  return zones;
}

function inheritedTreatment(line: IntakeLine): boolean {
  const spoken = fold(`${line.part} ${line.scope ?? ''}`);
  if (line.treatment === 'repair_paint') return !/reparacion y pintura|hojalateria|reparacion/.test(spoken);
  if (line.treatment === 'mount') return !/montaje/.test(spoken);
  if (line.treatment === 'paint') return !/pintura/.test(spoken);
  if (line.treatment === 'replace') return !/sustitucion|reemplazo/.test(spoken);
  return false;
}

function citedName(value: unknown, source: string): string | null | 'reject' {
  if (value == null) return null;
  if (typeof value !== 'string') return 'reject';
  const text = value.trim();
  if (!text || text.length > 40) return 'reject';
  if (wordsIn(text, source)) return text;
  if (/^\d{1,2}$/.test(text)) {
    const withoutMoney = source.replace(/\$\s*\d[\d,]*(?:\.\d{2})?/g, ' ');
    return new RegExp(`(?:^|\\D)${text}(?:\\D|$)`).test(withoutMoney) ? text : null;
  }
  return null;
}

function citedYear(value: unknown, source: string): number | null | 'reject' {
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1900 || value > 2100) return 'reject';
  return source.includes(String(value)) ? value : null;
}

function colorName(token: string): string | null {
  const folded = fold(token);
  const colors = ['blanco', 'negro', 'rojo', 'azul', 'gris', 'plata', 'plateado', 'verde', 'amarillo', 'naranja', 'cafe', 'beige', 'dorado', 'vino', 'guinda'];
  return colors.includes(folded) ? folded : null;
}

function wordsIn(phrase: string, source: string): boolean {
  const words = fold(phrase).split(/[^a-z0-9]+/).filter((word) => word.length > 2);
  const haystack = fold(source);
  return words.length > 0 && words.every((word) => haystack.includes(word));
}

function containsQuote(source: string, quote: string): boolean {
  const needle = compact(quote);
  return needle.length >= 3 && compact(source).includes(needle);
}

function lineKey(line: Pick<IntakeLine, 'part' | 'treatment' | 'charge'>): string {
  return `${fold(line.part)}|${line.treatment}|${line.charge}`;
}

function sameKeys(record: Record<string, unknown>, allowed: Set<string>): boolean {
  return Object.keys(record).every((key) => allowed.has(key));
}

function forbidden(record: Record<string, unknown>): boolean {
  return Object.keys(record).some((key) => AUTHORITY.has(fold(key).replace(/[^a-z]/g, '')));
}

function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function capitalize(value: string): string {
  return value.charAt(0).toLocaleUpperCase('es-MX') + value.slice(1);
}

function clip(value: string): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length > 90 ? `${clean.slice(0, 87)}…` : clean;
}

function compact(value: string): string {
  return fold(value).replace(/[^a-z0-9$]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function fold(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}
