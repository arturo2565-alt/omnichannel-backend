/**
 * Prepara el esquema calibration dentro de pegazuz-backend-staging.
 * Solo corre con CALIBRATION_PG_MIGRATE=yes, por la red privada,
 * e importa expedientes de la banda sintética 800000.
 * No lee GitHub, no toca producción y no borra el esquema.
 */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const OPERATIONAL_ROLLBACK = Object.freeze({
  read: 'github',
  write: 'github',
  dropSchema: false,
});

const SYNTHETIC_MIN = 800000;
const SCHEMA_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  '../src/calibration/relational/001_calibration_schema.sql',
);

export function assertCalibrationPrepare(env, databaseUrl) {
  if (String(env.CALIBRATION_PG_MIGRATE ?? '').trim().toLowerCase() !== 'yes') {
    throw new Error('calibration migrate ERROR: falta CALIBRATION_PG_MIGRATE=yes.');
  }
  if (String(env.DB_SYNCHRONIZE ?? '').trim().toLowerCase() !== 'false') {
    throw new Error('calibration migrate ERROR: DB_SYNCHRONIZE tiene que ser false.');
  }
  if (String(env.PEGAZUZ_ENV ?? '').trim().toLowerCase() !== 'staging') {
    throw new Error('calibration migrate ERROR: PEGAZUZ_ENV tiene que ser staging.');
  }
  if (String(env.CRM_PRODUCTION_MIGRATE ?? '').trim()) {
    throw new Error('calibration migrate ERROR: este comando no acepta la confirmación de producción.');
  }
  if (String(env.CRM_MIGRATE_TARGET ?? '').trim().toLowerCase() !== 'staging') {
    throw new Error('calibration migrate ERROR: el destino tiene que ser staging.');
  }
  if (String(env.CRM_STAGING_MIGRATE ?? '').trim().toLowerCase() !== 'yes') {
    throw new Error('calibration migrate ERROR: falta CRM_STAGING_MIGRATE=yes.');
  }
  const service = String(env.RAILWAY_SERVICE_NAME ?? '').trim();
  const environment = String(env.RAILWAY_ENVIRONMENT_NAME ?? '').trim();
  if (service === 'omnichannel-backend' || environment === 'production') {
    throw new Error('calibration migrate ERROR: el contenedor es de producción.');
  }
  if (service !== 'pegazuz-backend-staging' || environment !== 'staging') {
    throw new Error('calibration migrate ERROR: el contenedor no es pegazuz-backend-staging.');
  }
  const host = hostname(databaseUrl);
  const pinned = String(env.STAGING_DB_HOST ?? '').trim().toLowerCase();
  if (
    !host.endsWith('.railway.internal')
    || !pinned.endsWith('.railway.internal')
    || host !== pinned
    || host.includes('production')
    || host.includes('rlwy.net')
    || pinned.includes('production')
  ) {
    throw new Error('calibration migrate ERROR: la conexión tiene que ser la red privada de staging.');
  }
}

export function assertSqlIsolated(sql) {
  const text = String(sql ?? '');
  if (!text.includes('CREATE SCHEMA IF NOT EXISTS calibration') || !text.includes('reject_source_rewrite')) {
    throw new Error('calibration migrate ERROR: el SQL no es el esquema calibration.');
  }
  if (
    /\bpublic\./i.test(text)
    || /\bCREATE\s+ROLE\b/i.test(text)
    || /\bALTER\s+ROLE\b/i.test(text)
    || /\bDROP\s+SCHEMA\b/i.test(text)
    || /\bDROP\s+TABLE\b/i.test(text)
    || /\bDELETE\s+FROM\b/i.test(text)
    || /\bTRUNCATE\b/i.test(text)
    || /appointment|talleres|price_matrix/i.test(text)
    || /GRANT\s+ALL/i.test(text)
  ) {
    throw new Error('calibration migrate ERROR: el SQL no puede tocar el CRM ni crear roles.');
  }
}

