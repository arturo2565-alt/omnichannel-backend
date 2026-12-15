import { extractHumanIntake } from './intake-extract';
import { prepareHumanIntake, registerHumanIntake } from './intake-session';
import { intakeSemanticCaller, semanticResponseFormat, semanticSampling } from './intake-semantic-client';
import { applySemanticReading, applySuggestedVehicle, auditQuoteMoney, clearSemanticInterpretationCache, interpretSemanticProposal, recallSemanticInterpretation, rememberSemanticInterpretation, SEMANTIC_INSTRUCTION, SEMANTIC_RESPONSE_SCHEMA, SEMANTIC_WITHHELD_NOTE, semanticCacheKey, semanticModelInput, semanticReadingPromotable, semanticReadingStanding, suggestVehicleFields } from './intake-semantic';

const CRETA = [
  'creta 2022 gris bicapa',
  '',
  'Reparación y pintura de: Salpicadera derecha daño fuerte recuperable: $4,900',
  '',
  'Reparación y pintura de: Fascia delantera, lado derecho daño leve: $2,400',
  '',
  'Instalación de faro: $700.',
  '',
  'El faro deberá ser proporcionado por el cliente.',
].join('\n');

const owner = { userId: 'owner-1', email: 'dueno@ensayo.test', tallerId: 'taller-1', role: 'owner' as const };
const intakeSession = 'sesion-ensayo';

function env(mode: 'evaluate' | 'primary'): NodeJS.ProcessEnv {
  return {
    RAILWAY_ENVIRONMENT_NAME: 'staging',
    RAILWAY_SERVICE_NAME: 'pegazuz-backend-staging',
    CALIBRATION_INGEST_ENABLED: 'false',
    CALIBRATION_READ_ENABLED: 'true',
    CALIBRATION_READ_ACTORS: 'dueno@ensayo.test',
    PEGAZUZ_ENV: 'staging',
    CALIBRATION_INTAKE_SEMANTIC: mode,
  };
}

function proposal(patch: Record<string, unknown> = {}) {
  return {
    vehicle: {
      declared: { make: null, model: 'Creta', year: 2022 },
      inferred: { make: 'Hyundai', model: 'Creta', evidence: 'creta 2022 gris bicapa' },
    },
    color: { exterior: 'gris', paintSystem: 'STANDARD', evidence: 'creta 2022 gris bicapa' },
    lines: [
      line('Salpicadera derecha', null, 'repair_paint', 'work', 'fuerte', 'repairable', 4900, false, 'Reparación y pintura de: Salpicadera derecha daño fuerte recuperable: $4,900'),
      line('Fascia delantera', 'lado derecho', 'repair_paint', 'work', 'leve', null, 2400, false, 'Reparación y pintura de: Fascia delantera, lado derecho daño leve: $2,400'),
      line('faro', null, 'mount', 'work', null, null, 700, true, 'Instalación de faro: $700. El faro deberá ser proporcionado por el cliente.'),
    ],
    conditions: [{ text: 'El faro deberá ser proporcionado por el cliente.', evidence: 'El faro deberá ser proporcionado por el cliente.' }],
    ambiguities: [{ message: 'El lado del faro no está especificado.', evidence: 'Instalación de faro: $700.' }],
    ...patch,
  };
}

function line(
  part: string,
  scope: string | null,
  treatment: string,
  charge: string,
  severity: string | null,
  viability: string | null,
  priceMxn: number,
  customerSupplied: boolean,
  evidence: string,
) {
  return { part, scope, treatment, charge, severity, viability, priceMxn, customerSupplied, evidence };
}

const FIAT = [
  'Fiat Uno 2020 rojo',
  '',
  'Reparación y pintura:',
  '- Puerta trasera derecha: $3,800',
  '- Estribo lateral derecho: $1,900',
  '',
  'TOTAL ESTIMADO: $5,700 MXN',
].join('\n');

function fiatProposal() {
  return {
    vehicle: { declared: { make: 'Fiat', model: 'Uno', year: 2020 }, inferred: null },
    color: { exterior: 'rojo', paintSystem: null, evidence: 'Fiat Uno 2020 rojo' },
    lines: [
      line('Puerta trasera derecha', null, 'repair_paint', 'work', null, null, 3800, false, 'Puerta trasera derecha: $3,800'),
      line('Estribo lateral derecho', null, 'repair_paint', 'work', null, null, 1900, false, 'Estribo lateral derecho: $1,900'),
    ],
    conditions: [],
    ambiguities: [],
  };
}

