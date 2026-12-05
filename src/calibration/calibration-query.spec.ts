import { createHash, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import {
  CalibrationQueryError,
  calibrationPathAllowed,
  calibrationPhotoManifestPath,
  calibrationQueryAccess,
  listCalibrationCases,
  listCalibrationOpportunities,
  listCalibrationRepairWork,
  listCalibrationRepairs,
  readCalibrationCase,
  readCalibrationEvidence,
  readCalibrationPhoto,
  readCalibrationQuote,
  readCalibrationRepair,
  readCalibrationSummary,
  listCalibrationEvidence,
  type CalibrationArchive,
  type PhotoLocator,
} from './calibration-query';
import {
  CALIBRATION_READ_CACHE_TTL_MS,
  clearCalibrationReadCache,
  readCalibrationCached,
} from './calibration-read-cache';
import {
  CalibrationQueryGithub,
  fetchPrivatePhoto,
  liveCalibrationArchive,
  mintCalibrationReadToken,
} from './calibration-query-source';
import { CalibrationQueryController, CalibrationQueryService } from './calibration-query.module';
import { minimalDecodablePng } from './calibration-image-archive.service';
import { evidencePublicId } from './evidence-cloudinary';

const owner: AuthenticatedUser = {
  userId: 'user-1',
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

function sha(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function archive(files: Record<string, string>, photos = new Map<string, Buffer>()): CalibrationArchive & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async read(path: string) {
      calls.push(`GET ${path}`);
      if (!calibrationPathAllowed(path)) throw new Error(`blocked ${path}`);
      return files[path] ?? null;
    },
    async photo(locator: PhotoLocator) {
      calls.push(`PHOTO ${locator.publicId}`);
      const bytes = photos.get(locator.sha256);
      if (!bytes) throw new Error('missing photo');
      return bytes;
    },
  };
}

function visualCase(id: string, patch: Record<string, unknown> = {}) {
  return JSON.stringify({
    schema_version: '1.0.0',
    case_id: id,
    source: { kind: 'autofix_human_quote', source_case_key: 'fuente-privada-no-visible', quoted_at: null },
    vehicle: {
      make: 'Muestra',
      make_evidence: 'customer_provided',
      model: 'Sedán',
      model_evidence: 'customer_provided',
      year: 2018,
      year_evidence: 'customer_provided',
      variant: null,
      variant_evidence: 'unknown',
    },
    line_items: [{
      line_id: 'L1',
      part: 'Cofre',
      treatment: 'repair_paint',
      price_mxn: 1900,
      damage_severity: 'minor',
      validation: 'human_confirmed',
    }],
    visual_observations: ['Observación de taller'],
    status: 'human_verified',
    photo_refs: [],
    photo_archive_status: 'not_provided',
    ...patch,
  });
}

describe('consulta de calibración', () => {
  const image = Buffer.from('fotografia-de-ensayo');
  const digest = sha(image);
  const photo = {
    schema_version: '1.0.0',
    photo_id: 'IMG-000001',
    case_id: 'AF-000101',
    storage_provider: 'cloudinary',
    storage_status: 'verified',
    asset_public_id: `pegazuz_calibration/AF-000101/${digest.slice(0, 32)}`,
    asset_version: 7,
    delivery_type: 'authenticated',
    content_sha256: digest,
    mime_type: 'image/jpeg',
    size_bytes: image.length,
    source_kind: 'manual_import',
  };

  function files(): Record<string, string> {
    return {
      'data/index.json': JSON.stringify({
        schema_version: '1.0.0',
        cases: { 'AF-000101': 'fuente-a', 'AF-000102': 'fuente-b' },
        source_keys: { 'fuente-a': 'AF-000101', 'fuente-b': 'AF-000102' },
      }),
      'data/cases/AF-000101.json': visualCase('AF-000101', {
        photo_refs: ['IMG-000001'],
        photo_archive_status: 'archived_private',
        visual_observations: ['Observación de taller', 'cliente@correo.test'],
      }),
      'data/cases/AF-000102.json': visualCase('AF-000102', {
        vehicle: {
          make: null,
          make_evidence: 'unknown',
          model: 'Hatch',
          model_evidence: 'customer_provided',
          year: null,
          year_evidence: 'unknown',
          variant: null,
          variant_evidence: 'unknown',
        },
        photo_archive_status: 'pending_private_archive',
      }),
      'data/photos/AF-000101/IMG-000001.json': JSON.stringify(photo),
      'data/commercial/index.json': JSON.stringify({
        schema_version: '1.0.0',
        archive: 'commercial',
        opportunities: {
          'oportunidad-muestra': {
            root_quote_id: 'CQ-100201',
            head_quote_id: 'CQ-100202',
            quote_ids: ['CQ-100201', 'CQ-100202'],
          },
        },
        source_keys: { 'fuente-comercial': 'CQ-100202' },
      }),
      'data/commercial/quotes/CQ-100201.json': JSON.stringify(quote('CQ-100201', 1, null)),
      'data/commercial/quotes/CQ-100202.json': JSON.stringify(quote('CQ-100202', 2, 'CQ-100201', 26500)),
    };
  }

  it('oculta la consulta fuera de staging y exige owner autorizado', () => {
    expect(calibrationQueryAccess({ ...openEnv, CALIBRATION_READ_ENABLED: 'false' }, owner)).toBe('hidden');
    expect(calibrationQueryAccess({ ...openEnv, PEGAZUZ_ENV: 'production' }, owner)).toBe('hidden');
    expect(calibrationQueryAccess({ ...openEnv, CALIBRATION_INGEST_ENABLED: 'true' }, owner)).toBe('hidden');
    expect(calibrationQueryAccess({ ...openEnv, RAILWAY_SERVICE_NAME: 'omnichannel-backend' }, owner)).toBe('hidden');
    expect(calibrationQueryAccess(openEnv, { ...owner, role: 'admin' })).toBe('forbidden');
    expect(calibrationQueryAccess(openEnv, { ...owner, role: 'agent' })).toBe('forbidden');
    expect(calibrationQueryAccess(openEnv, { ...owner, email: 'otro@ensayo.test' })).toBe('forbidden');
    expect(calibrationQueryAccess(openEnv, { ...owner, email: 'dueno@ensayo.test.evil' })).toBe('forbidden');
    expect(calibrationQueryAccess(openEnv, { ...owner, email: 'xdueno@ensayo.test' })).toBe('forbidden');
    expect(calibrationQueryAccess(openEnv, { ...owner, email: 'dueno@ensayo.tes' })).toBe('forbidden');
    expect(calibrationQueryAccess(openEnv, { ...owner, email: 'DUENO@Ensayo.Test' })).toBe('open');
    expect(calibrationQueryAccess(openEnv, undefined)).toBe('forbidden');
    expect(calibrationQueryAccess({ ...openEnv, CALIBRATION_READ_ACTORS: '  Dueno@Ensayo.Test , otro@ensayo.test ' }, owner)).toBe('open');
    expect(calibrationQueryAccess({ ...openEnv, CALIBRATION_READ_ACTORS: '*@ensayo.test' }, owner)).toBe('forbidden');
    expect(calibrationQueryAccess({ ...openEnv, CALIBRATION_READ_ACTORS: 'dueno@ensayo' }, owner)).toBe('forbidden');
    expect(calibrationQueryAccess({ ...openEnv, CALIBRATION_READ_ACTORS: '' }, owner)).toBe('forbidden');
    expect(calibrationQueryAccess(openEnv, owner)).toBe('open');
  });

  it('no lee el archivo ni descarga fotografías sin permiso', async () => {
    const calls: string[] = [];
    const archive: CalibrationArchive = {
      read: async () => {
        calls.push('read');
        return null;
      },
      photo: async () => {
        calls.push('photo');
        return Buffer.from('x');
      },
    };
    const controller = new CalibrationQueryController(new CalibrationQueryService(archive));
    const previous = snapshotEnv();
    try {
      Object.assign(process.env, openEnv);
      await expect(controller.photo({ ...owner, role: 'agent' }, 'AF-000101', 'IMG-000001')).rejects.toBeInstanceOf(ForbiddenException);
      await expect(controller.photo(undefined as unknown as AuthenticatedUser, 'AF-000101', 'IMG-000001')).rejects.toBeInstanceOf(ForbiddenException);
      Object.assign(process.env, { CALIBRATION_READ_ENABLED: 'false' });
      await expect(controller.summary(owner)).rejects.toBeInstanceOf(NotFoundException);
      expect(calls).toEqual([]);
    } finally {
      restoreEnv(previous);
    }
  });

  it('resume expedientes, fotografías y oportunidades sin claves de origen', async () => {
    const store = archive(files(), new Map([[digest, image]]));
    const summary = await readCalibrationSummary(store);
    expect(summary).toMatchObject({
      repairs: { recordCount: 2, caseCount: 2, opportunityCount: 0, truncated: false },
      paint: { opportunityCount: 1, quoteCount: 2, truncated: false },
      evidence: { photoCount: 1, truncated: false },
      pending: { caseCount: 1, truncated: false },
    });
    expect(JSON.stringify(summary)).not.toContain('fuente-a');
    expect(store.calls.some((call) => call.startsWith('PHOTO'))).toBe(false);
    expect(store.calls.some((call) => call.includes('data/photos/'))).toBe(false);
  });

  it('lista, filtra y pagina expedientes, y conserva un caso sin fotografías', async () => {
    const store = archive(files(), new Map([[digest, image]]));
    const pending = await listCalibrationCases(store, { archive: 'pending_private_archive' });
    expect(pending.items.map((item) => item.id)).toEqual(['AF-000102']);
    expect(pending.items[0]).toMatchObject({ archiveStatus: 'pending_private_archive', integrity: 'incomplete', photoCount: 0 });
    const page = await listCalibrationCases(store, { limit: '1' });
    expect(page.items).toHaveLength(1);
    expect(page.nextCursor).toBe('AF-000101');
    const next = await listCalibrationCases(store, { limit: '1', cursor: 'AF-000101' });
    expect(next.items.map((item) => item.id)).toEqual(['AF-000102']);
    await expect(listCalibrationCases(store, { limit: '0' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(listCalibrationCases(store, { q: 'x'.repeat(81) })).rejects.toMatchObject({ code: 'invalid' });
  });

  it('muestra piezas y omite el identificador privado de la fotografía', async () => {
    const store = archive(files(), new Map([[digest, image]]));
    const detail = await readCalibrationCase(store, 'AF-000101');
    expect(detail.lines).toEqual([
      expect.objectContaining({ part: 'Cofre', treatment: 'repair_paint', priceMxn: 1900 }),
    ]);
    expect(detail.observations).toEqual(['Observación de taller']);
    expect(detail.integrity).toBe('incomplete');
    expect(detail.photos).toEqual([
      expect.objectContaining({ id: 'IMG-000001', status: 'verified', verified: true }),
    ]);
    const body = JSON.stringify(detail);
    expect(body).not.toContain('asset_public_id');
    expect(body).not.toContain('pegazuz_calibration');
    expect(body).not.toContain('fuente-privada');
    expect(body).not.toContain('cliente@correo.test');
    await expect(readCalibrationCase(store, 'AF-1')).rejects.toBeInstanceOf(CalibrationQueryError);
  });

  it('conserva las partidas de una pieza con refacción y pintura', async () => {
    const store = archive({
      'data/cases/AF-000107.json': visualCase('AF-000107', {
        line_items: [
          { line_id: 'L01', part: 'salpicadera izquierda', treatment: 'replace', price_mxn: 1900, damage_severity: 'unknown', validation: 'human_confirmed' },
          { line_id: 'L02', part: 'salpicadera izquierda', treatment: 'paint', price_mxn: 3600, damage_severity: 'unknown', validation: 'human_confirmed' },
          { line_id: 'L03', part: 'fascia delantera', treatment: 'replace', price_mxn: 2700, damage_severity: 'unknown', validation: 'human_confirmed' },
          { line_id: 'L04', part: 'fascia delantera', treatment: 'paint', price_mxn: 3600, damage_severity: 'unknown', validation: 'human_confirmed' },
        ],
      }),
    }, new Map());
    const detail = await readCalibrationCase(store, 'AF-000107');
    expect(detail.quotedTotalMxn).toBe(11800);
    expect(detail.lines.map((line) => [line.lineId, line.part, line.treatment, line.priceMxn, line.severityZone])).toEqual([
      ['L01', 'salpicadera izquierda', 'replace', 1900, 'af:L01'],
      ['L02', 'salpicadera izquierda', 'paint', 3600, 'af:L02'],
      ['L03', 'fascia delantera', 'replace', 2700, 'af:L03'],
      ['L04', 'fascia delantera', 'paint', 3600, 'af:L04'],
    ]);
  });

  it('entrega bytes verificados y rechaza una fotografía ajena o alterada', async () => {
    const store = archive(files(), new Map([[digest, image]]));
    const served = await readCalibrationPhoto(store, 'AF-000101', 'IMG-000001');
    expect(served.mime).toBe('image/jpeg');
    expect(served.bytes.equals(image)).toBe(true);
    expect(JSON.stringify({ mime: served.mime, bytes: served.bytes.length })).not.toContain('http');
    const tampered = archive(files(), new Map([[digest, Buffer.from('otro-archivo')]]));
    await expect(readCalibrationPhoto(tampered, 'AF-000101', 'IMG-000001')).rejects.toMatchObject({ code: 'unavailable' });
    const foreign = archive({
      ...files(),
      'data/photos/AF-000101/IMG-000001.json': JSON.stringify({
        ...photo,
        asset_public_id: 'pegazuz_calibration/cal010-probe/AF-900001/abc',
      }),
    }, new Map([[digest, image]]));
    await expect(readCalibrationPhoto(foreign, 'AF-000101', 'IMG-000001')).rejects.toMatchObject({ code: 'missing' });
    expect(foreign.calls.some((call) => call.startsWith('PHOTO'))).toBe(false);
  });

  it('resuelve los manifiestos en la carpeta del expediente', async () => {
    expect(calibrationPhotoManifestPath('AF-000002', 'IMG-000001')).toBe('data/photos/AF-000002/IMG-000001.json');
    expect(calibrationPhotoManifestPath('AF-000002', 'IMG-000002')).toBe('data/photos/AF-000002/IMG-000002.json');
    expect(calibrationPhotoManifestPath('AF-000002', 'IMG-000003')).toBe('data/photos/AF-000002/IMG-000003.json');
    expect(calibrationPhotoManifestPath('AF-000003', 'IMG-000001')).toBe('data/photos/AF-000003/IMG-000001.json');
    expect(calibrationPhotoManifestPath('AF-900001', 'IMG-000001')).toBeNull();
    expect(calibrationPhotoManifestPath('AF-12', 'IMG-000001')).toBeNull();
    expect(calibrationPhotoManifestPath('AF-000002/../AF-000003', 'IMG-000001')).toBeNull();
    expect(calibrationPhotoManifestPath('AF-000002%2f..', 'IMG-000001')).toBeNull();
    expect(calibrationPhotoManifestPath('AF-000002', '..\\IMG-000001')).toBeNull();
    expect(calibrationPathAllowed('data/photos/IMG-000001.json')).toBe(false);
    expect(calibrationPathAllowed('data/photos/AF-900001/IMG-000001.json')).toBe(false);
    expect(calibrationPathAllowed('data/photos/AF-000002/../../data/probes/index.json')).toBe(false);
    expect(calibrationPathAllowed('data/probes/photos/AF-900001/IMG-000001.json')).toBe(false);
    expect(calibrationPathAllowed('data/repairs/index.json')).toBe(true);
    expect(calibrationPathAllowed('data/repairs/quotes/RQ-000001.json')).toBe(true);
    expect(calibrationPathAllowed('data/evidence/index.json')).toBe(true);
    expect(calibrationPathAllowed('data/evidence/commercial/CQ-000006/index.json')).toBe(true);
    expect(calibrationPathAllowed('data/evidence/repairs/RQ-000001/reviews/RV-000001.json')).toBe(true);
    expect(calibrationPathAllowed('data/evidence/commercial/CQ-000006/reviews/index.json')).toBe(false);
    expect(calibrationPathAllowed('data/evidence/repairs/RQ-000001/manifests/EV-000001.json')).toBe(true);
    expect(calibrationPathAllowed('data/evidence/commercial/CQ-000006/links/LN-000001.json')).toBe(false);
    expect(calibrationPathAllowed('data/evidence/commercial/AF-000001/index.json')).toBe(false);
    expect(calibrationPathAllowed('data/cases/AF-000001.json')).toBe(true);
    expect(calibrationPathAllowed('data/annotations/intervention/visual/AF-000001/index.json')).toBe(true);
    expect(calibrationPathAllowed('data/annotations/intervention/repairs/RQ-000001/index.json')).toBe(true);
    expect(calibrationPathAllowed('data/annotations/intervention/visual/AF-000001/../../cases/AF-000001.json')).toBe(false);
    expect(calibrationPathAllowed('data/repairs/quotes/CQ-000001.json')).toBe(false);
    expect(calibrationPathAllowed('data/repairs/quotes/../index.json')).toBe(false);
    expect(calibrationPathAllowed('data/repairs/quotes/RQ-000001.json/../../data/index.json')).toBe(false);

    const mazdaFirst = Buffer.from('ensayo-mazda-1');
    const mazdaSecond = Buffer.from('ensayo-mazda-2');
    const mazdaThird = Buffer.from('ensayo-mazda-3');
    const golf = Buffer.from('ensayo-golf-1');
    const digests = {
      mazdaFirst: sha(mazdaFirst),
      mazdaSecond: sha(mazdaSecond),
      mazdaThird: sha(mazdaThird),
      golf: sha(golf),
    };
    const manifest = (caseId: string, photoId: string, digest: string, bytes: number) => JSON.stringify({
      photo_id: photoId,
      case_id: caseId,
      storage_provider: 'cloudinary',
      storage_status: 'verified',
      asset_public_id: `pegazuz_calibration/${caseId}/${digest.slice(0, 32)}`,
      asset_version: 3,
      delivery_type: 'authenticated',
      content_sha256: digest,
      mime_type: 'image/jpeg',
      size_bytes: bytes,
    });
    const stored: Record<string, string> = {
      'data/index.json': JSON.stringify({
        cases: { 'AF-000001': 'inicial', 'AF-000002': 'mazda', 'AF-000003': 'golf' },
      }),
      'data/cases/AF-000001.json': visualCase('AF-000001', {
        photo_refs: [],
        photo_archive_status: 'pending_private_archive',
        visual_observations: [],
        line_items: [],
      }),
      'data/cases/AF-000002.json': visualCase('AF-000002', {
        vehicle: {
          make: 'Mazda',
          make_evidence: 'customer_provided',
          model: null,
          model_evidence: 'unknown',
          year: null,
          year_evidence: 'unknown',
          variant: null,
          variant_evidence: 'unknown',
        },
        line_items: [{
          line_id: 'L1',
          part: 'Costado',
          treatment: 'repair_paint',
          price_mxn: 5300,
          damage_severity: 'moderate',
          validation: 'human_confirmed',
        }],
        photo_refs: ['IMG-000001', 'IMG-000002', 'IMG-000003'],
        photo_archive_status: 'archived_private',
        visual_observations: [],
      }),
      'data/cases/AF-000003.json': visualCase('AF-000003', {
        vehicle: {
          make: 'Volkswagen',
          make_evidence: 'customer_provided',
          model: 'Golf MK2',
          model_evidence: 'customer_provided',
          year: null,
          year_evidence: 'unknown',
          variant: null,
          variant_evidence: 'unknown',
        },
        line_items: [{
          line_id: 'L1',
          part: 'Carrocería',
          treatment: 'paint',
          price_mxn: 10500,
          damage_severity: 'moderate',
          validation: 'human_confirmed',
        }],
        photo_refs: ['IMG-000001'],
        photo_archive_status: 'archived_private',
        visual_observations: [],
      }),
      'data/photos/AF-000002/IMG-000001.json': manifest('AF-000002', 'IMG-000001', digests.mazdaFirst, mazdaFirst.length),
      'data/photos/AF-000002/IMG-000002.json': manifest('AF-000002', 'IMG-000002', digests.mazdaSecond, mazdaSecond.length),
      'data/photos/AF-000002/IMG-000003.json': manifest('AF-000002', 'IMG-000003', digests.mazdaThird, mazdaThird.length),
      'data/photos/AF-000003/IMG-000001.json': manifest('AF-000003', 'IMG-000001', digests.golf, golf.length),
    };
    const bytes = new Map<string, Buffer>([
      [digests.mazdaFirst, mazdaFirst],
      [digests.mazdaSecond, mazdaSecond],
      [digests.mazdaThird, mazdaThird],
      [digests.golf, golf],
    ]);
    const store = archive(stored, bytes);
    const mazda = await readCalibrationCase(store, 'AF-000002');
    expect(mazda.photos.map((item) => item.id)).toEqual(['IMG-000001', 'IMG-000002', 'IMG-000003']);
    expect(mazda.photos.every((item) => item.verified)).toBe(true);
    expect(mazda.quotedTotalMxn).toBe(5300);
    const golfCase = await readCalibrationCase(store, 'AF-000003');
    expect(golfCase.photoCount).toBe(1);
    expect(golfCase.quotedTotalMxn).toBe(10500);
    const empty = await readCalibrationCase(store, 'AF-000001');
    expect(empty.photoCount).toBe(0);
    expect(empty.photos).toEqual([]);
    const sharedMazda = await readCalibrationPhoto(store, 'AF-000002', 'IMG-000001');
    const sharedGolf = await readCalibrationPhoto(store, 'AF-000003', 'IMG-000001');
    expect(sharedMazda.bytes.equals(mazdaFirst)).toBe(true);
    expect(sharedGolf.bytes.equals(golf)).toBe(true);

    await expect(readCalibrationPhoto(store, 'AF-000001', 'IMG-000001')).rejects.toMatchObject({ code: 'missing' });
    await expect(readCalibrationPhoto(store, 'AF-900001', 'IMG-000001')).rejects.toMatchObject({ code: 'invalid' });
    await expect(readCalibrationPhoto(store, 'AF-000002/../AF-000003', 'IMG-000001')).rejects.toMatchObject({ code: 'invalid' });
    await expect(readCalibrationPhoto(store, 'AF-%00002', 'IMG-000001')).rejects.toMatchObject({ code: 'invalid' });

    const absent = archive({
      ...stored,
      'data/cases/AF-000002.json': visualCase('AF-000002', {
        photo_refs: ['IMG-000002'],
        photo_archive_status: 'archived_private',
        visual_observations: [],
      }),
    }, bytes);
    await expect(readCalibrationPhoto(absent, 'AF-000002', 'IMG-000001')).rejects.toMatchObject({ code: 'missing' });
    expect(absent.calls.some((call) => call.includes('data/photos/AF-000002/IMG-000001.json'))).toBe(false);

    const foreignCase = archive({
      ...stored,
      'data/photos/AF-000002/IMG-000001.json': manifest('AF-000003', 'IMG-000001', digests.golf, golf.length),
    }, bytes);
    await expect(readCalibrationPhoto(foreignCase, 'AF-000002', 'IMG-000001')).rejects.toMatchObject({ code: 'missing' });
    expect(foreignCase.calls.some((call) => call.startsWith('PHOTO'))).toBe(false);

    const wrongHash = archive(stored, new Map([[digests.mazdaFirst, Buffer.from('bytes-distintos')]]));
    await expect(readCalibrationPhoto(wrongHash, 'AF-000002', 'IMG-000001')).rejects.toMatchObject({ code: 'unavailable' });

    expect(store.calls.every((call) => call.startsWith('GET ') || call.startsWith('PHOTO '))).toBe(true);
    expect(store.calls.some((call) => call.includes('data/probes') || call.includes('PUT '))).toBe(false);
    expect(store.calls).toEqual(expect.arrayContaining([
      'GET data/photos/AF-000002/IMG-000001.json',
      'GET data/photos/AF-000002/IMG-000002.json',
      'GET data/photos/AF-000002/IMG-000003.json',
      'GET data/photos/AF-000003/IMG-000001.json',
    ]));
    const query = readFileSync(join(__dirname, 'calibration-query.ts'), 'utf8');
    expect(query).toContain('data/photos/${caseId}/${photoId}.json');
    expect(query).not.toContain('data/photos/${photoId}.json');
  });

  it('lista oportunidades y conserva el historial comercial sin fotografías', async () => {
    const store = archive(files());
    const listed = await listCalibrationOpportunities(store, { service: 'bath_with_bodywork', q: 'cr-v' });
    expect(listed.items).toEqual([
      expect.objectContaining({
        headQuoteId: 'CQ-100202',
        revisionCount: 2,
        service: 'bath_with_bodywork',
        quotedMxn: 34000,
        integrity: 'complete',
        make: 'Honda',
        presentation: {
          make: 'Honda',
          provenance: 'customer_provided',
          label: 'Honda CR-V 2010',
        },
      }),
    ]);
    const detail = await readCalibrationQuote(store, 'CQ-100202');
    expect(detail.revisions[1].presentation).toEqual(listed.items[0].presentation);
    expect(detail.revisions[1].make).toBe('Honda');
    expect(detail.revisions.map((item) => item.id)).toEqual(['CQ-100201', 'CQ-100202']);
    expect(detail.revisions[0]).toMatchObject({ contractedValidation: 'not_provided', collectedValidation: 'not_provided' });
    expect(detail.revisions[1]).toMatchObject({ contractedMxn: 26500, quotedMxn: 34000 });
    expect(JSON.stringify(detail)).not.toContain('fuente-comercial');
    expect(await listCalibrationOpportunities(archive({}), {})).toMatchObject({ items: [] });
    await expect(readCalibrationQuote(store, 'CQ-999999')).rejects.toMatchObject({ code: 'missing' });
  });

  it('el lector remoto solo hace GET sobre rutas permitidas y pide contents:read', async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    const github = new CalibrationQueryGithub(async () => 'ghs_reader', async (input, init) => {
      calls.push({ url: String(input), method: String(init?.method) });
      return new Response(JSON.stringify({ content: Buffer.from('{"ok":true}').toString('base64') }), { status: 200 });
    });
    expect(await github.read('data/index.json')).toContain('ok');
    expect(calls).toEqual([{ url: expect.stringContaining('/contents/data/index.json?ref=main'), method: 'GET' }]);
    await expect(github.read('data/probes/index.json')).rejects.toThrow('not readable');
    expect(calls).toHaveLength(1);

    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    const tokenCalls: { method: string; body: string }[] = [];
    const token = await mintCalibrationReadToken({
      CALIBRATION_GITHUB_APP_ID: '123',
      CALIBRATION_GITHUB_INSTALLATION_ID: '456',
      CALIBRATION_GITHUB_APP_PRIVATE_KEY: pem,
      CALIBRATION_GITHUB_REPOSITORY: 'arturo2565-alt/pegazuz-calibration-data',
    }, async (input, init) => {
      tokenCalls.push({ method: String(init?.method), body: String(init?.body) });
      return new Response(JSON.stringify(readTokenBody()), { status: 201 });
    });
    expect(token).toBe('ghs_readtoken');
    expect(tokenCalls[0]?.method).toBe('POST');
    expect(JSON.parse(tokenCalls[0]?.body ?? '{}')).toMatchObject({
      repositories: ['pegazuz-calibration-data'],
      permissions: { contents: 'read' },
    });
    const rejected = [
      { token: 'ghs_writetoken', permissions: { contents: 'write' } },
      { ...readTokenBody(), permissions: { contents: 'read', metadata: 'read', actions: 'read' } },
      { ...readTokenBody(), repositories: [{ name: 'otro-repo', full_name: 'arturo2565-alt/otro-repo' }] },
      { ...readTokenBody(), expires_at: '2000-01-01T00:00:00.000Z' },
    ];
    for (const body of rejected) {
      await expect(mintCalibrationReadToken({
        CALIBRATION_GITHUB_APP_ID: '123',
        CALIBRATION_GITHUB_INSTALLATION_ID: '456',
        CALIBRATION_GITHUB_APP_PRIVATE_KEY: pem,
      }, async () => new Response(JSON.stringify(body), { status: 201 }))).rejects.toThrow('could not be read');
    }
  });

  it('dos consultas simultáneas leen cada archivo una sola vez y una escritura obliga a releer', async () => {
    clearCalibrationReadCache();
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    const gets: string[] = [];
    const transport = async (input: string | URL | Request, init?: RequestInit) => {
      if (String(init?.method) === 'POST') return new Response(JSON.stringify(readTokenBody()), { status: 201 });
      gets.push(String(input));
      return new Response(JSON.stringify({ content: Buffer.from('{"ok":true}').toString('base64') }), { status: 200 });
    };
    const env = {
      CALIBRATION_GITHUB_APP_ID: '123',
      CALIBRATION_GITHUB_INSTALLATION_ID: '456',
      CALIBRATION_GITHUB_APP_PRIVATE_KEY: pem,
      CALIBRATION_GITHUB_REPOSITORY: 'arturo2565-alt/pegazuz-calibration-data',
    };
    try {
      const left = liveCalibrationArchive(env, transport);
      const right = liveCalibrationArchive(env, transport);
      const [first, second] = await Promise.all([
        left.read('data/index.json'),
        right.read('data/index.json'),
      ]);
      expect(first).toContain('ok');
      expect(second).toContain('ok');
      expect(gets).toHaveLength(1);
      expect(await left.read('data/index.json')).toContain('ok');
      expect(gets).toHaveLength(1);
      clearCalibrationReadCache();
      expect(await right.read('data/index.json')).toContain('ok');
      expect(gets).toHaveLength(2);
    } finally {
      clearCalibrationReadCache();
    }
  });

  it('un archivo que GitHub rechaza no queda memorizado', async () => {
    clearCalibrationReadCache();
    let now = 1_000;
    let calls = 0;
    let fail = true;
    const load = async () => {
      calls += 1;
      if (fail) throw new Error('Calibration archive could not be read');
      return '{"ok":true}';
    };
    await expect(readCalibrationCached('data/cases/AF-000032.json', load, () => now)).rejects.toThrow('could not be read');
    fail = false;
    await expect(readCalibrationCached('data/cases/AF-000032.json', load, () => now)).resolves.toContain('ok');
    expect(calls).toBe(2);
    now += CALIBRATION_READ_CACHE_TTL_MS;
    await expect(readCalibrationCached('data/cases/AF-000032.json', load, () => now)).resolves.toContain('ok');
    expect(calls).toBe(3);
    clearCalibrationReadCache();
  });

  it('un 403 no se reintenta ni se memoriza, y 429 o 503 se consultan una vez más', async () => {
    clearCalibrationReadCache();
    const statuses = [403, 200, 429, 200, 503, 503];
    const calls: number[] = [];
    const github = new CalibrationQueryGithub(async () => 'ghs_reader', async () => {
      const status = statuses[calls.length] ?? 500;
      calls.push(status);
      const body = status === 200
        ? { content: Buffer.from('{"ok":true}').toString('base64') }
        : { message: 'rejected' };
      return new Response(JSON.stringify(body), { status });
    });
    await expect(github.read('data/index.json')).rejects.toThrow('could not be read');
    expect(calls).toEqual([403]);
    await expect(github.read('data/index.json')).resolves.toContain('ok');
    expect(calls).toEqual([403, 200]);
    await expect(github.read('data/repairs/index.json')).resolves.toContain('ok');
    expect(calls).toEqual([403, 200, 429, 200]);
    await expect(github.read('data/commercial/index.json')).rejects.toThrow('could not be read');
    expect(calls).toEqual([403, 200, 429, 200, 503, 503]);
  });

  it('limita a cuatro lecturas remotas simultáneas', async () => {
    let active = 0;
    let peak = 0;
    const release: Array<() => void> = [];
    const github = new CalibrationQueryGithub(async () => 'ghs_reader', async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => release.push(resolve));
      active -= 1;
      return new Response(JSON.stringify({ content: Buffer.from('{}').toString('base64') }), { status: 200 });
    });
    const pending = ['data/index.json', 'data/repairs/index.json', 'data/commercial/index.json', 'data/evidence/index.json', 'data/annotations/severity/index.json', 'data/annotations/color/index.json']
      .map((path) => github.read(path));
    for (let turn = 0; turn < 8; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      expect(peak).toBeLessThanOrEqual(4);
      if (release.length === 0 && active === 0 && peak === 4) break;
      release.splice(0).forEach((done) => done());
    }
    await Promise.all(pending);
    expect(peak).toBe(4);
  });

  it('no devuelve la URL firmada de Cloudinary', async () => {
    const signed = 'https://res.cloudinary.com/example/image/authenticated/s--short--/v7/photo.jpg';
    const bytes = await fetchPrivatePhoto({
      publicId: `pegazuz_calibration/AF-000101/${digest.slice(0, 32)}`,
      version: 7,
      format: 'jpg',
      sha256: digest,
    }, async (input) => {
      expect(String(input)).toBe(signed);
      return new Response(image, { status: 200 });
    }, () => signed);
    expect(bytes.equals(image)).toBe(true);
    expect(JSON.stringify({ bytes: bytes.length })).not.toContain('cloudinary');
    await expect(fetchPrivatePhoto({
      publicId: 'pegazuz_calibration/AF-000101/abc',
      version: 7,
      format: 'jpg',
      sha256: digest,
    }, async () => new Response(image), () => 'https://example.test/private.jpg')).rejects.toThrow('could not be read');
  });

  it('lista reparaciones textuales, pagina y conserva el historial sin fotografías', async () => {
    const store = archive({
      'data/repairs/index.json': JSON.stringify({
        schema_version: '1.0.0',
        archive: 'repairs',
        opportunities: {
          'fuente-rq-secreta': {
            root_quote_id: 'RQ-100001',
            head_quote_id: 'RQ-100001',
            quote_ids: ['RQ-100001'],
          },
          'oportunidad-fascia': {
            root_quote_id: 'RQ-100002',
            head_quote_id: 'RQ-100003',
            quote_ids: ['RQ-100002', 'RQ-100003'],
          },
        },
        source_keys: { 'fuente-rq-secreta': 'RQ-100001' },
      }),
      'data/repairs/quotes/RQ-100001.json': JSON.stringify(repairQuote('RQ-100001', 1, null, 'Aveo', 2026)),
      'data/repairs/quotes/RQ-100002.json': JSON.stringify(repairQuote('RQ-100002', 1, null, 'Sedán', 2019)),
      'data/repairs/quotes/RQ-100003.json': JSON.stringify(repairQuote('RQ-100003', 2, 'RQ-100002', 'Sedán', 2019, 2900)),
      'data/cases/AF-000101.json': visualCase('AF-000101'),
      'data/commercial/quotes/CQ-100201.json': JSON.stringify(quote('CQ-100201', 1, null)),
    });
    const listed = await listCalibrationRepairs(store, { q: 'aveo' });
    expect(listed.items).toEqual([
      expect.objectContaining({
        headQuoteId: 'RQ-100001',
        revisionCount: 1,
        integrity: 'complete',
        make: null,
        model: 'Aveo',
        year: 2026,
        presentation: {
          make: 'Chevrolet',
          provenance: 'catalog_inferred',
          label: 'Chevrolet Aveo 2026',
        },
        quotedMxn: 6300,
        evidence: 'text_only',
        photoStatus: 'not_provided',
      }),
    ]);
    expect(JSON.stringify(listed)).not.toContain('fuente-rq-secreta');
    const aveo = await readCalibrationRepair(store, 'RQ-100001');
    expect(aveo.revisions[0].make).toBeNull();
    expect(aveo.revisions[0].model).toBe('Aveo');
    expect(aveo.revisions[0].presentation).toEqual(listed.items[0].presentation);
    const page = await listCalibrationRepairs(store, { limit: '1' });
    expect(page.items).toHaveLength(1);
    expect(page.nextCursor).toBe('RQ-100001');
    const detail = await readCalibrationRepair(store, 'RQ-100003');
    expect(detail.revisions.map((item) => item.id)).toEqual(['RQ-100002', 'RQ-100003']);
    expect(detail.headQuoteId).toBe('RQ-100003');
    expect(detail.integrity).toBe('complete');
    const active = detail.revisions[1];
    expect(active.lines.map((line) => [line.part, line.role, line.quotedMxn])).toEqual([
      ['fascia delantera', 'part', 2900],
      ['fascia delantera', 'labor', 3400],
    ]);
    expect(active.quotedTotalMxn).toBe(6300);
    expect(active.lines[0].contractedValidation).toBe('not_provided');
    expect(active.lines[1].contractedMxn).toBe(2900);
    expect(active.conditions).toEqual(['Tiempo estimado de 3 a 4 dias habiles.']);
    expect(active.make).toBeNull();
    expect(active.presentation).toEqual({ make: null, provenance: 'unknown', label: 'Sedán 2019' });
    expect(store.calls.some((call) => call.startsWith('PHOTO') || call.includes('data/cases') || call.includes('data/commercial'))).toBe(false);
    expect(JSON.stringify(detail)).not.toContain('fuente-rq-secreta');
    await expect(readCalibrationRepair(store, 'CQ-100201')).rejects.toMatchObject({ code: 'invalid' });
    await expect(readCalibrationRepair(store, 'RQ-100099')).rejects.toMatchObject({ code: 'missing' });
  });

  it('no lee reparaciones sin autorización de owner', async () => {
    const store = archive({
      'data/repairs/index.json': JSON.stringify({ opportunities: {}, source_keys: {} }),
    });
    const controller = new CalibrationQueryController(new CalibrationQueryService(store));
    const previous = snapshotEnv();
    try {
      Object.assign(process.env, openEnv);
      await expect(controller.repairs({ ...owner, role: 'agent' }, {})).rejects.toBeInstanceOf(ForbiddenException);
      await expect(controller.repair({ ...owner, role: 'admin' }, 'RQ-100001')).rejects.toBeInstanceOf(ForbiddenException);
      Object.assign(process.env, { CALIBRATION_READ_ENABLED: 'false' });
      await expect(controller.repairs(owner, {})).rejects.toBeInstanceOf(NotFoundException);
      expect(store.calls).toEqual([]);
    } finally {
      restoreEnv(previous);
    }
  });

  it('une expedientes y oportunidades, pagina la secuencia y no presenta un recorrido parcial como completo', async () => {
    const stored: Record<string, string> = {
      'data/index.json': JSON.stringify({
        cases: {
          'AF-000010': 'mazda',
          'AF-000020': 'archivo',
          'AF-000030': 'pendiente',
          'AF-000040': 'empate',
        },
      }),
      'data/cases/AF-000010.json': visualCase('AF-000010', {
        updated_at: '2026-01-01T00:00:00.000Z',
        vehicle: {
          make: 'Mazda',
          make_evidence: 'customer_provided',
          model: 'Sedán',
          model_evidence: 'customer_provided',
          year: 2018,
          year_evidence: 'customer_provided',
          variant: null,
          variant_evidence: 'unknown',
        },
      }),
      'data/cases/AF-000020.json': visualCase('AF-000020', {
        updated_at: '2026-03-01T00:00:00.000Z',
        photo_archive_status: 'archived_private',
        photo_refs: [],
      }),
      'data/cases/AF-000030.json': visualCase('AF-000030', {
        updated_at: '2026-05-01T00:00:00.000Z',
        photo_archive_status: 'pending_private_archive',
      }),
      'data/cases/AF-000040.json': visualCase('AF-000040', {
        updated_at: '2026-02-01T00:00:00.000Z',
      }),
      'data/repairs/index.json': JSON.stringify({
        opportunities: {
          aveo: { quote_ids: ['RQ-000010'] },
          jetta: { quote_ids: ['RQ-000020', 'RQ-000021'] },
          empate: { quote_ids: ['RQ-000040'] },
        },
      }),
      'data/repairs/quotes/RQ-000010.json': JSON.stringify(repairQuote('RQ-000010', 1, null, 'Aveo', 2026, null, '2026-06-01T00:00:00.000Z')),
      'data/repairs/quotes/RQ-000020.json': JSON.stringify(repairQuote('RQ-000020', 1, null, 'Jetta', 2012, null, '2026-04-01T00:00:00.000Z')),
      'data/repairs/quotes/RQ-000021.json': JSON.stringify(repairQuote('RQ-000021', 2, 'RQ-000020', 'Jetta', 2012, null, '2026-04-02T00:00:00.000Z')),
      'data/repairs/quotes/RQ-000040.json': JSON.stringify(repairQuote('RQ-000040', 1, null, 'Gol', 2011, null, '2026-02-01T00:00:00.000Z')),
      'data/commercial/index.json': JSON.stringify({
        opportunities: { pintura: { quote_ids: ['CQ-000006', 'CQ-000007'] } },
      }),
      'data/commercial/quotes/CQ-000006.json': JSON.stringify(quote('CQ-000006', 1, null)),
      'data/commercial/quotes/CQ-000007.json': JSON.stringify(quote('CQ-000007', 2, 'CQ-000006')),
    };
    const store = archive(stored);
    const listed = await listCalibrationRepairWork(store, {});
    expect(listed.items.map((item) => item.id)).toEqual([
      'RQ-000010',
      'AF-000030',
      'RQ-000021',
      'AF-000020',
      'RQ-000040',
      'AF-000040',
      'AF-000010',
    ]);
    expect(listed.items.map((item) => item.contract)).toEqual([
      'repair', 'visual', 'repair', 'visual', 'repair', 'visual', 'visual',
    ]);
    const jetta = listed.items.find((item) => item.id === 'RQ-000021');
    expect(jetta).toMatchObject({ evidence: 'text', revisionCount: 2 });
    expect(listed.items.some((item) => item.id === 'RQ-000020' || item.id.startsWith('CQ-'))).toBe(false);
    expect(listed.items.every((item) => !('recordedAt' in item))).toBe(true);
    expect(JSON.stringify(listed)).not.toContain('fuente-rq-secreta');
    const detail = await readCalibrationRepair(store, 'RQ-000020');
    expect(detail.headQuoteId).toBe('RQ-000021');
    expect(detail.revisions).toHaveLength(2);
    expect(detail.integrity).toBe(jetta && 'integrity' in jetta ? jetta.integrity : '');
    expect(JSON.stringify(detail)).not.toContain('recordedAt');

    expect((await listCalibrationRepairWork(store, { q: 'mazda' })).items.map((item) => item.id)).toEqual(['AF-000010']);
    expect((await listCalibrationRepairWork(store, { q: 'aveo' })).items.map((item) => item.id)).toEqual(['RQ-000010']);
    expect((await listCalibrationRepairWork(store, { q: 'RQ-000021' })).items.map((item) => item.id)).toEqual(['RQ-000021']);
    expect((await listCalibrationRepairWork(store, { evidence: 'photographs' })).items.map((item) => item.id)).toEqual(['AF-000020']);
    expect((await listCalibrationRepairWork(store, { evidence: 'text' })).items.map((item) => item.id)).toEqual([
      'RQ-000010',
      'RQ-000021',
      'RQ-000040',
    ]);
    expect((await listCalibrationRepairWork(store, { evidence: 'pending' })).items.map((item) => item.id)).toEqual(['AF-000030']);
    const textPage = await listCalibrationRepairWork(store, { evidence: 'text', limit: '2' });
    expect(textPage.items.map((item) => item.id)).toEqual(['RQ-000010', 'RQ-000021']);
    expect(textPage.nextCursor).toBe('RQ-000021');
    expect((await listCalibrationRepairWork(store, { evidence: 'text', limit: '2', cursor: 'RQ-000021' })).items.map((item) => item.id)).toEqual(['RQ-000040']);

    const first = await listCalibrationRepairWork(store, { limit: '2' });
    const second = await listCalibrationRepairWork(store, { limit: '2', cursor: first.nextCursor ?? '' });
    const third = await listCalibrationRepairWork(store, { limit: '2', cursor: second.nextCursor ?? '' });
    const fourth = await listCalibrationRepairWork(store, { limit: '2', cursor: third.nextCursor ?? '' });
    const collected = [...first.items, ...second.items, ...third.items, ...fourth.items].map((item) => item.id);
    expect(collected).toEqual(listed.items.map((item) => item.id));
    expect(new Set(collected).size).toBe(collected.length);
    expect(fourth.nextCursor).toBeNull();
    expect(listed.truncated).toBe(false);

    await expect(listCalibrationRepairWork(store, { cursor: 'CQ-000006' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(listCalibrationRepairWork(store, { cursor: 'AF-000099' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(listCalibrationRepairWork(store, { evidence: 'text', cursor: 'AF-000030' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(listCalibrationRepairWork(store, { evidence: 'otra' })).rejects.toMatchObject({ code: 'invalid' });

    const summary = await readCalibrationSummary(store);
    expect(summary.repairs).toEqual({ recordCount: 7, caseCount: 4, opportunityCount: 3, truncated: false });
    expect(summary.paint).toEqual({ opportunityCount: 1, quoteCount: 2, truncated: false });
    expect(summary.evidence).toEqual({ photoCount: 0, truncated: false });
    expect(summary.pending).toEqual({ caseCount: 1, truncated: false });
  });

  it('recorre como máximo 200 registros y marca la cifra parcial', async () => {
    const cases: Record<string, string> = {};
    const stored: Record<string, string> = {};
    for (let number = 1; number <= 201; number += 1) {
      const id = `AF-${String(number).padStart(6, '0')}`;
      cases[id] = 'fila';
      stored[`data/cases/${id}.json`] = visualCase(id, {
        photo_archive_status: number === 1 ? 'pending_private_archive' : 'not_provided',
        updated_at: '2026-01-01T00:00:00.000Z',
      });
    }
    stored['data/index.json'] = JSON.stringify({ cases });
    const opportunities: Record<string, { quote_ids: string[] }> = {};
    for (let number = 1; number <= 201; number += 1) {
      const id = `RQ-${String(number).padStart(6, '0')}`;
      opportunities[`fila-${number}`] = { quote_ids: [id] };
      stored[`data/repairs/quotes/${id}.json`] = JSON.stringify(repairQuote(id, 1, null, 'Aveo', 2026));
    }
    stored['data/repairs/index.json'] = JSON.stringify({ opportunities });
    const store = archive(stored);
    const listed = await listCalibrationRepairWork(store, { limit: '50' });
    const ids = new Set<string>();
    let cursor = listed.nextCursor;
    listed.items.forEach((item) => ids.add(item.id));
    let guard = 0;
    while (cursor) {
      const page = await listCalibrationRepairWork(store, { limit: '50', cursor });
      expect(page.items.some((item) => ids.has(item.id))).toBe(false);
      page.items.forEach((item) => ids.add(item.id));
      cursor = page.nextCursor;
      guard += 1;
      if (guard > 10) break;
    }
    expect(ids.has('AF-000001')).toBe(false);
    expect(ids.has('RQ-000001')).toBe(false);
    expect(ids.has('AF-000201')).toBe(true);
    expect(ids.has('RQ-000201')).toBe(true);
    expect(ids.size).toBe(400);
    expect(listed.truncated).toBe(true);
    expect(store.calls.some((call) => call.includes('data/cases/AF-000001.json'))).toBe(false);
    expect(store.calls.some((call) => call.includes('data/repairs/quotes/RQ-000001.json'))).toBe(false);
    const outside = await listCalibrationRepairWork(store, { q: 'AF-000001' });
    expect(outside.items).toEqual([]);
    expect(outside.truncated).toBe(true);
    const summary = await readCalibrationSummary(store);
    expect(summary.repairs).toEqual({ recordCount: 402, caseCount: 201, opportunityCount: 201, truncated: false });
    expect(summary.pending).toEqual({ caseCount: 0, truncated: true });
    expect(summary.evidence.truncated).toBe(true);
    expect(store.calls.some((call) => /data\/evidence\/(?:commercial|repairs)\/(?:CQ|RQ)-\d{6}\//.test(call))).toBe(false);
    const catalogReads = store.calls.filter((call) => call === 'GET data/evidence/index.json');
    expect(catalogReads.length).toBeGreaterThan(0);
    expect(catalogReads.length).toBeLessThanOrEqual(12);
  });

  it('no lee el listado unido sin autorización de owner', async () => {
    const store = archive({ 'data/index.json': JSON.stringify({ cases: {} }) });
    const controller = new CalibrationQueryController(new CalibrationQueryService(store));
    const previous = snapshotEnv();
    try {
      Object.assign(process.env, openEnv);
      await expect(controller.repairWork({ ...owner, role: 'agent' }, {})).rejects.toBeInstanceOf(ForbiddenException);
      await expect(controller.repairWork(undefined as unknown as AuthenticatedUser, {})).rejects.toBeInstanceOf(ForbiddenException);
      Object.assign(process.env, { CALIBRATION_READ_ENABLED: 'false' });
      await expect(controller.repairWork(owner, {})).rejects.toBeInstanceOf(NotFoundException);
      expect(store.calls).toEqual([]);
    } finally {
      restoreEnv(previous);
    }
  });

  it('no abre escritura ni monta el módulo de ingesta', () => {
    const controller = readFileSync(join(__dirname, 'calibration-query.module.ts'), 'utf8');
    const app = readFileSync(join(__dirname, '../app.module.ts'), 'utf8');
    const source = readFileSync(join(__dirname, 'calibration-query-source.ts'), 'utf8');
    expect(controller).not.toMatch(/@(Post|Put|Patch|Delete)\(/);
    expect(controller).toContain("@Get('summary')");
    expect(controller).toContain("@Get('repairs')");
    expect(controller).toContain("@Get('repair-work')");
    expect(controller).toContain("@Get('repairs/:quoteId')");
    expect(controller).toContain("@Get('quotes/:quoteId/evidence')");
    expect(controller).toContain("@Get('quotes/:quoteId/evidence/:evidenceId')");
    expect(controller).toContain("@Get('repairs/:quoteId/evidence')");
    expect(controller).toContain("@Get('repairs/:quoteId/evidence/:evidenceId')");
    expect(controller).not.toContain('repair-quote-import');
    expect(app).toContain('CalibrationQueryModule');
    expect(app).not.toContain('CalibrationModule');
    expect(app).not.toContain('CalibrationIngestController');
    expect(source).not.toContain("method: 'PUT'");
    expect(source).not.toContain("method: 'PATCH'");
    expect(source).not.toContain("method: 'DELETE'");
    expect(source).toContain("permissions: { contents: 'read' }");
    expect(source).toContain('expiresAtMs - RENEW_BEFORE_MS');
    const strategy = readFileSync(join(__dirname, '../auth/strategies/jwt.strategy.ts'), 'utf8');
    const auth = readFileSync(join(__dirname, '../auth/auth.service.ts'), 'utf8');
    expect(strategy).toContain('ExtractJwt.fromAuthHeaderAsBearerToken()');
    expect(strategy).not.toContain('req.body');
    expect(auth).toContain('email: user.email');
    expect(auth).toContain('role: user.role');
    expect(controller).toContain("@Header('Cache-Control', 'private, no-store')");
    expect(controller).toContain('@UseGuards(JwtAuthGuard)');
    expect(controller).toContain('@CurrentUser() user: AuthenticatedUser');
  });

  it('vincula la evidencia al documento exacto y la separa de AF', async () => {
    const bytes = minimalDecodablePng();
    const digest = sha(bytes);
    const received = 'ab'.repeat(32);
    const publicId = evidencePublicId('RQ-000021', 'EV-000001', digest);
    const manifest = {
      schema_version: '1.0.0',
      evidence_id: 'EV-000001',
      subject_kind: 'repair_quote',
      subject_id: 'RQ-000021',
      storage_status: 'verified',
      provenance: 'anonymized_copy',
      human_review_id: 'RV-000001',
      reviewed_sha256: digest,
      received_sha256: received,
      authorization: 'authenticated_owner',
      actor_key: 'cd'.repeat(32),
      visible_identifiers_reviewed: true,
      delivery_type: 'authenticated',
      content_sha256: digest,
      mime_type: 'image/png',
      asset_public_id: publicId,
      asset_version: 4,
    };
    const index = {
      schema_version: '1.0.0',
      subject_kind: 'repair_quote',
      subject_id: 'RQ-000021',
      items: [
        {
          evidence_id: 'EV-000001',
          link_id: 'LN-000002',
          state: 'verified',
          received_sha256: received,
          content_sha256: digest,
          provenance: 'anonymized_copy',
        },
        {
          evidence_id: 'EV-000002',
          link_id: 'LN-000003',
          state: 'privacy_pending',
          received_sha256: 'cd'.repeat(32),
          content_sha256: null,
          provenance: null,
        },
      ],
      link_ids: ['LN-000001', 'LN-000002', 'LN-000003'],
    };
    const orphan = {
      ...index,
      subject_id: 'CQ-000099',
      items: index.items.map((item) => ({ ...item, state: 'verified' })),
    };
    const stored: Record<string, string> = {
      'data/index.json': JSON.stringify({ cases: { 'AF-000030': 'fila' } }),
      'data/cases/AF-000030.json': visualCase('AF-000030', {
        photo_archive_status: 'archived_private',
        updated_at: '2026-11-14T04:00:00.000Z',
      }),
      'data/repairs/index.json': JSON.stringify({
        opportunities: { jetta: { quote_ids: ['RQ-000020', 'RQ-000021'] } },
      }),
      'data/repairs/quotes/RQ-000020.json': JSON.stringify(repairQuote('RQ-000020', 1, null, 'Jetta', 2012)),
      'data/repairs/quotes/RQ-000021.json': JSON.stringify(repairQuote('RQ-000021', 2, 'RQ-000020', 'Jetta', 2012)),
      'data/commercial/index.json': JSON.stringify({
        opportunities: { pintura: { quote_ids: ['CQ-000010'] } },
      }),
      'data/commercial/quotes/CQ-000010.json': JSON.stringify(quote('CQ-000010', 1, null)),
      'data/evidence/repairs/RQ-000021/index.json': JSON.stringify(index),
      'data/evidence/repairs/RQ-000021/manifests/EV-000001.json': JSON.stringify(manifest),
      'data/evidence/repairs/RQ-000021/reviews/RV-000001.json': JSON.stringify({
        schema_version: '1.0.0',
        review_id: 'RV-000001',
        evidence_id: 'EV-000001',
        subject_id: 'RQ-000021',
        received_sha256: received,
        reviewed_sha256: digest,
        authorization: 'authenticated_owner',
        actor_key: 'cd'.repeat(32),
        visible_identifiers_reviewed: true,
      }),
      'data/evidence/index.json': JSON.stringify({
        schema_version: '1.0.0',
        commercial: { 'CQ-000010': { verified: 0, pending: 0 } },
        repairs: { 'RQ-000021': { verified: 1, pending: 1 } },
      }),
      'data/evidence/commercial/CQ-000099/index.json': JSON.stringify(orphan),
    };
    const store = archive(stored, new Map([[digest, bytes]]));
    const quoteDetail = await readCalibrationQuote(store, 'CQ-000010');
    expect(quoteDetail.revisions[0].quotedMxn).toBe(34000);
    expect(store.calls.some((call) => call.includes('data/evidence'))).toBe(false);

    const linked = await listCalibrationEvidence(store, 'RQ-000021');
    expect(linked.items).toEqual([
      { id: 'EV-000001', state: 'verified', provenance: 'anonymized_copy' },
      { id: 'EV-000002', state: 'privacy_pending', provenance: null },
    ]);
    expect(JSON.stringify(linked)).not.toContain(received);
    expect(JSON.stringify(linked)).not.toContain(publicId);
    expect(JSON.stringify(linked)).not.toContain('https://');
    expect(await listCalibrationEvidence(store, 'RQ-000020')).toEqual({ subjectId: 'RQ-000020', items: [] });
    expect(await listCalibrationEvidence(store, 'CQ-000010')).toEqual({ subjectId: 'CQ-000010', items: [] });
    await expect(listCalibrationEvidence(store, 'CQ-000099')).rejects.toMatchObject({ code: 'missing' });

    const image = await readCalibrationEvidence(store, 'RQ-000021', 'EV-000001');
    expect(image.mime).toBe('image/png');
    expect(image.bytes.equals(bytes)).toBe(true);
    expect(image).not.toHaveProperty('publicId');
    const reviewPath = 'data/evidence/repairs/RQ-000021/reviews/RV-000001.json';
    const authenticReview = stored[reviewPath];
    stored[reviewPath] = JSON.stringify({
      schema_version: '1.0.0',
      review_id: 'RV-000001',
      evidence_id: 'EV-000001',
      subject_id: 'RQ-000021',
      received_sha256: received,
      reviewed_sha256: digest,
      confirmation: 'human_reviewed',
      operator_role: 'owner',
    });
    await expect(readCalibrationEvidence(store, 'RQ-000021', 'EV-000001')).rejects.toMatchObject({ code: 'missing' });
    stored[reviewPath] = authenticReview;
    await expect(readCalibrationEvidence(store, 'RQ-000021', 'EV-000002')).rejects.toMatchObject({ code: 'missing' });
    const swapped = { ...manifest, asset_public_id: `pegazuz_calibration/AF-000030/${digest.slice(0, 32)}` };
    stored['data/evidence/repairs/RQ-000021/manifests/EV-000001.json'] = JSON.stringify(swapped);
    await expect(readCalibrationEvidence(store, 'RQ-000021', 'EV-000001')).rejects.toMatchObject({ code: 'missing' });
    expect(store.calls.some((call) => call.includes('pegazuz_calibration/AF-'))).toBe(false);

    const beforeList = store.calls.length;
    const listed = await listCalibrationRepairWork(store, {});
    const listCalls = store.calls.slice(beforeList);
    expect(listCalls.some((call) => call.includes('data/evidence/repairs/RQ-'))).toBe(false);
    expect(listCalls.filter((call) => call === 'GET data/evidence/index.json')).toHaveLength(1);
    expect(listed.items.find((item) => item.id === 'RQ-000021')).toMatchObject({ evidence: 'photographs', revisionCount: 2 });
    expect(listed.items.find((item) => item.id === 'AF-000030')).toMatchObject({ contract: 'visual', evidence: 'photographs' });
    expect(listed.items.map((item) => item.id)).not.toContain('RQ-000020');
    expect((await listCalibrationRepairWork(store, { evidence: 'text' })).items.map((item) => item.id)).not.toContain('RQ-000021');
    expect((await listCalibrationRepairWork(store, { evidence: 'photographs' })).items.map((item) => item.id)).toEqual([
      'AF-000030',
      'RQ-000021',
    ]);
    const summary = await readCalibrationSummary(store);
    expect(summary.evidence.photoCount).toBe(1);
    expect(summary.pending.caseCount).toBe(0);

    const controller = new CalibrationQueryController(new CalibrationQueryService(store));
    const previous = snapshotEnv();
    try {
      Object.assign(process.env, openEnv);
      await expect(controller.repairEvidence({ ...owner, role: 'agent' }, 'RQ-000021')).rejects.toBeInstanceOf(ForbiddenException);
      Object.assign(process.env, { CALIBRATION_READ_ENABLED: 'false' });
      const callsBefore = store.calls.length;
      await expect(controller.quoteEvidence(owner, 'CQ-000010')).rejects.toBeInstanceOf(NotFoundException);
      expect(store.calls).toHaveLength(callsBefore);
    } finally {
      restoreEnv(previous);
    }
  });
});

function readTokenBody() {
  return {
    token: 'ghs_readtoken',
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    permissions: { contents: 'read', metadata: 'read' },
    repository_selection: 'selected',
    repositories: [{
      name: 'pegazuz-calibration-data',
      full_name: 'arturo2565-alt/pegazuz-calibration-data',
      private: true,
    }],
  };
}

function snapshotEnv(): NodeJS.ProcessEnv {
  return { ...process.env };
}

function restoreEnv(previous: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in previous)) delete process.env[key];
  }
  Object.assign(process.env, previous);
}

function repairQuote(
  id: string,
  revision: number,
  prior: string | null,
  model: string,
  year: number,
  contractedLabor: number | null = null,
  recordedAt = '2026-11-14T03:25:39.889Z',
) {
  const laborContracted = contractedLabor == null
    ? { amount_mxn: null, validation: 'not_provided' }
    : { amount_mxn: contractedLabor, validation: 'human_confirmed' };
  return {
    schema_version: '1.0.0',
    quote_id: id,
    revision,
    recorded_at: recordedAt,
    evidence: 'text_only',
    photo_status: 'not_provided',
    source: {
      kind: 'autofix_human_repair_quote',
      source_case_key: 'fuente-rq-secreta',
      opportunity_key: 'fuente-rq-secreta',
      prior_quote_id: prior,
      quoted_at: null,
    },
    vehicle: {
      make: null,
      make_evidence: 'unknown',
      model,
      model_evidence: 'customer_provided',
      year,
      year_evidence: 'customer_provided',
      variant: null,
      variant_evidence: 'unknown',
    },
    lines: [
      {
        line_id: 'L01',
        part: 'fascia delantera',
        role: 'part',
        labor: null,
        prices: {
          quoted: { amount_mxn: 2900, validation: 'human_confirmed' },
          contracted: { amount_mxn: null, validation: 'not_provided' },
          collected: { amount_mxn: null, validation: 'not_provided' },
        },
      },
      {
        line_id: 'L02',
        part: 'fascia delantera',
        role: 'labor',
        labor: 'mount_and_paint',
        prices: {
          quoted: { amount_mxn: 3400, validation: 'human_confirmed' },
          contracted: laborContracted,
          collected: { amount_mxn: null, validation: 'not_provided' },
        },
      },
    ],
    quoted_total_mxn: 6300,
    conditions: ['Tiempo estimado de 3 a 4 dias habiles.'],
    status: 'human_verified',
  };
}

function quote(id: string, revision: number, prior: string | null, contracted: number | null = null) {
  return {
    schema_version: '1.0.0',
    quote_id: id,
    revision,
    recorded_at: '2026-11-13T20:00:00.000Z',
    source: {
      kind: 'autofix_human_commercial_quote',
      source_case_key: `fuente-${id}`,
      opportunity_key: 'oportunidad-muestra',
      prior_quote_id: prior,
      quoted_at: null,
    },
    vehicle: {
      make: 'Honda',
      make_evidence: 'customer_provided',
      model: 'CR-V',
      model_evidence: 'customer_provided',
      year: 2010,
      year_evidence: 'customer_provided',
      variant: null,
      variant_evidence: 'unknown',
    },
    service: 'bath_with_bodywork',
    colors: {
      current: null,
      current_evidence: 'unknown',
      requested: null,
      requested_evidence: 'unknown',
    },
    work_scope: ['bodywork'],
    prices: {
      quoted: { amount_mxn: 34000, validation: 'human_confirmed' },
      contracted: contracted == null
        ? { amount_mxn: null, validation: 'not_provided' }
        : { amount_mxn: contracted, validation: 'human_confirmed' },
      collected: { amount_mxn: null, validation: 'not_provided' },
    },
    status: 'human_verified',
  };
}
