import { createHash } from 'node:crypto';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import { calibrationQueryAccess } from './calibration-access';
import { clearCalibrationReadCache } from './calibration-read-cache';
import {
  paintCategory,
  type PaintBodywork,
  type PaintBodyworkIntensity,
  type PaintCategory,
  type PaintCoverage,
  type PaintMode,
  type PaintProvenance,
  type PaintScopeReading,
} from './paint-scope';

/**
 * Anotación paint-scope-v1. No reescribe la cotización CQ, su precio ni su servicio.
 * Una corrección agrega otra versión y conserva la anterior.
 */

export const PAINT_SCOPE_SCHEMA_VERSION = '1.0.0';
export const PAINT_SCOPE_CONTRACT_VERSION = 'paint-scope-v1';

const QUOTE_ID = /^CQ-\d{6}$/;
const INDEX_PATH = /^data\/annotations\/paint-scope\/commercial\/CQ-\d{6}\/index\.json$/;
const WRITE_BLOCKED = [
  'data/cases/', 'data/commercial/quotes/', 'data/commercial/index.json',
  'data/repairs/', 'data/photos/', 'data/evidence/', 'data/probes', 'data/index.json',
];
const MODES = new Set<PaintMode>(['same_color', 'color_change', 'unknown']);
const COVERAGES = new Set<PaintCoverage>(['exterior', 'exterior_and_interiors', 'unknown']);
const BODYWORK = new Set<PaintBodywork>(['included', 'not_included', 'unknown']);
const INTENSITIES = new Set<PaintBodyworkIntensity>(['light', 'moderate', 'major', 'unknown']);
const PROVENANCE = new Set<PaintProvenance>(['human_declaration', 'insufficient_evidence', 'authenticated_owner', 'retrospective_declaration']);
const CLIENT_AUTHORITY = [
  'validated', 'operatorRole', 'operator_role', 'humanValidated', 'authorization',
  'authenticated_owner', 'email', 'name', 'role', 'price', 'price_mxn', 'priceMxn',
  'category', 'provenance',
];

export class PaintScopeError extends Error {
  constructor(readonly code: 'invalid' | 'missing' | 'conflict' | 'rejected' | 'limit' | 'forbidden' | 'unauthorized' | 'hidden') {
    super(code);
    this.name = 'PaintScopeError';
  }
}

export type PaintScopeFiles = {
  read(path: string): Promise<{ content: string; sha: string } | null>;
  write(path: string, content: string, sha?: string): Promise<string>;
};

type StoredItem = {
  annotation_id: string;
  contract_version: typeof PAINT_SCOPE_CONTRACT_VERSION;
  mode: PaintMode;
  coverage: PaintCoverage;
  bodywork: PaintBodywork;
  bodywork_intensity?: PaintBodyworkIntensity;
  category: PaintCategory | null;
  provenance: PaintProvenance;
  authorization: 'authenticated_owner' | null;
  actor_key: string | null;
  current: boolean;
  supersedes: string | null;
};

type StoredIndex = {
  schema_version: typeof PAINT_SCOPE_SCHEMA_VERSION;
  contract_version: typeof PAINT_SCOPE_CONTRACT_VERSION;
  subject_id: string;
  items: StoredItem[];
};

export type PaintScopeView = {
  annotationId: string;
  contractVersion: typeof PAINT_SCOPE_CONTRACT_VERSION;
  mode: PaintMode;
  coverage: PaintCoverage;
  bodywork: PaintBodywork;
  bodyworkIntensity: PaintBodyworkIntensity;
  category: PaintCategory | null;
  provenance: PaintProvenance;
  historyCount: number;
};

export function paintScopeSubjectPath(subjectId: string): string {
  if (!QUOTE_ID.test(subjectId)) throw new PaintScopeError('invalid');
  return `data/annotations/paint-scope/commercial/${subjectId}/index.json`;
}

export function paintScopeCommercialPathAllowed(path: string): boolean {
  return INDEX_PATH.test(path.split('?')[0]);
}

export function assertPaintScopeWrite(path: string): void {
  const bare = path.split('?')[0];
  if (WRITE_BLOCKED.some((needle) => bare.includes(needle)) || !INDEX_PATH.test(bare)) {
    throw new PaintScopeError('rejected');
  }
}

export async function importPaintScope(
  files: PaintScopeFiles,
  subjectId: string,
  reading: PaintScopeReading,
): Promise<{ status: 'recorded' | 'already_recorded'; annotationId: string }> {
  assertReading(reading);
  return store(files, subjectId, {
    ...reading,
    category: paintCategory(reading.mode, reading.coverage),
    provenance: reading.provenance,
    authorization: null,
    actorKey: null,
  });
}

