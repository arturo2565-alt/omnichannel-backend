import { createHash } from 'node:crypto';
import { recallSemanticInterpretation, rememberSemanticInterpretation, semanticModelInput, semanticUsage } from '../intake-semantic';
import type { SqlRunner } from '../relational/calibration-relational';
import { assertV2ReadTarget } from './calibration-v2-read';
import {
  archiveV2Photo,
  assertV2Subject,
  commitV2Case,
  prepareV2Intake,
  V2_SYNTHETIC_FLOOR,
  type V2PhotoStore,
  type V2Preparation,
} from './calibration-v2';

/**
 * Flujo sintético Texto → propuesta → verificación → registro.
 * La escritura humana permanece cerrada. El modelo no recibe fotografías.
 */

export type V2Corrections = {
  make?: string;
  model?: string;
  year?: number;
};

export type V2IngestDraft = {
  preparation: V2Preparation;
  modelInput: string;
  modelMs: number | null;
  modelStatus: 'absent' | 'ok' | 'failed';
  registerable: boolean;
};

export function assertV2HumanWriteClosed(env: NodeJS.ProcessEnv): void {
  if (String(env.CALIBRATION_V2_HUMAN_WRITE ?? '').trim().toLowerCase() === 'yes') {
    throw new Error('humana');
  }
}

export function assertV2SyntheticTarget(env: NodeJS.ProcessEnv, databaseUrl: string): void {
  assertV2HumanWriteClosed(env);
  assertV2ReadTarget(env, databaseUrl);
}

export function assertV2SyntheticSql(sql: string): void {
  const text = sql.replace(/\s+/g, ' ').trim();
  if (text.includes(';')) throw new Error('heritage');
  if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(text)) return;
  if (/^SELECT pg_advisory_xact_lock\(/i.test(text)) return;
  if (!/\bcalibration_v2\./i.test(text)) throw new Error('heritage');
  if (/\b(drop|truncate|alter|grant|revoke|delete)\b/i.test(text)) throw new Error('heritage');
  if (/\b(public|crm|auth)\./i.test(text)) throw new Error('heritage');
}

export function syntheticV2Key(subjectId: string, requiredPhotos = 0): string {
  return `synthetic:v2k:${subjectId.toLowerCase()}:p${requiredPhotos}`;
}

function subjectFloor(subjectId: string): number {
  const match = /^(AF|RQ|CQ)-(\d{6})$/.exec(subjectId);
  if (!match) throw new Error('invalid');
  const number = Number(match[2]);
  if (!Number.isInteger(number) || number < V2_SYNTHETIC_FLOOR) throw new Error('heritage');
  return number;
}

function citedPhrase(text: string, value: string): boolean {
  const phrase = value.trim();
  if (phrase.length < 2 || phrase.length > 40) return false;
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?=$|[^\\p{L}\\p{N}])`, 'iu').test(text);
}

export function applyCitedCorrections(text: string, preparation: V2Preparation, corrections?: V2Corrections): V2Preparation {
  if (!corrections) return preparation;
  const next = { ...preparation };
  if (corrections.make != null) {
    const make = corrections.make.trim();
    if (!citedPhrase(text, make)) throw new Error('pendiente');
    next.make = make;
  }
  if (corrections.model != null) {
    const model = corrections.model.trim();
    if (!citedPhrase(text, model)) throw new Error('pendiente');
    next.model = model;
  }
  if (corrections.year != null) {
    if (!Number.isInteger(corrections.year) || corrections.year < 1950 || corrections.year > 2035) throw new Error('pendiente');
    if (!citedPhrase(text, String(corrections.year))) throw new Error('pendiente');
    next.year = corrections.year;
  }
  return next;
}

export async function draftV2Ingest(input: {
  text: string;
  photoCount?: number;
  interpret?: (text: string) => Promise<unknown>;
}): Promise<V2IngestDraft> {
  const modelInput = semanticModelInput(input.text);
  const cacheKey = createHash('sha256').update(`v2k\n${modelInput}`).digest('hex');
  let proposal: unknown = null;
  let modelMs: number | null = null;
  let modelStatus: V2IngestDraft['modelStatus'] = 'absent';
  const cached = input.interpret ? recallSemanticInterpretation(cacheKey) : null;
  if (cached) {
    proposal = cached;
    modelMs = semanticUsage(cached).latencyMs;
    modelStatus = 'ok';
  } else if (input.interpret) {
    const started = performance.now();
    try {
      const received = await input.interpret(modelInput);
      proposal = received;
      rememberSemanticInterpretation(cacheKey, received);
      const usage = semanticUsage(received);
      modelMs = usage.latencyMs ?? Math.round(performance.now() - started);
      modelStatus = 'ok';
    } catch {
      proposal = null;
      modelMs = Math.round(performance.now() - started);
      modelStatus = 'failed';
    }
  }
  const preparation = prepareV2Intake(input.text, proposal, input.photoCount ?? 0);
  return {
    preparation,
    modelInput,
    modelMs,
    modelStatus,
    registerable: preparation.disposition === 'listo_para_revision' && preparation.modelAuthority === false,
  };
}

export async function registerSyntheticV2Case(db: SqlRunner, env: NodeJS.ProcessEnv, input: {
  subjectId: string;
  text: string;
  photoCount?: number;
  reviewToken: string;
  corrections?: V2Corrections;
  acceptedFields?: readonly string[];
  recordedAt: string;
  heritageIds?: readonly string[];
  interpret?: (text: string) => Promise<unknown>;
}): Promise<{ status: 'created' | 'reused'; subjectId: string; version: number; sqlOps: number }> {
  assertV2HumanWriteClosed(env);
  const subjectId = input.subjectId.trim().toUpperCase();
  subjectFloor(subjectId);
  const draft = await draftV2Ingest({ text: input.text, photoCount: input.photoCount, interpret: input.interpret });
  const sourceCaseKey = syntheticV2Key(subjectId, draft.preparation.requiredPhotos);
  assertV2Subject(subjectId, 'synthetic', sourceCaseKey, input.heritageIds ?? []);
  if (!draft.registerable) throw new Error('pendiente');
  const preparation = applyCitedCorrections(input.text, draft.preparation, input.corrections);
  if (preparation.reviewToken !== input.reviewToken) throw new Error('revision');
  return commitV2Case(db, {
    subjectId,
    sourceCaseKey,
    text: input.text,
    preparation,
    reviewToken: input.reviewToken,
    humanConfirmed: true,
    provenance: 'synthetic',
    heritageIds: input.heritageIds,
    acceptedFields: input.acceptedFields,
    recordedAt: input.recordedAt,
  });
}

export async function archiveSyntheticV2Photo(db: SqlRunner, env: NodeJS.ProcessEnv, gateway: V2PhotoStore, input: {
  subjectId: string;
  photoId: string;
  bytes: Buffer;
}): Promise<{ storageStatus: 'verified' | 'failed'; sha256: string; archiveStatus: string }> {
  assertV2HumanWriteClosed(env);
  subjectFloor(input.subjectId.trim().toUpperCase());
  return archiveV2Photo(db, gateway, { ...input, subjectId: input.subjectId.trim().toUpperCase() });
}
