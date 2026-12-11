import { migrationUsesSsl, redactDatabaseUrl } from '../../config/db-synchronize';
import type { CalibrationArchive } from '../calibration-query';
import { VISUAL_PRESENTATION_PATH } from '../presentation-index';
import {
  resolveCalibrationStores,
  type SqlRunner,
} from './calibration-relational';
import { projectHumanCorpus } from './calibration-api-equivalence';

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
  reason: 'match' | 'drift' | 'coverage' | 'synthetic_only' | 'human_copy_required' | 'unavailable';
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
};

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
): Promise<{ body: T; shadow: ShadowReport | null }> {
  let stores: ReturnType<typeof resolveCalibrationStores>;
  try {
    stores = resolveCalibrationStores(env);
  } catch (err) {
    const message = err instanceof Error ? err.message : '';
    if (message.includes('cobertura')) {
      return Promise.reject(err);
    }
    return Promise.reject(err);
  }
  if (stores.read === 'github') return Promise.resolve({ body, shadow: null });
  return observe()
    .catch(() => unavailable(0, 0))
    .then((shadow) => ({ body, shadow: shadow ?? unavailable(0, 0) }));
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
