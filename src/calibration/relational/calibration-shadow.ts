import { migrationUsesSsl, redactDatabaseUrl } from '../../config/db-synchronize';
import type { CalibrationArchive } from '../calibration-query';
import {
  noteFreshness,
  notePhotoSign,
  notePostgresConnect,
  notePostgresCoverage,
  notePostgresRevision,
  notePostgresSnapshot,
  notePostgresSql,
} from '../calibration-read-meter';
import { VISUAL_PRESENTATION_PATH } from '../presentation-index';
import {
  resolveCalibrationStores,
  type SqlRunner,
} from './calibration-relational';
import { markHumanCursor, readFreshnessState, selectPrivateRead } from './calibration-read-freshness';
import {
  archiveFromHumanSnapshot,
  captureCentroResponse,
  certifyHumanCoverage,
  classifyHumanFreshness,
  diffCalibrationPayloads,
  evaluatePostgresCoverage,
  loadHumanReadSnapshot,
  projectHumanCorpus,
  type CentroRequest,
  type CoverageDecision,
  type HumanFreshness,
} from './calibration-api-equivalence';

/**
 * La sombra compara colecciones y deja la respuesta en GitHub.
 * Una colección incompleta no se trata como equivalente.
 * La equivalencia shadow solo se puede comprobar después de una copia humana autorizada.
 * Autorizar la copia no cambia el lector ni el escritor.
 */

export type CorpusProjection = {
  complete: boolean;
  corpus: 'human' | 'synthetic' | 'mixed' | 'empty';
  ids: string[];
  totals: Record<string, number | null>;
  parts: Record<string, string[]>;
  treatments: Record<string, string[]>;
  severities: Record<string, string[]>;
  viabilities: Record<string, string[]>;
  colors: Record<string, string[]>;
  photographs: Record<string, string[]>;
  approvals: Record<string, string[]>;
};

export type ShadowReport = {
  served: 'github';
  equivalent: boolean;
  reason: 'match' | 'drift' | 'coverage' | 'synthetic_only' | 'human_copy_required' | 'unavailable' | 'sync_pending' | 'deferred' | 'skipped';
  githubCases: number;
  postgresCases: number;
  differences: null | {
    cases: number;
    totals: number;
    parts: number;
    treatments: number;
    severities: number;
    viabilities: number;
    colors: number;
    photographs: number;
    approvals: number;
  };
  fieldCount?: number;
  sample?: Array<{ endpoint: string; folio: string | null; field: string }>;
  githubReads?: number;
};

export const SHADOW_OBSERVATION_LIMITS = {
  concurrency: 1,
  timeoutMs: 1_500,
  cacheMs: 30_000,
  sampleFields: 12,
} as const;

export function planShadowActivation(): {
  activate: false;
  read: 'github';
  write: 'github';
  whenAuthorized: {
    flag: 'CALIBRATION_READ_STORE';
    value: 'shadow';
    write: 'github';
    response: 'github';
    postgres: 'compare_only';
    copy: false;
    production: false;
  };
  limits: typeof SHADOW_OBSERVATION_LIMITS;
} {
  return {
    activate: false,
    read: 'github',
    write: 'github',
    whenAuthorized: {
      flag: 'CALIBRATION_READ_STORE',
      value: 'shadow',
      write: 'github',
      response: 'github',
      postgres: 'compare_only',
      copy: false,
      production: false,
    },
    limits: SHADOW_OBSERVATION_LIMITS,
  };
}

export function skippedShadowReport(): ShadowReport {
  return { served: 'github', equivalent: false, reason: 'skipped', githubCases: 0, postgresCases: 0, differences: null, fieldCount: 0, sample: [], githubReads: 0 };
}

const EMPTY_LISTS = {
  totals: {},
  parts: {},
  treatments: {},
  severities: {},
  viabilities: {},
  colors: {},
  photographs: {},
  approvals: {},
};

