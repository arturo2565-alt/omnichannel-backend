import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Contadores de una consulta. No guardan rutas, tokens ni documentos.
 */
export type CalibrationReadSpan = {
  githubReads: number;
  githubMs: number;
  githubWallMs: number;
  queueMs: number;
  bytes: number;
  indexReads: number;
  indexMs: number;
  documentReads: number;
  documentMs: number;
  annotationReads: number;
  annotationMs: number;
  manifestReads: number;
  manifestMs: number;
  photoReads: number;
  photoMs: number;
  photoBytes: number;
  photoSignMs: number;
  postgresConnectMs: number;
  postgresRevisionMs: number;
  postgresCoverageMs: number;
  postgresSnapshotMs: number;
  postgresSqlMs: number;
  freshnessMs: number;
  githubOpenAt: number | null;
};

const storage = new AsyncLocalStorage<CalibrationReadSpan>();

export function emptyCalibrationSpan(): CalibrationReadSpan {
  return {
    githubReads: 0,
    githubMs: 0,
    githubWallMs: 0,
    queueMs: 0,
    bytes: 0,
    indexReads: 0,
    indexMs: 0,
    documentReads: 0,
    documentMs: 0,
    annotationReads: 0,
    annotationMs: 0,
    manifestReads: 0,
    manifestMs: 0,
    photoReads: 0,
    photoMs: 0,
    photoBytes: 0,
    photoSignMs: 0,
    postgresConnectMs: 0,
    postgresRevisionMs: 0,
    postgresCoverageMs: 0,
    postgresSnapshotMs: 0,
    postgresSqlMs: 0,
    freshnessMs: 0,
    githubOpenAt: null,
  };
}

export function measureCalibrationRead<T>(work: () => Promise<T>): Promise<{ result: T; span: CalibrationReadSpan }> {
  const span = emptyCalibrationSpan();
  return storage.run(span, async () => ({ result: await work(), span }));
}

export function noteGithubQueued(queueMs: number): void {
  const span = storage.getStore();
  if (!span) return;
  span.queueMs += queueMs;
  const opened = Date.now() - queueMs;
  if (span.githubOpenAt == null || opened < span.githubOpenAt) span.githubOpenAt = opened;
}

export function noteGithubBytes(bytes: number): void {
  const span = storage.getStore();
  if (!span || bytes <= 0) return;
  span.bytes += bytes;
}

export function noteGithubHttp(path: string, elapsedMs: number, bytes: number): void {
  const span = storage.getStore();
  if (!span) return;
  span.githubReads += 1;
  span.githubMs += elapsedMs;
  span.bytes += bytes;
  const closed = Date.now();
  if (span.githubOpenAt == null) span.githubOpenAt = closed - elapsedMs;
  span.githubWallMs = closed - span.githubOpenAt;
  if (!path) return;
  const kind = classifyPath(path);
  if (kind === 'index') {
    span.indexReads += 1;
    span.indexMs += elapsedMs;
  } else if (kind === 'annotation') {
    span.annotationReads += 1;
    span.annotationMs += elapsedMs;
  } else if (kind === 'manifest') {
    span.manifestReads += 1;
    span.manifestMs += elapsedMs;
  } else {
    span.documentReads += 1;
    span.documentMs += elapsedMs;
  }
}

export function notePhotoFetch(elapsedMs: number, bytes: number): void {
  const span = storage.getStore();
  if (!span) return;
  span.photoReads += 1;
  span.photoMs += elapsedMs;
  span.photoBytes += bytes;
}

export function notePhotoSign(elapsedMs: number): void {
  const span = storage.getStore();
  if (!span) return;
  span.photoSignMs += elapsedMs;
}

export function notePostgresConnect(elapsedMs: number): void {
  const span = storage.getStore();
  if (!span) return;
  span.postgresConnectMs += elapsedMs;
}

export function notePostgresRevision(elapsedMs: number): void {
  const span = storage.getStore();
  if (!span) return;
  span.postgresRevisionMs += elapsedMs;
}

export function notePostgresCoverage(elapsedMs: number): void {
  const span = storage.getStore();
  if (!span) return;
  span.postgresCoverageMs += elapsedMs;
}

export function notePostgresSnapshot(elapsedMs: number): void {
  const span = storage.getStore();
  if (!span) return;
  span.postgresSnapshotMs += elapsedMs;
}

export function noteFreshness(elapsedMs: number): void {
  const span = storage.getStore();
  if (!span) return;
  span.freshnessMs += elapsedMs;
}

export function notePostgresSql(elapsedMs: number): void {
  const span = storage.getStore();
  if (!span) return;
  span.postgresSqlMs += elapsedMs;
}

export function publicCalibrationSpan(span: CalibrationReadSpan): Omit<CalibrationReadSpan, 'githubOpenAt'> {
  const { githubOpenAt, ...visible } = span;
  void githubOpenAt;
  return visible;
}

function classifyPath(path: string): 'index' | 'annotation' | 'manifest' | 'document' {
  if (path.includes('/annotations/')) return 'annotation';
  if (path.startsWith('data/photos/')) return 'manifest';
  if (path.endsWith('/index.json') || path.startsWith('data/presentation/')) return 'index';
  return 'document';
}
