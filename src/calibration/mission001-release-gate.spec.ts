/** PEG-A001 release gate. Confirmar el vehículo no registra el expediente
 * y conserva partidas, precios, tratamientos, variante y total. Datos sintéticos. */
import { prepareHumanIntake, registerHumanIntake } from './intake-session';
import { clearSemanticInterpretationCache } from './intake-semantic';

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

describe('PEG-A001 release gate — confirmación', () => {
  beforeEach(() => clearSemanticInterpretationCache());

  it('confirma el vehículo sin registrarlo ni marcarlo revisado y conserva la cotización', async () => {
    const corrections = { vehicle: { variant: 'Style' } };
    const before = await prepareHumanIntake(evaluate, owner, {
      text,
      intakeSession: 'sesion-confirmacion',
      corrections,
    }, { model });
    const proof = before.semantic?.vehicleSuggestion?.proof ?? '';
    const confirmation = {
      text,
      intakeSession: before.intakeSession,
      corrections,
      applySuggestedVehicle: true,
      reviewToken: before.reviewToken,
      vehicleSuggestionReviewToken: before.reviewToken,
      vehicleSuggestionProof: proof,
    };
    const applied = await prepareHumanIntake(evaluate, owner, confirmation, { model });
    expect(applied.disposition).not.toBe('registrado');
    expect(applied.recordId).toBeUndefined();
    expect(applied).not.toHaveProperty('intakeReviewed');
    expect(applied.vehicle).toMatchObject({ make: 'Fiat', model: 'Uno', year: 2020, variant: 'Style' });
    expect(applied.lines.map((item) => [item.part, item.treatment, item.priceMxn])).toEqual(
      before.lines.map((item) => [item.part, item.treatment, item.priceMxn]),
    );
    expect(applied.totalMxn).toBe(before.totalMxn);
    expect(applied.totalSource).toBe(before.totalSource);

    const transport = jest.fn();
    const unmarked = await registerHumanIntake(evaluate, owner, {
      text,
      corrections,
    }, { model, transport });
    expect(unmarked.disposition).toBe('requiere_correccion');
    expect(unmarked.recordId).toBeUndefined();
    expect(transport).not.toHaveBeenCalled();
    expect(unmarked.lines.map((item) => item.priceMxn)).toEqual(before.lines.map((item) => item.priceMxn));
    expect(unmarked.vehicle.variant).toBe('Style');
  });
});
