import Flatbush from 'flatbush';
import polygonClipping from 'polygon-clipping';
import polylabel from 'polylabel';
import { isSolidFillLegendItem } from 'app/lib/color_calibration';
import type {
  LegendItem,
  LegendResult,
  ZoneGeometrySource
} from 'app/lib/ocr_adapter';

type Pair = [number, number];
type Ring = Pair[];
type PolyCoords = Ring[];

/** Diagnostic result explaining why a zoning district defaults to PDF outlines or parcel geometry. */
export interface HighDensityZoneClassification {
  isHighDensity: boolean;
  reason?: string;
}

/** Classified parcel geometry tracked in both WGS-84 map space and unscaled PDF space. */
export interface ClassifiedParcelItem {
  id: number;
  zoneIndex: number;
  confidence: number;
  notes?: string;
  mapMultiPoly: PolyCoords[];
  pdfMultiPoly: PolyCoords[];
  pdfBbox: [number, number, number, number];
  pdfArea: number;
}

/** Extracted PDF zoning polygon in unscaled PDF coordinates (from vector or raster layer). */
export interface PdfZoneGeometry {
  zoneIndex: number;
  pdfPoly: PolyCoords;
  pdfBbox: [number, number, number, number];
  pdfArea: number;
  confidence: number;
}

/** Tunable thresholds for the high-density parcel anomaly post-pass. */
export interface HighDensityPostPassOptions {
  /** Ground meters represented by 1 unscaled PDF unit. */
  metersPerPdfUnit: number;
  /** Minimum overlap fraction of the smaller parcel to classify a pair as stacked condo parcels (default 0.5). */
  stackedOverlapFraction?: number;
  /** Maximum ratio of floating island footprint area to enclosing PDF component area (default 0.45). */
  maxFootprintIslandRatio?: number;
  /** Minimum ground area in m² for a standalone uncovered gap fallback polygon (default 250). */
  minUncoveredGapAreaM2?: number;
  /** Minimum ground area in m² for a stacked-parcel replacement polygon (default 35). */
  minStackedReplacementAreaM2?: number;
  /** Minimum inscribed radius in meters via polylabel to reject thin strips/alleys (default 5.0). */
  minGapInscribedRadiusMeters?: number;
  /** Minimum Polsby-Popper compactness (4πA/P²) for standalone gaps to reject road ribbons (default 0.2). */
  minGapCompactness?: number;
  /** Zone indices already bypassed via per-zone PDF outline overrides (skipped by post-pass). */
  bypassedZoneIndices?: ReadonlySet<number>;
}

/** Reason why a post-pass fallback polygon was emitted from the PDF outline. */
export type PostPassFallbackReason =
  | 'stacked_parcels'
  | 'footprint_island'
  | 'uncovered_gap';

/** A PDF-derived fallback polygon produced when the post-pass detects a high-density anomaly. */
export interface PostPassFallbackPolygon {
  zoneIndex: number;
  pdfPoly: PolyCoords;
  pdfArea: number;
  confidence: number;
  reason: PostPassFallbackReason;
  replacedParcelCount: number;
  notes: string;
}

/** Result of running the high-density parcel anomaly post-pass against classified parcels. */
export interface HighDensityPostPassResult {
  /** Parcel IDs retained untouched from normal parcel classification. */
  retainedParcelIds: Set<number>;
  /** Parcel IDs removed because they were stacked condo footprints or floating islands replaced by PDF outlines. */
  replacedParcelIds: Set<number>;
  /** Fallback polygons in unscaled PDF coordinates covering replaced clusters and compact uncovered gaps. */
  fallbackPolygons: PostPassFallbackPolygon[];
  /** Number of distinct stacked/overlapping condo parcel clusters detected. */
  stackedClusterCount: number;
  /** Number of floating building-footprint island groups replaced. */
  footprintIslandCount: number;
  /** Number of compact uncovered gaps/cutouts filled from PDF outlines. */
  uncoveredGapCount: number;
}

const DEFAULT_STACKED_OVERLAP_FRACTION = 0.5;
const DEFAULT_MAX_FOOTPRINT_ISLAND_RATIO = 0.45;
const DEFAULT_MIN_UNCOVERED_GAP_AREA_M2 = 250;
const DEFAULT_MIN_STACKED_REPLACEMENT_AREA_M2 = 35;
const DEFAULT_MIN_GAP_INSCRIBED_RADIUS_M = 5.0;
const DEFAULT_MIN_GAP_COMPACTNESS = 0.2;
const MIN_ISLAND_HOLE_FILL_RATIO = 0.75;
const MIN_STANDALONE_GAP_ENCLOSURE_FRACTION = 0.72;
const POST_PASS_FALLBACK_MAX_CONFIDENCE = 0.45;

