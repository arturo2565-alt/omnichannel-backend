import type { SqlRunner } from '../relational/calibration-relational';
import { migrationUsesSsl } from '../../config/db-synchronize';

const SUBJECT = /^(AF|RQ|CQ)-[0-9]{6}$/;
const CURSOR = /^(AF|RQ|CQ)-[0-9]{6}$/;
const PREFIX = /^(?:AF|RQ|CQ)(?:-[0-9]{0,6})?$/;
const CHANNELS = new Set(['af', 'rq', 'cq']);
const OUTBOX_ERRORS = new Set(['export_failed']);
const WRITE = /\b(insert|update|delete|drop|truncate|alter|create|grant|revoke)\b/i;

export type V2ReadQuery = {
  q?: string;
  limit?: string;
  cursor?: string;
  channel?: string;
};

export type V2ReadSummary = {
  available: false;
  reason: 'schema_absent';
} | {
  available: true;
  heritage: { documents: number; af: number; rq: number; cq: number };
  cases: { synthetic: number; human: number };
  photos: { verified: number; pending: number; failed: number };
  outbox: { pending: number; retrying: number; exported: number };
  duplicateSubjects: number;
};

export function assertV2ReadSql(sql: string): void {
  const text = String(sql);
  if (WRITE.test(text) || text.includes(';')) {
    throw new Error('calibration v2: la lectura no escribe.');
  }
}

export function parseV2ListQuery(query: V2ReadQuery): {
  limit: number;
  cursor: string | null;
  channel: string | null;
  prefix: string | null;
  exact: string | null;
} {
  const limit = clampLimit(query.limit);
  const cursor = optional(query.cursor);
  if (cursor && !CURSOR.test(cursor)) throw new Error('invalid');
  const channel = optional(query.channel)?.toLowerCase() ?? null;
  if (channel && !CHANNELS.has(channel)) throw new Error('invalid');
  const q = optional(query.q)?.toUpperCase() ?? null;
  if (q && !PREFIX.test(q) && !SUBJECT.test(q)) throw new Error('invalid');
  return {
    limit,
    cursor,
    channel,
    exact: q && SUBJECT.test(q) ? q : null,
    prefix: q && !SUBJECT.test(q) ? q : null,
  };
}

export async function readV2Summary(db: SqlRunner): Promise<V2ReadSummary> {
  if (!await schemaPresent(db)) return { available: false, reason: 'schema_absent' };
  const heritage = await one<{ documents: number; af: number; rq: number; cq: number }>(db, `
    SELECT count(*)::int AS documents,
           count(*) FILTER (WHERE channel = 'af')::int AS af,
           count(*) FILTER (WHERE channel = 'rq')::int AS rq,
           count(*) FILTER (WHERE channel = 'cq')::int AS cq
      FROM calibration_v2.v2_heritage_identity
  `);
  const cases = await one<{ synthetic: number; human: number }>(db, `
    SELECT count(*) FILTER (WHERE provenance = 'synthetic')::int AS synthetic,
           count(*) FILTER (WHERE provenance <> 'synthetic')::int AS human
      FROM calibration_v2.v2_case
  `);
  const photos = await one<{ verified: number; pending: number; failed: number }>(db, `
    SELECT count(*) FILTER (WHERE storage_status = 'verified')::int AS verified,
           count(*) FILTER (WHERE storage_status = 'pending')::int AS pending,
           count(*) FILTER (WHERE storage_status = 'failed')::int AS failed
      FROM calibration_v2.v2_photo
  `);
  const outbox = await one<{ pending: number; retrying: number; exported: number }>(db, `
    SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending,
           count(*) FILTER (WHERE status = 'retrying')::int AS retrying,
           count(*) FILTER (WHERE status = 'exported')::int AS exported
      FROM calibration_v2.v2_outbox
  `);
  const duplicates = await one<{ n: number }>(db, `
    SELECT count(*)::int AS n
      FROM calibration_v2.v2_case c
      JOIN calibration_v2.v2_heritage_identity h ON h.subject_id = c.subject_id
  `);
  return {
    available: true,
    heritage: heritage ?? { documents: 0, af: 0, rq: 0, cq: 0 },
    cases: cases ?? { synthetic: 0, human: 0 },
    photos: photos ?? { verified: 0, pending: 0, failed: 0 },
    outbox: outbox ?? { pending: 0, retrying: 0, exported: 0 },
    duplicateSubjects: duplicates?.n ?? 0,
  };
}

