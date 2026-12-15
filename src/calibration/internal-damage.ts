import { createHash } from 'node:crypto';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import { calibrationQueryAccess } from './calibration-access';
import { clearCalibrationReadCache } from './calibration-read-cache';

/**
 * Advertencia internal-damage-v1. No es un daño confirmado.
 * No reescribe el expediente, el precio, la severidad ni la viabilidad.
 * Sin declaración ni selección humana el estado es «No especificado».
 */

export const INTERNAL_DAMAGE_SCHEMA_VERSION = '1.0.0';
export const INTERNAL_DAMAGE_CONTRACT = 'internal-damage-v1';
const PHRASE = /posibles?\s+danos?\s+internos?/;
const SUBJECT_ID = /^(?:AF|RQ)-\d{6}$/;
const LINE_ID = /^L\d{2}$/;
const PART_TEXT = /^[\p{L}\p{N}][\p{L}\p{N} .'-]{0,80}$/u;
const SHA256 = /^[a-f0-9]{64}$/;
const WRITE_PATH = /^data\/annotations\/internal-damage\/(?:visual\/AF-\d{6}|repairs\/RQ-\d{6})\/index\.json$/;
const READ_PATH = /^data\/(?:cases\/AF-\d{6}|repairs\/quotes\/RQ-\d{6})\.json$/;
const CLIENT_AUTHORITY = [
  'validated', 'operatorRole', 'operator_role', 'humanValidated', 'email', 'name', 'role',
  'price', 'price_mxn', 'priceMxn', 'severity', 'viability', 'confirmed', 'confirmedDamage',
];

export class InternalDamageError extends Error {
  constructor(readonly code: 'invalid' | 'missing' | 'conflict' | 'rejected' | 'forbidden' | 'unauthorized' | 'hidden') {
    super(code);
    this.name = 'InternalDamageError';
  }
}

export type InternalDamageFiles = {
  read(path: string): Promise<{ content: string; sha: string } | null>;
  write(path: string, content: string, sha?: string): Promise<string>;
};

export type InternalDamageScope = 'vehicle' | 'part';
export type InternalDamageProvenance = 'human_declaration' | 'authenticated_owner';

export type InternalDamageFinding = {
  scope: InternalDamageScope;
  part: string | null;
  provenance: 'human_declaration';
};

export type InternalDamageItem = {
  scope: InternalDamageScope;
  part: string | null;
  lineId: string | null;
  registered: boolean;
  provenance: InternalDamageProvenance;
  authorization: 'authorized_intake' | 'authenticated_owner';
};

export type InternalDamageView = {
  contractVersion: typeof INTERNAL_DAMAGE_CONTRACT;
  state: 'unspecified' | 'registered';
  label: 'No especificado' | 'Posibles daños internos';
  warning: boolean;
  confirmedDamage: false;
  items: Array<{
    scope: InternalDamageScope;
    part: string | null;
    lineId: string | null;
    provenance: InternalDamageProvenance;
    authorization: 'authorized_intake' | 'authenticated_owner';
  }>;
};

type StoredItem = {
  annotation_id: string;
  scope: InternalDamageScope;
  part: string | null;
  line_id: string | null;
  registered: boolean;
  provenance: InternalDamageProvenance;
  status: 'validated';
  authorization: 'authorized_intake' | 'authenticated_owner';
  actor_key: string;
  current: boolean;
  supersedes: string | null;
};

export function detectInternalDamage(text: string, parts: readonly string[] = []): InternalDamageFinding[] {
  const known = parts
    .map((part) => ({ part: part.trim(), folded: fold(part) }))
    .filter((item) => item.part.length > 0 && item.folded.length >= 4)
    .sort((left, right) => right.folded.length - left.folded.length);
  const findings: InternalDamageFinding[] = [];
  for (const clause of text.split(/\n+|(?<=\.)\s+/)) {
    const folded = fold(clause);
    if (!PHRASE.test(folded)) continue;
    const mentioned: string[] = [];
    for (const item of known) {
      if (!folded.includes(item.folded)) continue;
      if (mentioned.some((kept) => fold(kept).includes(item.folded))) continue;
      mentioned.push(item.part);
    }
    if (mentioned.length === 0) {
      findings.push({ scope: 'vehicle', part: null, provenance: 'human_declaration' });
    } else {
      for (const part of mentioned) findings.push({ scope: 'part', part, provenance: 'human_declaration' });
    }
  }
  const seen = new Set<string>();
  return findings.filter((item) => {
    const key = `${item.scope}\0${fold(item.part ?? '')}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function unspecifiedInternalDamage(): InternalDamageView {
  return {
    contractVersion: INTERNAL_DAMAGE_CONTRACT,
    state: 'unspecified',
    label: 'No especificado',
    warning: false,
    confirmedDamage: false,
    items: [],
  };
}

export function presentInternalDamage(content: string | null, subjectId: string): InternalDamageView {
  if (!content) return unspecifiedInternalDamage();
  if (!SUBJECT_ID.test(subjectId)) return unspecifiedInternalDamage();
  let parsed: { subject_id?: unknown; items?: unknown };
  try {
    parsed = JSON.parse(content) as { subject_id?: unknown; items?: unknown };
  } catch {
    return unspecifiedInternalDamage();
  }
  if (parsed.subject_id !== subjectId || !Array.isArray(parsed.items)) return unspecifiedInternalDamage();
  const items = parsed.items.flatMap((item) => {
    const note = item as StoredItem;
    if (!note || note.current !== true || note.status !== 'validated' || note.registered !== true) return [];
    if (note.scope !== 'vehicle' && note.scope !== 'part') return [];
    if (note.provenance !== 'human_declaration' && note.provenance !== 'authenticated_owner') return [];
    if (note.authorization !== 'authorized_intake' && note.authorization !== 'authenticated_owner') return [];
    return [{
      scope: note.scope,
      part: note.scope === 'part' && typeof note.part === 'string' ? note.part : null,
      lineId: typeof note.line_id === 'string' ? note.line_id : null,
      provenance: note.provenance,
      authorization: note.authorization,
    }];
  });
  if (items.length === 0) return unspecifiedInternalDamage();
  return {
    contractVersion: INTERNAL_DAMAGE_CONTRACT,
    state: 'registered',
    label: 'Posibles daños internos',
    warning: true,
    confirmedDamage: false,
    items,
  };
}

export function internalDamageSubjectPath(subjectId: string): string {
  if (subjectId.startsWith('AF-')) return `data/annotations/internal-damage/visual/${subjectId}/index.json`;
  if (subjectId.startsWith('RQ-')) return `data/annotations/internal-damage/repairs/${subjectId}/index.json`;
  throw new InternalDamageError('invalid');
}

export function assertInternalDamageWrite(path: string): void {
  if (!WRITE_PATH.test(path.split('?')[0])) throw new InternalDamageError('rejected');
}

export function intakeInternalDamageItems(
  findings: readonly InternalDamageFinding[],
  registered: boolean,
  lines: readonly { part: string }[],
): InternalDamageItem[] {
  if (!registered && findings.length === 0) return [];
  if (registered && findings.length === 0) {
    return [{
      scope: 'vehicle',
      part: null,
      lineId: null,
      registered: true,
      provenance: 'authenticated_owner',
      authorization: 'authorized_intake',
    }];
  }
  return findings.map((finding) => ({
    scope: finding.scope,
    part: finding.part,
    lineId: finding.scope === 'part' ? lineIdFor(lines, finding.part) : null,
    registered,
    provenance: 'human_declaration',
    authorization: 'authorized_intake',
  }));
}

export async function correctInternalDamage(
  files: InternalDamageFiles,
  env: NodeJS.ProcessEnv,
  user: AuthenticatedUser | undefined,
  request: { subjectId: string; warningReviewed: true; registered: boolean },
): Promise<{ status: 'recorded' | 'already_recorded' | 'unspecified'; annotationIds: string[] }> {
  if (request.warningReviewed !== true || !SUBJECT_ID.test(request.subjectId)) throw new InternalDamageError('invalid');
  const path = internalDamageSubjectPath(request.subjectId);
  const currentFile = await files.read(path);
  const current = currentFile ? parseStored(currentFile.content, request.subjectId).filter((item) => item.current) : [];
  const items: InternalDamageItem[] = request.registered
    ? (current.length === 0
      ? [{ scope: 'vehicle', part: null, lineId: null, registered: true, provenance: 'authenticated_owner', authorization: 'authenticated_owner' }]
      : current.map((item) => ({
        scope: item.scope,
        part: item.part,
        lineId: item.line_id,
        registered: true,
        provenance: item.provenance,
        authorization: 'authenticated_owner',
      })))
    : current.map((item) => ({
      scope: item.scope,
      part: item.part,
      lineId: item.line_id,
      registered: false,
      provenance: item.provenance,
      authorization: 'authenticated_owner',
    }));
  return recordInternalDamageReview(files, env, user, {
    subjectId: request.subjectId,
    warningReviewed: true,
    items,
  });
}

export async function recordInternalDamageReview(
  files: InternalDamageFiles,
  env: NodeJS.ProcessEnv,
  user: AuthenticatedUser | undefined,
  request: {
    subjectId: string;
    warningReviewed: true;
    items: InternalDamageItem[];
  },
): Promise<{ status: 'recorded' | 'already_recorded' | 'unspecified'; annotationIds: string[] }> {
  const access = calibrationQueryAccess(env, user);
  if (access === 'hidden') throw new InternalDamageError('hidden');
  if (!user) throw new InternalDamageError('unauthorized');
  if (access !== 'open' || user.role !== 'owner') throw new InternalDamageError('forbidden');
  if (request.warningReviewed !== true || !SUBJECT_ID.test(request.subjectId)) throw new InternalDamageError('invalid');
  const items = normalizeItems(request.items);
  const casePath = request.subjectId.startsWith('AF-')
    ? `data/cases/${request.subjectId}.json`
    : `data/repairs/quotes/${request.subjectId}.json`;
  const caseFile = await files.read(casePath);
  if (!caseFile) throw new InternalDamageError('missing');
  if (items.length === 0) return { status: 'unspecified', annotationIds: [] };
  const path = internalDamageSubjectPath(request.subjectId);
  const currentFile = await files.read(path);
  const previous = currentFile ? parseStored(currentFile.content, request.subjectId) : [];
  const current = previous.filter((item) => item.current);
  if (sameReview(current, items)) {
    return { status: 'already_recorded', annotationIds: current.map((item) => item.annotation_id) };
  }
  const actor = actorKey(user.userId);
  const nextId = nextAnnotationId(previous);
  const stored: StoredItem[] = items.map((item, index) => ({
    annotation_id: `ID-${String(nextId + index).padStart(6, '0')}`,
    scope: item.scope,
    part: item.part,
    line_id: item.lineId,
    registered: item.registered,
    provenance: item.provenance,
    status: 'validated',
    authorization: item.authorization,
    actor_key: actor,
    current: true,
    supersedes: current[0]?.annotation_id ?? null,
  }));
  const retired = previous.map((item) => ({ ...item, current: false }));
  const body = canonical({
    schema_version: INTERNAL_DAMAGE_SCHEMA_VERSION,
    contract_version: INTERNAL_DAMAGE_CONTRACT,
    subject_id: request.subjectId,
    items: [...retired, ...stored],
  });
  await files.write(path, body, currentFile?.sha);
  if ((await files.read(casePath))?.content !== caseFile.content) throw new InternalDamageError('conflict');
  return { status: 'recorded', annotationIds: stored.map((item) => item.annotation_id) };
}

function normalizeItems(items: InternalDamageItem[]): InternalDamageItem[] {
  if (!Array.isArray(items) || items.length > 12) throw new InternalDamageError('invalid');
  const seen = new Set<string>();
  return items.map((item) => {
    if (!item || (item.scope !== 'vehicle' && item.scope !== 'part') || typeof item.registered !== 'boolean') {
      throw new InternalDamageError('invalid');
    }
    if (item.provenance !== 'human_declaration' && item.provenance !== 'authenticated_owner') throw new InternalDamageError('rejected');
    if (item.authorization !== 'authorized_intake' && item.authorization !== 'authenticated_owner') throw new InternalDamageError('rejected');
    const part = item.scope === 'part' ? item.part?.trim() ?? '' : null;
    if (item.scope === 'part' && (!part || !PART_TEXT.test(part))) throw new InternalDamageError('invalid');
    if (item.lineId != null && !LINE_ID.test(item.lineId)) throw new InternalDamageError('invalid');
    const key = `${item.scope}\0${fold(part ?? '')}`;
    if (seen.has(key)) throw new InternalDamageError('invalid');
    seen.add(key);
    return {
      scope: item.scope,
      part: item.scope === 'part' ? part : null,
      lineId: item.lineId ?? null,
      registered: item.registered,
      provenance: item.provenance,
      authorization: item.authorization,
    };
  });
}

function sameReview(current: StoredItem[], items: InternalDamageItem[]): boolean {
  if (current.length !== items.length) return false;
  return items.every((item) => current.some((stored) => (
    stored.scope === item.scope
    && fold(stored.part ?? '') === fold(item.part ?? '')
    && stored.line_id === item.lineId
    && stored.registered === item.registered
    && stored.provenance === item.provenance
    && stored.authorization === item.authorization
  )));
}

function parseStored(content: string, subjectId: string): StoredItem[] {
  const parsed = JSON.parse(content) as { subject_id?: unknown; items?: unknown };
  if (parsed.subject_id !== subjectId || !Array.isArray(parsed.items)) throw new InternalDamageError('conflict');
  return parsed.items.flatMap((item) => {
    const note = item as StoredItem;
    return note && typeof note.annotation_id === 'string' ? [note] : [];
  });
}

function lineIdFor(lines: readonly { part: string }[], part: string | null): string | null {
  if (!part) return null;
  const index = lines.findIndex((line) => fold(line.part) === fold(part));
  if (index < 0) return null;
  return `L${String(index + 1).padStart(2, '0')}`;
}

function nextAnnotationId(items: StoredItem[]): number {
  const highest = items.reduce((max, item) => {
    const value = Number(item.annotation_id.slice(3));
    return Number.isInteger(value) ? Math.max(max, value) : max;
  }, 0);
  return highest + 1;
}

function actorKey(userId: string): string {
  if (!/^[A-Za-z0-9-]{1,80}$/.test(userId)) throw new InternalDamageError('rejected');
  const key = createHash('sha256').update(`internal-damage-owner\0${userId}`).digest('hex');
  if (!SHA256.test(key)) throw new InternalDamageError('rejected');
  return key;
}

function fold(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

function canonical(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function rejectInternalDamageClientFields(record: Record<string, unknown>, allowed: Set<string>): void {
  if (CLIENT_AUTHORITY.some((key) => Object.prototype.hasOwnProperty.call(record, key))) throw new InternalDamageError('rejected');
  if (Object.keys(record).some((key) => !allowed.has(key))) throw new InternalDamageError('rejected');
}

export class InternalDamageGithub implements InternalDamageFiles {
  constructor(
    private readonly transport: typeof fetch,
    private readonly authorization: () => Promise<string>,
    private readonly repository = 'arturo2565-alt/pegazuz-calibration-data',
  ) {}

  async read(path: string): Promise<{ content: string; sha: string } | null> {
    const bare = path.split('?')[0];
    if (!WRITE_PATH.test(bare) && !READ_PATH.test(bare)) throw new InternalDamageError('rejected');
    const response = await this.request('GET', bare);
    if (response.status === 404) return null;
    if (!response.ok) throw new InternalDamageError('rejected');
    const payload = await response.json() as { content?: unknown; sha?: unknown };
    if (typeof payload.content !== 'string' || typeof payload.sha !== 'string') throw new InternalDamageError('rejected');
    return { sha: payload.sha, content: Buffer.from(payload.content.replace(/\s/g, ''), 'base64').toString('utf8') };
  }

  async write(path: string, content: string, sha?: string): Promise<string> {
    assertInternalDamageWrite(path);
    if (content.includes('https://') || content.includes('http://') || content.includes('@')) throw new InternalDamageError('rejected');
    const response = await this.request('PUT', path, {
      message: `internal-damage: ${path.split('/').slice(-2).join('/')}`,
      content: Buffer.from(content, 'utf8').toString('base64'),
      branch: 'main',
      ...(sha ? { sha } : {}),
    });
    if (!response.ok) throw new InternalDamageError('rejected');
    const payload = await response.json() as { commit?: { sha?: string } };
    if (!payload.commit?.sha) throw new InternalDamageError('rejected');
    clearCalibrationReadCache('internal_damage');
    return payload.commit.sha;
  }

  private async request(method: 'GET' | 'PUT', path: string, body?: object): Promise<Response> {
    const url = `https://api.github.com/repos/${this.repository}/contents/${path}${method === 'GET' ? '?ref=main' : ''}`;
    const parsed = new URL(url);
    if (parsed.hostname !== 'api.github.com' || !parsed.pathname.includes('/pegazuz-calibration-data/contents/data/')) {
      throw new InternalDamageError('rejected');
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
