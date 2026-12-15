import { GUARDS_METADATA } from '@nestjs/common/constants';
import { crc32 } from 'node:zlib';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { CalibrationCloudinaryArchive, type CloudinaryGateway } from './calibration-cloudinary-archive';
import {
  CALIBRATION_DIAGNOSTIC_ENVIRONMENT_ID,
  CALIBRATION_DIAGNOSTIC_PROJECT_ID,
  CALIBRATION_DIAGNOSTIC_SERVICE_ID,
} from './calibration-diagnose';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { minimalDecodablePng } from './calibration-image-archive.service';
import { extractHumanIntake, readGroundedExtraction, readModelSuggestion } from './intake-extract';
import { isAgentIntake, storedIntakeOrigin } from './intake-origin';
import { IntakeAccessError, clearPreparedPhotoCache, forgetExpiredPreparedPhotos, prepareHumanIntake, registerHumanIntake } from './intake-session';
import { importPartIntervention, presentPartIntervention, type InterventionFiles } from './part-intervention';
import { IntakeController, parseBody, throwIntakeHttp } from './intake.module';
import { SeverityError, assertSeverityRead, assertSeverityWrite, type SeverityFiles } from './severity-annotation';
import { InternalDamageError, assertInternalDamageWrite, type InternalDamageFiles } from './internal-damage';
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