export async function confirmPaintScope(
  files: PaintScopeFiles,
  env: NodeJS.ProcessEnv,
  user: AuthenticatedUser | undefined,
  request: {
    subjectId: string;
    mode: PaintMode;
    coverage: PaintCoverage;
    bodywork: PaintBodywork;
    bodyworkIntensity: PaintBodyworkIntensity;
    scopeReviewed: true;
  },
): Promise<PaintScopeView> {
  const access = calibrationQueryAccess(env, user);
  if (access === 'hidden') throw new PaintScopeError('hidden');
  if (!user) throw new PaintScopeError('unauthorized');
  if (access !== 'open' || user.role !== 'owner') throw new PaintScopeError('forbidden');
  if (request.scopeReviewed !== true) throw new PaintScopeError('rejected');
  if (!INTENSITIES.has(request.bodyworkIntensity)) throw new PaintScopeError('invalid');
  const saved = await store(files, request.subjectId, {
    mode: request.mode,
    coverage: request.coverage,
    bodywork: request.bodywork,
    bodyworkIntensity: request.bodyworkIntensity,
    category: paintCategory(request.mode, request.coverage),
    provenance: 'authenticated_owner',
    authorization: 'authenticated_owner',
    actorKey: actorKey(user.userId),
  });
  const view = await readPaintScope(files, request.subjectId);
  if (!view || view.annotationId !== saved.annotationId) throw new PaintScopeError('conflict');
  return view;
}

export async function recordRetrospectiveLight(
  files: PaintScopeFiles,
  env: NodeJS.ProcessEnv,
  user: AuthenticatedUser | undefined,
  request: { subjectId: string; mode: PaintMode; coverage: PaintCoverage; declarationReviewed: true },
): Promise<{ status: 'recorded' | 'already_recorded'; view: PaintScopeView }> {
  const access = calibrationQueryAccess(env, user);
  if (access === 'hidden') throw new PaintScopeError('hidden');
  if (!user) throw new PaintScopeError('unauthorized');
  if (access !== 'open' || user.role !== 'owner') throw new PaintScopeError('forbidden');
  if (request.declarationReviewed !== true) throw new PaintScopeError('rejected');
  if (!MODES.has(request.mode) || !COVERAGES.has(request.coverage)) throw new PaintScopeError('invalid');
  const saved = await store(files, request.subjectId, {
    mode: request.mode,
    coverage: request.coverage,
    bodywork: 'included',
    bodyworkIntensity: 'light',
    category: paintCategory(request.mode, request.coverage),
    provenance: 'retrospective_declaration',
    authorization: 'authenticated_owner',
    actorKey: actorKey(user.userId),
  });
  const view = await readPaintScope(files, request.subjectId);
  if (!view || view.annotationId !== saved.annotationId) throw new PaintScopeError('conflict');
  return { status: saved.status, view };
}

export async function readPaintScope(files: PaintScopeFiles, subjectId: string): Promise<PaintScopeView | null> {
  const file = await files.read(paintScopeSubjectPath(subjectId));
  if (!file) return null;
  return presentPaintScope(file.content, subjectId);
}

export function presentPaintScope(content: string, subjectId: string): PaintScopeView | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const index = parsed as StoredIndex;
  if (index.subject_id !== subjectId || index.contract_version !== PAINT_SCOPE_CONTRACT_VERSION) return null;
  const current = (index.items ?? []).find((item) => item.current);
  if (!current || !MODES.has(current.mode) || !COVERAGES.has(current.coverage) || !BODYWORK.has(current.bodywork)) return null;
  if (current.provenance != null && !PROVENANCE.has(current.provenance)) return null;
  return {
    annotationId: current.annotation_id,
    contractVersion: PAINT_SCOPE_CONTRACT_VERSION,
    mode: current.mode,
    coverage: current.coverage,
    bodywork: current.bodywork,
    bodyworkIntensity: intensityOf(current),
    category: paintCategory(current.mode, current.coverage),
    provenance: current.provenance,
    historyCount: index.items.length,
  };
}

async function store(
  files: PaintScopeFiles,
  subjectId: string,
  next: {
    mode: PaintMode;
    coverage: PaintCoverage;
    bodywork: PaintBodywork;
    bodyworkIntensity: PaintBodyworkIntensity;
    category: PaintCategory | null;
    provenance: PaintProvenance;
    authorization: 'authenticated_owner' | null;
    actorKey: string | null;
  },
): Promise<{ status: 'recorded' | 'already_recorded'; annotationId: string }> {
  const path = paintScopeSubjectPath(subjectId);
  assertPaintScopeWrite(path);
  const existing = await files.read(path);
  const index = existing ? parseIndex(existing.content, subjectId) : emptyIndex(subjectId);
  const current = index.items.find((item) => item.current) ?? null;
  if (current && sameScope(current, next)) return { status: 'already_recorded', annotationId: current.annotation_id };
  const annotationId = nextId(index.items.map((item) => item.annotation_id));
  const item: StoredItem = {
    annotation_id: annotationId,
    contract_version: PAINT_SCOPE_CONTRACT_VERSION,
    mode: next.mode,
    coverage: next.coverage,
    bodywork: next.bodywork,
    bodywork_intensity: next.bodyworkIntensity,
    category: next.category,
    provenance: next.provenance,
    authorization: next.authorization,
    actor_key: next.actorKey,
    current: true,
    supersedes: current?.annotation_id ?? null,
  };
  const stored: StoredIndex = {
    ...index,
    items: [...index.items.map((entry) => ({ ...entry, current: false })), item],
  };
  await files.write(path, canonical(stored), existing?.sha);
  return { status: 'recorded', annotationId };
}

