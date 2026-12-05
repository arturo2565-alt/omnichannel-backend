import { generateKeyPairSync } from 'node:crypto';
import {
  CALIBRATION_DIAGNOSTIC_ENVIRONMENT_ID,
  CALIBRATION_DIAGNOSTIC_PROJECT_ID,
  CALIBRATION_DIAGNOSTIC_SERVICE_ID,
} from './calibration-diagnose';
import { classifyPaintScope } from './paint-scope';
import { applyBodyworkLight, previewBodyworkLight, type BodyworkCandidate } from './paint-scope-backfill';
import { confirmPaintScope, importPaintScope, presentPaintScope, rejectPaintScopeClient, type PaintScopeFiles } from './paint-scope-annotation';
import { prepareHumanIntake, registerHumanIntake } from './intake-session';
import { memoryGithub } from '../../test/calibration-memory-github';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const owner = { userId: 'owner-1', email: 'dueno@ensayo.test', tallerId: 'taller-1', role: 'owner' as const };

function stagingEnv(): NodeJS.ProcessEnv {
  return {
    RAILWAY_ENVIRONMENT_NAME: 'staging',
    RAILWAY_SERVICE_NAME: 'pegazuz-backend-staging',
    RAILWAY_PROJECT_ID: CALIBRATION_DIAGNOSTIC_PROJECT_ID,
    RAILWAY_ENVIRONMENT_ID: CALIBRATION_DIAGNOSTIC_ENVIRONMENT_ID,
    RAILWAY_SERVICE_ID: CALIBRATION_DIAGNOSTIC_SERVICE_ID,
    CALIBRATION_INGEST_ENABLED: 'false',
    DB_SYNCHRONIZE: 'false',
    CALIBRATION_READ_ENABLED: 'true',
    CALIBRATION_READ_ACTORS: 'dueno@ensayo.test',
    CALIBRATION_GITHUB_APP_ID: '12345',
    CALIBRATION_GITHUB_INSTALLATION_ID: '67890',
    CALIBRATION_GITHUB_APP_PRIVATE_KEY: pem,
    PEGAZUZ_ENV: 'staging',
  };
}

function memoryFiles(): PaintScopeFiles & { files: Map<string, string> } {
  const files = new Map<string, string>();
  return {
    files,
    async read(path) {
      const text = files.get(path);
      return text == null ? null : { content: text, sha: 'sha' };
    },
    async write(path, content) {
      files.set(path, content);
      return 'sha-next';
    },
  };
}

const COROLLA = [
  'Toyota Corolla Híbrido 2020 azul',
  'Baño de pintura exterior',
  'Total: $35,000',
].join('\n');

const HISTORICAL = `${JSON.stringify({
  quote_id: 'CQ-000009',
  revision: 1,
  service: 'bath_with_bodywork',
  work_scope: ['bodywork'],
  prices: { quoted: { amount_mxn: 35000, validation: 'human_confirmed' } },
}, null, 2)}\n`;