function httpBody(err: unknown): unknown {
  try {
    throwIntakeHttp(err);
  } catch (error) {
    const response = (error as { getResponse?: () => unknown }).getResponse;
    return typeof response === 'function' ? response.call(error) : error;
  }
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
    expect(recorded.externalCalls.github).toBeGreaterThan(0);
    expect(recorded.externalCalls.cloudinary).toBeGreaterThan(0);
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

  it('reutiliza el SHA-256 ya comprobado y no entrega esas fotos a otro dueño', async () => {
    clearPreparedPhotoCache();
    const route = routed();
    const env = stagingEnv();
    const bytes = minimalDecodablePng([180, 20, 30]);
    const sha = createHash('sha256').update(bytes).digest('hex');
    const photos = photosOf([bytes]);
    const prepared = await prepareHumanIntake(env, owner, { text: QUOTE, photos });
    expect(prepared.timings.reusedPhotos).toBe(0);
    expect(prepared.timings.shaMs).toEqual(expect.any(Number));
    const warmed = await prepareHumanIntake(env, owner, { text: QUOTE, photos });
    expect(warmed.timings.reusedPhotos).toBe(1);
    expect(warmed.reviewToken).toBe(prepared.reviewToken);
    const recorded = await registerHumanIntake(env, owner, {
      text: QUOTE,
      photos: [{ sha256: sha }],
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, photos: route.photos, severityFiles: route.severityFiles, clock: () => '2026-12-04T16:00:00.000Z' });
    expect(recorded.disposition).toBe('registrado');
    expect(recorded.photoArchive).toBe('archivado');
    expect(recorded.timings.reusedPhotos).toBe(1);
    expect(recorded.timings.githubReadMs).toEqual(expect.any(Number));
    expect(recorded.timings.documentWriteMs).toEqual(expect.any(Number));
    expect(recorded.timings.networkMs).toBe(recorded.timings.uploadMs + recorded.timings.writeMs);
    expect(recorded.timings.backendMs).toBeGreaterThanOrEqual(0);
    expect(recorded.timings.approvalMs).toBe(recorded.timings.verifyMs);
    const other = { ...owner, userId: 'owner-2' };
    const foreign = registerHumanIntake(env, other, {
      text: QUOTE,
      photos: [{ sha256: sha }],
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, photos: route.photos, severityFiles: route.severityFiles, clock: () => '2026-12-04T16:00:00.000Z' });
    await expect(foreign).rejects.toMatchObject({ code: 'invalid' });
    await expect(foreign).rejects.not.toMatchObject({ code: 'INTAKE_PHOTO_CACHE_MISS' });
    const repeated = await registerHumanIntake(env, owner, {
      text: QUOTE,
      photos: [{ sha256: sha }],
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, photos: route.photos, severityFiles: route.severityFiles, clock: () => '2026-12-04T16:00:00.000Z' });
    expect(repeated.disposition).toBe('ya_existe');
    expect(repeated.recordId).toBe(recorded.recordId);
    expect(forgetExpiredPreparedPhotos(Date.now() + 10 * 60 * 1000 + 1)).toBe(1);
    const expired = registerHumanIntake(env, owner, {
      text: QUOTE,
      photos: [{ sha256: sha }],
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, photos: route.photos, severityFiles: route.severityFiles, clock: () => '2026-12-04T16:00:00.000Z' });
    await expect(expired).rejects.toMatchObject({ code: 'INTAKE_PHOTO_CACHE_MISS' });
    const recovered = await registerHumanIntake(env, owner, {
      text: QUOTE,
      photos,
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, photos: route.photos, severityFiles: route.severityFiles, clock: () => '2026-12-04T16:00:00.000Z' });
    expect(recovered.disposition).toBe('ya_existe');
    expect(recovered.recordId).toBe(recorded.recordId);
  });

  it('pide reenviar solo la foto expulsada y rechaza un SHA distinto sin ese código', async () => {
    clearPreparedPhotoCache();
    const route = routed();
    const env = stagingEnv();
    const buffers = Array.from({ length: 25 }, (_, index) => minimalDecodablePng([index + 1, 9, 12]));
    const shas = buffers.map((bytes) => createHash('sha256').update(bytes).digest('hex'));
    const photos = photosOf(buffers);
    const prepared = await prepareHumanIntake(env, owner, { text: QUOTE, photos });
    await expect(registerHumanIntake(env, owner, {
      text: QUOTE,
      photos: [{ sha256: shas[0] }],
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, photos: route.photos, severityFiles: route.severityFiles, clock: () => '2026-12-04T16:00:00.000Z' })).rejects.toMatchObject({ code: 'INTAKE_PHOTO_CACHE_MISS' });
    const restored = await registerHumanIntake(env, owner, {
      text: QUOTE,
      photos,
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, photos: route.photos, severityFiles: route.severityFiles, clock: () => '2026-12-04T16:00:00.000Z' });
    expect(restored.disposition).toBe('registrado');
    expect(restored.photoArchive).toBe('archivado');
    const before = route.github.files.size;
    await expect(registerHumanIntake(env, owner, {
      text: QUOTE,
      photos: [{ dataBase64: photos[0].dataBase64, sha256: 'ab'.repeat(32) }],
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, photos: route.photos, severityFiles: route.severityFiles, clock: () => '2026-12-04T16:00:00.000Z' })).rejects.toMatchObject({ code: 'invalid' });
    expect(route.github.files.size).toBe(before);
    expect(() => parseBody({ text: QUOTE, extra: true })).toThrow(expect.objectContaining({ code: 'rejected' }));
    expect(httpBody(new IntakeAccessError('INTAKE_PHOTO_CACHE_MISS'))).toEqual({
      statusCode: 400,
      code: 'INTAKE_PHOTO_CACHE_MISS',
      message: 'INTAKE_PHOTO_CACHE_MISS',
    });
    for (const err of [new IntakeAccessError('invalid'), new IntakeAccessError('rejected'), new Error('fallo')]) {
      expect(JSON.stringify(httpBody(err))).not.toContain('INTAKE_PHOTO_CACHE_MISS');
    }
    expect(JSON.stringify(httpBody(new IntakeAccessError('forbidden')))).not.toContain('INTAKE_PHOTO_CACHE_MISS');
    expect(JSON.stringify(httpBody(new IntakeAccessError('unauthorized')))).not.toContain('INTAKE_PHOTO_CACHE_MISS');
  });

  it('guarda la advertencia humana sin cambiar el precio ni el expediente histórico', async () => {
    const route = routed();
    const env = stagingEnv();
    const text = `${QUOTE}\nFascia delantera con posibles daños internos.`;
    const photos = photosOf([minimalDecodablePng([180, 20, 30])]);
    const prepared = await prepareHumanIntake(env, owner, { text, photos });
    expect(prepared.internalDamage).toEqual([
      { scope: 'part', part: 'Fascia delantera', provenance: 'human_declaration' },
    ]);
    expect(prepared.lines.map((line) => line.priceMxn)).toEqual([3800, 3000]);
    expect(prepared.totalMxn).toBe(6800);
    const before = route.github.files.get('data/cases/AF-000001.json')?.text;
    const files: InternalDamageFiles = {
      async read(path) {
        const file = route.github.files.get(path);
        return file ? { content: file.text, sha: file.sha } : null;
      },
      async write(path, content, sha) {
        assertInternalDamageWrite(path);
        const current = route.github.files.get(path);
        if ((sha == null) !== (current == null) || (sha != null && current?.sha !== sha)) throw new InternalDamageError('conflict');
        route.github.files.set(path, { text: content, sha: `damage-${route.github.files.size + 1}` });
        return `damage-${route.github.files.size}`;
      },
    };
    const recorded = await registerHumanIntake(env, owner, {
      text,
      photos,
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
      internalDamage: { reviewed: true, registered: true },
    }, {
      transport: route.transport,
      photos: route.photos,
      severityFiles: route.severityFiles,
      internalDamageFiles: files,
      clock: () => '2026-12-04T16:00:00.000Z',
    });
    expect(recorded.disposition).toBe('registrado');
    const annotation = route.github.files.get(`data/annotations/internal-damage/visual/${recorded.recordId}/index.json`)?.text ?? '';
    expect(annotation).toContain('"scope": "part"');
    expect(annotation).toContain('"part": "Fascia delantera"');
    expect(annotation).toContain('"provenance": "human_declaration"');
    expect(annotation).toContain('"authorization": "authorized_intake"');
    expect(annotation).not.toContain('price_mxn');
    const created = [...route.github.files.entries()].find(([path]) => path === `data/cases/${recorded.recordId}.json`)?.[1].text ?? '';
    expect(created).toContain('"price_mxn": 3800');
    expect(created).toContain('"price_mxn": 3000');
    expect(created).not.toContain('internal-damage');
    expect(route.github.files.get('data/cases/AF-000001.json')?.text).toBe(before);
    const declinedText = `${QUOTE}\nPosibles daños internos.`;
    const declinedPhotos = photosOf([minimalDecodablePng([20, 40, 180])]);
    const declined = await prepareHumanIntake(env, owner, { text: declinedText, photos: declinedPhotos });
    const declinedRecord = await registerHumanIntake(env, owner, {
      text: declinedText,
      photos: declinedPhotos,
      reviewToken: declined.reviewToken,
      intakeReviewed: true,
      internalDamage: { reviewed: true, registered: false },
    }, {
      transport: route.transport,
      photos: route.photos,
      severityFiles: route.severityFiles,
      internalDamageFiles: files,
      clock: () => '2026-12-04T16:00:00.000Z',
    });
    const declinedNote = route.github.files.get(`data/annotations/internal-damage/visual/${declinedRecord.recordId}/index.json`)?.text ?? '';
    expect(declinedNote).toContain('"registered": false');
    expect(declinedNote).not.toContain('Sin daños internos');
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
    expect(failed.disposition).not.toBe('registrado');
    expect(failed.photoArchive).not.toBe('archivado');
    const retried = await registerHumanIntake(env, owner, {
      text,
      photos,
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, photos: route.photos, severityFiles: route.severityFiles, clock: () => '2026-12-04T16:00:00.000Z' });
    expect(retried.recordId).toMatch(/^AF-/);
    expect(retried.disposition === 'registrado' || retried.disposition === 'ya_existe').toBe(true);
  });

  it('rechaza una propuesta del agente antes de escribir', async () => {
    expect(() => parseBody({ text: QUOTE, origin: 'pegazuz_agent' })).toThrow(/rejected/);
    expect(() => parseBody({ text: QUOTE, source: { kind: 'pegazuz_agent_quote' } })).toThrow(/rejected/);
    expect(() => parseBody({ text: QUOTE, operatorRole: 'owner' })).toThrow(/rejected/);
    const route = routed();
    const before = route.github.files.size;
    await expect(registerHumanIntake(stagingEnv(), owner, {
      text: QUOTE,
      origin: 'pegazuz_agent',
      intakeReviewed: true,
    }, { transport: route.transport, photos: route.photos })).rejects.toMatchObject({ code: 'rejected' });
    expect(route.github.files.size).toBe(before);
    expect(route.calls).toEqual([]);
  });

  it('solo el propietario autorizado prepara o registra, y producción queda oculta', async () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, IntakeController) as unknown[];
    expect(guards).toContain(JwtAuthGuard);
    expect(readFileSync('src/auth/strategies/jwt.strategy.ts', 'utf8')).toContain('ignoreExpiration: false');
    const env = stagingEnv();
    await expect(prepareHumanIntake(env, undefined, { text: QUOTE })).rejects.toMatchObject({ code: 'unauthorized' });
    await expect(registerHumanIntake(env, undefined, { text: QUOTE, intakeReviewed: true })).rejects.toMatchObject({ code: 'unauthorized' });
    await expect(prepareHumanIntake(env, { ...owner, role: 'admin' }, { text: QUOTE })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(prepareHumanIntake(env, { ...owner, role: 'agent' }, { text: QUOTE })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(prepareHumanIntake(stagingEnv({ CALIBRATION_READ_ACTORS: 'otro@ensayo.test' }), owner, { text: QUOTE })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(prepareHumanIntake(stagingEnv({ RAILWAY_ENVIRONMENT_NAME: 'production' }), owner, { text: QUOTE })).rejects.toMatchObject({ code: 'hidden' });
    await expect(prepareHumanIntake(stagingEnv({ PEGAZUZ_ENV: 'production' }), owner, { text: QUOTE })).rejects.toMatchObject({ code: 'hidden' });
    await expect(registerHumanIntake(stagingEnv({ CALIBRATION_INGEST_ENABLED: 'true' }), owner, { text: QUOTE, intakeReviewed: true })).rejects.toMatchObject({ code: 'hidden' });
    expect(readFileSync('src/app.module.ts', 'utf8')).not.toContain('CalibrationIngestController');
  });

  it('invalida la revisión si cambian precio, pieza, tratamiento, color o severidad', async () => {
    const env = stagingEnv();
    const photos = photosOf([minimalDecodablePng([180, 20, 30])]);
    const text = 'Marca: Mazda\nModelo: 3\nAño: 2026\nColor exterior: Rojo\nFascia delantera\nReparación y pintura\nDaño leve\n$3,800\nTotal: $3,800\n';
    const prepared = await prepareHumanIntake(env, owner, { text, photos });
    const changes = [
      { lines: [{ part: 'Cofre', treatment: 'repair_paint', severity: 'leve', priceMxn: 3800 }], totalMxn: 3800 },
      { lines: [{ part: 'Fascia delantera', treatment: 'replace', severity: 'leve', priceMxn: 3800 }], totalMxn: 3800 },
      { lines: [{ part: 'Fascia delantera', treatment: 'repair_paint', severity: 'fuerte', priceMxn: 3800 }], totalMxn: 3800 },
      { lines: [{ part: 'Fascia delantera', treatment: 'repair_paint', severity: 'leve', priceMxn: 3900 }], totalMxn: 3900 },
      { colors: { exterior: 'negro' } },
    ];
    for (const corrections of changes) {
      const next = await prepareHumanIntake(env, owner, { text, photos, corrections });
      expect(next.reviewToken).not.toBe(prepared.reviewToken);
      const route = routed();
      const saved = await registerHumanIntake(env, owner, {
        text,
        photos,
        corrections,
        reviewToken: prepared.reviewToken,
        intakeReviewed: true,
      }, { transport: route.transport, photos: route.photos, severityFiles: route.severityFiles, clock: () => '2026-12-04T16:00:00.000Z' });
      expect(saved.disposition).toBe('requiere_correccion');
      expect(saved.recordId).toBeUndefined();
      expect([...route.github.files.keys()].some((path) => /AF-00000[^1]/.test(path))).toBe(false);
    }
  });

  it('no registra un total que no cuadra y no reescribe un expediente ya guardado', async () => {
    const env = stagingEnv();
    const photos = photosOf([minimalDecodablePng([180, 20, 30]), minimalDecodablePng([16, 80, 40])]);
    const uneven = await prepareHumanIntake(env, owner, { text: QUOTE.replace('$6,800', '$9,999') });
    expect(uneven.gaps).toContain('total_distinto');
    const empty = routed();
    const blocked = await registerHumanIntake(env, owner, {
      text: QUOTE.replace('$6,800', '$9,999'),
      photos,
      reviewToken: uneven.reviewToken,
      intakeReviewed: true,
    }, { transport: empty.transport, photos: empty.photos, severityFiles: empty.severityFiles, clock: () => '2026-12-04T16:00:00.000Z' });
    expect(blocked.disposition).toBe('requiere_correccion');
    expect([...empty.github.files.keys()].filter((path) => path.startsWith('data/cases/AF-') && path !== 'data/cases/AF-000001.json')).toEqual([]);

    const route = routed();
    const prepared = await prepareHumanIntake(env, owner, { text: QUOTE, photos });
    const recorded = await registerHumanIntake(env, owner, {
      text: QUOTE,
      photos,
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, photos: route.photos, severityFiles: route.severityFiles, clock: () => '2026-12-04T16:00:00.000Z' });
    const changed = await prepareHumanIntake(env, owner, {
      text: QUOTE,
      photos,
      corrections: {
        lines: [
          { part: 'Fascia delantera', treatment: 'repair_paint', severity: 'leve', priceMxn: 3900 },
          { part: 'Salpicadera izquierda', treatment: 'repair_paint', severity: 'leve', priceMxn: 3000 },
        ],
        totalMxn: 6900,
      },
    });
    const rewrite = await registerHumanIntake(env, owner, {
      text: QUOTE,
      photos,
      corrections: {
        lines: [
          { part: 'Fascia delantera', treatment: 'repair_paint', severity: 'leve', priceMxn: 3900 },
          { part: 'Salpicadera izquierda', treatment: 'repair_paint', severity: 'leve', priceMxn: 3000 },
        ],
        totalMxn: 6900,
      },
      reviewToken: changed.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, photos: route.photos, severityFiles: route.severityFiles, clock: () => '2026-12-04T16:00:00.000Z' });
    expect(rewrite.disposition).toBe('requiere_correccion');
    expect(rewrite.recordId).toBeUndefined();
    const stored = [...route.github.files.values()].map((file) => file.text).join('\n');
    expect(stored).toContain('"price_mxn": 3800');
    expect(stored).not.toContain('"price_mxn": 3900');
    expect([...route.github.files.keys()].filter((path) => /^data\/cases\/AF-\d+\.json$/.test(path)).sort()).toEqual([
      'data/cases/AF-000001.json',
      `data/cases/${recorded.recordId}.json`,
    ]);
    expect(recorded.recordId).toMatch(/^AF-/);
    expect(route.github.files.get('data/cases/AF-000001.json')?.text).toBe(PROTECTED);
  });

  it('no valida una severidad solo observada y mide las etapas sin red real', async () => {
    const env = stagingEnv();
    const route = routed();
    const text = 'Marca: Mazda\nModelo: 3\nAño: 2026\nColor exterior: Rojo\nFascia delantera\nPintura\nse observa daño leve\n$2,000\nTotal: $2,000\n';
    const photos = photosOf([minimalDecodablePng([12, 12, 12])]);
    const prepared = await prepareHumanIntake(env, owner, { text, photos });
    expect(prepared.lines[0].severitySource).toBe('visual_inference');
    expect(prepared.timings).toEqual(expect.objectContaining({
      uploadMs: 0,
      writeMs: 0,
      verifyMs: 0,
    }));
    expect(prepared.timings.totalMs).toBeGreaterThanOrEqual(prepared.timings.extractMs);
    const corrected = await prepareHumanIntake(env, owner, {
      text,
      photos,
      corrections: {
        lines: [{ part: 'Fascia delantera', treatment: 'paint', severity: 'leve', priceMxn: 2100 }],
        totalMxn: 2100,
      },
    });
    expect(corrected.lines[0].severitySource).toBe('visual_inference');
    const saved = await registerHumanIntake(env, owner, {
      text,
      photos,
      corrections: {
        lines: [{ part: 'Fascia delantera', treatment: 'paint', severity: 'leve', priceMxn: 2100 }],
        totalMxn: 2100,
      },
      reviewToken: corrected.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, photos: route.photos, severityFiles: route.severityFiles, clock: () => '2026-12-04T16:00:00.000Z' });
    expect(saved.severityApproval).not.toBe('validado');
    expect(saved.timings.uploadMs).toBeGreaterThanOrEqual(0);
    expect(saved.timings.writeMs).toBeGreaterThanOrEqual(0);
    expect(saved.timings.verifyMs).toBe(0);
    const stored = [...route.github.files.values()].map((file) => file.text).join('\n');
    expect(stored).toContain('2100');
    expect(stored).not.toContain('authorized_intake');
  });

  it('confirma la severidad humana con el escritor privado y no toca AF-000024', async () => {
    const env = stagingEnv();
    const route = routed();
    const preserved = '{"case_id":"AF-000024","photo_archive_status":"archived_private","photo_refs":["IMG-000001"],"line_items":[{"line_id":"L01","part":"Fascia delantera","price_mxn":3800}]}';
    route.github.files.set('data/cases/AF-000024.json', { sha: 'af-000024', text: preserved });
    const text = 'Fascia delantera\nReparación y pintura\nDaño medio\n$3,800\nTotal: $3,800\n';
    const photos = photosOf([minimalDecodablePng([40, 80, 120])]);
    const prepared = await prepareHumanIntake(env, owner, { text, photos });
    expect(prepared.vehicle.make).toBeNull();
    expect(prepared.colors.exterior).toBeNull();
    expect(prepared.disposition).toBe('listo_para_revisar');
    const saved = await registerHumanIntake(env, owner, {
      text,
      photos,
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, photos: route.photos, clock: () => '2026-12-04T16:00:00.000Z' });
    expect(saved.disposition).toBe('registrado');
    expect(saved.severityApproval).toBe('validado');
    expect(saved.colorRecord).toBe('no_aplica');
    expect(saved.photoArchive).toBe('archivado');
    expect(saved.recordId).not.toBe('AF-000024');
    const stored = [...route.github.files.values()].map((file) => file.text).join('\n');
    expect(stored).toContain('"authorization": "authorized_intake"');
    expect(stored).toContain('"provenance": "human_declaration"');
    expect(stored).not.toContain('authenticated_owner');
    expect(route.github.files.get('data/cases/AF-000024.json')?.text).toBe(preserved);
  });

  it('informa la causa cuando la confirmación de severidad no tiene permiso', async () => {
    const env = stagingEnv();
    const route = routed();
    let writes = 0;
    const files: SeverityFiles = {
      async read(path) {
        return route.severityFiles.read(path);
      },
      async write(path, content, sha) {
        writes += 1;
        if (content.includes('authorized_intake')) throw new SeverityError('forbidden');
        return route.severityFiles.write(path, content, sha);
      },
    };
    const text = 'Fascia delantera\nReparación y pintura\nDaño medio\n$3,800\nTotal: $3,800\n';
    const photos = photosOf([minimalDecodablePng([8, 16, 24])]);
    const prepared = await prepareHumanIntake(env, owner, { text, photos });
    const saved = await registerHumanIntake(env, owner, {
      text,
      photos,
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, photos: route.photos, severityFiles: files, clock: () => '2026-12-04T16:00:00.000Z' });
    expect(saved.recordId).toMatch(/^AF-/);
    expect(saved.disposition).toBe('enriquecimiento_pendiente');
    expect(saved.severityApproval).toBe('propuesto');
    expect(saved.cause).toBe('severidad_permiso');
    expect(saved.pendingNote).toBe('No hay permiso para confirmar la severidad.');
    expect(writes).toBeGreaterThan(0);
    const stored = route.github.files.get(`data/cases/${saved.recordId}.json`)?.text ?? '';
    expect(stored).toContain('"price_mxn": 3800');
    expect(stored).not.toContain('authorized_intake');
  });
});

