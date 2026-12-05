import { generateKeyPairSync } from 'node:crypto';
import {
  CALIBRATION_DIAGNOSTIC_ENVIRONMENT_ID,
  CALIBRATION_DIAGNOSTIC_PROJECT_ID,
  CALIBRATION_DIAGNOSTIC_SERVICE_ID,
} from './calibration-diagnose';
import { classifyPaintScope } from './paint-scope';
import { confirmPaintScope, importPaintScope, rejectPaintScopeClient, type PaintScopeFiles } from './paint-scope-annotation';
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
      category: 'exterior_repaint', bodywork: 'included',
    });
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
});
