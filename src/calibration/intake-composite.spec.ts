import { extractHumanIntake } from './intake-extract';

const TRACKER = [
  '🚘 Chevrolet Tracker 2024 Roja',
  '',
  '🔧 SERVICIOS',
  'Fascia trasera: daño: fuerte, viabilidad: irrecuperable, Refacción: fascia trasera con moldura y spoiler: $7,500.',
  '',
  '- Montaje fascia trasera, moldura y spoiler: $2,000.',
  '- Reparación y pintura de tapa de cajuela daño fuerte: $10,500.',
  '',
  '🎨 Cabina presurizada, materiales premium Sikkens, igualación de tono garantizada y garantía de 1 año por escrito en pintura.',
  '',
  '⏳ Entrega sujeta a valoración física y disponibilidad de refacciones.',
  '',
  '⚠️ Posibles daños internos pendientes de diagnóstico en taller. Cualquier adicional se cotizará previa autorización.',
  '',
  '📅 Valoración gratuita:',
  '',
  '- Martes 1: 9:00 u 11:00 h.',
  '- Miércoles 2: 10:00 o 12:00 h.',
  '',
  '¿Qué horario le agendamos?',
].join('\n');

describe('cotizaciones compuestas', () => {
  it('interpreta la Tracker sin total declarado y sin inventar refacciones', () => {
    const draft = extractHumanIntake(TRACKER, 0, '');
    expect(draft.vehicle).toMatchObject({ make: 'Chevrolet', model: 'Tracker', year: 2024 });
    expect(draft.colors).toMatchObject({ exterior: 'rojo', exteriorSource: 'human_declaration', paintSystem: null, baseColor: 'RED' });
    expect(draft.gaps).toEqual([]);
    expect(draft.totalMxn).toBe(20000);
    expect(draft.totalSource).toBe('calculated_from_lines');
    expect(draft.notes.join('\n')).toMatch(/No fue declarado/);
    expect(draft.lines.map((line) => [line.part, line.treatment, line.charge, line.priceMxn])).toEqual([
      ['Fascia trasera', 'replace', 'replacement_part', 7500],
      ['Fascia trasera', 'mount', 'work', 2000],
      ['tapa de cajuela', 'repair_paint', 'work', 10500],
    ]);
    const replacement = draft.lines[0];
    const mount = draft.lines[1];
    const trunk = draft.lines[2];
    expect(replacement.scope).toBe('fascia trasera con moldura y spoiler');
    expect(replacement.severity).toBeNull();
    expect(mount.treatment).toBe('mount');
    expect(mount.scope).toBe('fascia trasera con moldura y spoiler');
    expect(draft.lines.filter((line) => /moldura|spoiler/.test(line.part))).toEqual([]);
    expect(draft.lines.filter((line) => foldPart(line.part) === 'fascia trasera').reduce((sum, line) => sum + line.priceMxn, 0)).toBe(9500);
    expect(draft.zones[0]).toMatchObject({
      part: 'Fascia trasera',
      viability: 'non_repairable',
      originalSeverity: 'fuerte',
      authorizedTreatment: 'replace',
    });
    expect(mount.severity).toBe('fuerte');
    expect(mount.severityRole).toBe('original_zone');
    expect(mount.severitySource).toBe('human_declaration');
    expect(trunk).toMatchObject({ severity: 'fuerte', severitySource: 'human_declaration', priceMxn: 10500 });
    expect(draft.internalDamage).toEqual([
      expect.objectContaining({ scope: 'vehicle', part: null, provenance: 'human_declaration' }),
    ]);
    expect(extractHumanIntake(TRACKER, 0, '')).toEqual(draft);
  });

  it('conserva el total declarado y bloquea la discrepancia de la Tracker', () => {
    const draft = extractHumanIntake(`${TRACKER}\nTotal: $21,900`, 0, 'declarado');
    expect(draft.lines.reduce((sum, line) => sum + line.priceMxn, 0)).toBe(20000);
    expect(draft.totalMxn).toBe(21900);
    expect(draft.totalSource).toBe('human_declaration');
    expect(draft.gaps).toContain('total_distinto');
  });

  it('separa refacción, montaje y pintura de la misma pieza', () => {
    const draft = extractHumanIntake([
      'Nissan Versa 2020 blanco',
      'Refacción de puerta trasera derecha: $4,500',
      'Montaje de puerta trasera derecha: $2,000',
      'Pintura de puerta trasera derecha: $3,000',
    ].join('\n'), 0, 'separadas');
    expect(draft.gaps).toEqual([]);
    expect(draft.lines.map((line) => [line.part, line.treatment, line.charge, line.priceMxn])).toEqual([
      ['puerta trasera derecha', 'replace', 'replacement_part', 4500],
      ['puerta trasera derecha', 'mount', 'work', 2000],
      ['puerta trasera derecha', 'paint', 'work', 3000],
    ]);
    expect(draft.totalMxn).toBe(9500);
    expect(draft.totalSource).toBe('calculated_from_lines');
  });

  it('mantiene un conjunto de varias piezas como una sola refacción y un solo montaje', () => {
    const draft = extractHumanIntake([
      'Mazda 3 2018 gris',
      'Fascia delantera daño fuerte, viabilidad irrecuperable, refacción: fascia delantera con rejilla y spoiler: $6,000',
      'Montaje fascia delantera, rejilla y spoiler: $1,800',
    ].join('\n'), 0, 'conjunto');
    expect(draft.lines.map((line) => [line.part, line.treatment, line.priceMxn])).toEqual([
      ['Fascia delantera', 'replace', 6000],
      ['Fascia delantera', 'mount', 1800],
    ]);
    expect(draft.lines[0].scope).toMatch(/rejilla y spoiler/);
    expect(draft.lines.filter((line) => line.part === 'rejilla' || line.part === 'spoiler')).toEqual([]);
    expect(draft.zones[0]).toMatchObject({ viability: 'non_repairable', originalSeverity: 'fuerte' });
    expect(draft.totalMxn).toBe(7800);
  });

  it('hereda reparación y pintura en cada pieza del encabezado', () => {
    const draft = extractHumanIntake([
      'Honda Civic 2019 negro',
      'Reparación y pintura:',
      '- Puerta delantera izquierda: $3,500',
      '- Puerta trasera izquierda: $3,200',
      '- Estribo izquierdo: $2,600',
    ].join('\n'), 0, 'grupo');
    expect(draft.gaps).toEqual([]);
    expect(draft.lines.map((line) => [line.part, line.treatment, line.priceMxn])).toEqual([
      ['Puerta delantera izquierda', 'repair_paint', 3500],
      ['Puerta trasera izquierda', 'repair_paint', 3200],
      ['Estribo izquierdo', 'repair_paint', 2600],
    ]);
    expect(draft.totalMxn).toBe(9300);
    expect(draft.totalSource).toBe('calculated_from_lines');
  });

  it('no reparte un importe global entre piezas sin precio', () => {
    const draft = extractHumanIntake([
      'Toyota Corolla 2017 azul',
      'Reparación y pintura:',
      '- Puerta delantera izquierda',
      '- Puerta trasera izquierda',
      '- Estribo izquierdo',
      '$9,300',
    ].join('\n'), 0, 'global');
    expect(draft.lines).toEqual([]);
    expect(draft.totalMxn).toBeNull();
    expect(draft.gaps).toEqual(expect.arrayContaining(['sin_precio', 'partida_no_leida']));
    expect(draft.lines.map((line) => line.priceMxn)).not.toContain(3100);
  });

  it('cambia el tratamiento al cambiar el encabezado', () => {
    const draft = extractHumanIntake([
      'Ford Figo 2016 blanco',
      'Reparación y pintura:',
      '- Puerta delantera izquierda: $3,500',
      'Pintura:',
      '- Cofre: $2,000',
      'Montaje:',
      '- Fascia trasera: $1,500',
      'Garantía de un año por la pintura.',
    ].join('\n'), 0, 'encabezados');
    expect(draft.gaps).toEqual([]);
    expect(draft.lines.map((line) => [line.part, line.treatment, line.priceMxn])).toEqual([
      ['Puerta delantera izquierda', 'repair_paint', 3500],
      ['Cofre', 'paint', 2000],
      ['Fascia trasera', 'mount', 1500],
    ]);
    expect(draft.totalMxn).toBe(7000);
  });

  it('lee severidad y viabilidad en la misma línea del importe', () => {
    const draft = extractHumanIntake([
      'Chevrolet Aveo 2021 plata',
      'Fascia trasera daño fuerte, viabilidad irrecuperable, refacción $7,500',
    ].join('\n'), 0, 'linea');
    expect(draft.lines).toEqual([expect.objectContaining({
      part: 'Fascia trasera',
      treatment: 'replace',
      charge: 'replacement_part',
      priceMxn: 7500,
      severity: null,
    })]);
    expect(draft.zones[0]).toMatchObject({
      viability: 'non_repairable',
      originalSeverity: 'fuerte',
      authorizedTreatment: 'replace',
    });
    expect(draft.totalMxn).toBe(7500);
  });

  it('no calcula un total parcial cuando falta un importe', () => {
    const draft = extractHumanIntake([
      'Kia Rio 2018 rojo',
      'Reparación y pintura de cofre daño leve: $3,000',
      'Barnizado de puerta: $1,200',
    ].join('\n'), 0, 'perdido');
    expect(draft.lines.map((line) => line.priceMxn)).toEqual([3000]);
    expect(draft.totalMxn).toBeNull();
    expect(draft.totalSource).toBeNull();
    expect(draft.gaps).toContain('tratamiento_incompatible');
  });

  it('no suma dos veces el mismo importe y bloquea importes distintos', () => {
    const repeated = extractHumanIntake([
      'Audi A3 2015 negro',
      'Reparación y pintura de cofre daño leve: $3,000',
      'Reparación y pintura de cofre daño leve: $3,000',
    ].join('\n'), 0, 'igual');
    expect(repeated.lines).toHaveLength(1);
    expect(repeated.totalMxn).toBe(3000);
    expect(repeated.notes.join('\n')).toMatch(/No se suma dos veces/);

    const conflict = extractHumanIntake([
      'Audi A3 2015 negro',
      'Reparación y pintura de cofre daño leve: $3,000',
      'Reparación y pintura de cofre daño leve: $3,200',
    ].join('\n'), 0, 'distinto');
    expect(conflict.lines).toEqual([]);
    expect(conflict.totalMxn).toBeNull();
    expect(conflict.gaps).toContain('importe_duplicado');
  });

  it('no asigna una operación a una zona cuando hay varias candidatas', () => {
    const draft = extractHumanIntake([
      'Seat Ibiza 2014 azul',
      'Reparación y pintura de puerta delantera izquierda: $3,500',
      'Reparación y pintura de puerta trasera izquierda: $3,200',
      'Montaje: $2,000',
    ].join('\n'), 0, 'ambiguo');
    expect(draft.lines.map((line) => line.part)).toEqual([
      'puerta delantera izquierda',
      'puerta trasera izquierda',
    ]);
    expect(draft.lines.some((line) => line.treatment === 'mount')).toBe(false);
    expect(draft.totalMxn).toBeNull();
    expect(draft.gaps).toContain('partida_no_leida');
  });
});

function foldPart(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('es-MX');
}