const PASSAT = [
  '[4:10 p.m., 4/12/2026] +5215512345678: Es un Volkswagen Passat B6 2.0T año 2007',
  '[4:11 p.m., 4/12/2026] Autofix: Volkswagen Passat B6 Blanco',
  '[4:12 p.m., 4/12/2026] Autofix: 🛠️ *Trabajos a realizar:*',
  '🔧 Fascia trasera, reparación y pintura, incluyendo retiro de pintura deteriorada, daño medio: *$4,000*',
  '🔧 Salpicadera trasera derecha, reparación y pintura, daño medio: *$3,600*',
  '🔧 Puerta trasera derecha, reparación y pintura, daño medio-fuerte: *$4,400*',
  '🔧 Puerta trasera izquierda, reparación y pintura, daño medio-fuerte: *$4,400*',
  '🔧 Ambos rines traseros, restauración y pintura, daño medio-leve: *$3,900*',
  '💰 *TOTAL ESTIMADO: $20,300 MXN*',
  '⏳ Entrega aproximada de cinco días hábiles.',
  '🎨 Pintura en cabina presurizada.',
  '✨ Materiales Sikkens.',
  '🎯 Igualación de tono.',
  '🛡️ Garantía de un año por escrito.',
  '🔩 Molduras cromadas e instalación pendientes de cotización, sin incluirlas en el total.',
  '📌 Adicionales sujetos a autorización.',
  '📅 ¿Te gustaría agendar una valoración el viernes a las 10:00 a.m.?',
].join('\n');