function sameScope(item: StoredItem, next: { mode: PaintMode; coverage: PaintCoverage; bodywork: PaintBodywork; bodyworkIntensity: PaintBodyworkIntensity; provenance: PaintProvenance }): boolean {
  return item.mode === next.mode
    && item.coverage === next.coverage
    && item.bodywork === next.bodywork
    && intensityOf(item) === next.bodyworkIntensity
    && item.provenance === next.provenance;
}

export function intensityOf(item: { bodywork_intensity?: unknown }): PaintBodyworkIntensity {
  return INTENSITIES.has(item.bodywork_intensity as PaintBodyworkIntensity)
    ? item.bodywork_intensity as PaintBodyworkIntensity
    : 'unknown';
}

function parseIndex(content: string, subjectId: string): StoredIndex {
  const parsed = JSON.parse(content) as StoredIndex;
  if (parsed.subject_id !== subjectId || !Array.isArray(parsed.items)) throw new PaintScopeError('conflict');
  return parsed;
}

function emptyIndex(subjectId: string): StoredIndex {
  return {
    schema_version: PAINT_SCOPE_SCHEMA_VERSION,
    contract_version: PAINT_SCOPE_CONTRACT_VERSION,
    subject_id: subjectId,
    items: [],
  };
}

function assertReading(reading: PaintScopeReading): void {
  if (!MODES.has(reading.mode) || !COVERAGES.has(reading.coverage) || !BODYWORK.has(reading.bodywork) || !INTENSITIES.has(reading.bodyworkIntensity)) {
    throw new PaintScopeError('invalid');
  }
  if (reading.category !== paintCategory(reading.mode, reading.coverage)) throw new PaintScopeError('invalid');
  if (reading.provenance !== 'human_declaration' && reading.provenance !== 'insufficient_evidence') {
    throw new PaintScopeError('rejected');
  }
}

function nextId(used: string[]): string {
  const values = used.map((id) => Number(id.slice(3))).filter((value) => Number.isInteger(value));
  const next = (values.length ? Math.max(...values) : 0) + 1;
  if (next > 999999) throw new PaintScopeError('limit');
  return `PS-${String(next).padStart(6, '0')}`;
}

function actorKey(userId: string): string {
  if (!/^[A-Za-z0-9-]{1,80}$/.test(userId)) throw new PaintScopeError('rejected');
  return createHash('sha256').update(`paint-scope-owner\0${userId}`).digest('hex');
}

function canonical(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function rejectPaintScopeClient(record: Record<string, unknown>, allowed: Set<string>): void {
  if (CLIENT_AUTHORITY.some((key) => Object.prototype.hasOwnProperty.call(record, key))) throw new PaintScopeError('rejected');
  if (Object.keys(record).some((key) => !allowed.has(key))) throw new PaintScopeError('rejected');
}

export class PaintScopeGithub implements PaintScopeFiles {
  constructor(
    private readonly transport: typeof fetch,
    private readonly authorization: () => Promise<string>,
    private readonly repository = 'arturo2565-alt/pegazuz-calibration-data',
  ) {}

  async read(path: string): Promise<{ content: string; sha: string } | null> {
    assertPaintScopeWrite(path);
    const response = await this.request('GET', path);
    if (response.status === 404) return null;
    if (!response.ok) throw new PaintScopeError('rejected');
    const payload = await response.json() as { content?: unknown; sha?: unknown };
    if (typeof payload.content !== 'string' || typeof payload.sha !== 'string') throw new PaintScopeError('rejected');
    return {
      sha: payload.sha,
      content: Buffer.from(payload.content.replace(/\s/g, ''), 'base64').toString('utf8'),
    };
  }

  async write(path: string, content: string, sha?: string): Promise<string> {
    assertPaintScopeWrite(path);
    if (content.includes('https://') || content.includes('http://') || content.includes('@')) throw new PaintScopeError('rejected');
    const response = await this.request('PUT', path, {
      message: `paint-scope: ${path.split('/').slice(-2).join('/')}`,
      content: Buffer.from(content, 'utf8').toString('base64'),
      branch: 'main',
      ...(sha ? { sha } : {}),
    });
    if (!response.ok) throw new PaintScopeError('rejected');
    const payload = await response.json() as { commit?: { sha?: string } };
    if (!payload.commit?.sha) throw new PaintScopeError('rejected');
    clearCalibrationReadCache('paint_scope');
    return payload.commit.sha;
  }

  private async request(method: 'GET' | 'PUT', path: string, body?: object): Promise<Response> {
    const url = `https://api.github.com/repos/${this.repository}/contents/${path}${method === 'GET' ? '?ref=main' : ''}`;
    const parsed = new URL(url);
    if (parsed.hostname !== 'api.github.com' || !parsed.pathname.includes('/pegazuz-calibration-data/contents/data/annotations/paint-scope/')) {
      throw new PaintScopeError('rejected');
    }
    return this.transport(url, {
      method,
      headers: {
        Authorization: await this.authorization(),
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  }
}