export async function listV2Cases(db: SqlRunner, query: V2ReadQuery): Promise<{
  available: false;
  reason: 'schema_absent';
} | {
  available: true;
  items: V2CaseCard[];
  nextCursor: string | null;
}> {
  if (!await schemaPresent(db)) return { available: false, reason: 'schema_absent' };
  const parsed = parseV2ListQuery(query);
  const rows = await select<CaseRow>(db, `
    SELECT c.subject_id, c.channel, c.provenance, c.archive_status,
           c.declared_total_mxn, c.calculated_total_mxn,
           (SELECT o.status FROM calibration_v2.v2_outbox o
             WHERE o.subject_id = c.subject_id
             ORDER BY o.id LIMIT 1) AS outbox_status
      FROM calibration_v2.v2_case c
     WHERE ($1::text IS NULL OR c.subject_id > $1)
       AND ($2::text IS NULL OR c.subject_id = $2)
       AND ($3::text IS NULL OR c.channel = $3)
       AND ($4::text IS NULL OR c.subject_id LIKE $4)
     ORDER BY c.subject_id
     LIMIT $5
  `, [parsed.cursor, parsed.exact, parsed.channel, parsed.prefix ? `${escapeLike(parsed.prefix)}%` : null, parsed.limit + 1]);
  const page = rows.slice(0, parsed.limit);
  return {
    available: true,
    items: page.map(cardOf),
    nextCursor: rows.length > parsed.limit ? page[page.length - 1]?.subject_id ?? null : null,
  };
}

export async function readV2CaseFile(db: SqlRunner, subjectId: string): Promise<V2CaseFile | null | { available: false; reason: 'schema_absent' }> {
  assertSubject(subjectId);
  if (!await schemaPresent(db)) return { available: false, reason: 'schema_absent' };
  const rows = await select<DetailRow>(db, `
    SELECT subject_id, provenance, channel, version, make, model, year,
           declared_total_mxn, calculated_total_mxn, discount_mxn, joint_prices,
           approval_state, archive_status, recorded_at
      FROM calibration_v2.v2_case
     WHERE subject_id = $1
  `, [subjectId]);
  const row = rows[0];
  if (!row) return null;
  const lines = await select<LineRow>(db, `
    SELECT line_id, part, treatment, price_mxn, evidence, charge
      FROM calibration_v2.v2_line
     WHERE subject_id = $1
     ORDER BY line_id
  `, [subjectId]);
  const joints = await select<JointRow>(db, `
    SELECT joint_id, price_mxn, evidence, treatment
      FROM calibration_v2.v2_joint
     WHERE subject_id = $1
     ORDER BY joint_id
  `, [subjectId]);
  const parts = await select<{ joint_id: string; part: string }>(db, `
    SELECT joint_id, part
      FROM calibration_v2.v2_joint_part
     WHERE subject_id = $1
     ORDER BY joint_id, part
  `, [subjectId]);
  return {
    available: true,
    subjectId: row.subject_id,
    provenance: row.provenance,
    channel: row.channel,
    version: Number(row.version),
    make: textOrNull(row.make),
    model: textOrNull(row.model),
    year: row.year == null ? null : Number(row.year),
    declaredTotalMxn: row.declared_total_mxn == null ? null : Number(row.declared_total_mxn),
    calculatedTotalMxn: Number(row.calculated_total_mxn),
    discountMxn: Number(row.discount_mxn),
    jointPrices: Number(row.joint_prices),
    approvalState: row.approval_state,
    archiveStatus: row.archive_status,
    recordedAt: new Date(row.recorded_at).toISOString(),
    lines: lines.map((line) => ({
      lineId: line.line_id,
      part: line.part,
      treatment: textOrNull(line.treatment),
      priceMxn: Number(line.price_mxn),
      evidence: line.evidence,
      charge: line.charge,
    })),
    joints: joints.map((joint) => ({
      jointId: joint.joint_id,
      priceMxn: Number(joint.price_mxn),
      evidence: joint.evidence,
      treatment: textOrNull(joint.treatment),
      parts: parts.filter((part) => part.joint_id === joint.joint_id).map((part) => part.part),
    })),
  };
}