const HIGH_DENSITY_DESCRIPTION_RULES: ReadonlyArray<{
  pattern: RegExp;
  reason: string;
}> = [
  { pattern: /\bapartments?\b/i, reason: 'Matches apartment district' },
  { pattern: /\bhigh[\s-]*rises?\b/i, reason: 'Matches high-rise district' },
  {
    pattern: /\bcondominiums?\b|\bcondos?\b/i,
    reason: 'Matches condominium district'
  },
  {
    pattern: /\bmulti[\s-]*famil(?:y|ies)\b|\bmultifamily\b/i,
    reason: 'Matches multi-family residential district'
  },
  {
    pattern: /\bmultiple[\s-]*(?:family|dwelling|residential)\b/i,
    reason: 'Matches multiple-family residential district'
  },
  {
    pattern: /\b(?:medium[\s-]*)?high[\s-]*density\b/i,
    reason: 'Matches high-density district'
  },
  {
    pattern: /\btown\s*homes?\b|\btown\s*houses?\b/i,
    reason: 'Matches townhome/townhouse district'
  },
  {
    pattern:
      /\bmixed[\s-]*use[\s-]*(?:residential|high[\s-]*density)\b|\bresidential[\s-]*mixed[\s-]*use\b/i,
    reason: 'Matches high-density mixed-use residential district'
  }
];

const NON_HIGH_DENSITY_DESCRIPTION_GUARD =
  /\b(?:single[\s-]*family|residential[\s-]*single|one[\s-]*family|two[\s-]*family|duplex|residential[\s-]*double|rural|agricultur\w*|farm\w*|historic\w*|conservat\w*|open[\s-]*space|park\w*|recreation\w*|industrial|manufactur\w*|warehouse)\b/i;

const HIGH_DENSITY_CODE_RULES: ReadonlyArray<{
  pattern: RegExp;
  reason: string;
}> = [
  {
    pattern: /^R-?A(?:[-/]?[0-9A-Z]+)?$/,
    reason: 'Matches apartment residential zoning code'
  },
  {
    pattern: /^A-?R(?:[-/]?[0-9A-Z]+)?$/,
    reason: 'Matches apartment residential zoning code'
  },
  {
    pattern: /^A-?P-?T(?:[-/]?[0-9A-Z]*)?$/,
    reason: 'Matches apartment zoning code'
  },
  {
    pattern: /^(?:R-?M-?F|M-?F-?R?)(?:[-/]?[0-9A-Z]*)?$/,
    reason: 'Matches multi-family residential zoning code'
  },
  {
    pattern: /^R-?M(?:[-/]?[0-9]+[A-Z]?)?$/,
    reason: 'Matches residential multi-family zoning code'
  },
  {
    pattern: /^(?:R-?H|H-?D-?R|H-?R)(?:[-/]?[0-9A-Z]*)?$/,
    reason: 'Matches high-density / high-rise residential zoning code'
  },
  {
    pattern: /^R-?(?:[4-9]|[1-9][0-9]+)(?:[-/]?[0-9A-Z]*)?$/,
    reason: 'Matches high-density residential zoning code'
  }
];

/**
 * Classifies whether a legend zoning entry represents an apartment, condominium,
 * high-rise, or high-density multi-family district that should default to direct
 * PDF outlines when parcel datasets are loaded.
 */
export function classifyHighDensityZone(
  zone: Pick<LegendItem, 'code' | 'description' | 'symbol_type'>
): HighDensityZoneClassification {
  if (
    !isSolidFillLegendItem({
      color: '#000000',
      code: zone.code,
      description: zone.description,
      symbol_type: zone.symbol_type
    })
  ) {
    return { isHighDensity: false };
  }

  const description = (zone.description ?? '').trim();
  const code = (zone.code ?? '').trim().toUpperCase();

  for (const rule of HIGH_DENSITY_DESCRIPTION_RULES) {
    if (rule.pattern.test(description)) {
      return { isHighDensity: true, reason: rule.reason };
    }
  }

  if (description && NON_HIGH_DENSITY_DESCRIPTION_GUARD.test(description)) {
    return { isHighDensity: false };
  }

  if (code) {
    for (const rule of HIGH_DENSITY_CODE_RULES) {
      if (rule.pattern.test(code)) {
        return { isHighDensity: true, reason: rule.reason };
      }
    }
  }

  return { isHighDensity: false };
}

/**
 * Returns true when a legend zone should automatically default to using PDF
 * outlines rather than parcel geometries.
 */
