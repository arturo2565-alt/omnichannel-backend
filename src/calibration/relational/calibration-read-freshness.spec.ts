import { clearCalibrationReadCache, registerFreshnessInvalidator } from '../calibration-read-cache';
import { STAGING_HUMAN_FINGERPRINT, STAGING_HUMAN_REVISION } from './calibration-api-equivalence';
import {
  assertHumanCursor,
  judgePrivateRead,
  selectPrivateRead,
  type CursorSnapshot,
  type FreshnessSnapshot,
} from './calibration-read-freshness';

const human: CursorSnapshot = { revision: STAGING_HUMAN_REVISION, status: 'current', documents: 70 };
const synthetic: CursorSnapshot = { revision: STAGING_HUMAN_REVISION, status: 'current', documents: 1 };
const freshness = (nowMs: number, invalidatedAtMs: number | null = null): FreshnessSnapshot => ({
  githubRevision: STAGING_HUMAN_REVISION,
  fingerprint: STAGING_HUMAN_FINGERPRINT,
  coverageOpen: true,
  certifiedAtMs: 10_000,
  invalidatedAtMs,
  nowMs,
});

describe('frescura de la lectura privada', () => {
  afterEach(() => registerFreshnessInvalidator(null));

  it('sirve PostgreSQL solo con el corte vigente y dentro de 15 segundos', async () => {
    const revisions: string[] = [];
    const decision = await selectPrivateRead({
      load: async () => ({ freshness: freshness(20_000), human, synthetic }),
      readRevision: async () => {
        revisions.push('github');
        return STAGING_HUMAN_REVISION;
      },
      evaluate: async () => ({ open: true, reason: null }),
      markHuman: async () => undefined,
    });
    expect(decision).toMatchObject({
      serve: 'postgres',
      reason: 'fresh',
      queryGithubRevision: false,
      humanCurrent: true,
      syntheticCurrent: true,
      sameCut: true,
      fallback: false,
    });
    expect(revisions).toEqual([]);
    expect(judgePrivateRead({
      freshness: freshness(25_001),
      human,
      synthetic,
      coverage: null,
      githubRevision: null,
      fingerprint: null,
      reconciled: false,
    }).reason).toBe('expired');
  });

  it('una escritura confirmada invalida a los dos procesos y el cursor no se fabrica', async () => {
    const shared = { freshness: freshness(12_000), human, synthetic };
    const marked: string[] = [];
    const first = await selectPrivateRead({
      load: async () => shared,
      readRevision: async () => STAGING_HUMAN_REVISION,
      evaluate: async () => ({ open: true, reason: null }),
      markHuman: async () => {
        marked.push('marked');
      },
    });
    expect(first.reason).toBe('fresh');
    shared.freshness = freshness(13_000, 12_500);
    const second = await selectPrivateRead({
      load: async () => shared,
      readRevision: async () => STAGING_HUMAN_REVISION,
      evaluate: async () => ({ open: true, reason: null }),
      markHuman: async () => {
        marked.push('marked');
      },
    });
    expect(second).toMatchObject({ serve: 'github', reason: 'ingest', fallback: true, humanCurrent: false });
    expect(marked).toEqual([]);
    expect(() => assertHumanCursor({
      githubRevision: STAGING_HUMAN_REVISION,
      fingerprint: 'ab'.repeat(32),
      coverageOpen: true,
      conflicts: 0,
      pendingAnnotations: 0,
      documents: 70,
    })).toThrow(/no puede declararse actual/);
  });

  it('reconcilia al expirar, conserva el fallback y no duplica el cursor', async () => {
    let marks = 0;
    const expired = await selectPrivateRead({
      load: async () => ({ freshness: freshness(40_000), human, synthetic: null }),
      readRevision: async () => STAGING_HUMAN_REVISION,
      evaluate: async () => ({ open: true, reason: null }),
      markHuman: async (input) => {
        assertHumanCursor(input);
        marks += 1;
      },
    });
    expect(expired).toMatchObject({ serve: 'postgres', reason: 'reconciled', fallback: false, syntheticCurrent: false });
    expect(marks).toBe(1);
    const conflict = await selectPrivateRead({
      load: async () => ({ freshness: null, human: null, synthetic: null }),
      readRevision: async () => STAGING_HUMAN_REVISION,
      evaluate: async () => ({ open: false, reason: 'sha_conflict' }),
      markHuman: async () => {
        marks += 1;
      },
    });
    expect(conflict).toMatchObject({ serve: 'github', reason: 'sha_conflict', fallback: true });
    const pending = await selectPrivateRead({
      load: async () => ({ freshness: null, human: null, synthetic: null }),
      readRevision: async () => STAGING_HUMAN_REVISION,
      evaluate: async () => ({ open: false, reason: 'annotation_pending' }),
      markHuman: async () => undefined,
    });
    expect(pending.reason).toBe('annotation_pending');
    expect(marks).toBe(1);
  });

  it('cae a GitHub si GitHub o PostgreSQL no responden y la autorización sigue delante', async () => {
    const githubDown = await selectPrivateRead({
      load: async () => ({ freshness: freshness(40_000), human, synthetic }),
      readRevision: async () => {
        throw new Error('github down');
      },
      evaluate: async () => ({ open: true, reason: null }),
      markHuman: async () => undefined,
    });
    expect(githubDown).toMatchObject({ serve: 'github', reason: 'unavailable', fallback: true });
    const postgresDown = await selectPrivateRead({
      load: async () => {
        throw new Error('postgres down');
      },
      readRevision: async () => STAGING_HUMAN_REVISION,
      evaluate: async () => ({ open: true, reason: null }),
      markHuman: async () => undefined,
    });
    expect(postgresDown).toMatchObject({ serve: 'github', reason: 'unavailable', fallback: true });
    const writers: string[] = [];
    registerFreshnessInvalidator(async (writer) => {
      writers.push(writer);
    });
    clearCalibrationReadCache('color');
    clearCalibrationReadCache('intervention');
    clearCalibrationReadCache('evidence');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writers).toEqual(['color', 'intervention', 'evidence']);
  });
});
