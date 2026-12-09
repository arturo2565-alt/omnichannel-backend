import { createHash } from 'node:crypto';
import { evidenceByteTarget, evidenceIndexPath, evidenceReviewMatches, presentEvidenceItems } from './evidence-link';
import { presentSeverityCatalog, presentSeverityIndex, severitySubjectPath, severityZoneForLine, SEVERITY_NORMALIZATION } from './severity-annotation';
import { internalDamageSubjectPath, presentInternalDamage, unspecifiedInternalDamage } from './internal-damage';
import { colorSubjectPath, presentColorIndex } from './color-annotation';
import { paintScopeSubjectPath, presentPaintScope, type PaintScopeView } from './paint-scope-annotation';
import { interventionSubjectPath, presentPartIntervention, type InterventionView } from './part-intervention';
import type { PaintCategory } from './paint-scope';
import { presentVehicle, type VehiclePresentation } from './vehicle-presentation';
import {
  COMMERCIAL_PRESENTATION_PATH,
  PRESENTATION_BYTE_LIMIT,
  REPAIR_PRESENTATION_PATH,
  VISUAL_PRESENTATION_PATH,
  canonicalCommercial,
  canonicalRepairs,
  canonicalVisual,
  parseCommercialPresentation,
  parseRepairPresentation,
  parseVisualPresentation,
  presentationCovers,
  type CommercialPresentationCard,
  type RepairPresentationCard,
  type VisualPresentationCard,
} from './presentation-index';

export { calibrationQueryAccess } from './calibration-access';

/**
 * Consulta de solo lectura. No escribe índices, expedientes ni fotografías.
 * El rol admin existe en el usuario, pero ninguna ruta lo autoriza: el acceso
 * exige owner y un correo incluido en CALIBRATION_READ_ACTORS.
 */

export const CALIBRATION_QUERY_SCAN_LIMIT = 200;
const CASE_ID = /^AF-\d{6}$/;
const REAL_CASE_ID = /^AF-0\d{5}$/;
const PHOTO_ID = /^IMG-\d{6}$/;
const QUOTE_ID = /^CQ-\d{6}$/;
const REPAIR_ID = /^RQ-\d{6}$/;
const WORK_ID = /^(?:AF|RQ)-\d{6}$/;
const RECORDED_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const EVIDENCE_FILTER = new Set(['photographs', 'text', 'pending']);
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const PHONE = /\d{10,}/;
const PLATE = /\b[A-Z]{3}-?\d{3,4}(?:-?[A-Z])?\b/;
const SERVICES = new Set(['exterior_bath', 'bath_with_bodywork', 'color_change']);
const WORK = new Set(['bodywork', 'disassembly', 'interior_frames']);
const TREATMENTS = new Set(['repair_paint', 'paint', 'replace_paint', 'replace', 'mount_and_paint', 'mount', 'other', 'uncertain']);
const EVIDENCE = new Set(['customer_provided', 'visual_inference', 'unknown']);
const COMMERCIAL_EVIDENCE = new Set(['customer_provided', 'unknown']);
const ARCHIVE = new Set(['not_provided', 'pending_private_archive', 'archived_private']);
const REPAIR_LABOR = new Set(['mount_and_paint', 'paint', 'repair', 'mount']);

export class CalibrationQueryError extends Error {
  constructor(readonly code: 'hidden' | 'forbidden' | 'invalid' | 'missing' | 'unavailable') {
    super(code);
    this.name = 'CalibrationQueryError';
  }
}

export type PhotoLocator = {
  publicId: string;
  version: number;
  format: 'jpg' | 'png' | 'webp';
  sha256: string;
};

export type CalibrationArchive = {
  read(path: string): Promise<string | null>;
  photo(locator: PhotoLocator): Promise<Buffer>;
};

export type QueryList = {
  q?: string;
  limit?: string;
  cursor?: string;
  archive?: string;
  service?: string;
  evidence?: string;
  paintCategory?: string;
};

export function calibrationPhotoManifestPath(caseId: string, photoId: string): string | null {
  if (!REAL_CASE_ID.test(caseId) || !PHOTO_ID.test(photoId)) return null;
  const path = `data/photos/${caseId}/${photoId}.json`;
  return calibrationPathAllowed(path) ? path : null;
}

export function calibrationPathAllowed(path: string): boolean {
  if (typeof path !== 'string' || path.length === 0 || path.length > 160) return false;
  if (path.includes('..') || path.includes('\\') || path.includes('?') || path.includes('#') || path.includes('%') || path.includes('\0')) {
    return false;
  }
  if (path.startsWith('data/probes') || path.includes('/probes/')) return false;
  return path === 'data/index.json'
    || path === 'data/commercial/index.json'
    || path === 'data/repairs/index.json'
    || /^data\/cases\/AF-\d{6}\.json$/.test(path)
    || /^data\/photos\/AF-0\d{5}\/IMG-\d{6}\.json$/.test(path)
    || /^data\/commercial\/quotes\/CQ-\d{6}\.json$/.test(path)
    || /^data\/repairs\/quotes\/RQ-\d{6}\.json$/.test(path)
    || /^data\/evidence\/commercial\/CQ-\d{6}\/(?:index\.json|manifests\/EV-\d{6}\.json|reviews\/RV-\d{6}\.json)$/.test(path)
    || /^data\/evidence\/repairs\/RQ-\d{6}\/(?:index\.json|manifests\/EV-\d{6}\.json|reviews\/RV-\d{6}\.json)$/.test(path)
    || path === 'data/evidence/index.json'
    || path === 'data/annotations/severity/index.json'
    || /^data\/annotations\/severity\/visual\/AF-\d{6}\/index\.json$/.test(path)
    || /^data\/annotations\/severity\/repairs\/RQ-\d{6}\/index\.json$/.test(path)
    || path === 'data/annotations/color/index.json'
    || /^data\/annotations\/color\/visual\/AF-\d{6}\/index\.json$/.test(path)
    || /^data\/annotations\/color\/repairs\/RQ-\d{6}\/index\.json$/.test(path)
    || /^data\/annotations\/color\/commercial\/CQ-\d{6}\/index\.json$/.test(path)
    || /^data\/annotations\/paint-scope\/commercial\/CQ-\d{6}\/index\.json$/.test(path)
    || /^data\/annotations\/intervention\/visual\/AF-\d{6}\/index\.json$/.test(path)
    || /^data\/annotations\/intervention\/repairs\/RQ-\d{6}\/index\.json$/.test(path)
    || /^data\/annotations\/internal-damage\/visual\/AF-\d{6}\/index\.json$/.test(path)
    || /^data\/annotations\/internal-damage\/repairs\/RQ-\d{6}\/index\.json$/.test(path)
    || path === VISUAL_PRESENTATION_PATH
    || path === REPAIR_PRESENTATION_PATH
    || path === COMMERCIAL_PRESENTATION_PATH;
}

export async function readCalibrationSummary(archive: CalibrationArchive) {
  const visual = await readVisualIndex(archive);
  const commercial = await readCommercialIndex(archive);
  const repairs = await readRepairIndex(archive);
  const catalog = await readEvidenceCatalog(archive);
  let pending = 0;
  let photos = verifiedEvidenceCount(catalog);
  const cards = await visualCardsIfComplete(archive, visual.ids);
  const evidenceTruncated = cards ? false : visual.ids.length > CALIBRATION_QUERY_SCAN_LIMIT;
  if (cards) {
    for (const card of Object.values(cards)) {
      if (card.archiveStatus === 'pending_private_archive') pending += 1;
      if (card.archiveStatus === 'archived_private') photos += card.photoCount;
    }
  } else {
    for (const id of newestWindow(visual.ids)) {
      const record = await readCaseRecord(archive, id, 'card');
      if (!record) continue;
      if (record.archiveStatus === 'pending_private_archive') pending += 1;
      if (record.archiveStatus === 'archived_private') photos += record.photoCount;
    }
  }
  return {
    repairs: {
      recordCount: visual.ids.length + repairs.opportunityCount,
      caseCount: visual.ids.length,
      opportunityCount: repairs.opportunityCount,
      truncated: false,
    },
    paint: {
      opportunityCount: commercial.opportunityCount,
      quoteCount: commercial.quoteCount,
      truncated: false,
    },
    evidence: {
      photoCount: photos,
      truncated: evidenceTruncated,
    },
    pending: {
      caseCount: pending,
      truncated: evidenceTruncated,
    },
  };
}

