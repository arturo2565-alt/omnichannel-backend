/** PEG-A001 release gate. Sesión emitida por el servidor, de un solo uso. */
import { prepareHumanIntake } from './intake-session';
import {
  claimVehicleSuggestionSession,
  clearSemanticInterpretationCache,
  clearVehicleSuggestionSessions,
  issueVehicleSuggestionSession,
  VEHICLE_SESSION_LIMIT,
  type VehicleFieldSuggestion,
} from './intake-semantic';

const text = [
  'Fiat Uno 2020 rojo',
  'Reparación y pintura:',
  '- Puerta trasera derecha: $3,800',
  '- Estribo lateral derecho: $1,900',
  'TOTAL ESTIMADO: $5,700 MXN',
].join('\n');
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
const model = async () => ({
  vehicle: { declared: { make: 'Fiat', model: 'Uno', year: 2020 }, inferred: null },
  color: { exterior: 'rojo', paintSystem: null, evidence: 'Fiat Uno 2020 rojo' },
  lines: [],
  conditions: [],
  ambiguities: [],
});

function applyBody(issued: { intakeSession?: string; reviewToken: string; semantic: { vehicleSuggestion: { proof: string } | null } | null }) {
  return {
    text,
    intakeSession: issued.intakeSession,
    applySuggestedVehicle: true as const,
    reviewToken: issued.reviewToken,
    vehicleSuggestionReviewToken: issued.reviewToken,
    vehicleSuggestionProof: issued.semantic?.vehicleSuggestion?.proof ?? '',
  };
}

