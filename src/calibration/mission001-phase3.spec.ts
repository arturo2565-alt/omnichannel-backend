/** Certificación PEG-A001, fase 3. No forma parte del parche candidato.
 * Datos sintéticos, modelo simulado y transporte que falla si alguien lo llama.
 * El modo primary existe solo como argumento en memoria; no escribe flags. */
import { extractHumanIntake, reviewTokenOf } from './intake-extract';
import { parseBody } from './intake.module';
import { composeIntake, prepareHumanIntake, registerHumanIntake } from './intake-session';
import { clearSemanticInterpretationCache } from './intake-semantic';

const text = [
  'Fiat Uno 2020 rojo',
  'Reparación y pintura:',
  '- Puerta trasera derecha: $3,800',
  '- Estribo lateral derecho: $1,900',
  'TOTAL ESTIMADO: $5,700 MXN',
].join('\n');
const line = (part: string, priceMxn: number, evidence: string, treatment = 'repair_paint', charge = 'work') => ({
  part, scope: null, treatment, charge, severity: null, viability: null, priceMxn, customerSupplied: false, evidence,
});
const omitted = () => ({
  vehicle: { declared: { make: 'Fiat', model: 'Uno', year: 2020 }, inferred: null },
  color: { exterior: 'rojo', paintSystem: null, evidence: 'Fiat Uno 2020 rojo' },
  lines: [line('Puerta trasera derecha', 3800, 'Puerta trasera derecha: $3,800')],
  conditions: [], ambiguities: [],
});
const complete = () => ({
  ...omitted(),
  lines: [
    line('Puerta trasera derecha', 3800, 'Puerta trasera derecha: $3,800'),
    line('Estribo lateral derecho', 1900, 'Estribo lateral derecho: $1,900'),
  ],
});
const owner = { userId: 'synthetic-owner-001', email: 'dueno@ensayo.test', tallerId: 'taller-ensayo', role: 'owner' as const };
const intakeSession = 'sesion-fase3';
const evaluate = {
  RAILWAY_ENVIRONMENT_NAME: 'staging',
  RAILWAY_SERVICE_NAME: 'pegazuz-backend-staging',
  CALIBRATION_INGEST_ENABLED: 'false',
  CALIBRATION_READ_ENABLED: 'true',
  CALIBRATION_READ_ACTORS: owner.email,
  PEGAZUZ_ENV: 'staging',
  CALIBRATION_INTAKE_SEMANTIC: 'evaluate',
};

