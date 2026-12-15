import { lstatSync, readFileSync, realpathSync, type Stats } from 'node:fs';
import { isAbsolute, join, dirname, relative, sep } from 'node:path';
import { CalibrationValidationError, validateHumanQuote, type ValidatedHumanQuote } from './calibration-case';
import {
  CalibrationCloudinaryArchive,
  cloudinaryCredentials,
  createCloudinaryGateway,
} from './calibration-cloudinary-archive';
import { calibrationDiagnosticTarget } from './calibration-diagnose';
import {
  CalibrationEngine,
  calibrationObservationFingerprint,
  type CalibrationPhotoStore,
  type CalibrationPhotoStoreFailure,
  type CalibrationRecordWriter,
  type ExpectedCalibrationPhoto,
} from './calibration-engine';
import {
  CALIBRATION_GITHUB_REPOSITORY,
  CalibrationCredentialError,
  CalibrationGithubApp,
  readGithubAppConfig,
  type GithubInstallationGrant,
} from './calibration-github-app';
import {
  CalibrationConflictError,
  CalibrationGithubWriter,
  CalibrationWriteError,
} from './calibration-github-writer';
import { imageContainsPersonalMetadata, validateCalibrationImage } from './calibration-image-archive.service';
import { SeverityError, severityAnnotationPathAllowed, type SeverityFiles } from './severity-annotation';
import { colorAnnotationPathAllowed, type ColorFiles } from './color-annotation';
import { applyQuoteAuthority } from './quote-authority';
import { applySeverityImport, openImportedSeverityFiles, readSeverityRequests, type SeverityImportReport, type SeverityRequest } from './severity-import';
import { inferBodyColor } from './body-color';
import { applyColorImport, openImportedColorFiles, pendingColor, visualColorReading, type ColorImportReport } from './color-import';
import type { ColorReading } from './color-annotation';

const TOKEN_URL = /^https:\/\/api\.github\.com\/app\/installations\/\d{1,12}\/access_tokens$/;
const REPOSITORIES_URL = 'https://api.github.com/installation/repositories?per_page=100';
const PROTECTED_CASE_ID = 'AF-000001';
/** Historical cases. New archived cases stay immutable without being added here. */
const HISTORICAL_CASE_IDS = new Set(['AF-000001', 'AF-000002', 'AF-000003']);
const RESERVED_SOURCE_KEYS = new Set(['probe-cal-009d-001', 'probe-cal-010-001']);
const FORBIDDEN_TEXT = ['cal008-probe', 'cal010-probe', 'data/probes', 'AF-900000', 'AF-900001'];
const MAX_QUOTE_BYTES = 64 * 1024;
const IMPORT_MAX_PHOTOS = 30;
const IMPORT_MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const IMPORT_MAX_TOTAL_BYTES = 80 * 1024 * 1024;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const PHONE = /\d{10,}/;
const PLATE = /\b[A-Z]{3}-?\d{3,4}(?:-?[A-Z])?\b/;
const FORBIDDEN_KEYS = new Set([
  'contact', 'customer', 'customername', 'email', 'name', 'nombre', 'phone', 'placa', 'plate', 'telefono', 'vin',
]);

export type ImportCategory =
  | 'wrong_target'
  | 'flags'
  | 'missing'
  | 'incomplete'
  | 'forbidden'
  | 'rejected'
  | 'scope'
  | 'conflict'
  | 'partial'
  | 'real_index'
  | 'invalid';

export type ImportReport = {
  service: 'calibration-import';
  result: 'ok' | 'error';
  category?: ImportCategory;
  status?: 'created' | 'already_exists' | 'reconciled' | 'partial';
  caseId?: string;
  sourceKey?: string;
  photoRefs?: string[];
  duplicateImages?: number;
  contentMatch?: boolean;
  manifestMatch?: boolean;
  photoArchiveStatus?: 'not_provided' | 'pending_private_archive' | 'archived_private';
  realCaseCountBefore?: number;
  realCaseCountAfter?: number;
  protectedCaseUnchanged?: boolean;
  storageFailure?: CalibrationPhotoStoreFailure;
  /** Operator folder. A WhatsApp download is not treated as a camera original. */
  provenance?: 'operator_local_folder';
  cameraOriginal?: false;
  severity?: SeverityImportReport;
  color?: ColorImportReport;
  enriched?: boolean;
  /** Fotografías retenidas fuera del archivo. La cotización sí quedó registrada. */
  privacy?: {
    state: 'pending';
    withheld: number;
    anonymizedCopy: 'offered';
  };
};

export type CalibrationImportLimits = {
  minPhotos: 1;
  maxPhotos: number;
  maxPhotoBytes: number;
  maxTotalBytes: number;
};

