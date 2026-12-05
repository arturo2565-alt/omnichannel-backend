import { createHash } from 'node:crypto';
import { CalibrationQueryError, readCalibrationCase, readCalibrationPhoto, readCalibrationSummary, listCalibrationRepairWork, listCalibrationOpportunities, type CalibrationArchive, type PhotoLocator } from './calibration-query';
import { clearCalibrationReadCache, readCalibrationCached } from './calibration-read-cache';

/**
 * El almacén es instantáneo. Las cifras miden lecturas, no la latencia de GitHub.
 */

function counted(files: Record<string, string | null>): CalibrationArchive & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async read(path: string) {
      calls.push(path);
      if (!(path in files)) return null;
      const text = files[path];
      if (text == null) throw new CalibrationQueryError('unavailable');
      return text;
    },
    async photo(locator: PhotoLocator) {
      calls.push(`photo:${locator.sha256}`);
      return PHOTO_BYTES;
    },
  };
}

function caseFile(id: string, photos: number, status: 'archived_private' | 'pending_private_archive' = 'archived_private') {
  const refs = Array.from({ length: photos }, (_, index) => `IMG-${String(index + 1).padStart(6, '0')}`);
  return JSON.stringify({
    schema_version: '1.0.0',
    case_id: id,
    source: { kind: 'autofix_human_quote', source_case_key: `fuente-${id}`, quoted_at: null },
    vehicle: {
      make: 'Volkswagen',
      make_evidence: 'customer_provided',
      model: 'Jetta',
      model_evidence: 'customer_provided',
      year: 2013,
      year_evidence: 'customer_provided',
      variant: null,
      variant_evidence: 'unknown',
    },
    line_items: [{
      line_id: 'L1',
      part: 'Puerta',
      treatment: 'repair_paint',
      price_mxn: 4500,
      damage_severity: 'unknown',
      validation: 'human_confirmed',
    }],
    visual_observations: [],
    status: 'human_verified',
    photo_refs: refs,
    photo_archive_status: status,
    updated_at: '2026-12-05T00:00:00.000Z',
  });
}

const PHOTO_BYTES = Buffer.from('fotografia');
const PHOTO_SHA = createHash('sha256').update(PHOTO_BYTES).digest('hex');

function manifest(caseId: string, photoId: string) {
  const sha = PHOTO_SHA;
  return JSON.stringify({
    schema_version: '1.0.0',
    photo_id: photoId,
    case_id: caseId,
    storage_provider: 'cloudinary',
    storage_status: 'verified',
    asset_public_id: `pegazuz_calibration/${caseId}/${sha.slice(0, 32)}`,
    asset_version: 1,
    delivery_type: 'authenticated',
    content_sha256: sha,
    mime_type: 'image/jpeg',
    size_bytes: 10,
  });
}

function population(count: number, photosEach: number) {
  const files: Record<string, string | null> = {
    'data/commercial/index.json': JSON.stringify({ opportunities: {} }),
    'data/repairs/index.json': JSON.stringify({ opportunities: {} }),
    'data/evidence/index.json': JSON.stringify({ commercial: {}, repairs: {} }),
  };
  const cases: Record<string, string> = {};
  for (let number = 1; number <= count; number += 1) {
    const id = `AF-${String(number).padStart(6, '0')}`;
    cases[id] = `data/cases/${id}.json`;
    files[`data/cases/${id}.json`] = caseFile(id, photosEach);
    for (let photo = 1; photo <= photosEach; photo += 1) {
      const photoId = `IMG-${String(photo).padStart(6, '0')}`;
      files[`data/photos/${id}/${photoId}.json`] = manifest(id, photoId);
    }
  }
  files['data/index.json'] = JSON.stringify({ cases });
  return files;
}

function reads(calls: string[], prefix: string) {
  return calls.filter((path) => path.startsWith(prefix)).length;
}

