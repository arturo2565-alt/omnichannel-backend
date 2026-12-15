import { createHash } from 'node:crypto';
import {
  assessReplica,
  bodySha256,
  decideReadCertification,
  incrementalSyncIsOpen,
  replicateSyntheticRevision,
  STABLE_READ_CRITERIA,
  type ReplicaBundle,
  type StoredReplica,
} from './calibration-incremental-sync';

const revision = 'ab'.repeat(20);
const nextRevision = 'cd'.repeat(20);
const sha = createHash('sha256').update('case').digest('hex');
const otherSha = createHash('sha256').update('other').digest('hex');
const photoSha = createHash('sha256').update('photo').digest('hex');
const recordedAt = '2026-12-14T00:00:00.000Z';

const env = {
  PEGAZUZ_ENV: 'staging',
  DB_SYNCHRONIZE: 'false',
  CALIBRATION_READ_STORE: 'shadow',
  CALIBRATION_WRITE_STORE: 'github',
  RAILWAY_ENVIRONMENT_NAME: 'staging',
  RAILWAY_SERVICE_NAME: 'pegazuz-backend-staging',
};

function bundle(overrides: Partial<ReplicaBundle> = {}): ReplicaBundle {
  return {
    githubRevision: revision,
    documents: [{
      subjectId: 'AF-800010',
      sourceCaseKey: 'synthetic:AF-800010',
      documentSha256: sha,
      provenance: 'synthetic_probe',
      original: { quote_id: 'AF-800010', prices: { quoted: 10 } },
      recordedAt,
    }],
    annotations: [
      { subjectId: 'AF-800010', kind: 'color', annotationKey: 'exterior', body: { color: 'gris' }, state: 'recorded', recordedAt },
      { subjectId: 'AF-800010', kind: 'severity', annotationKey: 'panel', body: { level: 'low' }, state: 'proposed', recordedAt },
      { subjectId: 'AF-800010', kind: 'intervention', annotationKey: 'panel', body: { action: 'paint' }, state: 'recorded', recordedAt },
    ],
    photos: [{ subjectId: 'AF-800010', photoId: 'IMG-000001', contentSha256: photoSha, storageStatus: 'pending' }],
    approvals: [{ subjectId: 'AF-800010', kind: 'color', decision: 'validated', actorKey: 'ab'.repeat(32), recordedAt }],
    indexes: [{ path: 'data/synthetic/evidence/index.json', body: '{"verified":1}' }],
    ...overrides,
  };
}

function emptyStored(): StoredReplica {
  return { revision: null, documents: [], annotations: [], photos: [], approvals: [], indexes: [] };
}