export function defaultCalibrationImportLimits(): CalibrationImportLimits {
  return {
    minPhotos: 1,
    maxPhotos: IMPORT_MAX_PHOTOS,
    maxPhotoBytes: IMPORT_MAX_PHOTO_BYTES,
    maxTotalBytes: IMPORT_MAX_TOTAL_BYTES,
  };
}

/**
 * Reads the private importer caps from the process environment supplied by the caller.
 * Unset values keep the defaults. A value above the hard ceiling is rejected.
 * This function does not write Railway variables.
 */
export function readCalibrationImportLimits(env: NodeJS.ProcessEnv): CalibrationImportLimits {
  const maxPhotos = boundedImportLimit(env.CALIBRATION_IMPORT_MAX_PHOTOS, IMPORT_MAX_PHOTOS, 1, IMPORT_MAX_PHOTOS);
  const maxPhotoBytes = boundedImportLimit(
    env.CALIBRATION_IMPORT_MAX_PHOTO_BYTES,
    IMPORT_MAX_PHOTO_BYTES,
    1,
    IMPORT_MAX_PHOTO_BYTES,
  );
  const maxTotalBytes = boundedImportLimit(
    env.CALIBRATION_IMPORT_MAX_TOTAL_BYTES,
    IMPORT_MAX_TOTAL_BYTES,
    1,
    IMPORT_MAX_TOTAL_BYTES,
  );
  if (maxTotalBytes < maxPhotoBytes) {
    throw new CalibrationConflictError('The import limits are not valid');
  }
  return { minPhotos: 1, maxPhotos, maxPhotoBytes, maxTotalBytes };
}

export type CalibrationImportInput = {
  source_case_key?: unknown;
  quoted_at?: unknown;
  human_verified?: unknown;
  vehicle?: unknown;
  line_items?: unknown;
  visual_observations?: unknown;
  images?: Buffer[];
  severity?: unknown;
  /** Texto de la cotización humana. No se guarda como un campo nuevo del expediente. */
  operator_statement?: unknown;
};

export function prepareCalibrationImport(
  input: CalibrationImportInput,
  limits: CalibrationImportLimits = defaultCalibrationImportLimits(),
): {
  quote: ValidatedHumanQuote;
  images: Buffer[];
  imageShas: string[];
  duplicateImages: number;
  severity: SeverityRequest[] | null;
  color: ReturnType<typeof visualColorReading>;
  privacy: { withheld: number };
} {
  assertImportMaterial(input);
  if (input.human_verified !== true) {
    throw new CalibrationConflictError('An authorized quote must be human verified');
  }
  const authority = applyQuoteAuthority({
    lineItems: input.line_items,
    visualObservations: input.visual_observations ?? [],
    severity: readSeverityRequests(input.severity),
    operatorStatement: input.operator_statement,
  });
  const quote = validateHumanQuote({
    source: {
      kind: 'autofix_human_quote',
      source_case_key: input.source_case_key,
      quoted_at: input.quoted_at ?? null,
    },
    vehicle: input.vehicle,
    line_items: authority.lineItems,
    visual_observations: authority.visualObservations,
    status: 'human_verified',
  });
  if (RESERVED_SOURCE_KEYS.has(quote.source.source_case_key) || quote.source.source_case_key.startsWith('probe-')) {
    throw new CalibrationConflictError('Source key belongs to the calibration probe');
  }
  const images = input.images ?? [];
  assertPhotographBudget(images, limits);
  const seen = new Set<string>();
  const unique: Buffer[] = [];
  const imageShas: string[] = [];
  let duplicateImages = 0;
  let withheld = 0;
  for (const bytes of images) {
    const { sha256 } = validateCalibrationImage(bytes);
    if (imageContainsPersonalMetadata(bytes)) {
      withheld += 1;
      continue;
    }
    if (seen.has(sha256)) {
      duplicateImages += 1;
      continue;
    }
    seen.add(sha256);
    unique.push(bytes);
    imageShas.push(sha256);
  }
  const stated = visualColorReading({
    statement: input.operator_statement,
    observations: quote.visual_observations,
    make: quote.vehicle.make,
    model: quote.vehicle.model,
    variant: quote.vehicle.variant,
  });
  if (withheld > 0) {
    return { quote, images: [], imageShas: [], duplicateImages: 0, severity: authority.severity, color: stated, privacy: { withheld } };
  }
  if (unique.length < limits.minPhotos) {
    throw new CalibrationConflictError('The import requires at least one photograph');
  }
  const color = applySampledBodyColor(quote, stated, inferBodyColor(unique));
  return { quote, images: unique, imageShas, duplicateImages, severity: authority.severity, color, privacy: { withheld: 0 } };
}