/** La equivalencia se comprueba solo después de una copia humana autorizada. */
export function shadowCertificationOrder(): {
  equivalentNow: false;
  reason: 'human_copy_required';
  steps: ['authorized_human_copy', 'shadow_compare', 'reader_authorization', 'writer_authorization'];
} {
  return {
    equivalentNow: false,
    reason: 'human_copy_required',
    steps: ['authorized_human_copy', 'shadow_compare', 'reader_authorization', 'writer_authorization'],
  };
}

export function compareCalibrationMembership(
  github: CorpusProjection,
  postgres: CorpusProjection,
): ShadowReport {
  const githubCases = github.ids.length;
  const postgresCases = postgres.ids.length;
  if (postgres.corpus !== 'human') {
    return { served: 'github', equivalent: false, reason: 'human_copy_required', githubCases, postgresCases, differences: null };
  }
  const sameIds = sameMembership(github.ids, postgres.ids);
  if (!github.complete || !sameIds) {
    return { served: 'github', equivalent: false, reason: 'coverage', githubCases, postgresCases, differences: null };
  }
  return { served: 'github', equivalent: false, reason: 'coverage', githubCases, postgresCases, differences: null };
}

export function compareCalibrationCollections(
  github: CorpusProjection,
  postgres: CorpusProjection,
): ShadowReport {
  const githubCases = github.ids.length;
  const postgresCases = postgres.ids.length;
  if (!github.complete || !postgres.complete) {
    return { served: 'github', equivalent: false, reason: 'coverage', githubCases, postgresCases, differences: null };
  }
  if (postgres.corpus !== 'human' || github.corpus !== 'human') {
    return { served: 'github', equivalent: false, reason: 'synthetic_only', githubCases, postgresCases, differences: null };
  }
  const sameIds = sameMembership(github.ids, postgres.ids);
  if (!sameIds) {
    return { served: 'github', equivalent: false, reason: 'coverage', githubCases, postgresCases, differences: null };
  }
  const differences = {
    cases: 0,
    totals: mismatch(github.ids, github.totals, postgres.totals),
    parts: mismatch(github.ids, github.parts, postgres.parts),
    treatments: mismatch(github.ids, github.treatments, postgres.treatments),
    severities: mismatch(github.ids, github.severities, postgres.severities),
    viabilities: mismatch(github.ids, github.viabilities, postgres.viabilities),
    colors: mismatch(github.ids, github.colors, postgres.colors),
    photographs: mismatch(github.ids, github.photographs, postgres.photographs),
    approvals: mismatch(github.ids, github.approvals, postgres.approvals),
  };
  const drift = Object.values(differences).some((count) => count > 0);
  return {
    served: 'github',
    equivalent: !drift,
    reason: drift ? 'drift' : 'match',
    githubCases,
    postgresCases,
    differences,
  };
}

export async function projectRelationalCorpus(db: SqlRunner): Promise<CorpusProjection> {
  const rows = await db.query<Array<Record<string, unknown>>>(
    `SELECT d.subject_id, d.corpus, s.quoted_total_mxn,
            COALESCE((SELECT json_agg(l.part ORDER BY l.line_id) FROM calibration.line_item l WHERE l.subject_id = d.subject_id), '[]'::json) AS parts,
            COALESCE((SELECT json_agg(l.treatment ORDER BY l.line_id) FROM calibration.line_item l WHERE l.subject_id = d.subject_id), '[]'::json) AS treatments,
            COALESCE((SELECT json_agg(a.body->>'level' ORDER BY a.annotation_key) FROM calibration.annotation a WHERE a.subject_id = d.subject_id AND a.kind = 'severity'), '[]'::json) AS severities,
            COALESCE((SELECT json_agg(a.body->>'viability' ORDER BY a.annotation_key) FROM calibration.annotation a WHERE a.subject_id = d.subject_id AND a.kind = 'viability'), '[]'::json) AS viabilities,
            COALESCE((SELECT json_agg(a.body->>'color' ORDER BY a.annotation_key) FROM calibration.annotation a WHERE a.subject_id = d.subject_id AND a.kind = 'color'), '[]'::json) AS colors,
            COALESCE((SELECT json_agg(p.content_sha256 ORDER BY p.photo_id) FROM calibration.photograph p WHERE p.subject_id = d.subject_id), '[]'::json) AS photographs,
            COALESCE((SELECT json_agg(v.decision ORDER BY v.recorded_at) FROM calibration.approval v WHERE v.subject_id = d.subject_id), '[]'::json) AS approvals
       FROM calibration.source_document d
       JOIN calibration.subject s ON s.subject_id = d.subject_id
      ORDER BY d.subject_id`,
  );
  return projectionFromRows(rows);
}