export async function readV2Photos(db: SqlRunner, subjectId: string): Promise<{ available: false; reason: 'schema_absent' } | { available: true; photos: Array<{ photoId: string; storageStatus: string }> }> {
  assertSubject(subjectId);
  if (!await schemaPresent(db)) return { available: false, reason: 'schema_absent' };
  const rows = await select<{ photo_id: string; storage_status: string }>(db, `
    SELECT photo_id, storage_status
      FROM calibration_v2.v2_photo
     WHERE subject_id = $1
     ORDER BY photo_id
  `, [subjectId]);
  return { available: true, photos: rows.map((row) => ({ photoId: row.photo_id, storageStatus: row.storage_status })) };
}

export async function readV2Outbox(db: SqlRunner, subjectId: string): Promise<{ available: false; reason: 'schema_absent' } | { available: true; status: string; attempts: number; lastError: string | null; claimClear: boolean }> {
  assertSubject(subjectId);
  if (!await schemaPresent(db)) return { available: false, reason: 'schema_absent' };
  const rows = await select<{ status: string; attempts: number; last_error: string | null; claim_clear: boolean }>(db, `
    SELECT status, attempts, last_error, claimed_at IS NULL AS claim_clear
      FROM calibration_v2.v2_outbox
     WHERE subject_id = $1
     ORDER BY id
     LIMIT 1
  `, [subjectId]);
  const row = rows[0];
  if (!row) return { available: true, status: 'absent', attempts: 0, lastError: null, claimClear: true };
  return {
    available: true,
    status: row.status,
    attempts: Number(row.attempts),
    lastError: row.last_error && OUTBOX_ERRORS.has(row.last_error) ? row.last_error : row.last_error ? 'unrecognized' : null,
    claimClear: Boolean(row.claim_clear),
  };
}

export async function measureV2Read<T>(work: () => Promise<T>): Promise<{ result: T; ms: number }> {
  const started = performance.now();
  const result = await work();
  return { result, ms: Math.round(performance.now() - started) };
}

export function assertV2ReadTarget(env: NodeJS.ProcessEnv, databaseUrl: string): void {
  if (String(env.DB_SYNCHRONIZE ?? '').trim().toLowerCase() === 'true') {
    throw new Error('calibration v2: DB_SYNCHRONIZE tiene que permanecer apagado.');
  }
  if (String(env.PEGAZUZ_ENV ?? '').trim().toLowerCase() !== 'staging') {
    throw new Error('calibration v2: la lectura solo abre staging.');
  }
  if (String(env.RAILWAY_ENVIRONMENT_NAME ?? '').trim() === 'production') {
    throw new Error('calibration v2: la lectura no abre producción.');
  }
  if (String(env.RAILWAY_SERVICE_NAME ?? '').trim() === 'omnichannel-backend') {
    throw new Error('calibration v2: la lectura no abre producción.');
  }
  const host = hostname(databaseUrl);
  if (!host || /caboose|rlwy\.net|production/i.test(host)) {
    throw new Error('calibration v2: la lectura no abre producción.');
  }
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return;
  const pinned = String(env.STAGING_DB_HOST ?? '').trim().toLowerCase();
  if (!pinned || host !== pinned) throw new Error('calibration v2: el host no coincide con STAGING_DB_HOST.');
}