function applySampledBodyColor(
  quote: { visual_observations: string[] },
  stated: ColorReading | null,
  sampled: ReturnType<typeof inferBodyColor>,
): ColorReading | null {
  const human = stated?.exteriorProvenance === 'human_declaration' ? stated.exteriorColor : null;
  if (human) {
    if (sampled.status === 'clear' && sampled.color && sampled.color !== human.toLocaleLowerCase('es-MX')) {
      const note = `Posible discrepancia visual de color: la fotografía parece mostrar ${sampled.color}. Procedencia: visual_inference. No sustituye la declaración humana.`;
      if (!quote.visual_observations.includes(note)) quote.visual_observations.push(note);
    }
    return stated;
  }
  if (sampled.status === 'clear' && sampled.color) {
    return {
      exteriorColor: sampled.color,
      exteriorProvenance: 'visual_inference',
      requestedColor: null,
      requestedProvenance: null,
      originalColor: null,
      originalProvenance: null,
      finish: null,
      finishProvenance: null,
      paintCode: null,
      paintCodeProvenance: null,
      inferenceMethod: 'body_pixel_sample',
      inferenceStatus: 'clear',
    };
  }
  if (sampled.status === 'ambiguous' || sampled.status === 'contradictory') {
    return {
      exteriorColor: null,
      exteriorProvenance: 'unknown',
      requestedColor: null,
      requestedProvenance: null,
      originalColor: null,
      originalProvenance: null,
      finish: null,
      finishProvenance: null,
      paintCode: null,
      paintCodeProvenance: null,
      inferenceMethod: 'body_pixel_sample',
      inferenceStatus: sampled.status,
    };
  }
  return stated;
}

export function readCalibrationImportDocument(
  filePath: string,
  limits: CalibrationImportLimits = defaultCalibrationImportLimits(),
): CalibrationImportInput {
  const quotePath = regularFile(filePath, MAX_QUOTE_BYTES, 'The import file is missing or unreadable');
  let parsed: {
    source_case_key?: unknown;
    quoted_at?: unknown;
    human_verified?: unknown;
    vehicle?: unknown;
    line_items?: unknown;
    visual_observations?: unknown;
    images?: unknown;
    severity?: unknown;
    operator_statement?: unknown;
  };
  try {
    parsed = JSON.parse(readFileSync(quotePath, 'utf8')) as typeof parsed;
  } catch (err) {
    if (err instanceof CalibrationConflictError) throw err;
    throw new CalibrationConflictError('The import file is unreadable');
  }
  assertImportMaterial(parsed);
  const listed = parsed.images;
  if (!Array.isArray(listed) || !listed.every((item): item is string => typeof item === 'string')) {
    throw new CalibrationConflictError('The import requires at least one photograph');
  }
  if (listed.length < limits.minPhotos) {
    throw new CalibrationConflictError('The import requires at least one photograph');
  }
  if (listed.length > limits.maxPhotos) {
    throw new CalibrationConflictError('The import exceeds the photograph safety limit');
  }
  const folder = dirname(quotePath);
  const files = listed.map((item) => photographInside(folder, item, limits));
  let total = 0;
  for (const file of files) {
    total += file.size;
    if (total > limits.maxTotalBytes) {
      throw new CalibrationConflictError('The import exceeds the photograph safety limit');
    }
  }
  const cache = new Map<string, Buffer>();
  const images = files.map((file) => {
    const cached = cache.get(file.path);
    if (cached) return cached;
    const bytes = readFileSync(file.path);
    cache.set(file.path, bytes);
    return bytes;
  });
  return {
    source_case_key: parsed.source_case_key,
    quoted_at: parsed.quoted_at ?? null,
    human_verified: parsed.human_verified,
    vehicle: parsed.vehicle,
    line_items: parsed.line_items,
    visual_observations: parsed.visual_observations ?? [],
    images,
    ...(Object.prototype.hasOwnProperty.call(parsed, 'severity') ? { severity: parsed.severity } : {}),
    ...(Object.prototype.hasOwnProperty.call(parsed, 'operator_statement') ? { operator_statement: parsed.operator_statement } : {}),
  };
}

function photographInside(
  directory: string,
  reference: string,
  limits: CalibrationImportLimits,
): { path: string; size: number } {
  if (!isSafeRelative(reference)) {
    throw new CalibrationConflictError('The photograph must stay inside the import directory');
  }
  const root = realpathSync(directory);
  let current = root;
  let size = 0;
  const segments = reference.split('/');
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment);
    const info = inspect(current, 'The photograph is missing or unreadable');
    if (info.isSymbolicLink()) {
      throw new CalibrationConflictError('The photograph must stay inside the import directory');
    }
    const last = index === segments.length - 1;
    if (!last && !info.isDirectory()) {
      throw new CalibrationConflictError('The photograph must stay inside the import directory');
    }
    if (last && (!info.isFile() || info.size < 1)) {
      throw new CalibrationConflictError('The photograph is missing or unreadable');
    }
    if (last && info.size > limits.maxPhotoBytes) {
      throw new CalibrationConflictError('The import exceeds the photograph safety limit');
    }
    if (last) size = info.size;
  }
  const real = realpathSync(current);
  const rel = relative(root, real);
  if (rel === '' || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel) || !real.startsWith(root + sep)) {
    throw new CalibrationConflictError('The photograph must stay inside the import directory');
  }
  return { path: real, size };
}

