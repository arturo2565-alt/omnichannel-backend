/**
 * Informe previo a la copia humana. Solo lee GitHub y PostgreSQL.
 * No importa expedientes y no cambia los flags.
 */
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function refuse(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

async function plan() {
  if (process.argv[2] !== 'plan') refuse('preflight ERROR: la copia humana no está autorizada.');
  const env = process.env;
  const name = String(env.RAILWAY_ENVIRONMENT_NAME ?? '').trim().toLowerCase();
  const service = String(env.RAILWAY_SERVICE_NAME ?? '').trim();
  if (name === 'production' || service === 'omnichannel-backend') {
    refuse('preflight ERROR: este informe es de staging.');
  }
  if (String(env.DB_SYNCHRONIZE ?? '').trim().toLowerCase() !== 'false') {
    refuse('preflight ERROR: DB_SYNCHRONIZE tiene que ser false.');
  }
  const { preflightHumanCopy } = require('../dist/calibration/relational/calibration-human-copy.js');
  const { liveCalibrationArchive, readCalibrationRepositoryRevision } = require('../dist/calibration/calibration-query-source.js');
  const { Client } = require('pg');
  const archive = liveCalibrationArchive(env);
  const source = {
    read: (path) => archive.read(path),
    revision: () => readCalibrationRepositoryRevision(env),
  };
  const client = new Client({ connectionString: env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await client.connect();
  try {
    const report = await preflightHumanCopy(source, {
      query: (sql, params) => client.query(sql, params).then((result) => result.rows),
    });
    if (report.execute !== false) refuse('preflight ERROR: la copia humana no está autorizada.');
    process.stdout.write(`${JSON.stringify(report)}\n`);
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  plan().catch(() => refuse('preflight ERROR: no se pudo leer el archivo.'));
}
