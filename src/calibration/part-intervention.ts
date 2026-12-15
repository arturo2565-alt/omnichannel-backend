import { createHash } from 'node:crypto';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import { CalibrationGithubApp, readGithubAppConfig, type GithubInstallationGrant } from './calibration-github-app';
import { clearCalibrationReadCache } from './calibration-read-cache';
import type { IntakeDraft, IntakePriceBasis, IntakeReplacementKind, IntakeSeverity, IntakeViability } from './intake-extract';

/**
 * Anotación intervention-v1. La viabilidad es viability-v1 y no alarga severity-v1.
 * El precio de la refacción conserva su procedencia. No reescribe el expediente
 * ni calcula un costo de proveedor.
 */

export const INTERVENTION_SCHEMA_VERSION = '1.0.0';
export const INTERVENTION_CONTRACT_VERSION = 'intervention-v1';
export const VIABILITY_SCALE_VERSION = 'viability-v1';

const SUBJECT_ID = /^(?:AF|RQ)-\d{6}$/;
const WRITE_PATH = /^data\/annotations\/intervention\/(?:visual\/AF-\d{6}|repairs\/RQ-\d{6})\/index\.json$/;
const BLOCKED = [
  'data/cases/', 'data/commercial/', 'data/repairs/quotes/', 'data/repairs/index.json',
  'data/photos/', 'data/evidence/', 'data/probes', 'data/index.json',
];

export class InterventionError extends Error {
  constructor(readonly code: 'invalid' | 'rejected' | 'forbidden') {
    super(code);
    this.name = 'InterventionError';
  }
}

export type InterventionFiles = {
  read(path: string): Promise<{ content: string; sha: string } | null>;
  write(path: string, content: string, sha?: string): Promise<string>;
};

export type InterventionView = {
  contractVersion: typeof INTERVENTION_CONTRACT_VERSION;
  viabilityScale: typeof VIABILITY_SCALE_VERSION;
  zones: Array<{
    part: string;
    viability: IntakeViability;
    originalSeverity: IntakeSeverity | null;
    authorizedTreatment: 'replace' | null;
    provenance: 'human_declaration' | 'insufficient_evidence';
  }>;
  parts: Array<{
    lineId: string;
    part: string;
    kind: IntakeReplacementKind | 'unknown';
    condition: 'new_undamaged' | 'unknown';
    priceBasis: IntakePriceBasis;
    commercialMarkupIncluded: true | null;
    amountMxn: number;
  }>;
};

type StoredZone = {
  annotation_id: string;
  zone: string;
  viability: IntakeViability;
  original_severity: IntakeSeverity | null;
  authorized_treatment: 'replace' | null;
  provenance: 'human_declaration' | 'insufficient_evidence';
  authorization: 'authorized_intake' | null;
  actor_key: string | null;
  current: boolean;
  supersedes: string | null;
};

type StoredPart = {
  annotation_id: string;
  line_id: string;
  zone: string;
  kind: IntakeReplacementKind | 'unknown';
  condition: 'new_undamaged' | 'unknown';
  price_basis: IntakePriceBasis;
  commercial_markup_included: true | null;
  amount_mxn: number;
  provenance: 'human_declaration';
  authorization: 'authorized_intake' | null;
  actor_key: string | null;
  current: boolean;
  supersedes: string | null;
};

export function interventionSubjectPath(subjectId: string): string {
  if (/^AF-\d{6}$/.test(subjectId)) return `data/annotations/intervention/visual/${subjectId}/index.json`;
  if (/^RQ-\d{6}$/.test(subjectId)) return `data/annotations/intervention/repairs/${subjectId}/index.json`;
  throw new InterventionError('invalid');
}

export function assertInterventionWrite(path: string): void {
  const bare = path.split('?')[0];
  if (BLOCKED.some((needle) => bare.includes(needle)) || !WRITE_PATH.test(bare)) throw new InterventionError('rejected');
}

export function interventionReading(draft: IntakeDraft): InterventionView | null {
  const interesting = draft.zones.filter((zone) => (
    zone.viability !== 'unknown'
    || zone.originalSeverity != null
    || draft.lines.some((line) => line.charge === 'replacement_part' && fold(line.part) === fold(zone.part))
  ));
  if (interesting.length === 0) return null;
  const zones = interesting.map((zone) => ({
    part: zone.part,
    viability: zone.viability,
    originalSeverity: zone.originalSeverity,
    authorizedTreatment: zone.authorizedTreatment,
    provenance: zone.viability !== 'unknown' || zone.originalSeverity != null
      ? 'human_declaration' as const
      : 'insufficient_evidence' as const,
  }));
  const parts = draft.lines.flatMap((line, index) => {
    if (line.charge !== 'replacement_part') return [];
    return [{
      lineId: `L${String(index + 1).padStart(2, '0')}`,
      part: line.part,
      kind: line.replacementKind ?? 'unknown' as const,
      condition: line.replacementCondition ?? 'unknown' as const,
      priceBasis: line.priceBasis,
      commercialMarkupIncluded: line.commercialMarkupIncluded,
      amountMxn: line.priceMxn,
    }];
  });
  return {
    contractVersion: INTERVENTION_CONTRACT_VERSION,
    viabilityScale: VIABILITY_SCALE_VERSION,
    zones,
    parts,
  };
}