function regularFile(filePath: string, maxBytes: number, missing: string): string {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0')) {
    throw new CalibrationConflictError(missing);
  }
  const info = inspect(filePath, missing);
  if (info.isSymbolicLink()) {
    throw new CalibrationConflictError('The import file must stay inside its directory');
  }
  if (!info.isFile() || info.size < 2 || info.size > maxBytes) {
    throw new CalibrationConflictError(missing);
  }
  return filePath;
}

function inspect(filePath: string, missing: string): Stats {
  try {
    const info = lstatSync(filePath);
    if (!info) throw new CalibrationConflictError(missing);
    return info;
  } catch (err) {
    if (err instanceof CalibrationConflictError) throw err;
    throw new CalibrationConflictError(missing);
  }
}

function isSafeRelative(reference: string): boolean {
  if (typeof reference !== 'string' || reference.length === 0 || reference.length > 180) return false;
  if (reference.includes('\0') || reference.includes('\\') || isAbsolute(reference)) return false;
  const segments = reference.split('/');
  return segments.length > 0 && segments.every((segment) => SAFE_SEGMENT.test(segment));
}

function assertImportMaterial(value: unknown, keyName = ''): void {
  if (Buffer.isBuffer(value)) return;
  if (typeof value === 'string') {
    if (keyName === 'images') return;
    if (
      EMAIL.test(value)
      || PHONE.test(value)
      || PLATE.test(value)
      || hasVin(value)
      || value.includes('/')
      || value.includes('\\')
      || value.includes('\0')
    ) {
      throw new CalibrationValidationError('personal_data', 'The quote includes unnecessary personal data');
    }
    return;
  }
  if (Array.isArray(value)) {
    if (keyName === 'images') return;
    value.forEach((item) => assertImportMaterial(item));
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, nested] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key.toLowerCase())) {
      throw new CalibrationValidationError('personal_data', 'The quote includes unnecessary personal data');
    }
    assertImportMaterial(nested, key);
  }
}

function hasVin(value: string): boolean {
  return value.split(/[^A-Za-z0-9]/).some((part) => (
    /^[A-HJ-NPR-Z0-9]{17}$/i.test(part) && /\d/.test(part) && /[A-Z]/i.test(part)
  ));
}

export function loadCalibrationImportFile(filePath: string): ReturnType<typeof prepareCalibrationImport> {
  return prepareCalibrationImport(readCalibrationImportDocument(filePath));
}

