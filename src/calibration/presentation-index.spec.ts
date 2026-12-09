import { CalibrationQueryError, capturePresentationIndex, listCalibrationRepairWork, readCalibrationSummary, type CalibrationArchive, type PhotoLocator } from './calibration-query';
import { applyPresentationDocument, VISUAL_PRESENTATION_PATH } from './presentation-index';
import { classifyIntakeHost } from './intake-session';
import { measureCalibrationRead, noteGithubBytes, noteGithubHttp, noteGithubQueued, notePhotoFetch, publicCalibrationSpan } from './calibration-read-meter';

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
    async photo(_locator: PhotoLocator) {
      return Buffer.from('fotografia');
    },
  };
}

function population(count: number) {
  const files: Record<string, string | null> = {
    'data/commercial/index.json': JSON.stringify({ opportunities: {} }),
    'data/repairs/index.json': JSON.stringify({ opportunities: {} }),
    'data/evidence/index.json': JSON.stringify({ commercial: {}, repairs: {} }),
  };
  const cases: Record<string, string> = {};
  for (let number = 1; number <= count; number += 1) {
    const id = `AF-${String(number).padStart(6, '0')}`;
    cases[id] = `data/cases/${id}.json`;
    files[`data/cases/${id}.json`] = JSON.stringify({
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
      photo_refs: ['IMG-000001'],
      photo_archive_status: 'archived_private',
      updated_at: `2026-12-05T00:00:${String(number % 60).padStart(2, '0')}.000Z`,
    });
  }
  files['data/index.json'] = JSON.stringify({ cases });
  return files;
}

describe('índice de presentación', () => {
  it.each([50, 150, 200, 1000])('sirve %i expedientes sin abrir cada documento', async (count) => {
    const files = population(count);
    const store = counted(files);
    const before = await listCalibrationRepairWork(store, { limit: '20' });
    const captured = await capturePresentationIndex(store);
    expect(captured.visual.complete).toBe(true);
    expect(captured.repairs.complete).toBe(true);
    expect(captured.commercial.complete).toBe(true);
    expect(captured.visual.document!.length).toBeLessThan(1_048_576);
    const again = await capturePresentationIndex(store);
    expect(again.visual.document).toBe(captured.visual.document);
    expect(applyPresentationDocument(captured.visual, captured.visual.document).reason).toBe('unchanged');
    files[VISUAL_PRESENTATION_PATH] = captured.visual.document;
    files['data/presentation/repairs.json'] = captured.repairs.document;
    files['data/presentation/commercial.json'] = captured.commercial.document;
    store.calls.splice(0);
    const summary = await readCalibrationSummary(store);
    const summaryCalls = store.calls.splice(0);
    const first = await listCalibrationRepairWork(store, { limit: '20' });
    const firstCalls = store.calls.splice(0);
    const second = await listCalibrationRepairWork(store, { limit: '20', cursor: first.nextCursor ?? '' });
    const secondCalls = store.calls.splice(0);
    expect(summary.repairs.caseCount).toBe(count);
    expect(summary.evidence.photoCount).toBe(count);
    expect(summary.evidence.truncated).toBe(false);
    expect(summaryCalls.filter((path) => path.startsWith('data/cases/'))).toHaveLength(0);
    expect(first.items).toHaveLength(20);
    expect(first.items.map((item) => item.id)).toEqual(count <= 200 ? before.items.map((item) => item.id) : first.items.map((item) => item.id));
    expect(second.items).toHaveLength(20);
    expect(second.items.map((item) => item.id).some((id) => first.items.map((item) => item.id).includes(id))).toBe(false);
    expect(firstCalls.filter((path) => path.startsWith('data/cases/'))).toHaveLength(0);
    expect(secondCalls.filter((path) => path.startsWith('data/cases/'))).toHaveLength(0);
    expect(firstCalls.filter((path) => path.startsWith('data/photos/'))).toHaveLength(0);
  });

  it('un índice incompleto no se presenta como la colección', async () => {
    const files = population(50);
    const store = counted(files);
    const captured = await capturePresentationIndex(store);
    const parsed = JSON.parse(captured.visual.document!) as { cards: Record<string, unknown> };
    delete parsed.cards['AF-000050'];
    files[VISUAL_PRESENTATION_PATH] = JSON.stringify(parsed);
    files['data/presentation/repairs.json'] = captured.repairs.document;
    files['data/presentation/commercial.json'] = captured.commercial.document;
    store.calls.splice(0);
    const summary = await readCalibrationSummary(store);
    expect(summary.evidence.truncated).toBe(false);
    expect(store.calls.filter((path) => path.startsWith('data/cases/')).length).toBeGreaterThan(0);
    const missing = { document: null, complete: false, missing: ['AF-000050'] };
    expect(applyPresentationDocument(missing, null).reason).toBe('incomplete');
    expect(applyPresentationDocument(missing, null).write).toBeNull();
  });

  it('clasifica el transporte y no publica rutas en el medidor', async () => {
    expect(classifyIntakeHost('https://api.github.com/repos/example')).toBe('github');
    expect(classifyIntakeHost('https://api.cloudinary.com/v1_1/demo/image/upload')).toBe('cloudinary');
    const measured = await measureCalibrationRead(async () => {
      noteGithubQueued(4);
      noteGithubHttp('data/index.json', 10, 0);
      noteGithubBytes(30);
      noteGithubHttp('data/cases/AF-000001.json', 15, 0);
      noteGithubBytes(90);
      noteGithubHttp('data/annotations/color/visual/AF-000001/index.json', 6, 0);
      noteGithubHttp('data/photos/AF-000001/IMG-000001.json', 8, 0);
      notePhotoFetch(12, 40);
    });
    const visible = publicCalibrationSpan(measured.span);
    expect(visible.githubReads).toBe(4);
    expect(visible.indexReads).toBe(1);
    expect(visible.documentReads).toBe(1);
    expect(visible.annotationReads).toBe(1);
    expect(visible.manifestReads).toBe(1);
    expect(visible.bytes).toBe(120);
    expect(visible.queueMs).toBe(4);
    expect(visible.photoReads).toBe(1);
    expect(visible.photoBytes).toBe(40);
    expect(JSON.stringify(visible)).not.toContain('AF-');
    expect(JSON.stringify(visible)).not.toContain('github.com');
  });
});