describe('CAL-036 cotización de WhatsApp', () => {
  it('prepara el Passat completo con cinco partidas, severidades y el total humano', async () => {
    const draft = extractHumanIntake(PASSAT, 2, 'fotos-passat');
    expect(draft.vehicle).toEqual({ make: 'Volkswagen', model: 'Passat', year: 2007, variant: 'B6 2.0T' });
    expect(draft.colors).toMatchObject({ exterior: 'blanco', exteriorSource: 'human_declaration' });
    expect(draft.lines.map((line) => [line.part, line.treatment, line.severity, line.severitySource, line.priceMxn])).toEqual([
      ['Fascia trasera', 'repair_paint', 'medio', 'human_declaration', 4000],
      ['Salpicadera trasera derecha', 'repair_paint', 'medio', 'human_declaration', 3600],
      ['Puerta trasera derecha', 'repair_paint', 'medio_fuerte', 'human_declaration', 4400],
      ['Puerta trasera izquierda', 'repair_paint', 'medio_fuerte', 'human_declaration', 4400],
      ['Ambos rines traseros', 'paint', 'medio_leve', 'human_declaration', 3900],
    ]);
    expect(draft.lines.map((line) => line.scope)).toEqual([null, null, null, null, 'Restauración y pintura']);
    expect(draft.totalMxn).toBe(20300);
    expect(draft.gaps).toEqual([]);
    expect(draft.conditions.map((line) => line.replace(/^[^\p{L}]+/u, ''))).toEqual([
      'Entrega aproximada de cinco días hábiles.',
      'Pintura en cabina presurizada.',
      'Materiales Sikkens.',
      'Igualación de tono.',
      'Garantía de un año por escrito.',
      'Molduras cromadas e instalación pendientes de cotización, sin incluirlas en el total.',
      'Adicionales sujetos a autorización.',
    ]);
    expect(draft.conditions.join('\n')).not.toMatch(/10:00|agendar/);
    expect(draft.channel).toBe('af');

    const env = stagingEnv();
    const photos = photosOf([minimalDecodablePng([180, 20, 30]), minimalDecodablePng([20, 40, 180])]);
    const prepared = await prepareHumanIntake(env, owner, { text: PASSAT, photos });
    expect(prepared.disposition).toBe('listo_para_revisar');
    expect(prepared.photoCount).toBe(2);
    expect(prepared.totalMxn).toBe(20300);
    expect(prepared.lines).toHaveLength(5);
    expect(prepared.notes).toEqual([]);
    const route = routed();
    const saved = await registerHumanIntake(env, owner, {
      text: PASSAT,
      photos,
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, photos: route.photos, severityFiles: route.severityFiles, clock: () => '2026-12-04T16:00:00.000Z' });
    expect(saved.disposition).toBe('registrado');
    expect(saved.recordId).toMatch(/^AF-/);
    expect(saved.recordId).not.toBe('AF-000024');
    const stored = JSON.parse(route.github.files.get(`data/cases/${saved.recordId}.json`)?.text ?? '{}');
    expect(stored.line_items.map((item: { part: string; price_mxn: number }) => [item.part, item.price_mxn])).toEqual([
      ['Fascia trasera', 4000],
      ['Salpicadera trasera derecha', 3600],
      ['Puerta trasera derecha', 4400],
      ['Puerta trasera izquierda', 4400],
      ['Ambos rines traseros', 3900],
    ]);
    expect(stored.visual_observations).toEqual([
      'La cotización declara restauración y pintura en Ambos rines traseros. El tratamiento canónico registrado es pintura.',
    ]);
    expect(stored.line_items.filter((item: { price_mxn: number }) => item.price_mxn === 3900)).toHaveLength(1);
    const notes = [...route.github.files.values()].map((file) => file.text).join('\n');
    expect(notes).toContain('"level": "medio"');
    expect(notes).toContain('"level": "medio_fuerte"');
    expect(notes).toContain('"level": "medio_leve"');
    const scales = [...route.github.files.entries()]
      .filter(([path]) => /\/SV-\d+\.json$/.test(path))
      .map(([, file]) => JSON.parse(file.text) as { level: string; scale_version: string; provenance: string });
    expect(scales.filter((item) => item.level === 'medio').every((item) => item.scale_version === 'severity-v2' && item.provenance === 'human_declaration')).toBe(true);
    expect(scales.filter((item) => item.level === 'medio_leve' || item.level === 'medio_fuerte').every((item) => item.scale_version === 'severity-v1' && item.provenance === 'human_declaration')).toBe(true);
    expect(notes).toContain('"provenance": "human_declaration"');
    expect(notes).not.toContain('AF-000024');
  });

  it('reconoce frases de Mazda, Honda, MG y Volkswagen sin inventar datos', () => {
    const mazda = extractHumanIntake('Mazda 3 2026 rojo\nFascia delantera reparación y pintura daño leve $3,800\nTotal: $3,800\n', 1, 'mazda');
    expect(mazda.vehicle).toMatchObject({ make: 'Mazda', model: '3', year: 2026, variant: null });
    expect(mazda.colors.exterior).toBe('rojo');
    expect(mazda.lines[0]).toMatchObject({ severity: 'leve', severitySource: 'human_declaration', priceMxn: 3800 });
    expect(mazda.gaps).toEqual([]);

    const honda = extractHumanIntake('Quisiera cotizar este daño en un Honda Civic 2018\nPuerta delantera derecha reparación y pintura medio $4,100\nTotal: $4,100\n', 0, 'honda');
    expect(honda.vehicle).toMatchObject({ make: 'Honda', model: 'Civic', year: 2018, variant: null });
    expect(honda.channel).toBe('rq');
    expect(honda.lines[0]).toMatchObject({ part: 'Puerta delantera derecha', severity: 'medio', severitySource: 'human_declaration' });

    const volkswagen = extractHumanIntake('Es un Volkswagen Passat 2.0T año 2007\nFascia trasera reparación y pintura medio $4,000\nTotal: $4,000\n', 0, 'vw');
    expect(volkswagen.vehicle).toEqual({ make: 'Volkswagen', model: 'Passat', year: 2007, variant: '2.0T' });

    const mg = extractHumanIntake('MG MG5 2024 gris\nFascia delantera reparación y pintura leve $2,000\nTotal: $2,000\n', 0, 'mg');
    expect(mg.vehicle).toMatchObject({ make: 'MG', model: 'MG5', year: 2024 });
    expect(mg.colors.exterior).toBe('gris');

    const labeled = extractHumanIntake('Vehículo: MG MG5\nColor exterior: Rojo\nFascia delantera\nPintura\nDaño leve\n$2,000\nTotal: $2,000\n', 0, 'mg-rotulo');
    expect(labeled.vehicle).toEqual({ make: 'MG', model: 'MG5', year: null, variant: null });
    const passatLabel = extractHumanIntake('Vehículo: Volkswagen Passat B6 2007\nFascia delantera\nReparación y pintura\nDaño leve\n$1,000\nTotal: $1,000\n', 0, 'passat-rotulo');
    expect(passatLabel.vehicle).toEqual({ make: 'Volkswagen', model: 'Passat', year: 2007, variant: 'B6' });
    const unnamed = extractHumanIntake('Vehículo: Sedán 2019\nFascia delantera\nReparación y pintura\nDaño leve\n$1,000\nTotal: $1,000\n', 0, 'sin-marca');
    expect(unnamed.vehicle).toEqual({ make: null, model: 'Sedán', year: 2019, variant: null });
    expect(labeled.colors.exterior).toBe('rojo');
    expect(labeled.gaps).toEqual([]);

    const bare = extractHumanIntake('Fascia delantera\nReparación y pintura\n$3,800\nTotal: $3,800\n', 0, 'sin-severidad');
    expect(bare.lines[0].severity).toBeNull();
    expect(bare.lines[0].severitySource).toBeNull();
    expect(bare.vehicle).toEqual({ make: null, model: null, year: null, variant: null });
  });

  it('pide corrección cuando el vehículo, el color, el total o el tratamiento no cierran', async () => {
    const clash = extractHumanIntake('Es un Volkswagen Passat año 2007\nEs un Mazda 3 año 2026\nFascia delantera reparación y pintura daño leve $1,000\nTotal: $1,000\n', 0, 'choque');
    expect(clash.gaps).toContain('vehiculo_contradictorio');
    expect(clash.vehicle.make).toBeNull();
    expect(clash.vehicle.year).toBeNull();
    expect(clash.notes.join('\n')).toMatch(/dos declaraciones/);

    const colors = extractHumanIntake('Volkswagen Passat B6 Blanco\nColor exterior: Negro\nFascia delantera reparación y pintura daño leve $1,000\nTotal: $1,000\n', 0, 'colores');
    expect(colors.gaps).toContain('color_contradictorio');
    expect(colors.colors.exterior).toBeNull();

    const missing = extractHumanIntake(PASSAT.replace('🔧 Ambos rines traseros, restauración y pintura, daño medio-leve: *$3,900*\n', ''), 1, 'incompleto');
    expect(missing.lines).toHaveLength(4);
    expect(missing.totalMxn).toBe(20300);
    expect(missing.gaps).toContain('total_distinto');
    expect(missing.notes.join('\n')).toMatch(/20,300/);
    expect(missing.notes.join('\n')).toMatch(/16,400/);
    expect(missing.notes.join('\n')).toMatch(/3,900/);

    const restore = extractHumanIntake('Ambos rines traseros, restauración, daño medio-leve: $3,900\nTotal estimado: $3,900\n', 0, 'restauracion');
    expect(restore.lines).toEqual([]);
    expect(restore.gaps).toContain('tratamiento_incompatible');
    expect(restore.totalMxn).toBe(3900);
    expect(restore.notes.join('\n')).toMatch(/Ambos rines traseros/);

    const phone = extractHumanIntake('Mazda 3 2020 rojo\nEl teléfono es 5512345678\nFascia delantera reparación y pintura daño leve $1,000\nTotal: $1,000\n', 0, 'telefono');
    expect(phone.gaps).toEqual(['dato_personal']);
    expect(phone.lines).toEqual([]);

    const open = extractHumanIntake('Fascia delantera\nReparación y pintura\n$3,800\nTotal: $3,800\n', 1, 'sin-nivel');
    expect(open.gaps).toEqual([]);
    expect(open.lines[0]).toMatchObject({ severity: null, severitySource: null, priceMxn: 3800 });
    const env = stagingEnv();
    const photos = photosOf([minimalDecodablePng([4, 8, 12])]);
    const prepared = await prepareHumanIntake(env, owner, { text: 'Fascia delantera\nReparación y pintura\n$3,800\nTotal: $3,800\n', photos });
    expect(prepared.disposition).toBe('listo_para_revisar');
    const route = routed();
    const saved = await registerHumanIntake(env, owner, {
      text: 'Fascia delantera\nReparación y pintura\n$3,800\nTotal: $3,800\n',
      photos,
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, photos: route.photos, severityFiles: route.severityFiles, clock: () => '2026-12-04T16:00:00.000Z' });
    expect(saved.disposition).toBe('registrado');
    expect(saved.severityApproval).toBe('no_aplica');
    const notes = [...route.github.files.values()].map((file) => file.text).join('\n');
    expect(notes).toContain('"status": "unknown"');
    expect(notes).toContain('"provenance": "insufficient_evidence"');
    expect(notes).toContain('"level": null');
    expect(notes).not.toContain('authorized_intake');
    expect(notes).toContain('"price_mxn": 3800');

    const schedule = extractHumanIntake('Fascia delantera reparación y pintura daño leve $1,000\n¿Agendamos el viernes a las 10:00 a.m.?\nTotal: $1,000\n', 0, 'cita');
    expect(schedule.lines).toEqual([expect.objectContaining({ part: 'Fascia delantera', priceMxn: 1000 })]);
    expect(schedule.totalMxn).toBe(1000);
    expect(schedule.gaps).toEqual([]);
  });
});

