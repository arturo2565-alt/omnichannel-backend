import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import { readCalibrationCase, readCalibrationRepair } from './calibration-query';
import type { CalibrationArchive } from './calibration-query';
import { extractHumanIntake } from './intake-extract';
import {
  InternalDamageError,
  assertInternalDamageWrite,
  correctInternalDamage,
  detectInternalDamage,
  intakeInternalDamageItems,
  presentInternalDamage,
  recordInternalDamageReview,
  type InternalDamageFiles,
} from './internal-damage';

const owner: AuthenticatedUser = {
  userId: 'owner-1',
  email: 'dueno@ensayo.test',
  tallerId: '01000000-0000-4000-8000-000000000010',
  role: 'owner',
};

const openEnv: NodeJS.ProcessEnv = {
  PEGAZUZ_ENV: 'staging',
  CALIBRATION_READ_ENABLED: 'true',
  CALIBRATION_INGEST_ENABLED: 'false',
  CALIBRATION_READ_ACTORS: 'dueno@ensayo.test',
  RAILWAY_ENVIRONMENT_NAME: 'staging',
  RAILWAY_SERVICE_NAME: 'pegazuz-backend-staging',
};

class MemoryFiles implements InternalDamageFiles {
  readonly files = new Map<string, { content: string; sha: string }>();
  readonly writes: string[] = [];

  async read(path: string) {
    return this.files.get(path) ?? null;
  }

  async write(path: string, content: string, sha?: string) {
    assertInternalDamageWrite(path);
    const current = this.files.get(path);
    if (current && current.sha !== sha) throw new InternalDamageError('conflict');
    if (!current && sha) throw new InternalDamageError('conflict');
    const next = { content, sha: `git-${this.writes.length + 1}` };
    this.files.set(path, next);
    this.writes.push(path);
    return next.sha;
  }

  seed(path: string, content: string) {
    this.files.set(path, { content, sha: `seed-${path}` });
  }
}

function archiveOf(files: MemoryFiles): CalibrationArchive {
  return {
    async read(path: string) {
      return files.files.get(path)?.content ?? null;
    },
    async photo() {
      throw new Error('no photo');
    },
  };
}

function visualCase(id: string) {
  return JSON.stringify({
    schema_version: '1.0.0',
    case_id: id,
    line_items: [
      { line_id: 'L01', part: 'Fascia delantera', treatment: 'repair_paint', price_mxn: 3800, damage_severity: 'unknown', validation: 'human_confirmed' },
    ],
    photo_refs: ['IMG-000001'],
    photo_archive_status: 'archived_private',
    status: 'human_verified',
    quoted_total_mxn: 3800,
  });
}

const QUOTE = [
  'Marca: Mazda',
  'Modelo: 3',
  'Año: 2026',
  'Color exterior: Rojo',
  'Fascia delantera',
  'Reparación y pintura',
  'Daño leve',
  '$3,800',
  'Total: $3,800',
].join('\n');