export async function listCalibrationCases(archive: CalibrationArchive, query: QueryList) {
  const page = readPage(query, CASE_ID);
  const archiveFilter = readArchiveFilter(query.archive);
  const visual = await readVisualIndex(archive);
  const records: Array<Omit<NonNullable<Awaited<ReturnType<typeof readCaseRecord>>>, 'recordedAt'>> = [];
  for (const id of visual.ids.slice(0, CALIBRATION_QUERY_SCAN_LIMIT)) {
    const record = await readCaseRecord(archive, id, 'card');
    if (!record) continue;
    if (archiveFilter && record.archiveStatus !== archiveFilter) continue;
    if (!matchesQuery(page.q, [record.id, record.make, record.model, record.year])) continue;
    records.push(withoutRecordedAt(record));
  }
  return paginate(records, page, visual.ids.length > CALIBRATION_QUERY_SCAN_LIMIT);
}

export async function readCalibrationCase(archive: CalibrationArchive, caseId: string) {
  if (!CASE_ID.test(caseId)) throw new CalibrationQueryError('invalid');
  const notes = readAnnotationBundle(archive, caseId);
  const record = await readCaseRecord(archive, caseId);
  if (!record) throw new CalibrationQueryError('missing');
  return withoutRecordedAt(applyCaseAnnotations(record, caseId, await notes));
}

export async function listCalibrationOpportunities(archive: CalibrationArchive, query: QueryList) {
  const page = readPage(query, QUOTE_ID);
  const service = readServiceFilter(query.service);
  const paintCategory = readPaintCategoryFilter(query.paintCategory);
  const commercial = await readCommercialIndex(archive);
  const records: {
    headQuoteId: string;
    opportunityKey: string;
    revisionCount: number;
    service: string | null;
    integrity: string;
    make: string | null;
    model: string | null;
    year: number | null;
    presentation: VehiclePresentation;
    quotedMxn: number | null;
    currentColor: string | null;
    paintScope: PaintScopeView | null;
  }[] = [];
  const commercialCards = await commercialCardsIfComplete(archive, headIds(commercial.allRows));
  if (commercialCards) {
    for (const row of commercial.allRows) {
      const headId = row.quoteIds[row.quoteIds.length - 1];
      const card = headId ? commercialCards[headId] : undefined;
      if (!card) continue;
      if (service && card.service !== service) continue;
      if (paintCategory && card.paintCategory !== paintCategory) continue;
      const presentation = presentVehicle({ make: card.make, model: card.model, year: card.year });
      if (!matchesQuery(page.q, [headId, card.opportunityKey, card.make, presentation.make, card.model, card.year, card.service])) continue;
      records.push({
        headQuoteId: headId,
        opportunityKey: card.opportunityKey,
        revisionCount: card.revisionCount,
        service: card.service,
        integrity: card.integrity,
        make: card.make,
        model: card.model,
        year: card.year,
        presentation,
        quotedMxn: card.quotedMxn,
        currentColor: card.currentColor,
        paintScope: card.paintScope as PaintScopeView | null,
      });
    }
    return paginate(records, page, false);
  }
  for (const row of commercial.rows.slice(0, CALIBRATION_QUERY_SCAN_LIMIT)) {
    const detail = await readOpportunity(archive, row);
    if (!detail) continue;
    if (service && detail.service !== service) continue;
    const head = detail.revisions[detail.revisions.length - 1];
    const paintScope = head ? await readPaintScopeView(archive, head.id) : null;
    if (paintCategory && paintScope?.category !== paintCategory) continue;
    if (!matchesQuery(page.q, [
      detail.headQuoteId,
      detail.opportunityKey,
      head?.make,
      head?.presentation.make,
      head?.model,
      head?.year,
      detail.service,
    ])) continue;
    records.push({
      headQuoteId: detail.headQuoteId,
      opportunityKey: detail.opportunityKey,
      revisionCount: detail.revisions.length,
      service: detail.service,
      integrity: detail.integrity,
      make: head?.make ?? null,
      model: head?.model ?? null,
      year: head?.year ?? null,
      presentation: head?.presentation ?? presentVehicle({}),
      quotedMxn: head?.quotedMxn ?? null,
      currentColor: head?.currentColor ?? null,
      paintScope,
    });
  }
  return paginate(records, page, commercial.truncated);
}

export async function listCalibrationRepairs(archive: CalibrationArchive, query: QueryList) {
  const page = readPage(query, REPAIR_ID);
  const repairs = await readRepairIndex(archive);
  const records: {
    headQuoteId: string;
    revisionCount: number;
    integrity: 'complete' | 'incomplete';
    make: string | null;
    model: string | null;
    year: number | null;
    presentation: VehiclePresentation;
    quotedMxn: number | null;
    evidence: 'text_only';
    photoStatus: 'not_provided';
  }[] = [];
  const repairCards = await repairCardsIfComplete(archive, headIds(repairs.allRows));
  if (repairCards) {
    for (const row of repairs.allRows) {
      const headId = row.quoteIds[row.quoteIds.length - 1];
      const card = headId ? repairCards[headId] : undefined;
      if (!card) continue;
      const presentation = presentVehicle({ make: card.make, model: card.model, year: card.year });
      if (!matchesQuery(page.q, [headId, card.make, presentation.make, card.model, card.year, ...card.parts])) continue;
      records.push({
        headQuoteId: headId,
        revisionCount: card.revisionCount,
        integrity: card.integrity,
        make: card.make,
        model: card.model,
        year: card.year,
        presentation,
        quotedMxn: card.quotedTotalMxn,
        evidence: 'text_only',
        photoStatus: 'not_provided',
      });
    }
    return paginate(records, page, false);
  }
  for (const row of repairs.rows.slice(0, CALIBRATION_QUERY_SCAN_LIMIT)) {
    const detail = await readRepairOpportunity(archive, row);
    if (!detail) continue;
    const head = detail.revisions[detail.revisions.length - 1];
    if (!matchesQuery(page.q, [
      detail.headQuoteId,
      head?.make,
      head?.presentation.make,
      head?.model,
      head?.year,
      ...(head?.lines ?? []).map((line) => line.part),
    ])) continue;
    records.push({
      headQuoteId: detail.headQuoteId,
      revisionCount: detail.revisions.length,
      integrity: detail.integrity,
      make: head?.make ?? null,
      model: head?.model ?? null,
      year: head?.year ?? null,
      presentation: head?.presentation ?? presentVehicle({}),
      quotedMxn: head?.quotedTotalMxn ?? null,
      evidence: 'text_only',
      photoStatus: 'not_provided',
    });
  }
  return paginate(records, page, repairs.truncated);
}

