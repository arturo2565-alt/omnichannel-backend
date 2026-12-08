import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { CalibrationCloudinaryArchive, type CloudinaryGateway } from './calibration-cloudinary-archive';
import {
  CALIBRATION_DIAGNOSTIC_ENVIRONMENT_ID,
  CALIBRATION_DIAGNOSTIC_PROJECT_ID,
  CALIBRATION_DIAGNOSTIC_SERVICE_ID,
} from './calibration-diagnose';
import { CalibrationValidationError } from './calibration-case';
import {
  assertRealImportRequest,
  importCalibrationCase,
  loadCalibrationImportFile,
  prepareCalibrationImport,
  readCalibrationImportDocument,
} from './calibration-import';
import { readCalibrationImport } from './calibration-import-main';
import { imageContainsPersonalMetadata, minimalDecodablePng } from './calibration-image-archive.service';
import { memoryGithub } from '../../test/calibration-memory-github';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const first = minimalDecodablePng([16, 32, 48]);
const second = minimalDecodablePng([1, 2, 3]);
const PROTECTED = '{"case_id":"AF-000001","photo_refs":[],"photo_archive_status":"pending_private_archive"}\n';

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
    CALIBRATION_GITHUB_APP_ID: '12345',
    CALIBRATION_GITHUB_INSTALLATION_ID: '67890',
    CALIBRATION_GITHUB_APP_PRIVATE_KEY: pem,
    ...overrides,
  };
}

function tokenPayload() {
  return {
    token: 'ghs_installation_token_one',
    expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    permissions: { contents: 'write', metadata: 'read' },
    repository_selection: 'selected',
  };
}

function quote(price = 1250, key = 'autofix-sim-0001') {
  return {
    source_case_key: key,
    quoted_at: null,
    human_verified: true as const,
    vehicle: {
      make: 'Mazda',
      make_evidence: 'customer_provided',
      model: '3',
      model_evidence: 'customer_provided',
      year: 2019,
      year_evidence: 'customer_provided',
      variant: null,
    },
    line_items: [
      {
        line_id: 'L1',
        part: 'salpicadera delantera derecha',
        treatment: 'repair_paint',
        price_mxn: price,
        damage_severity: 'unknown',
        validation: 'human_confirmed',
      },
    ],
    visual_observations: [],
    images: [first, second],
  };
}

function seed(github: ReturnType<typeof memoryGithub>) {
  github.files.set('data/cases/AF-000001.json', { sha: 'case-000001', text: PROTECTED });
}

function archive() {
  const stored = new Map<string, Buffer>();
  const uploads: string[] = [];
  let failures = 0;
  let succeedBeforeFailure = 0;
  const gateway: CloudinaryGateway = {
    async uploadAuthenticated({ publicId, bytes }) {
      if (succeedBeforeFailure > 0) {
        succeedBeforeFailure -= 1;
      } else if (failures > 0) {
        failures -= 1;
        throw new Error('provider rejected the asset');
      }
      stored.set(publicId, Buffer.from(bytes));
      uploads.push(publicId);
      return {
        assetId: 'asset-import',
        publicId,
        version: 21,
        bytes: bytes.length,
        format: 'png',
        type: 'authenticated',
        resourceType: 'image',
      };
    },
    async downloadAuthenticated({ publicId }) {
      const bytes = stored.get(publicId);
      if (!bytes) throw new Error('missing asset');
      return bytes;
    },
  };
  return {
    uploads,
    photos: new CalibrationCloudinaryArchive(gateway),
    fail(count: number) {
      failures = count;
    },
    failAfter(successes: number) {
      succeedBeforeFailure = successes;
      failures = 1;
    },
  };
}