function memory(failSql = '') {
  type Row = Record<string, string>;
  const committed = {
    documents: new Map<string, Row>(),
    annotations: new Map<string, Row>(),
    photos: new Map<string, Row>(),
    approvals: new Map<string, Row>(),
    indexes: new Map<string, string>(),
    cursor: '',
  };
  let tx: typeof committed | null = null;
  const target = () => tx ?? committed;
  const clone = () => ({
    documents: new Map(committed.documents),
    annotations: new Map(committed.annotations),
    photos: new Map(committed.photos),
    approvals: new Map(committed.approvals),
    indexes: new Map(committed.indexes),
    cursor: committed.cursor,
  });
  const writes: string[] = [];
  return {
    writes,
    view: committed,
    async query(sql: string, params: readonly unknown[] = []) {
      writes.push(sql);
      if (failSql && sql.includes(failSql)) throw new Error('postgres down');
      if (sql === 'BEGIN') {
        tx = clone();
        return [];
      }
      if (sql === 'ROLLBACK') {
        tx = null;
        return [];
      }
      if (sql === 'COMMIT') {
        if (tx) {
          committed.documents = tx.documents;
          committed.annotations = tx.annotations;
          committed.photos = tx.photos;
          committed.approvals = tx.approvals;
          committed.indexes = tx.indexes;
          committed.cursor = tx.cursor;
        }
        tx = null;
        return [];
      }
      if (sql.startsWith('CREATE') || sql.startsWith('--')) return [];
      const book = target();
      if (sql.includes('INSERT INTO calibration.sync_cursor')) {
        book.cursor = `running:${String(params[0])}`;
        return [];
      }
      if (sql.includes('UPDATE calibration.sync_cursor')) {
        book.cursor = `current:${String(params[0])}`;
        return [];
      }
      if (sql.includes('FROM calibration.source_document')) {
        const row = book.documents.get(String(params[0]));
        return row ? [row] : [];
      }
      if (sql.includes('INSERT INTO calibration.source_document')) {
        book.documents.set(String(params[0]), {
          document_sha256: String(params[3]),
          source_case_key: String(params[2]),
          provenance: 'synthetic_probe',
        });
        return [];
      }
      if (sql.includes('FROM calibration.annotation')) {
        const key = `${params[0]}:${params[1]}:${params[2]}`;
        const row = book.annotations.get(key);
        return row ? [{ annotation_key: String(params[2]) }] : [];
      }
      if (sql.includes('INSERT INTO calibration.annotation_event')) return [];
      if (sql.includes('INSERT INTO calibration.annotation')) {
        book.annotations.set(`${params[0]}:${params[1]}:${params[2]}`, { body: String(params[3]) });
        return [];
      }
      if (sql.includes('UPDATE calibration.annotation')) {
        book.annotations.set(`${params[0]}:${params[1]}:${params[2]}`, { body: String(params[3]) });
        return [];
      }
      if (sql.includes('FROM calibration.photograph')) {
        const row = book.photos.get(`${params[0]}:${params[1]}`);
        return row ? [row] : [];
      }
      if (sql.includes('INSERT INTO calibration.photograph')) {
        book.photos.set(`${params[0]}:${params[1]}`, { content_sha256: String(params[2]), storage_status: String(params[3]) });
        return [];
      }
      if (sql.includes('UPDATE calibration.photograph')) {
        const row = book.photos.get(`${params[0]}:${params[1]}`);
        if (row && row.content_sha256 === String(params[3])) row.storage_status = String(params[2]);
        return [];
      }
      if (sql.includes('FROM calibration.approval')) {
        return book.approvals.has(`${params[0]}|${params[1]}|${params[2]}`) ? [{ ok: 1 }] : [];
      }
      if (sql.includes('INSERT INTO calibration.approval')) {
        book.approvals.set(`${params[0]}|${params[1]}|${params[4]}`, { decision: String(params[2]) });
        return [];
      }
      if (sql.includes('FROM calibration.sync_index')) {
        const body = book.indexes.get(String(params[0]));
        return body == null ? [] : [{ body }];
      }
      if (sql.includes('INSERT INTO calibration.sync_index')) {
        book.indexes.set(String(params[0]), String(params[1]));
        return [];
      }
      return [];
    },
  };
}

function sourceOf(value: ReplicaBundle | null, fail = false) {
  return {
    async read() {
      if (fail) throw new Error('github down');
      return value ? JSON.stringify(value) : null;
    },
  };
}

function storedFrom(db: ReturnType<typeof memory>, cursorRevision: string | null): StoredReplica {
  return {
    revision: cursorRevision,
    documents: [...db.view.documents.entries()].map(([subjectId, row]) => ({
      subjectId,
      sourceCaseKey: row.source_case_key,
      documentSha256: row.document_sha256,
      provenance: row.provenance,
    })),
    annotations: [...db.view.annotations.entries()].map(([key, row]) => {
      const [subjectId, kind, annotationKey] = key.split(':');
      return {
        subjectId,
        kind: kind as StoredReplica['annotations'][number]['kind'],
        annotationKey,
        bodySha256: bodySha256(JSON.parse(row.body)),
      };
    }),
    photos: [...db.view.photos.entries()].map(([key, row]) => {
      const [subjectId, photoId] = key.split(':');
      return {
        subjectId,
        photoId,
        contentSha256: row.content_sha256,
        storageStatus: row.storage_status as 'pending',
      };
    }),
    approvals: [...db.view.approvals.keys()].map((key) => {
      const [subjectId, kind, recorded] = key.split('|');
      return { subjectId, kind: kind as 'color', decision: 'validated' as const, actorKey: null, recordedAt: recorded };
    }),
    indexes: [...db.view.indexes.entries()].map(([path, body]) => ({ path, body })),
  };
}