export async function listCalibrationRepairWork(archive: CalibrationArchive, query: QueryList) {
  const page = readPage(query, WORK_ID);
  const evidenceFilter = readEvidenceFilter(query.evidence);
  const visual = await readVisualIndex(archive);
  const repairs = await readRepairIndex(archive);
  const catalog = await readEvidenceCatalog(archive);
  const records: RepairWorkItem[] = [];
  const visualCards = await visualCardsIfComplete(archive, visual.ids);
  const repairCards = await repairCardsIfComplete(archive, headIds(repairs.allRows));
  if (visualCards && repairCards) {
    for (const [id, card] of Object.entries(visualCards)) {
      const evidence = caseEvidence(card.archiveStatus);
      if (evidenceFilter && evidence !== evidenceFilter) continue;
      if (!matchesQuery(page.q, [id, card.make, card.model, card.year])) continue;
      records.push({
        contract: 'visual',
        id,
        evidence,
        integrity: card.integrity,
        make: card.make,
        model: card.model,
        year: card.year,
        quotedTotalMxn: card.quotedTotalMxn,
        recordedAt: card.recordedAt,
      });
    }
    for (const [id, card] of Object.entries(repairCards)) {
      const evidence = catalogEvidence(catalog.repairs[id]);
      if (evidenceFilter && evidence !== evidenceFilter) continue;
      const presentation = presentVehicle({ make: card.make, model: card.model, year: card.year });
      if (!matchesQuery(page.q, [id, card.make, presentation.make, card.model, card.year, ...card.parts])) continue;
      records.push({
        contract: 'repair',
        id,
        evidence,
        integrity: card.integrity,
        make: card.make,
        model: card.model,
        year: card.year,
        presentation,
        quotedMxn: card.quotedTotalMxn,
        revisionCount: card.revisionCount,
        recordedAt: card.recordedAt,
      });
    }
    records.sort(compareRepairWork);
    return paginate(records.map(withoutRecordedAt), page, false);
  }
  for (const id of newestWindow(visual.ids)) {
    const record = await readCaseRecord(archive, id, 'card');
    if (!record) continue;
    const evidence = caseEvidence(record.archiveStatus);
    if (evidenceFilter && evidence !== evidenceFilter) continue;
    if (!matchesQuery(page.q, [record.id, record.make, record.model, record.year])) continue;
    records.push({
      contract: 'visual',
      id: record.id,
      evidence,
      integrity: record.integrity,
      make: record.make,
      model: record.model,
      year: record.year,
      quotedTotalMxn: record.quotedTotalMxn,
      recordedAt: record.recordedAt,
    });
  }
  for (const row of newestWindow(repairs.allRows)) {
    const detail = await readRepairOpportunity(archive, row);
    if (!detail) continue;
    const head = detail.revisions[detail.revisions.length - 1];
    const evidence = catalogEvidence(catalog.repairs[detail.headQuoteId]);
    if (evidenceFilter && evidence !== evidenceFilter) continue;
    if (!matchesQuery(page.q, [
      detail.headQuoteId,
      head?.make,
      head?.presentation.make,
      head?.model,
      head?.year,
      ...(head?.lines ?? []).map((line) => line.part),
    ])) continue;
    records.push({
      contract: 'repair',
      id: detail.headQuoteId,
      evidence,
      integrity: detail.integrity,
      make: head?.make ?? null,
      model: head?.model ?? null,
      year: head?.year ?? null,
      presentation: head?.presentation ?? presentVehicle({}),
      quotedMxn: head?.quotedTotalMxn ?? null,
      revisionCount: detail.revisions.length,
      recordedAt: head?.recordedAt ?? '',
    });
  }
  records.sort(compareRepairWork);
  const visible = records.map(withoutRecordedAt);
  return paginate(
    visible,
    page,
    visual.ids.length > CALIBRATION_QUERY_SCAN_LIMIT || repairs.allRows.length > CALIBRATION_QUERY_SCAN_LIMIT,
  );
}

export async function readCalibrationRepair(archive: CalibrationArchive, quoteId: string) {
  if (!REPAIR_ID.test(quoteId)) throw new CalibrationQueryError('invalid');
  const repairs = await readRepairIndex(archive);
  const row = repairs.allRows.find((item) => item.quoteIds.includes(quoteId));
  if (!row) throw new CalibrationQueryError('missing');
  const detail = await readRepairOpportunity(archive, row);
  if (!detail) throw new CalibrationQueryError('missing');
  return {
    ...detail,
    revisions: await Promise.all(detail.revisions.map(async (revision) => {
      const [severity, color, intervention, damage] = await Promise.all([
        withLineSeverity(archive, revision, revision.id),
        withColorAnnotation(archive, revision, revision.id),
        withIntervention(archive, revision, revision.id),
        withInternalDamage(archive, revision, revision.id),
      ]);
      return withoutRecordedAt({
        ...severity,
        colorAnnotation: color.colorAnnotation,
        intervention: intervention.intervention,
        internalDamage: damage.internalDamage,
      });
    })),
  };
}

export async function listCalibrationSeverity(
  archive: CalibrationArchive,
  query: { part?: string; treatment?: string; severity?: string; validation?: string; evidence?: string; limit?: string },
) {
  const limit = query.limit == null || query.limit === '' ? 20 : Number(query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new CalibrationQueryError('invalid');
  const part = query.part?.trim().toLowerCase() ?? '';
  if (part.length > 80) throw new CalibrationQueryError('invalid');
  const treatment = query.treatment ?? '';
  const severity = query.severity ?? '';
  const validation = query.validation ?? '';
  const evidenceKind = query.evidence ?? '';
  if (treatment && !new Set([...TREATMENTS, 'repair', 'mount_and_paint', 'mount']).has(treatment)) throw new CalibrationQueryError('invalid');
  const operationalSeverity = new Set(['leve', 'medio', 'fuerte']);
  if (severity && severity !== 'unknown' && !operationalSeverity.has(severity)) {
    throw new CalibrationQueryError('invalid');
  }
  if (validation && !['proposed', 'validated', 'unknown'].includes(validation)) throw new CalibrationQueryError('invalid');
  if (evidenceKind && !['photographs', 'text_only', 'not_provided'].includes(evidenceKind)) throw new CalibrationQueryError('invalid');
  const text = await readText(archive, 'data/annotations/severity/index.json');
  const records = text ? presentSeverityCatalog(text) : [];
  const matched = records.filter((item) => {
    if (part && !item.part.toLowerCase().includes(part)) return false;
    if (treatment && item.treatment !== treatment) return false;
    if (severity === 'unknown' && item.level != null) return false;
    if (operationalSeverity.has(severity) && item.effectiveSeverityV2 !== severity) return false;
    if (validation && item.status !== validation) return false;
    if (evidenceKind && item.evidenceKind !== evidenceKind) return false;
    return true;
  });
  return {
    items: matched.slice(0, limit).map((item) => ({
      id: `${item.subjectId}:${item.lineId}`,
      subjectId: item.subjectId,
      subjectKind: item.subjectKind,
      lineId: item.lineId,
      part: item.part,
      treatment: item.treatment,
      level: item.level,
      effectiveSeverityV2: item.effectiveSeverityV2,
      normalizedLevel: item.normalizedLevel,
      normalization: item.level ? SEVERITY_NORMALIZATION : null,
      status: item.status,
      provenance: item.provenance,
      scaleVersion: item.scaleVersion,
      evidenceKind: item.evidenceKind,
      zoneId: item.zoneId,
      inferenceMethod: item.inferenceMethod,
    })),
    limit,
    truncated: matched.length > limit,
  };
}

export async function readCalibrationQuote(archive: CalibrationArchive, quoteId: string) {
  if (!QUOTE_ID.test(quoteId)) throw new CalibrationQueryError('invalid');
  const commercial = await readCommercialIndex(archive);
  const row = commercial.rows.find((item) => item.quoteIds.includes(quoteId));
  if (!row) throw new CalibrationQueryError('missing');
  const detail = await readOpportunity(archive, row);
  if (!detail) throw new CalibrationQueryError('missing');
  return {
    ...detail,
    revisions: await Promise.all(detail.revisions.map(async (revision) => {
      const [color, scoped] = await Promise.all([
        withColorAnnotation(archive, revision, revision.id),
        withPaintScope(archive, revision, revision.id),
      ]);
      return { ...color, paintScope: scoped.paintScope };
    })),
  };
}

export async function listCalibrationEvidence(archive: CalibrationArchive, subjectId: string) {
  if (!(await evidenceSubjectExists(archive, subjectId))) throw new CalibrationQueryError('missing');
  const text = await readText(archive, evidenceIndexPath(subjectId));
  const items = text ? presentEvidenceItems(text, subjectId) : [];
  return {
    subjectId,
    items: items.map((item) => ({
      id: item.evidence_id,
      state: item.state,
      provenance: item.provenance,
    })),
  };
}

export async function readCalibrationEvidence(
  archive: CalibrationArchive,
  subjectId: string,
  evidenceId: string,
): Promise<{ mime: 'image/jpeg' | 'image/png' | 'image/webp'; bytes: Buffer }> {
  if (!/^EV-\d{6}$/.test(evidenceId)) throw new CalibrationQueryError('invalid');
  if (!(await evidenceSubjectExists(archive, subjectId))) throw new CalibrationQueryError('missing');
  const indexText = await readText(archive, evidenceIndexPath(subjectId));
  const item = (indexText ? presentEvidenceItems(indexText, subjectId) : [])
    .find((entry) => entry.evidence_id === evidenceId);
  if (!item || item.state !== 'verified') throw new CalibrationQueryError('missing');
  const folder = subjectId.startsWith('CQ-') ? 'commercial' : 'repairs';
  const manifest = await readText(archive, `data/evidence/${folder}/${subjectId}/manifests/${evidenceId}.json`);
  const target = manifest ? evidenceByteTarget(manifest, subjectId, evidenceId) : null;
  if (!target || item.content_sha256 !== target.sha256) throw new CalibrationQueryError('missing');
  const review = await readText(archive, `data/evidence/${folder}/${subjectId}/reviews/${target.reviewId}.json`);
  if (!review || !evidenceReviewMatches(review, subjectId, target.reviewId, target.sha256, evidenceId, target.actorKey, target.receivedSha256)) {
    throw new CalibrationQueryError('missing');
  }
  let bytes: Buffer;
  try {
    bytes = await archive.photo(target);
  } catch {
    throw new CalibrationQueryError('unavailable');
  }
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > 5_242_880) {
    throw new CalibrationQueryError('unavailable');
  }
  if (createHash('sha256').update(bytes).digest('hex') !== target.sha256) {
    throw new CalibrationQueryError('unavailable');
  }
  return { mime: target.mime, bytes };
}