const MG5 = [
  'MG 5 2024 negro',
  'Reparación y pintura de estribo derecho daño medio: $2,900.00',
  'Garantía de un año por escrito.',
].join('\n');

describe('CAL-038 piezas fuera de catálogo', () => {
  it('prepara el MG 5 con el estribo declarado, el importe entero y dos fotografías', async () => {
    const draft = extractHumanIntake(MG5, 2, 'fotos-mg5');
    expect(draft.vehicle).toEqual({ make: 'MG', model: '5', year: 2024, variant: null });
    expect(draft.colors).toMatchObject({ exterior: 'negro', exteriorSource: 'human_declaration' });
    expect(draft.lines).toEqual([expect.objectContaining({
      part: 'estribo derecho',
      treatment: 'repair_paint',
      severity: 'medio',
      severitySource: 'human_declaration',
      priceMxn: 2900,
      partNormalization: 'pending',
    })]);
    expect(draft.totalMxn).toBe(2900);
    expect(draft.gaps).toEqual([]);
    expect(draft.channel).toBe('af');
    expect(draft.conditions.join('\n')).toMatch(/Garantía de un año/);
    expect(draft.lines[0].part).not.toMatch(/daño|medio/);

    const env = stagingEnv({ CALIBRATION_INTAKE_MODEL: 'on' });
    const calls = { model: 0 };
    const photos = photosOf([minimalDecodablePng([12, 12, 12]), minimalDecodablePng([30, 30, 30])]);
    const prepared = await prepareHumanIntake(env, owner, { text: MG5, photos }, {
      model: async () => {
        calls.model += 1;
        return { lines: [{ part: 'pieza inventada', treatment: 'paint', priceMxn: 1 }] };
      },
    });
    expect(calls.model).toBe(0);
    expect(prepared.disposition).toBe('listo_para_revisar');
    expect(prepared.externalCalls).toEqual({ github: 0, cloudinary: 0, model: 0 });
    expect(prepared.photoCount).toBe(2);
    const route = routed();
    const saved = await registerHumanIntake(env, owner, {
      text: MG5,
      photos,
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, photos: route.photos, severityFiles: route.severityFiles, clock: () => '2026-12-04T18:00:00.000Z' });
    expect(saved.disposition).toBe('registrado');
    expect(saved.recordId).not.toBe('AF-000024');
    const stored = JSON.parse(route.github.files.get(`data/cases/${saved.recordId}.json`)?.text ?? '{}');
    expect(stored.line_items).toEqual([expect.objectContaining({ part: 'estribo derecho', price_mxn: 2900, treatment: 'repair_paint' })]);
    expect(stored.visual_observations).toEqual([
      'La cotización declara la pieza estribo derecho. No hay equivalencia canónica; la normalización queda pendiente.',
    ]);
    expect(JSON.stringify(stored)).not.toContain('rocker');
    const again = await registerHumanIntake(env, owner, {
      text: MG5,
      photos,
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, photos: route.photos, severityFiles: route.severityFiles, clock: () => '2026-12-04T18:00:00.000Z' });
    expect(again.disposition).toBe('ya_existe');
    expect(again.recordId).toBe(saved.recordId);
  });

  it('conserva piezas libres, precios .00 y distingue lo ambiguo', () => {
    const mixed = extractHumanIntake([
      'Mazda 3 2015 rojo',
      'Reparación y pintura de fascia delantera daño leve: $3,800',
      'Pintura de marco de puerta izquierda daño leve: $1,800.00',
      'Sustitución de soporte de fascia: $900',
      'Montaje y pintura de moldura lateral delantera daño fuerte: 1500 MXN',
      'Restauración y pintura de costado de batea daño medio-fuerte: $2,200',
      'Restauración y pintura de ambos rines traseros daño medio-leve: $3,900',
      'Total: $14,100.00',
    ].join('\n'), 1, 'mixto');
    expect(mixed.lines.map((line) => [line.part, line.treatment, line.severity, line.priceMxn, line.partNormalization])).toEqual([
      ['fascia delantera', 'repair_paint', 'leve', 3800, 'canonical'],
      ['marco de puerta izquierda', 'paint', 'leve', 1800, 'pending'],
      ['soporte de fascia', 'replace', null, 900, 'pending'],
      ['moldura lateral delantera', 'mount_and_paint', 'fuerte', 1500, 'pending'],
      ['costado de batea', 'paint', 'medio_fuerte', 2200, 'pending'],
      ['ambos rines traseros', 'paint', 'medio_leve', 3900, 'canonical'],
    ]);
    expect(mixed.lines.find((line) => line.part === 'ambos rines traseros')?.scope).toBe('Restauración y pintura');
    expect(mixed.totalMxn).toBe(14100);
    expect(mixed.gaps).toEqual([]);
    expect(mixed.colors.exterior).toBe('rojo');

    const plain = extractHumanIntake('Estribo derecho, reparación y pintura, daño medio: $2900.00\n', 0, 'plano');
    expect(plain.lines[0]).toMatchObject({ part: 'Estribo derecho', priceMxn: 2900, partNormalization: 'pending' });
    expect(plain.totalMxn).toBe(2900);
    expect(plain.gaps).toEqual([]);

    const cents = extractHumanIntake('Reparación y pintura de estribo derecho: $2,900.50\n', 0, 'centavos');
    expect(cents.lines).toEqual([]);
    expect(cents.gaps).toContain('precio_no_entero');
    expect(cents.totalMxn).toBeNull();
    expect(cents.notes.join('\n')).toMatch(/centavos/);

    const unknown = extractHumanIntake('Barnizado de estribo derecho: $2,900\n', 0, 'barniz');
    expect(unknown.lines).toEqual([]);
    expect(unknown.gaps).toContain('tratamiento_incompatible');
    expect(unknown.notes.join('\n')).toMatch(/estribo derecho/);

    const joined = extractHumanIntake('Reparación y pintura de estribo y fascia: $2,900\n', 0, 'y');
    expect(joined.lines).toEqual([]);
    expect(joined.gaps).toContain('pieza_ambigua');

    const ambiguous = extractHumanIntake('Reparación y pintura de estribo o salpicadera: $2,900\n', 0, 'o');
    expect(ambiguous.lines).toEqual([]);
    expect(ambiguous.gaps).toContain('pieza_ambigua');
    expect(ambiguous.notes.join('\n')).toMatch(/estribo o salpicadera/);

    const scope = extractHumanIntake('Reparación y pintura de estribo derecho, incluyendo retiro de pintura deteriorada, daño medio: $2,900\nTotal: $2,900\n', 0, 'incluye');
    expect(scope.lines).toEqual([expect.objectContaining({ part: 'estribo derecho', priceMxn: 2900 })]);
    expect(scope.lines.map((line) => line.part).join('\n')).not.toMatch(/retiro|deteriorada/);

    const wrong = extractHumanIntake('Reparación y pintura de estribo derecho daño medio: $2,900\nTotal: $3,000\n', 0, 'distinto');
    expect(wrong.lines).toHaveLength(1);
    expect(wrong.totalMxn).toBe(3000);
    expect(wrong.gaps).toContain('total_distinto');

    const noise = extractHumanIntake('El vehículo necesita atención\n$5000\nGarantía de un año.\n', 0, 'ruido');
    expect(noise.lines).toEqual([]);
    expect(noise.gaps).toContain('extraccion_insuficiente');
  });

  it('no descarta una partida con precio ni completa el total con las demás', async () => {
    const text = [
      'Mazda 3 2015 rojo',
      'Reparación y pintura de fascia delantera daño leve: $3,800',
      'Reparación y pintura de estribo derecho daño medio: $2,900',
      'Barnizado de marco de puerta izquierda: $1,500',
      'Reparación y pintura de estribo o salpicadera: $900',
      '$700',
    ].join('\n');
    const draft = extractHumanIntake(text, 1, 'parcial');
    expect(draft.lines.map((line) => [line.part, line.priceMxn, line.partNormalization])).toEqual([
      ['fascia delantera', 3800, 'canonical'],
      ['estribo derecho', 2900, 'pending'],
    ]);
    expect(draft.totalMxn).toBeNull();
    expect(draft.gaps).toEqual(expect.arrayContaining(['tratamiento_incompatible', 'pieza_ambigua', 'partida_no_leida']));
    expect(draft.notes.join('\n')).toMatch(/Barnizado de marco de puerta izquierda: \$1,500/);
    expect(draft.notes.join('\n')).toMatch(/estribo o salpicadera/);
    expect(draft.notes.join('\n')).toMatch(/\$700/);
    expect(draft.notes.join('\n')).toMatch(/no se calcula con las partidas restantes/);

    const declared = extractHumanIntake(`${text}\nTotal: $6,700\n`, 1, 'parcial-total');
    expect(declared.lines).toHaveLength(2);
    expect(declared.totalMxn).toBe(6700);
    expect(declared.gaps).toContain('extraccion_incompleta');
    expect(declared.notes.join('\n')).toMatch(/importe sin interpretar/);

    const env = stagingEnv();
    const photos = photosOf([minimalDecodablePng([9, 9, 9])]);
    const prepared = await prepareHumanIntake(env, owner, { text, photos });
    expect(prepared.disposition).toBe('requiere_correccion');
    expect(prepared.totalMxn).toBeNull();
    const route = routed();
    const blocked = await registerHumanIntake(env, owner, {
      text,
      photos,
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, photos: route.photos, severityFiles: route.severityFiles, clock: () => '2026-12-04T18:30:00.000Z' });
    expect(blocked.disposition).toBe('requiere_correccion');
    expect(blocked.recordId).toBeUndefined();
    expect([...route.github.files.keys()].filter((path) => path.startsWith('data/cases/AF-') && path !== 'data/cases/AF-000001.json')).toEqual([]);

    const clear = extractHumanIntake([
      'Mazda 3 2015 rojo',
      'Reparación y pintura de fascia delantera daño leve: $3,800',
      'Reparación y pintura de estribo derecho daño medio: $2,900.00',
      'Total: $6,700',
    ].join('\n'), 1, 'claras');
    expect(clear.lines.map((line) => line.part)).toEqual(['fascia delantera', 'estribo derecho']);
    expect(clear.lines[1].partNormalization).toBe('pending');
    expect(clear.totalMxn).toBe(6700);
    expect(clear.gaps).toEqual([]);
  });

  it('solo acepta una propuesta de modelo cuando el texto la sostiene', async () => {
    const source = 'Pieza: estribo derecho\nReparación y pintura\n$2,900';
    expect(readGroundedExtraction({
      lines: [{ part: 'cofre inventado', treatment: 'paint', priceMxn: 2900 }],
    }, source)).toEqual([]);
    expect(readGroundedExtraction({
      validated: true,
      lines: [{ part: 'estribo derecho', treatment: 'repair_paint', priceMxn: 2900 }],
    }, source)).toEqual([]);
    const grounded = readGroundedExtraction({
      lines: [{ part: 'estribo derecho', treatment: 'repair_paint', priceMxn: 2900, severity: 'medio' }],
    }, source);
    expect(grounded).toEqual([]);
    const accepted = readGroundedExtraction({
      lines: [{ part: 'estribo derecho', treatment: 'repair_paint', priceMxn: 2900 }],
    }, source);
    expect(accepted).toEqual([expect.objectContaining({
      part: 'estribo derecho',
      treatment: 'repair_paint',
      priceMxn: 2900,
      partNormalization: 'pending',
    })]);

    const env = stagingEnv({ CALIBRATION_INTAKE_MODEL: 'on' });
    let calls = 0;
    const prepared = await prepareHumanIntake(env, owner, { text: source }, {
      model: async () => {
        calls += 1;
        return { lines: [{ part: 'estribo derecho', treatment: 'repair_paint', priceMxn: 2900 }] };
      },
    });
    expect(calls).toBe(1);
    expect(prepared.externalCalls.model).toBe(1);
    expect(prepared.lines).toEqual([expect.objectContaining({ part: 'estribo derecho', priceMxn: 2900 })]);
    expect(prepared.totalMxn).toBe(2900);
    expect(prepared.disposition).toBe('listo_para_revisar');

    const rejected = await prepareHumanIntake(env, owner, { text: source }, {
      model: async () => ({ lines: [{ part: 'puerta inventada', treatment: 'paint', priceMxn: 2900 }] }),
    });
    expect(rejected.lines).toEqual([]);
    expect(rejected.disposition).toBe('requiere_correccion');
  });
});