export function syntheticSubject(number) {
  const value = SYNTHETIC_MIN + number;
  if (value < SYNTHETIC_MIN || value > 899999) {
    throw new Error('calibration migrate ERROR: el sintético sale de la banda reservada.');
  }
  return `AF-${String(value).padStart(6, '0')}`;
}

function hostname(databaseUrl) {
  try {
    return new URL(String(databaseUrl).replace(/^postgres(ql)?:\/\//i, 'http://')).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function useSsl(databaseUrl, flag) {
  const value = String(flag ?? '').trim().toLowerCase();
  if (value === 'false' || value === '0' || value === 'no') return false;
  if (value === 'true' || value === '1' || value === 'yes') return true;
  const host = hostname(databaseUrl);
  return host !== 'localhost' && host !== '127.0.0.1' && host !== '::1';
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function sha256(value) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function quoteIdent(name) {
  if (!/^[a-z_][a-z0-9_]*$/i.test(name)) throw new Error('calibration migrate ERROR: la tabla del CRM no es medible.');
  return `"${name}"`;
}

async function publicTables(client) {
  const result = await client.query(
    `SELECT c.relname AS name
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
      ORDER BY c.relname`,
  );
  return result.rows.map((row) => row.name);
}

async function importSynthetic(client, number) {
  const subjectId = syntheticSubject(number);
  const recordedAt = new Date(Date.UTC(2026, 0, 1) + number * 1000).toISOString();
  const original = { case_id: subjectId, source_case_key: `synthetic:${subjectId}`, part: 'Puerta', price_mxn: 4500 };
  const digest = sha256(original);
  const existing = await client.query(
    `SELECT document_sha256 FROM calibration.source_document WHERE source_case_key = $1`,
    [`synthetic:${subjectId}`],
  );
  if (existing.rows[0]) {
    return existing.rows[0].document_sha256 === digest ? 'already_present' : 'conflict';
  }
  await client.query('BEGIN');
  try {
    await client.query(
      `INSERT INTO calibration.source_document
        (subject_id, channel, corpus, record_class, source_case_key, document_sha256, original_json, recorded_at)
       VALUES ($1, 'af', 'synthetic', 'synthetic', $2, $3, $4::jsonb, $5)`,
      [subjectId, `synthetic:${subjectId}`, digest, JSON.stringify(original), recordedAt],
    );
    await client.query(
      `INSERT INTO calibration.subject
        (subject_id, channel, make, model, year, archive_status, integrity, quoted_total_mxn, photo_count, line_count, recorded_at)
       VALUES ($1, 'af', 'Volkswagen', 'Jetta', 2013, 'archived_private', 'complete', 4500, 1, 1, $2)`,
      [subjectId, recordedAt],
    );
    await client.query(
      `INSERT INTO calibration.line_item (subject_id, line_id, part, treatment, price_mxn, provenance)
       VALUES ($1, 'L1', 'Puerta', 'repair_paint', 4500, 'human_quote')`,
      [subjectId],
    );
    await client.query(
      `INSERT INTO calibration.photograph (subject_id, photo_id, content_sha256, storage_status, asset_public_id, asset_version)
       VALUES ($1, 'IMG-000001', $2, 'verified', $3, 1)`,
      [subjectId, 'a'.repeat(64), `pegazuz_calibration/${subjectId}/${'a'.repeat(32)}`],
    );
    for (const note of [
      ['severity', 'zona-1', { level: 'fuerte' }],
      ['viability', 'zona-1', { viability: 'repairable' }],
      ['color', 'exterior', { color: 'gris' }],
    ]) {
      await client.query(
        `INSERT INTO calibration.annotation_event (subject_id, kind, annotation_key, body, state, recorded_at)
         VALUES ($1, $2, $3, $4::jsonb, 'recorded', $5)`,
        [subjectId, note[0], note[1], JSON.stringify(note[2]), recordedAt],
      );
      await client.query(
        `INSERT INTO calibration.annotation (subject_id, kind, annotation_key, body, state)
         VALUES ($1, $2, $3, $4::jsonb, 'recorded')`,
        [subjectId, note[0], note[1], JSON.stringify(note[2])],
      );
    }
    await client.query(
      `INSERT INTO calibration.approval (subject_id, kind, decision, actor_key, recorded_at)
       VALUES ($1, 'severity', 'validated', 'owner-key', $2)`,
      [subjectId, recordedAt],
    );
    await client.query('COMMIT');
    return 'created';
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
}

async function main() {
  const url = String(process.env.DATABASE_URL ?? '').trim();
  assertCalibrationPrepare(process.env, url);
  const sql = readFileSync(process.argv[3] || SCHEMA_PATH, 'utf8');
  assertSqlIsolated(sql);
  const { Client } = createRequire(join(process.cwd(), 'package.json'))('pg');
  const client = new Client({
    connectionString: url,
    ssl: useSsl(url, process.env.DATABASE_SSL) ? { rejectUnauthorized: false } : false,
  });
  const report = {
    private: true,
    synchronize: false,
    rollback: OPERATIONAL_ROLLBACK,
    humanCount: 0,
  };
  try {
    await client.connect();
    const version = await client.query('SHOW server_version');
    report.serverVersion = String(version.rows[0]?.server_version ?? '');
    try {
      const ssl = await client.query('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()');
      report.ssl = Boolean(ssl.rows[0]?.ssl);
    } catch {
      report.ssl = null;
    }
    const before = await publicTables(client);
    await client.query('BEGIN');
    try {
      await client.query(sql);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
    const after = await publicTables(client);
    report.publicTablesUnchanged = before.join('\n') === after.join('\n');
    report.publicTableCount = after.length;
    if (!report.publicTablesUnchanged) {
      throw new Error('calibration migrate ERROR: cambiaron las tablas public.');
    }
    const humans = await client.query(
      `SELECT count(*)::int AS n FROM calibration.source_document WHERE corpus = 'human'`,
    );
    report.humanCount = Number(humans.rows[0]?.n ?? 0);
    if (report.humanCount > 0) {
      throw new Error('calibration migrate ERROR: ya hay documentos humanos.');
    }
    await client.query('BEGIN');
    await client.query(`SELECT set_config('calibration.purge_synthetic', 'yes', true)`);
    await client.query(
      `DELETE FROM calibration.source_document
        WHERE corpus = 'synthetic'
          AND substring(subject_id from 4)::int BETWEEN 800000 AND 899999`,
    );
    await client.query('COMMIT');
    const marks = [50, 150, 200, 1000];
    let loaded = 0;
    report.bench = [];
    for (const count of marks) {
      const writeStarted = Date.now();
      for (let number = loaded + 1; number <= count; number += 1) {
        const outcome = await importSynthetic(client, number);
        if (outcome !== 'created') throw new Error('calibration migrate ERROR: la carga sintética no quedó limpia.');
      }
      const writeMs = Date.now() - writeStarted;
      loaded = count;
      const connections = await client.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database()`,
      );
      const summaryStarted = Date.now();
      const summary = await client.query(
        `SELECT count(*) FILTER (WHERE channel = 'af') AS cases, coalesce(sum(photo_count), 0) AS photos
           FROM calibration.subject`,
      );
      const summaryMs = Date.now() - summaryStarted;
      const pageStarted = Date.now();
      const page = await client.query(
        `SELECT subject_id, recorded_at FROM calibration.subject
          ORDER BY recorded_at DESC, subject_id DESC LIMIT 21`,
      );
      const pageMs = Date.now() - pageStarted;
      const cursor = page.rows[19];
      const nextStarted = Date.now();
      await client.query(
        `SELECT subject_id FROM calibration.subject
          WHERE (recorded_at, subject_id) < ($1::timestamptz, $2)
          ORDER BY recorded_at DESC, subject_id DESC LIMIT 20`,
        [cursor.recorded_at, cursor.subject_id],
      );
      const nextMs = Date.now() - nextStarted;
      const searchStarted = Date.now();
      const found = await client.query(
        `SELECT s.subject_id FROM calibration.subject s
          WHERE lower(s.model) LIKE '%jetta%'
          ORDER BY s.recorded_at DESC LIMIT 20`,
      );
      const searchMs = Date.now() - searchStarted;
      const detailStarted = Date.now();
      const detail = await client.query(
        `SELECT document_sha256, source_case_key FROM calibration.source_document WHERE subject_id = $1`,
        [syntheticSubject(1)],
      );
      const detailMs = Date.now() - detailStarted;
      const crmName = after.find((name) => /^[a-z_][a-z0-9_]*$/i.test(name));
      const crmStarted = Date.now();
      if (crmName) await client.query(`SELECT count(*) FROM public.${quoteIdent(crmName)}`);
      const crmMs = Date.now() - crmStarted;
      if (Number(summary.rows[0]?.cases) !== count || found.rows.length !== 20 || String(detail.rows[0]?.document_sha256).length !== 64) {
        throw new Error('calibration migrate ERROR: la lectura sintética no cuadra.');
      }
      report.bench.push({
        count,
        summaryMs,
        pageMs,
        nextMs,
        searchMs,
        detailMs,
        writeMs,
        connections: Number(connections.rows[0]?.n ?? 0),
        crmMs,
      });
    }
    const repeat = await importSynthetic(client, 1);
    const conflictOriginal = { case_id: syntheticSubject(1), source_case_key: `synthetic:${syntheticSubject(1)}`, part: 'Puerta', price_mxn: 1 };
    let conflictRejected = false;
    await client.query('BEGIN');
    try {
      await client.query(
        `INSERT INTO calibration.source_document
          (subject_id, channel, corpus, record_class, source_case_key, document_sha256, original_json, recorded_at)
         VALUES ($1, 'af', 'synthetic', 'synthetic', $2, $3, $4::jsonb, $5)`,
        [syntheticSubject(1), `synthetic:${syntheticSubject(1)}`, sha256(conflictOriginal), JSON.stringify(conflictOriginal), new Date(Date.UTC(2026, 0, 1)).toISOString()],
      );
      await client.query('ROLLBACK');
    } catch (err) {
      conflictRejected = /unique|duplicate/i.test(err instanceof Error ? err.message : '');
      await client.query('ROLLBACK');
    }
    const stored = await client.query(
      `SELECT original_json->>'price_mxn' AS price FROM calibration.source_document WHERE subject_id = $1`,
      [syntheticSubject(1)],
    );
    const photo = await client.query(
      `UPDATE calibration.photograph SET storage_status = 'verified'
        WHERE subject_id = $1 AND photo_id = 'IMG-000001' AND content_sha256 = $2
        RETURNING subject_id`,
      [syntheticSubject(1), 'b'.repeat(64)],
    );
    report.idempotent = repeat === 'already_present';
    report.conflictPreservedPrice = conflictRejected && stored.rows[0]?.price === '4500';
    report.checksumRejected = photo.rows.length === 0;
    report.syntheticCount = 1000;
    if (!report.idempotent || !report.conflictPreservedPrice || !report.checksumRejected) {
      throw new Error('calibration migrate ERROR: la comprobación sintética falló.');
    }
    console.log(`CAL052B_STAGING ${JSON.stringify(report)}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(message.replace(/postgres(?:ql)?:\/\/\S+/gi, 'postgresql://***').slice(0, 500));
    process.exitCode = 1;
  } finally {
    await client.end().catch(() => undefined);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2] === 'apply') {
  await main();
}