export async function importPartIntervention(
  files: InterventionFiles,
  subjectId: string,
  draft: IntakeDraft,
  user: AuthenticatedUser,
): Promise<{ status: 'recorded' | 'already_recorded' | 'not_applicable' }> {
  if (user.role !== 'owner') throw new InterventionError('forbidden');
  if (!SUBJECT_ID.test(subjectId)) throw new InterventionError('invalid');
  const reading = interventionReading(draft);
  if (!reading) return { status: 'not_applicable' };
  const path = interventionSubjectPath(subjectId);
  assertInterventionWrite(path);
  const existing = await files.read(path);
  const parsed = existing ? parseDocument(existing.content, subjectId) : emptyDocument(subjectId);
  if (sameReading(parsed, reading)) return { status: 'already_recorded' };
  const actor = actorKey(user.userId);
  const zoneIds = parsed.zones.map((item) => item.annotation_id);
  const partIds = parsed.parts.map((item) => item.annotation_id);
  for (const zone of parsed.zones) {
    if (reading.zones.some((item) => fold(item.part) === zone.zone)) zone.current = false;
  }
  for (const part of parsed.parts) {
    if (reading.parts.some((item) => item.lineId === part.line_id)) part.current = false;
  }
  for (const zone of reading.zones) {
    const previous = [...parsed.zones].reverse().find((item) => item.zone === fold(zone.part));
    parsed.zones.push({
      annotation_id: nextId('IV', zoneIds),
      zone: fold(zone.part),
      viability: zone.viability,
      original_severity: zone.originalSeverity,
      authorized_treatment: zone.authorizedTreatment,
      provenance: zone.provenance,
      authorization: zone.provenance === 'human_declaration' ? 'authorized_intake' : null,
      actor_key: zone.provenance === 'human_declaration' ? actor : null,
      current: true,
      supersedes: previous?.annotation_id ?? null,
    });
    zoneIds.push(parsed.zones[parsed.zones.length - 1].annotation_id);
  }
  for (const part of reading.parts) {
    const previous = [...parsed.parts].reverse().find((item) => item.line_id === part.lineId);
    parsed.parts.push({
      annotation_id: nextId('IR', partIds),
      line_id: part.lineId,
      zone: fold(part.part),
      kind: part.kind,
      condition: part.condition,
      price_basis: part.priceBasis,
      commercial_markup_included: part.commercialMarkupIncluded,
      amount_mxn: part.amountMxn,
      provenance: 'human_declaration',
      authorization: 'authorized_intake',
      actor_key: actor,
      current: true,
      supersedes: previous?.annotation_id ?? null,
    });
    partIds.push(parsed.parts[parsed.parts.length - 1].annotation_id);
  }
  const content = canonical(parsed);
  if (content.includes('http://') || content.includes('https://') || content.includes('@')) throw new InterventionError('rejected');
  await files.write(path, content, existing?.sha);
  return { status: 'recorded' };
}

export function presentPartIntervention(content: string, subjectId: string): InterventionView | null {
  try {
    const parsed = parseDocument(content, subjectId);
    const zones = parsed.zones.filter((item) => item.current).map((item) => ({
      part: item.zone,
      viability: item.viability,
      originalSeverity: item.original_severity,
      authorizedTreatment: item.authorized_treatment,
      provenance: item.provenance,
    }));
    const parts = parsed.parts.filter((item) => item.current).map((item) => ({
      lineId: item.line_id,
      part: item.zone,
      kind: item.kind,
      condition: item.condition,
      priceBasis: item.price_basis,
      commercialMarkupIncluded: item.commercial_markup_included,
      amountMxn: item.amount_mxn,
    }));
    if (zones.length === 0 && parts.length === 0) return null;
    return {
      contractVersion: INTERVENTION_CONTRACT_VERSION,
      viabilityScale: VIABILITY_SCALE_VERSION,
      zones,
      parts,
    };
  } catch {
    return null;
  }
}

export function interventionWriteGrantAllowed(grant: GithubInstallationGrant | null): boolean {
  if (!grant || grant.repositorySelection !== 'selected') return false;
  if (grant.permissions.contents !== 'write') return false;
  const metadata = grant.permissions.metadata;
  if (metadata != null && metadata !== 'read') return false;
  return Object.keys(grant.permissions).every((key) => key === 'contents' || key === 'metadata');
}

export function openInterventionFiles(env: NodeJS.ProcessEnv, transport: typeof fetch): InterventionFiles {
  const config = readGithubAppConfig(env);
  if (!config) throw new InterventionError('rejected');
  const app = new CalibrationGithubApp(config, transport);
  return new InterventionGithub(transport, async () => {
    const token = await app.authorization();
    if (!interventionWriteGrantAllowed(app.installationGrant()) || !token.startsWith('ghs_')) {
      throw new InterventionError('rejected');
    }
    return `Bearer ${token}`;
  });
}