const JETTA = [
  'Volkswagen Jetta GLI MK6 2013, rojo.',
  'Refacción de puerta trasera derecha: $4,500.',
  'Montaje y pintura de puerta trasera derecha: $4,000.',
  'Reparación y pintura de puerta delantera derecha, daño medio-fuerte: $4,500.',
  'Reparación y pintura de salpicadera trasera derecha, daño fuerte: $6,500.',
  'Total: $19,500 MXN.',
  'La puerta trasera derecha original tiene daño fuerte e irrecuperable.',
  'Se requiere sustituirla por una refacción genérica de alta calidad, sin daño.',
  'El importe de la refacción es un precio estimado al cliente que incluye el incremento comercial de AutoFix por conseguirla.',
  'No es el costo real de compra del taller.',
].join('\n');

describe('CAL-042 refacción y viabilidad', () => {
  it('separa la pieza original de la refacción y conserva los cuatro importes', () => {
    const draft = extractHumanIntake(JETTA, 0, '');
    expect(draft.channel).toBe('rq');
    expect(draft.vehicle).toMatchObject({ make: 'Volkswagen', model: 'Jetta GLI', year: 2013, variant: 'MK6' });
    expect(draft.colors.exterior).toBe('rojo');
    expect(draft.gaps).toEqual([]);
    expect(draft.totalMxn).toBe(19500);
    expect(draft.lines.map((line) => [line.part, line.treatment, line.priceMxn])).toEqual([
      ['puerta trasera derecha', 'replace', 4500],
      ['puerta trasera derecha', 'mount_and_paint', 4000],
      ['puerta delantera derecha', 'repair_paint', 4500],
      ['salpicadera trasera derecha', 'repair_paint', 6500],
    ]);
    const replacement = draft.lines[0];
    const mount = draft.lines[1];
    expect(replacement.charge).toBe('replacement_part');
    expect(replacement.severity).toBeNull();
    expect(replacement.replacementKind).toBe('generic_high_quality');
    expect(replacement.replacementCondition).toBe('new_undamaged');
    expect(replacement.priceBasis).toBe('customer_estimate');
    expect(replacement.commercialMarkupIncluded).toBe(true);
    expect(mount.treatment).toBe('mount_and_paint');
    expect(mount.severity).toBe('fuerte');
    expect(mount.severityRole).toBe('original_zone');
    expect(mount.severitySource).toBe('human_declaration');
    expect(draft.lines[2]).toMatchObject({ severity: 'medio_fuerte', severitySource: 'human_declaration', zoneViability: 'unknown', charge: 'work', priceMxn: 4500 });
    expect(draft.lines[3]).toMatchObject({ severity: 'fuerte', zoneViability: 'unknown', charge: 'work' });
    expect(draft.zones).toEqual([
      expect.objectContaining({ part: 'puerta trasera derecha', viability: 'non_repairable', originalSeverity: 'fuerte', authorizedTreatment: 'replace' }),
    ]);
    expect(JSON.stringify(draft)).not.toContain('acquisition_cost');
    expect(extractHumanIntake(JETTA, 1, 'foto').channel).toBe('af');
    expect(extractHumanIntake(JETTA, 0, '').sourceKey).toBe(draft.sourceKey);
  });

  it('no infiere irrecuperable ni da por nueva una refacción genérica', () => {
    const priced = extractHumanIntake([
      'Puerta trasera derecha, refacción genérica: $4,500',
      'Montaje y pintura de puerta trasera derecha: $4,000',
      'Total: $8,500',
    ].join('\n'), 0, 'generica');
    expect(priced.lines.map((line) => line.priceMxn)).toEqual([4500, 4000]);
    expect(priced.lines[0].replacementKind).toBeNull();
    expect(priced.lines[0].replacementCondition).toBeNull();
    expect(priced.lines[0].zoneViability).toBe('unknown');
    expect(priced.totalMxn).toBe(8500);

    const oem = extractHumanIntake([
      'Refacción OEM de puerta delantera izquierda: $3,000',
      'Montaje y pintura de puerta delantera izquierda: $2,000',
      'Total: $5,000',
    ].join('\n'), 0, 'oem');
    expect(oem.lines[0]).toMatchObject({ replacementKind: 'oem', replacementCondition: null, zoneViability: 'unknown', priceBasis: 'unknown' });
    expect(oem.lines[1].treatment).toBe('mount_and_paint');

    const repairable = extractHumanIntake([
      'Reparación y pintura de cofre, daño leve: $3,000',
      'El cofre es reparable.',
      'Total: $3,000',
    ].join('\n'), 0, 'reparable');
    expect(repairable.lines[0]).toMatchObject({ treatment: 'repair_paint', severity: 'leve', zoneViability: 'repairable', priceMxn: 3000 });
    expect(repairable.lines[0].charge).toBe('work');

    const plain = extractHumanIntake('Reparación y pintura de salpicadera trasera derecha, daño fuerte: $6,500\nTotal: $6,500\n', 0, 'fuerte');
    expect(plain.lines[0]).toMatchObject({ severity: 'fuerte', zoneViability: 'unknown', charge: 'work', priceMxn: 6500 });
    expect(plain.zones).toEqual([]);
  });

  it('registra RQ y AF sin fusionar importes ni duplicar la oportunidad', async () => {
    const env = stagingEnv();
    const route = routed();
    const interventions = interventionMemory();
    const before = route.github.files.get('data/cases/AF-000001.json')?.text;
    const prepared = await prepareHumanIntake(env, owner, { text: JETTA });
    expect(prepared.disposition).toBe('listo_para_revisar');
    const saved = await registerHumanIntake(env, owner, {
      text: JETTA,
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, severityFiles: route.severityFiles, interventionFiles: interventions, clock: () => '2026-12-04T18:00:00.000Z' });
    expect(saved.recordId).toMatch(/^RQ-/);
    expect(saved.photoArchive).toBe('sin_fotografias');
    const quotePath = `data/repairs/quotes/${saved.recordId}.json`;
    const quoteText = route.github.files.get(quotePath)?.text ?? '';
    const quote = JSON.parse(quoteText);
    expect(quote.lines.map((line: { role: string; labor: string | null; prices: { quoted: { amount_mxn: number } } }) => [
      line.role,
      line.labor,
      line.prices.quoted.amount_mxn,
    ])).toEqual([
      ['part', null, 4500],
      ['labor', 'mount_and_paint', 4000],
      ['labor', 'repair', 4500],
      ['labor', 'repair', 6500],
    ]);
    expect(quote.quoted_total_mxn).toBe(19500);
    expect(quoteText).not.toContain('customer_estimate');
    expect(quoteText).not.toContain('non_repairable');
    expect(quoteText).not.toContain('acquisition_cost');
    const note = presentPartIntervention([...interventions.files.values()][0]?.content ?? '', saved.recordId ?? '');
    expect(note?.zones[0]).toMatchObject({ viability: 'non_repairable', originalSeverity: 'fuerte', authorizedTreatment: 'replace', provenance: 'human_declaration' });
    expect(note?.parts[0]).toMatchObject({
      lineId: 'L01',
      kind: 'generic_high_quality',
      condition: 'new_undamaged',
      priceBasis: 'customer_estimate',
      commercialMarkupIncluded: true,
      amountMxn: 4500,
    });
    expect(JSON.stringify(note)).not.toContain('authenticated_owner');
    expect(JSON.stringify(note)).not.toContain('acquisition_cost');
    const again = await importPartIntervention(interventions, saved.recordId ?? '', extractHumanIntake(JETTA, 0, ''), owner);
    expect(again.status).toBe('already_recorded');
    expect(route.github.files.get(quotePath)?.text).toBe(quoteText);
    const repeated = await registerHumanIntake(env, owner, {
      text: JETTA,
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, severityFiles: route.severityFiles, interventionFiles: interventions, clock: () => '2026-12-04T18:00:00.000Z' });
    expect(repeated.disposition).toBe('ya_existe');
    expect(repeated.recordId).toBe(saved.recordId);

    const visual = routed();
    const visualNotes = interventionMemory();
    const photos = photosOf([minimalDecodablePng([12, 18, 24])]);
    const visualPrepared = await prepareHumanIntake(env, owner, { text: JETTA, photos });
    const visualSaved = await registerHumanIntake(env, owner, {
      text: JETTA,
      photos,
      reviewToken: visualPrepared.reviewToken,
      intakeReviewed: true,
    }, { transport: visual.transport, photos: visual.photos, severityFiles: visual.severityFiles, interventionFiles: visualNotes, clock: () => '2026-12-04T18:00:00.000Z' });
    expect(visualSaved.recordId).toMatch(/^AF-/);
    expect(visualSaved.recordId).not.toBe(saved.recordId);
    expect(visual.github.files.get('data/cases/AF-000001.json')?.text).toBe(before);
    const stored = JSON.parse(visual.github.files.get(`data/cases/${visualSaved.recordId}.json`)?.text ?? '{}');
    expect(stored.line_items.map((line: { treatment: string; price_mxn: number; damage_severity: string }) => [line.treatment, line.price_mxn, line.damage_severity])).toEqual([
      ['replace', 4500, 'unknown'],
      ['mount_and_paint', 4000, 'unknown'],
      ['repair_paint', 4500, 'unknown'],
      ['repair_paint', 6500, 'unknown'],
    ]);
    const severityText = [...visual.github.files.entries()].filter(([path]) => path.includes('/annotations/severity/')).map(([, file]) => file.text).join('\n');
    expect(severityText).toContain('"line_id": "L02"');
    expect(severityText).not.toContain('"line_id": "L01"');
    const storedNote = [...visualNotes.files.values()][0]?.content;
    await expect(importPartIntervention(visualNotes, visualSaved.recordId ?? '', extractHumanIntake(JETTA, 1, 'foto'), { ...owner, role: 'agent' })).rejects.toMatchObject({ code: 'forbidden' });
    expect([...visualNotes.files.values()][0]?.content).toBe(storedNote);
  });
});