describe('escala de lecturas del Centro', () => {
  it.each([50, 200, 1000])('abre %i expedientes sin leer manifiestos', async (count) => {
    const photosEach = 4;
    const store = counted(population(count, photosEach));
    const started = Date.now();
    const summary = await readCalibrationSummary(store);
    const summaryMs = Date.now() - started;
    const summaryCalls = store.calls.splice(0);
    const listedAt = Date.now();
    const listed = await listCalibrationRepairWork(store, {});
    const listMs = Date.now() - listedAt;
    const listCalls = store.calls.splice(0);
    const window = Math.min(count, 200);

    expect(summary.repairs.caseCount).toBe(count);
    expect(summary.evidence.photoCount).toBe(window * photosEach);
    expect(summary.evidence.truncated).toBe(count > 200);
    expect(summary.pending.truncated).toBe(count > 200);
    expect(reads(summaryCalls, 'data/photos/')).toBe(0);
    expect(reads(summaryCalls, 'photo:')).toBe(0);
    expect(reads(summaryCalls, 'data/cases/')).toBe(window);
    expect(summaryCalls.filter((path) => path === 'data/index.json')).toHaveLength(1);

    expect(listed.items).toHaveLength(Math.min(window, 20));
    expect(listed.truncated).toBe(count > 200);
    expect(reads(listCalls, 'data/photos/')).toBe(0);
    expect(reads(listCalls, 'data/cases/')).toBe(window);
    expect(summaryMs).toBeLessThan(2000);
    expect(listMs).toBeLessThan(2000);
  });

  it('el detalle y la galería leen el expediente una vez y solo sus manifiestos', async () => {
    const store = counted(population(50, 4));
    store.calls.splice(0);
    const detail = await readCalibrationCase(store, 'AF-000050');
    expect(detail.photos).toHaveLength(4);
    expect(detail.photos.every((photo) => photo.verified)).toBe(true);
    expect(detail.integrity).toBe('complete');
    expect(store.calls.filter((path) => path === 'data/cases/AF-000050.json')).toHaveLength(1);
    expect(store.calls.filter((path) => path.startsWith('data/photos/AF-000050/'))).toHaveLength(4);
    expect(store.calls.some((path) => path.startsWith('photo:'))).toBe(false);

    store.calls.splice(0);
    const image = await readCalibrationPhoto(store, 'AF-000050', 'IMG-000002');
    expect(image.bytes.equals(PHOTO_BYTES)).toBe(true);
    expect(store.calls.filter((path) => path === 'data/cases/AF-000050.json')).toHaveLength(1);
    expect(store.calls.filter((path) => path.startsWith('data/photos/'))).toEqual([
      'data/photos/AF-000050/IMG-000002.json',
    ]);
    expect(store.calls.filter((path) => path.startsWith('photo:'))).toHaveLength(1);
  });

  it('un manifiesto ausente no se presenta como fotografía verificada en la ficha', async () => {
    const files = population(1, 1);
    delete files['data/photos/AF-000001/IMG-000001.json'];
    const store = counted(files);
    const summary = await readCalibrationSummary(store);
    expect(summary.evidence.photoCount).toBe(1);
    expect(store.calls.some((path) => path.startsWith('data/photos/'))).toBe(false);
    const detail = await readCalibrationCase(store, 'AF-000001');
    expect(detail.photos).toEqual([
      expect.objectContaining({ id: 'IMG-000001', status: 'missing', verified: false }),
    ]);
    expect(detail.integrity).toBe('incomplete');
  });

  it('la pintura integral no abre expedientes ni fotografías', async () => {
    const files = population(20, 2);
    files['data/commercial/index.json'] = JSON.stringify({
      opportunities: {
        'opp-1': { quote_ids: ['CQ-000001'] },
      },
    });
    files['data/commercial/quotes/CQ-000001.json'] = JSON.stringify({
      schema_version: '1.0.0',
      quote_id: 'CQ-000001',
      revision: 1,
      service: 'exterior_bath',
      status: 'human_verified',
      vehicle: {
        make: 'Volkswagen',
        make_evidence: 'customer_provided',
        model: 'Jetta',
        model_evidence: 'customer_provided',
        year: 2013,
        year_evidence: 'customer_provided',
        variant: null,
        variant_evidence: 'unknown',
      },
      colors: {},
      prices: { quoted: { amount_mxn: 8000, validation: 'human_confirmed' } },
      work_scope: [],
    });
    const store = counted(files);
    const paint = await listCalibrationOpportunities(store, {});
    expect(paint.items.map((item) => item.headQuoteId)).toEqual(['CQ-000001']);
    expect(store.calls.some((path) => path.startsWith('data/cases/') || path.startsWith('data/photos/'))).toBe(false);
    expect(store.calls.filter((path) => path.startsWith('data/commercial/quotes/'))).toEqual([
      'data/commercial/quotes/CQ-000001.json',
    ]);
  });

  it('un 403, 429 o 503 no se convierte en un listado completo y la siguiente lectura puede recuperarse', async () => {
    const files = population(3, 1);
    files['data/cases/AF-000002.json'] = null;
    const blocked = counted(files);
    await expect(readCalibrationSummary(blocked)).rejects.toMatchObject({ code: 'unavailable' });
    expect(blocked.calls.some((path) => path.startsWith('data/photos/'))).toBe(false);

    files['data/cases/AF-000002.json'] = caseFile('AF-000002', 1);
    const restored = counted(files);
    const summary = await readCalibrationSummary(restored);
    expect(summary.repairs.caseCount).toBe(3);
    expect(summary.evidence.photoCount).toBe(3);
  });

  it('un registro nuevo se ve en la siguiente apertura y no reutiliza un fallo', async () => {
    clearCalibrationReadCache();
    let text = caseFile('AF-000004', 1);
    let fail = true;
    let loads = 0;
    const load = async () => {
      loads += 1;
      if (fail) throw new Error('Calibration archive could not be read');
      return text;
    };
    await expect(readCalibrationCached('data/cases/AF-000004.json', load)).rejects.toThrow('could not be read');
    fail = false;
    text = caseFile('AF-000004', 2);
    await expect(readCalibrationCached('data/cases/AF-000004.json', load)).resolves.toContain('IMG-000002');
    clearCalibrationReadCache();
    text = caseFile('AF-000004', 3);
    await expect(readCalibrationCached('data/cases/AF-000004.json', load)).resolves.toContain('IMG-000003');
    expect(loads).toBe(3);
    clearCalibrationReadCache();
  });
});
