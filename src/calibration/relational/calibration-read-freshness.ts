import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CERTIFICATION_FRESHNESS_MS, decideReadCertification, incrementalSyncIsOpen } from './calibration-incremental-sync';
import {
  STAGING_HUMAN_FINGERPRINT,
  STAGING_HUMAN_REVISION,
  type CoverageDecision,
} from './calibration-api-equivalence';
import type { SqlRunner } from './calibration-relational';

/**
 * La frescura vive en PostgreSQL, no en la memoria del proceso.
 * PostgreSQL solo se presenta como actual si el corte humano, el cursor y el plazo coinciden.
 * Si falta cualquiera, la respuesta vuelve a GitHub y el motivo queda visible.
 */

export const FRESHNESS_WRITERS = [
  'ingestor',
  'severity',
  'color',
  'internal_damage',
  'evidence',
  'paint_scope',
  'intervention',
  'repair_index',
  'commercial_index',
  'probe',
  'github',
] as const;

export type FreshnessWriter = (typeof FRESHNESS_WRITERS)[number];

export type FreshnessSnapshot = {
  githubRevision: string | null;
  fingerprint: string | null;
  coverageOpen: boolean;
  certifiedAtMs: number | null;
  invalidatedAtMs: number | null;
  nowMs: number;
};

export type CursorSnapshot = {
  revision: string | null;
  status: string | null;
  documents: number;
};

export type PrivateReadDecision = {
  serve: 'postgres' | 'github';
  reason: 'fresh' | 'reconciled' | 'ingest' | 'expired' | 'sync_pending' | 'blocked' | 'sha_conflict' | 'annotation_pending' | 'revision' | 'unavailable' | 'incomplete_comparison' | 'missing_document';
  queryGithubRevision: boolean;
  humanCurrent: boolean;
  syntheticCurrent: boolean;
  sameCut: boolean;
  fallback: boolean;
};

function humanCursorCurrent(cursor: CursorSnapshot | null, revision: string | null, fingerprint: string | null, coverageOpen: boolean): boolean {
  return cursor?.status === 'current'
    && cursor.revision === STAGING_HUMAN_REVISION
    && revision === STAGING_HUMAN_REVISION
    && fingerprint === STAGING_HUMAN_FINGERPRINT
    && coverageOpen
    && cursor.documents === 70;
}

function syntheticCursorCurrent(cursor: CursorSnapshot | null, revision: string | null): boolean {
  return cursor?.status === 'current'
    && cursor.revision === revision
    && cursor.revision != null
    && /^[a-f0-9]{40}$/.test(cursor.revision)
    && cursor.documents > 0;
}

export function judgePrivateRead(input: {
  freshness: FreshnessSnapshot | null;
  human: CursorSnapshot | null;
  synthetic: CursorSnapshot | null;
  coverage: CoverageDecision | null;
  githubRevision: string | null;
  fingerprint: string | null;
  reconciled: boolean;
}): PrivateReadDecision {
  const revision = input.reconciled ? input.githubRevision : input.freshness?.githubRevision ?? null;
  const fingerprint = input.reconciled ? input.fingerprint : input.freshness?.fingerprint ?? null;
  const coverageOpen = input.reconciled ? input.coverage?.open === true : input.freshness?.coverageOpen === true;
  const humanCurrent = humanCursorCurrent(input.human, revision, fingerprint, coverageOpen);
  const syntheticCurrent = syntheticCursorCurrent(input.synthetic, input.synthetic?.revision ?? null);
  const base = {
    humanCurrent,
    syntheticCurrent,
    sameCut: humanCurrent && syntheticCurrent && input.human?.revision === input.synthetic?.revision,
    fallback: false,
  };
  if (!input.reconciled) {
    const decision = decideReadCertification({
      nowMs: input.freshness?.nowMs ?? 0,
      certifiedAtMs: input.freshness?.certifiedAtMs ?? null,
      ingestAtMs: input.freshness?.invalidatedAtMs ?? null,
      syncStatus: humanCurrent ? 'current' : 'sync_pending',
      maxAgeMs: CERTIFICATION_FRESHNESS_MS,
    });
    if (decision.serve === 'postgres' && humanCurrent && input.freshness?.githubRevision === STAGING_HUMAN_REVISION) {
      return { ...base, serve: 'postgres', reason: 'fresh', queryGithubRevision: false, fallback: false };
    }
    return {
      ...base,
      serve: 'github',
      reason: decision.reason === 'fresh' ? 'sync_pending' : decision.reason,
      queryGithubRevision: true,
      fallback: true,
    };
  }
  const reason = input.coverage?.reason;
  if (reason === 'sha_conflict' || reason === 'annotation_pending' || reason === 'missing_document' || reason === 'revision' || reason === 'incomplete_comparison' || reason === 'unavailable') {
    return { ...base, serve: 'github', reason, queryGithubRevision: false, fallback: true };
  }
  if (!humanCurrent || !input.coverage?.open || input.githubRevision !== STAGING_HUMAN_REVISION) {
    return { ...base, serve: 'github', reason: 'sync_pending', queryGithubRevision: false, fallback: true };
  }
  return { ...base, serve: 'postgres', reason: 'reconciled', queryGithubRevision: false, fallback: false };
}