export async function importCalibrationCase(
  env: NodeJS.ProcessEnv,
  input: CalibrationImportInput,
  deps: {
    transport?: typeof fetch;
    photos?: CalibrationPhotoStore;
    clock?: () => string;
    maxTransientAttempts?: number;
    severityFiles?: SeverityFiles;
    colorFiles?: ColorFiles;
  } = {},
): Promise<ImportReport> {
  if (!calibrationDiagnosticTarget(env)) return error('wrong_target');
  if (env.CALIBRATION_INGEST_ENABLED !== 'false' || env.DB_SYNCHRONIZE !== 'false') return error('flags');
  try {
    readSeverityRequests(input.severity);
  } catch (err) {
    return error(err instanceof SeverityError && err.code === 'rejected' ? 'rejected' : 'invalid');
  }
  let prepared: ReturnType<typeof prepareCalibrationImport>;
  try {
    prepared = prepareCalibrationImport(input, readCalibrationImportLimits(env));
  } catch (err) {
    return error(categoryOf(err));
  }
  const transport = deps.transport ?? fetch;
  const guarded = guard(transport);
  try {
    const config = readGithubAppConfig(withoutLineSeparators(env));
    if (!config) return error('missing');
    const photos = guardPhotos(deps.photos ?? livePhotos(env, transport));
    if (!photos) return error('missing');
    const app = new CalibrationGithubApp(config, guarded);
    await app.authorization();
    const grant = app.installationGrant();
    if (!grant || !contentsGrantIsExpected(grant)) return error('scope');
    const names = await installationRepositories(guarded, await app.authorization());
    if (!names) return error('rejected');
    if (names.length !== 1 || names[0] !== CALIBRATION_GITHUB_REPOSITORY) return error('scope');
    const writer = protectingWriter(new CalibrationGithubWriter(app, guarded));
    const index = await writer.readIndex();
    const protectedBefore = await writer.readCase(PROTECTED_CASE_ID);
    const realCaseCountBefore = Object.keys(index.cases).length;
    if (!protectedBefore || index.cases[PROTECTED_CASE_ID] !== `data/cases/${PROTECTED_CASE_ID}.json`) {
      return error('real_index');
    }
    const existingId = index.source_keys[prepared.quote.source.source_case_key];
    if (existingId === PROTECTED_CASE_ID || (existingId != null && !realCaseId(existingId))) {
      return halted('conflict', writer, protectedBefore, realCaseCountBefore);
    }
    if (existingId) {
      const stored = await writer.readCase(existingId);
      const sameQuote = stored != null
        && calibrationObservationFingerprint(stored) === calibrationObservationFingerprint(prepared.quote);
      if (!sameQuote) return halted('conflict', writer, protectedBefore, realCaseCountBefore);
      if (stored.photo_archive_status === 'archived_private') {
        if (await sameCompleteObservation(writer, existingId, prepared, stored)) {
          const finished = await finish(writer, protectedBefore, realCaseCountBefore, {
            status: 'already_exists',
            caseId: existingId,
            photoArchiveStatus: 'archived_private',
            photoRefs: photoIds(prepared.images.length),
          }, prepared);
          return attachColor(
            await attachSeverity(finished, prepared.severity, deps.severityFiles, guarded, () => app.authorization()),
            prepared.color,
            deps.colorFiles,
            guarded,
            () => app.authorization(),
          );
        }
        return halted('conflict', writer, protectedBefore, realCaseCountBefore);
      }
    }
    const engine = new CalibrationEngine(writer, photos, deps.clock ?? (() => new Date().toISOString()), {
      sleep: async () => undefined,
      random: () => 0,
      retry: { maxTransientAttempts: deps.maxTransientAttempts ?? 3 },
    });
    let recorded;
    try {
      recorded = await engine.record(
        prepared.quote,
        prepared.privacy.withheld > 0 ? [] : prepared.images,
        prepared.privacy.withheld > 0 ? { holdPhotos: true } : {},
      );
      if (!realCaseId(recorded.caseId)) throw new CalibrationConflictError('Real import selected a protected case');
      if (recorded.photoArchiveStatus !== 'archived_private' && recorded.orphanPhotoRefs.length > 0) {
        await engine.recoverOrphanManifests(
          recorded.caseId,
          recorded.orphanPhotoRefs,
          expectedPhotos(prepared),
        );
      }
    } catch (err) {
      return halted(categoryOf(err) === 'rejected' ? 'partial' : categoryOf(err), writer, protectedBefore, realCaseCountBefore);
    }
    const finished = await finish(writer, protectedBefore, realCaseCountBefore, recorded, prepared);
    return attachColor(
      await attachSeverity(finished, prepared.severity, deps.severityFiles, guarded, () => app.authorization()),
      prepared.color,
      deps.colorFiles,
      guarded,
      () => app.authorization(),
    );
  } catch (err) {
    return error(categoryOf(err));
  }
}

export function assertRealImportRequest(method: string, rawUrl: string): void {
  const verb = method.toUpperCase();
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('Calibration import refused a request');
  }
  const forbidden = FORBIDDEN_TEXT.some((needle) => url.href.includes(needle))
    || (verb === 'PUT' && historicalRequest(url.href));
  if (url.protocol !== 'https:' || url.hostname !== 'api.github.com' || url.username || url.password || forbidden) {
    throw new Error('Calibration import refused a request');
  }
  if (verb === 'POST' && TOKEN_URL.test(url.origin + url.pathname) && url.search === '') return;
  if (verb === 'GET' && url.href === REPOSITORIES_URL) return;
  const prefix = `/repos/${CALIBRATION_GITHUB_REPOSITORY}/contents/`;
  const allowedSearch = verb === 'GET' ? '?ref=main' : '';
  if (!url.pathname.startsWith(prefix) || url.search !== allowedSearch) {
    throw new Error('Calibration import refused a request');
  }
  const path = url.pathname.slice(prefix.length);
  if (path === 'data/index.json') return;
  if (verb === 'GET' && /^data\/cases\/AF-0\d{5}\.json$/.test(path)) return;
  if (verb === 'GET' && /^data\/photos\/AF-0\d{5}\/IMG-[0-9]{6}\.json$/.test(path)) return;
  if (verb === 'PUT' && /^data\/cases\/AF-0\d{5}\.json$/.test(path) && !historicalRequest(path)) return;
  if (verb === 'PUT' && /^data\/photos\/AF-0\d{5}\/IMG-[0-9]{6}\.json$/.test(path) && !historicalRequest(path)) return;
  if (severityAnnotationPathAllowed(path) && !historicalRequest(path)) return;
  if (colorAnnotationPathAllowed(path) && !historicalRequest(path)) return;
  throw new Error('Calibration import refused a request');
}