export async function projectGithubMembership(archive: CalibrationArchive): Promise<CorpusProjection> {
  const indexIds = caseIds(await readJson(archive, 'data/index.json'));
  const presentationIds = presentationCaseIds(await readJson(archive, VISUAL_PRESENTATION_PATH));
  const complete = presentationIds != null
    && indexIds.length === presentationIds.length
    && [...indexIds].sort().every((id, index) => id === [...presentationIds].sort()[index]);
  return {
    complete,
    corpus: 'human',
    ids: indexIds,
    ...EMPTY_LISTS,
  };
}

export function finishCalibrationRead<T>(
  env: NodeJS.ProcessEnv,
  body: T,
  observe: () => Promise<ShadowReport | null>,
  coverage?: CoverageDecision | null,
): Promise<{ body: T; shadow: ShadowReport | null }> {
  let stores: ReturnType<typeof resolveCalibrationStores>;
  try {
    stores = resolveCalibrationStores(env);
  } catch (err) {
    return Promise.reject(err);
  }
  if (stores.read === 'postgres') {
    const decision = coverage ?? certifyHumanCoverage({
      githubRevision: null,
      storedRevision: null,
      fingerprint: null,
      channels: null,
      syntheticBand: null,
      sync: null,
      contractsEquivalent: null,
    });
    if (!decision.open) {
      return Promise.reject(new Error(`calibration relational: cobertura ${decision.reason}.`));
    }
    return Promise.resolve({ body, shadow: null });
  }
  if (stores.read === 'github') return Promise.resolve({ body, shadow: null });
  return withShadowBudget(observe().catch(() => unavailable(0, 0)))
    .then((shadow) => ({ body, shadow: shadow ?? unavailable(0, 0) }));
}

export async function openCertifiedPostgresArchive(
  env: NodeJS.ProcessEnv,
): Promise<CalibrationArchive> {
  const stores = resolveCalibrationStores(env);
  if (stores.read !== 'postgres' || stores.write !== 'github') {
    throw new Error('calibration relational: cobertura unavailable.');
  }
  assertShadowConnection(env, String(env.DATABASE_URL ?? ''));
  const { fetchPrivatePhoto, readCalibrationRepositoryRevision, signAuthenticatedDelivery } = await import('../calibration-query-source.js');
  const { Client } = await import('pg');
  const url = String(env.DATABASE_URL ?? '');
  const client = new Client({
    connectionString: url,
    ssl: migrationUsesSsl(url, env.DATABASE_SSL) ? { rejectUnauthorized: false } : false,
  });
  try {
    const connectStarted = Date.now();
    await client.connect();
    notePostgresConnect(Date.now() - connectStarted);
    const db: SqlRunner = {
      query: async (sql, params) => {
        const started = Date.now();
        try {
          const result = await client.query(sql, params ? [...params] : []);
          return result.rows;
        } finally {
          notePostgresSql(Date.now() - started);
        }
      },
    };
    let revision: string | null = null;
    const revisionStarted = Date.now();
    try {
      revision = String(await readCalibrationRepositoryRevision(env)).trim().toLowerCase();
    } catch {
      revision = null;
    }
    notePostgresRevision(Date.now() - revisionStarted);
    const coverageStarted = Date.now();
    const decision = await evaluatePostgresCoverage(db, revision);
    notePostgresCoverage(Date.now() - coverageStarted);
    if (!decision.open) {
      throw new Error(`calibration relational: cobertura ${decision.reason}.`);
    }
    const snapshotStarted = Date.now();
    const snapshot = await loadHumanReadSnapshot(db);
    notePostgresSnapshot(Date.now() - snapshotStarted);
    return archiveFromHumanSnapshot(snapshot, (locator) => {
      const signStarted = Date.now();
      return fetchPrivatePhoto(locator, fetch, (item) => {
        const signed = signAuthenticatedDelivery(env, item);
        notePhotoSign(Date.now() - signStarted);
        return signed;
      });
    });
  } finally {
    await client.end().catch(() => undefined);
  }
}

