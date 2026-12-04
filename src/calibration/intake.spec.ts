import { crc32 } from 'node:zlib';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { CalibrationCloudinaryArchive, type CloudinaryGateway } from './calibration-cloudinary-archive';
import {
  CALIBRATION_DIAGNOSTIC_ENVIRONMENT_ID,
  CALIBRATION_DIAGNOSTIC_PROJECT_ID,
  CALIBRATION_DIAGNOSTIC_SERVICE_ID,
} from './calibration-diagnose';
import { minimalDecodablePng } from './calibration-image-archive.service';
import { extractHumanIntake, readModelSuggestion } from './intake-extract';
import { isAgentIntake, storedIntakeOrigin } from './intake-origin';
import { prepareHumanIntake, registerHumanIntake } from './intake-session';
import { parseBody } from './intake.module';
import { SeverityError, assertSeverityRead, assertSeverityWrite, type SeverityFiles } from './severity-annotation';
import { memoryGithub } from '../../test/calibration-memory-github';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const PROTECTED = '{"case_id":"AF-000001","photo_refs":[],"photo_archive_status":"pending_private_archive"}\n';
const owner = { userId: 'owner-1', email: 'dueno@ensayo.test', tallerId: 'taller-1', role: 'owner' as const };

const QUOTE = [
  'Marca: Mazda',
  'Modelo: 3',
  'Año: 2026',
  'Color exterior: Rojo',
  'Fascia delantera',
  'Reparación y pintura',
  'Daño leve',
  '$3,800',
  'Salpicadera izquierda',
  'Reparación y pintura',
  'Daño leve',
  '$3,000',
  'Total: $6,800',
].join('\n');

function response(status: number, value: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => value } as Response;
}

function stagingEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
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
    ...overrides,
  };
}

function photosOf(buffers: Buffer[]) {
  return buffers.map((bytes) => ({ dataBase64: bytes.toString('base64') }));
}