export function shouldDefaultZoneToPdfOutline(
  zone: Pick<LegendItem, 'code' | 'description' | 'symbol_type'>
): boolean {
  return classifyHighDensityZone(zone).isHighDensity;
}

/**
 * Resolves the active geometry source ('parcel' or 'pdf_outline') for a legend
 * zone, honoring explicit user overrides and otherwise defaulting high-density
 * zones to 'pdf_outline'.
 */
export function resolveZoneGeometrySource(
  zone: LegendItem
): ZoneGeometrySource {
  if (!isSolidFillLegendItem(zone)) {
    return 'parcel';
  }
  if (
    zone.geometry_source === 'pdf_outline' ||
    zone.geometry_source === 'parcel'
  ) {
    return zone.geometry_source;
  }
  return shouldDefaultZoneToPdfOutline(zone) ? 'pdf_outline' : 'parcel';
}

/**
 * Populates default `geometry_source` values across a legend while preserving
 * any explicit user overrides already set on individual zones.
 */
export function applyDefaultZoneGeometrySources(
  legend: LegendResult
): LegendResult {
  return {
    ...legend,
    zones: legend.zones.map((zone) => {
      if (!isSolidFillLegendItem(zone)) {
        return zone;
      }
      if (
        zone.geometry_source === 'pdf_outline' ||
        zone.geometry_source === 'parcel'
      ) {
        return zone;
      }
      return {
        ...zone,
        geometry_source: shouldDefaultZoneToPdfOutline(zone)
          ? 'pdf_outline'
          : 'parcel'
      };
    })
  };
}

/**
 * Runs the Option 2 post-pass ("circle back") after normal parcel classification
 * to detect high-density parcel inaccuracies—stacked condo-unit parcels, floating
 * building-footprint islands surrounded by un-parceled common grounds, and large
 * compact un-parceled voids/cutouts inside PDF zoning fills—and emits clean,
 * non-overlapping PDF fallback polygons without modifying unrelated normal parcels.
 */