export async function selectPrivateRead(deps: {
  load(): Promise<{ freshness: FreshnessSnapshot | null; human: CursorSnapshot | null; synthetic: CursorSnapshot | null }>;
  readRevision(): Promise<string | null>;
  evaluate(): Promise<CoverageDecision>;
  markHuman(input: {
    githubRevision: string | null;
    fingerprint: string | null;
    coverageOpen: boolean;
    conflicts: number;
    pendingAnnotations: number;
    documents: number;
  }): Promise<void>;
}): Promise<PrivateReadDecision> {
  let loaded: { freshness: FreshnessSnapshot | null; human: CursorSnapshot | null; synthetic: CursorSnapshot | null };
  try {
    loaded = await deps.load();
  } catch {
    return { serve: 'github', reason: 'unavailable', queryGithubRevision: false, humanCurrent: false, syntheticCurrent: false, sameCut: false, fallback: true };
  }
  const first = judgePrivateRead({ ...loaded, coverage: null, githubRevision: null, fingerprint: null, reconciled: false });
  if (first.serve === 'postgres' && !first.queryGithubRevision) return first;
  let githubRevision: string | null = null;
  try {
    githubRevision = await deps.readRevision();
  } catch {
    return { ...first, serve: 'github', reason: 'unavailable', queryGithubRevision: false, fallback: true };
  }
  let coverage: CoverageDecision;
  try {
    coverage = await deps.evaluate();
  } catch {
    return { ...first, serve: 'github', reason: 'unavailable', queryGithubRevision: false, fallback: true };
  }
  const invalidated = loaded.freshness?.invalidatedAtMs != null
    && (loaded.freshness.certifiedAtMs == null || loaded.freshness.invalidatedAtMs > loaded.freshness.certifiedAtMs);
  if (!coverage.open || githubRevision !== STAGING_HUMAN_REVISION) {
    return judgePrivateRead({
      ...loaded,
      coverage,
      githubRevision,
      fingerprint: null,
      reconciled: true,
    });
  }
  if (invalidated) {
    return {
      serve: 'github',
      reason: 'ingest',
      queryGithubRevision: false,
      humanCurrent: false,
      syntheticCurrent: syntheticCursorCurrent(loaded.synthetic, loaded.synthetic?.revision ?? null),
      sameCut: false,
      fallback: true,
    };
  }
  try {
    await deps.markHuman({
      githubRevision,
      fingerprint: STAGING_HUMAN_FINGERPRINT,
      coverageOpen: true,
      conflicts: 0,
      pendingAnnotations: 0,
      documents: 70,
    });
  } catch {
    return { serve: 'github', reason: 'sync_pending', queryGithubRevision: false, humanCurrent: false, syntheticCurrent: false, sameCut: false, fallback: true };
  }
  return judgePrivateRead({
    freshness: loaded.freshness,
    human: { revision: githubRevision, status: 'current', documents: 70 },
    synthetic: loaded.synthetic,
    coverage,
    githubRevision,
    fingerprint: STAGING_HUMAN_FINGERPRINT,
    reconciled: true,
  });
}

export function assertHumanCursor(input: {
  githubRevision: string | null;
  fingerprint: string | null;
  coverageOpen: boolean;
  conflicts: number;
  pendingAnnotations: number;
  documents: number;
}): void {
  if (
    input.githubRevision !== STAGING_HUMAN_REVISION
    || input.fingerprint !== STAGING_HUMAN_FINGERPRINT
    || input.coverageOpen !== true
    || input.conflicts !== 0
    || input.pendingAnnotations !== 0
    || input.documents !== 70
  ) {
    throw new Error('calibration relational: el cursor humano no puede declararse actual.');
  }
}