export async function readCalibrationPhoto(
  archive: CalibrationArchive,
  caseId: string,
  photoId: string,
): Promise<{ mime: 'image/jpeg' | 'image/png' | 'image/webp'; bytes: Buffer }> {
  if (!calibrationPhotoManifestPath(caseId, photoId)) throw new CalibrationQueryError('invalid');
  const manifest = await readPhotoManifest(archive, caseId, photoId);
  if (!manifest?.locator) throw new CalibrationQueryError('missing');
  let bytes: Buffer;
  try {
    bytes = await archive.photo(manifest.locator);
  } catch {
    throw new CalibrationQueryError('unavailable');
  }
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > 5_242_880) {
    throw new CalibrationQueryError('unavailable');
  }
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== manifest.locator.sha256) throw new CalibrationQueryError('unavailable');
  return { mime: manifest.mime, bytes };
}

async function withPaintScope<T>(archive: CalibrationArchive, record: T, subjectId: string): Promise<T & { paintScope: PaintScopeView | null }> {
  return { ...record, paintScope: await readPaintScopeView(archive, subjectId) };
}

async function readPaintScopeView(archive: CalibrationArchive, subjectId: string): Promise<PaintScopeView | null> {
  try {
    const text = await readText(archive, paintScopeSubjectPath(subjectId));
    return text ? presentPaintScope(text, subjectId) : null;
  } catch {
    return null;
  }
}

async function withIntervention<T>(archive: CalibrationArchive, record: T, subjectId: string): Promise<T & { intervention: InterventionView | null }> {
  let intervention: InterventionView | null = null;
  try {
    const text = await readText(archive, interventionSubjectPath(subjectId));
    intervention = text ? presentPartIntervention(text, subjectId) : null;
  } catch {
    intervention = null;
  }
  return { ...record, intervention };
}

async function withInternalDamage<T>(archive: CalibrationArchive, record: T, subjectId: string): Promise<T & { internalDamage: ReturnType<typeof presentInternalDamage> }> {
  if (!subjectId.startsWith('AF-') && !subjectId.startsWith('RQ-')) return { ...record, internalDamage: unspecifiedInternalDamage() };
  try {
    const text = await readText(archive, internalDamageSubjectPath(subjectId));
    return { ...record, internalDamage: presentInternalDamage(text, subjectId) };
  } catch {
    return { ...record, internalDamage: unspecifiedInternalDamage() };
  }
}

async function withColorAnnotation<T>(archive: CalibrationArchive, record: T, subjectId: string): Promise<T & { colorAnnotation: ReturnType<typeof presentColorIndex>[number] | null }> {
  let colorAnnotation: ReturnType<typeof presentColorIndex>[number] | null = null;
  try {
    const text = await readText(archive, colorSubjectPath(subjectId));
    colorAnnotation = text ? presentColorIndex(text, subjectId)[0] ?? null : null;
  } catch {
    colorAnnotation = null;
  }
  return { ...record, colorAnnotation };
}

async function readAnnotationBundle(archive: CalibrationArchive, subjectId: string): Promise<{
  severity: string | null;
  color: string | null;
  intervention: string | null;
  damage: string | null;
}> {
  const [severity, color, intervention, damage] = await Promise.all([
    readAnnotationText(archive, severitySubjectPath(subjectId)),
    readAnnotationText(archive, colorSubjectPath(subjectId)),
    readAnnotationText(archive, interventionSubjectPath(subjectId)),
    readAnnotationText(archive, internalDamageSubjectPath(subjectId)),
  ]);
  return { severity, color, intervention, damage };
}

async function readAnnotationText(archive: CalibrationArchive, path: string): Promise<string | null> {
  try {
    return await readText(archive, path);
  } catch {
    return null;
  }
}

function applyCaseAnnotations<T extends { lines: Array<{ lineId: string | null }> }>(
  record: T,
  subjectId: string,
  notes: { severity: string | null; color: string | null; intervention: string | null; damage: string | null },
) {
  const severityNotes = safely(() => (notes.severity ? presentSeverityIndex(notes.severity, subjectId) : []), []);
  const anchors = new Set<string>();
  return {
    ...record,
    lines: record.lines.map((line) => {
      const zoneId = severityZoneForLine(line);
      const anchor = zoneId != null && !anchors.has(zoneId);
      if (zoneId && anchor) anchors.add(zoneId);
      return {
        ...line,
        severityZone: zoneId,
        severityAnchor: anchor,
        severityAnnotation: zoneId ? severityNotes.find((item) => item.zoneId === zoneId) ?? null : null,
      };
    }),
    colorAnnotation: safely(() => (notes.color ? presentColorIndex(notes.color, subjectId)[0] ?? null : null), null),
    intervention: safely(() => (notes.intervention ? presentPartIntervention(notes.intervention, subjectId) : null), null),
    internalDamage: subjectId.startsWith('AF-') || subjectId.startsWith('RQ-')
      ? safely(() => presentInternalDamage(notes.damage, subjectId), unspecifiedInternalDamage())
      : unspecifiedInternalDamage(),
  };
}

function safely<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