async function sameCompleteObservation(
  writer: CalibrationRecordWriter,
  caseId: string,
  prepared: ReturnType<typeof prepareCalibrationImport>,
  alreadyRead?: Record<string, unknown> | null,
): Promise<boolean> {
  const stored = alreadyRead === undefined ? await writer.readCase(caseId) : alreadyRead;
  if (!stored || calibrationObservationFingerprint(stored) !== calibrationObservationFingerprint(prepared.quote)) return false;
  const refs = Array.isArray(stored.photo_refs) ? stored.photo_refs : [];
  const expected = photoIds(prepared.images.length);
  if (stored.photo_archive_status !== 'archived_private' || refs.length !== expected.length) return false;
  for (let index = 0; index < expected.length; index += 1) {
    if (refs[index] !== expected[index]) return false;
    const manifest = await writer.readPhotoManifest(caseId, expected[index]);
    const sha = prepared.imageShas[index];
    const publicId = manifest?.asset_public_id;
    if (
      !manifest
      || manifest.storage_status !== 'verified'
      || manifest.content_sha256 !== sha
      || manifest.case_id !== caseId
      || typeof publicId !== 'string'
      || !publicId.startsWith(`pegazuz_calibration/${caseId}/`)
      || FORBIDDEN_TEXT.some((needle) => publicId.includes(needle))
    ) return false;
  }
  return true;
}

async function finish(
  writer: CalibrationRecordWriter,
  protectedBefore: Record<string, unknown>,
  realCaseCountBefore: number,
  recorded: {
    status: 'created' | 'already_exists' | 'reconciled';
    caseId: string;
    photoArchiveStatus: ImportReport['photoArchiveStatus'];
    photoRefs: string[];
    storageFailure?: CalibrationPhotoStoreFailure;
  },
  prepared: ReturnType<typeof prepareCalibrationImport>,
): Promise<ImportReport> {
  const protectedAfter = await writer.readCase(PROTECTED_CASE_ID);
  const index = await writer.readIndex();
  const protectedCaseUnchanged = JSON.stringify(protectedAfter) === JSON.stringify(protectedBefore)
    && index.cases[PROTECTED_CASE_ID] === `data/cases/${PROTECTED_CASE_ID}.json`;
  const stored = await writer.readCase(recorded.caseId);
  const quoteHeld = prepared.privacy.withheld > 0
    && prepared.images.length === 0
    && protectedCaseUnchanged
    && realCaseId(recorded.caseId)
    && stored != null
    && calibrationObservationFingerprint(stored) === calibrationObservationFingerprint(prepared.quote)
    && recorded.photoArchiveStatus === 'pending_private_archive'
    && recorded.photoRefs.length === 0;
  if (quoteHeld) {
    return {
      service: 'calibration-import',
      result: 'ok',
      status: recorded.status,
      caseId: recorded.caseId,
      sourceKey: prepared.quote.source.source_case_key,
      photoRefs: [],
      duplicateImages: prepared.duplicateImages,
      contentMatch: true,
      manifestMatch: false,
      photoArchiveStatus: 'pending_private_archive',
      realCaseCountBefore,
      realCaseCountAfter: Object.keys(index.cases).length,
      protectedCaseUnchanged,
      provenance: 'operator_local_folder',
      cameraOriginal: false,
      privacy: { state: 'pending', withheld: prepared.privacy.withheld, anonymizedCopy: 'offered' },
    };
  }
  const complete = realCaseId(recorded.caseId) && await sameCompleteObservation(writer, recorded.caseId, prepared, stored);
  const base: ImportReport = {
    service: 'calibration-import',
    result: complete && protectedCaseUnchanged ? 'ok' : 'error',
    category: complete && protectedCaseUnchanged ? undefined : protectedCaseUnchanged ? 'partial' : 'real_index',
    status: complete && protectedCaseUnchanged ? recorded.status : 'partial',
    caseId: recorded.caseId,
    sourceKey: prepared.quote.source.source_case_key,
    photoRefs: complete ? photoIds(prepared.images.length) : recorded.photoRefs,
    duplicateImages: prepared.duplicateImages,
    contentMatch: complete,
    manifestMatch: complete,
    photoArchiveStatus: complete ? 'archived_private' : recorded.photoArchiveStatus,
    realCaseCountBefore,
    realCaseCountAfter: Object.keys(index.cases).length,
    protectedCaseUnchanged,
    provenance: 'operator_local_folder',
    cameraOriginal: false,
    ...(recorded.storageFailure && !complete ? { storageFailure: recorded.storageFailure } : {}),
  };
  return base;
}