const WHATSAPP_JETTA = [
  'Volkswagen Jetta GLI MK6 2013, rojo.',
  'Refacción de puerta trasera derecha: $4,500.',
  'Montaje y pintura de puerta trasera derecha: $4,000.',
  'Reparación y pintura de puerta delantera derecha, daño medio-fuerte: $4,500.',
  'Reparación y pintura de salpicadera trasera derecha, daño fuerte: $6,500.',
  'Total: $19,500 MXN.',
  'Puerta trasera derecha daño fuerte viabilidad: no reparable',
  'Se requiere sustituirla por una refacción genérica de alta calidad, sin daño.',
  'El importe de la refacción es un precio estimado al cliente que incluye el incremento comercial de AutoFix por conseguirla. No es el costo real de compra del taller.',
].join('\n');

describe('CAL-042C negaciones de viabilidad', () => {
  it('lee el texto de WhatsApp «no reparable» como non_repairable de la pieza original', () => {
    const draft = extractHumanIntake(WHATSAPP_JETTA, 0, '');
    expect(draft.gaps).toEqual([]);
    expect(draft.totalMxn).toBe(19500);
    expect(draft.lines.map((line) => [line.part, line.treatment, line.priceMxn])).toEqual([
      ['puerta trasera derecha', 'replace', 4500],
      ['puerta trasera derecha', 'mount_and_paint', 4000],
      ['puerta delantera derecha', 'repair_paint', 4500],
      ['salpicadera trasera derecha', 'repair_paint', 6500],
    ]);
    expect(draft.lines[0].priceMxn + draft.lines[1].priceMxn).toBe(8500);
    expect(draft.lines[0]).toMatchObject({
      charge: 'replacement_part',
      severity: null,
      replacementKind: 'generic_high_quality',
      replacementCondition: 'new_undamaged',
      priceBasis: 'customer_estimate',
      commercialMarkupIncluded: true,
    });
    expect(draft.lines[1]).toMatchObject({ severity: 'fuerte', severityRole: 'original_zone', severitySource: 'human_declaration' });
    expect(draft.zones).toEqual([
      expect.objectContaining({
        part: 'puerta trasera derecha',
        viability: 'non_repairable',
        originalSeverity: 'fuerte',
        authorizedTreatment: 'replace',
      }),
    ]);
    expect(JSON.stringify(draft)).not.toContain('acquisition_cost');
  });

  it('distingue negación, afirmación, incertidumbre y sustitución sin viabilidad', () => {
    const door = (tail: string) => extractHumanIntake([
      'Refacción de puerta trasera derecha: $4,500',
      'Montaje y pintura de puerta trasera derecha: $4,000',
      'Total: $8,500',
      tail,
    ].join('\n'), 0, tail);
    expect(door('La puerta trasera derecha es irreparable.').zones[0].viability).toBe('non_repairable');
    expect(door('La puerta trasera derecha no se puede reparar.').zones[0].viability).toBe('non_repairable');
    expect(door('La puerta trasera derecha no puede repararse.').zones[0].viability).toBe('non_repairable');
    expect(door('La puerta trasera derecha requiere sustitución por daño irrecuperable.').zones[0]).toMatchObject({
      viability: 'non_repairable',
      authorizedTreatment: 'replace',
    });
    expect(door('La puerta trasera derecha es reparable.').zones[0].viability).toBe('repairable');
    expect(door('Puerta trasera derecha viabilidad incierta.').zones[0].viability).toBe('uncertain');
    expect(door('Se requiere sustituir la puerta trasera derecha.').zones[0].viability).toBe('unknown');

    const followUp = extractHumanIntake([
      'Reparación y pintura de cofre, daño leve: $3,000',
      'No se puede reparar.',
      'Total: $3,000',
    ].join('\n'), 0, 'seguir');
    expect(followUp.gaps).toEqual([]);
    expect(followUp.lines[0]).toMatchObject({ part: 'cofre', treatment: 'repair_paint', priceMxn: 3000, severity: 'leve', zoneViability: 'non_repairable' });

    const aboutTheNewPart = door('La refacción no es reparable.');
    expect(aboutTheNewPart.zones[0].viability).toBe('unknown');
    expect(aboutTheNewPart.lines[0].severity).toBeNull();
  });

  it('bloquea una contradicción y acepta el texto corregido', async () => {
    const env = stagingEnv();
    const contradictory = [
      'Reparación y pintura de cofre, daño leve: $3,000',
      'El cofre es reparable.',
      'El cofre no es reparable.',
      'Total: $3,000',
    ].join('\n');
    const blocked = await prepareHumanIntake(env, owner, { text: contradictory });
    expect(blocked.disposition).toBe('requiere_correccion');
    expect(blocked.gaps).toContain('viabilidad_contradictoria');
    expect(blocked.notes.join('\n')).toContain('Hay dos viabilidades distintas para cofre');
    expect(blocked.lines[0].zoneViability).toBe('unknown');
    expect(blocked.lines[0].priceMxn).toBe(3000);
    const interventions = interventionMemory();
    const refused = await registerHumanIntake(env, owner, {
      text: contradictory,
      reviewToken: blocked.reviewToken,
      intakeReviewed: true,
    }, { interventionFiles: interventions });
    expect(refused.disposition).toBe('requiere_correccion');
    expect(interventions.files.size).toBe(0);

    const corrected = await prepareHumanIntake(env, owner, { text: [
      'Reparación y pintura de cofre, daño leve: $3,000',
      'El cofre no es reparable.',
      'Total: $3,000',
    ].join('\n') });
    expect(corrected.disposition).toBe('listo_para_revisar');
    expect(corrected.gaps).toEqual([]);
    expect(corrected.lines[0].zoneViability).toBe('non_repairable');
    expect(corrected.reviewToken).not.toBe(blocked.reviewToken);
  });

  it('guarda non_repairable en la anotación y repetir el registro no lo cambia', async () => {
    const env = stagingEnv();
    const route = routed();
    const interventions = interventionMemory();
    const prepared = await prepareHumanIntake(env, owner, { text: WHATSAPP_JETTA });
    expect(prepared.disposition).toBe('listo_para_revisar');
    expect(prepared.lines[0]).toMatchObject({ severity: null, zoneViability: 'non_repairable' });
    expect(prepared.lines[1]).toMatchObject({ severity: 'fuerte', zoneViability: 'non_repairable' });
    const saved = await registerHumanIntake(env, owner, {
      text: WHATSAPP_JETTA,
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, severityFiles: route.severityFiles, interventionFiles: interventions, clock: () => '2026-12-04T18:00:00.000Z' });
    expect(saved.recordId).toMatch(/^RQ-/);
    const stored = JSON.parse([...interventions.files.values()][0]?.content ?? '{}');
    const zone = stored.zones.find((item: { current: boolean }) => item.current);
    expect(zone).toMatchObject({
      viability: 'non_repairable',
      original_severity: 'fuerte',
      authorized_treatment: 'replace',
      provenance: 'human_declaration',
      authorization: 'authorized_intake',
    });
    expect(stored.parts.every((item: object) => !Object.prototype.hasOwnProperty.call(item, 'viability'))).toBe(true);
    expect(stored.parts[0]).toMatchObject({ kind: 'generic_high_quality', condition: 'new_undamaged', price_basis: 'customer_estimate', amount_mxn: 4500 });
    const quote = JSON.parse(route.github.files.get(`data/repairs/quotes/${saved.recordId}.json`)?.text ?? '{}');
    expect(quote.lines.map((line: { prices: { quoted: { amount_mxn: number } } }) => line.prices.quoted.amount_mxn)).toEqual([4500, 4000, 4500, 6500]);
    expect(quote.quoted_total_mxn).toBe(19500);
    const again = await importPartIntervention(interventions, saved.recordId ?? '', extractHumanIntake(WHATSAPP_JETTA, 0, ''), owner);
    expect(again.status).toBe('already_recorded');
    const repeated = await registerHumanIntake(env, owner, {
      text: WHATSAPP_JETTA,
      reviewToken: prepared.reviewToken,
      intakeReviewed: true,
    }, { transport: route.transport, severityFiles: route.severityFiles, interventionFiles: interventions, clock: () => '2026-12-04T18:00:00.000Z' });
    expect(repeated.disposition).toBe('ya_existe');
    expect(repeated.recordId).toBe(saved.recordId);
  });
});

function interventionMemory(): InterventionFiles & { files: Map<string, { content: string; sha: string }> } {
  const files = new Map<string, { content: string; sha: string }>();
  return {
    files,
    async read(path) {
      return files.get(path) ?? null;
    },
    async write(path, content, sha) {
      const current = files.get(path);
      if ((sha == null) !== (current == null) || (sha != null && current?.sha !== sha)) throw new Error('conflict');
      const next = `iv-${files.size + 1}`;
      files.set(path, { content, sha: next });
      return next;
    },
  };
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body) >>> 0, 0);
  return Buffer.concat([length, body, checksum]);
}