describe('posibles daños internos', () => {
  it('detecta la frase humana general y la asociada a una pieza', () => {
    expect(detectInternalDamage('El vehículo tiene posibles daños internos.', ['Fascia delantera'])).toEqual([
      { scope: 'vehicle', part: null, provenance: 'human_declaration' },
    ]);
    expect(detectInternalDamage('Fascia delantera con posibles daños internos.', ['Fascia delantera'])).toEqual([
      { scope: 'part', part: 'Fascia delantera', provenance: 'human_declaration' },
    ]);
    expect(detectInternalDamage('Puerta trasera: posibles daños internos. También la puerta.', ['Puerta', 'Puerta trasera'])).toEqual([
      { scope: 'part', part: 'Puerta trasera', provenance: 'human_declaration' },
    ]);
  });

  it('no marca por severidad fuerte ni por una observación visual', () => {
    expect(detectInternalDamage('Daño fuerte. Se observa daño interno en el costado.', ['Costado'])).toEqual([]);
    const draft = extractHumanIntake(`${QUOTE}\nDaño fuerte`, 0, 'sin-foto');
    expect(draft.internalDamage).toEqual([]);
    expect(draft.lines[0]?.priceMxn).toBe(3800);
  });

  it('propone la casilla desde el texto y conserva el precio', () => {
    const draft = extractHumanIntake(`${QUOTE}\nFascia delantera con posibles daños internos.`, 0, 'sin-foto');
    expect(draft.internalDamage).toEqual([{ scope: 'part', part: 'Fascia delantera', provenance: 'human_declaration' }]);
    expect(draft.lines.map((line) => line.priceMxn)).toEqual([3800]);
    expect(draft.totalMxn).toBe(3800);
  });

  it('registra la selección manual del vehículo sin declaración previa', async () => {
    const files = new MemoryFiles();
    const original = visualCase('AF-000701');
    files.seed('data/cases/AF-000701.json', original);
    const saved = await correctInternalDamage(files, openEnv, owner, {
      subjectId: 'AF-000701',
      warningReviewed: true,
      registered: true,
    });
    expect(saved.status).toBe('recorded');
    const stored = JSON.parse(files.files.get('data/annotations/internal-damage/visual/AF-000701/index.json')!.content);
    expect(stored.items[0]).toMatchObject({
      scope: 'vehicle',
      part: null,
      registered: true,
      provenance: 'authenticated_owner',
      authorization: 'authenticated_owner',
      status: 'validated',
      current: true,
    });
    expect(stored.contract_version).toBe('internal-damage-v1');
    expect(files.files.get('data/cases/AF-000701.json')!.content).toBe(original);
    expect(JSON.stringify(stored)).not.toContain('price_mxn');
    expect(JSON.stringify(stored)).not.toContain('Sin daños internos');
  });

  it('guarda el alcance de la pieza y deja el expediente original intacto', async () => {
    const files = new MemoryFiles();
    const original = visualCase('AF-000702');
    files.seed('data/cases/AF-000702.json', original);
    const draft = extractHumanIntake(`${QUOTE}\nFascia delantera con posibles daños internos.`, 0, 'sin-foto');
    const saved = await recordInternalDamageReview(files, openEnv, owner, {
      subjectId: 'AF-000702',
      warningReviewed: true,
      items: intakeInternalDamageItems(draft.internalDamage, true, draft.lines),
    });
    expect(saved.status).toBe('recorded');
    const stored = JSON.parse(files.files.get('data/annotations/internal-damage/visual/AF-000702/index.json')!.content);
    expect(stored.items[0]).toMatchObject({
      scope: 'part',
      part: 'Fascia delantera',
      line_id: 'L01',
      registered: true,
      provenance: 'human_declaration',
      authorization: 'authorized_intake',
    });
    expect(files.files.get('data/cases/AF-000702.json')!.content).toBe(original);
    const detail = await readCalibrationCase(archiveOf(files), 'AF-000702');
    expect(detail.internalDamage).toMatchObject({
      state: 'registered',
      label: 'Posibles daños internos',
      warning: true,
      confirmedDamage: false,
    });
    expect(detail.quotedTotalMxn).toBe(3800);
  });

  it('queda en no especificado cuando no hay declaración ni selección', async () => {
    const files = new MemoryFiles();
    files.seed('data/cases/AF-000703.json', visualCase('AF-000703'));
    const absent = await recordInternalDamageReview(files, openEnv, owner, {
      subjectId: 'AF-000703',
      warningReviewed: true,
      items: [],
    });
    expect(absent).toEqual({ status: 'unspecified', annotationIds: [] });
    expect(files.writes).toEqual([]);
    expect(presentInternalDamage(null, 'AF-000703')).toEqual({
      contractVersion: 'internal-damage-v1',
      state: 'unspecified',
      label: 'No especificado',
      warning: false,
      confirmedDamage: false,
      items: [],
    });
  });

  it('permite desmarcar la advertencia sin convertirla en ausencia confirmada', async () => {
    const files = new MemoryFiles();
    const original = visualCase('AF-000704');
    files.seed('data/cases/AF-000704.json', original);
    const draft = extractHumanIntake(`${QUOTE}\nPosibles daños internos.`, 0, 'sin-foto');
    await recordInternalDamageReview(files, openEnv, owner, {
      subjectId: 'AF-000704',
      warningReviewed: true,
      items: intakeInternalDamageItems(draft.internalDamage, false, draft.lines),
    });
    const view = presentInternalDamage(files.files.get('data/annotations/internal-damage/visual/AF-000704/index.json')!.content, 'AF-000704');
    expect(view.label).toBe('No especificado');
    expect(view.warning).toBe(false);
    expect(view.confirmedDamage).toBe(false);
    expect(JSON.stringify(view)).not.toContain('Sin daños internos');
    expect(files.files.get('data/cases/AF-000704.json')!.content).toBe(original);
  });

  it('repite la misma revisión sin escribir otra vez', async () => {
    const files = new MemoryFiles();
    files.seed('data/cases/AF-000705.json', visualCase('AF-000705'));
    const request = {
      subjectId: 'AF-000705',
      warningReviewed: true as const,
      registered: true,
    };
    expect((await correctInternalDamage(files, openEnv, owner, request)).status).toBe('recorded');
    const once = files.files.get('data/annotations/internal-damage/visual/AF-000705/index.json')!.content;
    expect((await correctInternalDamage(files, openEnv, owner, request)).status).toBe('already_recorded');
    expect(files.writes).toEqual(['data/annotations/internal-damage/visual/AF-000705/index.json']);
    expect(files.files.get('data/annotations/internal-damage/visual/AF-000705/index.json')!.content).toBe(once);
  });

  it('corrige un expediente existente en la reparación sin tocar la cotización', async () => {
    const files = new MemoryFiles();
    const original = JSON.stringify({
      schema_version: '1.0.0',
      quote_id: 'RQ-000701',
      revision: 1,
      evidence: 'text_only',
      photo_status: 'not_provided',
      lines: [{ line_id: 'L01', part: 'Puerta', role: 'part', labor: null, prices: { quoted: { amount_mxn: 4500, validation: 'human_confirmed' } } }],
      quoted_total_mxn: 4500,
      status: 'human_verified',
    });
    files.seed('data/repairs/quotes/RQ-000701.json', original);
    files.seed('data/repairs/index.json', JSON.stringify({ opportunities: { llave: { quote_ids: ['RQ-000701'] } } }));
    const saved = await correctInternalDamage(files, openEnv, owner, {
      subjectId: 'RQ-000701',
      warningReviewed: true,
      registered: true,
    });
    expect(saved.status).toBe('recorded');
    expect(files.files.get('data/repairs/quotes/RQ-000701.json')!.content).toBe(original);
    const detail = await readCalibrationRepair(archiveOf(files), 'RQ-000701');
    expect(detail.revisions[0].internalDamage).toMatchObject({
      label: 'Posibles daños internos',
      warning: true,
      confirmedDamage: false,
    });
    expect(detail.revisions[0].quotedTotalMxn).toBe(4500);
  });
});
