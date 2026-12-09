/**
 * El proceso de Nest carga aunque el directorio del build no tenga los SQL de migración.
 * La lectura del esquema ocurre al aplicar la migración, no al importar el módulo.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const dist = join(root, 'dist', 'calibration', 'relational');
const modulePath = join(root, 'dist', 'calibration', 'calibration-query.module.js');
const names = [
  '001_calibration_schema.sql',
  '002_calibration_record_class.sql',
  '001_calibration_schema_down.sql',
];

if (!existsSync(modulePath)) {
  console.error('boot ERROR: falta el build de Nest.');
  process.exit(1);
}

const moved = [];
for (const name of names) {
  const source = join(dist, name);
  if (!existsSync(source)) continue;
  const aside = `${source}.aside`;
  renameSync(source, aside);
  moved.push([aside, source]);
}

try {
  const child = spawnSync(process.execPath, [
    '-e',
    "require('./dist/calibration/calibration-query.module.js'); require('./dist/calibration/relational/calibration-relational.js'); console.log('boot-without-sql');",
  ], { cwd: root, encoding: 'utf8' });
  if (child.status !== 0 || !String(child.stdout).includes('boot-without-sql')) {
    process.stderr.write(String(child.stderr || 'boot ERROR: Nest no arrancó sin los SQL.\n'));
    process.exit(1);
  }
  process.stdout.write('boot-without-sql\n');
} finally {
  for (const [aside, source] of moved) {
    try {
      renameSync(aside, source);
    } catch {
      // El archivo ya volvió a su sitio.
    }
  }
}