export function runHighDensityAnomalyPostPass(
  parcels: ReadonlyArray<ClassifiedParcelItem>,
  pdfZonePolygons: ReadonlyArray<PdfZoneGeometry>,
  options: HighDensityPostPassOptions
): HighDensityPostPassResult {
  const {
    metersPerPdfUnit,
    stackedOverlapFraction = DEFAULT_STACKED_OVERLAP_FRACTION,
    maxFootprintIslandRatio = DEFAULT_MAX_FOOTPRINT_ISLAND_RATIO,
    minUncoveredGapAreaM2 = DEFAULT_MIN_UNCOVERED_GAP_AREA_M2,
    minStackedReplacementAreaM2 = DEFAULT_MIN_STACKED_REPLACEMENT_AREA_M2,
    minGapInscribedRadiusMeters = DEFAULT_MIN_GAP_INSCRIBED_RADIUS_M,
    minGapCompactness = DEFAULT_MIN_GAP_COMPACTNESS,
    bypassedZoneIndices = new Set<number>()
  } = options;

  const activeParcels = parcels.filter(
    (p) => !bypassedZoneIndices.has(p.zoneIndex)
  );
  const retainedParcelIds = new Set<number>(activeParcels.map((p) => p.id));
  const replacedParcelIds = new Set<number>();
  const fallbackPolygons: PostPassFallbackPolygon[] = [];

  if (
    activeParcels.length === 0 ||
    pdfZonePolygons.length === 0 ||
    !Number.isFinite(metersPerPdfUnit) ||
    metersPerPdfUnit <= 0
  ) {
    return {
      retainedParcelIds,
      replacedParcelIds,
      fallbackPolygons,
      stackedClusterCount: 0,
      footprintIslandCount: 0,
      uncoveredGapCount: 0
    };
  }

  const m2PerPdfSq = metersPerPdfUnit * metersPerPdfUnit;

  // Build spatial index over active classified parcels in PDF space
  const parcelIndex = new Flatbush(activeParcels.length);
  for (const parcel of activeParcels) {
    parcelIndex.add(
      parcel.pdfBbox[0],
      parcel.pdfBbox[1],
      parcel.pdfBbox[2],
      parcel.pdfBbox[3]
    );
  }
  parcelIndex.finish();

  // Step 1: Detect stacked / heavily overlapping condo-unit parcels
  const { stackedIds, clusterIdByParcelId } = detectStackedParcelClusters(
    activeParcels,
    parcelIndex,
    stackedOverlapFraction
  );

  const replacedClusterIds = new Set<number>();
  let footprintIslandCount = 0;
  let uncoveredGapCount = 0;

  // Step 2: Inspect each non-bypassed PDF zoning polygon for stacked clusters,
  // floating building-footprint islands, and compact un-parceled gaps
  for (const pdfZone of pdfZonePolygons) {
    if (bypassedZoneIndices.has(pdfZone.zoneIndex)) continue;
    if (pdfZone.pdfPoly.length === 0 || pdfZone.pdfArea <= 1e-6) continue;

    const hitIndices = parcelIndex.search(
      pdfZone.pdfBbox[0],
      pdfZone.pdfBbox[1],
      pdfZone.pdfBbox[2],
      pdfZone.pdfBbox[3]
    );

    const stackedInZone: ClassifiedParcelItem[] = [];
    const normalInZone: ClassifiedParcelItem[] = [];
    const normalSameZoneInZone: ClassifiedParcelItem[] = [];
    const normalOtherZoneInZone: ClassifiedParcelItem[] = [];

    for (const idx of hitIndices) {
      const parcel = activeParcels[idx];
      if (!bboxesIntersect(parcel.pdfBbox, pdfZone.pdfBbox)) continue;

      const overlapArea = safeIntersectionArea(parcel.pdfMultiPoly, [
        pdfZone.pdfPoly
      ]);
      if (overlapArea <= 1e-6) continue;

      if (stackedIds.has(parcel.id)) {
        // Associate stacked parcels primarily belonging to this zone polygon
        if (
          parcel.zoneIndex === pdfZone.zoneIndex ||
          overlapArea / Math.max(parcel.pdfArea, 1e-6) >= 0.5
        ) {
          stackedInZone.push(parcel);
        }
      } else {
        normalInZone.push(parcel);
        if (parcel.zoneIndex === pdfZone.zoneIndex) {
          normalSameZoneInZone.push(parcel);
        } else {
          normalOtherZoneInZone.push(parcel);
        }
      }
    }

    // Step 3: Subtract normal parcels to inspect uncovered interior common grounds
    // and identify floating building-footprint islands enclosed within them
    const uncoveredBeforeIslands = safeSubtractParcels(
      pdfZone.pdfPoly,
      normalInZone
    );

    const islandIdsInZone = detectFootprintIslandParcels(
      uncoveredBeforeIslands,
      normalSameZoneInZone,
      normalOtherZoneInZone,
      pdfZone,
      {
        metersPerPdfUnit,
        m2PerPdfSq,
        maxFootprintIslandRatio,
        minUncoveredGapAreaM2,
        minGapInscribedRadiusMeters,
        minGapCompactness
      }
    );

    const keptNormalInZone =
      islandIdsInZone.size === 0
        ? normalInZone
        : normalInZone.filter((p) => !islandIdsInZone.has(p.id));

    const remainderPolys =
      islandIdsInZone.size === 0
        ? uncoveredBeforeIslands
        : safeSubtractParcels(pdfZone.pdfPoly, keptNormalInZone);

    if (remainderPolys.length === 0) continue;

    const islandParcelsInZone =
      islandIdsInZone.size === 0
        ? []
        : normalSameZoneInZone.filter((p) => islandIdsInZone.has(p.id));

    for (const comp of remainderPolys) {
      if (comp.length === 0 || comp[0].length < 4) continue;
      const compAreaPdf = computePolyArea(comp);
      if (compAreaPdf <= 1e-6) continue;
      const compAreaM2 = compAreaPdf * m2PerPdfSq;
      const compBbox = computePolyBbox(comp);

      // Find which stacked parcels and footprint islands lie within this uncovered component
      const matchedStacked = stackedInZone.filter(
        (p) =>
          bboxesIntersect(p.pdfBbox, compBbox) &&
          safeIntersectionArea(p.pdfMultiPoly, [comp]) /
            Math.max(p.pdfArea, 1e-6) >=
            0.35
      );
      const matchedIslands = islandParcelsInZone.filter(
        (p) =>
          bboxesIntersect(p.pdfBbox, compBbox) &&
          safeIntersectionArea(p.pdfMultiPoly, [comp]) /
            Math.max(p.pdfArea, 1e-6) >=
            0.5
      );

      if (matchedStacked.length > 0) {
        if (compAreaM2 < minStackedReplacementAreaM2) continue;

        for (const p of matchedStacked) {
          retainedParcelIds.delete(p.id);
          replacedParcelIds.add(p.id);
          const cid = clusterIdByParcelId.get(p.id);
          if (cid !== undefined) replacedClusterIds.add(cid);
        }
        for (const p of matchedIslands) {
          retainedParcelIds.delete(p.id);
          replacedParcelIds.add(p.id);
        }

        const totalReplaced = matchedStacked.length + matchedIslands.length;
        fallbackPolygons.push({
          zoneIndex: pdfZone.zoneIndex,
          pdfPoly: comp,
          pdfArea: compAreaPdf,
          confidence: roundFallbackConfidence(pdfZone.confidence),
          reason: 'stacked_parcels',
          replacedParcelCount: totalReplaced,
          notes: `High-density fallback (PDF outline): replaced ${totalReplaced} stacked/overlapping condo parcel${totalReplaced === 1 ? '' : 's'} — verify against PDF`
        });
        continue;
      }

      if (matchedIslands.length > 0) {
        if (compAreaM2 < minUncoveredGapAreaM2) continue;

        for (const p of matchedIslands) {
          retainedParcelIds.delete(p.id);
          replacedParcelIds.add(p.id);
        }
        footprintIslandCount++;

        fallbackPolygons.push({
          zoneIndex: pdfZone.zoneIndex,
          pdfPoly: comp,
          pdfArea: compAreaPdf,
          confidence: roundFallbackConfidence(pdfZone.confidence),
          reason: 'footprint_island',
          replacedParcelCount: matchedIslands.length,
          notes: `High-density fallback (PDF outline): replaced ${matchedIslands.length} building-footprint island parcel${matchedIslands.length === 1 ? '' : 's'} and filled un-parceled common grounds — verify against PDF`
        });
        continue;
      }

      // Case 3: Standalone compact uncovered gap (e.g., enclosed building-footprint cutout or 3-sided lot void)
      if (compAreaM2 < minUncoveredGapAreaM2) continue;

      const inscribedRadiusM =
        computeInscribedRadiusPdf(comp) * metersPerPdfUnit;
      if (inscribedRadiusM < minGapInscribedRadiusMeters) continue;

      const compactness = computePolyCompactness(comp, compAreaPdf);
      if (compactness < minGapCompactness) continue;

      const enclosure = analyzeGapBoundaryEnclosure(
        comp[0],
        keptNormalInZone,
        pdfZone.pdfPoly[0],
        Math.max(1e-3, 0.5 / metersPerPdfUnit)
      );
      if (
        enclosure.sharedParcelFraction <
          MIN_STANDALONE_GAP_ENCLOSURE_FRACTION ||
        enclosure.zoneBoundaryExitRuns > 1
      ) {
        continue;
      }

      uncoveredGapCount++;
      fallbackPolygons.push({
        zoneIndex: pdfZone.zoneIndex,
        pdfPoly: comp,
        pdfArea: compAreaPdf,
        confidence: roundFallbackConfidence(pdfZone.confidence),
        reason: 'uncovered_gap',
        replacedParcelCount: 0,
        notes:
          'High-density fallback (PDF outline): filled un-parceled gap or building cutout from PDF outline — verify against PDF'
      });
    }
  }

  return {
    retainedParcelIds,
    replacedParcelIds,
    fallbackPolygons,
    stackedClusterCount: replacedClusterIds.size,
    footprintIslandCount,
    uncoveredGapCount
  };
}

