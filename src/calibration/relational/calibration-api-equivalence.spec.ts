import { createHash } from 'node:crypto';
import { CalibrationQueryError, readCalibrationEvidence, readCalibrationPhoto, type CalibrationArchive } from '../calibration-query';
import { calibrationQueryAccess } from '../calibration-access';
import { fetchPrivatePhoto } from '../calibration-query-source';
import { measureCalibrationRead, notePhotoSign, notePostgresConnect } from '../calibration-read-meter';
import {
  CENTRO_SHADOW_READS,
  HUMAN_CORPUS_CONTRACT,
  STAGING_HUMAN_FINGERPRINT,
  STAGING_HUMAN_REVISION,
  classifyHumanFreshness,
  annotationStateCounts,
  applyHumanReadProjection,
  applyCatalogEvidenceProjection,
  archiveFromHumanSnapshot,
  captureCentroResponse,
  catalogEvidenceProjectionIsOpen,
  catalogEvidenceReadPath,
  certifyHumanCoverage,
  certifyHumanEquivalence,
  evaluatePostgresCoverage,
  diffCalibrationPayloads,
  explicitCommercialAmount,
  explicitQuotedTotal,
  filesOfHumanSnapshot,
  inventoryMatchesHumanCorpus,
  photographLocator,
  planIncrementalSync,
  prepareCatalogEvidenceProjection,
  planPostgresReadPilot,
  postgresReadPilotIsOpen,
  relationalPhotoLocatorAllowed,
  prepareHumanReadProjection,
  projectHumanCorpus,
  readProjectionIsOpen,
  rollbackCalibrationRead,
  summaryPendingCases,
  summaryPhotoCount,
  writeCatalogEvidenceProjection,
  writeHumanReadProjection,
  type HumanInventory,
  type HumanReadSnapshot,
} from './calibration-api-equivalence';
import { resolveCalibrationStores } from './calibration-relational';
import {
  compareServedContract,
  finishCalibrationRead,
  observeServedCalibrationShadow,
  planShadowActivation,
  resetShadowObservation,
} from './calibration-shadow';

const sha = 'ab'.repeat(32);
const actor = 'cd'.repeat(32);

function archive(files: Record<string, string>): CalibrationArchive {
  return {
    async read(path: string) {
      return files[path] ?? null;
    },
    async photo() {
      return Buffer.from('fotografia');
    },
  };
}

function visual(id: string, model: string, status: string, stamp: string, photos: string[] = []) {
  return {
    schema_version: '1.0.0',
    case_id: id,
    source: { kind: 'autofix_human_quote', source_case_key: `fuente-${id}` },
    vehicle: {
      make: 'Volkswagen',
      make_evidence: 'customer_provided',
      model,
      model_evidence: 'customer_provided',
      year: 2014,
      year_evidence: 'customer_provided',
      variant: null,
      variant_evidence: 'unknown',
    },
    line_items: [{
      line_id: 'L1',
      part: 'Cofre',
      treatment: 'repair_paint',
      price_mxn: 1900,
      damage_severity: 'minor',
      validation: 'human_confirmed',
    }],
    visual_observations: ['Observación de taller'],
    status: 'human_verified',
    photo_refs: photos,
    photo_archive_status: status,
    updated_at: stamp,
  };
}

function repair(id: string) {
  return {
    schema_version: '1.0.0',
    quote_id: id,
    revision: 1,
    recorded_at: '2026-05-01T00:00:00.000Z',
    evidence: 'text_only',
    photo_status: 'not_provided',
    source: {
      kind: 'autofix_human_repair_quote',
      source_case_key: `fuente-${id}`,
      opportunity_key: 'jetta-reparacion',
      prior_quote_id: null,
      quoted_at: null,
    },
    vehicle: {
      make: 'Volkswagen',
      make_evidence: 'customer_provided',
      model: 'Jetta',
      model_evidence: 'customer_provided',
      year: 2014,
      year_evidence: 'customer_provided',
      variant: null,
      variant_evidence: 'unknown',
    },
    lines: [{
      line_id: 'L01',
      part: 'fascia delantera',
      role: 'part',
      labor: null,
      prices: {
        quoted: { amount_mxn: 2900, validation: 'human_confirmed' },
        contracted: { amount_mxn: null, validation: 'not_provided' },
        collected: { amount_mxn: null, validation: 'not_provided' },
      },
    }],
    quoted_total_mxn: 2900,
    conditions: [],
    status: 'human_verified',
    photo_archive_status: 'pending_private_archive',
  };
}

function commercial(id: string, revision: number, opportunityKey = 'jetta-pintura') {
  return {
    schema_version: '1.0.0',
    quote_id: id,
    revision,
    source: {
      kind: 'autofix_human_commercial_quote',
      source_case_key: `fuente-${id}`,
      opportunity_key: opportunityKey,
      prior_quote_id: revision === 1 ? null : 'CQ-000001',
      quoted_at: null,
    },
    vehicle: {
      make: 'Volkswagen',
      make_evidence: 'customer_provided',
      model: 'Jetta',
      model_evidence: 'customer_provided',
      year: 2014,
      year_evidence: 'customer_provided',
      variant: null,
      variant_evidence: 'unknown',
    },
    service: 'exterior_bath',
    colors: {
      current: null,
      current_evidence: 'unknown',
      requested: null,
      requested_evidence: 'unknown',
    },
    work_scope: [],
    prices: {
      quoted: { amount_mxn: 34000, validation: 'human_confirmed' },
      contracted: { amount_mxn: null, validation: 'not_provided' },
      collected: { amount_mxn: null, validation: 'not_provided' },
    },
    status: 'human_verified',
    photo_archive_status: 'pending_private_archive',
  };
}

