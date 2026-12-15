/** PEG-A001-HARDENING. Regresión de los cuatro riesgos, con datos sintéticos.
 * Primary solo entra como argumento en memoria. No escribe flags ni llama a la red. */
import { extractHumanIntake, readGroundedExtraction } from './intake-extract';
import { prepareHumanIntake } from './intake-session';
import { clearSemanticInterpretationCache } from './intake-semantic';

const text = [
  'Fiat Uno 2020 rojo',
  'Reparación y pintura:',
  '- Puerta trasera derecha: $3,800',
  '- Estribo lateral derecho: $1,900',
  'TOTAL ESTIMADO: $5,700 MXN',
].join('\n');
const creta = [
  'creta 2022 gris bicapa',
  'Reparación y pintura de: Salpicadera derecha daño fuerte recuperable: $4,900',
  'Reparación y pintura de: Fascia delantera, lado derecho daño leve: $2,400',
  'Instalación de faro: $700.',
  'El faro deberá ser proporcionado por el cliente.',
].join('\n');
const line = (part: string, priceMxn: number, evidence: string, treatment = 'repair_paint') => ({
  part, scope: null, treatment, charge: 'work', severity: null, viability: null, priceMxn, customerSupplied: false, evidence,
});
const omitted = () => ({
  vehicle: { declared: { make: 'Fiat', model: 'Uno', year: 2020 }, inferred: null },
  color: { exterior: 'rojo', paintSystem: null, evidence: 'Fiat Uno 2020 rojo' },
  lines: [line('Puerta trasera derecha', 3800, 'Puerta trasera derecha: $3,800')],
  conditions: [], ambiguities: [],
});
const cretaProposal = () => ({
  vehicle: { declared: { make: null, model: 'Creta', year: 2022 }, inferred: { make: 'Hyundai', model: 'Creta', evidence: 'creta 2022' } },
  color: { exterior: 'gris', paintSystem: 'STANDARD', evidence: 'creta 2022 gris bicapa' },
  lines: [
    line('Salpicadera derecha', 4900, 'Salpicadera derecha daño fuerte recuperable: $4,900'),
    line('Fascia delantera', 2400, 'Fascia delantera, lado derecho daño leve: $2,400'),
    line('faro', 700, 'Instalación de faro: $700.', 'mount'),
  ],
  conditions: [], ambiguities: [],
});
const owner = { userId: 'synthetic-owner-001', email: 'dueno@ensayo.test', tallerId: 'taller-ensayo', role: 'owner' as const };
const evaluate = {
  RAILWAY_ENVIRONMENT_NAME: 'staging',
  RAILWAY_SERVICE_NAME: 'pegazuz-backend-staging',
  CALIBRATION_INGEST_ENABLED: 'false',
  CALIBRATION_READ_ENABLED: 'true',
  CALIBRATION_READ_ACTORS: owner.email,
  PEGAZUZ_ENV: 'staging',
  CALIBRATION_INTAKE_SEMANTIC: 'evaluate',
};

describe('PEG-A001 hardening', () => {
  beforeEach(() => {
    clearSemanticInterpretationCache();
    jest.useRealTimers();
  });

  it('rechaza la prueba de otra sesión del mismo usuario', async () => {
    const model = async () => omitted();
    const issued = await prepareHumanIntake(evaluate, owner, { text, intakeSession: 'sesion-a' }, { model });
    const proof = issued.semantic?.vehicleSuggestion?.proof ?? '';
    expect(issued.intakeSession).toEqual(expect.stringMatching(/^[A-Za-z0-9_-]{43}$/));
    expect(issued.intakeSession).not.toBe('sesion-a');
    await expect(prepareHumanIntake(evaluate, owner, {
      text, intakeSession: 'sesion-b', applySuggestedVehicle: true, reviewToken: issued.reviewToken, vehicleSuggestionProof: proof,
    }, { model })).rejects.toMatchObject({ code: 'rejected' });
    const same = await prepareHumanIntake(evaluate, owner, {
      text, intakeSession: issued.intakeSession, applySuggestedVehicle: true, reviewToken: issued.reviewToken, vehicleSuggestionProof: proof,
    }, { model });
    expect(same.vehicle).toMatchObject({ make: 'Fiat', model: 'Uno', year: 2020 });
    expect(same.lines.map((item) => item.priceMxn)).toEqual([3800, 1900]);
    expect(same.totalMxn).toBe(5700);
  });

  it('caduca la prueba aunque la caché se renueve con la misma identidad', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    jest.setSystemTime(new Date('2026-12-15T12:00:00Z'));
    let calls = 0;
    const model = async () => { calls += 1; return omitted(); };
    const issued = await prepareHumanIntake(evaluate, owner, { text, intakeSession: 'sesion-caducidad' }, { model });
    const proof = issued.semantic?.vehicleSuggestion?.proof ?? '';
    jest.setSystemTime(new Date('2026-12-15T12:09:00Z'));
    await prepareHumanIntake(evaluate, owner, { text, intakeSession: 'sesion-caducidad' }, { model });
    expect(calls).toBe(1);
    jest.setSystemTime(new Date('2026-12-15T12:10:00.001Z'));
    await expect(prepareHumanIntake(evaluate, owner, {
      text, intakeSession: issued.intakeSession, applySuggestedVehicle: true, reviewToken: issued.reviewToken, vehicleSuggestionProof: proof,
    }, { model })).rejects.toMatchObject({ code: 'rejected' });
    expect(calls).toBe(2);
    const renewed = await prepareHumanIntake(evaluate, owner, { text, intakeSession: 'sesion-caducidad' }, { model });
    expect(renewed.semantic?.vehicleSuggestion?.proof).not.toBe(proof);
    expect(calls).toBe(2);
  });

  it('no acepta un importe que solo coincide como prefijo', () => {
    const source = 'Reparacion y pintura de puerta: $38000';
    expect(readGroundedExtraction({
      lines: [{ part: 'puerta', treatment: 'repair_paint', priceMxn: 3800 }],
    }, source)).toEqual([]);
    expect(readGroundedExtraction({
      lines: [{ part: 'puerta', treatment: 'repair_paint', priceMxn: 38000 }],
    }, source).map((item) => item.priceMxn)).toEqual([38000]);
  });

  it('bajo primary simulado conserva partidas, variante, tratamientos y total', async () => {
    const human = extractHumanIntake(creta, 0, '');
    const primary = { ...evaluate, CALIBRATION_INTAKE_SEMANTIC: 'primary' };
    const prepared = await prepareHumanIntake(primary, owner, {
      text: creta,
      corrections: { vehicle: { variant: 'Limited' } },
    }, { model: async () => cretaProposal() });
    expect(prepared.semantic?.applied).toBe(false);
    expect(prepared.semantic?.notes[0]).toMatch(/Se conservaron las partidas/);
    expect(prepared.vehicle.variant).toBe('Limited');
    expect(JSON.stringify(prepared.vehicle)).not.toContain('Hyundai');
    expect(prepared.lines.map((item) => [item.part, item.treatment, item.priceMxn])).toEqual(
      human.lines.map((item) => [item.part, item.treatment, item.priceMxn]),
    );
    expect(prepared.lines.some((item) => item.priceMxn === 700)).toBe(false);
    expect(prepared.totalMxn).toBe(human.totalMxn);
  });
});