async function withLineSeverity<T extends { lines: Array<{ lineId: string | null }> }>(
  archive: CalibrationArchive,
  record: T,
  subjectId: string,
): Promise<T> {
  let notes: ReturnType<typeof presentSeverityIndex> = [];
  try {
    const text = await readText(archive, severitySubjectPath(subjectId));
    notes = text ? presentSeverityIndex(text, subjectId) : [];
  } catch {
    notes = [];
  }
  const anchors = new Set<string>();
  return {
    ...record,
    lines: record.lines.map((line) => {
      const zoneId = severityZoneForLine(line);
      const anchor = zoneId != null && !anchors.has(zoneId);
      if (zoneId && anchor) anchors.add(zoneId);
      return {
        ...line,
        severityZone: zoneId,
        severityAnchor: anchor,
        severityAnnotation: zoneId ? notes.find((item) => item.zoneId === zoneId) ?? null : null,
      };
    }),
  };
}

export async function capturePresentationIndex(archive: CalibrationArchive): Promise<{
  visual: { document: string | null; complete: boolean; missing: string[] };
  repairs: { document: string | null; complete: boolean; missing: string[] };
  commercial: { document: string | null; complete: boolean; missing: string[] };
}> {
  const visual = await readVisualIndex(archive);
  const repairs = await readRepairIndex(archive);
  const commercial = await readCommercialIndex(archive);
  const visualCards: Record<string, VisualPresentationCard> = {};
  const visualMissing: string[] = [];
  for (const id of visual.ids) {
    const record = await readCaseRecord(archive, id, 'card');
    if (!record) {
      visualMissing.push(id);
      continue;
    }
    visualCards[id] = {
      make: record.make,
      model: record.model,
      year: record.year,
      archiveStatus: record.archiveStatus,
      integrity: record.integrity,
      quotedTotalMxn: record.quotedTotalMxn,
      photoCount: record.photoCount,
      lineCount: record.lineCount,
      recordedAt: record.recordedAt,
    };
  }
  const repairCards: Record<string, RepairPresentationCard> = {};
  const repairMissing: string[] = [];
  for (const row of repairs.allRows) {
    const detail = await readRepairOpportunity(archive, row);
    const headId = row.quoteIds[row.quoteIds.length - 1];
    const head = detail?.revisions[detail.revisions.length - 1];
    if (!detail || !head || !headId) {
      if (headId) repairMissing.push(headId);
      continue;
    }
    repairCards[headId] = {
      make: head.make,
      model: head.model,
      year: head.year,
      quotedTotalMxn: head.quotedTotalMxn,
      revisionCount: detail.revisions.length,
      integrity: detail.integrity,
      recordedAt: head.recordedAt,
      parts: head.lines.map((line) => line.part),
    };
  }
  const commercialCards: Record<string, CommercialPresentationCard> = {};
  const commercialMissing: string[] = [];
  for (const row of commercial.allRows) {
    const detail = await readOpportunity(archive, row);
    const headId = row.quoteIds[row.quoteIds.length - 1];
    const head = detail?.revisions[detail.revisions.length - 1];
    if (!detail || !head || !headId) {
      if (headId) commercialMissing.push(headId);
      continue;
    }
    const paintScope = await readPaintScopeView(archive, head.id);
    commercialCards[headId] = {
      opportunityKey: detail.opportunityKey,
      make: head.make,
      model: head.model,
      year: head.year,
      service: detail.service,
      quotedMxn: head.quotedMxn,
      currentColor: head.currentColor,
      revisionCount: detail.revisions.length,
      integrity: detail.integrity === 'complete' ? 'complete' : 'incomplete',
      recordedAt: '',
      paintCategory: paintScope?.category ?? null,
      paintScope: paintScope ? { ...paintScope } : null,
    };
  }
  return {
    visual: finishCollection(visualCards, visualMissing, canonicalVisual),
    repairs: finishCollection(repairCards, repairMissing, canonicalRepairs),
    commercial: finishCollection(commercialCards, commercialMissing, canonicalCommercial),
  };
}

function finishCollection<T>(
  cards: Record<string, T>,
  missing: string[],
  canonical: (cards: Record<string, T>) => string,
): { document: string | null; complete: boolean; missing: string[] } {
  const complete = missing.length === 0;
  return { document: complete ? canonical(cards) : null, complete, missing };
}

function headIds(rows: Array<{ quoteIds: string[] }>): string[] {
  return rows.flatMap((row) => {
    const head = row.quoteIds[row.quoteIds.length - 1];
    return head ? [head] : [];
  });
}

async function visualCardsIfComplete(
  archive: CalibrationArchive,
  ids: readonly string[],
): Promise<Record<string, VisualPresentationCard> | null> {
  return cardsIfComplete(archive, VISUAL_PRESENTATION_PATH, ids, parseVisualPresentation);
}

async function repairCardsIfComplete(
  archive: CalibrationArchive,
  ids: readonly string[],
): Promise<Record<string, RepairPresentationCard> | null> {
  return cardsIfComplete(archive, REPAIR_PRESENTATION_PATH, ids, parseRepairPresentation);
}

async function commercialCardsIfComplete(
  archive: CalibrationArchive,
  ids: readonly string[],
): Promise<Record<string, CommercialPresentationCard> | null> {
  return cardsIfComplete(archive, COMMERCIAL_PRESENTATION_PATH, ids, parseCommercialPresentation);
}

async function cardsIfComplete<T>(
  archive: CalibrationArchive,
  path: string,
  ids: readonly string[],
  parse: (text: string) => { cards: Record<string, T> } | null,
): Promise<Record<string, T> | null> {
  const text = await readPresentationText(archive, path);
  if (text == null) return presentationCovers(null, ids) ? {} : null;
  const parsed = parse(text);
  if (!parsed || !presentationCovers(parsed.cards, ids)) return null;
  return parsed.cards;
}

async function readPresentationText(archive: CalibrationArchive, path: string): Promise<string | null> {
  if (!calibrationPathAllowed(path)) return null;
  try {
    const text = await archive.read(path);
    if (text == null || text.length > PRESENTATION_BYTE_LIMIT) return null;
    return text;
  } catch {
    return null;
  }
}

async function readText(archive: CalibrationArchive, path: string): Promise<string | null> {
  if (!calibrationPathAllowed(path)) throw new CalibrationQueryError('unavailable');
  try {
    const text = await archive.read(path);
    if (text == null) return null;
    if (text.length > 262_144) throw new CalibrationQueryError('unavailable');
    return text;
  } catch (err) {
    if (err instanceof CalibrationQueryError) throw err;
    throw new CalibrationQueryError('unavailable');
  }
}