function detectStackedParcelClusters(
  activeParcels: ReadonlyArray<ClassifiedParcelItem>,
  parcelIndex: Flatbush,
  stackedOverlapFraction: number
): {
  stackedIds: Set<number>;
  clusterIdByParcelId: Map<number, number>;
} {
  const stackedIds = new Set<number>();
  const adjacency = new Map<number, number[]>();

  const link = (aId: number, bId: number) => {
    stackedIds.add(aId);
    stackedIds.add(bId);
    let listA = adjacency.get(aId);
    if (!listA) {
      listA = [];
      adjacency.set(aId, listA);
    }
    listA.push(bId);
    let listB = adjacency.get(bId);
    if (!listB) {
      listB = [];
      adjacency.set(bId, listB);
    }
    listB.push(aId);
  };

  for (let i = 0; i < activeParcels.length; i++) {
    const a = activeParcels[i];
    if (a.pdfArea <= 1e-6) continue;
    const hits = parcelIndex.search(
      a.pdfBbox[0],
      a.pdfBbox[1],
      a.pdfBbox[2],
      a.pdfBbox[3]
    );
    for (const j of hits) {
      if (j <= i) continue;
      const b = activeParcels[j];
      if (b.pdfArea <= 1e-6) continue;
      const smallerArea = Math.min(a.pdfArea, b.pdfArea);
      const interArea = safeIntersectionArea(a.pdfMultiPoly, b.pdfMultiPoly);
      if (interArea / smallerArea >= stackedOverlapFraction) {
        link(a.id, b.id);
      }
    }
  }

  const clusterIdByParcelId = new Map<number, number>();
  let nextClusterId = 0;
  for (const parcelId of stackedIds) {
    if (clusterIdByParcelId.has(parcelId)) continue;
    const clusterId = nextClusterId++;
    const queue = [parcelId];
    clusterIdByParcelId.set(parcelId, clusterId);
    while (queue.length > 0) {
      const curr = queue.pop()!;
      for (const neighbor of adjacency.get(curr) ?? []) {
        if (!clusterIdByParcelId.has(neighbor)) {
          clusterIdByParcelId.set(neighbor, clusterId);
          queue.push(neighbor);
        }
      }
    }
  }

  return { stackedIds, clusterIdByParcelId };
}