function routed(github = memoryGithub(), mutate?: (method: string, url: string) => Response | null) {
  seed(github);
  const calls: string[] = [];
  const transport: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${url}`);
    const early = mutate?.(method, url);
    if (early) return early;
    if (method === 'POST' && url.includes('/access_tokens')) return response(201, tokenPayload());
    if (method === 'GET' && url.includes('/installation/repositories')) {
      return response(200, {
        total_count: 1,
        repositories: [{ full_name: 'arturo2565-alt/pegazuz-calibration-data' }],
      });
    }
    return github.transport(input, init);
  };
  return { github, calls, transport };
}

describe('CAL-011A private human import', () => {
  it('keeps real writes on the authorized paths', () => {
    const prefix = 'https://api.github.com/repos/arturo2565-alt/pegazuz-calibration-data/contents/';
    expect(() => assertRealImportRequest('GET', `${prefix}data/index.json?ref=main`)).not.toThrow();
    expect(() => assertRealImportRequest('GET', `${prefix}data/cases/AF-000001.json?ref=main`)).not.toThrow();
    expect(() => assertRealImportRequest('PUT', `${prefix}data/index.json`)).not.toThrow();
    expect(() => assertRealImportRequest('GET', `${prefix}data/cases/AF-000002.json?ref=main`)).not.toThrow();
    expect(() => assertRealImportRequest('GET', `${prefix}data/cases/AF-000003.json?ref=main`)).not.toThrow();
    expect(() => assertRealImportRequest('PUT', `${prefix}data/cases/AF-000004.json`)).not.toThrow();
    expect(() => assertRealImportRequest('PUT', `${prefix}data/photos/AF-000004/IMG-000001.json`)).not.toThrow();
    expect(() => assertRealImportRequest('PUT', `${prefix}data/cases/AF-000001.json`)).toThrow('Calibration import refused a request');
    expect(() => assertRealImportRequest('PUT', `${prefix}data/cases/AF-000002.json`)).toThrow('Calibration import refused a request');
    expect(() => assertRealImportRequest('PUT', `${prefix}data/cases/AF-000003.json`)).toThrow('Calibration import refused a request');
    expect(() => assertRealImportRequest('PUT', `${prefix}data/photos/AF-000002/IMG-000001.json`)).toThrow('Calibration import refused a request');
    expect(() => assertRealImportRequest('PUT', `${prefix}data/photos/AF-000003/IMG-000001.json`)).toThrow('Calibration import refused a request');
    expect(() => assertRealImportRequest('PUT', `${prefix}data/probes/index.json`)).toThrow('Calibration import refused a request');
    expect(() => assertRealImportRequest('PUT', `${prefix}data/cases/AF-900001.json`)).toThrow('Calibration import refused a request');
    expect(() => assertRealImportRequest('PUT', `${prefix}data/photos/AF-900001/IMG-000001.json`)).toThrow('Calibration import refused a request');
    expect(() => assertRealImportRequest('PUT', `${prefix}data/annotations/severity/visual/AF-000010/SV-000001.json`)).not.toThrow();
    expect(() => assertRealImportRequest('GET', `${prefix}data/annotations/severity/index.json?ref=main`)).not.toThrow();
    expect(() => assertRealImportRequest('PUT', `${prefix}data/annotations/severity/visual/AF-000001/SV-000001.json`)).toThrow('Calibration import refused a request');
    expect(() => assertRealImportRequest('PUT', `${prefix}data/annotations/severity/repairs/CQ-000001/SV-000001.json`)).toThrow('Calibration import refused a request');
  });

  it('records a verified quote and two original photographs', async () => {
    const route = routed();
    const photos = archive();
    const report = await importCalibrationCase(stagingEnv(), quote(), {
      transport: route.transport,
      photos: photos.photos,
      clock: () => '2026-11-10T18:00:00.000Z',
    });
    expect(report).toMatchObject({
      result: 'ok',
      status: 'created',
      caseId: 'AF-000004',
      sourceKey: 'autofix-sim-0001',
      photoRefs: ['IMG-000001', 'IMG-000002'],
      duplicateImages: 0,
      contentMatch: true,
      manifestMatch: true,
      photoArchiveStatus: 'archived_private',
      realCaseCountBefore: 1,
      realCaseCountAfter: 2,
      protectedCaseUnchanged: true,
    });
    expect(photos.uploads).toEqual([
      expect.stringMatching(/^pegazuz_calibration\/AF-000004\//),
      expect.stringMatching(/^pegazuz_calibration\/AF-000004\//),
    ]);
    expect(route.github.files.get('data/cases/AF-000001.json')?.text).toBe(PROTECTED);
    expect(route.github.files.has('data/cases/AF-000002.json')).toBe(false);
    expect(route.github.files.has('data/cases/AF-000003.json')).toBe(false);
    expect([...route.github.files.keys()].some((path) => path.startsWith('data/probes/'))).toBe(false);
    expect(report.provenance).toBe('operator_local_folder');
    expect(report.cameraOriginal).toBe(false);
    expect(report.severity).toBeUndefined();
    expect(report.enriched).toBeUndefined();
    expect([...route.github.files.keys()].some((path) => path.includes('annotations'))).toBe(false);
  });

  it('repeats the same source key without another case or photograph', async () => {
    const route = routed();
    const photos = archive();
    const deps = { transport: route.transport, photos: photos.photos, clock: () => '2026-11-10T18:00:00.000Z' };
    await importCalibrationCase(stagingEnv(), quote(), deps);
    const repeated = await importCalibrationCase(stagingEnv(), { ...quote(), images: [first, second, first] }, deps);
    expect(repeated).toMatchObject({
      result: 'ok',
      status: 'already_exists',
      caseId: 'AF-000004',
      photoRefs: ['IMG-000001', 'IMG-000002'],
      duplicateImages: 1,
      realCaseCountAfter: 2,
      protectedCaseUnchanged: true,
    });
    expect(photos.uploads).toHaveLength(2);
    expect(route.github.files.has('data/cases/AF-000003.json')).toBe(false);
  });

  it('rejects an invalid quote and an invalid photograph before any write', async () => {
    const route = routed();
    const photos = archive();
    const invalidQuote = await importCalibrationCase(stagingEnv(), {
      ...quote(0),
    }, { transport: route.transport, photos: photos.photos });
    const invalidImage = await importCalibrationCase(stagingEnv(), {
      ...quote(),
      images: [Buffer.from([0xff, 0xd8, 0xff, 0x0a, 0x10, 0x01])],
    }, { transport: route.transport, photos: photos.photos });
    const personal = await importCalibrationCase(stagingEnv(), {
      ...quote(),
      line_items: [{ ...quote().line_items[0], part: 'cliente@example.com' }],
    }, { transport: route.transport, photos: photos.photos });
    expect(invalidQuote.category).toBe('invalid');
    expect(invalidImage.category).toBe('invalid');
    expect(personal.category).toBe('invalid');
    expect(route.calls).toHaveLength(0);
    expect(photos.uploads).toHaveLength(0);
    expect(route.github.files.has('data/cases/AF-000002.json')).toBe(false);
  });

  it('keeps the case after an upload failure and recovers it without a new id', async () => {
    const route = routed();
    const photos = archive();
    photos.fail(1);
    const deps = {
      transport: route.transport,
      photos: photos.photos,
      clock: () => '2026-11-10T18:00:00.000Z',
      maxTransientAttempts: 0,
    };
    const failed = await importCalibrationCase(stagingEnv(), quote(), deps);
    expect(failed).toMatchObject({
      result: 'error',
      category: 'partial',
      status: 'partial',
      caseId: 'AF-000004',
      storageFailure: 'upload_rejected',
      realCaseCountAfter: 2,
      protectedCaseUnchanged: true,
    });
    expect(route.github.files.has('data/photos/AF-000004/IMG-000001.json')).toBe(false);
    expect(route.github.files.has('data/cases/AF-000002.json')).toBe(false);
    expect(route.github.files.has('data/cases/AF-000003.json')).toBe(false);
    photos.fail(0);
    const recovered = await importCalibrationCase(stagingEnv(), quote(), deps);
    expect(recovered).toMatchObject({
      result: 'ok',
      status: 'already_exists',
      caseId: 'AF-000004',
      photoArchiveStatus: 'archived_private',
      realCaseCountAfter: 2,
    });
    expect(route.github.files.has('data/cases/AF-000003.json')).toBe(false);
  });

  it('keeps the case after a manifest failure and links it on the next run', async () => {
    const route = routed(memoryGithub(), (method, url) => {
      if (method === 'PUT' && url.includes('/contents/data/photos/')) return response(500, { message: 'unavailable' });
      return null;
    });
    const photos = archive();
    const failed = await importCalibrationCase(stagingEnv(), quote(), {
      transport: route.transport,
      photos: photos.photos,
      clock: () => '2026-11-10T18:00:00.000Z',
      maxTransientAttempts: 0,
    });
    expect(failed).toMatchObject({
      result: 'error',
      category: 'partial',
      caseId: 'AF-000004',
      protectedCaseUnchanged: true,
    });
    const open = routed(route.github);
    const recovered = await importCalibrationCase(stagingEnv(), quote(), {
      transport: open.transport,
      photos: photos.photos,
      clock: () => '2026-11-10T18:00:00.000Z',
    });
    expect(recovered).toMatchObject({
      result: 'ok',
      caseId: 'AF-000004',
      photoRefs: ['IMG-000001', 'IMG-000002'],
      realCaseCountAfter: 2,
      protectedCaseUnchanged: true,
    });
    expect(route.github.files.has('data/cases/AF-000003.json')).toBe(false);
    expect(route.github.files.get('data/cases/AF-000001.json')?.text).toBe(PROTECTED);
  });

  it('stops when the source key already records a different observation', async () => {
    const route = routed();
    const photos = archive();
    const deps = { transport: route.transport, photos: photos.photos, clock: () => '2026-11-10T18:00:00.000Z' };
    await importCalibrationCase(stagingEnv(), quote(), deps);
    const conflict = await importCalibrationCase(stagingEnv(), quote(1800), deps);
    const reserved = await importCalibrationCase(stagingEnv(), quote(1250, 'probe-cal-010-001'), deps);
    const protectedKey = await importCalibrationCase(stagingEnv(), quote(1250, 'seed-case-000001'), deps);
    expect(conflict).toMatchObject({ category: 'conflict', protectedCaseUnchanged: true });
    expect(reserved.category).toBe('conflict');
    expect(protectedKey).toMatchObject({ category: 'conflict', protectedCaseUnchanged: true });
    expect(photos.uploads).toHaveLength(2);
    expect(route.github.files.has('data/cases/AF-000003.json')).toBe(false);
    expect(route.calls.filter((call) => call.startsWith('PUT ') && call.includes('AF-000001'))).toHaveLength(0);
    expect(route.calls.some((call) => call.includes('data/probes') || call.includes('cal010-probe') || call.includes('cal008-probe'))).toBe(false);
  });

  it('reads photographs only from the import directory', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(() => {
      throw new Error('external write');
    });
    const root = mkdtempSync(join(tmpdir(), 'cal-011b-'));
    const outside = mkdtempSync(join(tmpdir(), 'cal-011b-outside-'));
    const marker = 'OUTSIDE-CANARY-PATH';
    try {
      writeFileSync(join(root, 'frente.png'), first);
      writeFileSync(join(outside, 'secret.png'), Buffer.from(marker));
      writeFileSync(join(root, 'caso.json'), JSON.stringify({ ...quote(), images: ['frente.png'] }));
      const loaded = loadCalibrationImportFile(join(root, 'caso.json'));
      expect(loaded.images).toHaveLength(1);
      expect(JSON.stringify(loaded.quote)).not.toContain(root);
      expect(JSON.stringify(loaded.quote)).not.toContain('frente.png');
      const route = routed();
      const stored = await importCalibrationCase(stagingEnv(), { ...quote(), images: loaded.images }, {
        transport: route.transport,
        photos: archive().photos,
        clock: () => '2026-11-10T18:00:00.000Z',
      });
      expect(stored).toMatchObject({ result: 'ok', caseId: 'AF-000004', protectedCaseUnchanged: true });
      expect(JSON.stringify(stored)).not.toContain(basename(root));
      for (const file of route.github.files.values()) {
        expect(file.text).not.toContain(basename(root));
        expect(file.text).not.toContain(marker);
        expect(file.text).not.toContain('/Users');
        expect(file.text).not.toContain('https://');
        expect(file.text).not.toContain('ghs_');
      }
      expect(route.calls.every((call) => call.includes('https://api.github.com/'))).toBe(true);

      writeFileSync(join(root, 'absolute.json'), JSON.stringify({ ...quote(), images: [join(outside, 'secret.png')] }));
      writeFileSync(join(root, 'parent.json'), JSON.stringify({ ...quote(), images: [`../${outside.split('/').pop()}/secret.png`] }));
      writeFileSync(join(root, 'missing.json'), JSON.stringify({ ...quote(), images: ['ausente.png'] }));
      writeFileSync(join(root, 'corrupt.json'), JSON.stringify({ ...quote(), images: ['roto.png'] }));
      writeFileSync(join(root, 'roto.png'), Buffer.from('not-an-image'));
      symlinkSync(join(outside, 'secret.png'), join(root, 'enlace.png'));
      writeFileSync(join(root, 'symlink.json'), JSON.stringify({ ...quote(), images: ['enlace.png'] }));
      mkdirSync(join(outside, 'album'));
      symlinkSync(join(outside, 'album'), join(root, 'album'));
      writeFileSync(join(root, 'linked-dir.json'), JSON.stringify({ ...quote(), images: ['album/secret.png'] }));
      symlinkSync(join(root, 'caso.json'), join(root, 'caso-enlace.json'));

      for (const file of ['absolute.json', 'parent.json', 'symlink.json', 'linked-dir.json', 'caso-enlace.json']) {
        let message = '';
        try {
          readCalibrationImportDocument(join(root, file));
        } catch (err) {
          message = err instanceof Error ? err.message : '';
        }
        expect(message).toContain('must stay inside');
        expect(message).not.toContain(marker);
        expect(message).not.toContain(outside);
        expect(message).not.toContain(root);
      }
      expect(() => readCalibrationImportDocument(join(root, 'missing.json'))).toThrow('missing or unreadable');
      expect(() => loadCalibrationImportFile(join(root, 'corrupt.json'))).toThrow('Unsupported calibration image content');
      const hidden = await readCalibrationImport(stagingEnv(), join(root, 'absolute.json'));
      expect(JSON.stringify(hidden)).toBe('{"service":"calibration-import","result":"error","category":"invalid"}');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('rejects personal data before any write and keeps it out of the report', async () => {
    const route = routed();
    const phone = await importCalibrationCase(stagingEnv(), {
      ...quote(),
      line_items: [{ ...quote().line_items[0], part: '5512345678' }],
    }, { transport: route.transport, photos: archive().photos });
    const vin = () => prepareCalibrationImport(quote(1250, '1HGCM82633A004352'));
    const plate = () => prepareCalibrationImport({
      ...quote(),
      visual_observations: ['ABC-123-D'],
    });
    const named = () => prepareCalibrationImport({ ...quote(), vehicle: { ...quote().vehicle, nombre: 'Ana' } });
    expect(phone.category).toBe('invalid');
    expect(JSON.stringify(phone)).not.toContain('5512345678');
    expect(vin).toThrow(CalibrationValidationError);
    expect(plate).toThrow(CalibrationValidationError);
    expect(named).toThrow(CalibrationValidationError);
    expect(route.calls).toHaveLength(0);
    expect(route.github.files.has('data/cases/AF-000002.json')).toBe(false);
  });

  it('reads a local file and stays outside the public ingest', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'cal-011a-'));
    writeFileSync(join(folder, 'frente.png'), first);
    writeFileSync(join(folder, 'caso.json'), JSON.stringify({
      ...quote(),
      images: ['frente.png'],
    }));
    const loaded = loadCalibrationImportFile(join(folder, 'caso.json'));
    expect(loaded.quote.vehicle.make).toBe('Mazda');
    expect(loaded.quote.vehicle.year).toBe(2019);
    expect(loaded.images).toHaveLength(1);
    const blocked = await importCalibrationCase(stagingEnv({ CALIBRATION_INGEST_ENABLED: 'true' }), quote());
    expect(blocked.category).toBe('flags');
    const source = readFileSync(join(__dirname, 'calibration-import.ts'), 'utf8');
    expect(source).toContain('new CalibrationGithubWriter');
    expect(source).toContain('new CalibrationCloudinaryArchive');
    expect(source).not.toContain('CalibrationProbeWriter');
    expect(source).not.toContain('createCal010PhotoArchive');
    expect(source).not.toContain('@Controller');
    expect(readFileSync(join(__dirname, '../app.module.ts'), 'utf8')).not.toContain('CalibrationModule');
    const pkg = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['import:calibration-case']).toBe('node dist/calibration/calibration-import-run.js');
  });

  it('reports the wrong target without changing the Jest exit code', async () => {
    const exitCodeBefore = process.exitCode;
    const report = await readCalibrationImport({}, undefined);
    expect(report).toEqual({ service: 'calibration-import', result: 'error', category: 'wrong_target' });
    expect(process.exitCode).toBe(exitCodeBefore);
    const child = await runWriteCli();
    expect(child.code).toBe(1);
    expect(child.stdout).toContain('"category":"wrong_target"');
    expect(child.stdout).not.toContain('https://');
    expect(child.stdout).not.toContain('ghs_');
    expect(process.exitCode).toBe(exitCodeBefore);
  }, 20_000);
});

function photos(count: number): Buffer[] {
  return Array.from({ length: count }, (_item, index) => minimalDecodablePng([
    (index % 200) + 1,
    (index % 7) + 1,
    (index % 11) + 1,
  ]));
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body) >>> 0, 0);
  return Buffer.concat([length, body, checksum]);
}

function pngWithText(keyword: string, value: string): Buffer {
  const base = minimalDecodablePng([4, 5, 6]);
  const iendAt = base.length - 12;
  const text = Buffer.concat([Buffer.from(keyword), Buffer.from([0]), Buffer.from(value)]);
  return Buffer.concat([base.subarray(0, iendAt), pngChunk('tEXt', text), base.subarray(iendAt)]);
}

function gpsExifChunk(): Buffer {
  const tiff = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x25, 0x88, 0x04, 0x00, 0x01, 0x00,
    0x00, 0x00, 0x1a, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00,
  ]);
  return pngChunk('eXIf', tiff);
}

describe('CAL-013 variable photographs', () => {
  it('archives one through thirty unique photographs in stable order', async () => {
    for (const count of [1, 4, 5, 10, 15, 20, 30]) {
      const route = routed();
      const stored = archive();
      const images = photos(count);
      const report = await importCalibrationCase(stagingEnv(), { ...quote(1250, `autofix-sim-${count}`), images }, {
        transport: route.transport,
        photos: stored.photos,
        clock: () => '2026-11-11T18:00:00.000Z',
      });
      expect(report).toMatchObject({
        result: 'ok',
        status: 'created',
        caseId: 'AF-000004',
        photoRefs: Array.from({ length: count }, (_item, index) => `IMG-${String(index + 1).padStart(6, '0')}`),
        duplicateImages: 0,
        photoArchiveStatus: 'archived_private',
        provenance: 'operator_local_folder',
        cameraOriginal: false,
        realCaseCountAfter: 2,
      });
      expect(stored.uploads).toHaveLength(count);
      expect(route.github.files.has('data/cases/AF-000002.json')).toBe(false);
      expect(route.github.files.has('data/cases/AF-000003.json')).toBe(false);
      expect(route.github.files.has('data/cases/AF-000005.json')).toBe(false);
      const body = JSON.parse(route.github.files.get('data/cases/AF-000004.json')?.text ?? '{}') as {
        photo_refs?: string[];
        photo_archive_status?: string;
      };
      expect(body.photo_archive_status).toBe('archived_private');
      expect(body.photo_refs).toHaveLength(count);
    }
  });

  it('rejects thirty-one photographs and an invalid cap before any write', async () => {
    const route = routed();
    const stored = archive();
    const tooMany = await importCalibrationCase(stagingEnv(), { ...quote(), images: photos(31) }, {
      transport: route.transport,
      photos: stored.photos,
    });
    const raised = await importCalibrationCase(stagingEnv({ CALIBRATION_IMPORT_MAX_PHOTOS: '31' }), quote(), {
      transport: route.transport,
      photos: stored.photos,
    });
    const lowered = await importCalibrationCase(stagingEnv({ CALIBRATION_IMPORT_MAX_PHOTOS: '2' }), {
      ...quote(),
      images: photos(3),
    }, { transport: route.transport, photos: stored.photos });
    expect(readFileSync(join(__dirname, '../chat/chat.service.ts'), 'utf8')).toContain(
      'private static readonly VISION_MAX_CHUNK_SIZE = 4',
    );
    expect(readFileSync(join(__dirname, 'calibration-ingest.service.ts'), 'utf8')).toContain(
      'export const CALIBRATION_MAX_IMAGES = 8',
    );
    expect(tooMany.category).toBe('incomplete');
    expect(raised.category).toBe('invalid');
    expect(lowered.category).toBe('incomplete');
    expect(route.calls).toHaveLength(0);
    expect(stored.uploads).toHaveLength(0);
    expect(route.github.files.has('data/cases/AF-000004.json')).toBe(false);
  });

  it('rejects an oversized file from its directory entry before reading the bytes', () => {
    const root = mkdtempSync(join(tmpdir(), 'cal-013-size-'));
    writeFileSync(join(root, 'grande.png'), Buffer.alloc(200, 7));
    writeFileSync(join(root, 'caso.json'), JSON.stringify({ ...quote(), images: ['grande.png'] }));
    expect(() => readCalibrationImportDocument(join(root, 'caso.json'), {
      minPhotos: 1,
      maxPhotos: 30,
      maxPhotoBytes: 100,
      maxTotalBytes: 80 * 1024 * 1024,
    })).toThrow('photograph safety limit');
  });

  it('rejects a total volume above the configured cap', async () => {
    const route = routed();
    const report = await importCalibrationCase(stagingEnv({
      CALIBRATION_IMPORT_MAX_PHOTO_BYTES: '80',
      CALIBRATION_IMPORT_MAX_TOTAL_BYTES: '100',
    }), quote(), {
      transport: route.transport,
      photos: archive().photos,
    });
    expect(report.category).toBe('incomplete');
    expect(route.calls).toHaveLength(0);
  });

  it('keeps a fifteen-photo case pending when the eighth upload fails and then finishes it', async () => {
    const route = routed();
    const stored = archive();
    stored.failAfter(7);
    const images = photos(15);
    const deps = {
      transport: route.transport,
      photos: stored.photos,
      clock: () => '2026-11-11T18:00:00.000Z',
      maxTransientAttempts: 0,
    };
    const failed = await importCalibrationCase(stagingEnv(), { ...quote(1250, 'autofix-sim-fifteen'), images }, deps);
    const pending = JSON.parse(route.github.files.get('data/cases/AF-000004.json')?.text ?? '{}') as {
      photo_refs?: string[];
      photo_archive_status?: string;
    };
    expect(failed).toMatchObject({
      result: 'error',
      category: 'partial',
      caseId: 'AF-000004',
      photoArchiveStatus: 'pending_private_archive',
      storageFailure: 'upload_rejected',
    });
    expect(pending.photo_archive_status).toBe('pending_private_archive');
    expect(pending.photo_refs).toEqual([]);
    expect(stored.uploads).toHaveLength(7);
    for (let index = 1; index <= 7; index += 1) {
      expect(route.github.files.has(`data/photos/AF-000004/IMG-${String(index).padStart(6, '0')}.json`)).toBe(true);
    }
    expect(route.github.files.has('data/photos/AF-000004/IMG-000008.json')).toBe(false);
    const recovered = await importCalibrationCase(stagingEnv(), { ...quote(1250, 'autofix-sim-fifteen'), images }, deps);
    expect(recovered).toMatchObject({
      result: 'ok',
      status: 'already_exists',
      caseId: 'AF-000004',
      photoArchiveStatus: 'archived_private',
      photoRefs: Array.from({ length: 15 }, (_item, index) => `IMG-${String(index + 1).padStart(6, '0')}`),
    });
    expect(stored.uploads).toHaveLength(15);
    expect(route.github.files.has('data/cases/AF-000005.json')).toBe(false);
    const repeated = await importCalibrationCase(stagingEnv(), { ...quote(1250, 'autofix-sim-fifteen'), images }, deps);
    expect(repeated).toMatchObject({ result: 'ok', status: 'already_exists', caseId: 'AF-000004' });
    expect(stored.uploads).toHaveLength(15);
  });

  it('stops a changed order or checksum without another case', async () => {
    const route = routed();
    const stored = archive();
    stored.failAfter(1);
    const images = photos(2);
    const deps = {
      transport: route.transport,
      photos: stored.photos,
      clock: () => '2026-11-11T18:00:00.000Z',
      maxTransientAttempts: 0,
    };
    const failed = await importCalibrationCase(stagingEnv(), { ...quote(1250, 'autofix-sim-order'), images }, deps);
    expect(failed.photoArchiveStatus).toBe('pending_private_archive');
    const conflict = await importCalibrationCase(stagingEnv(), {
      ...quote(1250, 'autofix-sim-order'),
      images: [images[1], images[0]],
    }, deps);
    expect(conflict.category).toBe('conflict');
    const pending = JSON.parse(route.github.files.get('data/cases/AF-000004.json')?.text ?? '{}') as {
      photo_archive_status?: string;
    };
    expect(pending.photo_archive_status).toBe('pending_private_archive');
    expect(stored.uploads).toHaveLength(1);
    expect(route.github.files.has('data/cases/AF-000005.json')).toBe(false);
  });

  it('counts duplicate photographs once and keeps the first position', async () => {
    const route = routed();
    const stored = archive();
    const images = photos(3);
    const report = await importCalibrationCase(stagingEnv(), {
      ...quote(1250, 'autofix-sim-dupes'),
      images: [images[0], images[1], images[0], images[2]],
    }, {
      transport: route.transport,
      photos: stored.photos,
      clock: () => '2026-11-11T18:00:00.000Z',
    });
    expect(report).toMatchObject({
      result: 'ok',
      duplicateImages: 1,
      photoRefs: ['IMG-000001', 'IMG-000002', 'IMG-000003'],
    });
    const first = JSON.parse(route.github.files.get('data/photos/AF-000004/IMG-000001.json')?.text ?? '{}') as {
      content_sha256?: string;
    };
    expect(first.content_sha256).toBe(createHash('sha256').update(images[0]).digest('hex'));
    expect(stored.uploads).toHaveLength(3);
  });

  it('leaves a completed case unchanged when a later import differs', async () => {
    const route = routed();
    const stored = archive();
    const deps = {
      transport: route.transport,
      photos: stored.photos,
      clock: () => '2026-11-11T18:00:00.000Z',
    };
    await importCalibrationCase(stagingEnv(), { ...quote(1250, 'autofix-sim-closed'), images: photos(2) }, deps);
    const before = route.github.files.get('data/cases/AF-000004.json')?.text;
    const conflict = await importCalibrationCase(stagingEnv(), {
      ...quote(1250, 'autofix-sim-closed'),
      images: photos(3),
    }, deps);
    expect(conflict.category).toBe('conflict');
    expect(route.github.files.get('data/cases/AF-000004.json')?.text).toBe(before);
    expect(stored.uploads).toHaveLength(2);
    expect(route.github.files.has('data/cases/AF-000005.json')).toBe(false);
  });

  it('rejects detectable personal metadata and keeps the received bytes', () => {
    const clean = minimalDecodablePng([8, 8, 8]);
    const authored = pngWithText('Author', 'Ana');
    const located = (() => {
      const base = minimalDecodablePng([8, 9, 10]);
      const iendAt = base.length - 12;
      return Buffer.concat([base.subarray(0, iendAt), gpsExifChunk(), base.subarray(iendAt)]);
    })();
    expect(imageContainsPersonalMetadata(clean)).toBe(false);
    expect(imageContainsPersonalMetadata(authored)).toBe(true);
    expect(imageContainsPersonalMetadata(located)).toBe(true);
    const root = mkdtempSync(join(tmpdir(), 'cal-013-meta-'));
    writeFileSync(join(root, 'frente.png'), authored);
    writeFileSync(join(root, 'caso.json'), JSON.stringify({ ...quote(), images: ['frente.png'] }));
    const loaded = readCalibrationImportDocument(join(root, 'caso.json'));
    expect(loaded.images?.[0]?.equals(authored)).toBe(true);
    const prepared = prepareCalibrationImport(loaded);
    expect(prepared.images).toEqual([]);
    expect(prepared.privacy.withheld).toBe(1);
    expect(prepared.quote.line_items[0]?.price_mxn).toBe(1250);
    const route = routed();
    const photos = archive();
    return importCalibrationCase(stagingEnv(), { ...quote(), images: [authored] }, {
      transport: route.transport,
      photos: photos.photos,
    }).then((report) => {
      const stored = route.github.files.get('data/cases/AF-000004.json')?.text ?? '';
      expect(report).toMatchObject({
        result: 'ok',
        status: 'created',
        caseId: 'AF-000004',
        photoArchiveStatus: 'pending_private_archive',
        privacy: { state: 'pending', withheld: 1, anonymizedCopy: 'offered' },
      });
      expect(stored).toContain('"price_mxn": 1250');
      expect(stored).not.toContain('Ana');
      expect(photos.uploads).toEqual([]);
      expect([...route.github.files.keys()].some((path) => path.startsWith('data/photos/'))).toBe(false);
    });
  });
});

describe('CAL-027 human quote authority', () => {
  const depsOf = (route: ReturnType<typeof routed>, photos = archive()) => ({
    transport: route.transport,
    photos: photos.photos,
    clock: () => '2026-11-17T19:30:00.000Z',
    store: photos,
  });

  it('keeps the declared side, the price, and a pending human severity', async () => {
    const route = routed();
    const deps = depsOf(route);
    const report = await importCalibrationCase(stagingEnv(), {
      ...quote(8500, 'autofix-sim-lado-001'),
      line_items: [
        {
          line_id: 'L1',
          part: 'salpicadera trasera izquierda',
          treatment: 'repair_paint',
          price_mxn: 8500,
          damage_severity: 'unknown',
          validation: 'human_confirmed',
          visual_part: 'salpicadera trasera izquierda',
        },
        {
          line_id: 'L2',
          part: 'fascia delantera',
          treatment: 'repair_paint',
          price_mxn: 6300,
          damage_severity: 'unknown',
          validation: 'human_confirmed',
        },
      ],
      operator_statement: 'Reparación y pintura de salpicadera trasera derecha: $8,500. Daño medio-leve. Fascia delantera: daño fuerte.',
      severity: [{ lineId: 'L1', assessment: 'visual_inference', level: 'leve' }],
    }, deps);
    const stored = route.github.files.get('data/cases/AF-000004.json')?.text ?? '';
    const notes = [...route.github.files.values()].map((file) => file.text).filter((text) => (
      text.includes('"annotation_id"') && !text.includes('"items"') && !text.includes('"records"')
    ));
    expect(report).toMatchObject({ result: 'ok', enriched: true, caseId: 'AF-000004' });
    expect(stored).toContain('"part": "salpicadera trasera derecha"');
    expect(stored).not.toContain('salpicadera trasera izquierda');
    expect(stored).toContain('"price_mxn": 8500');
    expect(stored).toContain('"price_mxn": 6300');
    expect(stored).toContain('"treatment": "repair_paint"');
    expect(stored).toContain('Posible discrepancia visual');
    expect(stored).toContain('No es un hecho confirmado');
    expect(notes).toHaveLength(2);
    expect(notes.join('\n')).toContain('"provenance": "human_declaration"');
    expect(notes.join('\n')).toContain('"level": "medio_leve"');
    expect(notes.join('\n')).toContain('"scale_version": "severity-v1"');
    expect(notes.join('\n')).toContain('"level": "fuerte"');
    expect(notes.join('\n')).toContain('"scale_version": "severity-v2"');
    expect(notes.join('\n')).not.toContain('"provenance": "visual_inference"');
    expect(notes.join('\n')).not.toContain('"status": "validated"');
    expect(deps.store.uploads).toHaveLength(2);
  });

  it('links a clean photograph later without rewriting the quote', async () => {
    const route = routed();
    const photos = archive();
    const deps = depsOf(route, photos);
    const authored = pngWithText('Author', 'Ana');
    const input = { ...quote(8500, 'autofix-sim-privacidad-001'), images: [authored] };
    const held = await importCalibrationCase(stagingEnv(), input, deps);
    const stored = route.github.files.get('data/cases/AF-000004.json')?.text;
    expect(held.privacy).toEqual({ state: 'pending', withheld: 1, anonymizedCopy: 'offered' });
    expect(held.photoArchiveStatus).toBe('pending_private_archive');
    expect(photos.uploads).toEqual([]);
    expect(stored).toContain('"price_mxn": 8500');
    expect(stored).not.toContain('Ana');
    const linked = await importCalibrationCase(stagingEnv(), {
      ...input,
      images: [minimalDecodablePng([9, 9, 9])],
    }, deps);
    expect(linked).toMatchObject({
      result: 'ok',
      status: 'already_exists',
      caseId: 'AF-000004',
      photoArchiveStatus: 'archived_private',
      contentMatch: true,
      manifestMatch: true,
    });
    expect(linked.privacy).toBeUndefined();
    expect(route.github.files.get('data/cases/AF-000004.json')?.text).toContain('"price_mxn": 8500');
    expect(photos.uploads).toHaveLength(1);
    expect([...route.github.files.values()].map((file) => file.text).join('\n')).not.toContain('Ana');
  });
});

describe('CAL-021C severity on visual import', () => {
  const depsOf = (route: ReturnType<typeof routed>) => ({
    transport: route.transport,
    photos: archive().photos,
    clock: () => '2026-11-17T16:00:00.000Z',
  });

  it('records a proposed visual classification and leaves the price untouched', async () => {
    const route = routed();
    const input = {
      ...quote(3600, 'autofix-sim-severidad-001'),
      line_items: [{
        line_id: 'L1',
        part: 'puerta delantera derecha',
        treatment: 'repair_paint',
        price_mxn: 3600,
        damage_severity: 'unknown',
        validation: 'human_confirmed',
      }],
      severity: [{ lineId: 'L1', assessment: 'visual_inference', level: 'medio' }],
    };
    const report = await importCalibrationCase(stagingEnv(), input, depsOf(route));
    const stored = route.github.files.get('data/cases/AF-000004.json')?.text ?? '';
    const annotation = [...route.github.files.entries()].find(([path]) => path.endsWith('SV-000001.json'))?.[1].text ?? '';
    expect(report).toMatchObject({
      result: 'ok',
      status: 'created',
      caseId: 'AF-000004',
      enriched: true,
      severity: { status: 'recorded', enriched: true, subjectId: 'AF-000004' },
    });
    expect(report.severity?.items[0]).toMatchObject({
      lineId: 'L1',
      zoneId: 'af:L1',
      status: 'recorded',
    });
    expect(stored).toContain('"price_mxn": 3600');
    expect(stored).toContain('"damage_severity": "unknown"');
    expect(annotation).toContain('"status": "proposed"');
    expect(annotation).toContain('"provenance": "visual_inference"');
    expect(annotation).toContain('"level": "medio"');
    expect(annotation).toContain('"scale_version": "severity-v2"');
    expect(annotation).not.toContain('validated');
    expect(annotation).not.toContain('3600');
    expect(route.github.files.get('data/cases/AF-000001.json')?.text).toBe(PROTECTED);
  });

  it('keeps several damaged zones apart and a human declaration pending', async () => {
    const route = routed();
    const input = {
      ...quote(2000, 'autofix-sim-severidad-002'),
      line_items: [
        {
          line_id: 'L1',
          part: 'puerta delantera derecha',
          treatment: 'repair_paint',
          price_mxn: 1200,
          damage_severity: 'unknown',
          validation: 'human_confirmed',
        },
        {
          line_id: 'L2',
          part: 'puerta delantera izquierda',
          treatment: 'repair_paint',
          price_mxn: 800,
          damage_severity: 'unknown',
          validation: 'human_confirmed',
        },
      ],
      severity: [
        { lineId: 'L1', assessment: 'visual_inference', level: 'medio' },
        { lineId: 'L2', assessment: 'human_declaration', level: 'leve' },
      ],
    };
    const report = await importCalibrationCase(stagingEnv(), input, depsOf(route));
    const notes = [...route.github.files.entries()]
      .filter(([path]) => /SV-\d{6}\.json$/.test(path))
      .map(([, file]) => file.text);
    expect(report.enriched).toBe(true);
    expect(report.severity?.items.map((item) => item.zoneId)).toEqual(['af:L1', 'af:L2']);
    expect(notes).toHaveLength(2);
    expect(notes.join('\n')).toContain('"provenance": "human_declaration"');
    expect(notes.join('\n')).not.toContain('"status": "validated"');
    expect(route.github.files.get('data/cases/AF-000004.json')?.text).toContain('"price_mxn": 1200');
  });

  it('keeps the case when the annotation write fails and completes it on retry', async () => {
    let blocked = true;
    const route = routed(memoryGithub(), (method, url) => (
      blocked && method === 'PUT' && url.includes('/annotations/severity/')
        ? response(503, { message: 'unavailable' })
        : null
    ));
    const input = {
      ...quote(1250, 'autofix-sim-severidad-003'),
      severity: [{ lineId: 'L1', assessment: 'visual_inference', level: 'medio' }],
    };
    const failed = await importCalibrationCase(stagingEnv(), input, depsOf(route));
    const stored = route.github.files.get('data/cases/AF-000004.json')?.text;
    expect(failed).toMatchObject({ result: 'ok', status: 'created', enriched: false });
    expect(failed.severity?.status).toBe('pending');
    expect([...route.github.files.keys()].some((path) => path.includes('/annotations/severity/'))).toBe(false);
    blocked = false;
    const recovered = await importCalibrationCase(stagingEnv(), input, depsOf(route));
    expect(recovered).toMatchObject({ result: 'ok', status: 'already_exists', enriched: true });
    expect(recovered.severity?.status).toBe('recorded');
    expect(route.github.files.get('data/cases/AF-000004.json')?.text).toBe(stored);
    expect([...route.github.files.keys()].filter((path) => /SV-\d{6}\.json$/.test(path))).toHaveLength(1);
  });

  it('repeats an identical proposal and refuses a different one without rewriting the case', async () => {
    const route = routed();
    const input = {
      ...quote(1250, 'autofix-sim-severidad-004'),
      severity: [{ lineId: 'L1', assessment: 'visual_inference', level: 'fuerte' }],
    };
    const deps = depsOf(route);
    await importCalibrationCase(stagingEnv(), input, deps);
    const stored = route.github.files.get('data/cases/AF-000004.json')?.text;
    const repeated = await importCalibrationCase(stagingEnv(), input, deps);
    expect(repeated.severity?.status).toBe('already_recorded');
    expect(repeated.enriched).toBe(true);
    const changed = await importCalibrationCase(stagingEnv(), {
      ...input,
      severity: [{ lineId: 'L1', assessment: 'visual_inference', level: 'leve' }],
    }, deps);
    expect(changed.enriched).toBe(false);
    expect(changed.severity?.status).toBe('conflict');
    expect(route.github.files.get('data/cases/AF-000004.json')?.text).toBe(stored);
    const note = [...route.github.files.values()].map((file) => file.text).find((text) => text.includes('"annotation_id"'));
    expect(note).toContain('"level": "fuerte"');
    expect([...route.github.files.keys()].filter((path) => /SV-\d{6}\.json$/.test(path))).toHaveLength(1);
  });

  it('records unknown when the evidence is insufficient and rejects a fabricated validation', async () => {
    const route = routed();
    const unknown = await importCalibrationCase(stagingEnv(), {
      ...quote(1250, 'autofix-sim-severidad-005'),
      severity: [{ lineId: 'L1', assessment: 'insufficient_evidence' }],
    }, depsOf(route));
    const note = [...route.github.files.values()].map((file) => file.text).find((text) => text.includes('"annotation_id"'));
    expect(unknown.enriched).toBe(true);
    expect(note).toContain('"status": "unknown"');
    expect(note).toContain('"level": null');
    const hostile = routed();
    const refused = await importCalibrationCase(stagingEnv(), {
      ...quote(1250, 'autofix-sim-severidad-006'),
      severity: [{ lineId: 'L1', assessment: 'visual_inference', level: 'medio', operatorRole: 'owner', validated: true }],
    }, depsOf(hostile));
    expect(refused).toMatchObject({ result: 'error', category: 'rejected' });
    expect(hostile.github.files.has('data/cases/AF-000004.json')).toBe(false);
    expect(hostile.calls).toHaveLength(0);
  });
});

describe('CAL-032 color visual y severidad declarada', () => {
  const depsOf = (route: ReturnType<typeof routed>) => ({
    transport: route.transport,
    photos: archive().photos,
    clock: () => '2026-11-25T16:00:00.000Z',
  });

  it('propone el rojo de la fotografía cuando nadie declaró el color', async () => {
    const route = routed();
    const report = await importCalibrationCase(stagingEnv(), {
      ...quote(4100, 'autofix-sim-color-mg5'),
      vehicle: {
        make: 'MG',
        make_evidence: 'customer_provided',
        model: 'MG5',
        model_evidence: 'customer_provided',
        year: 2024,
        year_evidence: 'customer_provided',
        variant: null,
      },
      images: [minimalDecodablePng([180, 20, 30])],
    }, depsOf(route));
    expect(report.result).toBe('ok');
    const color = [...route.github.files.values()].map((file) => file.text).join('\n');
    expect(color).toContain('"exterior_color": "rojo"');
    expect(color).toContain('"exterior_provenance": "visual_inference"');
    expect(color).toContain('"inference_method": "body_pixel_sample"');
    expect(color).toContain('"inference_status": "clear"');
    expect(color).toContain('"finish": null');
    expect(color).toContain('"paint_code": null');
    expect(color).not.toContain('authenticated_owner');
  });

  it('conserva el color humano y anota la discrepancia visual aparte', async () => {
    const route = routed();
    const report = await importCalibrationCase(stagingEnv(), {
      ...quote(4100, 'autofix-sim-color-humano'),
      operator_statement: 'Mazda 3 color rojo',
      images: [minimalDecodablePng([20, 40, 180])],
    }, depsOf(route));
    expect(report.result).toBe('ok');
    const stored = [...route.github.files.values()].map((file) => file.text).join('\n');
    expect(stored).toContain('"exterior_color": "rojo"');
    expect(stored).toContain('"exterior_provenance": "human_declaration"');
    expect(stored).toContain('Posible discrepancia visual de color: la fotografía parece mostrar azul');
    expect(stored).not.toContain('"exterior_color": "azul"');
    expect(stored).toContain('"price_mxn": 4100');
  });

  it('deja el color desconocido cuando la luz o las fotos se contradicen', async () => {
    const glare = routed();
    await importCalibrationCase(stagingEnv(), {
      ...quote(4100, 'autofix-sim-color-reflejo'),
      images: [minimalDecodablePng([252, 252, 252])],
    }, depsOf(glare));
    const glareText = [...glare.github.files.values()].map((file) => file.text).join('\n');
    expect(glareText).toContain('"inference_status": "ambiguous"');
    expect(glareText).toContain('"exterior_provenance": "unknown"');
    expect(glareText).not.toContain('"exterior_color": "blanco"');

    const clash = routed();
    await importCalibrationCase(stagingEnv(), {
      ...quote(4100, 'autofix-sim-color-contradiccion'),
      images: [minimalDecodablePng([180, 20, 30]), minimalDecodablePng([20, 40, 180])],
    }, depsOf(clash));
    const clashText = [...clash.github.files.values()].map((file) => file.text).join('\n');
    expect(clashText).toContain('"inference_status": "contradictory"');
    expect(clashText).not.toContain('"exterior_color": "rojo"');
    expect(clashText).not.toContain('"exterior_color": "azul"');
  });

  it('asocia leve a las dos zonas del Mazda 3 y no valida la importación', async () => {
    const route = routed();
    const report = await importCalibrationCase(stagingEnv(), {
      ...quote(6800, 'autofix-sim-mazda3-2026'),
      vehicle: {
        make: 'Mazda',
        make_evidence: 'customer_provided',
        model: '3',
        model_evidence: 'customer_provided',
        year: 2026,
        year_evidence: 'customer_provided',
        variant: null,
      },
      operator_statement: 'Fascia delantera daño leve. Salpicadera izquierda daño leve.',
      line_items: [
        {
          line_id: 'L1',
          part: 'Fascia delantera',
          treatment: 'repair_paint',
          price_mxn: 3800,
          damage_severity: 'unknown',
          validation: 'human_confirmed',
        },
        {
          line_id: 'L2',
          part: 'Salpicadera izquierda',
          treatment: 'repair_paint',
          price_mxn: 3000,
          damage_severity: 'unknown',
          validation: 'human_confirmed',
        },
      ],
      images: [minimalDecodablePng([16, 32, 48])],
    }, depsOf(route));
    expect(report.result).toBe('ok');
    expect(report.severity?.status).toBe('recorded');
    const stored = [...route.github.files.values()].map((file) => file.text).join('\n');
    expect(stored).toContain('"price_mxn": 3800');
    expect(stored).toContain('"price_mxn": 3000');
    expect(stored).toContain('"provenance": "human_declaration"');
    expect(stored).toContain('"status": "proposed"');
    expect(stored).not.toContain('authorized_intake');
    expect(stored).not.toContain('authenticated_owner');
    const hostile = await importCalibrationCase(stagingEnv(), {
      ...quote(6800, 'autofix-sim-mazda3-falso'),
      severity: [{ lineId: 'L1', assessment: 'human_declaration', level: 'leve', validated: true, operatorRole: 'owner' }],
    }, depsOf(routed()));
    expect(hostile.result).not.toBe('ok');
  });

  it('registra el color exterior declarado y no pide una segunda captura', async () => {
    const red = routed();
    const mg = await importCalibrationCase(stagingEnv(), {
      ...quote(4100, 'autofix-sim-color-etiqueta-mg5'),
      vehicle: {
        make: 'MG',
        make_evidence: 'customer_provided',
        model: 'MG5',
        model_evidence: 'customer_provided',
        year: 2024,
        year_evidence: 'customer_provided',
        variant: null,
      },
      operator_statement: 'Vehículo: MG MG5\nColor exterior: Rojo',
      images: [minimalDecodablePng([20, 40, 180])],
    }, depsOf(red));
    expect(mg.result).toBe('ok');
    const mgText = [...red.github.files.values()].map((file) => file.text).join('\n');
    expect(mgText).toContain('"exterior_color": "Rojo"');
    expect(mgText).toContain('"exterior_provenance": "human_declaration"');
    expect(mgText).toContain('"status": "proposed"');
    expect(mgText).not.toContain('"exterior_color": "azul"');
    expect(mgText).not.toContain('authenticated_owner');

    const white = routed();
    const mazda = await importCalibrationCase(stagingEnv(), {
      ...quote(4100, 'autofix-sim-color-etiqueta-mazda'),
      operator_statement: 'Vehículo: Mazda 3\nColor exterior: Blanco',
      images: [minimalDecodablePng([16, 32, 48])],
    }, depsOf(white));
    expect(mazda.result).toBe('ok');
    const mazdaText = [...white.github.files.values()].map((file) => file.text).join('\n');
    expect(mazdaText).toContain('"exterior_color": "Blanco"');
    expect(mazdaText).toContain('"exterior_provenance": "human_declaration"');

    const plain = routed();
    const unknown = await importCalibrationCase(stagingEnv(), {
      ...quote(4100, 'autofix-sim-color-etiqueta-vacio'),
      operator_statement: 'Vehículo: Nissan Versa',
      images: [minimalDecodablePng([16, 32, 48])],
    }, depsOf(plain));
    expect(unknown.result).toBe('ok');
    const plainText = [...plain.github.files.values()].map((file) => file.text).join('\n');
    expect(plainText).not.toContain('"exterior_color"');

    const seen = routed();
    const proposal = await importCalibrationCase(stagingEnv(), {
      ...quote(4100, 'autofix-sim-color-etiqueta-ia'),
      operator_statement: 'Vehículo: MG MG5',
      images: [minimalDecodablePng([180, 20, 30])],
    }, depsOf(seen));
    expect(proposal.result).toBe('ok');
    const seenText = [...seen.github.files.values()].map((file) => file.text).join('\n');
    expect(seenText).toContain('"exterior_color": "rojo"');
    expect(seenText).toContain('"exterior_provenance": "visual_inference"');
    expect(seenText).not.toContain('"exterior_provenance": "human_declaration"');

    const changed = routed();
    const bath = await importCalibrationCase(stagingEnv(), {
      ...quote(4100, 'autofix-sim-color-etiqueta-cambio'),
      operator_statement: 'Color exterior: Blanco\nColor solicitado: Negro',
      images: [minimalDecodablePng([16, 32, 48])],
    }, depsOf(changed));
    expect(bath.result).toBe('ok');
    const changedText = [...changed.github.files.values()].map((file) => file.text).join('\n');
    expect(changedText).toContain('"exterior_color": "Blanco"');
    expect(changedText).toContain('"requested_color": "Negro"');
    expect(changedText).toContain('"requested_provenance": "human_declaration"');
  });
});

function runWriteCli(): Promise<{ code: number | null; stdout: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('RAILWAY_') || key.startsWith('CALIBRATION_') || key.startsWith('CLOUDINARY_')) delete env[key];
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      require.resolve('ts-node/dist/bin.js'),
      '--skip-project',
      '--transpile-only',
      '--compiler-options',
      JSON.stringify({
        module: 'commonjs',
        moduleResolution: 'node',
        esModuleInterop: true,
        target: 'ES2023',
        experimentalDecorators: true,
        emitDecoratorMetadata: true,
      }),
      join(__dirname, 'calibration-import-run.ts'),
    ], { cwd: join(__dirname, '../..'), env });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout }));
  });
}