function snapshot(): HumanReadSnapshot {
  const archived = visual('AF-000010', 'Jetta', 'archived_private', '2026-03-01T00:00:00.000Z', ['IMG-000001']);
  const other = visual('AF-000011', 'Pointer', 'not_provided', '2026-04-01T00:00:00.000Z');
  const pending = visual('AF-000012', 'Jetta', 'pending_private_archive', '2026-02-01T00:00:00.000Z');
  return {
    documents: [
      { subjectId: 'AF-000010', channel: 'af', documentSha256: sha, original: archived },
      { subjectId: 'AF-000011', channel: 'af', documentSha256: sha, original: other },
      { subjectId: 'AF-000012', channel: 'af', documentSha256: sha, original: pending },
      { subjectId: 'RQ-000001', channel: 'rq', documentSha256: sha, original: repair('RQ-000001') },
      { subjectId: 'CQ-000001', channel: 'cq', documentSha256: sha, original: commercial('CQ-000001', 1) },
      { subjectId: 'CQ-000002', channel: 'cq', documentSha256: sha, original: commercial('CQ-000002', 2) },
    ],
    annotations: [
      {
        subjectId: 'AF-000010',
        kind: 'severity',
        key: 'SV-000001',
        state: 'proposed',
        body: {
          annotation_id: 'SV-000001',
          line_id: 'L1',
          part: 'Cofre',
          treatment: 'repair_paint',
          level: 'fuerte',
          status: 'proposed',
          provenance: 'visual_inference',
          authorization: null,
          actor_key: null,
          inference_method: 'visual_assessment',
          zone_id: 'af:L1',
          evidence_kind: 'photographs',
          scale_version: 'severity-v1',
          current: true,
          supersedes: null,
        },
      },
      {
        subjectId: 'AF-000010',
        kind: 'viability',
        key: 'IV-000001',
        state: 'recorded',
        body: {
          annotation_id: 'IV-000001',
          zone: 'puerta trasera derecha',
          viability: 'non_repairable',
          original_severity: 'fuerte',
          authorized_treatment: 'replace',
          provenance: 'human_declaration',
          authorization: 'authorized_intake',
          actor_key: actor,
          current: true,
          supersedes: null,
        },
      },
      {
        subjectId: 'AF-000010',
        kind: 'intervention',
        key: 'IR-000001',
        state: 'recorded',
        body: {
          annotation_id: 'IR-000001',
          line_id: 'L1',
          zone: 'puerta trasera derecha',
          kind: 'oem',
          condition: 'new_undamaged',
          price_basis: 'customer_estimate',
          commercial_markup_included: true,
          amount_mxn: 4500,
          provenance: 'human_declaration',
          authorization: 'authorized_intake',
          actor_key: actor,
          current: true,
          supersedes: null,
        },
      },
      {
        subjectId: 'CQ-000001',
        kind: 'paint_scope',
        key: 'PS-000001',
        state: 'pending',
        body: {
          annotation_id: 'PS-000001',
          contract_version: 'paint-scope-v1',
          mode: 'same_color',
          coverage: 'exterior',
          bodywork: 'included',
          provenance: 'human_declaration',
          authorization: null,
          actor_key: null,
          current: true,
          supersedes: null,
        },
      },
    ],
    photographs: [{
      subjectId: 'AF-000010',
      photoId: 'IMG-000001',
      contentSha256: sha,
      storageStatus: 'verified',
      assetPublicId: `pegazuz_calibration/AF-000010/${sha.slice(0, 32)}`,
      assetVersion: 1,
      mimeType: 'image/jpeg',
      sizeBytes: 12,
      deliveryType: 'authenticated',
      storageProvider: 'cloudinary',
    }],
    evidence: {
      commercial: {},
      repairs: { 'RQ-000001': { verified: 3, pending: 0 } },
    },
  };
}

function corpusInventory(): HumanInventory {
  return {
    af: 54,
    rq: 5,
    cq: 11,
    lines: 158,
    duplicateLines: 0,
    irLines: 0,
    photographs: 120,
    zones: 3,
    parts: 3,
    proposed: 127,
    pending: 51,
    recorded: 251,
    approvalRows: 127,
  };
}