describe('PEG-A001 sesión emitida por el servidor', () => {
  beforeEach(() => clearSemanticInterpretationCache());
  afterEach(() => jest.useRealTimers());

  it('ignora la sesión inventada y solo confirma la que emitió el servidor', async () => {
    const issued = await prepareHumanIntake(evaluate, owner, { text, intakeSession: 'inventada-por-el-cliente' }, { model });
    expect(issued.intakeSession).toEqual(expect.stringMatching(/^[A-Za-z0-9_-]{43}$/));
    expect(issued.intakeSession).not.toBe('inventada-por-el-cliente');
    await expect(prepareHumanIntake(evaluate, owner, {
      ...applyBody(issued),
      intakeSession: 'inventada-por-el-cliente',
    }, { model })).rejects.toMatchObject({ code: 'rejected' });
    const applied = await prepareHumanIntake(evaluate, owner, applyBody(issued), { model });
    expect(applied.vehicle).toMatchObject({ make: 'Fiat', model: 'Uno', year: 2020 });
    expect(applied.lines.map((item) => [item.part, item.treatment, item.priceMxn])).toEqual([
      ['Puerta trasera derecha', 'repair_paint', 3800],
      ['Estribo lateral derecho', 'repair_paint', 1900],
    ]);
    expect(applied.totalMxn).toBe(5700);
    expect(applied.disposition).not.toBe('registrado');
    expect(applied.recordId).toBeUndefined();
  });

  it('consume la prueba una sola vez y permite preparar de nuevo si la respuesta se pierde', async () => {
    const issued = await prepareHumanIntake(evaluate, owner, { text }, { model });
    const first = await prepareHumanIntake(evaluate, owner, applyBody(issued), { model });
    expect(first.vehicle.make).toBe('Fiat');
    await expect(prepareHumanIntake(evaluate, owner, applyBody(issued), { model })).rejects.toMatchObject({ code: 'rejected' });
    const again = await prepareHumanIntake(evaluate, owner, { text }, { model });
    expect(again.intakeSession).not.toBe(issued.intakeSession);
    const recovered = await prepareHumanIntake(evaluate, owner, applyBody(again), { model });
    expect(recovered.lines.map((item) => item.priceMxn)).toEqual([3800, 1900]);
    expect(recovered.totalMxn).toBe(5700);
    expect(recovered.disposition).not.toBe('registrado');
  });

  it('deja pasar una sola confirmación cuando dos solicitudes llegan juntas', async () => {
    const issued = await prepareHumanIntake(evaluate, owner, { text }, { model });
    const [left, right] = await Promise.allSettled([
      prepareHumanIntake(evaluate, owner, applyBody(issued), { model }),
      prepareHumanIntake(evaluate, owner, applyBody(issued), { model }),
    ]);
    const outcomes = [left, right];
    expect(outcomes.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter((item) => item.status === 'rejected')).toHaveLength(1);
    const winner = outcomes.find((item) => item.status === 'fulfilled');
    if (winner?.status === 'fulfilled') {
      expect(winner.value.lines.map((item) => item.priceMxn)).toEqual([3800, 1900]);
      expect(winner.value.totalMxn).toBe(5700);
      expect(winner.value.vehicle).toMatchObject({ make: 'Fiat', model: 'Uno', year: 2020 });
      expect(winner.value.disposition).not.toBe('registrado');
    }
  });

  it('rechaza otro usuario y un token distinto sin consumir la sesión', async () => {
    const issued = await prepareHumanIntake(evaluate, owner, { text }, { model });
    await expect(prepareHumanIntake(evaluate, { ...owner, userId: 'synthetic-owner-002' }, applyBody(issued), { model })).rejects.toMatchObject({ code: 'rejected' });
    await expect(prepareHumanIntake(evaluate, owner, {
      ...applyBody(issued),
      reviewToken: 'token-ajeno',
      vehicleSuggestionReviewToken: 'token-ajeno',
    }, { model })).rejects.toMatchObject({ code: 'rejected' });
    const applied = await prepareHumanIntake(evaluate, owner, applyBody(issued), { model });
    expect(applied.vehicle.make).toBe('Fiat');
    expect(applied.totalMxn).toBe(5700);
  });

  it('rechaza la prueba vencida y la que sobrevive a un reinicio del proceso', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    jest.setSystemTime(new Date('2026-12-15T12:00:00Z'));
    const issued = await prepareHumanIntake(evaluate, owner, { text }, { model });
    jest.setSystemTime(new Date('2026-12-15T12:10:00.001Z'));
    await expect(prepareHumanIntake(evaluate, owner, applyBody(issued), { model })).rejects.toMatchObject({ code: 'rejected' });
    jest.useRealTimers();
    clearSemanticInterpretationCache();
    const fresh = await prepareHumanIntake(evaluate, owner, { text }, { model });
    clearVehicleSuggestionSessions();
    await expect(prepareHumanIntake(evaluate, owner, applyBody(fresh), { model })).rejects.toMatchObject({ code: 'rejected' });
  });

  it('elimina sesiones vencidas y rechaza una emisión cuando el mapa está lleno', () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    const now = Date.parse('2026-12-15T12:00:00Z');
    jest.setSystemTime(now);
    const suggestion: VehicleFieldSuggestion = {
      make: 'Fiat', model: 'Uno', year: 2020, provenance: 'human_declaration', contradictions: [], proof: '',
    };
    const first = issueVehicleSuggestionSession(suggestion, { actorId: owner.userId, text, reviewToken: 'token-a', now });
    expect(first).not.toBeNull();
    jest.setSystemTime(now + 10 * 60 * 1000 + 1);
    const second = issueVehicleSuggestionSession(suggestion, { actorId: owner.userId, text, reviewToken: 'token-b' });
    expect(second?.sessionId).not.toBe(first?.sessionId);
    expect(claimVehicleSuggestionSession({
      actorId: owner.userId,
      sessionId: first?.sessionId ?? '',
      text,
      reviewToken: 'token-a',
      proof: first?.suggestion.proof ?? '',
    })).toBeNull();
    clearVehicleSuggestionSessions();
    for (let index = 0; index < VEHICLE_SESSION_LIMIT; index += 1) {
      const issued = issueVehicleSuggestionSession(suggestion, {
        actorId: owner.userId,
        text,
        reviewToken: `token-${index}`,
        now: now + index,
      });
      expect(issued).not.toBeNull();
    }
    expect(issueVehicleSuggestionSession(suggestion, {
      actorId: owner.userId,
      text,
      reviewToken: 'token-extra',
      now: now + VEHICLE_SESSION_LIMIT,
    })).toBeNull();
    jest.useRealTimers();
  });
});