async function readJson(archive: CalibrationArchive, path: string): Promise<unknown | null> {
  const text = await readText(archive, path);
  if (text == null) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

async function readVisualIndex(archive: CalibrationArchive): Promise<{ ids: string[] }> {
  const parsed = await readJson(archive, 'data/index.json');
  const cases = objectOf(parsed)?.cases;
  if (!cases || typeof cases !== 'object' || Array.isArray(cases)) return { ids: [] };
  return { ids: Object.keys(cases).filter((id) => CASE_ID.test(id)).sort() };
}

async function readCommercialIndex(archive: CalibrationArchive) {
  return readOpportunityIndex(archive, 'data/commercial/index.json', QUOTE_ID);
}

async function readRepairIndex(archive: CalibrationArchive) {
  return readOpportunityIndex(archive, 'data/repairs/index.json', REPAIR_ID);
}

async function readOpportunityIndex(archive: CalibrationArchive, path: string, pattern: RegExp) {
  const parsed = await readJson(archive, path);
  const opportunities = objectOf(parsed)?.opportunities;
  const empty = { rows: [] as OpportunityRow[], allRows: [] as OpportunityRow[], opportunityCount: 0, quoteCount: 0, truncated: false };
  if (!opportunities || typeof opportunities !== 'object' || Array.isArray(opportunities)) return empty;
  const entries = Object.entries(opportunities);
  const allRows = entries.flatMap(([key, value]) => {
    const safeKey = cleanText(key, 150);
    const ids = Array.isArray(objectOf(value)?.quote_ids)
      ? (objectOf(value)?.quote_ids as unknown[]).filter((id): id is string => typeof id === 'string' && pattern.test(id))
      : [];
    if (!safeKey || ids.length === 0) return [];
    return [{ key: safeKey, quoteIds: ids }];
  });
  return {
    rows: allRows.slice(0, CALIBRATION_QUERY_SCAN_LIMIT),
    allRows,
    opportunityCount: allRows.length,
    quoteCount: allRows.reduce((sum, row) => sum + row.quoteIds.length, 0),
    truncated: entries.length > CALIBRATION_QUERY_SCAN_LIMIT,
  };
}

async function readCaseRecord(archive: CalibrationArchive, caseId: string, depth: 'card' | 'detail' = 'detail') {
  const parsed = objectOf(await readJson(archive, `data/cases/${caseId}.json`));
  if (!parsed || parsed.case_id !== caseId) return null;
  const vehicle = objectOf(parsed.vehicle) ?? {};
  const lines = Array.isArray(parsed.line_items) ? parsed.line_items.flatMap(readLine) : [];
  const refs = Array.isArray(parsed.photo_refs)
    ? parsed.photo_refs.filter((id): id is string => typeof id === 'string' && PHOTO_ID.test(id))
    : [];
  const archiveStatus = ARCHIVE.has(String(parsed.photo_archive_status))
    ? String(parsed.photo_archive_status) as 'not_provided' | 'pending_private_archive' | 'archived_private'
    : 'pending_private_archive';
  const observations = Array.isArray(parsed.visual_observations)
    ? parsed.visual_observations.flatMap((item) => {
      const text = cleanText(item, 240);
      return text ? [text] : [];
    })
    : [];
  const photos = depth === 'detail'
    ? await Promise.all(refs.map((id) => readPhotoSummary(archive, caseId, id, refs)))
    : [];
  const droppedObservation = Array.isArray(parsed.visual_observations)
    && observations.length !== parsed.visual_observations.length;
  const dropped = droppedObservation || lines.length !== (Array.isArray(parsed.line_items) ? parsed.line_items.length : 0);
  const integrity = depth === 'detail'
    ? visualIntegrity(archiveStatus, refs, photos, dropped)
    : cardIntegrity(archiveStatus, refs, dropped);
  return {
    id: caseId,
    make: identityText(vehicle.make, vehicle.make_evidence),
    model: identityText(vehicle.model, vehicle.model_evidence),
    year: identityYear(vehicle.year, vehicle.year_evidence),
    variant: identityText(vehicle.variant, vehicle.variant_evidence),
    makeEvidence: evidence(vehicle.make_evidence),
    modelEvidence: evidence(vehicle.model_evidence),
    yearEvidence: evidence(vehicle.year_evidence),
    archiveStatus,
    integrity,
    evidenceQuality: classifyEvidenceQuality({
      archiveStatus,
      integrity,
      photoCount: refs.length,
      observations,
    }),
    lineCount: lines.length,
    photoCount: refs.length,
    quotedTotalMxn: lines.reduce((sum, line) => sum + line.priceMxn, 0),
    lines,
    observations,
    photos,
    recordedAt: recordedStamp(parsed.updated_at) || recordedStamp(parsed.created_at),
  };
}

async function readPhotoSummary(
  archive: CalibrationArchive,
  caseId: string,
  photoId: string,
  refs: string[],
) {
  const manifest = await readPhotoManifest(archive, caseId, photoId, refs);
  if (!manifest) return { id: photoId, status: 'missing' as const, bytes: null, verified: false };
  return {
    id: photoId,
    status: manifest.locator ? 'verified' as const : 'unverified' as const,
    bytes: manifest.bytes,
    verified: Boolean(manifest.locator),
  };
}

async function readPhotoManifest(
  archive: CalibrationArchive,
  caseId: string,
  photoId: string,
  knownRefs?: string[],
): Promise<{
  mime: 'image/jpeg' | 'image/png' | 'image/webp';
  bytes: number | null;
  locator: PhotoLocator | null;
} | null> {
  const path = calibrationPhotoManifestPath(caseId, photoId);
  if (!path) return null;
  const refs = knownRefs ?? await photoRefsOf(archive, caseId);
  if (!refs?.includes(photoId)) return null;
  const parsed = objectOf(await readJson(archive, path));
  if (!parsed || parsed.photo_id !== photoId || parsed.case_id !== caseId) return null;
  const mime = parsed.mime_type === 'image/jpeg' || parsed.mime_type === 'image/png' || parsed.mime_type === 'image/webp'
    ? parsed.mime_type
    : null;
  const sha = typeof parsed.content_sha256 === 'string' && /^[a-f0-9]{64}$/.test(parsed.content_sha256)
    ? parsed.content_sha256
    : null;
  const bytes = Number.isInteger(parsed.size_bytes) && Number(parsed.size_bytes) > 0 ? Number(parsed.size_bytes) : null;
  const publicId = typeof parsed.asset_public_id === 'string' ? parsed.asset_public_id : '';
  const version = Number(parsed.asset_version);
  const format = mime === 'image/jpeg' ? 'jpg' : mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : null;
  const owned = Boolean(
    mime && sha && format
    && parsed.storage_provider === 'cloudinary'
    && parsed.storage_status === 'verified'
    && parsed.delivery_type === 'authenticated'
    && Number.isInteger(version) && version > 0
    && publicId === `pegazuz_calibration/${caseId}/${sha.slice(0, 32)}`
    && !publicId.includes('probe')
    && !publicId.includes('AF-900'),
  );
  return {
    mime: mime ?? 'image/jpeg',
    bytes,
    locator: owned && sha && format ? { publicId, version, format, sha256: sha } : null,
  };
}

async function readOpportunity(
  archive: CalibrationArchive,
  row: { key: string; quoteIds: string[] },
) {
  const revisions: NonNullable<Awaited<ReturnType<typeof readQuoteRecord>>>[] = [];
  for (const id of row.quoteIds) {
    const quote = await readQuoteRecord(archive, id);
    if (quote) revisions.push(quote);
  }
  if (revisions.length === 0) return null;
  const chainBroken = revisions.some((quote, index) => quote.revision !== index + 1);
  return {
    headQuoteId: row.quoteIds[row.quoteIds.length - 1],
    opportunityKey: row.key,
    service: revisions[revisions.length - 1]?.service ?? null,
    integrity: chainBroken || revisions.some((quote) => quote.integrity === 'incomplete') ? 'incomplete' : 'complete',
    revisions,
  };
}

async function readQuoteRecord(archive: CalibrationArchive, quoteId: string) {
  const parsed = objectOf(await readJson(archive, `data/commercial/quotes/${quoteId}.json`));
  if (!parsed || parsed.quote_id !== quoteId) return null;
  const vehicle = objectOf(parsed.vehicle) ?? {};
  const colors = objectOf(parsed.colors) ?? {};
  const prices = objectOf(parsed.prices) ?? {};
  const quoted = readPrice(objectOf(prices.quoted), true);
  const contracted = readPrice(objectOf(prices.contracted), false);
  const collected = readPrice(objectOf(prices.collected), false);
  const service = SERVICES.has(String(parsed.service)) ? String(parsed.service) : null;
  const workScope = Array.isArray(parsed.work_scope)
    ? parsed.work_scope.filter((item): item is string => typeof item === 'string' && WORK.has(item))
    : [];
  const incomplete = !service || !quoted || parsed.status !== 'human_verified';
  const identity = readPresentedIdentity(vehicle);
  return {
    id: quoteId,
    revision: Number.isInteger(parsed.revision) ? Number(parsed.revision) : null,
    service,
    ...identity,
    currentColor: identityText(colors.current, colors.current_evidence, COMMERCIAL_EVIDENCE),
    requestedColor: identityText(colors.requested, colors.requested_evidence, COMMERCIAL_EVIDENCE),
    workScope,
    quotedMxn: quoted?.amount ?? null,
    quotedValidation: quoted?.validation ?? null,
    contractedMxn: contracted?.amount ?? null,
    contractedValidation: contracted?.validation ?? null,
    collectedMxn: collected?.amount ?? null,
    collectedValidation: collected?.validation ?? null,
    integrity: incomplete ? 'incomplete' as const : 'complete' as const,
  };
}

async function readRepairOpportunity(
  archive: CalibrationArchive,
  row: { key: string; quoteIds: string[] },
) {
  const revisions: NonNullable<Awaited<ReturnType<typeof readRepairQuoteRecord>>>[] = [];
  for (const id of row.quoteIds) {
    const quote = await readRepairQuoteRecord(archive, id);
    if (quote) revisions.push(quote);
  }
  if (revisions.length === 0) return null;
  const chainBroken = revisions.some((quote, index) => quote.revision !== index + 1)
    || revisions.length !== row.quoteIds.length;
  return {
    headQuoteId: row.quoteIds[row.quoteIds.length - 1],
    evidence: 'text_only' as const,
    photoStatus: 'not_provided' as const,
    integrity: chainBroken || revisions.some((quote) => quote.integrity === 'incomplete') ? 'incomplete' as const : 'complete' as const,
    revisions,
  };
}

async function readRepairQuoteRecord(archive: CalibrationArchive, quoteId: string) {
  const parsed = objectOf(await readJson(archive, `data/repairs/quotes/${quoteId}.json`));
  if (!parsed || parsed.quote_id !== quoteId) return null;
  const vehicle = objectOf(parsed.vehicle) ?? {};
  const rawLines = Array.isArray(parsed.lines) ? parsed.lines : [];
  const lines = rawLines.flatMap(readRepairLine);
  const rawConditions = Array.isArray(parsed.conditions) ? parsed.conditions : [];
  const conditions = rawConditions.flatMap((item) => {
    const text = cleanText(item, 240);
    return text ? [text] : [];
  });
  const quotedTotal = Number(parsed.quoted_total_mxn);
  const quotedSum = lines.reduce((sum, line) => sum + line.quotedMxn, 0);
  const totalMatches = Number.isInteger(quotedTotal) && quotedTotal >= 1 && quotedTotal === quotedSum;
  const declared = parsed.evidence === 'text_only'
    && parsed.photo_status === 'not_provided'
    && parsed.status === 'human_verified'
    && Number.isInteger(parsed.revision)
    && Number(parsed.revision) >= 1;
  const dropped = lines.length !== rawLines.length || conditions.length !== rawConditions.length;
  return {
    id: quoteId,
    revision: Number.isInteger(parsed.revision) ? Number(parsed.revision) : null,
    ...readPresentedIdentity(vehicle),
    lines,
    conditions,
    quotedTotalMxn: totalMatches ? quotedTotal : null,
    integrity: declared && totalMatches && !dropped && lines.length > 0 ? 'complete' as const : 'incomplete' as const,
    recordedAt: recordedStamp(parsed.recorded_at),
  };
}

function readRepairLine(value: unknown) {
  const line = objectOf(value);
  if (!line) return [];
  const part = cleanText(line.part, 80);
  const lineId = cleanText(line.line_id, 8);
  const role = line.role === 'part' || line.role === 'labor' ? line.role : null;
  const labor = line.labor == null ? null : (REPAIR_LABOR.has(String(line.labor)) ? String(line.labor) : null);
  const prices = objectOf(line.prices);
  const quoted = readPrice(objectOf(prices?.quoted), true);
  const contracted = readPrice(objectOf(prices?.contracted), false);
  const collected = readPrice(objectOf(prices?.collected), false);
  const laborFits = role === 'part' ? labor == null && line.labor == null : role === 'labor' && labor != null;
  if (!part || !lineId || !/^L\d{2}$/.test(lineId) || !role || !laborFits || !quoted || !contracted || !collected) return [];
  return [{
    lineId,
    part,
    role,
    labor,
    quotedMxn: quoted.amount as number,
    quotedValidation: quoted.validation,
    contractedMxn: contracted.amount,
    contractedValidation: contracted.validation,
    collectedMxn: collected.amount,
    collectedValidation: collected.validation,
  }];
}

function readLine(value: unknown) {
  const line = objectOf(value);
  if (!line || line.validation !== 'human_confirmed') return [];
  const part = cleanText(line.part, 80);
  const price = Number(line.price_mxn);
  if (!part || !TREATMENTS.has(String(line.treatment)) || !Number.isInteger(price) || price < 1) return [];
  return [{
    lineId: cleanText(line.line_id, 40),
    part,
    treatment: String(line.treatment),
    priceMxn: price,
    severity: ['minor', 'moderate', 'severe', 'unknown'].includes(String(line.damage_severity))
      ? String(line.damage_severity)
      : 'unknown',
  }];
}

function readPrice(value: Record<string, unknown> | null, required: boolean): { amount: number | null; validation: string } | null {
  if (!value) return required ? null : { amount: null, validation: 'not_provided' };
  if (value.validation === 'not_provided' && value.amount_mxn == null) {
    return required ? null : { amount: null, validation: 'not_provided' };
  }
  const amount = Number(value.amount_mxn);
  if (value.validation === 'human_confirmed' && Number.isInteger(amount) && amount >= 1) {
    return { amount, validation: 'human_confirmed' };
  }
  return null;
}

function classifyEvidenceQuality(input: {
  archiveStatus: string;
  integrity: 'complete' | 'incomplete';
  photoCount: number;
  observations: string[];
}): 'archived_intact' | 'documents_zone' | 'questioned' | 'unknown_correspondence' {
  // documents_zone queda reservado: las fotos del expediente no traen un vínculo de zona.
  const questioned = input.observations.some((text) => text.toLocaleLowerCase('es-MX').includes('discrepancia visual'));
  if (questioned) return 'questioned';
  if (input.archiveStatus === 'archived_private' && input.integrity === 'complete' && input.photoCount > 0) {
    return 'archived_intact';
  }
  return 'unknown_correspondence';
}

async function photoRefsOf(archive: CalibrationArchive, caseId: string): Promise<string[] | null> {
  const ownerCase = objectOf(await readJson(archive, `data/cases/${caseId}.json`));
  if (!ownerCase || ownerCase.case_id !== caseId || !Array.isArray(ownerCase.photo_refs)) return null;
  return ownerCase.photo_refs.filter((id): id is string => typeof id === 'string' && PHOTO_ID.test(id));
}

function cardIntegrity(
  status: string,
  refs: string[],
  dropped: boolean,
): 'complete' | 'incomplete' {
  if (dropped) return 'incomplete';
  if (status === 'not_provided') return refs.length === 0 ? 'complete' : 'incomplete';
  if (status !== 'archived_private' || refs.length === 0) return 'incomplete';
  return 'complete';
}

function visualIntegrity(
  status: string,
  refs: string[],
  photos: { verified: boolean }[],
  dropped: boolean,
): 'complete' | 'incomplete' {
  if (dropped) return 'incomplete';
  if (status === 'not_provided') return refs.length === 0 ? 'complete' : 'incomplete';
  if (status !== 'archived_private' || refs.length === 0) return 'incomplete';
  if (photos.length > 0 && photos.some((photo) => !photo.verified)) return 'incomplete';
  return 'complete';
}

function readPresentedIdentity(vehicle: Record<string, unknown>) {
  const make = identityText(vehicle.make, vehicle.make_evidence, COMMERCIAL_EVIDENCE);
  const model = identityText(vehicle.model, vehicle.model_evidence, COMMERCIAL_EVIDENCE);
  const year = identityYear(vehicle.year, vehicle.year_evidence);
  return {
    make,
    model,
    year,
    variant: identityText(vehicle.variant, vehicle.variant_evidence, COMMERCIAL_EVIDENCE),
    presentation: presentVehicle({ make, model, year }),
  };
}

function identityText(value: unknown, evidenceValue: unknown, allowed = EVIDENCE): string | null {
  const kind = evidence(evidenceValue, allowed);
  if (kind === 'unknown') return null;
  return cleanText(value, 80);
}

function identityYear(value: unknown, evidenceValue: unknown): number | null {
  if (evidence(evidenceValue) === 'unknown') return null;
  const year = Number(value);
  if (!Number.isInteger(year) || year < 1900 || year > 2100) return null;
  return year;
}

function evidence(value: unknown, allowed = EVIDENCE): string {
  return allowed.has(String(value)) ? String(value) : 'unknown';
}

function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > max) return null;
  if (EMAIL.test(text) || PHONE.test(text) || PLATE.test(text) || hasVin(text)) return null;
  return text;
}