describe('CAL-039 alcance de pintura integral', () => {
  it('clasifica las tres categorías y deja sin inventar lo que no está dicho', () => {
    expect(classifyPaintScope('Baño de pintura exterior')).toMatchObject({
      mode: 'same_color', coverage: 'exterior', category: 'exterior_repaint', provenance: 'human_declaration',
    });
    expect(classifyPaintScope('Repintado completo exterior')).toMatchObject({ category: 'exterior_repaint' });
    expect(classifyPaintScope('Baño de pintura con interiores')).toMatchObject({
      mode: 'same_color', coverage: 'exterior_and_interiors', category: 'exterior_with_interiors',
    });
    expect(classifyPaintScope('Repintado exterior e interiores')).toMatchObject({ category: 'exterior_with_interiors' });
    expect(classifyPaintScope('Cambio de color blanco a negro, exterior e interiores')).toMatchObject({
      mode: 'color_change', coverage: 'exterior_and_interiors', category: 'color_change_full',
    });
    expect(classifyPaintScope('Cambio de blanco a negro, solo exterior')).toMatchObject({
      mode: 'color_change', coverage: 'exterior', category: null, provenance: 'human_declaration',
    });
    expect(classifyPaintScope('Baño de pintura')).toMatchObject({
      mode: 'unknown', coverage: 'unknown', category: null, provenance: 'insufficient_evidence',
    });
    expect(classifyPaintScope('Baño exterior con hojalatería incluida')).toMatchObject({
      category: 'exterior_repaint', bodywork: 'included', bodyworkIntensity: 'unknown',
    });
    expect(classifyPaintScope('Baño exterior con hojalatería ligera')).toMatchObject({
      category: 'exterior_repaint', bodywork: 'included', bodyworkIntensity: 'light',
    });
    expect(classifyPaintScope('Repintado exterior incluyendo hojalatería ligera')).toMatchObject({
      category: 'exterior_repaint', bodyworkIntensity: 'light',
    });
    expect(classifyPaintScope('Baño de pintura con hojalatería media')).toMatchObject({
      category: null, coverage: 'unknown', bodywork: 'included', bodyworkIntensity: 'moderate',
    });
    expect(classifyPaintScope('Cambio de color con hojalatería mayor')).toMatchObject({
      mode: 'color_change', coverage: 'unknown', category: null, bodywork: 'included', bodyworkIntensity: 'major',
    });
    expect(classifyPaintScope('Baño exterior sin hojalatería')).toMatchObject({
      category: 'exterior_repaint', bodywork: 'not_included', bodyworkIntensity: 'unknown',
    });
    expect(classifyPaintScope('Baño exterior $31,000')).toMatchObject({ bodyworkIntensity: 'unknown' });
    expect(classifyPaintScope('Baño exterior $80,000')).toMatchObject({ bodyworkIntensity: 'unknown' });
    expect(classifyPaintScope('Baño de pintura exterior e interiores, sin vano motor')).toMatchObject({
      category: 'exterior_with_interiors',
    });
    expect(classifyPaintScope('Pintura del vano motor $35,000')).toMatchObject({ category: null, coverage: 'unknown' });
    expect(classifyPaintScope('Pintura de tapicería y tablero')).toMatchObject({ category: null, coverage: 'unknown' });
    expect(classifyPaintScope('Cambio de blanco a negro')).toMatchObject({
      mode: 'color_change', coverage: 'unknown', category: null,
    });
  });

  it('versiona la corrección y no reescribe una cotización histórica', async () => {
    const files = memoryFiles();
    files.files.set('data/commercial/quotes/CQ-000009.json', HISTORICAL);
    const first = await importPaintScope(files, 'CQ-000001', classifyPaintScope('Baño de pintura exterior'));
    expect(first.status).toBe('recorded');
    expect((await importPaintScope(files, 'CQ-000001', classifyPaintScope('Baño de pintura exterior'))).status).toBe('already_recorded');
    const corrected = await confirmPaintScope(files, stagingEnv(), owner, {
      subjectId: 'CQ-000001',
      mode: 'same_color',
      coverage: 'exterior_and_interiors',
      bodywork: 'unknown',
      bodyworkIntensity: 'unknown',
      scopeReviewed: true,
    });
    expect(corrected).toMatchObject({ category: 'exterior_with_interiors', provenance: 'authenticated_owner', historyCount: 2 });
    const stored = files.files.get('data/annotations/paint-scope/commercial/CQ-000001/index.json') ?? '';
    expect(stored).toContain('"supersedes": "PS-000001"');
    expect(stored).toContain('"annotation_id": "PS-000001"');
    expect(files.files.get('data/commercial/quotes/CQ-000009.json')).toBe(HISTORICAL);
    expect(stored).not.toContain('35000');
    expect(() => rejectPaintScopeClient({
      subjectId: 'CQ-000001',
      mode: 'same_color',
      coverage: 'exterior',
      bodywork: 'unknown',
      scopeReviewed: true,
      price: 35000,
    }, new Set(['subjectId', 'mode', 'coverage', 'bodywork', 'scopeReviewed']))).toThrow(expect.objectContaining({ code: 'rejected' }));
  });

  it('prepara el Corolla como repintado exterior y conserva el contrato CQ', async () => {
    const env = stagingEnv();
    const prepared = await prepareHumanIntake(env, owner, { text: COROLLA });
    expect(prepared.disposition).toBe('listo_para_revisar');
    expect(prepared.channel).toBe('cq');
    expect(prepared.vehicle).toMatchObject({ make: 'Toyota', model: 'Corolla Híbrido', year: 2020 });
    expect(prepared.colors).toMatchObject({ exterior: 'azul', exteriorSource: 'human_declaration' });
    expect(prepared.service).toBe('exterior_bath');
    expect(prepared.totalMxn).toBe(35000);
    expect(prepared.paintScope).toMatchObject({
      category: 'exterior_repaint', mode: 'same_color', coverage: 'exterior', provenance: 'human_declaration',
    });
    const github = memoryGithub();
    github.files.set('data/commercial/quotes/CQ-000009.json', { sha: 'historical', text: HISTORICAL });
    const transport: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (method === 'POST' && url.includes('/access_tokens')) {
        return { ok: true, status: 201, json: async () => ({ token: 'ghs_installation_token_one', expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: { contents: 'write', metadata: 'read' }, repository_selection: 'selected' }) } as Response;
      }
      if (method === 'GET' && url.includes('/installation/repositories')) {
        return { ok: true, status: 200, json: async () => ({ total_count: 1, repositories: [{ full_name: 'arturo2565-alt/pegazuz-calibration-data' }] }) } as Response;
      }
      return github.transport(input, init);
    };
    const saved = await registerHumanIntake(env, owner, {
      text: COROLLA,
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport, clock: () => '2026-12-04T19:00:00.000Z' });
    expect(saved.disposition).toBe('registrado');
    expect(saved.recordId).not.toBe('CQ-000009');
    const quote = github.files.get(`data/commercial/quotes/${saved.recordId}.json`)?.text ?? '';
    expect(quote).toContain('"service": "exterior_bath"');
    expect(quote).toContain('"amount_mxn": 35000');
    expect(quote).not.toContain('exterior_repaint');
    expect(quote).not.toContain('paint-scope');
    const note = github.files.get(`data/annotations/paint-scope/commercial/${saved.recordId}/index.json`)?.text ?? '';
    expect(note).toContain('"category": "exterior_repaint"');
    expect(note).toContain('"provenance": "human_declaration"');
    expect(github.files.get('data/commercial/quotes/CQ-000009.json')?.text).toBe(HISTORICAL);
    const again = await registerHumanIntake(env, owner, {
      text: COROLLA,
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport, clock: () => '2026-12-04T19:00:00.000Z' });
    expect(again.disposition).toBe('ya_existe');
    expect(again.recordId).toBe(saved.recordId);
    const reread = github.files.get(`data/annotations/paint-scope/commercial/${saved.recordId}/index.json`)?.text ?? '';
    expect(reread.match(/"current": true/g)).toHaveLength(1);
  });

  it('registra el Sentra como repintado exterior con hojalatería ligera y no toca el CQ histórico', async () => {
    const text = [
      'Nissan Sentra SR 2015',
      'Baño exterior con hojalatería ligera',
      'Total: $31,000',
    ].join('\n');
    const prepared = await prepareHumanIntake(stagingEnv(), owner, { text });
    expect(prepared.disposition).toBe('listo_para_revisar');
    expect(prepared.vehicle).toMatchObject({ make: 'Nissan', model: 'Sentra SR', year: 2015 });
    expect(prepared.service).toBe('bath_with_bodywork');
    expect(prepared.totalMxn).toBe(31000);
    expect(prepared.paintScope).toMatchObject({
      category: 'exterior_repaint', bodywork: 'included', bodyworkIntensity: 'light', provenance: 'human_declaration',
    });
    const historical = `${JSON.stringify({
      quote_id: 'CQ-000008',
      service: 'bath_with_bodywork',
      work_scope: ['bodywork'],
      prices: { quoted: { amount_mxn: 31000, validation: 'human_confirmed' } },
    })}\n`;
    const colorNote = '{"contract_version":"color-v1","exteriorColor":"gris"}\n';
    const github = memoryGithub();
    github.files.set('data/commercial/quotes/CQ-000008.json', { sha: 'sentra', text: historical });
    github.files.set('data/annotations/color/commercial/CQ-000008/index.json', { sha: 'color', text: colorNote });
    const saved = await registerHumanIntake(stagingEnv(), owner, {
      text,
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport: granted(github), clock: () => '2026-12-04T19:00:00.000Z' });
    expect(saved.disposition).toBe('registrado');
    expect(saved.recordId).not.toBe('CQ-000008');
    const quote = github.files.get(`data/commercial/quotes/${saved.recordId}.json`)?.text ?? '';
    expect(quote).toContain('"amount_mxn": 31000');
    expect(quote).toContain('"service": "bath_with_bodywork"');
    expect(quote).not.toContain('bodywork_intensity');
    const note = github.files.get(`data/annotations/paint-scope/commercial/${saved.recordId}/index.json`)?.text ?? '';
    expect(note).toContain('"bodywork_intensity": "light"');
    expect(note).toContain('"category": "exterior_repaint"');
    expect(github.files.get('data/commercial/quotes/CQ-000008.json')?.text).toBe(historical);
    expect(github.files.get('data/annotations/color/commercial/CQ-000008/index.json')?.text).toBe(colorNote);
  });

  it('lee una anotación anterior sin intensidad y la corrección conserva el historial', async () => {
    const legacy = `${JSON.stringify({
      schema_version: '1.0.0',
      contract_version: 'paint-scope-v1',
      subject_id: 'CQ-000008',
      items: [{
        annotation_id: 'PS-000001',
        contract_version: 'paint-scope-v1',
        mode: 'same_color',
        coverage: 'exterior',
        bodywork: 'included',
        category: 'exterior_repaint',
        provenance: 'human_declaration',
        authorization: null,
        actor_key: null,
        current: true,
        supersedes: null,
      }],
    })}\n`;
    expect(presentPaintScope(legacy, 'CQ-000008')).toMatchObject({
      category: 'exterior_repaint', bodyworkIntensity: 'unknown', provenance: 'human_declaration',
    });
    const files = memoryFiles();
    files.files.set('data/annotations/paint-scope/commercial/CQ-000008/index.json', legacy);
    const quote = '{"quote_id":"CQ-000008","prices":{"quoted":{"amount_mxn":31000}}}\n';
    files.files.set('data/commercial/quotes/CQ-000008.json', quote);
    const unchanged = await confirmPaintScope(files, stagingEnv(), owner, {
      subjectId: 'CQ-000008',
      mode: 'same_color',
      coverage: 'exterior',
      bodywork: 'included',
      bodyworkIntensity: 'unknown',
      scopeReviewed: true,
    });
    expect(unchanged.historyCount).toBe(2);
    expect(unchanged.provenance).toBe('authenticated_owner');
    const again = await confirmPaintScope(files, stagingEnv(), owner, {
      subjectId: 'CQ-000008',
      mode: 'same_color',
      coverage: 'exterior',
      bodywork: 'included',
      bodyworkIntensity: 'unknown',
      scopeReviewed: true,
    });
    expect(again.historyCount).toBe(2);
    expect(files.files.get('data/commercial/quotes/CQ-000008.json')).toBe(quote);
  });

  it('previsualiza la hojalatería ligera y solo escribe con autorización del propietario', async () => {
    const sentra = candidate('CQ-000008', 'Nissan Sentra SR 2015', 'bath_with_bodywork', ['bodywork'], 31000, 'Baño exterior');
    const plain = candidate('CQ-000002', 'Toyota Corolla', 'exterior_bath', [], 35000, 'Baño de pintura exterior');
    const major = candidate('CQ-000003', 'Honda Civic', 'bath_with_bodywork', ['bodywork'], 47000, 'Hojalatería mayor');
    const contradiction = candidate('CQ-000004', 'Mazda 3', 'bath_with_bodywork', ['bodywork'], 28000, 'Baño exterior', {
      mode: 'same_color', coverage: 'exterior', bodywork: 'not_included', bodyworkIntensity: 'unknown', provenance: 'human_declaration',
    });
    const priced = candidate('CQ-000005', 'Volkswagen Jetta', 'bath_with_bodywork', ['bodywork'], 80000, 'Baño exterior');
    const rows = previewBodyworkLight([sentra, plain, major, contradiction, priced]);
    expect(rows.find((row) => row.subjectId === 'CQ-000008')).toMatchObject({ decision: 'apply', quotedMxn: 31000 });
    expect(rows.find((row) => row.subjectId === 'CQ-000002')).toMatchObject({ decision: 'exclude' });
    expect(rows.find((row) => row.subjectId === 'CQ-000003')).toMatchObject({ decision: 'review' });
    expect(rows.find((row) => row.subjectId === 'CQ-000004')).toMatchObject({ decision: 'review' });
    expect(rows.find((row) => row.subjectId === 'CQ-000005')).toMatchObject({ decision: 'apply', quotedMxn: 80000 });
    const files = memoryFiles();
    const quote = '{"quote_id":"CQ-000008","prices":{"quoted":{"amount_mxn":31000}}}\n';
    files.files.set('data/commercial/quotes/CQ-000008.json', quote);
    await expect(applyBodyworkLight(files, stagingEnv(), owner, {
      candidates: [sentra],
      subjectIds: ['CQ-000008'],
      declarationReviewed: false,
    } as never)).rejects.toMatchObject({ code: 'rejected' });
    expect(files.files.has('data/annotations/paint-scope/commercial/CQ-000008/index.json')).toBe(false);
    await expect(applyBodyworkLight(files, stagingEnv(), { ...owner, role: 'agent' }, {
      candidates: [sentra],
      subjectIds: ['CQ-000008'],
      declarationReviewed: true,
    })).rejects.toMatchObject({ code: 'forbidden' });
    const applied = await applyBodyworkLight(files, stagingEnv(), owner, {
      candidates: [sentra, plain, major],
      subjectIds: ['CQ-000008'],
      declarationReviewed: true,
    });
    expect(applied).toEqual([{ subjectId: 'CQ-000008', status: 'recorded' }]);
    const note = files.files.get('data/annotations/paint-scope/commercial/CQ-000008/index.json') ?? '';
    expect(note).toContain('"bodywork_intensity": "light"');
    expect(note).toContain('"provenance": "retrospective_declaration"');
    expect(note).not.toContain('"provenance": "authenticated_owner"');
    expect(files.files.get('data/commercial/quotes/CQ-000008.json')).toBe(quote);
    const repeat = await applyBodyworkLight(files, stagingEnv(), owner, {
      candidates: [sentra],
      subjectIds: ['CQ-000008'],
      declarationReviewed: true,
    });
    expect(repeat).toEqual([{ subjectId: 'CQ-000008', status: 'already_recorded' }]);
    expect(files.files.get('data/annotations/paint-scope/commercial/CQ-000008/index.json')).toBe(note);
  });
});

function granted(github: ReturnType<typeof memoryGithub>): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method === 'POST' && url.includes('/access_tokens')) {
      return { ok: true, status: 201, json: async () => ({ token: 'ghs_installation_token_one', expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: { contents: 'write', metadata: 'read' }, repository_selection: 'selected' }) } as Response;
    }
    if (method === 'GET' && url.includes('/installation/repositories')) {
      return { ok: true, status: 200, json: async () => ({ total_count: 1, repositories: [{ full_name: 'arturo2565-alt/pegazuz-calibration-data' }] }) } as Response;
    }
    return github.transport(input, init);
  };
}

function candidate(
  subjectId: string,
  vehicleLabel: string,
  service: string,
  workScope: string[],
  quotedMxn: number,
  statement: string,
  paintScope: BodyworkCandidate['paintScope'] = null,
): BodyworkCandidate {
  return { subjectId, vehicleLabel, service, workScope, quotedMxn, statement, paintScope };
}