function detectFootprintIslandParcels(
  uncoveredPolys: ReadonlyArray<PolyCoords>,
  normalSameZoneInZone: ReadonlyArray<ClassifiedParcelItem>,
  normalOtherZoneInZone: ReadonlyArray<ClassifiedParcelItem>,
  pdfZone: PdfZoneGeometry,
  params: {
    metersPerPdfUnit: number;
    m2PerPdfSq: number;
    maxFootprintIslandRatio: number;
    minUncoveredGapAreaM2: number;
    minGapInscribedRadiusMeters: number;
    minGapCompactness: number;
  }
): Set<number> {
  const islandIds = new Set<number>();
  if (normalSameZoneInZone.length === 0 || uncoveredPolys.length === 0) {
    return islandIds;
  }

  const sameZonePoles = normalSameZoneInZone.map((parcel) => ({
    parcel,
    pole: computeMultiPolyInteriorPole(parcel.pdfMultiPoly)
  }));
  const otherZonePoles = normalOtherZoneInZone.map((parcel) => ({
    parcel,
    pole: computeMultiPolyInteriorPole(parcel.pdfMultiPoly)
  }));

  for (const uPoly of uncoveredPolys) {
    if (uPoly.length < 2) continue; // Must enclose at least one interior hole ring
    const uAreaPdf = computePolyArea(uPoly);
    const uAreaM2 = uAreaPdf * params.m2PerPdfSq;
    if (uAreaM2 < params.minUncoveredGapAreaM2) continue;

    const outerCompactness = computeRingCompactness(uPoly[0]);
    if (outerCompactness < params.minGapCompactness) continue;

    const uRadiusM = computeInscribedRadiusPdf(uPoly) * params.metersPerPdfUnit;
    if (uRadiusM < params.minGapInscribedRadiusMeters) continue;

    const candidateIslandsInU: ClassifiedParcelItem[] = [];
    let totalIslandHoleAreaPdf = 0;

    for (let h = 1; h < uPoly.length; h++) {
      const holeRing = uPoly[h];
      if (holeRing.length < 4) continue;
      const holeAreaPdf = Math.abs(signedRingArea(holeRing));
      if (holeAreaPdf <= 1e-6) continue;
      const holeBbox = computeRingBbox(holeRing);

      // Skip holes that contain a parcel from a different zoning class
      const containsOtherZone = otherZonePoles.some(
        ({ pole }) =>
          pole !== null &&
          pointInBbox(pole, holeBbox) &&
          pointInRing(pole, holeRing)
      );
      if (containsOtherZone) continue;

      const insideHole: ClassifiedParcelItem[] = [];
      let sumInsideArea = 0;
      for (const { parcel, pole } of sameZonePoles) {
        if (
          pole !== null &&
          pointInBbox(pole, holeBbox) &&
          pointInRing(pole, holeRing)
        ) {
          // Ensure parcel sits predominantly within the PDF zoning polygon
          const inPdfOverlap = safeIntersectionArea(parcel.pdfMultiPoly, [
            pdfZone.pdfPoly
          ]);
          if (inPdfOverlap / Math.max(parcel.pdfArea, 1e-6) >= 0.85) {
            insideHole.push(parcel);
            sumInsideArea += parcel.pdfArea;
          }
        }
      }

      if (insideHole.length === 0) continue;

      // Hole must be predominantly occupied by these footprint parcel(s), not an original unzoned hole in the PDF
      if (sumInsideArea / holeAreaPdf < MIN_ISLAND_HOLE_FILL_RATIO) continue;

      totalIslandHoleAreaPdf += holeAreaPdf;
      candidateIslandsInU.push(...insideHole);
    }

    if (candidateIslandsInU.length === 0) continue;

    const footprintRatio =
      totalIslandHoleAreaPdf / (uAreaPdf + totalIslandHoleAreaPdf);
    if (footprintRatio <= params.maxFootprintIslandRatio) {
      for (const island of candidateIslandsInU) {
        islandIds.add(island.id);
      }
    }
  }

  return islandIds;
}