function routed() {
  const github = memoryGithub();
  github.files.set('data/cases/AF-000001.json', { sha: 'case-000001', text: PROTECTED });
  const calls: string[] = [];
  const transport: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${url}`);
    if (method === 'POST' && url.includes('/access_tokens')) {
      return response(201, {
        token: 'ghs_installation_token_one',
        expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        permissions: { contents: 'write', metadata: 'read' },
        repository_selection: 'selected',
      });
    }
    if (method === 'GET' && url.includes('/installation/repositories')) {
      return response(200, {
        total_count: 1,
        repositories: [{ full_name: 'arturo2565-alt/pegazuz-calibration-data' }],
      });
    }
    return github.transport(input, init);
  };
  const stored = new Map<string, Buffer>();
  let failures = 0;
  const gateway: CloudinaryGateway = {
    async uploadAuthenticated({ publicId, bytes }) {
      if (failures > 0) {
        failures -= 1;
        throw new Error('provider rejected the asset');
      }
      stored.set(publicId, Buffer.from(bytes));
      return { assetId: 'asset', publicId, version: 4, bytes: bytes.length, format: 'png', type: 'authenticated', resourceType: 'image' };
    },
    async downloadAuthenticated({ publicId }) {
      const bytes = stored.get(publicId);
      if (!bytes) throw new Error('missing asset');
      return bytes;
    },
  };
  const severityFiles: SeverityFiles = {
    async read(path) {
      assertSeverityRead(path);
      const file = github.files.get(path);
      return file ? { content: file.text, sha: file.sha } : null;
    },
    async write(path, content, sha) {
      assertSeverityWrite(path);
      const current = github.files.get(path);
      if ((sha == null) !== (current == null) || (sha != null && current?.sha !== sha)) throw new SeverityError('conflict');
      github.files.set(path, { text: content, sha: `sev-${github.files.size + 1}` });
    },
  };
  return {
    github,
    calls,
    transport,
    photos: new CalibrationCloudinaryArchive(gateway),
    severityFiles,
    failUploads(count: number) {
      failures = count;
    },
  };
}

describe('CAL-033 ingreso humano', () => {
  it('separa la cotización humana del agente y no reescribe lo histórico', () => {
    expect(storedIntakeOrigin(JSON.parse(PROTECTED))).toBe('historical_unspecified');
    expect(isAgentIntake({ origin: 'pegazuz_agent' })).toBe(true);
    expect(isAgentIntake({ source: { kind: 'pegazuz_agent_quote' } })).toBe(true);
    expect(readModelSuggestion({ year: 2026, validated: true })).toBeNull();
    expect(readModelSuggestion({ year: 2026 })).toEqual({ year: 2026 });
    const moduleSource = readFileSync('src/app.module.ts', 'utf8');
    expect(moduleSource).not.toContain('CalibrationIngestController');
    expect(readFileSync('src/calibration/intake.module.ts', 'utf8')).toContain('JwtAuthGuard');
  });

  it('extrae dos piezas, el color declarado y deja la lateralidad humana', () => {
    const draft = extractHumanIntake(QUOTE, 2, 'fotos');
    expect(draft.channel).toBe('af');
    expect(draft.vehicle).toMatchObject({ make: 'Mazda', model: '3', year: 2026 });
    expect(draft.colors.exterior).toBe('rojo');
    expect(draft.colors.exteriorSource).toBe('human_declaration');
    expect(draft.lines.map((line) => line.part)).toEqual(['Fascia delantera', 'Salpicadera izquierda']);
    expect(draft.lines.every((line) => line.severity === 'leve' && line.severitySource === 'human_declaration')).toBe(true);
    expect(draft.totalMxn).toBe(6800);
    expect(draft.gaps).toEqual([]);
  });

  it('deja la reparación textual en RQ y el baño en CQ', () => {
    expect(extractHumanIntake(QUOTE, 0, '').channel).toBe('rq');
    const bath = extractHumanIntake([
      'Marca: Mazda',
      'Modelo: 3',
      'Año: 2019',
      'Baño exterior',
      'Color exterior: Blanco',
      'Total: $28,000',
    ].join('\n'), 0, '');
    expect(bath.channel).toBe('cq');
    expect(bath.service).toBe('exterior_bath');
    expect(bath.colors.exterior).toBe('blanco');
    expect(bath.totalMxn).toBe(28000);
    const change = extractHumanIntake('Cambio de blanco a negro\nTotal: $18,000\n', 0, '');
    expect(change.channel).toBe('cq');
    expect(change.service).toBe('color_change');
    expect(change.colors).toMatchObject({ exterior: 'blanco', requested: 'negro' });
  });

  it('no inventa una pieza ni un precio cuando el texto es ambiguo', () => {
    const draft = extractHumanIntake('El vehículo necesita atención\n$5000\n', 0, '');
    expect(draft.lines).toEqual([]);
    expect(draft.gaps).toContain('extraccion_insuficiente');
    const visual = extractHumanIntake('Fascia delantera\nPintura\nse observa daño leve\n$2,000\n', 1, 'a');
    expect(visual.lines[0].severitySource).toBe('visual_inference');
  });

  it('prepara sin llamadas externas y una corrección cambia la vista previa', async () => {
    const env = stagingEnv();
    const started = Date.now();
    const prepared = await prepareHumanIntake(env, owner, { text: QUOTE, photos: photosOf([minimalDecodablePng([180, 20, 30]), minimalDecodablePng([20, 40, 180])]) });
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(prepared.externalCalls).toEqual({ github: 0, cloudinary: 0, model: 0 });
    expect(prepared.disposition).toBe('listo_para_revisar');
    expect(prepared.timings.totalMs).toBeLessThan(30_000);
    const corrected = await prepareHumanIntake(env, owner, {
      text: QUOTE,
      photos: photosOf([minimalDecodablePng([180, 20, 30]), minimalDecodablePng([20, 40, 180])]),
      corrections: {
        lines: [
          { part: 'Fascia delantera', treatment: 'repair_paint', severity: 'leve', priceMxn: 3900 },
          { part: 'Salpicadera izquierda', treatment: 'repair_paint', severity: 'leve', priceMxn: 3000 },
        ],
        totalMxn: 6900,
      },
    });
    expect(corrected.totalMxn).toBe(6900);
    expect(corrected.reviewToken).not.toBe(prepared.reviewToken);
    await expect(prepareHumanIntake(env, { ...owner, role: 'agent' }, { text: QUOTE })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(prepareHumanIntake(env, owner, { text: QUOTE, origin: 'pegazuz_agent' })).rejects.toMatchObject({ code: 'rejected' });
  });

  it('registra el expediente sintético, lo relee y no toca el caso histórico', async () => {
    const route = routed();
    const env = stagingEnv();
    const photos = photosOf([minimalDecodablePng([180, 20, 30]), minimalDecodablePng([16, 80, 40])]);
    const prepared = await prepareHumanIntake(env, owner, { text: QUOTE, photos });
    const before = route.github.files.get('data/cases/AF-000001.json')?.text;
    const started = Date.now();
    const recorded = await registerHumanIntake(env, owner, {
      text: QUOTE,
      photos,
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, {
      transport: route.transport,
      photos: route.photos,
      severityFiles: route.severityFiles,
      clock: () => '2026-12-04T16:00:00.000Z',
    });
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(recorded.disposition).toBe('registrado');
    expect(recorded.recordId).toMatch(/^AF-/);
    expect(recorded.photoArchive).toBe('archivado');
    expect(recorded.externalCalls.model).toBe(0);
    expect(recorded.timings.writeMs).toBeGreaterThanOrEqual(0);
    const stored = [...route.github.files.values()].map((file) => file.text).join('\n');
    expect(stored).toContain('"price_mxn": 3800');
    expect(stored).toContain('"price_mxn": 3000');
    expect(stored).toContain('Salpicadera izquierda');
    expect(stored).toContain('"exterior_color": "rojo"');
    expect(stored).toContain('"exterior_provenance": "human_declaration"');
    expect(stored).not.toContain('authenticated_owner');
    expect(route.github.files.get('data/cases/AF-000001.json')?.text).toBe(before);
    const again = await registerHumanIntake(env, owner, {
      text: QUOTE,
      photos,
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, photos: route.photos, severityFiles: route.severityFiles, clock: () => '2026-12-04T16:00:00.000Z' });
    expect(again.disposition).toBe('ya_existe');
    expect(again.recordId).toBe(recorded.recordId);
  });

  it('registra una reparación textual y un baño sin fotografías', async () => {
    const env = stagingEnv();
    const route = routed();
    const repair = await prepareHumanIntake(env, owner, { text: QUOTE });
    const repairRecord = await registerHumanIntake(env, owner, {
      text: QUOTE,
      reviewToken: repair.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, severityFiles: route.severityFiles, clock: () => '2026-12-04T16:00:00.000Z' });
    expect(repairRecord.channel).toBe('rq');
    expect(repairRecord.disposition === 'registrado' || repairRecord.disposition === 'enriquecimiento_pendiente').toBe(true);
    expect(repairRecord.recordId).toMatch(/^RQ-/);
    expect(repairRecord.photoArchive).toBe('sin_fotografias');
    const repairText = [...route.github.files.values()].map((file) => file.text).join('\n');
    expect(repairText).toContain('"evidence": "text_only"');
    expect(repairText).toContain('3800');
    expect(repairText).toContain('"photo_status": "not_provided"');
    expect(repairText).toContain('"authorization": "authorized_intake"');
    expect(repairText).not.toContain('authenticated_owner');

    const bathText = [
      'Marca: Mazda',
      'Modelo: 3',
      'Año: 2019',
      'Baño exterior',
      'Color exterior: Blanco',
      'Total: $28,000',
    ].join('\n');
    const bathRoute = routed();
    const bath = await prepareHumanIntake(env, owner, { text: bathText });
    const bathRecord = await registerHumanIntake(env, owner, {
      text: bathText,
      reviewToken: bath.reviewToken,
      intakeReviewed: true,
    }, { transport: bathRoute.transport, clock: () => '2026-12-04T16:00:00.000Z' });
    expect(bathRecord.channel).toBe('cq');
    expect(bathRecord.recordId).toMatch(/^CQ-/);
    const commercial = [...bathRoute.github.files.values()].map((file) => file.text).join('\n');
    expect(commercial).toContain('"service": "exterior_bath"');
    expect(commercial).toContain('28000');
    expect(commercial).toContain('"current": "blanco"');
  });

  it('guarda el precio corregido solo con la revisión nueva', async () => {
    const env = stagingEnv();
    const route = routed();
    const photos = photosOf([minimalDecodablePng([180, 20, 30]), minimalDecodablePng([16, 80, 40])]);
    const corrections = {
      lines: [
        { part: 'Fascia delantera', treatment: 'repair_paint', severity: 'leve', priceMxn: 3900 },
        { part: 'Salpicadera izquierda', treatment: 'repair_paint', severity: 'leve', priceMxn: 3000 },
      ],
      totalMxn: 6900,
    };
    const first = await prepareHumanIntake(env, owner, { text: QUOTE, photos });
    const corrected = await prepareHumanIntake(env, owner, { text: QUOTE, photos, corrections });
    const stale = await registerHumanIntake(env, owner, {
      text: QUOTE,
      photos,
      corrections,
      reviewToken: first.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, photos: route.photos, severityFiles: route.severityFiles, clock: () => '2026-12-04T16:00:00.000Z' });
    expect(stale.disposition).toBe('requiere_correccion');
    expect([...route.github.files.values()].map((file) => file.text).join('\n')).not.toContain('"price_mxn": 3900');
    const saved = await registerHumanIntake(env, owner, {
      text: QUOTE,
      photos,
      corrections,
      reviewToken: corrected.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, photos: route.photos, severityFiles: route.severityFiles, clock: () => '2026-12-04T16:00:00.000Z' });
    expect(saved.disposition).toBe('registrado');
    const stored = [...route.github.files.values()].map((file) => file.text).join('\n');
    expect(stored).toContain('"price_mxn": 3900');
    expect(stored).not.toContain('"price_mxn": 3800');
  });

  it('conserva la cotización cuando una fotografía queda pendiente de privacidad', async () => {
    const env = stagingEnv();
    const route = routed();
    const base = minimalDecodablePng([9, 9, 9]);
    const text = Buffer.concat([Buffer.from('Comment'), Buffer.from([0]), Buffer.from('dueno@ensayo.test')]);
    const marked = Buffer.concat([base.subarray(0, base.length - 12), pngChunk('tEXt', text), base.subarray(base.length - 12)]);
    const photos = photosOf([marked, minimalDecodablePng([16, 80, 40])]);
    const prepared = await prepareHumanIntake(env, owner, { text: QUOTE, photos });
    expect(prepared.privacyWithheld).toBe(1);
    expect(prepared.photoArchive).not.toBe('archivado');
    const saved = await registerHumanIntake(env, owner, {
      text: QUOTE,
      photos,
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, photos: route.photos, severityFiles: route.severityFiles, clock: () => '2026-12-04T16:00:00.000Z' });
    expect(saved.recordId).toMatch(/^AF-/);
    expect(saved.photoArchive).toBe('pendiente');
    expect(saved.disposition).toBe('evidencia_pendiente');
    const stored = [...route.github.files.values()].map((file) => file.text).join('\n');
    expect(stored).toContain('"price_mxn": 3800');
    expect(stored).not.toContain('dueno@ensayo.test');
  });

  it('reintenta un archivo que el proveedor rechazó una vez', async () => {
    const env = stagingEnv();
    const route = routed();
    route.failUploads(1);
    const photos = photosOf([minimalDecodablePng([180, 20, 30])]);
    const text = 'Marca: Mazda\nModelo: 3\nAño: 2026\nColor exterior: Rojo\nFascia delantera\nReparación y pintura\nDaño leve\n$3,800\nTotal: $3,800\n';
    const prepared = await prepareHumanIntake(env, owner, { text, photos });
    const failed = await registerHumanIntake(env, owner, {
      text,
      photos,
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, photos: route.photos, severityFiles: route.severityFiles, clock: () => '2026-12-04T16:00:00.000Z' });
    expect(failed.disposition === 'error_recuperable' || failed.disposition === 'evidencia_pendiente').toBe(true);
    const retried = await registerHumanIntake(env, owner, {
      text,
      photos,
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, photos: route.photos, severityFiles: route.severityFiles, clock: () => '2026-12-04T16:00:00.000Z' });
    expect(retried.recordId).toMatch(/^AF-/);
    expect(retried.disposition === 'registrado' || retried.disposition === 'ya_existe').toBe(true);
  });

  it('rechaza una propuesta del agente antes de escribir', () => {
    expect(() => parseBody({ text: QUOTE, origin: 'pegazuz_agent' })).toThrow(/rejected/);
    expect(() => parseBody({ text: QUOTE, source: { kind: 'pegazuz_agent_quote' } })).toThrow(/rejected/);
    expect(() => parseBody({ text: QUOTE, operatorRole: 'owner' })).toThrow(/rejected/);
  });
});

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body) >>> 0, 0);
  return Buffer.concat([length, body, checksum]);
}