export async function openPrivateCalibrationRead(env: NodeJS.ProcessEnv): Promise<
  | { serve: 'postgres'; reason: 'fresh' | 'reconciled'; archive: CalibrationArchive }
  | { serve: 'github'; reason: string; archive: null }
> {
  const started = Date.now();
  assertShadowConnection(env, String(env.DATABASE_URL ?? ''));
  const { fetchPrivatePhoto, readCalibrationRepositoryRevision, signAuthenticatedDelivery } = await import('../calibration-query-source.js');
  const { Client } = await import('pg');
  const url = String(env.DATABASE_URL ?? '');
  const client = new Client({
    connectionString: url,
    ssl: migrationUsesSsl(url, env.DATABASE_SSL) ? { rejectUnauthorized: false } : false,
  });
  try {
    const connectStarted = Date.now();
    await client.connect();
    notePostgresConnect(Date.now() - connectStarted);
  } catch {
    noteFreshness(Date.now() - started);
    return { serve: 'github', reason: 'unavailable', archive: null };
  }
  const db: SqlRunner = {
    query: async (sql, params) => {
      const queryStarted = Date.now();
      try {
        const result = await client.query(sql, params ? [...params] : []);
        return result.rows;
      } finally {
        notePostgresSql(Date.now() - queryStarted);
      }
    },
  };
  try {
    let revision: string | null = null;
    const decision = await selectPrivateRead({
      load: () => readFreshnessState(db),
      readRevision: async () => {
        const revisionStarted = Date.now();
        try {
          revision = String(await readCalibrationRepositoryRevision(env)).trim().toLowerCase();
          return revision;
        } finally {
          notePostgresRevision(Date.now() - revisionStarted);
        }
      },
      evaluate: async () => {
        const coverageStarted = Date.now();
        try {
          return await evaluatePostgresCoverage(db, revision);
        } finally {
          notePostgresCoverage(Date.now() - coverageStarted);
        }
      },
      markHuman: (input) => markHumanCursor(db, input),
    });
    noteFreshness(Date.now() - started);
    if (decision.serve !== 'postgres') return { serve: 'github', reason: decision.reason, archive: null };
    const snapshotStarted = Date.now();
    let snapshot: Awaited<ReturnType<typeof loadHumanReadSnapshot>>;
    try {
      snapshot = await loadHumanReadSnapshot(db);
    } catch {
      return { serve: 'github', reason: 'unavailable', archive: null };
    }
    notePostgresSnapshot(Date.now() - snapshotStarted);
    return {
      serve: 'postgres',
      reason: decision.reason === 'fresh' ? 'fresh' : 'reconciled',
      archive: archiveFromHumanSnapshot(snapshot, (locator) => {
        const signStarted = Date.now();
        return fetchPrivatePhoto(locator, fetch, (item) => {
          const signed = signAuthenticatedDelivery(env, item);
          notePhotoSign(Date.now() - signStarted);
          return signed;
        });
      }),
    };
  } finally {
    await client.end().catch(() => undefined);
  }
}

export async function observeLiveCalibrationShadow(
  env: NodeJS.ProcessEnv,
  archive: CalibrationArchive,
): Promise<ShadowReport> {
  const stores = resolveCalibrationStores(env);
  if (stores.read !== 'shadow' || stores.write !== 'github') {
    throw new Error('calibration relational: la sombra solo observa mientras GitHub escribe.');
  }
  assertShadowConnection(env, String(env.DATABASE_URL ?? ''));
  const { Client } = await import('pg');
  const url = String(env.DATABASE_URL ?? '');
  const client = new Client({
    connectionString: url,
    ssl: migrationUsesSsl(url, env.DATABASE_SSL) ? { rejectUnauthorized: false } : false,
  });
  try {
    await client.connect();
    const runner: SqlRunner = {
      query: (sql, params) => client.query(sql, params ? [...params] : []).then((result) => result.rows),
    };
    const [github, postgres] = await Promise.all([
      projectGithubMembership(archive),
      projectHumanCorpus(runner),
    ]);
    return compareCalibrationMembership(github, postgres);
  } catch (err) {
    const message = err instanceof Error ? err.message : '';
    throw new Error(redactDatabaseUrl(message).replace(url, 'postgresql://***'));
  } finally {
    await client.end().catch(() => undefined);
  }
}