function safeSubtractParcels(
  subjectPoly: PolyCoords,
  parcelsToSubtract: ReadonlyArray<ClassifiedParcelItem>
): PolyCoords[] {
  if (parcelsToSubtract.length === 0) {
    return [subjectPoly];
  }

  try {
    const diff = polygonClipping.difference(
      [subjectPoly],
      ...parcelsToSubtract.map((p) => p.pdfMultiPoly)
    ) as PolyCoords[];
    return diff.filter((poly) => poly.length > 0 && poly[0].length >= 4);
  } catch {
    // Fallback to sequential subtraction skipping any malformed geometry
    let current: PolyCoords[] = [subjectPoly];
    for (const p of parcelsToSubtract) {
      if (current.length === 0) break;
      try {
        current = (
          polygonClipping.difference(current, p.pdfMultiPoly) as PolyCoords[]
        ).filter((poly) => poly.length > 0 && poly[0].length >= 4);
      } catch {
        // Skip degenerate clip pair
      }
    }
    return current;
  }
}

function safeIntersectionArea(a: PolyCoords[], b: PolyCoords[]): number {
  try {
    const clipped = polygonClipping.intersection(a, b) as PolyCoords[];
    if (clipped.length === 0) return 0;
    let total = 0;
    for (const poly of clipped) {
      total += computePolyArea(poly);
    }
    return total;
  } catch {
    return 0;
  }
}

function computePolyArea(poly: PolyCoords): number {
  if (poly.length === 0 || poly[0].length < 4) return 0;
  let area = Math.abs(signedRingArea(poly[0]));
  for (let h = 1; h < poly.length; h++) {
    area -= Math.abs(signedRingArea(poly[h]));
  }
  return Math.max(0, area);
}

function signedRingArea(ring: Ring): number {
  let sum = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    sum += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  }
  return sum / 2;
}

function ringPerimeter(ring: Ring): number {
  let total = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    total += Math.hypot(
      ring[i + 1][0] - ring[i][0],
      ring[i + 1][1] - ring[i][1]
    );
  }
  return total;
}

function computePolyCompactness(poly: PolyCoords, netArea: number): number {
  if (netArea <= 0 || poly.length === 0) return 0;
  let perimeter = 0;
  for (const ring of poly) {
    perimeter += ringPerimeter(ring);
  }
  if (perimeter <= 1e-6) return 0;
  return (4 * Math.PI * netArea) / (perimeter * perimeter);
}

function computeRingCompactness(ring: Ring): number {
  const area = Math.abs(signedRingArea(ring));
  const perimeter = ringPerimeter(ring);
  if (area <= 0 || perimeter <= 1e-6) return 0;
  return (4 * Math.PI * area) / (perimeter * perimeter);
}

function computeInscribedRadiusPdf(poly: PolyCoords): number {
  if (poly.length === 0 || poly[0].length < 4) return 0;
  try {
    const pole = polylabel(poly, 0.5);
    if (
      Array.isArray(pole) &&
      typeof pole.distance === 'number' &&
      Number.isFinite(pole.distance)
    ) {
      return Math.max(0, pole.distance);
    }
  } catch {
    return 0;
  }
  return 0;
}

function computeMultiPolyInteriorPole(multi: PolyCoords[]): Pair | null {
  let largestPoly: PolyCoords | null = null;
  let largestArea = 0;
  for (const poly of multi) {
    const area = computePolyArea(poly);
    if (area > largestArea) {
      largestArea = area;
      largestPoly = poly;
    }
  }
  if (!largestPoly) return null;
  try {
    const pole = polylabel(largestPoly, 0.5);
    if (
      Array.isArray(pole) &&
      Number.isFinite(pole[0]) &&
      Number.isFinite(pole[1])
    ) {
      return [pole[0], pole[1]];
    }
  } catch {
    return null;
  }
  return null;
}

function computeRingBbox(ring: Ring): [number, number, number, number] {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of ring) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return [minX, minY, maxX, maxY];
}

function computePolyBbox(poly: PolyCoords): [number, number, number, number] {
  if (poly.length === 0) return [Infinity, Infinity, -Infinity, -Infinity];
  return computeRingBbox(poly[0]);
}

function bboxesIntersect(
  a: [number, number, number, number],
  b: [number, number, number, number]
): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

function pointInBbox(
  pt: Pair,
  bbox: [number, number, number, number]
): boolean {
  return (
    pt[0] >= bbox[0] && pt[0] <= bbox[2] && pt[1] >= bbox[1] && pt[1] <= bbox[3]
  );
}