describe('PEG-A001 fase 3 — cotización sintética y confirmación de vehículo', () => {
  beforeEach(() => {
    clearSemanticInterpretationCache();
    jest.useRealTimers();
  });

  it('conserva precios, partidas, tratamientos, total, variante humana y el token final', async () => {
    const corrections = {
      vehicle: { variant: 'Style' },
      lines: [
        { part: 'Puerta trasera derecha', treatment: 'repair_paint', priceMxn: 4000 },
        { part: 'Estribo lateral derecho', treatment: 'mount', priceMxn: 1900 },
      ],
      totalMxn: 5900,
    };
    let calls = 0;
    const model = async () => { calls += 1; return omitted(); };
    const before = await prepareHumanIntake(evaluate, owner, { text, intakeSession, corrections }, { model });
    const proof = before.semantic?.vehicleSuggestion?.proof ?? '';
    const session = before.intakeSession;
    const applied = await prepareHumanIntake(evaluate, owner, {
      text,
      intakeSession: session,
      corrections,
      applySuggestedVehicle: true,
      reviewToken: before.reviewToken,
      vehicleSuggestionProof: proof,
    }, { model });
    expect(calls).toBe(1);
    expect(applied.vehicle).toMatchObject({ make: 'Fiat', model: 'Uno', year: 2020, variant: 'Style' });
    expect(applied.lines.map((item) => [item.part, item.treatment, item.priceMxn])).toEqual([
      ['Puerta trasera derecha', 'repair_paint', 4000],
      ['Estribo lateral derecho', 'mount', 1900],
    ]);
    expect(applied.totalMxn).toBe(5900);
    expect(applied.reviewToken).not.toBe(before.reviewToken);
    expect(applied.semantic?.applied).toBe(false);
    const writes: string[] = [];
    const transport = async () => { writes.push('network'); throw new Error('network forbidden'); };
    const confirmed = {
      ...corrections,
      vehicle: { make: 'Fiat', model: 'Uno', year: 2020, variant: 'Style' },
    };
    const rejectedRegister = await registerHumanIntake(evaluate, owner, {
      text, corrections: confirmed, intakeReviewed: true, reviewToken: before.reviewToken,
    }, { model, transport });
    expect(rejectedRegister.disposition).toBe('requiere_correccion');
    const acceptedReview = await registerHumanIntake(evaluate, owner, {
      text, corrections: confirmed, intakeReviewed: true, reviewToken: applied.reviewToken,
    }, { model, transport });
    expect(acceptedReview.disposition).toBe('error_recuperable');
    expect(acceptedReview.recordId).toBeUndefined();
    expect(acceptedReview.lines.map((item) => item.priceMxn)).toEqual([4000, 1900]);
    expect(writes).toEqual([]);
  });

  it('acepta el token de revisión nuevo en el límite HTTP y sigue rechazando claves ajenas', () => {
    expect(parseBody({
      text, intakeSession, applySuggestedVehicle: true, reviewToken: 'final', vehicleSuggestionReviewToken: 'original', vehicleSuggestionProof: 'proof',
    })).toMatchObject({ intakeSession, vehicleSuggestionReviewToken: 'original' });
    expect(() => parseBody({ text, primary: true })).toThrow(expect.objectContaining({ code: 'rejected' }));
  });

  it('dos confirmaciones concurrentes no mezclan partidas; una prueba ajena falla sola', async () => {
    let calls = 0;
    const model = async () => { calls += 1; return omitted(); };
    const before = await prepareHumanIntake(evaluate, owner, { text, intakeSession }, { model });
    const proof = before.semantic?.vehicleSuggestion?.proof ?? '';
    const session = before.intakeSession;
    const valid = prepareHumanIntake(evaluate, owner, {
      text, intakeSession: session, applySuggestedVehicle: true, reviewToken: before.reviewToken, vehicleSuggestionProof: proof,
    }, { model });
    const invalid = prepareHumanIntake(evaluate, owner, {
      text, intakeSession: session, applySuggestedVehicle: true, reviewToken: before.reviewToken, vehicleSuggestionProof: 'prueba-caducada',
    }, { model });
    const [ok, bad] = await Promise.allSettled([valid, invalid]);
    expect(ok.status).toBe('fulfilled');
    if (ok.status === 'fulfilled') {
      expect(ok.value.lines.map((item) => item.priceMxn)).toEqual([3800, 1900]);
      expect(ok.value.totalMxn).toBe(5700);
      expect(ok.value.vehicle).toMatchObject({ make: 'Fiat', model: 'Uno', year: 2020 });
    }
    expect(bad.status).toBe('rejected');
    expect(calls).toBe(1);
  });

  it('la prueba caduca aunque el modelo repita la identidad y renueve la caché', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    jest.setSystemTime(new Date('2026-12-15T12:00:00Z'));
    let calls = 0;
    const model = async () => { calls += 1; return omitted(); };
    const first = await prepareHumanIntake(evaluate, owner, { text, intakeSession }, { model });
    const proof = first.semantic?.vehicleSuggestion?.proof ?? '';
    jest.setSystemTime(new Date('2026-12-15T12:09:00Z'));
    const warm = await prepareHumanIntake(evaluate, owner, {
      text, intakeSession: first.intakeSession, applySuggestedVehicle: true, reviewToken: first.reviewToken, vehicleSuggestionProof: proof,
    }, { model });
    expect(calls).toBe(1);
    expect(warm.vehicle.make).toBe('Fiat');
    expect(warm.lines.map((item) => item.priceMxn)).toEqual([3800, 1900]);
    jest.setSystemTime(new Date('2026-12-15T12:10:00.001Z'));
    await expect(prepareHumanIntake(evaluate, owner, {
      text, intakeSession: first.intakeSession, applySuggestedVehicle: true, reviewToken: first.reviewToken, vehicleSuggestionProof: proof,
    }, { model })).rejects.toMatchObject({ code: 'rejected' });
    expect(calls).toBe(2);
    const renewed = await prepareHumanIntake(evaluate, owner, { text, intakeSession }, { model });
    expect(renewed.semantic?.vehicleSuggestion?.proof).not.toBe(proof);
    const again = await prepareHumanIntake(evaluate, owner, {
      text, intakeSession: renewed.intakeSession, applySuggestedVehicle: true, reviewToken: renewed.reviewToken, vehicleSuggestionProof: renewed.semantic?.vehicleSuggestion?.proof,
    }, { model });
    expect(again.vehicle.make).toBe('Fiat');
    expect(again.totalMxn).toBe(5700);
    expect(calls).toBe(2);
  });

  it('la prueba queda ligada a la sesión que la recibió', async () => {
    const model = async () => omitted();
    const sessionA = await prepareHumanIntake(evaluate, owner, { text, intakeSession: 'sesion-a' }, { model });
    const proof = sessionA.semantic?.vehicleSuggestion?.proof ?? '';
    await expect(prepareHumanIntake(evaluate, owner, {
      text, intakeSession: 'sesion-b', applySuggestedVehicle: true, reviewToken: sessionA.reviewToken, vehicleSuggestionProof: proof,
    }, { model })).rejects.toMatchObject({ code: 'rejected' });
    expect(sessionA.intakeSession).not.toBe('sesion-a');
    const same = await prepareHumanIntake(evaluate, { ...owner }, {
      text, intakeSession: sessionA.intakeSession, applySuggestedVehicle: true, reviewToken: sessionA.reviewToken, vehicleSuggestionProof: proof,
    }, { model });
    expect(same.vehicle).toMatchObject({ make: 'Fiat', model: 'Uno', year: 2020 });
    expect(same.lines.map((item) => [item.part, item.treatment, item.priceMxn])).toEqual(
      sessionA.lines.map((item) => [item.part, item.treatment, item.priceMxn]),
    );
    expect(same.totalMxn).toBe(sessionA.totalMxn);
    await expect(prepareHumanIntake(evaluate, { ...owner, userId: 'synthetic-owner-002' }, {
      text, intakeSession: sessionA.intakeSession, applySuggestedVehicle: true, reviewToken: sessionA.reviewToken, vehicleSuggestionProof: proof,
    }, { model })).rejects.toMatchObject({ code: 'rejected' });
  });

  it('en primary simulado la confirmación explícita no reemplaza partidas ni variante', async () => {
    const corrections = { vehicle: { variant: 'Style' } };
    const primary = { ...evaluate, CALIBRATION_INTAKE_SEMANTIC: 'primary' };
    const before = await prepareHumanIntake(evaluate, owner, { text, intakeSession, corrections }, { model: async () => complete() });
    expect(before.semantic?.applied).toBe(false);
    expect(before.vehicle).toMatchObject({ make: null, variant: 'Style' });
    const confirmed = await prepareHumanIntake(primary, owner, {
      text, intakeSession: before.intakeSession, corrections, applySuggestedVehicle: true, reviewToken: before.reviewToken,
      vehicleSuggestionProof: before.semantic?.vehicleSuggestion?.proof,
    }, { model: async () => complete() });
    expect(confirmed.semantic?.applied).toBe(false);
    expect(confirmed.vehicle).toMatchObject({ make: 'Fiat', model: 'Uno', year: 2020, variant: 'Style' });
    expect(confirmed.lines.map((item) => [item.part, item.priceMxn])).toEqual(before.lines.map((item) => [item.part, item.priceMxn]));
    expect(confirmed.totalMxn).toBe(before.totalMxn);
    const unsolicited = await composeIntake(primary, { text, corrections }, { actorId: owner.userId, model: async () => complete() });
    expect(unsolicited.semantic?.applied).toBe(false);
    expect(unsolicited.draft.vehicle).toMatchObject({ make: 'Fiat', model: 'Uno', year: 2020, variant: 'Style' });
    expect(unsolicited.draft.lines.map((item) => [item.part, item.treatment, item.priceMxn])).toEqual(
      before.lines.map((item) => [item.part, item.treatment, item.priceMxn]),
    );
    expect(unsolicited.draft.totalMxn).toBe(before.totalMxn);
    expect(unsolicited.calls.github).toBe(0);
    expect(unsolicited.calls.cloudinary).toBe(0);
  });

  it('esta cotización sin tratamiento no fabrica una partida de $3,800', () => {
    const prefixed = ['Seat Ibiza 2016 azul', 'Puerta: $38000', 'Cofre: $3800', 'Total: $41800'].join('\n');
    const draft = extractHumanIntake(prefixed, 0, '');
    expect(draft.lines).toEqual([]);
    expect(draft.totalMxn).toBe(41800);
    expect(reviewTokenOf(draft, [])).toEqual(expect.any(String));
  });
});