export function assertShadowConnection(env: NodeJS.ProcessEnv, databaseUrl: string): void {
  if (String(env.DB_SYNCHRONIZE ?? '').trim().toLowerCase() !== 'false') {
    throw new Error('calibration relational: DB_SYNCHRONIZE tiene que ser false.');
  }
  if (String(env.PEGAZUZ_ENV ?? '').trim().toLowerCase() !== 'staging') {
    throw new Error('calibration relational: la sombra solo se evalúa en staging.');
  }
  const service = String(env.RAILWAY_SERVICE_NAME ?? '').trim();
  const environment = String(env.RAILWAY_ENVIRONMENT_NAME ?? '').trim();
  if (service === 'omnichannel-backend' || environment === 'production') {
    throw new Error('calibration relational: la sombra no abre producción.');
  }
  const host = hostname(databaseUrl);
  const pinned = String(env.STAGING_DB_HOST ?? '').trim().toLowerCase();
  if (
    !host.endsWith('.railway.internal')
    || !pinned.endsWith('.railway.internal')
    || host !== pinned
    || host.includes('rlwy.net')
    || host.includes('production')
  ) {
    throw new Error('calibration relational: la sombra solo usa la red privada.');
  }
}

type ShadowDeps = {
  db?: SqlRunner;
  revision?: string | null;
  now?: () => number;
  timeoutMs?: number;
};

type ShadowCache = { at: number; key: string; report: ShadowReport };

let shadowInflight = 0;
let shadowCache: ShadowCache | null = null;
let revisionCache: { at: number; sha: string } | null = null;

export function resetShadowObservation(): void {
  shadowInflight = 0;
  shadowCache = null;
  revisionCache = null;
}

export function compareServedContract(
  request: CentroRequest,
  githubBody: unknown,
  postgresBody: unknown,
  freshness: HumanFreshness,
): ShadowReport {
  const report: ShadowReport = {
    served: 'github',
    equivalent: false,
    reason: 'drift',
    githubCases: freshness.documents,
    postgresCases: freshness.documents,
    differences: null,
    fieldCount: 0,
    sample: [],
    githubReads: 0,
  };
  if (freshness.status === 'sync_pending') return { ...report, reason: 'sync_pending' };
  if (freshness.status === 'unavailable') return { ...report, reason: 'unavailable' };
  if (freshness.status !== 'current') return report;
  const found = diffCalibrationPayloads(request.endpoint, githubBody, postgresBody);
  const sample = found.slice(0, SHADOW_OBSERVATION_LIMITS.sampleFields).map((item) => ({
    endpoint: item.endpoint,
    folio: item.folio,
    field: item.field,
  }));
  return {
    ...report,
    equivalent: found.length === 0,
    reason: found.length === 0 ? 'match' : 'drift',
    fieldCount: found.length,
    sample,
  };
}

/**
 * Compara la respuesta que GitHub ya entregó con la proyección humana.
 * No vuelve a leer el expediente en GitHub y no copia documentos.
 */