function pointInRing(point: Pair, ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const crosses =
      yi > point[1] !== yj > point[1] &&
      point[0] < ((xj - xi) * (point[1] - yi)) / (yj - yi) + xi;
    if (crosses) inside = !inside;
  }
  return inside;
}

function analyzeGapBoundaryEnclosure(
  gapOuterRing: Ring,
  normalParcels: ReadonlyArray<ClassifiedParcelItem>,
  zoneOuterRing: Ring,
  tolerancePdf: number
): { sharedParcelFraction: number; zoneBoundaryExitRuns: number } {
  if (gapOuterRing.length < 4 || normalParcels.length === 0) {
    return { sharedParcelFraction: 0, zoneBoundaryExitRuns: 0 };
  }

  const gapBbox = computeRingBbox(gapOuterRing);
  const expandedBbox: [number, number, number, number] = [
    gapBbox[0] - tolerancePdf,
    gapBbox[1] - tolerancePdf,
    gapBbox[2] + tolerancePdf,
    gapBbox[3] + tolerancePdf
  ];

  const nearbyParcelRings: Ring[] = [];
  for (const parcel of normalParcels) {
    if (!bboxesIntersect(parcel.pdfBbox, expandedBbox)) continue;
    for (const poly of parcel.pdfMultiPoly) {
      for (const ring of poly) {
        if (ring.length >= 4) nearbyParcelRings.push(ring);
      }
    }
  }

  if (nearbyParcelRings.length === 0) {
    return { sharedParcelFraction: 0, zoneBoundaryExitRuns: 0 };
  }

  const tolSq = tolerancePdf * tolerancePdf;
  const sampleStep = Math.max(tolerancePdf * 6, 1);

  let totalLength = 0;
  let sharedParcelLength = 0;
  let zoneBoundaryExitRuns = 0;
  let firstSampleIsExit = false;
  let prevSampleIsExit = false;
  let sampleIdx = 0;

  for (let i = 0; i < gapOuterRing.length - 1; i++) {
    const ax = gapOuterRing[i][0];
    const ay = gapOuterRing[i][1];
    const bx = gapOuterRing[i + 1][0];
    const by = gapOuterRing[i + 1][1];
    const edgeLen = Math.hypot(bx - ax, by - ay);
    if (edgeLen <= 1e-9) continue;

    const steps = Math.max(1, Math.min(24, Math.ceil(edgeLen / sampleStep)));
    const segLen = edgeLen / steps;

    for (let s = 0; s < steps; s++) {
      const t = (s + 0.5) / steps;
      const px = ax + (bx - ax) * t;
      const py = ay + (by - ay) * t;

      let onParcel = false;
      for (const pRing of nearbyParcelRings) {
        if (minDistanceSqToRing(px, py, pRing) <= tolSq) {
          onParcel = true;
          break;
        }
      }

      totalLength += segLen;
      if (onParcel) {
        sharedParcelLength += segLen;
      }

      const isExit =
        !onParcel && minDistanceSqToRing(px, py, zoneOuterRing) <= tolSq;

      if (sampleIdx === 0) {
        firstSampleIsExit = isExit;
      }
      if (isExit && !prevSampleIsExit) {
        zoneBoundaryExitRuns++;
      }
      prevSampleIsExit = isExit;
      sampleIdx++;
    }
  }

  // Merge wrap-around exit run if the ring starts and ends on the same open boundary edge
  if (zoneBoundaryExitRuns > 1 && firstSampleIsExit && prevSampleIsExit) {
    zoneBoundaryExitRuns--;
  }

  return {
    sharedParcelFraction:
      totalLength > 0 ? sharedParcelLength / totalLength : 0,
    zoneBoundaryExitRuns
  };
}

function minDistanceSqToRing(px: number, py: number, ring: Ring): number {
  let minDistSq = Infinity;
  for (let i = 0; i < ring.length - 1; i++) {
    const ax = ring[i][0];
    const ay = ring[i][1];
    const bx = ring[i + 1][0];
    const by = ring[i + 1][1];
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    const t =
      lenSq === 0
        ? 0
        : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
    const projX = ax + t * dx;
    const projY = ay + t * dy;
    const dSq = (px - projX) * (px - projX) + (py - projY) * (py - projY);
    if (dSq < minDistSq) minDistSq = dSq;
  }
  return minDistSq;
}

function roundFallbackConfidence(rawConfidence: number): number {
  const capped = Math.min(rawConfidence, POST_PASS_FALLBACK_MAX_CONFIDENCE);
  const clamped = Math.max(0.05, Math.min(0.98, capped));
  return Math.round(clamped * 100) / 100;
}