async function halted(
  category: ImportCategory,
  writer: CalibrationRecordWriter,
  protectedBefore: Record<string, unknown>,
  realCaseCountBefore: number,
): Promise<ImportReport> {
  let protectedAfter: Record<string, unknown> | null = null;
  try {
    protectedAfter = await writer.readCase(PROTECTED_CASE_ID);
  } catch {
    protectedAfter = null;
  }
  return {
    ...error(category),
    realCaseCountBefore,
    protectedCaseUnchanged: protectedAfter != null && JSON.stringify(protectedAfter) === JSON.stringify(protectedBefore),
  };
}

function guardPhotos(photos: CalibrationPhotoStore | null): CalibrationPhotoStore | null {
  if (!photos) return null;
  return {
    async store(input) {
      if (!realCaseId(input.caseId)) throw new CalibrationConflictError('Real import selected a protected case');
      const stored = await photos.store(input);
      const publicId = stored.assetPublicId ?? '';
      if (publicId && (!publicId.startsWith(`pegazuz_calibration/${input.caseId}/`) || FORBIDDEN_TEXT.some((needle) => publicId.includes(needle)))) {
        return { sha256: stored.sha256, verified: false, assetPublicId: null, assetVersion: null, failure: 'receipt_rejected' };
      }
      return stored;
    },
  };
}

function livePhotos(env: NodeJS.ProcessEnv, transport: typeof fetch): CalibrationPhotoStore | null {
  const clean = withoutLineSeparators(env);
  const credentials = cloudinaryCredentials(clean);
  if (!credentials) return null;
  const gateway = createCloudinaryGateway(clean, cloudinaryGuard(transport));
  if (!gateway) return null;
  return new CalibrationCloudinaryArchive(gateway);
}

function realCaseId(caseId: string): boolean {
  return /^AF-0\d{5}$/.test(caseId) && !HISTORICAL_CASE_IDS.has(caseId);
}

function photoIds(count: number): string[] {
  return Array.from({ length: count }, (_item, index) => `IMG-${String(index + 1).padStart(6, '0')}`);
}

function expectedPhotos(prepared: ReturnType<typeof prepareCalibrationImport>): ExpectedCalibrationPhoto[] {
  return prepared.imageShas.map((sha256, index) => ({
    photoId: `IMG-${String(index + 1).padStart(6, '0')}`,
    sha256,
  }));
}

function historicalCase(caseId: string): boolean {
  return HISTORICAL_CASE_IDS.has(caseId);
}

function historicalRequest(value: string): boolean {
  for (const caseId of HISTORICAL_CASE_IDS) {
    if (value.includes(caseId)) return true;
  }
  return false;
}

function assertPhotographBudget(images: readonly Buffer[], limits: CalibrationImportLimits): void {
  if (images.length < limits.minPhotos) {
    throw new CalibrationConflictError('The import requires at least one photograph');
  }
  if (images.length > limits.maxPhotos) {
    throw new CalibrationConflictError('The import exceeds the photograph safety limit');
  }
  let total = 0;
  for (const bytes of images) {
    if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > limits.maxPhotoBytes) {
      throw new CalibrationConflictError('The import exceeds the photograph safety limit');
    }
    total += bytes.length;
    if (total > limits.maxTotalBytes) {
      throw new CalibrationConflictError('The import exceeds the photograph safety limit');
    }
  }
}

function boundedImportLimit(value: string | undefined, fallback: number, min: number, max: number): number {
  if (value == null || value === '') return fallback;
  if (!/^[1-9]\d{0,8}$/.test(value)) {
    throw new CalibrationConflictError('The import limits are not valid');
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new CalibrationConflictError('The import limits are not valid');
  }
  return parsed;
}

function protectingWriter(writer: CalibrationGithubWriter): CalibrationRecordWriter {
  return {
    readIndex: () => writer.readIndex(),
    readCase: (caseId) => writer.readCase(caseId),
    async insert(document) {
      if (historicalCase(document.case_id)) {
        throw new CalibrationConflictError('Case ID already assigned');
      }
      return writer.insert(document);
    },
    async reconcile(caseId) {
      if (historicalCase(caseId)) throw new CalibrationConflictError('Case ID already assigned');
      return writer.reconcile(caseId);
    },
    readPhotoManifest: (caseId, photoId) => writer.readPhotoManifest(caseId, photoId),
    async saveVerifiedPhoto(document, observed) {
      if (historicalCase(document.case_id)) {
        throw new CalibrationConflictError('Real import selected a protected case');
      }
      return writer.saveVerifiedPhoto(document, observed);
    },
    async updateVerifiedPhotos(input) {
      if (historicalCase(input.caseId)) {
        throw new CalibrationConflictError('Real import selected a protected case');
      }
      const stored = await writer.readCase(input.caseId);
      if (stored?.photo_archive_status === 'archived_private') {
        throw new CalibrationConflictError('Archived case is immutable');
      }
      return writer.updateVerifiedPhotos(input);
    },
  };
}