export async function markHumanCursor(db: SqlRunner, input: {
  githubRevision: string | null;
  fingerprint: string | null;
  coverageOpen: boolean;
  conflicts: number;
  pendingAnnotations: number;
  documents: number;
}): Promise<void> {
  assertHumanCursor(input);
  await db.query(
    `INSERT INTO calibration.sync_cursor (audience, github_revision, status, applied_at, document_count)
     VALUES ('human', $1, 'current', clock_timestamp(), $2)
     ON CONFLICT (audience) DO UPDATE
       SET github_revision = EXCLUDED.github_revision,
           status = 'current',
           applied_at = clock_timestamp(),
           document_count = EXCLUDED.document_count
     WHERE calibration.sync_cursor.status IS DISTINCT FROM 'blocked'`,
    [input.githubRevision, input.documents],
  );
  const stored = await db.query<Array<{ status: string }>>(
    `SELECT status FROM calibration.sync_cursor WHERE audience = 'human'`,
  );
  if (stored[0]?.status !== 'current') {
    throw new Error('calibration relational: el cursor humano no puede declararse actual.');
  }
  await db.query(
    `INSERT INTO calibration.read_freshness (id, github_revision, fingerprint, coverage_open, certified_at, invalidated_at, writer)
     VALUES (true, $1, $2, true, clock_timestamp(), NULL, NULL)
     ON CONFLICT (id) DO UPDATE
       SET github_revision = EXCLUDED.github_revision,
           fingerprint = EXCLUDED.fingerprint,
           coverage_open = true,
           certified_at = clock_timestamp(),
           invalidated_at = NULL,
           writer = NULL`,
    [input.githubRevision, input.fingerprint],
  );
}

export async function applyInvalidation(db: SqlRunner, writer: string): Promise<void> {
  if (!FRESHNESS_WRITERS.includes(writer as FreshnessWriter)) return;
  await db.query(
    `INSERT INTO calibration.read_freshness (id, coverage_open, invalidated_at, writer)
     VALUES (true, false, clock_timestamp(), $1)
     ON CONFLICT (id) DO UPDATE
       SET invalidated_at = clock_timestamp(), writer = EXCLUDED.writer, coverage_open = false`,
    [writer],
  );
}

export async function invalidateReadFreshness(env: NodeJS.ProcessEnv, writer: string): Promise<void> {
  if (!process.env.DATABASE_URL || !incrementalSyncIsOpen(env)) return;
  const { Client } = await import('pg');
  const { migrationUsesSsl } = await import('../../config/db-synchronize.js');
  const url = String(env.DATABASE_URL ?? '');
  const client = new Client({
    connectionString: url,
    ssl: migrationUsesSsl(url, env.DATABASE_SSL) ? { rejectUnauthorized: false } : false,
  });
  try {
    await client.connect();
    await applyInvalidation({
      query: (sql, params) => client.query(sql, params ? [...params] : []).then((result) => result.rows),
    }, writer);
  } finally {
    await client.end().catch(() => undefined);
  }
}

export async function readFreshnessState(db: SqlRunner): Promise<{
  freshness: FreshnessSnapshot | null;
  human: CursorSnapshot | null;
  synthetic: CursorSnapshot | null;
}> {
  const freshness = await db.query<Array<{
    github_revision: string | null;
    fingerprint: string | null;
    coverage_open: boolean;
    certified_ms: number | null;
    invalidated_ms: number | null;
    now_ms: number;
  }>>(
    `SELECT github_revision, fingerprint, coverage_open,
            floor(extract(epoch from certified_at) * 1000) AS certified_ms,
            floor(extract(epoch from invalidated_at) * 1000) AS invalidated_ms,
            floor(extract(epoch from clock_timestamp()) * 1000) AS now_ms
       FROM calibration.read_freshness
      WHERE id = true`,
  );
  const cursors = await db.query<Array<{
    audience: string;
    github_revision: string;
    status: string;
    document_count: number;
  }>>(
    `SELECT audience, github_revision, status, document_count FROM calibration.sync_cursor`,
  );
  const row = freshness[0];
  const cursor = (audience: string) => {
    const item = cursors.find((entry) => entry.audience === audience);
    return item ? { revision: item.github_revision, status: item.status, documents: Number(item.document_count) } : null;
  };
  return {
    freshness: row ? {
      githubRevision: row.github_revision,
      fingerprint: row.fingerprint,
      coverageOpen: row.coverage_open,
      certifiedAtMs: row.certified_ms == null ? null : Number(row.certified_ms),
      invalidatedAtMs: row.invalidated_ms == null ? null : Number(row.invalidated_ms),
      nowMs: Number(row.now_ms),
    } : null,
    human: cursor('human'),
    synthetic: cursor('synthetic'),
  };
}

export async function ensureFreshnessSchema(db: SqlRunner): Promise<void> {
  for (const file of ['006_calibration_sync_cursor.sql', '007_calibration_read_freshness.sql']) {
    const sql = readFileSync(join(__dirname, file), 'utf8');
    for (const statement of sql.split(';')) {
      const command = statement.trim();
      if (command) await db.query(command);
    }
  }
}