export async function withV2Read<T>(env: NodeJS.ProcessEnv, work: (db: SqlRunner) => Promise<T>): Promise<T> {
  const url = String(env.DATABASE_URL ?? '').trim();
  assertV2ReadTarget(env, url);
  const { Client } = await import('pg');
  const client = new Client({
    connectionString: url,
    ssl: migrationUsesSsl(url, env.DATABASE_SSL) ? { rejectUnauthorized: false } : false,
    options: '-c default_transaction_read_only=on',
  });
  await client.connect();
  const db: SqlRunner = {
    async query<R = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<R> {
      assertV2ReadSql(sql);
      const result = await client.query(sql, params ? [...params] : []);
      return result.rows as R;
    },
  };
  try {
    return await work(db);
  } finally {
    await client.end().catch(() => undefined);
  }
}

export type V2CaseCard = {
  subjectId: string;
  channel: string;
  provenance: string;
  archiveStatus: string;
  declaredTotalMxn: number | null;
  calculatedTotalMxn: number;
  outboxStatus: string | null;
};

export type V2CaseFile = {
  available: true;
  subjectId: string;
  provenance: string;
  channel: string;
  version: number;
  make: string | null;
  model: string | null;
  year: number | null;
  declaredTotalMxn: number | null;
  calculatedTotalMxn: number;
  discountMxn: number;
  jointPrices: number;
  approvalState: string;
  archiveStatus: string;
  recordedAt: string;
  lines: Array<{ lineId: string; part: string; treatment: string | null; priceMxn: number; evidence: string; charge: string }>;
  joints: Array<{ jointId: string; priceMxn: number; evidence: string; treatment: string | null; parts: string[] }>;
};

async function schemaPresent(db: SqlRunner): Promise<boolean> {
  const rows = await select<{ present: string | null }>(db, `SELECT to_regclass('calibration_v2.v2_case') AS present`);
  return rows[0]?.present != null;
}

async function select<T>(db: SqlRunner, sql: string, params?: readonly unknown[]): Promise<T[]> {
  assertV2ReadSql(sql);
  return db.query<T[]>(sql, params);
}

async function one<T>(db: SqlRunner, sql: string): Promise<T | null> {
  const rows = await select<T>(db, sql);
  return rows[0] ?? null;
}

function cardOf(row: CaseRow): V2CaseCard {
  return {
    subjectId: row.subject_id,
    channel: row.channel,
    provenance: row.provenance,
    archiveStatus: row.archive_status,
    declaredTotalMxn: row.declared_total_mxn == null ? null : Number(row.declared_total_mxn),
    calculatedTotalMxn: Number(row.calculated_total_mxn),
    outboxStatus: row.outbox_status,
  };
}

function assertSubject(subjectId: string): void {
  if (!SUBJECT.test(subjectId)) throw new Error('invalid');
}

function clampLimit(value: string | undefined): number {
  if (value == null || value.trim() === '') return 20;
  if (!/^\d{1,3}$/.test(value.trim())) throw new Error('invalid');
  const parsed = Number(value);
  if (parsed < 1 || parsed > 50) throw new Error('invalid');
  return parsed;
}

function optional(value: string | undefined): string | null {
  const text = String(value ?? '').trim();
  return text.length === 0 ? null : text;
}

function textOrNull(value: string | null): string | null {
  const text = String(value ?? '').trim();
  return text.length === 0 ? null : text;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function hostname(databaseUrl: string): string {
  try {
    return new URL(databaseUrl.replace(/^postgres(ql)?:\/\//i, 'http://')).hostname.toLowerCase();
  } catch {
    return '';
  }
}

type CaseRow = {
  subject_id: string;
  channel: string;
  provenance: string;
  archive_status: string;
  declared_total_mxn: number | null;
  calculated_total_mxn: number;
  outbox_status: string | null;
};

type DetailRow = {
  subject_id: string;
  provenance: string;
  channel: string;
  version: number;
  make: string | null;
  model: string | null;
  year: number | null;
  declared_total_mxn: number | null;
  calculated_total_mxn: number;
  discount_mxn: number;
  joint_prices: number;
  approval_state: string;
  archive_status: string;
  recorded_at: string;
};

type LineRow = { line_id: string; part: string; treatment: string | null; price_mxn: number; evidence: string; charge: string };
type JointRow = { joint_id: string; price_mxn: number; evidence: string; treatment: string | null };
