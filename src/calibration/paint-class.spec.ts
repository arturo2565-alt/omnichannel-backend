import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import { structuredBodyColor } from './body-color';
import { confirmVehicleColor, presentColorIndex, type ColorFiles } from './color-annotation';
import { interpretColorStatement } from './color-import';
import {
  classifyPaintColor,
  explicitPaintPair,
  simulatePaintSurcharge,
  visualOemHypothesis,
} from './paint-class';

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

class MemoryFiles implements ColorFiles {
  readonly files = new Map<string, { content: string; sha: string }>();
  readonly writes: string[] = [];

  async read(path: string) {
    return this.files.get(path) ?? null;
  }

  async write(path: string, content: string, sha?: string) {
    if (path.startsWith('data/cases/') || path.startsWith('data/repairs/quotes/') || path.startsWith('data/commercial/quotes/')) {
      throw new Error('el expediente no se reescribe');
    }
    const current = this.files.get(path);
    if (current && current.sha !== sha) throw new Error('conflict');
    const next = { content, sha: `git-${this.writes.length + 1}` };
    this.files.set(path, next);
    this.writes.push(path);
    return next.sha;
  }

  seed(path: string, content: string) {
    this.files.set(path, { content, sha: 'seed' });
  }
}

describe('clase de pintura', () => {
  it('separa el tono del sistema y no inventa el acabado estándar', () => {
    expect(classifyPaintColor('blanco tricapa', 'tricapa')).toMatchObject({ baseColor: 'WHITE', paintSystem: 'PEARL_TRICOAT', literalColor: 'blanco tricapa' });
    expect(classifyPaintColor('rojo', 'metálico')).toMatchObject({ baseColor: 'RED', paintSystem: 'STANDARD' });
    expect(classifyPaintColor('negro', 'mate')).toMatchObject({ baseColor: 'BLACK', paintSystem: 'SPECIAL_MATTE' });
    expect(classifyPaintColor('blanco', null)).toMatchObject({ baseColor: 'WHITE', paintSystem: null });
    expect(classifyPaintColor('gris oxford', null).literalColor).toBe('gris oxford');
    expect(classifyPaintColor('gris oxford', null).baseColor).toBe('GRAY_SILVER');
    expect(classifyPaintColor('bicapa', null).paintSystem).toBe('STANDARD');
    expect(classifyPaintColor('pintura bicapa', null)).toMatchObject({ baseColor: null, paintSystem: 'STANDARD' });
    expect(classifyPaintColor('sistema bicapa', null).paintSystem).toBe('STANDARD');
    expect(classifyPaintColor('tricapa', null).paintSystem).toBe('PEARL_TRICOAT');
    expect(classifyPaintColor('blanco perlado', null)).toMatchObject({ literalColor: 'blanco perlado', baseColor: 'WHITE', paintSystem: null });
    expect(classifyPaintColor('blanco', 'perlado')).toMatchObject({ baseColor: 'WHITE', paintSystem: null });
    expect(classifyPaintColor('rojo metálico tricapa', null)).toMatchObject({ literalColor: 'rojo metálico tricapa', baseColor: 'RED', paintSystem: 'PEARL_TRICOAT' });
    expect(classifyPaintColor('bicapa y tricapa', null).paintSystem).toBeNull();
    expect(classifyPaintColor('negro', 'satinado')).toMatchObject({ baseColor: 'BLACK', paintSystem: 'SPECIAL_MATTE' });
  });

  it('lee la frase humana y deja ambiguo un par que no es único', () => {
    expect(interpretColorStatement('Blanco tricapa')).toMatchObject({
      exteriorColor: 'Blanco',
      exteriorProvenance: 'human_declaration',
      finish: 'tricapa',
      finishProvenance: 'human_declaration',
    });
    expect(interpretColorStatement('Rojo metálico')).toMatchObject({ exteriorColor: 'Rojo', finish: 'metálico' });
    expect(interpretColorStatement('Rojo metálico tricapa')).toMatchObject({ exteriorColor: 'Rojo', finish: 'tricapa' });
    expect(interpretColorStatement('Rojo metálico y acabado tricapa')).toMatchObject({ exteriorColor: 'Rojo', finish: 'tricapa' });
    expect(interpretColorStatement('Bicapa y tricapa')).toMatchObject({ exteriorColor: null, exteriorProvenance: 'unknown', finish: null });
    expect(interpretColorStatement('Negro mate')).toMatchObject({ exteriorColor: 'Negro', finish: 'mate' });
    expect(interpretColorStatement('Blanco')).toMatchObject({ exteriorColor: 'Blanco', finish: null });
    expect(interpretColorStatement('bicapa')).toMatchObject({ exteriorColor: null, finish: 'bicapa', finishProvenance: 'human_declaration' });
    expect(interpretColorStatement('pintura bicapa')).toMatchObject({ finish: 'bicapa' });
    expect(interpretColorStatement('sistema bicapa')).toMatchObject({ finish: 'bicapa' });
    expect(interpretColorStatement('tricapa')).toMatchObject({ finish: 'tricapa' });
    expect(interpretColorStatement('blanco perlado')).toMatchObject({ exteriorColor: 'blanco', finish: 'perlado' });
    expect(explicitPaintPair('Puerta rojo y fascia azul')).toBeNull();
  });

  it('la visión no declara acabado ni código OEM', () => {
    expect(structuredBodyColor({ color: 'rojo', method: 'body_pixel_sample', status: 'clear' })).toEqual({
      literalColor: 'rojo',
      baseColor: 'RED',
      paintSystem: null,
      oemColorGuess: null,
      inferenceMethod: 'body_pixel_sample',
    });
    expect(visualOemHypothesis({ name: 'rojo candy', code: 'LY3D' })).toEqual({
      code: null,
      name: 'rojo candy',
      provenance: 'visual_inference',
      authoritative: false,
    });
  });

  it('simula el recargo solo sobre pintura separada y no muta el precio', () => {
    const lines = [
      { treatment: 'paint', priceMxn: 1000, validation: 'human_confirmed' },
      { treatment: 'repair_paint', priceMxn: 4500, validation: 'human_confirmed' },
      { role: 'part', priceMxn: 3000, validation: 'human_confirmed' },
    ];
    const simulated = simulatePaintSurcharge(lines, 'PEARL_TRICOAT');
    expect(simulated).toMatchObject({ status: 'simulated', baseMxn: 1000, adjustedMxn: 1200, replacesQuote: false });
    expect(lines.map((line) => line.priceMxn)).toEqual([1000, 4500, 3000]);
    expect(simulatePaintSurcharge([{ treatment: 'repair_paint', priceMxn: 4500, validation: 'human_confirmed' }], 'SPECIAL_MATTE')).toMatchObject({
      status: 'not_separable',
      message: 'Recargo no calculable sin desglose de pintura',
      adjustmentMxn: null,
    });
    expect(simulatePaintSurcharge(lines, null).status).toBe('unspecified');
    expect(simulatePaintSurcharge([{ treatment: 'replace', priceMxn: 3000, validation: 'human_confirmed' }], 'STANDARD').status).toBe('not_applicable');
  });

  it('proyecta color-v1 y corrige sin reescribir el expediente', async () => {
    const files = new MemoryFiles();
    const original = JSON.stringify({ case_id: 'AF-000801', quoted_total_mxn: 9200, line_items: [{ price_mxn: 9200 }] });
    files.seed('data/cases/AF-000801.json', original);
    files.seed('data/annotations/color/visual/AF-000801/index.json', JSON.stringify({
      subject_id: 'AF-000801',
      items: [{
        annotation_id: 'CL-000001',
        contract_version: 'color-v1',
        exterior_color: 'blanco',
        exterior_provenance: 'human_declaration',
        requested_color: null,
        requested_provenance: null,
        original_color: null,
        original_provenance: null,
        finish: null,
        finish_provenance: null,
        paint_code: null,
        paint_code_provenance: null,
        status: 'proposed',
        authorization: null,
        actor_key: null,
        current: true,
        supersedes: null,
      }],
    }));
    const [projected] = presentColorIndex(files.files.get('data/annotations/color/visual/AF-000801/index.json')!.content, 'AF-000801');
    expect(projected).toMatchObject({
      baseColor: 'WHITE',
      baseColorSource: 'color-v1-projection',
      paintSystem: null,
      literalColor: 'blanco',
      status: 'proposed',
    });
    const saved = await confirmVehicleColor(files, openEnv, owner, {
      subjectId: 'AF-000801',
      exteriorColor: 'blanco perlado',
      baseColor: 'WHITE',
      paintSystem: 'PEARL_TRICOAT',
      colorReviewed: true,
    });
    expect(saved.status).toBe('validated');
    expect(files.files.get('data/cases/AF-000801.json')!.content).toBe(original);
    const again = await confirmVehicleColor(files, openEnv, owner, {
      subjectId: 'AF-000801',
      exteriorColor: 'blanco perlado',
      baseColor: 'WHITE',
      paintSystem: 'PEARL_TRICOAT',
      colorReviewed: true,
    });
    expect(again.status).toBe('already_validated');
    const note = [...files.files.values()].find((file) => file.content.includes('PEARL_TRICOAT'))!.content;
    expect(note).toContain('"paint_code": null');
    expect(note).not.toContain('quoted_total_mxn');
    expect(note).not.toContain('"price"');
  });
});