describe('intérprete semántico', () => {
  beforeEach(() => clearSemanticInterpretationCache());

  it('acepta la Creta como lectura validada y deja Hyundai como inferencia', () => {
    const reading = interpretSemanticProposal(proposal(), CRETA);
    expect(reading.accepted).toBe(true);
    expect(reading.complete).toBe(true);
    expect(reading.vehicle).toEqual({ make: null, model: 'Creta', year: 2022, variant: null });
    expect(reading.inferences).toEqual([{ field: 'vehicle.make', value: 'Hyundai', provenance: 'catalog_inference' }]);
    expect(reading.colors).toMatchObject({ exterior: 'gris', exteriorSource: 'human_declaration', paintSystem: 'STANDARD' });
    expect(reading.lines.map((item) => [item.part, item.treatment, item.severity, item.zoneViability, item.priceMxn])).toEqual([
      ['Salpicadera derecha', 'repair_paint', 'fuerte', 'repairable', 4900],
      ['Fascia delantera', 'repair_paint', 'leve', 'unknown', 2400],
      ['faro', 'mount', null, 'unknown', 700],
    ]);
    expect(reading.lines[1].scope).toBe('lado derecho');
    expect(reading.lines[2].charge).toBe('work');
    expect(reading.notes.join('\n')).toMatch(/No hay precio de adquisición/);
    expect(reading.notes.join('\n')).toMatch(/montaje/);
    expect(reading.ambiguities).toEqual(['El lado del faro no está especificado.']);
    const draft = applySemanticReading(extractHumanIntake(CRETA, 0, ''), reading, 0);
    expect(draft.totalMxn).toBe(8000);
    expect(draft.totalSource).toBe('calculated_from_lines');
    expect(draft.vehicle.make).toBeNull();
    expect(JSON.stringify(draft.vehicle)).not.toContain('Hyundai');
  });

  it('prepara la Creta con el intérprete y no la registra', async () => {
    const deterministic = extractHumanIntake(CRETA, 0, '');
    const prepared = await prepareHumanIntake(env('primary'), owner, { text: CRETA }, {
      model: async () => proposal(),
    });
    expect(prepared.disposition).toBe('requiere_correccion');
    expect(prepared.totalMxn).toBe(deterministic.totalMxn);
    expect(prepared.vehicle.variant).toBe(deterministic.vehicle.variant);
    expect(prepared.vehicle.make).toBeNull();
    expect(JSON.stringify(prepared.vehicle)).not.toContain('Hyundai');
    expect(prepared.semantic?.applied).toBe(false);
    expect(prepared.semantic?.notes[0]).toMatch(/Se conservaron las partidas/);
    expect(prepared.semantic?.inferences[0].value).toBe('Hyundai');
    expect(prepared.lines.map((item) => [item.part, item.treatment, item.priceMxn])).toEqual(
      deterministic.lines.map((item) => [item.part, item.treatment, item.priceMxn]),
    );
    expect(prepared.externalCalls.model).toBe(1);
  });

  it('en evaluación conserva el extractor y no adopta la propuesta', async () => {
    const current = extractHumanIntake(CRETA, 0, '');
    const prepared = await prepareHumanIntake(env('evaluate'), owner, { text: CRETA }, {
      model: async () => proposal(),
    });
    expect(prepared.lines).toEqual(current.lines);
    expect(prepared.totalMxn).toBe(current.totalMxn);
    expect(prepared.semantic?.mode).toBe('evaluate');
    expect(prepared.semantic?.applied).toBe(false);
    expect(prepared.semantic?.comparison?.semanticLines).toBe(3);
    expect(prepared.vehicle.make).toBeNull();
  });

  it('rechaza un importe inventado, una refacción no dicha y un total alterado', () => {
    const invented = interpretSemanticProposal(proposal({
      lines: [
        line('Salpicadera derecha', null, 'repair_paint', 'work', 'fuerte', 'repairable', 4900, false, 'Salpicadera derecha daño fuerte recuperable: $4,900'),
        line('Fascia delantera', null, 'repair_paint', 'work', 'leve', null, 9999, false, 'Fascia delantera, lado derecho daño leve: $2,400'),
      ],
    }), CRETA);
    expect(invented.complete).toBe(false);
    expect(invented.lines.map((item) => item.priceMxn)).not.toContain(9999);
    expect(invented.omittedAmounts).toBeGreaterThan(0);

    const spare = interpretSemanticProposal(proposal({
      lines: [
        line('faro', null, 'replace', 'replacement_part', null, null, 700, false, 'Instalación de faro: $700.'),
      ],
    }), CRETA);
    expect(spare.lines.some((item) => item.charge === 'replacement_part')).toBe(false);

    const forced = interpretSemanticProposal({ ...proposal(), totalMxn: 1, validated: true }, CRETA);
    expect(forced.accepted).toBe(false);
  });

  it('no calcula un total parcial ni suma un importe duplicado', () => {
    const lost = interpretSemanticProposal(proposal({
      lines: [
        line('Salpicadera derecha', null, 'repair_paint', 'work', 'fuerte', 'repairable', 4900, false, 'Salpicadera derecha daño fuerte recuperable: $4,900'),
        line('Fascia delantera', 'lado derecho', 'repair_paint', 'work', 'leve', null, 2400, false, 'Fascia delantera, lado derecho daño leve: $2,400'),
      ],
    }), CRETA);
    expect(lost.complete).toBe(false);
    expect(lost.gaps).toContain('importe_omitido');
    const draft = applySemanticReading(extractHumanIntake(CRETA, 0, ''), lost, 0);
    expect(draft.totalMxn).toBeNull();

    const conflictText = [
      'Reparación y pintura de salpicadera derecha daño fuerte: $4,900',
      'Reparación y pintura de salpicadera derecha daño fuerte: $5,100',
    ].join('\n');
    const duplicated = interpretSemanticProposal({
      vehicle: { declared: { make: null, model: null, year: null }, inferred: null },
      color: { exterior: null, paintSystem: null, evidence: 'salpicadera derecha daño fuerte' },
      lines: [
        line('salpicadera derecha', null, 'repair_paint', 'work', 'fuerte', null, 4900, false, 'salpicadera derecha daño fuerte: $4,900'),
        line('salpicadera derecha', null, 'repair_paint', 'work', 'fuerte', null, 5100, false, 'salpicadera derecha daño fuerte: $5,100'),
      ],
      conditions: [],
      ambiguities: [],
    }, conflictText);
    expect(duplicated.gaps).toContain('importe_duplicado');
    expect(applySemanticReading(extractHumanIntake(conflictText, 0, ''), duplicated, 0).totalMxn).toBeNull();
  });

  it('hereda un encabezado, conserva un conjunto y no reescribe una falta de ortografía', () => {
    const groupedText = [
      'Nissan Versa 2019 blanco',
      'Reparación y pintura:',
      '- Puerta delantera izquierda: $3,500',
      '- Puerta trasera izquierda: $3,200',
      '- Estribo izquierdo: $2,600',
    ].join('\n');
    const grouped = interpretSemanticProposal({
      vehicle: { declared: { make: 'Nissan', model: 'Versa', year: 2019 }, inferred: null },
      color: { exterior: 'blanco', paintSystem: null, evidence: 'Nissan Versa 2019 blanco' },
      lines: [
        line('Puerta delantera izquierda', null, 'repair_paint', 'work', null, null, 3500, false, 'Puerta delantera izquierda: $3,500'),
        line('Puerta trasera izquierda', null, 'repair_paint', 'work', null, null, 3200, false, 'Puerta trasera izquierda: $3,200'),
        line('Estribo izquierdo', null, 'repair_paint', 'work', null, null, 2600, false, 'Estribo izquierdo: $2,600'),
      ],
      conditions: [],
      ambiguities: [],
    }, groupedText);
    expect(grouped.complete).toBe(true);
    expect(grouped.lines.every((item) => item.treatment === 'repair_paint')).toBe(true);
    expect(grouped.groupedTreatments).toBe(3);

    const typo = 'Reparación y pintura de Salpiquera derecha daño fuerte: $4,900\nTotal: $4,900';
    const kept = interpretSemanticProposal({
      vehicle: { declared: { make: null, model: null, year: null }, inferred: null },
      color: { exterior: null, paintSystem: null, evidence: 'Reparación y pintura de Salpiquera derecha' },
      lines: [line('Salpiquera derecha', null, 'repair_paint', 'work', 'fuerte', null, 4900, false, 'Salpiquera derecha daño fuerte: $4,900')],
      conditions: [],
      ambiguities: [],
    }, typo);
    expect(kept.lines[0].part).toBe('Salpiquera derecha');
    expect(kept.lines[0].partNormalization).toBe('pending');
    const rewritten = interpretSemanticProposal({
      vehicle: { declared: { make: null, model: null, year: null }, inferred: null },
      color: { exterior: null, paintSystem: null, evidence: 'Reparación y pintura de Salpiquera derecha' },
      lines: [line('salpicadera derecha', null, 'repair_paint', 'work', 'fuerte', null, 4900, false, 'Salpiquera derecha daño fuerte: $4,900')],
      conditions: [],
      ambiguities: [],
    }, typo);
    expect(rewritten.lines).toEqual([]);

    const setText = 'Refacción: fascia trasera con moldura y spoiler: $7,500';
    const set = interpretSemanticProposal({
      vehicle: { declared: { make: null, model: null, year: null }, inferred: null },
      color: { exterior: null, paintSystem: null, evidence: 'Refacción: fascia trasera con moldura y spoiler' },
      lines: [line('fascia trasera', 'con moldura y spoiler', 'replace', 'replacement_part', null, null, 7500, false, 'Refacción: fascia trasera con moldura y spoiler: $7,500')],
      conditions: [],
      ambiguities: [],
    }, setText);
    expect(set.lines).toHaveLength(1);
    expect(set.lines[0].scope).toBe('con moldura y spoiler');
    expect(set.complete).toBe(true);
  });

  it('un total declarado distinto bloquea y una falla del proveedor recupera la lectura determinista', async () => {
    const text = `${CRETA}\nTotal: $9,100`;
    const reading = interpretSemanticProposal(proposal(), text);
    expect(reading.gaps).toContain('total_distinto');
    expect(reading.declaredTotal).toBe(9100);
    expect(applySemanticReading(extractHumanIntake(text, 0, ''), reading, 0).totalMxn).toBe(9100);

    const recovered = await prepareHumanIntake(env('primary'), owner, { text: CRETA }, {
      model: async () => { throw new Error('caido'); },
    });
    expect(recovered.semantic?.mode).toBe('recovered');
    expect(recovered.semantic?.applied).toBe(false);
    expect(recovered.lines).toEqual(extractHumanIntake(CRETA, 0, '').lines);
    expect(recovered.semantic?.notes[0]).toMatch(/lectura determinista/);
  });

  it('lee el Fiat Uno como declaración humana y no lo agrega al catálogo', async () => {
    const deterministic = extractHumanIntake(FIAT, 0, '');
    expect(deterministic.vehicle.make).toBeNull();
    const reading = interpretSemanticProposal(fiatProposal(), FIAT);
    expect(reading.complete).toBe(true);
    expect(reading.vehicle).toEqual({ make: 'Fiat', model: 'Uno', year: 2020, variant: null });
    expect(reading.inferences).toEqual([]);
    expect(reading.colors).toMatchObject({ exterior: 'rojo', exteriorSource: 'human_declaration', paintSystem: null });
    expect(reading.lines.map((item) => [item.part, item.treatment, item.priceMxn, item.severity, item.severitySource])).toEqual([
      ['Puerta trasera derecha', 'repair_paint', 3800, null, null],
      ['Estribo lateral derecho', 'repair_paint', 1900, null, null],
    ]);
    expect(reading.declaredTotal).toBe(5700);
    const draft = applySemanticReading(deterministic, reading, 0);
    expect(draft.vehicle.make).toBe('Fiat');
    expect(draft.totalMxn).toBe(5700);
    expect(draft.totalSource).toBe('human_declaration');
    const prepared = await prepareHumanIntake(env('evaluate'), owner, { text: FIAT }, { model: async () => fiatProposal() });
    expect(prepared.semantic?.applied).toBe(false);
    expect(prepared.semantic?.mode).toBe('evaluate');
    expect(prepared.vehicle.make).toBeNull();
    expect(prepared.semantic?.assisted).toMatchObject({
      make: 'Fiat',
      makeSource: 'human_declaration',
      model: 'Uno',
      year: 2020,
      exterior: 'rojo',
      paintSystem: null,
      declaredTotal: 5700,
    });
    expect(prepared.lines).toEqual(deterministic.lines);
  });

  it('no repite el modelo para el mismo texto y la misma sesión', async () => {
    let calls = 0;
    const model = async (text: string) => {
      calls += 1;
      expect(text).toBe(FIAT);
      expect(text).not.toMatch(/data:image|https?:\/\//);
      return fiatProposal();
    };
    const first = await prepareHumanIntake(env('evaluate'), owner, { text: FIAT }, { model });
    const second = await prepareHumanIntake(env('evaluate'), owner, { text: FIAT }, { model });
    expect(calls).toBe(1);
    expect(second.semantic?.cached).toBe(true);
    expect(second.externalCalls.model).toBe(0);
    expect(second.semantic?.assisted?.make).toBe(first.semantic?.assisted?.make);
    const other = { ...owner, userId: 'owner-2' };
    await prepareHumanIntake(env('evaluate'), other, { text: FIAT }, { model });
    expect(calls).toBe(2);
    await prepareHumanIntake(env('evaluate'), owner, { text: `${FIAT}\nNota de taller.` }, { model });
    expect(calls).toBe(3);
    expect(semanticCacheKey({ actorId: 'owner-1', text: FIAT, reviewToken: 'a' })).not.toBe(
      semanticCacheKey({ actorId: 'owner-2', text: FIAT, reviewToken: 'a' }),
    );
    expect(semanticModelInput(`Fiat Uno ${'https://private.example/photo'} data:image/png;base64,AAAA`)).toBe('Fiat Uno  ');
    const key = semanticCacheKey({ actorId: owner.userId, text: FIAT, reviewToken: 'revision' });
    rememberSemanticInterpretation(key, fiatProposal(), 1_000);
    expect(recallSemanticInterpretation(key, 1_000 + 10 * 60 * 1000)).toBeTruthy();
    expect(recallSemanticInterpretation(key, 1_000 + 10 * 60 * 1000 + 1)).toBeNull();
  });

  it('no llama a producción y el sandbox apagado no sale a la red', async () => {
    expect(intakeSemanticCaller({ PEGAZUZ_ENV: 'production', CALIBRATION_INTAKE_SEMANTIC: 'primary' })).toBeUndefined();
    expect(intakeSemanticCaller({ PEGAZUZ_ENV: 'staging' })).toBeUndefined();
    const call = intakeSemanticCaller({ PEGAZUZ_ENV: 'staging', CALIBRATION_INTAKE_SEMANTIC: 'evaluate' });
    await expect(call?.('creta 2022')).rejects.toThrow('semantic_failed');
  });

  it('comparte un solo esquema y no manda temperature al modelo rápido que lo rechaza', () => {
    expect(semanticSampling('gpt-6-luna')).toEqual({});
    expect(semanticSampling('gpt-5.4-mini')).toEqual({ temperature: 0 });
    const format = semanticResponseFormat();
    expect(format.type).toBe('json_schema');
    expect(format.json_schema.strict).toBe(true);
    expect(format.json_schema.schema).toBe(SEMANTIC_RESPONSE_SCHEMA);
    expect(SEMANTIC_INSTRUCTION).toContain(JSON.stringify(SEMANTIC_RESPONSE_SCHEMA));
    expect(SEMANTIC_INSTRUCTION).toContain('priceMxn');
    const alias = interpretSemanticProposal({
      estimatedTotal: 5700,
      items: [],
      vehicle: { make: 'Fiat', model: 'Uno', year: 2020, color: 'rojo' },
    }, FIAT);
    expect(alias.accepted).toBe(false);
  });

  it('promueve el Fiat completo y conserva sus importes cuando la lectura no cierra', async () => {
    const exact = [
      'Fiat Uno 2020 rojo',
      '',
      'Reparación y pintura:',
      '',
      '- Puerta trasera derecha: $3,800.',
      '- Estribo lateral derecho: $1,900.',
      '',
      'TOTAL ESTIMADO: $5,700 MXN.',
    ].join('\n');
    const reading = interpretSemanticProposal(fiatProposal(), exact);
    const deterministic = extractHumanIntake(exact, 0, '');
    expect(reading.vehicle).toEqual({ make: 'Fiat', model: 'Uno', year: 2020, variant: null });
    expect(reading.lines.map((item) => item.priceMxn)).toEqual([3800, 1900]);
    expect(reading.declaredTotal).toBe(5700);
    expect(reading.lines.every((item) => item.severity == null)).toBe(true);
    expect(reading.colors.paintSystem).toBeNull();
    expect(semanticReadingPromotable(reading, deterministic)).toBe(true);
    const promoted = await prepareHumanIntake(env('primary'), owner, { text: exact }, { model: async () => fiatProposal() });
    expect(promoted.semantic?.applied).toBe(false);
    expect(promoted.vehicle).toMatchObject({ make: 'Fiat', model: 'Uno', year: 2020, variant: deterministic.vehicle.variant });
    expect(promoted.lines.map((item) => [item.part, item.treatment, item.priceMxn])).toEqual(
      deterministic.lines.map((item) => [item.part, item.treatment, item.priceMxn]),
    );
    expect(promoted.totalMxn).toBe(deterministic.totalMxn);
    expect(promoted.totalSource).toBe(deterministic.totalSource);
    expect(promoted.colors.paintSystem).toBe(deterministic.colors.paintSystem);

    const omitted = interpretSemanticProposal({
      ...fiatProposal(),
      lines: [line('Puerta trasera derecha', null, 'repair_paint', 'work', null, null, 3800, false, 'Puerta trasera derecha: $3,800')],
    }, exact);
    expect(omitted.complete).toBe(false);
    expect(semanticReadingPromotable(omitted, deterministic)).toBe(false);
    clearSemanticInterpretationCache();
    const kept = await prepareHumanIntake(env('primary'), owner, { text: exact }, {
      model: async () => ({
        ...fiatProposal(),
        lines: [line('Puerta trasera derecha', null, 'repair_paint', 'work', null, null, 3800, false, 'Puerta trasera derecha: $3,800')],
      }),
    });
    expect(kept.semantic?.applied).toBe(false);
    expect(kept.semantic?.notes[0]).toBe(SEMANTIC_WITHHELD_NOTE);
    expect(kept.lines.map((item) => item.priceMxn)).toEqual(deterministic.lines.map((item) => item.priceMxn));
    expect(kept.totalMxn).toBe(deterministic.totalMxn);
  });

  it('reconoce Renault y Mazda sin perder la pieza escrita, la garantía ni el dinero', () => {
    const renault = [
      'Renault Duster 2019 blanco',
      'Reparación y pintura:',
      '- Salpiquera delantera izquierda: $4,200',
      'Total: $4,200',
    ].join('\n');
    const renaultReading = interpretSemanticProposal({
      vehicle: { declared: { make: 'Renault', model: 'Duster', year: 2019 }, inferred: null },
      color: { exterior: 'blanco', paintSystem: null, evidence: 'Renault Duster 2019 blanco' },
      lines: [line('Salpiquera delantera izquierda', null, 'repair_paint', 'work', null, null, 4200, false, 'Salpiquera delantera izquierda: $4,200')],
      conditions: [],
      ambiguities: [],
    }, renault);
    expect(renaultReading.complete).toBe(true);
    expect(renaultReading.vehicle).toEqual({ make: 'Renault', model: 'Duster', year: 2019, variant: null });
    expect(renaultReading.inferences).toEqual([]);
    expect(renaultReading.lines[0].part).toBe('Salpiquera delantera izquierda');
    expect(renaultReading.lines[0].priceMxn).toBe(4200);
    expect(semanticReadingPromotable(renaultReading, extractHumanIntake(renault, 0, ''))).toBe(true);

    const mazda = [
      'Mazda 3 2018 gris',
      'Reparación y pintura:',
      '- Puerta delantera izquierda: $2,400',
      '- Costado derecho: $3,100',
      'Garantía de 1 año por escrito en pintura.',
      'Total: $5,500',
    ].join('\n');
    const mazdaReading = interpretSemanticProposal({
      vehicle: { declared: { make: 'Mazda', model: '3', year: 2018 }, inferred: null },
      color: { exterior: 'gris', paintSystem: null, evidence: 'Mazda 3 2018 gris' },
      lines: [
        line('Puerta delantera izquierda', null, 'repair_paint', 'work', null, null, 2400, false, 'Puerta delantera izquierda: $2,400'),
        line('Costado derecho', null, 'repair_paint', 'work', null, null, 3100, false, 'Costado derecho: $3,100'),
      ],
      conditions: [{ text: 'Garantía de 1 año por escrito en pintura.', evidence: 'Garantía de 1 año por escrito en pintura.' }],
      ambiguities: [],
    }, mazda);
    expect(mazdaReading.complete).toBe(true);
    expect(mazdaReading.vehicle).toEqual({ make: 'Mazda', model: '3', year: 2018, variant: null });
    expect(mazdaReading.lines.map((item) => item.priceMxn)).toEqual([2400, 3100]);
    expect(mazdaReading.conditions).toEqual(['Garantía de 1 año por escrito en pintura.']);
    expect(mazdaReading.declaredTotal).toBe(5500);
    const inventedCondition = interpretSemanticProposal({
      ...mazdaReadingProposal(),
      conditions: [{ text: 'Entrega inmediata.', evidence: 'Entrega inmediata.' }],
    }, mazda);
    expect(inventedCondition.conditions).toEqual([]);
  });

  it('rechaza precio alterado, total contradictorio, tratamiento inventado, JSON incompleto y una lectura que desmiente el texto', async () => {
    const altered = interpretSemanticProposal({
      ...fiatProposal(),
      lines: [
        line('Puerta trasera derecha', null, 'repair_paint', 'work', null, null, 99999, false, 'Puerta trasera derecha: $3,800'),
        line('Estribo lateral derecho', null, 'repair_paint', 'work', null, null, 1900, false, 'Estribo lateral derecho: $1,900'),
      ],
    }, FIAT);
    expect(altered.lines.map((item) => item.priceMxn)).not.toContain(99999);
    expect(altered.complete).toBe(false);
    expect(semanticReadingPromotable(altered, extractHumanIntake(FIAT, 0, ''))).toBe(false);

    const conflict = `${FIAT}\nTotal: $6,000`;
    const conflicted = interpretSemanticProposal(fiatProposal(), conflict);
    expect(conflicted.gaps).toContain('total_distinto');
    const conflictedDraft = await prepareHumanIntake(env('primary'), owner, { text: conflict }, { model: async () => fiatProposal() });
    expect(conflictedDraft.semantic?.applied).toBe(false);
    expect(conflictedDraft.lines.map((item) => item.priceMxn)).toEqual(extractHumanIntake(conflict, 0, '').lines.map((item) => item.priceMxn));
    expect(conflictedDraft.totalMxn).toBe(extractHumanIntake(conflict, 0, '').totalMxn);

    const inventedTreatment = interpretSemanticProposal({
      ...fiatProposal(),
      lines: fiatProposal().lines.map((item) => ({ ...item, treatment: 'repaint' })),
    }, FIAT);
    expect(inventedTreatment.accepted).toBe(false);

    expect(interpretSemanticProposal({ vehicle: fiatProposal().vehicle }, FIAT).accepted).toBe(false);
    expect(interpretSemanticProposal('no-json', FIAT).accepted).toBe(false);

    const contradictory = {
      ...fiatProposal(),
      lines: fiatProposal().lines.map((item) => ({ ...item, treatment: 'paint' })),
    };
    const denied = interpretSemanticProposal(contradictory, FIAT);
    expect(denied.accepted).toBe(true);
    expect(semanticReadingPromotable(denied, extractHumanIntake(FIAT, 0, ''))).toBe(false);
    const held = await prepareHumanIntake(env('primary'), owner, { text: FIAT }, { model: async () => contradictory });
    expect(held.semantic?.applied).toBe(false);
    expect(held.semantic?.notes[0]).toBe(SEMANTIC_WITHHELD_NOTE);
    expect(held.vehicle.make).toBeNull();
    expect(held.lines.map((item) => [item.part, item.priceMxn, item.treatment])).toEqual(
      extractHumanIntake(FIAT, 0, '').lines.map((item) => [item.part, item.priceMxn, item.treatment]),
    );

    clearSemanticInterpretationCache();
    const timedOut = await prepareHumanIntake(env('primary'), owner, { text: FIAT }, {
      model: async () => { throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }); },
    });
    expect(timedOut.semantic?.mode).toBe('recovered');
    expect(timedOut.semantic?.applied).toBe(false);
    expect(timedOut.lines.map((item) => item.priceMxn)).toEqual([3800, 1900]);
    expect(timedOut.totalMxn).toBe(5700);
  });

  it('separa el Fiat omitido en JSON válido, evidencia parcial y lectura no aplicable', () => {
    const exact = [
      'Fiat Uno 2020 rojo',
      '',
      'Reparación y pintura:',
      '',
      '- Puerta trasera derecha: $3,800.',
      '- Estribo lateral derecho: $1,900.',
      '',
      'TOTAL ESTIMADO: $5,700 MXN.',
    ].join('\n');
    const audit = auditQuoteMoney(exact);
    expect(audit.lineAmounts).toEqual([3800, 1900]);
    expect(audit.declared).toBe(5700);
    expect(audit.discounts).toEqual([]);
    const omitted = interpretSemanticProposal({
      ...fiatProposal(),
      lines: [line('Puerta trasera derecha', null, 'repair_paint', 'work', null, null, 3800, false, 'Puerta trasera derecha: $3,800.')],
    }, exact);
    const standing = semanticReadingStanding(omitted, extractHumanIntake(exact, 0, ''));
    expect(standing).toEqual({
      jsonValid: true,
      evidenceBacked: true,
      financiallyComplete: false,
      readyToReplaceDraft: false,
    });
    expect(omitted.lines.map((item) => item.priceMxn)).toEqual([3800]);
    expect(omitted.gaps).toContain('importe_omitido');
    expect(omitted.declaredTotal).toBe(5700);

    const droppedModel = interpretSemanticProposal({
      ...fiatProposal(),
      vehicle: { declared: { make: 'Fiat', model: null, year: 2020 }, inferred: null },
    }, exact);
    const withModel = extractHumanIntake(exact, 0, '');
    withModel.vehicle = { ...withModel.vehicle, model: 'Uno' };
    expect(droppedModel.accepted).toBe(true);
    expect(droppedModel.complete).toBe(true);
    expect(semanticReadingPromotable(droppedModel, withModel)).toBe(false);
    expect(semanticReadingStanding(droppedModel, withModel).readyToReplaceDraft).toBe(false);
    const renamed = extractHumanIntake(exact, 0, '');
    renamed.vehicle = { ...renamed.vehicle, model: 'Uno Way' };
    expect(semanticReadingPromotable(interpretSemanticProposal(fiatProposal(), exact), renamed)).toBe(false);
  });

  it('conserva vehículo y partidas cuando la evidencia de color llega vacía', async () => {
    const exact = [
      'Fiat Uno 2020 rojo',
      '',
      'Reparación y pintura:',
      '',
      '- Puerta trasera derecha: $3,800.',
      '- Estribo lateral derecho: $1,900.',
      '',
      'TOTAL ESTIMADO: $5,700 MXN.',
    ].join('\n');
    const reading = interpretSemanticProposal({
      ...fiatProposal(),
      color: { exterior: 'rojo', paintSystem: 'TRICOAT', evidence: '' },
      vehicle: {
        declared: { make: 'Fiat', model: 'Uno', year: 2020 },
        inferred: { make: 'Fiat', model: 'Uno', evidence: '' },
      },
    }, exact);
    expect(reading.accepted).toBe(true);
    expect(reading.complete).toBe(true);
    expect(reading.colors).toMatchObject({ exterior: null, paintSystem: null, exteriorSource: null });
    expect(reading.inferences).toEqual([]);
    expect(reading.vehicle).toEqual({ make: 'Fiat', model: 'Uno', year: 2020, variant: null });
    expect(reading.lines.map((item) => item.priceMxn)).toEqual([3800, 1900]);
    const deterministic = extractHumanIntake(exact, 0, '');
    expect(semanticReadingPromotable(reading, deterministic)).toBe(true);
    const evaluated = await prepareHumanIntake(env('evaluate'), owner, { text: exact }, { model: async () => ({
      ...fiatProposal(),
      color: { exterior: 'rojo', paintSystem: null, evidence: '' },
    }) });
    expect(evaluated.semantic?.applied).toBe(false);
    expect(evaluated.lines.map((item) => item.priceMxn)).toEqual([3800, 1900]);
    expect(evaluated.totalMxn).toBe(5700);
  });

  it('audita importes repetidos, precio conjunto, descuento, anticipo y refacción con montaje sin inventar partidas', () => {
    const repeated = [
      'Mazda 3 2018 gris',
      'Reparación y pintura:',
      '- Puerta delantera izquierda: $2,400',
      '- Puerta delantera derecha: $2,400',
      'Total: $4,800',
    ].join('\n');
    const repeatedAudit = auditQuoteMoney(repeated);
    expect(repeatedAudit.lineAmounts).toEqual([2400, 2400]);
    expect(repeatedAudit.repeatedAmounts).toBe(1);
    expect(repeatedAudit.declared).toBe(4800);
    const oneDoor = interpretSemanticProposal({
      vehicle: { declared: { make: 'Mazda', model: '3', year: 2018 }, inferred: null },
      color: { exterior: 'gris', paintSystem: null, evidence: 'Mazda 3 2018 gris' },
      lines: [line('Puerta delantera izquierda', null, 'repair_paint', 'work', null, null, 2400, false, 'Puerta delantera izquierda: $2,400')],
      conditions: [],
      ambiguities: [],
    }, repeated);
    expect(oneDoor.omittedAmounts).toBe(1);
    expect(oneDoor.complete).toBe(false);
    expect(semanticReadingPromotable(oneDoor)).toBe(false);

    const joint = [
      'Nissan Versa 2021 blanco',
      'Reparación y pintura:',
      '- Fascia y puerta: $7,500',
      'Total: $7,500',
    ].join('\n');
    const jointAudit = auditQuoteMoney(joint);
    expect(jointAudit.jointPrices).toBe(1);
    expect(jointAudit.lineAmounts).toEqual([7500]);
    const split = interpretSemanticProposal({
      vehicle: { declared: { make: 'Nissan', model: 'Versa', year: 2021 }, inferred: null },
      color: { exterior: 'blanco', paintSystem: null, evidence: 'Nissan Versa 2021 blanco' },
      lines: [
        line('Fascia', null, 'repair_paint', 'work', null, null, 4000, false, 'Fascia y puerta: $7,500'),
        line('puerta', null, 'repair_paint', 'work', null, null, 3500, false, 'Fascia y puerta: $7,500'),
      ],
      conditions: [],
      ambiguities: [],
    }, joint);
    expect(split.lines).toEqual([]);
    expect(split.complete).toBe(false);
    expect(semanticReadingPromotable(split)).toBe(false);
    const kept = interpretSemanticProposal({
      vehicle: { declared: { make: 'Nissan', model: 'Versa', year: 2021 }, inferred: null },
      color: { exterior: 'blanco', paintSystem: null, evidence: 'Nissan Versa 2021 blanco' },
      lines: [line('Fascia y puerta', null, 'repair_paint', 'work', null, null, 7500, false, 'Fascia y puerta: $7,500')],
      conditions: [],
      ambiguities: [],
    }, joint);
    expect(kept.lines.map((item) => item.priceMxn)).toEqual([7500]);
    expect(kept.complete).toBe(true);

    const discount = [
      'Seat Ibiza 2017 negro',
      'Reparación y pintura:',
      '- Cofre: $3,800',
      'Descuento: $300',
      'Total: $3,500',
    ].join('\n');
    const discountAudit = auditQuoteMoney(discount);
    expect(discountAudit.lineAmounts).toEqual([3800]);
    expect(discountAudit.discounts).toEqual([300]);
    expect(discountAudit.declared).toBe(3500);
    const discounted = interpretSemanticProposal({
      vehicle: { declared: { make: 'Seat', model: 'Ibiza', year: 2017 }, inferred: null },
      color: { exterior: 'negro', paintSystem: null, evidence: 'Seat Ibiza 2017 negro' },
      lines: [line('Cofre', null, 'repair_paint', 'work', null, null, 3800, false, 'Cofre: $3,800')],
      conditions: [],
      ambiguities: [],
    }, discount);
    expect(discounted.lines.map((item) => item.priceMxn)).toEqual([3800]);
    expect(discounted.gaps).not.toContain('importe_omitido');
    expect(discounted.gaps).not.toContain('total_distinto');
    expect(discounted.notes.join(' ')).toContain('No se convirtió en una partida');
    expect(semanticReadingStanding(discounted).financiallyComplete).toBe(true);
    expect(semanticReadingStanding(discounted).readyToReplaceDraft).toBe(false);

    const advance = [
      'Chevrolet Aveo 2020 gris',
      'Reparación y pintura:',
      '- Salpicadera izquierda: $2,900',
      'Anticipo: $1,000',
      'Total: $2,900',
    ].join('\n');
    const advanceAudit = auditQuoteMoney(advance);
    expect(advanceAudit.conditionAmounts).toEqual([1000]);
    expect(advanceAudit.lineAmounts).toEqual([2900]);
    const withoutAdvance = interpretSemanticProposal({
      vehicle: { declared: { make: 'Chevrolet', model: 'Aveo', year: 2020 }, inferred: null },
      color: { exterior: 'gris', paintSystem: null, evidence: 'Chevrolet Aveo 2020 gris' },
      lines: [line('Salpicadera izquierda', null, 'repair_paint', 'work', null, null, 2900, false, 'Salpicadera izquierda: $2,900')],
      conditions: [],
      ambiguities: [],
    }, advance);
    expect(withoutAdvance.complete).toBe(true);
    expect(withoutAdvance.omittedAmounts).toBe(0);
    const inventedAdvance = interpretSemanticProposal({
      vehicle: { declared: { make: 'Chevrolet', model: 'Aveo', year: 2020 }, inferred: null },
      color: { exterior: 'gris', paintSystem: null, evidence: 'Chevrolet Aveo 2020 gris' },
      lines: [
        line('Salpicadera izquierda', null, 'repair_paint', 'work', null, null, 2900, false, 'Salpicadera izquierda: $2,900'),
        line('Anticipo', null, 'repair_paint', 'work', null, null, 1000, false, 'Anticipo: $1,000'),
      ],
      conditions: [],
      ambiguities: [],
    }, advance);
    expect(inventedAdvance.lines.map((item) => item.priceMxn)).toEqual([2900, 1000]);
    expect(inventedAdvance.gaps).toContain('importe_sin_respaldo');
    expect(inventedAdvance.complete).toBe(false);
    expect(semanticReadingPromotable(inventedAdvance)).toBe(false);

    const parts = [
      'Volkswagen Jetta 2016 plata',
      'Refacción y montaje:',
      '- Refacción de faro: $1,800',
      '- Montaje de faro: $700',
      'Total: $2,500',
    ].join('\n');
    const partsAudit = auditQuoteMoney(parts);
    expect(partsAudit.lineAmounts).toEqual([1800, 700]);
    expect(partsAudit.jointPrices).toBe(0);
    const separated = interpretSemanticProposal({
      vehicle: { declared: { make: 'Volkswagen', model: 'Jetta', year: 2016 }, inferred: null },
      color: { exterior: 'plata', paintSystem: null, evidence: 'Volkswagen Jetta 2016 plata' },
      lines: [
        line('faro', null, 'replace', 'replacement_part', null, null, 1800, false, 'Refacción de faro: $1,800'),
        line('faro', null, 'mount', 'work', null, null, 700, false, 'Montaje de faro: $700'),
      ],
      conditions: [],
      ambiguities: [],
    }, parts);
    expect(separated.lines.map((item) => [item.charge, item.treatment, item.priceMxn])).toEqual([
      ['replacement_part', 'replace', 1800],
      ['work', 'mount', 700],
    ]);
    expect(separated.complete).toBe(true);
    expect(semanticReadingPromotable(separated, extractHumanIntake(parts, 0, ''))).toBe(true);
  });

  it('propone solo la identidad citada y no toca las partidas', async () => {
    const omitted = {
      ...fiatProposal(),
      lines: [line('Puerta trasera derecha', null, 'repair_paint', 'work', null, null, 3800, false, 'Puerta trasera derecha: $3,800')],
    };
    const fiatDraft = extractHumanIntake(FIAT, 0, '');
    const fiatReading = interpretSemanticProposal(omitted, FIAT);
    const fiatSuggestion = suggestVehicleFields(fiatDraft, fiatReading);
    expect(fiatSuggestion).toMatchObject({
      make: 'Fiat',
      model: 'Uno',
      year: 2020,
      provenance: 'human_declaration',
      contradictions: [],
    });
    expect(semanticReadingPromotable(fiatReading, fiatDraft)).toBe(false);
    const fiatKept = applySuggestedVehicle(fiatDraft, fiatSuggestion!);
    expect(fiatKept.lines.map((item) => item.priceMxn)).toEqual(fiatDraft.lines.map((item) => item.priceMxn));
    expect(fiatKept.totalMxn).toBe(fiatDraft.totalMxn);
    const before = await prepareHumanIntake(env('evaluate'), owner, { text: FIAT, intakeSession }, { model: async () => omitted });
    const applied = await prepareHumanIntake(env('evaluate'), owner, {
      text: FIAT,
      intakeSession: before.intakeSession,
      applySuggestedVehicle: true,
      reviewToken: before.reviewToken,
      vehicleSuggestionProof: before.semantic?.vehicleSuggestion?.proof,
    }, { model: async () => omitted });
    expect(before.vehicle.make).toBeNull();
    expect(before.semantic?.applied).toBe(false);
    expect(before.semantic?.vehicleSuggestion?.make).toBe('Fiat');
    expect(applied.vehicle).toMatchObject({ make: 'Fiat', model: 'Uno', year: 2020 });
    expect(applied.lines.map((item) => [item.part, item.priceMxn, item.treatment])).toEqual(
      before.lines.map((item) => [item.part, item.priceMxn, item.treatment]),
    );
    expect(applied.totalMxn).toBe(before.totalMxn);
    expect(applied.reviewToken).not.toBe(before.reviewToken);
    expect(applied.semantic?.applied).toBe(false);
    expect(applied.semantic?.vehicleSuggestion).toBeNull();

    const renault = [
      'Renault Duster 2019 blanco',
      'Reparación y pintura:',
      '- Salpiquera delantera izquierda: $4,200',
      'Total: $4,200',
    ].join('\n');
    const renaultReading = interpretSemanticProposal({
      vehicle: { declared: { make: 'Renault', model: 'Duster', year: 2019 }, inferred: null },
      color: { exterior: 'blanco', paintSystem: null, evidence: 'Renault Duster 2019 blanco' },
      lines: [line('Salpiquera delantera izquierda', null, 'repair_paint', 'work', null, null, 4200, false, 'Salpiquera delantera izquierda: $4,200')],
      conditions: [],
      ambiguities: [],
    }, renault);
    const renaultDraft = extractHumanIntake(renault, 0, '');
    expect(suggestVehicleFields(renaultDraft, renaultReading)).toMatchObject({ make: 'Renault', model: 'Duster', year: 2019 });
    expect(applySuggestedVehicle(renaultDraft, suggestVehicleFields(renaultDraft, renaultReading)!).lines).toEqual(renaultDraft.lines);

    const mazda = [
      'Mazda 3 2018 gris',
      'Reparación y pintura:',
      '- Puerta delantera izquierda: $2,400',
      '- Costado derecho: $3,100',
      'Total: $5,500',
    ].join('\n');
    const mazdaReading = interpretSemanticProposal(mazdaReadingProposal(), mazda);
    const mazdaDraft = extractHumanIntake(mazda, 0, '');
    expect(suggestVehicleFields(mazdaDraft, mazdaReading)).toBeNull();
    expect(mazdaDraft.vehicle).toMatchObject({ make: 'Mazda', model: '3', year: 2018 });

    const golf = [
      'Volkswagen Golf MK2',
      'Pintura:',
      '- Puerta: $5,500',
      '- Costado: $5,000',
      'Total: $10,500',
    ].join('\n');
    const golfDraft = extractHumanIntake(golf, 0, '');
    const golfReading = interpretSemanticProposal({
      vehicle: { declared: { make: 'Volkswagen', model: 'Golf MK2', year: null }, inferred: null },
      color: { exterior: null, paintSystem: null, evidence: '' },
      lines: [
        line('Puerta', null, 'paint', 'work', null, null, 5500, false, 'Puerta: $5,500'),
        line('Costado', null, 'paint', 'work', null, null, 5000, false, 'Costado: $5,000'),
      ],
      conditions: [],
      ambiguities: [],
    }, golf);
    expect(golfDraft.vehicle).toMatchObject({ make: 'Volkswagen', model: 'Golf', variant: 'MK2' });
    expect(suggestVehicleFields(golfDraft, golfReading)?.contradictions).toEqual([
      { field: 'model', draft: 'Golf', proposed: 'Golf MK2' },
    ]);
    expect(semanticReadingPromotable(golfReading, golfDraft)).toBe(false);
    const golfKept = applySuggestedVehicle(golfDraft, suggestVehicleFields(golfDraft, golfReading)!);
    expect(golfKept.vehicle).toEqual(golfDraft.vehicle);
    expect(golfKept.lines.map((item) => item.priceMxn)).toEqual(golfDraft.lines.map((item) => item.priceMxn));

    const mercedes = [
      'Mercedes-Benz ML 350 2012',
      'Reparación y pintura:',
      '- Salpicadera: $3,700',
      'Total: $3,700',
    ].join('\n');
    const mercedesDraft = extractHumanIntake(mercedes, 0, '');
    const mercedesReading = interpretSemanticProposal({
      vehicle: { declared: { make: 'Mercedes-Benz', model: 'ML 350', year: 2012 }, inferred: null },
      color: { exterior: null, paintSystem: null, evidence: '' },
      lines: [line('Salpicadera', null, 'repair_paint', 'work', null, null, 3700, false, 'Salpicadera: $3,700')],
      conditions: [],
      ambiguities: [],
    }, mercedes);
    expect(mercedesDraft.vehicle).toMatchObject({ make: 'Mercedes', model: 'Benz ML', year: 2012 });
    expect(suggestVehicleFields(mercedesDraft, mercedesReading)?.contradictions.map((item) => item.field)).toEqual(['make', 'model']);
    expect(applySuggestedVehicle(mercedesDraft, suggestVehicleFields(mercedesDraft, mercedesReading)!).vehicle).toEqual(mercedesDraft.vehicle);
    expect(semanticReadingPromotable(mercedesReading, mercedesDraft)).toBe(false);

    const aveo = [
      'Chevrolet Aveo 2025 gris',
      'Reparación y pintura:',
      '- Puerta: $2,900',
      '- Costado: $3,400',
      'Total: $6,300',
    ].join('\n');
    const aveoDraft = extractHumanIntake(aveo, 0, '');
    const aveoReading = interpretSemanticProposal({
      vehicle: { declared: { make: 'Chevrolet', model: 'Aveo', year: 2025 }, inferred: null },
      color: { exterior: 'gris', paintSystem: null, evidence: 'Chevrolet Aveo 2025 gris' },
      lines: [line('Costado', null, 'repair_paint', 'work', null, null, 3400, false, 'Costado: $3,400')],
      conditions: [],
      ambiguities: [],
    }, aveo);
    expect(aveoReading.complete).toBe(false);
    expect(suggestVehicleFields(aveoDraft, aveoReading)).toBeNull();
    expect(aveoReading.lines.map((item) => item.priceMxn)).toEqual([3400]);
    expect(aveoDraft.lines.map((item) => item.priceMxn)).toEqual([2900, 3400]);
    expect(semanticReadingPromotable(aveoReading, aveoDraft)).toBe(false);

    const kia = [
      'Kia K4 2027',
      'Reparación y pintura:',
      '- Puerta delantera izquierda: $3,000',
      '- Puerta delantera derecha: $3,000',
      'Total: $6,000',
    ].join('\n');
    const kiaDraft = extractHumanIntake(kia, 0, '');
    const kiaReading = interpretSemanticProposal({
      vehicle: { declared: { make: 'Kia', model: null, year: 2027 }, inferred: null },
      color: { exterior: null, paintSystem: null, evidence: '' },
      lines: [
        line('Puerta delantera izquierda', null, 'repair_paint', 'work', null, null, 3000, false, 'Puerta delantera izquierda: $3,000'),
        line('Puerta delantera derecha', null, 'repair_paint', 'work', null, null, 3000, false, 'Puerta delantera derecha: $3,000'),
      ],
      conditions: [],
      ambiguities: [],
    }, kia);
    expect(kiaDraft.vehicle).toMatchObject({ make: 'Kia', model: 'K4', year: 2027 });
    expect(kiaReading.vehicle.model).toBeNull();
    expect(suggestVehicleFields(kiaDraft, kiaReading)).toBeNull();
    expect(semanticReadingPromotable(kiaReading, kiaDraft)).toBe(false);
    expect(kiaDraft.lines.map((item) => item.priceMxn)).toEqual([3000, 3000]);

    const creta = interpretSemanticProposal(proposal(), CRETA);
    const emptyVehicle = extractHumanIntake(CRETA, 0, '');
    emptyVehicle.vehicle = { make: null, model: null, year: null, variant: null };
    const cretaSuggestion = suggestVehicleFields(emptyVehicle, creta);
    expect(cretaSuggestion?.make).toBeNull();
    expect(cretaSuggestion?.model).toBe('Creta');
    expect(JSON.stringify(cretaSuggestion)).not.toContain('Hyundai');
  });

  it('certifica la aplicación del vehículo y rechaza una propuesta ajena', async () => {
    const omitted = {
      ...fiatProposal(),
      lines: [line('Puerta trasera derecha', null, 'repair_paint', 'work', null, null, 3800, false, 'Puerta trasera derecha: $3,800')],
    };
    const before = await prepareHumanIntake(env('evaluate'), owner, { text: FIAT, intakeSession }, { model: async () => omitted });
    expect(before.totalMxn).toBe(5700);
    expect(before.lines.map((item) => item.priceMxn)).toEqual([3800, 1900]);
    const proof = before.semantic?.vehicleSuggestion?.proof ?? '';
    const applied = await prepareHumanIntake(env('evaluate'), owner, {
      text: FIAT,
      intakeSession: before.intakeSession,
      applySuggestedVehicle: true,
      reviewToken: before.reviewToken,
      vehicleSuggestionProof: proof,
    }, { model: async () => omitted });
    expect(applied.vehicle).toMatchObject({ make: 'Fiat', model: 'Uno', year: 2020 });
    expect(applied.lines.map((item) => item.priceMxn)).toEqual([3800, 1900]);
    expect(applied.totalMxn).toBe(5700);
    expect(applied.reviewToken).not.toBe(before.reviewToken);
    expect(applied.semantic?.applied).toBe(false);
    const writes: string[] = [];
    await expect(registerHumanIntake(env('evaluate'), owner, {
      text: FIAT,
      intakeSession: before.intakeSession,
      intakeReviewed: true,
      reviewToken: before.reviewToken,
      applySuggestedVehicle: true,
      vehicleSuggestionProof: proof,
    }, {
      model: async () => omitted,
      transport: async () => {
        writes.push('register');
        return new Response('{}', { status: 201 });
      },
    })).rejects.toMatchObject({ code: 'rejected' });
    expect(writes).toEqual([]);

    const stale = prepareHumanIntake(env('evaluate'), owner, {
      text: FIAT,
      intakeSession: before.intakeSession,
      applySuggestedVehicle: true,
      reviewToken: before.reviewToken,
      vehicleSuggestionProof: 'caducada',
    }, { model: async () => omitted });
    await expect(stale).rejects.toMatchObject({ code: 'rejected' });
    const otherOwner = prepareHumanIntake(env('evaluate'), { ...owner, userId: 'owner-2' }, {
      text: FIAT,
      intakeSession: before.intakeSession,
      applySuggestedVehicle: true,
      reviewToken: before.reviewToken,
      vehicleSuggestionProof: proof,
    }, { model: async () => omitted });
    await expect(otherOwner).rejects.toMatchObject({ code: 'rejected' });
    const renaultText = [
      'Renault Duster 2019 blanco',
      'Reparación y pintura:',
      '- Salpiquera delantera izquierda: $4,200',
      'Total: $4,200',
    ].join('\n');
    const otherText = prepareHumanIntake(env('evaluate'), owner, {
      text: renaultText,
      intakeSession: before.intakeSession,
      applySuggestedVehicle: true,
      reviewToken: before.reviewToken,
      vehicleSuggestionProof: proof,
    }, { model: async () => ({
      vehicle: { declared: { make: 'Renault', model: 'Duster', year: 2019 }, inferred: null },
      color: { exterior: 'blanco', paintSystem: null, evidence: 'Renault Duster 2019 blanco' },
      lines: [line('Salpiquera delantera izquierda', null, 'repair_paint', 'work', null, null, 4200, false, 'Salpiquera delantera izquierda: $4,200')],
      conditions: [],
      ambiguities: [],
    }) });
    await expect(otherText).rejects.toMatchObject({ code: 'rejected' });

    const jac = [
      'JAC J7 2022 rojo',
      'Reparación y pintura:',
      '- Puerta: $4,400',
      '- Costado: $3,700',
      '- Fascia: $3,500',
      'Total: $11,600',
    ].join('\n');
    const jacReading = interpretSemanticProposal({
      vehicle: { declared: { make: 'JAC', model: 'J7', year: 2022 }, inferred: null },
      color: { exterior: 'rojo', paintSystem: null, evidence: 'JAC J7 2022 rojo' },
      lines: [
        line('Puerta', null, 'repair_paint', 'work', null, null, 4400, false, 'Puerta: $4,400'),
        line('Costado', null, 'repair_paint', 'work', null, null, 3700, false, 'Costado: $3,700'),
        line('Fascia', null, 'repair_paint', 'work', null, null, 3500, false, 'Fascia: $3,500'),
      ],
      conditions: [],
      ambiguities: [],
    }, jac);
    const jacDraft = extractHumanIntake(jac, 0, '');
    const jacSuggestion = suggestVehicleFields(jacDraft, jacReading);
    expect(jacReading.vehicle.model).toBeNull();
    expect(jacSuggestion).toMatchObject({ make: 'JAC', model: null, year: 2022 });
    expect(JSON.stringify(jacSuggestion)).not.toContain('J7');
    const jacKept = applySuggestedVehicle(jacDraft, jacSuggestion!);
    expect(jacKept.vehicle.model).toBeNull();
    expect(jacKept.lines.map((item) => item.priceMxn)).toEqual(jacDraft.lines.map((item) => item.priceMxn));

    const partial = [
      'Volkswagen Jetta 2013 gris',
      'Reparación y pintura:',
      '- Puerta: $4,500',
      '- Costado: $4,000',
      '- Fascia: $6,500',
      'Total: $15,000',
    ].join('\n');
    const partialDraft = extractHumanIntake(partial, 0, '');
    const partialReading = interpretSemanticProposal({
      vehicle: { declared: { make: 'Volkswagen', model: 'Jetta', year: 2013 }, inferred: null },
      color: { exterior: 'gris', paintSystem: null, evidence: 'Volkswagen Jetta 2013 gris' },
      lines: [
        line('Puerta', null, 'repair_paint', 'work', null, null, 4500, false, 'Puerta: $4,500'),
        line('Costado', null, 'repair_paint', 'work', null, null, 4000, false, 'Costado: $4,000'),
      ],
      conditions: [],
      ambiguities: [],
    }, partial);
    expect(partialReading.complete).toBe(false);
    expect(suggestVehicleFields(partialDraft, partialReading)).toBeNull();
    expect(partialDraft.lines.map((item) => item.priceMxn)).toEqual([4500, 4000, 6500]);
    expect(semanticReadingPromotable(partialReading, partialDraft)).toBe(false);
  });
});

function mazdaReadingProposal() {
  return {
    vehicle: { declared: { make: 'Mazda', model: '3', year: 2018 }, inferred: null },
    color: { exterior: 'gris', paintSystem: null, evidence: 'Mazda 3 2018 gris' },
    lines: [
      line('Puerta delantera izquierda', null, 'repair_paint', 'work', null, null, 2400, false, 'Puerta delantera izquierda: $2,400'),
      line('Costado derecho', null, 'repair_paint', 'work', null, null, 3100, false, 'Costado derecho: $3,100'),
    ],
    conditions: [] as Array<{ text: string; evidence: string }>,
    ambiguities: [] as Array<{ message: string; evidence: string }>,
  };
}