describe('equivalencia de API del lector PostgreSQL', () => {
  it('proyecta solo expedientes humanos y conserva la huella', async () => {
    const calls: string[] = [];
    const projected = await projectHumanCorpus({
      async query<T>(sql: string): Promise<T> {
        calls.push(sql);
        if (sql.includes('copy_batch')) {
          return [{ github_revision: STAGING_HUMAN_REVISION }] as T;
        }
        return [
          { subject_id: 'AF-000001', channel: 'af', corpus: 'human', document_sha256: sha },
          { subject_id: 'AF-800001', channel: 'af', corpus: 'synthetic', document_sha256: sha },
          { subject_id: 'CQ-000001', channel: 'cq', corpus: 'human', document_sha256: sha },
        ] as T;
      },
    });
    expect(calls.some((sql) => sql.includes("record_class = 'human_verified'"))).toBe(true);
    expect(projected.corpus).toBe('human');
    expect(projected.ids).toEqual(['AF-000001', 'CQ-000001']);
    expect(projected.channels).toEqual({ af: 1, rq: 0, cq: 1 });
    expect(projected.syntheticBand).toBe(0);
    expect(projected.storedRevision).toBe(STAGING_HUMAN_REVISION);
    expect(projected.fingerprint).toBe(createHash('sha256').update(`AF-000001:${sha},CQ-000001:${sha}`).digest('hex'));
  });

  it('no declara equivalencia con revisión, cobertura o inventario distintos', () => {
    const ready = {
      githubRevision: STAGING_HUMAN_REVISION,
      storedRevision: STAGING_HUMAN_REVISION,
      fingerprint: STAGING_HUMAN_FINGERPRINT,
      expectedFingerprint: STAGING_HUMAN_FINGERPRINT,
      channels: { af: 54, rq: 5, cq: 11 },
      syntheticBand: 0,
      inventory: corpusInventory(),
      divergences: [],
    };
    expect(certifyHumanEquivalence(ready)).toMatchObject({ reader: 'github', equivalent: true, reason: 'match' });
    expect(certifyHumanEquivalence({ ...ready, githubRevision: 'b'.repeat(40) }).reason).toBe('revision');
    expect(certifyHumanEquivalence({ ...ready, channels: { af: 53, rq: 5, cq: 11 } }).reason).toBe('coverage');
    expect(certifyHumanEquivalence({ ...ready, syntheticBand: 1 }).reason).toBe('coverage');
    expect(certifyHumanEquivalence({
      ...ready,
      inventory: { ...corpusInventory(), recorded: HUMAN_CORPUS_CONTRACT.approvalRows },
    }).reason).toBe('inventory');
    expect(certifyHumanEquivalence({
      ...ready,
      divergences: [{ endpoint: 'summary', folio: null, field: 'evidence.photoCount', github: 123, postgres: 120 }],
    })).toMatchObject({ equivalent: false, reason: 'drift' });
    expect(inventoryMatchesHumanCorpus(corpusInventory())).toBe(true);
    expect(annotationStateCounts([
      { state: 'recorded' },
      { state: 'recorded' },
      { state: 'proposed' },
    ])).toEqual({ proposed: 1, pending: 0, recorded: 2, conflict: 0 });
  });

  it('reproduce resumen, canales, búsqueda jetta, paginación y detalle', async () => {
    const source = snapshot();
    const githubFiles = filesOfHumanSnapshot(source);
    const github = archive(githubFiles);
    const postgres = archiveFromHumanSnapshot(source);
    const served = JSON.parse(githubFiles['data/cases/AF-000010.json']) as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(served, 'quoted_total_mxn')).toBe(false);
    expect(explicitQuotedTotal(source.documents[0].original)).toBeNull();
    expect(explicitQuotedTotal(source.documents[3].original)).toBe(2900);
    expect(explicitCommercialAmount(source.documents[4].original)).toBe(34000);
    expect(JSON.parse(githubFiles['data/commercial/index.json'])).toEqual({
      opportunities: { 'jetta-pintura': { quote_ids: ['CQ-000001', 'CQ-000002'] } },
    });
    expect(summaryPhotoCount(1, 3)).toBe(4);
    expect(summaryPendingCases(1)).toBe(1);

    const requests = [
      { endpoint: 'summary' },
      { endpoint: 'cases', query: { limit: '2' } },
      { endpoint: 'cases', query: { limit: '2', cursor: 'AF-000011' } },
      { endpoint: 'cases', query: { q: 'jetta' } },
      { endpoint: 'cases', query: { q: 'jetta', archive: 'pending_private_archive' } },
      { endpoint: 'repair-work', query: { limit: '2' } },
      { endpoint: 'repair-work', query: { limit: '2', cursor: 'AF-000011' } },
      { endpoint: 'repair-work', query: { q: 'jetta' } },
      { endpoint: 'repair-work', query: { q: 'jetta', evidence: 'photographs' } },
      { endpoint: 'opportunities', query: { q: 'jetta' } },
      { endpoint: 'case', caseId: 'AF-000010' },
      { endpoint: 'case', caseId: 'AF-000099' },
      { endpoint: 'repair', quoteId: 'RQ-000001' },
      { endpoint: 'quote', quoteId: 'CQ-000001' },
    ] as const;
    const divergences = [];
    for (const request of requests) {
      const left = await captureCentroResponse(github, request);
      const right = await captureCentroResponse(postgres, request);
      divergences.push(...diffCalibrationPayloads(request.endpoint, left, right));
    }
    expect(divergences).toEqual([]);

    const summary = await captureCentroResponse(postgres, { endpoint: 'summary' }) as {
      repairs: { caseCount: number };
      paint: { quoteCount: number; opportunityCount: number };
      evidence: { photoCount: number };
      pending: { caseCount: number };
    };
    expect(summary.repairs.caseCount).toBe(3);
    expect(summary.paint).toEqual({ quoteCount: 2, opportunityCount: 1, truncated: false });
    expect(summary.evidence.photoCount).toBe(4);
    expect(summary.pending.caseCount).toBe(1);

    const jettaCases = await captureCentroResponse(postgres, { endpoint: 'cases', query: { q: 'jetta' } }) as {
      items: Array<{ id: string }>;
    };
    expect(jettaCases.items.map((item) => item.id)).toEqual(['AF-000010', 'AF-000012']);
    const jettaPending = await captureCentroResponse(postgres, {
      endpoint: 'cases',
      query: { q: 'jetta', archive: 'pending_private_archive' },
    }) as { items: Array<{ id: string }> };
    expect(jettaPending.items.map((item) => item.id)).toEqual(['AF-000012']);
    const jettaWork = await captureCentroResponse(postgres, {
      endpoint: 'repair-work',
      query: { q: 'jetta', evidence: 'photographs' },
    }) as { items: Array<{ id: string; contract: string }> };
    expect(jettaWork.items.map((item) => item.id)).toEqual(['RQ-000001', 'AF-000010']);
    const jettaQuotes = await captureCentroResponse(postgres, {
      endpoint: 'opportunities',
      query: { q: 'jetta' },
    }) as { items: Array<{ headQuoteId: string }> };
    expect(jettaQuotes.items.map((item) => item.headQuoteId)).toEqual(['CQ-000002']);

    const page = await captureCentroResponse(postgres, { endpoint: 'cases', query: { limit: '2' } }) as {
      items: Array<{ id: string }>;
      nextCursor: string | null;
    };
    const next = await captureCentroResponse(postgres, {
      endpoint: 'cases',
      query: { limit: '2', cursor: page.nextCursor ?? '' },
    }) as { items: Array<{ id: string }> };
    expect(page.items.map((item) => item.id)).toEqual(['AF-000010', 'AF-000011']);
    expect(next.items.map((item) => item.id)).toEqual(['AF-000012']);
    expect(page.items.map((item) => item.id).some((id) => next.items.some((item) => item.id === id))).toBe(false);

    const detail = await captureCentroResponse(postgres, { endpoint: 'case', caseId: 'AF-000010' }) as {
      lines: Array<{ priceMxn: number; severityAnnotation: { status: string; provenance: string } | null }>;
      photos: Array<{ status: string }>;
      intervention: { zones: unknown[]; parts: Array<{ amountMxn: number }> };
      quotedTotalMxn: number;
    };
    expect(detail.lines.map((line) => line.priceMxn)).toEqual([1900]);
    expect(detail.quotedTotalMxn).toBe(1900);
    expect(detail.lines[0].severityAnnotation).toMatchObject({ status: 'proposed', provenance: 'visual_inference' });
    expect(detail.photos.map((photo) => photo.status)).toEqual(['verified']);
    expect(detail.intervention.zones).toHaveLength(1);
    expect(detail.intervention.parts.map((part) => part.amountMxn)).toEqual([4500]);
    const quote = await captureCentroResponse(postgres, { endpoint: 'quote', quoteId: 'CQ-000001' }) as {
      revisions: Array<{ paintScope: { provenance: string } | null }>;
    };
    expect(quote.revisions[0].paintScope?.provenance).toBe('human_declaration');
  });

  it('marca la fotografía sin mime ni versión como dato ausente', async () => {
    const source = snapshot();
    source.photographs[0].mimeType = null;
    source.photographs[0].assetVersion = null;
    source.photographs[0].deliveryType = null;
    source.photographs[0].storageProvider = null;
    const complete = snapshot();
    const divergences = diffCalibrationPayloads(
      'case',
      await captureCentroResponse(archiveFromHumanSnapshot(complete), { endpoint: 'case', caseId: 'AF-000010' }),
      await captureCentroResponse(archiveFromHumanSnapshot(source), { endpoint: 'case', caseId: 'AF-000010' }),
    );
    expect(divergences.some((item) => item.folio === 'AF-000010' && item.field.endsWith('status'))).toBe(true);
  });

  it('conserva el orden del índice comercial y no duplica las fotos del catálogo', async () => {
    const source = snapshot();
    source.documents[4].original = commercial('CQ-000001', 1, 'zeta');
    source.documents[5].original = commercial('CQ-000002', 1, 'alfa');
    const commercialIndex = JSON.stringify({
      opportunities: {
        zeta: { quote_ids: ['CQ-000002'] },
        alfa: { quote_ids: ['CQ-000001'] },
      },
    });
    const evidenceIndex = JSON.stringify({
      commercial: {},
      repairs: { 'RQ-000001': { verified: 3, pending: 0 } },
    });
    source.sources = {
      'data/commercial/index.json': commercialIndex,
      'data/evidence/index.json': evidenceIndex,
      'data/repairs/index.json': JSON.stringify({ opportunities: { 'jetta-reparacion': { quote_ids: ['RQ-000001'] } } }),
    };
    source.evidence = null;
    const files = filesOfHumanSnapshot(source);
    expect(files['data/commercial/index.json']).toBe(commercialIndex);
    expect(Object.keys(files).filter((path) => path.startsWith('data/photos/'))).toEqual(['data/photos/AF-000010/IMG-000001.json']);
    const postgres = archiveFromHumanSnapshot(source);
    const opportunities = await captureCentroResponse(postgres, { endpoint: 'opportunities', query: { limit: '20' } }) as {
      items: Array<{ headQuoteId: string }>;
    };
    expect(opportunities.items.map((item) => item.headQuoteId)).toEqual(['CQ-000002', 'CQ-000001']);
    const summary = await captureCentroResponse(postgres, { endpoint: 'summary' }) as { evidence: { photoCount: number }; pending: { caseCount: number } };
    expect(summary.evidence.photoCount).toBe(4);
    expect(summary.pending.caseCount).toBe(1);
  });

  it('no marca verificada una fotografía que solo tiene SHA-256', () => {
    const manifest = {
      photo_id: 'IMG-000001',
      case_id: 'AF-000010',
      content_sha256: sha,
      storage_status: 'verified',
      asset_public_id: `pegazuz_calibration/AF-000010/${sha.slice(0, 32)}`,
    };
    expect(photographLocator(manifest, 'AF-000010', 'IMG-000001', sha, manifest.asset_public_id)).toBeNull();
    const complete = {
      ...manifest,
      storage_provider: 'cloudinary',
      asset_version: 2,
      delivery_type: 'authenticated',
      mime_type: 'image/jpeg',
      size_bytes: 1200,
    };
    expect(photographLocator(complete, 'AF-000010', 'IMG-000001', sha, complete.asset_public_id)?.assetVersion).toBe(2);
    expect(photographLocator({ ...complete, content_sha256: 'cd'.repeat(32) }, 'AF-000010', 'IMG-000001', sha, complete.asset_public_id)).toBeNull();
  });

  it('no escribe la proyección si el corte cambió y no abre la copia humana', async () => {
    expect(readProjectionIsOpen({})).toBe(false);
    expect(readProjectionIsOpen({
      PEGAZUZ_ENV: 'staging',
      CALIBRATION_READ_PROJECTION: 'yes',
      CALIBRATION_READ_PROJECTION_CONFIRMED: 'github-readonly',
      CALIBRATION_PG_HUMAN_COPY: 'yes',
      CALIBRATION_HUMAN_COPY_CONFIRMED: 'github-readonly',
      DB_SYNCHRONIZE: 'false',
    })).toBe(false);
    const open = {
      PEGAZUZ_ENV: 'staging',
      CALIBRATION_READ_PROJECTION: 'yes',
      CALIBRATION_READ_PROJECTION_CONFIRMED: 'github-readonly',
      DB_SYNCHRONIZE: 'false',
      CALIBRATION_READ_STORE: 'github',
      CALIBRATION_WRITE_STORE: 'github',
      RAILWAY_ENVIRONMENT_NAME: 'staging',
      RAILWAY_SERVICE_NAME: 'pegazuz-backend-staging',
    };
    expect(readProjectionIsOpen(open)).toBe(true);
    const calls: string[] = [];
    const db = {
      async query(sql: string) {
        calls.push(sql);
        if (sql.includes('copy_batch')) return [{ github_revision: STAGING_HUMAN_REVISION }];
        return [{ subject_id: 'AF-000001', channel: 'af', corpus: 'human', document_sha256: sha }];
      },
    };
    await expect(applyHumanReadProjection(open, { async read() { return null; } }, db, STAGING_HUMAN_REVISION)).rejects.toThrow(/corte humano/);
    expect(calls.some((sql) => /INSERT|UPDATE|CREATE|ALTER/i.test(sql))).toBe(false);
  });

  it('guarda el índice original y completa el manifiesto sin tocar el documento', async () => {
    const photo = {
      ...snapshot().photographs[0],
      assetVersion: null,
      mimeType: null,
      sizeBytes: null,
      deliveryType: null,
      storageProvider: null,
    };
    const commercialIndex = '{"opportunities":{"zeta":{"quote_ids":["CQ-000002"]},"alfa":{"quote_ids":["CQ-000001"]}}}';
    let downloads = 0;
    const prepared = await prepareHumanReadProjection({
      async read(path: string) {
        if (path === 'data/commercial/index.json') return commercialIndex;
        if (path === 'data/repairs/index.json') return '{"opportunities":{}}';
        if (path === 'data/evidence/index.json') return '{"commercial":{},"repairs":{"RQ-000001":{"verified":3,"pending":0}}}';
        if (path === 'data/photos/AF-000010/IMG-000001.json') {
          return JSON.stringify({
            photo_id: 'IMG-000001',
            case_id: 'AF-000010',
            content_sha256: sha,
            storage_status: 'verified',
            storage_provider: 'cloudinary',
            asset_public_id: photo.assetPublicId,
            asset_version: 4,
            delivery_type: 'authenticated',
            mime_type: 'image/jpeg',
            size_bytes: 1323544,
          });
        }
        return null;
      },
      async photo() {
        downloads += 1;
        return Buffer.from('imagen');
      },
    } as { read(path: string): Promise<string | null>; photo(): Promise<Buffer> }, [photo]);
    expect(downloads).toBe(0);
    expect(prepared.sources['data/commercial/index.json']).toBe(commercialIndex);
    expect(prepared.photographs[0].locator?.sizeBytes).toBe(1323544);
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const written = await writeHumanReadProjection({
      async query(sql: string, params?: unknown[]) {
        calls.push({ sql, params });
        if (sql.includes('SELECT body FROM calibration.read_source')) return [];
        if (sql.includes('UPDATE calibration.photograph')) return [{ subject_id: 'AF-000010' }];
        if (/source_document/i.test(sql) && /UPDATE/i.test(sql)) throw new Error('document-write');
        return [];
      },
    }, prepared);
    expect(written.photosUpdated).toBe(1);
    expect(written.sourcesStored).toBe(3);
    expect(calls.some((call) => call.sql.includes('UPDATE calibration.source_document'))).toBe(false);
    expect(calls.some((call) => call.sql.includes('SET storage_status'))).toBe(false);
    expect(calls.some((call) => call.params?.[1] === commercialIndex)).toBe(true);
  });
});

