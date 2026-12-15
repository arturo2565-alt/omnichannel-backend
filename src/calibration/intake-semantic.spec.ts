import { extractHumanIntake } from './intake-extract';
import { prepareHumanIntake } from './intake-session';
import { intakeSemanticCaller } from './intake-semantic-client';
import { applySemanticReading, clearSemanticInterpretationCache, interpretSemanticProposal, recallSemanticInterpretation, rememberSemanticInterpretation, semanticCacheKey, semanticModelInput } from './intake-semantic';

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
    const prepared = await prepareHumanIntake(env('primary'), owner, { text: CRETA }, {
      model: async () => proposal(),
    });
    expect(prepared.disposition).toBe('listo_para_revisar');
    expect(prepared.totalMxn).toBe(8000);
    expect(prepared.totalSource).toBe('calculated_from_lines');
    expect(prepared.vehicle.make).toBeNull();
    expect(prepared.semantic?.applied).toBe(true);
    expect(prepared.semantic?.inferences[0].value).toBe('Hyundai');
    expect(prepared.lines.map((item) => item.priceMxn)).toEqual([4900, 2400, 700]);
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
});