export async function observeServedCalibrationShadow(
  env: NodeJS.ProcessEnv,
  served: { request: CentroRequest; body: unknown },
  deps: ShadowDeps = {},
): Promise<ShadowReport> {
  const stores = resolveCalibrationStores(env);
  if (stores.read !== 'shadow' || stores.write !== 'github') {
    throw new Error('calibration relational: la sombra solo observa mientras GitHub escribe.');
  }
  if (String(env.PEGAZUZ_ENV ?? '').trim().toLowerCase() !== 'staging') {
    throw new Error('calibration relational: la sombra solo se evalúa en staging.');
  }
  const now = deps.now ?? Date.now;
  const key = JSON.stringify(served.request);
  if (shadowCache && now() - shadowCache.at < SHADOW_OBSERVATION_LIMITS.cacheMs && shadowCache.key === key) {
    return { ...shadowCache.report, githubReads: 0 };
  }
  if (shadowInflight >= SHADOW_OBSERVATION_LIMITS.concurrency) {
    return { served: 'github', equivalent: false, reason: 'deferred', githubCases: 0, postgresCases: 0, differences: null, fieldCount: 0, sample: [], githubReads: 0 };
  }
  shadowInflight += 1;
  let published: ShadowReport | null = null;
  const finish = (report: ShadowReport): ShadowReport => {
    if (published) return published;
    published = report;
    shadowInflight = Math.max(0, shadowInflight - 1);
    if (report.reason !== 'unavailable' && report.reason !== 'deferred') {
      shadowCache = { at: now(), key, report };
    }
    return report;
  };
  let client: { end(): Promise<void> } | null = null;
  const work = observeServedOnce(env, served, deps, (opened) => { client = opened; })
    .then(finish, () => finish(unavailable(0, 0)));
  const timeoutMs = deps.timeoutMs ?? SHADOW_OBSERVATION_LIMITS.timeoutMs;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      void client?.end().catch(() => undefined);
      resolve(finish(unavailable(0, 0)));
    }, timeoutMs);
    timer.unref?.();
    void work.then((report) => {
      clearTimeout(timer);
      resolve(report);
    });
  });
}

async function observeServedOnce(
  env: NodeJS.ProcessEnv,
  served: { request: CentroRequest; body: unknown },
  deps: ShadowDeps,
  opened: (client: { end(): Promise<void> }) => void,
): Promise<ShadowReport> {
  const owned = !deps.db;
  const db = deps.db ?? await openShadowDb(env, opened);
  try {
    const now = deps.now ?? Date.now;
    let githubReads = 0;
    let revision = deps.revision;
    if (revision === undefined) {
      const cached = revisionCache && now() - revisionCache.at < SHADOW_OBSERVATION_LIMITS.cacheMs
        ? revisionCache.sha
        : null;
      if (cached) revision = cached;
      else {
        revision = await readOriginRevision(env);
        githubReads = revision ? 1 : 0;
        if (revision) revisionCache = { at: now(), sha: revision };
      }
    }
    const corpus = await projectHumanCorpus(db);
    const freshness = classifyHumanFreshness({
      githubRevision: revision ?? null,
      storedRevision: corpus.storedRevision,
      fingerprint: corpus.fingerprint,
      syntheticBand: corpus.syntheticBand,
      channels: corpus.channels,
    });
    if (freshness.status !== 'current') {
      return { ...compareServedContract(served.request, served.body, null, freshness), githubReads };
    }
    const snapshot = await loadHumanReadSnapshot(db);
    const postgresBody = await captureCentroResponse(archiveFromHumanSnapshot(snapshot), served.request);
    return { ...compareServedContract(served.request, served.body, postgresBody, freshness), githubReads };
  } finally {
    if (owned) await dbEnd(db);
  }
}

async function openShadowDb(
  env: NodeJS.ProcessEnv,
  opened: (client: { end(): Promise<void> }) => void,
): Promise<SqlRunner> {
  assertShadowConnection(env, String(env.DATABASE_URL ?? ''));
  const { Client } = await import('pg');
  const url = String(env.DATABASE_URL ?? '');
  const client = new Client({
    connectionString: url,
    ssl: migrationUsesSsl(url, env.DATABASE_SSL) ? { rejectUnauthorized: false } : false,
  });
  opened(client);
  try {
    await client.connect();
  } catch (err) {
    await client.end().catch(() => undefined);
    throw redactShadowError(err, url);
  }
  return {
    query: (sql, params) => client.query(sql, params ? [...params] : []).then((result) => result.rows),
    end: () => client.end().catch(() => undefined),
  } as SqlRunner & { end(): Promise<void> };
}

