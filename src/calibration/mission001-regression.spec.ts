/** Candidate integration tests for the real repo. All data/model responses are synthetic.
 * No process.env changes, no register endpoint, no network transport. */
import { extractHumanIntake, reviewTokenOf } from './intake-extract';
import { composeIntake } from './intake-session';
import { applySemanticReading, clearSemanticInterpretationCache, interpretSemanticProposal, semanticReadingPromotable } from './intake-semantic';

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
const proposal = () => ({
  vehicle: { declared: { make: 'Fiat', model: 'Uno', year: 2020 }, inferred: null },
  color: { exterior: 'rojo', paintSystem: null, evidence: 'Fiat Uno 2020 rojo' },
  lines: [line('Puerta trasera derecha', 3800, 'Puerta trasera derecha: $3,800'), line('Estribo lateral derecho', 1900, 'Estribo lateral derecho: $1,900')],
  conditions: [], ambiguities: [],
});
const evaluate = { CALIBRATION_INTAKE_SEMANTIC: 'evaluate' };
const actorId = 'synthetic-owner-001';
const intakeSession = 'sesion-regresion';

describe('Pegazuz Autonomous 001 – regresión del checkpoint CAL-054G', () => {
  beforeEach(() => clearSemanticInterpretationCache());

  it('no vincula un prefijo monetario a una partida aunque el total cuadre', () => {
    const p = proposal();
    const a = 'Puerta: $38000';
    const b = 'Cofre: $3800';
    p.lines = [line('Puerta', 3800, a), line('Cofre', 38000, `${a}\n${b}`)];
    const r = interpretSemanticProposal(p, `Fiat Uno 2020 rojo\n${a}\n${b}\nTotal: $41800`);
    expect(semanticReadingPromotable(r)).toBe(false);
  });

  it('no intercambia importes entre tratamientos de la misma pieza', () => {
    const p = proposal();
    p.lines = [line('faro', 3800, 'Reparación de faro: $3800'), line('faro', 1900, 'Montaje de faro: $1900', 'mount')];
    const r = interpretSemanticProposal(p, 'Fiat Uno 2020 rojo\nReparación de faro: $3800\nMontaje de faro: $1900\nTotal: $5700');
    expect(r.complete).toBe(true);
    const baseline = { ...extractHumanIntake(text, 0, ''), vehicle: { ...r.vehicle }, lines: r.lines.map(x => ({ ...x })), totalMxn: 5700 };
    expect(semanticReadingPromotable(r, baseline)).toBe(true);
    const changed = { ...r, lines: r.lines.map((x, i) => ({ ...x, treatment: r.lines[1-i].treatment })) };
    expect(semanticReadingPromotable(changed, baseline)).toBe(false);
  });

  it('no pierde la clasificación refacción vs trabajo ni la variante humana', () => {
    const r = interpretSemanticProposal(proposal(), text);
    const baseline = { ...extractHumanIntake(text, 0, ''), vehicle: { ...r.vehicle, variant: 'Way' }, lines: r.lines.map(x => ({ ...x })), totalMxn: 5700 };
    expect(semanticReadingPromotable(r, baseline)).toBe(true);
    expect(applySemanticReading(baseline, r, 0).vehicle.variant).toBe('Way');
    baseline.lines[0].charge = 'replacement_part';
    expect(semanticReadingPromotable(r, baseline)).toBe(false);
  });

  it('no cambia el total del borrador cuando el texto carece de total explícito', () => {
    const withoutTotal = text.split('\n').slice(0, -1).join('\n');
    const r = interpretSemanticProposal(proposal(), withoutTotal);
    const baseline = { ...extractHumanIntake(text, 0, ''), vehicle: { ...r.vehicle }, lines: r.lines.map(x => ({ ...x })), totalMxn: 5750 };
    expect(r.declaredTotal).toBeNull();
    expect(semanticReadingPromotable(r, baseline)).toBe(false);
  });

  it('la aplicación explícita sin intérprete disponible falla cerrada', async () => {
    const body = { text, intakeSession, applySuggestedVehicle: true, reviewToken: 'invalid', vehicleSuggestionProof: 'invalid' };
    await expect(composeIntake({}, body, { actorId, model: async () => proposal() })).rejects.toMatchObject({ code: 'rejected' });
    await expect(composeIntake(evaluate, body, { actorId })).rejects.toMatchObject({ code: 'rejected' });
    await expect(composeIntake(evaluate, body, { actorId, model: async () => { throw Error('synthetic timeout'); } })).rejects.toMatchObject({ code: 'rejected' });
  });

  it('confirma una sola vez, conserva el borrador y no registra', async () => {
    const p = proposal();
    p.lines = p.lines.slice(0,1); // El modelo omite una partida intencionadamente.
    const deps = { actorId, model: async () => p };
    const before = await composeIntake(evaluate, { text, intakeSession }, deps);
    const original = reviewTokenOf(before.draft, before.photoShas);
    const proof = before.semantic?.vehicleSuggestion?.proof;
    const session = before.intakeSession;
    expect(proof).toBeTruthy();
    expect(session).toEqual(expect.stringMatching(/^[A-Za-z0-9_-]{43}$/));
    const applied = await composeIntake(evaluate, { text, intakeSession: session, applySuggestedVehicle: true, reviewToken: original, vehicleSuggestionProof: proof }, deps);
    const final = reviewTokenOf(applied.draft, applied.photoShas);
    expect(applied.semantic?.applied).toBe(false);
    expect(applied.draft.vehicle).toMatchObject({ make: 'Fiat', model: 'Uno', year: 2020 });
    expect(applied.draft.lines).toEqual(before.draft.lines);
    expect(applied.draft.totalMxn).toBe(before.draft.totalMxn);
    expect(final).not.toBe(original);
    expect(applied.calls.github).toBe(0);
    expect(applied.calls.cloudinary).toBe(0);
    await expect(composeIntake(evaluate, { text, intakeSession: session, applySuggestedVehicle: true, vehicleSuggestionProof: proof, vehicleSuggestionReviewToken: original, reviewToken: final }, deps)).rejects.toMatchObject({ code: 'rejected' });
    await expect(composeIntake(evaluate, { text, intakeSession: session, applySuggestedVehicle: true, vehicleSuggestionProof: proof, vehicleSuggestionReviewToken: original, reviewToken: final }, { ...deps, actorId: 'other-synthetic-owner' })).rejects.toMatchObject({ code: 'rejected' });
  });
});