function hasVin(value: string): boolean {
  return value.split(/[^A-Za-z0-9]/).some((part) => (
    /^[A-HJ-NPR-Z0-9]{17}$/i.test(part) && /\d/.test(part) && /[A-Z]/i.test(part)
  ));
}

function objectOf(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readPage(query: QueryList, cursorPattern: RegExp): { q: string; limit: number; cursor: string | null } {
  const limit = query.limit == null || query.limit === '' ? 20 : Number(query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new CalibrationQueryError('invalid');
  const cursor = query.cursor == null || query.cursor === '' ? null : String(query.cursor);
  if (cursor && !cursorPattern.test(cursor)) throw new CalibrationQueryError('invalid');
  const q = query.q == null ? '' : String(query.q).trim().toLowerCase();
  if (q.length > 80) throw new CalibrationQueryError('invalid');
  return { q, limit, cursor };
}

type OpportunityRow = { key: string; quoteIds: string[] };

type RepairWorkItem = {
  contract: 'visual' | 'repair';
  id: string;
  evidence: 'photographs' | 'text' | 'pending' | 'not_provided';
  integrity: 'complete' | 'incomplete';
  make: string | null;
  model: string | null;
  year: number | null;
  presentation?: VehiclePresentation;
  quotedTotalMxn?: number;
  quotedMxn?: number | null;
  revisionCount?: number;
  recordedAt: string;
};

function newestWindow<T>(items: T[]): T[] {
  return items.length > CALIBRATION_QUERY_SCAN_LIMIT
    ? items.slice(items.length - CALIBRATION_QUERY_SCAN_LIMIT)
    : items;
}

async function readEvidenceCatalog(archive: CalibrationArchive): Promise<{
  commercial: Record<string, { verified: number; pending: number }>;
  repairs: Record<string, { verified: number; pending: number }>;
}> {
  const empty = { commercial: {}, repairs: {} };
  const text = await readText(archive, 'data/evidence/index.json');
  if (!text) return empty;
  try {
    const parsed = JSON.parse(text) as { commercial?: unknown; repairs?: unknown };
    return {
      commercial: tallyMap(parsed.commercial, QUOTE_ID),
      repairs: tallyMap(parsed.repairs, REPAIR_ID),
    };
  } catch {
    return empty;
  }
}

function tallyMap(
  value: unknown,
  pattern: RegExp,
): Record<string, { verified: number; pending: number }> {
  const tally: Record<string, { verified: number; pending: number }> = {};
  const source = objectOf(value);
  if (!source) return tally;
  for (const [id, entry] of Object.entries(source)) {
    if (!pattern.test(id)) continue;
    const verified = Number(objectOf(entry)?.verified);
    const pending = Number(objectOf(entry)?.pending);
    if (!Number.isInteger(verified) || verified < 0 || verified > 30) continue;
    if (!Number.isInteger(pending) || pending < 0 || pending > 30) continue;
    tally[id] = { verified, pending };
  }
  return tally;
}

function verifiedEvidenceCount(catalog: {
  commercial: Record<string, { verified: number }>;
  repairs: Record<string, { verified: number }>;
}): number {
  return [...Object.values(catalog.commercial), ...Object.values(catalog.repairs)]
    .reduce((sum, item) => sum + item.verified, 0);
}

function catalogEvidence(tally: { verified: number; pending: number } | undefined): 'photographs' | 'text' | 'pending' {
  if (tally && tally.verified > 0) return 'photographs';
  if (tally && tally.pending > 0) return 'pending';
  return 'text';
}

async function evidenceSubjectExists(archive: CalibrationArchive, subjectId: string): Promise<boolean> {
  if (!/^(?:CQ|RQ)-\d{6}$/.test(subjectId)) throw new CalibrationQueryError('invalid');
  const path = subjectId.startsWith('CQ-')
    ? `data/commercial/quotes/${subjectId}.json`
    : `data/repairs/quotes/${subjectId}.json`;
  return objectOf(await readJson(archive, path))?.quote_id === subjectId;
}

function caseEvidence(status: string): RepairWorkItem['evidence'] {
  if (status === 'archived_private') return 'photographs';
  if (status === 'pending_private_archive') return 'pending';
  return 'not_provided';
}

function recordedStamp(value: unknown): string {
  return typeof value === 'string' && RECORDED_STAMP.test(value) ? value : '';
}

function compareRepairWork(left: RepairWorkItem, right: RepairWorkItem): number {
  if (left.recordedAt !== right.recordedAt) return left.recordedAt < right.recordedAt ? 1 : -1;
  return left.id < right.id ? 1 : -1;
}

function withoutRecordedAt<T extends { recordedAt: string }>(record: T): Omit<T, 'recordedAt'> {
  const { recordedAt, ...visible } = record;
  void recordedAt;
  return visible;
}

function readEvidenceFilter(value: string | undefined): RepairWorkItem['evidence'] | null {
  if (value == null || value === '') return null;
  if (!EVIDENCE_FILTER.has(value)) throw new CalibrationQueryError('invalid');
  return value as RepairWorkItem['evidence'];
}

function readArchiveFilter(value: string | undefined): string | null {
  if (value == null || value === '') return null;
  if (!ARCHIVE.has(value)) throw new CalibrationQueryError('invalid');
  return value;
}

function readPaintCategoryFilter(value: string | undefined): PaintCategory | null {
  if (value == null || value === '') return null;
  if (value !== 'exterior_repaint' && value !== 'exterior_with_interiors' && value !== 'color_change_full') {
    throw new CalibrationQueryError('invalid');
  }
  return value;
}

function readServiceFilter(value: string | undefined): string | null {
  if (value == null || value === '') return null;
  if (!SERVICES.has(value)) throw new CalibrationQueryError('invalid');
  return value;
}

function matchesQuery(q: string, fields: unknown[]): boolean {
  if (!q) return true;
  return fields.some((field) => String(field ?? '').toLowerCase().includes(q));
}

function paginate<T extends { id?: string; headQuoteId?: string }>(
  records: T[],
  page: { limit: number; cursor: string | null },
  truncated: boolean,
) {
  const start = page.cursor
    ? records.findIndex((record) => (record.id ?? record.headQuoteId) === page.cursor) + 1
    : 0;
  if (page.cursor && start <= 0) throw new CalibrationQueryError('invalid');
  const slice = records.slice(start, start + page.limit);
  const last = slice[slice.length - 1];
  return {
    items: slice,
    limit: page.limit,
    nextCursor: start + slice.length < records.length ? (last?.id ?? last?.headQuoteId ?? null) : null,
    truncated,
  };
}