function contentsGrantIsExpected(grant: GithubInstallationGrant): boolean {
  if (grant.repositorySelection === 'all') return false;
  if (grant.permissions.contents !== 'write') return false;
  return Object.keys(grant.permissions).every((key) => key === 'contents' || key === 'metadata')
    && (grant.permissions.metadata == null || grant.permissions.metadata === 'read');
}

async function installationRepositories(transport: typeof fetch, token: string): Promise<string[] | null> {
  const response = await transport(REPOSITORIES_URL, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (!response.ok) return null;
  const payload = await response.json() as { total_count?: unknown; repositories?: unknown };
  if (typeof payload.total_count !== 'number' || !Array.isArray(payload.repositories)) return null;
  if (payload.total_count !== payload.repositories.length) return [];
  const names: string[] = [];
  for (const repository of payload.repositories) {
    if (!repository || typeof repository !== 'object' || Array.isArray(repository)) return null;
    const fullName = (repository as { full_name?: unknown }).full_name;
    if (typeof fullName !== 'string') return null;
    names.push(fullName);
  }
  return names;
}

function categoryOf(err: unknown): ImportCategory {
  if (err instanceof CalibrationCredentialError) return err.kind === 'forbidden' ? 'forbidden' : 'rejected';
  if (err instanceof CalibrationConflictError) {
    if (
      err.message === 'Source key already records a different observation'
      || err.message === 'Source key belongs to the calibration probe'
      || err.message === 'Photo id already stores different content'
      || err.message === 'Archived case is immutable'
    ) {
      return 'conflict';
    }
    if (
      err.message === 'An authorized quote must be human verified'
      || err.message === 'The import requires at least one photograph'
      || err.message === 'The import exceeds the photograph safety limit'
    ) {
      return 'incomplete';
    }
    if (err.message === 'The photograph contains personal metadata' || err.message === 'The import limits are not valid') {
      return 'invalid';
    }
    return 'rejected';
  }
  if (err instanceof CalibrationWriteError) return err.kind === 'forbidden' ? 'forbidden' : 'partial';
  if (err instanceof Error && err.message === 'Calibration import refused a request') return 'rejected';
  if (err instanceof CalibrationValidationError) return 'invalid';
  return 'invalid';
}

async function attachSeverity(
  report: ImportReport,
  requests: ReturnType<typeof readSeverityRequests>,
  files: SeverityFiles | undefined,
  transport: typeof fetch,
  authorization: () => Promise<string>,
): Promise<ImportReport> {
  if (!requests || report.result !== 'ok' || !report.caseId) return report;
  try {
    const writer = files ?? openImportedSeverityFiles(transport, async () => `Bearer ${await authorization()}`);
    const severity = await applySeverityImport(writer, report.caseId, requests);
    return { ...report, severity, enriched: severity.enriched };
  } catch {
    return {
      ...report,
      enriched: false,
      severity: { status: 'pending', enriched: false, subjectId: report.caseId, items: [] },
    };
  }
}

async function attachColor(
  report: ImportReport,
  reading: ReturnType<typeof visualColorReading>,
  files: ColorFiles | undefined,
  transport: typeof fetch,
  authorization: () => Promise<string>,
): Promise<ImportReport> {
  if (!reading || report.result !== 'ok' || !report.caseId) return report;
  try {
    const writer = files ?? openImportedColorFiles(transport, async () => `Bearer ${await authorization()}`);
    const color = await applyColorImport(writer, report.caseId, reading);
    return { ...report, color, enriched: color.enriched && report.enriched !== false };
  } catch {
    return { ...report, color: pendingColor(report.caseId), enriched: false };
  }
}

function error(category: ImportCategory): ImportReport {
  return { service: 'calibration-import', result: 'error', category };
}

function guard(transport: typeof fetch): typeof fetch {
  return async (input, init) => {
    assertRealImportRequest(init?.method ?? 'GET', String(input));
    return transport(input, init);
  };
}

function cloudinaryGuard(transport: typeof fetch): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    const allowedHost = url.protocol === 'https:' && (url.hostname === 'res.cloudinary.com' || url.hostname === 'api.cloudinary.com');
    const foreign = FORBIDDEN_TEXT.some((needle) => url.href.includes(needle)) || historicalRequest(url.href);
    if (!allowedHost || foreign || url.username || url.password) {
      throw new Error('Calibration import refused a request');
    }
    return transport(input, init);
  };
}

function withoutLineSeparators(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...env };
  for (const key of ['CALIBRATION_GITHUB_APP_PRIVATE_KEY', 'CLOUDINARY_API_SECRET', 'CLOUDINARY_API_KEY', 'CLOUDINARY_CLOUD_NAME']) {
    const value = copy[key];
    if (value) copy[key] = value.replace(/[\u2028\u2029]/g, '');
  }
  return copy;
}