describe('réplica incremental sintética', () => {
  it('replica expediente, fotografía, aprobación, color, severidad e intervención, y la segunda pasada no escribe', async () => {
    const db = memory();
    const github = bundle();
    const first = await replicateSyntheticRevision(env, sourceOf(github), db, emptyStored());
    expect(first).toMatchObject({
      reader: 'github',
      writer: 'github',
      githubWrites: 0,
      dualWrite: false,
      secondWriter: false,
      status: 'current',
      presentAsCurrent: true,
      cursorAdvanced: true,
      lag: false,
      conflicts: [],
    });
    expect(first.stored).toBeGreaterThan(0);
    expect(db.view.documents.get('AF-800010')?.document_sha256).toBe(sha);
    expect(JSON.parse(db.view.annotations.get('AF-800010:color:exterior')?.body ?? '{}').color).toBe('gris');
    expect(db.view.cursor).toBe(`current:${revision}`);
    const mark = db.writes.length;
    const second = await replicateSyntheticRevision(env, sourceOf(github), db, storedFrom(db, revision));
    expect(second).toMatchObject({ status: 'current', stored: 0, cursorAdvanced: false });
    expect(db.writes.slice(mark).some((sql) => /INSERT|UPDATE|DELETE/i.test(sql))).toBe(false);
    expect(assessReplica(github, storedFrom(db, revision)).presentAsCurrent).toBe(true);
  });

  it('una corrección posterior deja de estar actualizada hasta replicarla', async () => {
    const github = bundle();
    const stored = emptyStored();
    stored.revision = revision;
    stored.documents = [{ subjectId: 'AF-800010', sourceCaseKey: 'synthetic:AF-800010', documentSha256: sha, provenance: 'synthetic_probe' }];
    stored.annotations = github.annotations.map((item) => ({
      subjectId: item.subjectId,
      kind: item.kind,
      annotationKey: item.annotationKey,
      bodySha256: bodySha256(item.body),
    }));
    stored.photos = github.photos;
    stored.approvals = github.approvals;
    stored.indexes = github.indexes;
    const corrected = bundle({
      annotations: github.annotations.map((item) => item.kind === 'color' ? { ...item, body: { color: 'azul' } } : item),
    });
    const pending = assessReplica(corrected, stored);
    expect(pending.status).toBe('sync_pending');
    expect(pending.presentAsCurrent).toBe(false);
    expect(pending.revisions).toEqual(['AF-800010:color:exterior']);
    const db = memory();
    await replicateSyntheticRevision(env, sourceOf(github), db, emptyStored());
    const applied = await replicateSyntheticRevision(env, sourceOf(corrected), db, storedFrom(db, revision));
    expect(applied.status).toBe('current');
    expect(JSON.parse(db.view.annotations.get('AF-800010:color:exterior')?.body ?? '{}').color).toBe('azul');
    expect(db.view.documents.get('AF-800010')?.document_sha256).toBe(sha);
  });

  it('conserva el documento anterior cuando el SHA cambia', async () => {
    const db = memory();
    const github = bundle({
      documents: [{ ...bundle().documents[0], documentSha256: otherSha }],
    });
    const stored: StoredReplica = {
      ...emptyStored(),
      revision,
      documents: [{ subjectId: 'AF-800010', sourceCaseKey: 'synthetic:AF-800010', documentSha256: sha, provenance: 'synthetic_probe' }],
    };
    const blocked = await replicateSyntheticRevision(env, sourceOf(github), db, stored);
    expect(blocked.status).toBe('blocked');
    expect(blocked.conflicts).toEqual(['AF-800010']);
    expect(blocked.cursorAdvanced).toBe(false);
    expect(db.writes.some((sql) => sql.includes('INSERT INTO calibration.source_document'))).toBe(false);
  });

  it('reintenta después de una interrupción sin duplicar el expediente', async () => {
    const failing = memory('INSERT INTO calibration.photograph');
    const github = bundle();
    const interrupted = await replicateSyntheticRevision(env, sourceOf(github), failing, emptyStored());
    expect(interrupted.status).toBe('unavailable');
    expect(failing.view.documents.size).toBe(0);
    expect(failing.view.cursor).toBe('');
    const resumed = memory();
    const done = await replicateSyntheticRevision(env, sourceOf(github), resumed, emptyStored());
    expect(done.status).toBe('current');
    expect(resumed.view.documents.size).toBe(1);
  });

  it('no escribe si GitHub o PostgreSQL no responden, ni si el expediente es humano', async () => {
    const db = memory();
    const offline = await replicateSyntheticRevision(env, sourceOf(null, true), db, emptyStored());
    expect(offline.status).toBe('unavailable');
    expect(db.writes).toEqual([]);
    const down = memory('BEGIN');
    const unavailable = await replicateSyntheticRevision(env, sourceOf(bundle()), down, emptyStored());
    expect(unavailable.status).toBe('unavailable');
    expect(down.view.documents.size).toBe(0);
    const human = bundle({
      documents: [{ ...bundle().documents[0], subjectId: 'AF-000032', sourceCaseKey: 'human:AF-000032' }],
    });
    const refused = await replicateSyntheticRevision(env, sourceOf(human), db, emptyStored());
    expect(refused.status).toBe('blocked');
    expect(db.view.documents.size).toBe(0);
  });

  it('actualiza el estado de la fotografía sin cambiar su SHA', async () => {
    const db = memory();
    await replicateSyntheticRevision(env, sourceOf(bundle()), db, emptyStored());
    const verified = bundle({
      githubRevision: nextRevision,
      photos: [{ subjectId: 'AF-800010', photoId: 'IMG-000001', contentSha256: photoSha, storageStatus: 'verified' }],
    });
    const pending = assessReplica(verified, storedFrom(db, revision));
    expect(pending.photoRevisions).toEqual(['AF-800010:IMG-000001']);
    expect(pending.presentAsCurrent).toBe(false);
    const applied = await replicateSyntheticRevision(env, sourceOf(verified), db, storedFrom(db, revision));
    expect(applied.status).toBe('current');
    expect(db.view.photos.get('AF-800010:IMG-000001')?.storage_status).toBe('verified');
    expect(db.view.photos.get('AF-800010:IMG-000001')?.content_sha256).toBe(photoSha);
  });

  it('la certificación fresca no consulta GitHub y una escritura del Ingestor la invalida', () => {
    expect(decideReadCertification({
      nowMs: 20_000,
      certifiedAtMs: 10_000,
      ingestAtMs: null,
      syncStatus: 'current',
      maxAgeMs: 15_000,
    })).toEqual({ serve: 'postgres', queryGithubRevision: false, reason: 'fresh' });
    expect(decideReadCertification({
      nowMs: 20_000,
      certifiedAtMs: 10_000,
      ingestAtMs: 19_000,
      syncStatus: 'current',
      maxAgeMs: 15_000,
    })).toEqual({ serve: 'github', queryGithubRevision: true, reason: 'ingest' });
    expect(decideReadCertification({
      nowMs: 40_000,
      certifiedAtMs: 10_000,
      ingestAtMs: null,
      syncStatus: 'current',
      maxAgeMs: 15_000,
    }).reason).toBe('expired');
    expect(decideReadCertification({
      nowMs: 20_000,
      certifiedAtMs: 19_000,
      ingestAtMs: null,
      syncStatus: 'sync_pending',
      maxAgeMs: 15_000,
    })).toEqual({ serve: 'github', queryGithubRevision: true, reason: 'sync_pending' });
    expect(incrementalSyncIsOpen(env)).toBe(true);
    expect(incrementalSyncIsOpen({ ...env, CALIBRATION_DUAL_WRITE: 'yes' })).toBe(false);
    expect(incrementalSyncIsOpen({ ...env, RAILWAY_ENVIRONMENT_NAME: 'production' })).toBe(false);
    expect(STABLE_READ_CRITERIA).toHaveLength(6);
  });
});