describe('sombra preparada sin activar', () => {
  const shadowEnv = {
    PEGAZUZ_ENV: 'staging',
    CALIBRATION_READ_STORE: 'shadow',
    CALIBRATION_WRITE_STORE: 'github',
    DB_SYNCHRONIZE: 'false',
  };
  const current = {
    githubRevision: STAGING_HUMAN_REVISION,
    storedRevision: STAGING_HUMAN_REVISION,
    fingerprint: STAGING_HUMAN_FINGERPRINT,
    syntheticBand: 0,
    channels: { af: 54, rq: 5, cq: 11 },
  };

  beforeEach(() => resetShadowObservation());

  it('cubre las 16 lecturas y deja la activación cerrada', () => {
    expect(CENTRO_SHADOW_READS).toHaveLength(16);
    expect(planShadowActivation()).toMatchObject({
      activate: false,
      read: 'github',
      write: 'github',
      whenAuthorized: { value: 'shadow', response: 'github', postgres: 'compare_only', copy: false, production: false },
    });
  });

  it('marca un corte nuevo como pendiente de sincronización y no lo copia', () => {
    const moved = classifyHumanFreshness({ ...current, githubRevision: 'a'.repeat(40) });
    expect(moved.status).toBe('sync_pending');
    expect(moved.copy).toBe(false);
    expect(classifyHumanFreshness({ ...current, fingerprint: 'b'.repeat(64) }).status).toBe('drift');
    expect(classifyHumanFreshness({ ...current, syntheticBand: 1 }).status).toBe('drift');
    expect(classifyHumanFreshness(current).status).toBe('current');
    const compared = compareServedContract(
      { endpoint: 'summary' },
      { evidence: { photoCount: 123 }, contact: 'persona@example.com' },
      { evidence: { photoCount: 120 }, contact: 'otra@example.com' },
      moved,
    );
    expect(compared.reason).toBe('sync_pending');
    expect(compared.equivalent).toBe(false);
    expect(compared.sample).toEqual([]);
    const drifted = compareServedContract(
      { endpoint: 'summary' },
      { evidence: { photoCount: 123 }, contact: 'persona@example.com' },
      { evidence: { photoCount: 120 }, contact: 'otra@example.com' },
      classifyHumanFreshness(current),
    );
    expect(drifted.reason).toBe('drift');
    expect(JSON.stringify(drifted.sample)).not.toContain('@');
    expect(drifted.sample?.some((item) => item.field === 'evidence.photoCount')).toBe(true);
  });

  it('con el lector en GitHub no observa y un error de PostgreSQL conserva la respuesta', async () => {
    let calls = 0;
    const served = await finishCalibrationRead({ CALIBRATION_READ_STORE: 'github' }, { ok: true }, async () => {
      calls += 1;
      return compareServedContract({ endpoint: 'summary' }, {}, {}, classifyHumanFreshness(current));
    });
    expect(calls).toBe(0);
    expect(served).toEqual({ body: { ok: true }, shadow: null });
    const failed = await finishCalibrationRead(shadowEnv, { ok: true }, async () => {
      throw new Error('postgres://secret@db.railway.internal/railway');
    });
    expect(failed.body).toEqual({ ok: true });
    expect(failed.shadow?.reason).toBe('unavailable');
  });

  it('reutiliza la comparación, limita la concurrencia y no vuelve a leer GitHub', async () => {
    let queries = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const db = {
      async query(sql: string) {
        queries += 1;
        if (sql.includes('copy_batch')) return [{ github_revision: 'c'.repeat(40) }];
        await gate;
        return [{ subject_id: 'AF-000001', channel: 'af', corpus: 'human', document_sha256: 'ab'.repeat(32) }];
      },
    };
    const served = { request: { endpoint: 'summary' as const }, body: { evidence: { photoCount: 123 } } };
    const first = observeServedCalibrationShadow(shadowEnv, served, { db, revision: 'c'.repeat(40), timeoutMs: 500 });
    const second = await observeServedCalibrationShadow(shadowEnv, served, { db, revision: 'c'.repeat(40), timeoutMs: 500 });
    expect(second.reason).toBe('deferred');
    expect(second.githubReads).toBe(0);
    release();
    const done = await first;
    expect(done.reason).toBe('sync_pending');
    expect(done.githubReads).toBe(0);
    expect(queries).toBeGreaterThan(0);
    const after = queries;
    const cached = await observeServedCalibrationShadow(shadowEnv, served, { db, revision: 'c'.repeat(40), timeoutMs: 500 });
    expect(cached.reason).toBe('sync_pending');
    expect(queries).toBe(after);
  });

  it('suelta la respuesta si PostgreSQL no contesta a tiempo', async () => {
    const pending: Array<(rows: unknown[]) => void> = [];
    const db = { query: () => new Promise<unknown[]>((resolve) => { pending.push(resolve); }) };
    const started = Date.now();
    const report = await observeServedCalibrationShadow(
      shadowEnv,
      { request: { endpoint: 'case', caseId: 'AF-000001' }, body: { id: 'AF-000001' } },
      { db, revision: STAGING_HUMAN_REVISION, timeoutMs: 30 },
    );
    for (const resolve of pending) resolve([]);
    expect(report.reason).toBe('unavailable');
    expect(report.served).toBe('github');
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe('piloto de lectura PostgreSQL', () => {
  const synthetic = {
    subjectId: 'AF-800001',
    sourceCaseKey: 'synthetic:AF-800001',
    documentSha256: 'aa'.repeat(32),
    provenance: 'synthetic-lab',
  };
  const later = {
    subjectId: 'AF-800002',
    sourceCaseKey: 'synthetic:AF-800002',
    documentSha256: 'bb'.repeat(32),
    provenance: 'synthetic-lab',
  };
  const annotation = {
    subjectId: 'AF-800002',
    annotationKey: 'severity:zona',
    bodySha256: 'cc'.repeat(32),
  };

  it('mantiene cerrada la variable del servicio y define el rollback', () => {
    expect(postgresReadPilotIsOpen({
      PEGAZUZ_ENV: 'staging',
      CALIBRATION_READ_STORE: 'postgres',
      CALIBRATION_WRITE_STORE: 'github',
      CALIBRATION_PG_READ_PILOT: 'yes',
    })).toBe(false);
    expect(resolveCalibrationStores({
      PEGAZUZ_ENV: 'staging',
      CALIBRATION_READ_STORE: 'postgres',
      CALIBRATION_WRITE_STORE: 'github',
    })).toEqual({ read: 'postgres', write: 'github' });
    expect(planPostgresReadPilot()).toMatchObject({
      activate: false,
      serviceChange: false,
      read: 'shadow',
      write: 'github',
      rollback: ['shadow', 'github'],
    });
    expect(rollbackCalibrationRead('shadow')).toEqual({
      read: 'shadow',
      write: 'github',
      pgWrite: false,
      dualWrite: false,
      copy: false,
      dropSchema: false,
    });
    expect(rollbackCalibrationRead('github').read).toBe('github');
  });

  it('copia en el plan solo el sintético faltante y no lo presenta como actual', () => {
    const pending = planIncrementalSync({
      audience: 'synthetic',
      githubRevision: 'rev-2',
      storedRevision: 'rev-1',
      githubDocuments: [synthetic, later, { ...synthetic, subjectId: 'AF-000001', sourceCaseKey: 'human:AF-000001' }],
      storedDocuments: [synthetic],
      githubAnnotations: [annotation],
      storedAnnotations: [],
    });
    expect(pending.execute).toBe(false);
    expect(pending.writesGithub).toBe(0);
    expect(pending.dualWrite).toBe(false);
    expect(pending.secondWriter).toBe(false);
    expect(pending.status).toBe('sync_pending');
    expect(pending.presentAsCurrent).toBe(false);
    expect(pending.missingDocuments.map((item) => item.subjectId)).toEqual(['AF-800002']);
    expect(pending.missingAnnotations).toEqual([annotation]);
    expect(pending.preserves).toEqual(['source_case_key', 'document_sha256', 'provenance']);

    const repeated = planIncrementalSync({
      audience: 'synthetic',
      githubRevision: 'rev-2',
      storedRevision: 'rev-1',
      githubDocuments: [synthetic, later],
      storedDocuments: [synthetic],
      githubAnnotations: [annotation],
      storedAnnotations: [],
    });
    expect(repeated.missingDocuments).toEqual(pending.missingDocuments);

    const current = planIncrementalSync({
      audience: 'synthetic',
      githubRevision: 'rev-2',
      storedRevision: 'rev-2',
      githubDocuments: [synthetic, later],
      storedDocuments: [synthetic, later],
      githubAnnotations: [annotation],
      storedAnnotations: [annotation],
    });
    expect(current.status).toBe('current');
    expect(current.presentAsCurrent).toBe(true);
    expect(current.missingDocuments).toEqual([]);
    expect(current.execute).toBe(false);
  });

  it('bloquea un SHA distinto y no trata el expediente humano como sintético', () => {
    const blocked = planIncrementalSync({
      audience: 'synthetic',
      githubRevision: 'rev-2',
      storedRevision: 'rev-2',
      githubDocuments: [synthetic],
      storedDocuments: [{ ...synthetic, documentSha256: 'dd'.repeat(32) }],
      githubAnnotations: [],
      storedAnnotations: [],
    });
    expect(blocked.status).toBe('blocked');
    expect(blocked.presentAsCurrent).toBe(false);
    expect(blocked.missingDocuments).toEqual([]);
    expect(blocked.conflicts).toEqual(['AF-800001']);
    expect(blocked.fallback).toBe('shadow');

    const human = planIncrementalSync({
      audience: 'human',
      githubRevision: 'rev-2',
      storedRevision: 'rev-2',
      githubDocuments: [{ subjectId: 'AF-000010', sourceCaseKey: 'human:AF-000010', documentSha256: sha, provenance: 'human' }],
      storedDocuments: [],
      githubAnnotations: [],
      storedAnnotations: [],
    });
    expect(human.missingDocuments.map((item) => item.subjectId)).toEqual(['AF-000010']);
    expect(human.presentAsCurrent).toBe(false);
  });
});

describe('cobertura de la lectura PostgreSQL', () => {
  const document = {
    subjectId: 'AF-000001',
    sourceCaseKey: 'human:AF-000001',
    documentSha256: sha,
  };
  const current = planIncrementalSync({
    audience: 'human',
    githubRevision: STAGING_HUMAN_REVISION,
    storedRevision: STAGING_HUMAN_REVISION,
    githubDocuments: [document],
    storedDocuments: [document],
    githubAnnotations: [],
    storedAnnotations: [],
  });
  const certified = {
    githubRevision: STAGING_HUMAN_REVISION,
    storedRevision: STAGING_HUMAN_REVISION,
    fingerprint: STAGING_HUMAN_FINGERPRINT,
    channels: { af: 54, rq: 5, cq: 11 },
    syntheticBand: 0,
    sync: current,
    contractsEquivalent: true,
  };
  const postgresEnv = {
    PEGAZUZ_ENV: 'staging',
    CALIBRATION_READ_STORE: 'postgres',
    CALIBRATION_WRITE_STORE: 'github',
  };

  it('abre solo el corte certificado y nombra cada rechazo', () => {
    expect(certifyHumanCoverage(certified)).toEqual({ open: true, reason: null });
    expect(certifyHumanCoverage({ ...certified, githubRevision: 'ab'.repeat(20) }).reason).toBe('revision');
    expect(certifyHumanCoverage({ ...certified, sync: planIncrementalSync({
      audience: 'human',
      githubRevision: STAGING_HUMAN_REVISION,
      storedRevision: STAGING_HUMAN_REVISION,
      githubDocuments: [document],
      storedDocuments: [{ ...document, documentSha256: 'cd'.repeat(32) }],
      githubAnnotations: [],
      storedAnnotations: [],
    }) }).reason).toBe('sha_conflict');
    expect(certifyHumanCoverage({ ...certified, sync: planIncrementalSync({
      audience: 'human',
      githubRevision: STAGING_HUMAN_REVISION,
      storedRevision: STAGING_HUMAN_REVISION,
      githubDocuments: [document, { subjectId: 'RQ-000001', sourceCaseKey: 'human:RQ-000001', documentSha256: sha }],
      storedDocuments: [document],
      githubAnnotations: [],
      storedAnnotations: [],
    }) }).reason).toBe('missing_document');
    expect(certifyHumanCoverage({ ...certified, sync: planIncrementalSync({
      audience: 'human',
      githubRevision: STAGING_HUMAN_REVISION,
      storedRevision: STAGING_HUMAN_REVISION,
      githubDocuments: [document],
      storedDocuments: [document],
      githubAnnotations: [{ subjectId: 'AF-000001', annotationKey: 'severity:proposed', bodySha256: sha }],
      storedAnnotations: [],
    }) }).reason).toBe('annotation_pending');
    expect(certifyHumanCoverage({ ...certified, contractsEquivalent: false }).reason).toBe('incomplete_comparison');
    expect(certifyHumanCoverage({ ...certified, syntheticBand: 1 }).reason).toBe('incomplete_comparison');
    expect(certifyHumanCoverage({ ...certified, githubRevision: null }).reason).toBe('unavailable');
  });

  it('no cierra la cobertura por una anotación proposed ya sincronizada', () => {
    const proposed = { subjectId: 'AF-000001', annotationKey: 'severity:proposed', bodySha256: sha };
    const sync = planIncrementalSync({
      audience: 'human',
      githubRevision: STAGING_HUMAN_REVISION,
      storedRevision: STAGING_HUMAN_REVISION,
      githubDocuments: [document],
      storedDocuments: [document],
      githubAnnotations: [proposed],
      storedAnnotations: [proposed],
    });
    expect(certifyHumanCoverage({ ...certified, sync })).toEqual({ open: true, reason: null });
    expect(postgresReadPilotIsOpen(postgresEnv, { open: true, reason: null })).toBe(true);
    expect(postgresReadPilotIsOpen({ ...postgresEnv, RAILWAY_SERVICE_NAME: 'omnichannel-backend' }, { open: true, reason: null })).toBe(false);
  });

  it('exige la certificación antes de devolver una respuesta postgres', async () => {
    await expect(finishCalibrationRead(postgresEnv, { ok: true }, async () => null)).rejects.toThrow(/cobertura unavailable/);
    const opened = await finishCalibrationRead(
      postgresEnv,
      { ok: true },
      async () => { throw new Error('no-observa'); },
      { open: true, reason: null },
    );
    expect(opened).toEqual({ body: { ok: true }, shadow: null });
    const decision = await evaluatePostgresCoverage({
      async query(sql: string) {
        if (sql.includes('copy_batch')) return [{ github_revision: STAGING_HUMAN_REVISION }];
        if (sql.includes('source_case_key')) {
          return [{ subject_id: 'AF-000001', source_case_key: 'human:AF-000001', document_sha256: sha }];
        }
        if (sql.includes('annotation')) return [];
        return [{ subject_id: 'AF-000001', channel: 'af', corpus: 'human', document_sha256: sha }];
      },
    }, STAGING_HUMAN_REVISION, {
      annotations: [{ subjectId: 'AF-000001', annotationKey: 'severity:zona', bodySha256: sha }],
    });
    expect(decision).toEqual({ open: false, reason: 'annotation_pending' });
    await expect(evaluatePostgresCoverage({
      async query() { throw new Error('db'); },
    }, STAGING_HUMAN_REVISION)).resolves.toEqual({ open: false, reason: 'unavailable' });
  });
});

describe('fotografías del lector PostgreSQL', () => {
  const photos = ['IMG-000001', 'IMG-000002', 'IMG-000003', 'IMG-000004'].map((photoId, index) => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, index + 1]);
    const contentSha256 = createHash('sha256').update(bytes).digest('hex');
    return { photoId, bytes, contentSha256 };
  });

  function card(subjectId: string) {
    return {
      documents: [{
        subjectId,
        channel: 'af' as const,
        documentSha256: sha,
        original: visual(subjectId, 'Jetta', 'archived_private', '2026-03-01T00:00:00.000Z', photos.map((item) => item.photoId)),
      }],
      annotations: [],
      photographs: photos.map((item) => ({
        subjectId,
        photoId: item.photoId,
        contentSha256: item.contentSha256,
        storageStatus: 'verified',
        assetPublicId: `pegazuz_calibration/${subjectId}/${item.contentSha256.slice(0, 32)}`,
        assetVersion: 4,
        mimeType: 'image/png' as const,
        sizeBytes: item.bytes.length,
        deliveryType: 'authenticated',
        storageProvider: 'cloudinary',
      })),
      evidence: null,
      sources: {
        'data/evidence/repairs/RQ-000001/manifests/EV-000001.json': '{"subject_id":"RQ-000001"}',
        'data/evidence/repairs/RQ-000001/reviews/RV-000001.json': '{"subject_id":"RQ-000001"}',
      },
    };
  }

  function signed(locator: { publicId: string; version: number; format: string }) {
    return `https://res.cloudinary.com/example/image/authenticated/s--short--/v${locator.version}/${locator.publicId}.${locator.format}`;
  }

  function deliver(bodyFor: (sha256: string) => { status: number; bytes: Buffer }) {
    return archiveFromHumanSnapshot(card('AF-000032'), (locator) => fetchPrivatePhoto(
      locator,
      async () => {
        const body = bodyFor(locator.sha256);
        return new Response(body.bytes, { status: body.status });
      },
      () => signed(locator),
    ));
  }

  it('entrega las cuatro fotografías con su MIME y su SHA-256', async () => {
    const postgres = deliver((contentSha) => ({
      status: 200,
      bytes: photos.find((item) => item.contentSha256 === contentSha)?.bytes ?? Buffer.alloc(0),
    }));
    const delivered = [];
    for (const item of photos) {
      delivered.push(await readCalibrationPhoto(postgres, 'AF-000032', item.photoId));
    }
    expect(delivered.map((item) => item.mime)).toEqual(['image/png', 'image/png', 'image/png', 'image/png']);
    expect(delivered.map((item) => createHash('sha256').update(item.bytes).digest('hex'))).toEqual(photos.map((item) => item.contentSha256));
    expect(JSON.stringify(delivered.map((item) => item.bytes.length))).not.toContain('cloudinary');
    expect(await postgres.read('data/evidence/repairs/RQ-000001/manifests/EV-000001.json')).toContain('RQ-000001');
    expect(await postgres.read('data/evidence/repairs/RQ-000001/reviews/RV-000001.json')).toContain('RQ-000001');
  });

  it('rechaza imagen ausente, hash distinto, descarga fallida y localizador ajeno', async () => {
    const postgres = deliver((contentSha) => ({
      status: 200,
      bytes: photos.find((item) => item.contentSha256 === contentSha)?.bytes ?? Buffer.alloc(0),
    }));
    await expect(readCalibrationPhoto(postgres, 'AF-000032', 'IMG-000009')).rejects.toMatchObject({ code: 'missing' });

    const mismatched = deliver(() => ({ status: 200, bytes: Buffer.from('otra-imagen') }));
    await expect(readCalibrationPhoto(mismatched, 'AF-000032', 'IMG-000001')).rejects.toMatchObject({
      code: 'unavailable',
      message: 'unavailable',
    });

    const rejected = deliver(() => ({ status: 403, bytes: Buffer.alloc(0) }));
    await expect(readCalibrationPhoto(rejected, 'AF-000032', 'IMG-000001')).rejects.toMatchObject({ message: 'unavailable' });

    const closed = archiveFromHumanSnapshot(card('AF-000032'));
    await expect(closed.photo({
      publicId: `pegazuz_calibration/AF-000032/${photos[0].contentSha256.slice(0, 32)}`,
      version: 4,
      format: 'png',
      sha256: photos[0].contentSha256,
    })).rejects.toBeInstanceOf(CalibrationQueryError);

    let downloads = 0;
    const guarded = archiveFromHumanSnapshot(card('AF-000032'), async () => {
      downloads += 1;
      return photos[0].bytes;
    });
    const foreign = `pegazuz_calibration/AF-900001/${photos[0].contentSha256.slice(0, 32)}`;
    expect(relationalPhotoLocatorAllowed({
      publicId: foreign,
      version: 4,
      format: 'png',
      sha256: photos[0].contentSha256,
    })).toBe(false);
    await expect(guarded.photo({
      publicId: foreign,
      version: 4,
      format: 'png',
      sha256: photos[0].contentSha256,
    })).rejects.toMatchObject({ message: 'unavailable' });
    expect(downloads).toBe(0);
    await expect(guarded.photo({
      publicId: `pegazuz_calibration/AF-000032/${photos[0].contentSha256.slice(0, 32)}`,
      version: 4,
      format: 'png',
      sha256: photos[0].contentSha256,
    })).resolves.toEqual(photos[0].bytes);

    const broken = card('AF-000050');
    broken.photographs[0].mimeType = null;
    const unverified = archiveFromHumanSnapshot(broken, async () => photos[0].bytes);
    await expect(readCalibrationPhoto(unverified, 'AF-000050', 'IMG-000001')).rejects.toMatchObject({ code: 'missing' });
  });

  it('conserva la allowlist y separa los tiempos sin reutilizar el snapshot', async () => {
    const env = {
      PEGAZUZ_ENV: 'staging',
      CALIBRATION_READ_ENABLED: 'true',
      CALIBRATION_INGEST_ENABLED: 'false',
      CALIBRATION_READ_ACTORS: 'owner@example.test',
      RAILWAY_SERVICE_NAME: 'pegazuz-backend-staging',
      RAILWAY_ENVIRONMENT_NAME: 'staging',
    };
    const owner = { userId: 'u', email: 'owner@example.test', tallerId: 't', role: 'owner' as const };
    expect(calibrationQueryAccess(env, owner)).toBe('open');
    expect(calibrationQueryAccess(env, { ...owner, role: 'agent' })).toBe('forbidden');
    expect(calibrationQueryAccess(env, { ...owner, email: 'otro@example.test' })).toBe('forbidden');
    const measured = await measureCalibrationRead(async () => {
      notePostgresConnect(4);
      notePhotoSign(2);
    });
    expect(measured.span.postgresConnectMs).toBe(4);
    expect(measured.span.photoSignMs).toBe(2);
    expect(JSON.stringify(measured.span)).not.toContain('cloudinary');
  });
});

describe('evidencia sintética del catálogo', () => {
  const subjectId = 'CQ-900001';
  const evidenceId = 'EV-000001';
  const reviewId = 'RV-000001';
  const image = Buffer.from('catalog-image');
  const contentSha = createHash('sha256').update(image).digest('hex');
  const receivedSha = createHash('sha256').update(Buffer.from('received-image')).digest('hex');
  const publicId = `pegazuz_calibration_evidence/${subjectId}/${evidenceId}/${contentSha.slice(0, 32)}`;
  const manifest = {
    schema_version: '1.0.0',
    evidence_id: evidenceId,
    subject_kind: 'commercial_quote',
    subject_id: subjectId,
    storage_provider: 'cloudinary',
    storage_status: 'verified',
    provenance: 'anonymized_copy',
    origin_provenance: 'received',
    received_sha256: receivedSha,
    content_sha256: contentSha,
    human_review_id: reviewId,
    reviewed_sha256: contentSha,
    authorization: 'authenticated_owner',
    actor_key: actor,
    visible_identifiers_reviewed: true,
    mime_type: 'image/png',
    size_bytes: image.length,
    asset_public_id: publicId,
    asset_version: 4,
    delivery_type: 'authenticated',
  };
  const review = {
    schema_version: '1.0.0',
    review_id: reviewId,
    evidence_id: evidenceId,
    subject_kind: 'commercial_quote',
    subject_id: subjectId,
    origin_provenance: 'received',
    received_sha256: receivedSha,
    reviewed_sha256: contentSha,
    authorization: 'authenticated_owner',
    actor_key: actor,
    visible_identifiers_reviewed: true,
  };
  const quote = { quote_id: subjectId, synthetic: 'cal-023', prices: { probe: 1 } };
  const index = {
    subject_id: subjectId,
    subject_kind: 'commercial_quote',
    items: [{
      evidence_id: evidenceId,
      link_id: 'LN-000002',
      state: 'verified',
      received_sha256: receivedSha,
      content_sha256: contentSha,
      provenance: 'anonymized_copy',
    }],
    link_ids: ['LN-000002'],
  };

  function source(overrides: Record<string, string | null> = {}) {
    const files: Record<string, string> = {
      [`data/commercial/quotes/${subjectId}.json`]: JSON.stringify(quote),
      [`data/evidence/commercial/${subjectId}/index.json`]: JSON.stringify(index),
      [`data/evidence/commercial/${subjectId}/manifests/${evidenceId}.json`]: JSON.stringify(manifest),
      [`data/evidence/commercial/${subjectId}/reviews/${reviewId}.json`]: JSON.stringify(review),
      ...overrides,
    };
    return {
      async read(path: string) {
        return Object.prototype.hasOwnProperty.call(files, path) ? files[path] : null;
      },
    };
  }

  function memory() {
    const rows = new Map<string, string>();
    const writes: string[] = [];
    let constraint = '';
    return {
      rows,
      writes,
      async query(sql: string, params?: readonly unknown[]) {
        writes.push(sql);
        if (/\b(UPDATE|DELETE)\b/i.test(sql) && !sql.includes('DROP CONSTRAINT')) {
          throw new Error(`escritura no prevista: ${sql.slice(0, 40)}`);
        }
        if (sql.includes('pg_get_constraintdef')) {
          return constraint ? [{ def: constraint }] : [];
        }
        if (sql.includes('ADD CONSTRAINT read_source_path_check')) {
          constraint = "CHECK (path ~ 'CQ-9000(01|24)')";
        }
        if (sql.includes('SELECT body FROM calibration.read_source')) {
          const body = rows.get(String(params?.[0]));
          return body === undefined ? [] : [{ body }];
        }
        if (sql.includes('INSERT INTO calibration.read_source')) {
          rows.set(String(params?.[0]), String(params?.[1]));
          return [];
        }
        return [];
      },
    };
  }

  it('copia el texto existente y una segunda pasada no escribe', async () => {
    const plan = await prepareCatalogEvidenceProjection(source());
    expect(plan.verified).toBe(1);
    expect(plan.blocked).toEqual([{ subjectId: 'CQ-900024', evidenceId: null, reason: 'missing' }]);
    expect(plan.files[`data/commercial/quotes/${subjectId}.json`]).toContain('"synthetic":"cal-023"');
    expect(catalogEvidenceReadPath(`data/commercial/quotes/${subjectId}.json`)).toBe(true);
    const db = memory();
    const first = await writeCatalogEvidenceProjection(db, plan);
    const mark = db.writes.length;
    const second = await writeCatalogEvidenceProjection(db, plan);
    expect(first.stored).toBe(4);
    expect(second).toMatchObject({ stored: 0, reused: 4 });
    expect(db.writes.slice(mark).some((sql) => /ALTER|INSERT|UPDATE|DELETE/i.test(sql))).toBe(false);
    expect(db.writes.some((sql) => sql.includes('INSERT INTO calibration.line_item'))).toBe(false);
    expect(db.writes.some((sql) => sql.includes('calibration.source_document'))).toBe(false);
  });

  it('bloquea un manifiesto distinto y no lo reemplaza', async () => {
    const plan = await prepareCatalogEvidenceProjection(source());
    const db = memory();
    const path = `data/evidence/commercial/${subjectId}/manifests/${evidenceId}.json`;
    db.rows.set(path, '{"contradiction":true}');
    const written = await writeCatalogEvidenceProjection(db, plan);
    expect(written.blocked).toBeGreaterThan(0);
    expect(db.rows.get(path)).toBe('{"contradiction":true}');
    const humanQuote = { ...quote, synthetic: false, line_items: [{ line_id: 'L1', price_mxn: 10 }] };
    const rejected = await prepareCatalogEvidenceProjection(source({
      [`data/commercial/quotes/${subjectId}.json`]: JSON.stringify(humanQuote),
    }));
    expect(rejected.files).toEqual({});
    expect(rejected.blocked).toContainEqual({ subjectId, evidenceId: null, reason: 'not_catalog' });
  });

  it('entrega la evidencia por el adaptador sin publicar la URL', async () => {
    const plan = await prepareCatalogEvidenceProjection(source());
    const snapshot = {
      documents: [],
      annotations: [],
      photographs: [],
      evidence: null,
      sources: plan.files,
    };
    const postgres = archiveFromHumanSnapshot(snapshot, (locator) => fetchPrivatePhoto(
      locator,
      async () => new Response(image, { status: 200 }),
      () => `https://res.cloudinary.com/example/image/authenticated/s--short--/v${locator.version}/${locator.publicId}.png`,
    ));
    const delivered = await readCalibrationEvidence(postgres, subjectId, evidenceId);
    expect(delivered.mime).toBe('image/png');
    expect(createHash('sha256').update(delivered.bytes).digest('hex')).toBe(contentSha);
    expect(delivered.bytes.length).toBe(image.length);
    expect(JSON.stringify({ bytes: delivered.bytes.length })).not.toContain('cloudinary');
    expect(catalogEvidenceProjectionIsOpen({})).toBe(false);
    await expect(applyCatalogEvidenceProjection({
      PEGAZUZ_ENV: 'staging',
      DB_SYNCHRONIZE: 'false',
      CALIBRATION_READ_STORE: 'shadow',
      CALIBRATION_WRITE_STORE: 'github',
      RAILWAY_SERVICE_NAME: 'pegazuz-backend-staging',
      RAILWAY_ENVIRONMENT_NAME: 'staging',
    }, source(), {
      async query() { return [{ subject_id: 'AF-000001', channel: 'af', corpus: 'human', document_sha256: sha, n: 1, github_revision: 'ab'.repeat(20) }]; },
    }, STAGING_HUMAN_REVISION)).rejects.toThrow(/corte humano/);
  });
});