async function readOriginRevision(env: NodeJS.ProcessEnv): Promise<string | null> {
  try {
    const { readCalibrationRepositoryRevision } = await import('../calibration-query-source.js');
    const sha = String(await readCalibrationRepositoryRevision(env)).trim().toLowerCase();
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

function dbEnd(db: SqlRunner): Promise<void> {
  const closer = (db as SqlRunner & { end?: () => Promise<void> }).end;
  return closer ? closer.call(db) : Promise.resolve();
}

function redactShadowError(err: unknown, url: string): Error {
  const message = err instanceof Error ? err.message : '';
  return new Error(redactDatabaseUrl(message).replace(url, 'postgresql://***'));
}

function withShadowBudget(work: Promise<ShadowReport | null>): Promise<ShadowReport | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(unavailable(0, 0)), SHADOW_OBSERVATION_LIMITS.timeoutMs + 50);
    timer.unref?.();
    work.then((report) => {
      clearTimeout(timer);
      resolve(report);
    }, () => {
      clearTimeout(timer);
      resolve(unavailable(0, 0));
    });
  });
}

function unavailable(githubCases: number, postgresCases: number): ShadowReport {
  return { served: 'github', equivalent: false, reason: 'unavailable', githubCases, postgresCases, differences: null };
}

function projectionFromRows(rows: Array<Record<string, unknown>>): CorpusProjection {
  const corpora = new Set(rows.map((row) => String(row.corpus)));
  const corpus = rows.length === 0
    ? 'empty'
    : corpora.size === 1 && (corpora.has('human') || corpora.has('synthetic'))
      ? (corpora.has('human') ? 'human' : 'synthetic')
      : 'mixed';
  const projection: CorpusProjection = {
    complete: true,
    corpus,
    ids: [],
    totals: {},
    parts: {},
    treatments: {},
    severities: {},
    viabilities: {},
    colors: {},
    photographs: {},
    approvals: {},
  };
  for (const row of rows) {
    const id = String(row.subject_id);
    projection.ids.push(id);
    projection.totals[id] = row.quoted_total_mxn == null ? null : Number(row.quoted_total_mxn);
    projection.parts[id] = textList(row.parts);
    projection.treatments[id] = textList(row.treatments);
    projection.severities[id] = textList(row.severities);
    projection.viabilities[id] = textList(row.viabilities);
    projection.colors[id] = textList(row.colors);
    projection.photographs[id] = textList(row.photographs);
    projection.approvals[id] = textList(row.approvals);
  }
  return projection;
}

function sameMembership(left: string[], right: string[]): boolean {
  const a = [...left].sort();
  const b = [...right].sort();
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

function mismatch(
  ids: string[],
  left: Record<string, unknown>,
  right: Record<string, unknown>,
): number {
  return ids.filter((id) => JSON.stringify(left[id] ?? null) !== JSON.stringify(right[id] ?? null)).length;
}

function textList(value: unknown): string[] {
  const parsed = typeof value === 'string' ? JSON.parse(value) as unknown : value;
  return Array.isArray(parsed) ? parsed.map((item) => String(item ?? '')) : [];
}

async function readJson(archive: CalibrationArchive, path: string): Promise<unknown> {
  const text = await archive.read(path);
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function caseIds(parsed: unknown): string[] {
  const cases = parsed && typeof parsed === 'object' ? (parsed as { cases?: unknown }).cases : null;
  if (!cases || typeof cases !== 'object' || Array.isArray(cases)) return [];
  return Object.keys(cases).filter((id) => /^(AF|RQ|CQ)-\d{6}$/.test(id));
}

function presentationCaseIds(parsed: unknown): string[] | null {
  const cards = parsed && typeof parsed === 'object' ? (parsed as { cards?: unknown }).cards : null;
  if (!cards || typeof cards !== 'object' || Array.isArray(cards)) return null;
  const ids = Object.keys(cards);
  if (ids.some((id) => !/^AF-\d{6}$/.test(id))) return null;
  return ids;
}

function hostname(databaseUrl: string): string {
  try {
    return new URL(String(databaseUrl).replace(/^postgres(ql)?:\/\//i, 'http://')).hostname.toLowerCase();
  } catch {
    return '';
  }
}