class InterventionGithub implements InterventionFiles {
  constructor(
    private readonly transport: typeof fetch,
    private readonly authorization: () => Promise<string>,
    private readonly repository = 'arturo2565-alt/pegazuz-calibration-data',
  ) {}

  async read(path: string): Promise<{ content: string; sha: string } | null> {
    assertInterventionWrite(path);
    const response = await this.request('GET', path);
    if (response.status === 404) return null;
    if (!response.ok) throw new InterventionError('rejected');
    const payload = await response.json() as { content?: unknown; sha?: unknown };
    if (typeof payload.content !== 'string' || typeof payload.sha !== 'string') throw new InterventionError('rejected');
    return { sha: payload.sha, content: Buffer.from(payload.content.replace(/\s/g, ''), 'base64').toString('utf8') };
  }

  async write(path: string, content: string, sha?: string): Promise<string> {
    assertInterventionWrite(path);
    if (content.includes('https://') || content.includes('http://') || content.includes('@')) throw new InterventionError('rejected');
    const response = await this.request('PUT', path, {
      message: `intervention: ${path.split('/').slice(-2).join('/')}`,
      content: Buffer.from(content, 'utf8').toString('base64'),
      branch: 'main',
      ...(sha ? { sha } : {}),
    });
    if (!response.ok) throw new InterventionError('rejected');
    const payload = await response.json() as { commit?: { sha?: string } };
    if (!payload.commit?.sha) throw new InterventionError('rejected');
    clearCalibrationReadCache('intervention');
    return payload.commit.sha;
  }

  private async request(method: 'GET' | 'PUT', path: string, body?: object): Promise<Response> {
    const url = `https://api.github.com/repos/${this.repository}/contents/${path}${method === 'GET' ? '?ref=main' : ''}`;
    const parsed = new URL(url);
    if (parsed.hostname !== 'api.github.com' || !parsed.pathname.includes('/pegazuz-calibration-data/contents/data/annotations/intervention/')) {
      throw new InterventionError('rejected');
    }
    return this.transport(url, {
      method,
      headers: {
        Authorization: await this.authorization(),
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }
}

type Document = {
  schema_version: typeof INTERVENTION_SCHEMA_VERSION;
  contract_version: typeof INTERVENTION_CONTRACT_VERSION;
  viability_scale: typeof VIABILITY_SCALE_VERSION;
  subject_id: string;
  zones: StoredZone[];
  parts: StoredPart[];
};

function emptyDocument(subjectId: string): Document {
  return {
    schema_version: INTERVENTION_SCHEMA_VERSION,
    contract_version: INTERVENTION_CONTRACT_VERSION,
    viability_scale: VIABILITY_SCALE_VERSION,
    subject_id: subjectId,
    zones: [],
    parts: [],
  };
}

function parseDocument(content: string, subjectId: string): Document {
  const parsed = JSON.parse(content) as Partial<Document>;
  if (parsed.schema_version !== INTERVENTION_SCHEMA_VERSION || parsed.contract_version !== INTERVENTION_CONTRACT_VERSION) {
    throw new InterventionError('invalid');
  }
  if (parsed.viability_scale !== VIABILITY_SCALE_VERSION || parsed.subject_id !== subjectId) throw new InterventionError('invalid');
  if (!Array.isArray(parsed.zones) || !Array.isArray(parsed.parts)) throw new InterventionError('invalid');
  return parsed as Document;
}

function sameReading(document: Document, reading: InterventionView): boolean {
  const zones = document.zones.filter((item) => item.current);
  const parts = document.parts.filter((item) => item.current);
  if (zones.length !== reading.zones.length || parts.length !== reading.parts.length) return false;
  return reading.zones.every((zone) => zones.some((item) => (
    item.zone === fold(zone.part)
    && item.viability === zone.viability
    && item.original_severity === zone.originalSeverity
    && item.authorized_treatment === zone.authorizedTreatment
    && item.provenance === zone.provenance
  ))) && reading.parts.every((part) => parts.some((item) => (
    item.line_id === part.lineId
    && item.kind === part.kind
    && item.condition === part.condition
    && item.price_basis === part.priceBasis
    && item.commercial_markup_included === part.commercialMarkupIncluded
    && item.amount_mxn === part.amountMxn
  )));
}

function nextId(prefix: 'IV' | 'IR', used: string[]): string {
  const values = used.map((id) => Number(id.slice(3))).filter((value) => Number.isInteger(value));
  const next = (values.length ? Math.max(...values) : 0) + 1;
  if (next > 999999) throw new InterventionError('invalid');
  return `${prefix}-${String(next).padStart(6, '0')}`;
}

function actorKey(userId: string): string {
  if (!/^[A-Za-z0-9-]{1,80}$/.test(userId)) throw new InterventionError('rejected');
  return createHash('sha256').update(`intervention-owner\0${userId}`).digest('hex');
}

function canonical(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function fold(value: string): string {
  return value.trim().toLocaleLowerCase('es-MX').replace(/\s+/g, ' ').normalize('NFD').replace(/\p{M}/gu, '');
}
