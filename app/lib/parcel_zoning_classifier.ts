import { rewindGeometry } from '@placemarkio/geojson-rewind';
import Flatbush from 'flatbush';
import polygonClipping from 'polygon-clipping';
import polylabel from 'polylabel';
import {
  createLegendColorLut,
  isPixelLocallyFlat,
  isSolidFillLegendItem,
  type LegendColorLut,
  type RgbaImageLike
} from 'app/lib/color_calibration';
import { newFeatureId } from 'app/lib/id';
import type { LegendResult } from 'app/lib/ocr_adapter';
import {
  resolveZoneGeometrySource,
  runHighDensityAnomalyPostPass,
  type ClassifiedParcelItem,
  type HighDensityPostPassOptions,
  type PdfZoneGeometry
} from 'app/lib/parcel_exception_engine';
import {
  clipMultiPolygonAgainstPdfRects,
  type PdfRect
} from 'app/lib/pdf_exclusion';
import type { VectorExtractedPolygon } from 'app/lib/pdf_vector_extractor';
import {
  computePdfPageBoundsOnMap,
  estimateMetersPerPdfUnit,
  inverseTransformPoint,
  transformPoint,
  type SolvedTransform
} from 'app/lib/transform_engine';
import type { MultiPolygon, Polygon } from 'types';
import type { DigitizerFeature } from 'types/digitizer';

type Pair = [number, number];
type Ring = Pair[];
type PolyCoords = Ring[];

/** Output strategy when classifying zoning against a local parcel dataset. */
export type ParcelExtractionMode =
  | 'classify_parcels'
  | 'dissolve_parcels'
  | 'snap_outlines';

/** Inputs for parcel-driven zoning classification against a georeferenced PDF page. */
export interface ParcelZoningClassificationOptions {
  parcelFile: Blob;
  transform: SolvedTransform;
  pdfPageWidth: number;
  pdfPageHeight: number;
  legend: LegendResult;
  sourceName: string;
  vectorPolygons?: ReadonlyArray<VectorExtractedPolygon>;
  /**
   * Optional raster-extracted zoning polygons in unscaled PDF coordinates used as
   * PDF-outline fallbacks on raster-only PDFs where `vectorPolygons` is empty.
   */
  rasterZonePolygons?: ReadonlyArray<VectorExtractedPolygon>;
  rasterImage?: RgbaImageLike | null;
  rasterScale?: number;
  /**
   * Indicates whether the source PDF page contains a raster map image layer.
   * When false and vector polygons are present, parcels outside vector fills are
   * treated directly as unzoned background rather than falling back to raster pixels.
   */
  hasRasterMapLayer?: boolean;
  excludedRegions?: ReadonlyArray<PdfRect>;
  mode?: 'classify_parcels' | 'dissolve_parcels';
  marginMeters?: number;
  /**
   * When true (default), zones resolved to `'pdf_outline'` (high-density defaults
   * like Residential Apartment or explicit user overrides) emit direct PDF outlines
   * instead of parcel geometries while normal zones remain unchanged.
   */
  enableZonePdfOutlineOverrides?: boolean;
  /**
   * When true (default), runs the post-pass anomaly detector ("circle back") to
   * replace stacked condo footprints / floating building islands and fill compact
   * enclosed building cutouts from PDF outlines without altering normal parcels.
   */
  enableHighDensityPostPass?: boolean;
  /** Optional threshold overrides for the Option 2 high-density anomaly post-pass. */
  highDensityPostPassOptions?: Partial<
    Omit<HighDensityPostPassOptions, 'metersPerPdfUnit' | 'bypassedZoneIndices'>
  >;
  onStatus?: (message: string) => void;
}

/** Summary diagnostics and output features from parcel-driven zoning classification. */
export interface ParcelZoningClassificationResult {
  features: DigitizerFeature[];
  scannedParcelCount: number;
  inBoundsParcelCount: number;
  classifiedParcelCount: number;
  unzonedParcelCount: number;
  ambiguousParcelCount: number;
  /** Number of legend zones bypassed to direct PDF outlines (Option 3). */
  pdfOutlineZoneCount: number;
  /** Number of features emitted directly from PDF outlines via Option 3 overrides. */
  pdfOutlineFeatureCount: number;
  /** Number of PDF fallback polygons emitted by the Option 2 high-density post-pass. */
  postPassFallbackCount: number;
  /** Number of stacked/incomplete condo parcels replaced by the Option 2 post-pass. */
  postPassReplacedParcelCount: number;
}

interface ParsedParcelCandidate {
  mapMultiPoly: PolyCoords[];
  bbox: [number, number, number, number];
}

type ClassifiedParcelRecord = ClassifiedParcelItem;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseWgs84Pair(value: unknown): Pair {
  if (
    !Array.isArray(value) ||
    typeof value[0] !== 'number' ||
    typeof value[1] !== 'number' ||
    !Number.isFinite(value[0]) ||
    !Number.isFinite(value[1]) ||
    value[0] < -180 ||
    value[0] > 180 ||
    value[1] < -90 ||
    value[1] > 90
  ) {
    throw new Error(
      'Parcel coordinates must be valid WGS-84 longitude/latitude pairs.'
    );
  }
  return [value[0], value[1]];
}

function parseWgs84Ring(
  value: unknown,
  boundsTracker: [number, number, number, number]
): Ring {
  if (!Array.isArray(value) || value.length < 3) {
    throw new Error(
      'Parcel polygon rings must contain at least three coordinates.'
    );
  }
  const ring: Ring = [];
  for (const rawPt of value) {
    const pt = parseWgs84Pair(rawPt);
    if (pt[0] < boundsTracker[0]) boundsTracker[0] = pt[0];
    if (pt[1] < boundsTracker[1]) boundsTracker[1] = pt[1];
    if (pt[0] > boundsTracker[2]) boundsTracker[2] = pt[0];
    if (pt[1] > boundsTracker[3]) boundsTracker[3] = pt[1];
    if (ring.length > 0) {
      const prev = ring[ring.length - 1];
      if (prev[0] === pt[0] && prev[1] === pt[1]) continue;
    }
    ring.push(pt);
  }
  if (ring.length < 3) {
    throw new Error(
      'Parcel polygon rings must contain at least three distinct coordinates.'
    );
  }
  const first = ring[0];
  const last = ring[ring.length - 1];
  if (first[0] !== last[0] || first[1] !== last[1]) {
    ring.push([first[0], first[1]]);
  }
  if (ring.length < 4) {
    throw new Error(
      'Parcel polygon rings must contain at least three distinct coordinates.'
    );
  }
  return ring;
}

function parseParcelCandidate(feature: unknown): ParsedParcelCandidate {
  if (!isRecord(feature) || !isRecord(feature.geometry)) {
    throw new Error(
      'Every parcel feature must have Polygon or MultiPolygon geometry.'
    );
  }

  const bbox: [number, number, number, number] = [
    Infinity,
    Infinity,
    -Infinity,
    -Infinity
  ];
  const geom = feature.geometry;

  if (geom.type === 'Polygon') {
    if (!Array.isArray(geom.coordinates) || geom.coordinates.length === 0) {
      throw new Error('Parcel polygon geometry is missing coordinate rings.');
    }
    const poly: PolyCoords = geom.coordinates.map((r) =>
      parseWgs84Ring(r, bbox)
    );
    return { mapMultiPoly: [poly], bbox };
  }

  if (
    geom.type === 'MultiPolygon' &&
    Array.isArray(geom.coordinates) &&
    geom.coordinates.length > 0
  ) {
    const multi: PolyCoords[] = geom.coordinates.map((polyRaw) => {
      if (!Array.isArray(polyRaw) || polyRaw.length === 0) {
        throw new Error('Parcel polygon geometry is missing coordinate rings.');
      }
      return polyRaw.map((r) => parseWgs84Ring(r, bbox));
    });
    return { mapMultiPoly: multi, bbox };
  }

  throw new Error(
    'Every parcel feature must have Polygon or MultiPolygon geometry.'
  );
}

/**
 * Streams a local or statewide Parcel GeoJSON file, classifies every parcel
 * intersecting the georeferenced PDF page against vector fills and/or high-DPI
 * CIELAB pixels, skips unzoned background mapping parcels, and returns
 * survey-grade zoned parcel or dissolved district features.
 */
export async function classifyParcelsFromPdfZoning(
  options: ParcelZoningClassificationOptions
): Promise<ParcelZoningClassificationResult> {
  const {
    parcelFile,
    transform,
    pdfPageWidth,
    pdfPageHeight,
    legend,
    sourceName,
    vectorPolygons = [],
    rasterZonePolygons = [],
    rasterImage = null,
    rasterScale = 1,
    hasRasterMapLayer,
    excludedRegions = [],
    mode = 'classify_parcels',
    marginMeters = 25,
    enableZonePdfOutlineOverrides = true,
    enableHighDensityPostPass = true,
    highDensityPostPassOptions,
    onStatus
  } = options;

  const lut = createLegendColorLut(legend.zones, legend.boundary_line, {
    mode: 'raster'
  });

  if (legend.zones.length === 0 || lut.matchableZoneCount === 0) {
    return {
      features: [],
      scannedParcelCount: 0,
      inBoundsParcelCount: 0,
      classifiedParcelCount: 0,
      unzonedParcelCount: 0,
      ambiguousParcelCount: 0,
      pdfOutlineZoneCount: 0,
      pdfOutlineFeatureCount: 0,
      postPassFallbackCount: 0,
      postPassReplacedParcelCount: 0
    };
  }

  const mapBounds = computePdfPageBoundsOnMap(
    transform,
    pdfPageWidth,
    pdfPageHeight,
    marginMeters
  );

  onStatus?.('Streaming parcel file within georeferenced PDF page bounds...');
  const { candidates, scannedParcelCount } = await streamParcelsInMapBounds(
    parcelFile,
    mapBounds
  );

  if (candidates.length === 0) {
    return {
      features: [],
      scannedParcelCount,
      inBoundsParcelCount: 0,
      classifiedParcelCount: 0,
      unzonedParcelCount: 0,
      ambiguousParcelCount: 0,
      pdfOutlineZoneCount: 0,
      pdfOutlineFeatureCount: 0,
      postPassFallbackCount: 0,
      postPassReplacedParcelCount: 0
    };
  }

  onStatus?.(
    `Evaluating zoning across ${candidates.length} parcel${candidates.length === 1 ? '' : 's'} in map area...`
  );

  const indexedVectors = buildVectorSpatialIndex(vectorPolygons);
  const allowRasterFallback =
    Boolean(rasterImage && rasterScale > 0) &&
    (indexedVectors === null || hasRasterMapLayer !== false);

  const classifiedRecords: ClassifiedParcelRecord[] = [];
  let inBoundsParcelCount = 0;

  for (const candidate of candidates) {
    const pdfMultiPoly: PolyCoords[] = candidate.mapMultiPoly.map((poly) =>
      poly.map((ring) =>
        ring.map(([lon, lat]): Pair => {
          const pdfPt = inverseTransformPoint(transform, { lon, lat });
          return [pdfPt.x, pdfPt.y];
        })
      )
    );

    const pdfStats = computeMultiPolyPdfBoundsAndArea(pdfMultiPoly);
    if (pdfStats.area <= 1e-6) continue;

    // Require parcel to overlap the PDF page interior
    if (
      pdfStats.bbox[2] < 0 ||
      pdfStats.bbox[0] > pdfPageWidth ||
      pdfStats.bbox[3] < 0 ||
      pdfStats.bbox[1] > pdfPageHeight
    ) {
      continue;
    }

    let evalPdfMultiPoly = pdfMultiPoly;
    let evalPdfStats = pdfStats;
    if (excludedRegions.length > 0) {
      evalPdfMultiPoly = clipMultiPolygonAgainstPdfRects(
        pdfMultiPoly,
        excludedRegions
      );
      evalPdfStats = computeMultiPolyPdfBoundsAndArea(evalPdfMultiPoly);
      if (
        evalPdfStats.area <= 1e-6 ||
        evalPdfStats.area < pdfStats.area * 0.15
      ) {
        continue;
      }
    }

    inBoundsParcelCount++;

    let decision =
      indexedVectors !== null
        ? evaluateParcelAgainstVectors(
            evalPdfMultiPoly,
            evalPdfStats.bbox,
            evalPdfStats.area,
            indexedVectors,
            legend
          )
        : null;

    if (!decision && allowRasterFallback && rasterImage && rasterScale > 0) {
      decision = evaluateParcelAgainstRaster(
        evalPdfMultiPoly,
        rasterImage,
        rasterScale,
        lut,
        legend
      );
    }

    if (!decision) continue;

    classifiedRecords.push({
      id: classifiedRecords.length,
      zoneIndex: decision.zoneIndex,
      confidence: decision.confidence,
      notes: decision.notes,
      mapMultiPoly: candidate.mapMultiPoly,
      pdfMultiPoly: evalPdfMultiPoly,
      pdfBbox: evalPdfStats.bbox,
      pdfArea: evalPdfStats.area
    });
  }

  // Hybrid Option 3 + Option 2 exception layer (runs without altering normal parcel logic)
  const pdfZoneGeometries = buildPdfZoneGeometries(
    vectorPolygons.length > 0 ? vectorPolygons : rasterZonePolygons,
    legend.zones.length
  );

  // Option 3: Per-zone PDF outline overrides (auto-defaulted high-density zones + user toggles)
  const activeBypassedZoneIndices = new Set<number>();
  const option3OutlineRecords: ClassifiedParcelRecord[] = [];
  if (enableZonePdfOutlineOverrides && pdfZoneGeometries.length > 0) {
    const requestedBypassZones = new Set<number>();
    legend.zones.forEach((zone, index) => {
      if (
        isSolidFillLegendItem(zone) &&
        resolveZoneGeometrySource(zone) === 'pdf_outline'
      ) {
        requestedBypassZones.add(index);
      }
    });

    if (requestedBypassZones.size > 0) {
      for (const gz of pdfZoneGeometries) {
        if (!requestedBypassZones.has(gz.zoneIndex)) continue;
        const mapPoly = pdfPolyToMapPoly(gz.pdfPoly, transform);
        if (!mapPoly) continue;
        activeBypassedZoneIndices.add(gz.zoneIndex);
        const zone = legend.zones[gz.zoneIndex];
        const label = zone.code || zone.description;
        option3OutlineRecords.push({
          id: -1 - option3OutlineRecords.length,
          zoneIndex: gz.zoneIndex,
          confidence: roundConfidence(gz.confidence),
          notes: `PDF outline used for ${label} (parcel snapping bypassed)`,
          mapMultiPoly: [mapPoly],
          pdfMultiPoly: [gz.pdfPoly],
          pdfBbox: gz.pdfBbox,
          pdfArea: gz.pdfArea
        });
      }
    }
  }

  // Option 2: Post-pass ("circle back") high-density anomaly detection for non-bypassed zones
  let retainedRecords: ClassifiedParcelRecord[] = classifiedRecords.filter(
    (rec) => !activeBypassedZoneIndices.has(rec.zoneIndex)
  );
  const postPassFallbackRecords: ClassifiedParcelRecord[] = [];
  let postPassReplacedParcelCount = 0;

  if (
    enableHighDensityPostPass &&
    pdfZoneGeometries.length > 0 &&
    retainedRecords.length > 0
  ) {
    onStatus?.(
      'Running post-pass check for stacked high-density parcels and un-parceled gaps...'
    );
    const metersPerPdfUnit = estimateMetersPerPdfUnit(transform);
    const postPass = runHighDensityAnomalyPostPass(
      classifiedRecords,
      pdfZoneGeometries,
      {
        metersPerPdfUnit,
        bypassedZoneIndices: activeBypassedZoneIndices,
        ...highDensityPostPassOptions
      }
    );

    if (postPass.fallbackPolygons.length > 0) {
      const emittedFallbacks: ClassifiedParcelRecord[] = [];
      for (const fb of postPass.fallbackPolygons) {
        const mapPoly = pdfPolyToMapPoly(fb.pdfPoly, transform);
        if (!mapPoly) continue;
        emittedFallbacks.push({
          id: -100000 - emittedFallbacks.length,
          zoneIndex: fb.zoneIndex,
          confidence: fb.confidence,
          notes: fb.notes,
          mapMultiPoly: [mapPoly],
          pdfMultiPoly: [fb.pdfPoly],
          pdfBbox: computeMultiPolyPdfBoundsAndArea([fb.pdfPoly]).bbox,
          pdfArea: fb.pdfArea
        });
      }
      if (emittedFallbacks.length > 0) {
        retainedRecords = classifiedRecords.filter((rec) =>
          postPass.retainedParcelIds.has(rec.id)
        );
        postPassFallbackRecords.push(...emittedFallbacks);
        postPassReplacedParcelCount = postPass.replacedParcelIds.size;
      }
    }
  }

  const finalParcelAndFallbackRecords = [
    ...retainedRecords,
    ...postPassFallbackRecords
  ];
  const ambiguousParcelCount = finalParcelAndFallbackRecords.filter(
    (rec) => rec.confidence < 0.5
  ).length;

  const features =
    mode === 'dissolve_parcels'
      ? [
          ...buildDissolvedZoneFeatures(
            finalParcelAndFallbackRecords,
            legend,
            sourceName
          ),
          ...buildIndividualParcelFeatures(
            option3OutlineRecords,
            legend,
            sourceName
          )
        ]
      : buildIndividualParcelFeatures(
          [...finalParcelAndFallbackRecords, ...option3OutlineRecords],
          legend,
          sourceName
        );

  return {
    features,
    scannedParcelCount,
    inBoundsParcelCount,
    classifiedParcelCount: classifiedRecords.length,
    unzonedParcelCount: Math.max(
      0,
      inBoundsParcelCount - classifiedRecords.length
    ),
    ambiguousParcelCount,
    pdfOutlineZoneCount: activeBypassedZoneIndices.size,
    pdfOutlineFeatureCount: option3OutlineRecords.length,
    postPassFallbackCount: postPassFallbackRecords.length,
    postPassReplacedParcelCount
  };
}

async function streamParcelsInMapBounds(
  file: Blob,
  mapBounds: [number, number, number, number]
): Promise<{
  candidates: ParsedParcelCandidate[];
  scannedParcelCount: number;
}> {
  const { JSONParser } = await import('@streamparser/json');
  const parser = new JSONParser({
    paths: ['$.type', '$.features.*'],
    keepStack: false
  });

  const candidates: ParsedParcelCandidate[] = [];
  let collectionType: unknown;
  let scannedParcelCount = 0;

  parser.onValue = ({ value, key, parent, stack }) => {
    if (key === 'type' && stack.length === 1) {
      collectionType = value;
      return;
    }
    if (!Array.isArray(parent) || typeof key !== 'number') {
      throw new Error('Parcel features must be an array of GeoJSON features.');
    }
    scannedParcelCount++;
    const parsed = parseParcelCandidate(value);
    if (bboxesIntersect(parsed.bbox, mapBounds)) {
      candidates.push(parsed);
    }
  };

  const chunkSize = 1024 * 1024;
  for (let offset = 0; offset < file.size; offset += chunkSize) {
    const slice = file.slice(offset, offset + chunkSize);
    const chunk = await readBlobSliceAsArrayBuffer(slice);
    parser.write(new Uint8Array(chunk));
  }
  if (!parser.isEnded) parser.end();

  if (collectionType !== 'FeatureCollection' || scannedParcelCount === 0) {
    throw new Error(
      'Parcel data must be a non-empty GeoJSON FeatureCollection.'
    );
  }

  return { candidates, scannedParcelCount };
}

function readBlobSliceAsArrayBuffer(slice: Blob): Promise<ArrayBuffer> {
  if (typeof slice.arrayBuffer === 'function') {
    return slice.arrayBuffer();
  }
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(reader.result);
      } else {
        reject(new Error('Failed to read parcel file chunk as ArrayBuffer.'));
      }
    };
    reader.onerror = () =>
      reject(reader.error ?? new Error('Failed to read parcel file chunk.'));
    reader.readAsArrayBuffer(slice);
  });
}

interface IndexedVectorEntry {
  zoneIndex: number;
  confidence: number;
  coords: PolyCoords;
  bbox: [number, number, number, number];
}

function buildVectorSpatialIndex(
  vectorPolygons: ReadonlyArray<VectorExtractedPolygon>
): { index: Flatbush; entries: IndexedVectorEntry[] } | null {
  if (vectorPolygons.length === 0) return null;

  const entries: IndexedVectorEntry[] = [];
  for (const vp of vectorPolygons) {
    if (vp.outerRing.length < 4) continue;
    const outer: Ring = vp.outerRing.map((p) => [p.x, p.y]);
    const holes: Ring[] = vp.holes.map((h) => h.map((p) => [p.x, p.y]));
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [x, y] of outer) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    entries.push({
      zoneIndex: vp.zoneIndex,
      confidence: vp.confidence,
      coords: [outer, ...holes],
      bbox: [minX, minY, maxX, maxY]
    });
  }

  if (entries.length === 0) return null;

  const index = new Flatbush(entries.length);
  for (const e of entries) {
    index.add(e.bbox[0], e.bbox[1], e.bbox[2], e.bbox[3]);
  }
  index.finish();
  return { index, entries };
}

function evaluateParcelAgainstVectors(
  parcelPdfMultiPoly: PolyCoords[],
  parcelBbox: [number, number, number, number],
  parcelArea: number,
  vectorStore: { index: Flatbush; entries: IndexedVectorEntry[] },
  legend: LegendResult
): { zoneIndex: number; confidence: number; notes?: string } | null {
  const hitIds = vectorStore.index.search(
    parcelBbox[0],
    parcelBbox[1],
    parcelBbox[2],
    parcelBbox[3]
  );
  if (hitIds.length === 0) return null;

  const clippedByZone = new Map<number, PolyCoords[][]>();
  const rawAreaByZone = new Float64Array(legend.zones.length);
  const confWeightedByZone = new Float64Array(legend.zones.length);
  const entriesByZone = new Map<number, IndexedVectorEntry[]>();

  for (const id of hitIds) {
    const vec = vectorStore.entries[id];
    if (vec.zoneIndex < 0 || vec.zoneIndex >= legend.zones.length) continue;
    try {
      const clipped = polygonClipping.intersection(parcelPdfMultiPoly, [
        vec.coords
      ]) as PolyCoords[];
      if (clipped.length === 0) continue;
      const overlapArea = computeMultiPolyAreaOnly(clipped);
      if (overlapArea > 0) {
        rawAreaByZone[vec.zoneIndex] += overlapArea;
        confWeightedByZone[vec.zoneIndex] += overlapArea * vec.confidence;
        const list = clippedByZone.get(vec.zoneIndex);
        if (list) list.push(clipped);
        else clippedByZone.set(vec.zoneIndex, [clipped]);
        const vecList = entriesByZone.get(vec.zoneIndex);
        if (vecList) vecList.push(vec);
        else entriesByZone.set(vec.zoneIndex, [vec]);
      }
    } catch {
      // Ignore degenerate clipping pairs
    }
  }

  if (clippedByZone.size === 0) return null;

  const areaByZone = new Float64Array(legend.zones.length);
  for (const [z, parts] of clippedByZone.entries()) {
    if (parts.length === 1) {
      areaByZone[z] = Math.min(parcelArea, rawAreaByZone[z]);
    } else {
      try {
        const unioned = polygonClipping.union(
          parts[0],
          ...parts.slice(1)
        ) as PolyCoords[];
        areaByZone[z] = Math.min(parcelArea, computeMultiPolyAreaOnly(unioned));
      } catch {
        areaByZone[z] = Math.min(parcelArea, rawAreaByZone[z]);
      }
    }
  }

  let totalMatched = 0;
  let bestZone = -1;
  let bestArea = 0;
  let secondZone = -1;
  let secondArea = 0;

  for (let z = 0; z < areaByZone.length; z++) {
    const a = areaByZone[z];
    totalMatched += a;
    if (a > bestArea) {
      secondArea = bestArea;
      secondZone = bestZone;
      bestArea = a;
      bestZone = z;
    } else if (a > secondArea) {
      secondArea = a;
      secondZone = z;
    }
  }

  const effectiveTotalMatched = Math.min(parcelArea, totalMatched);
  const coverage = parcelArea > 0 ? effectiveTotalMatched / parcelArea : 0;

  // Reject unzoned background parcels whose edge barely grazes a neighboring zone due to minor georef offset
  if (bestZone < 0 || coverage < 0.25) {
    return null;
  }

  if (coverage < 0.42) {
    // Only accept marginal coverage (25%..42%) when the parcel's interior pole lies inside the winning zone
    const interiorPole = computeParcelInteriorPole(parcelPdfMultiPoly);
    const winningEntries = entriesByZone.get(bestZone) ?? [];
    const poleInsideWinner =
      interiorPole !== null &&
      winningEntries.some(
        (entry) =>
          pointInBbox(interiorPole, entry.bbox) &&
          pointInPolygonWithHoles(interiorPole, entry.coords)
      );
    if (!poleInsideWinner) {
      return null;
    }
  }

  const purity = totalMatched > 0 ? bestArea / totalMatched : 0;
  const meanColorConf =
    rawAreaByZone[bestZone] > 0
      ? confWeightedByZone[bestZone] / rawAreaByZone[bestZone]
      : 0.7;
  const coverageFactor = Math.min(1, coverage / 0.7);

  let confidence = roundConfidence(
    meanColorConf *
      (0.45 * Math.max(0, 2 * purity - 1) + 0.55 * purity) *
      Math.max(0.45, coverageFactor)
  );

  let notes: string | undefined;
  const primaryLabel =
    legend.zones[bestZone].code || legend.zones[bestZone].description;

  if (purity < 0.65 && secondZone >= 0) {
    confidence = Math.min(confidence, 0.44);
    const secondaryLabel =
      legend.zones[secondZone].code || legend.zones[secondZone].description;
    notes = `Split or boundary-adjacent parcel: ${Math.round(purity * 100)}% ${primaryLabel}, ${Math.round((secondArea / totalMatched) * 100)}% ${secondaryLabel}`;
  } else if (coverage < 0.55) {
    confidence = Math.min(confidence, 0.44);
    notes = `Partially unzoned or boundary-adjacent parcel: ${Math.round(coverage * 100)}% ${primaryLabel}, ${Math.round((1 - coverage) * 100)}% unzoned`;
  }

  return { zoneIndex: bestZone, confidence, notes };
}

interface RasterSampleBuckets {
  votesByZone: Float64Array;
  confSumByZone: Float64Array;
  paperWeight: number;
  unmatchedColorWeight: number;
  matchedSampleCount: number;
  totalSampleCount: number;
}

function createRasterSampleBuckets(zoneCount: number): RasterSampleBuckets {
  return {
    votesByZone: new Float64Array(zoneCount),
    confSumByZone: new Float64Array(zoneCount),
    paperWeight: 0,
    unmatchedColorWeight: 0,
    matchedSampleCount: 0,
    totalSampleCount: 0
  };
}

function evaluateParcelAgainstRaster(
  parcelPdfMultiPoly: PolyCoords[],
  rasterImage: RgbaImageLike,
  rasterScale: number,
  lut: LegendColorLut,
  legend: LegendResult
): { zoneIndex: number; confidence: number; notes?: string } | null {
  const flatBuckets = createRasterSampleBuckets(legend.zones.length);
  const rawBuckets = createRasterSampleBuckets(legend.zones.length);

  const recordSample = (
    buckets: RasterSampleBuckets,
    zoneIndex: number,
    confidence: number,
    isPaper: boolean,
    weight: number
  ) => {
    buckets.totalSampleCount++;
    if (zoneIndex >= 0) {
      buckets.votesByZone[zoneIndex] += weight;
      buckets.confSumByZone[zoneIndex] += weight * confidence;
      buckets.matchedSampleCount++;
    } else if (isPaper) {
      buckets.paperWeight += weight;
    } else {
      buckets.unmatchedColorWeight += weight;
    }
  };

  const sampleAtPixel = (px: number, py: number, edgeDistancePx: number) => {
    const ix = Math.round(px);
    const iy = Math.round(py);
    if (
      ix < 0 ||
      iy < 0 ||
      ix >= rasterImage.width ||
      iy >= rasterImage.height
    ) {
      return;
    }
    const off = (iy * rasterImage.width + ix) * 4;
    if (rasterImage.data[off + 3] < 96) return;

    const classified = lut.classifyPixel(
      rasterImage.data[off],
      rasterImage.data[off + 1],
      rasterImage.data[off + 2]
    );
    if (classified.isDarkInk) return;

    const weight = edgeDistancePx >= 2.0 ? 1.0 : 0.3;
    recordSample(
      rawBuckets,
      classified.zoneIndex,
      classified.confidence,
      classified.isPaper,
      weight
    );

    // Reject anti-aliased border & text-halo pixels from primary flat-interior buckets
    if (isPixelLocallyFlat(rasterImage, ix, iy, 22)) {
      recordSample(
        flatBuckets,
        classified.zoneIndex,
        classified.confidence,
        classified.isPaper,
        weight
      );
    }
  };

  for (const pdfPoly of parcelPdfMultiPoly) {
    const pixelPoly: PolyCoords = pdfPoly.map((ring) =>
      ring.map(([x, y]): Pair => [x * rasterScale, y * rasterScale])
    );
    if (pixelPoly.length === 0 || pixelPoly[0].length < 4) continue;

    // 1. Always sample the pole of inaccessibility (deepest interior point)
    try {
      const pole = polylabel(pixelPoly, 0.5);
      if (
        Array.isArray(pole) &&
        Number.isFinite(pole[0]) &&
        Number.isFinite(pole[1])
      ) {
        const poleDist = Math.max(0, pole.distance ?? 2.5);
        sampleAtPixel(pole[0], pole[1], Math.max(2.5, poleDist));
        // Add tight 4-neighbor cross around pole for tiny sub-grid lots
        const step = Math.min(1.0, Math.max(0.35, poleDist * 0.4));
        for (const [dx, dy] of [
          [step, 0],
          [-step, 0],
          [0, step],
          [0, -step]
        ]) {
          const q: Pair = [pole[0] + dx, pole[1] + dy];
          if (pointInPolygonWithHoles(q, pixelPoly)) {
            sampleAtPixel(q[0], q[1], Math.max(1.5, poleDist - step));
          }
        }
      }
    } catch {
      // Continue with interior grid sampling
    }

    // 2. Adaptive interior grid across the polygon's pixel bounding box
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [x, y] of pixelPoly[0]) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }

    const spanX = Math.max(1, maxX - minX);
    const spanY = Math.max(1, maxY - minY);
    const stepsX = Math.max(3, Math.min(13, Math.ceil(spanX / 3)));
    const stepsY = Math.max(3, Math.min(13, Math.ceil(spanY / 3)));

    for (let gy = 0; gy < stepsY; gy++) {
      const py = minY + ((gy + 0.5) / stepsY) * spanY;
      for (let gx = 0; gx < stepsX; gx++) {
        const px = minX + ((gx + 0.5) / stepsX) * spanX;
        const pt: Pair = [px, py];
        if (!pointInPolygonWithHoles(pt, pixelPoly)) continue;
        const edgeDist = minDistanceToPolygonRings(pt, pixelPoly);
        sampleAtPixel(px, py, edgeDist);
      }
    }
  }

  const usedFlat = flatBuckets.totalSampleCount > 0;
  const active = usedFlat ? flatBuckets : rawBuckets;

  let totalMatchedWeight = 0;
  let bestZone = -1;
  let bestWeight = 0;
  let secondZone = -1;
  let secondWeight = 0;

  for (let z = 0; z < active.votesByZone.length; z++) {
    const w = active.votesByZone[z];
    totalMatchedWeight += w;
    if (w > bestWeight) {
      secondWeight = bestWeight;
      secondZone = bestZone;
      bestWeight = w;
      bestZone = z;
    } else if (w > secondWeight) {
      secondWeight = w;
      secondZone = z;
    }
  }

  const totalInteriorWeight =
    totalMatchedWeight + active.paperWeight + active.unmatchedColorWeight;
  const coverage =
    totalInteriorWeight > 0 ? totalMatchedWeight / totalInteriorWeight : 0;

  // Reject unzoned white background parcels and non-zoning colored areas (e.g., adjacent cities)
  if (
    bestZone < 0 ||
    active.matchedSampleCount === 0 ||
    totalInteriorWeight <= 0 ||
    coverage < 0.42 ||
    bestWeight <= active.paperWeight ||
    bestWeight <= active.unmatchedColorWeight ||
    (active.totalSampleCount >= 4 && active.matchedSampleCount < 2)
  ) {
    return null;
  }

  const purity = bestWeight / totalMatchedWeight;
  const meanColorConf = active.confSumByZone[bestZone] / bestWeight;
  const sampleSupport = Math.min(1, active.matchedSampleCount / 3);
  const coverageFactor = Math.min(1, coverage / 0.72);

  let confidence = roundConfidence(
    meanColorConf *
      (0.45 * Math.max(0, 2 * purity - 1) + 0.55 * purity) *
      Math.max(0.5, sampleSupport) *
      Math.max(0.45, coverageFactor)
  );

  let notes: string | undefined;
  const primaryLabel =
    legend.zones[bestZone].code || legend.zones[bestZone].description;

  if (!usedFlat) {
    confidence = Math.min(confidence, 0.44);
    notes = `Narrow parcel sampled near edges (${primaryLabel}); verify against PDF`;
  } else if (purity < 0.65 && secondZone >= 0) {
    confidence = Math.min(confidence, 0.44);
    const secondaryLabel =
      legend.zones[secondZone].code || legend.zones[secondZone].description;
    notes = `Split or boundary-adjacent parcel: ${Math.round(purity * 100)}% ${primaryLabel}, ${Math.round((secondWeight / totalMatchedWeight) * 100)}% ${secondaryLabel}`;
  } else if (coverage < 0.58) {
    confidence = Math.min(confidence, 0.44);
    notes = `Partially unzoned or boundary-adjacent parcel: ${Math.round(coverage * 100)}% ${primaryLabel}, ${Math.round((1 - coverage) * 100)}% unzoned`;
  }

  return { zoneIndex: bestZone, confidence, notes };
}

function computeParcelInteriorPole(multi: PolyCoords[]): Pair | null {
  let largestPoly: PolyCoords | null = null;
  let largestArea = 0;

  for (const poly of multi) {
    if (poly.length === 0 || poly[0].length < 4) continue;
    let area = Math.abs(signedRingArea(poly[0]));
    for (let h = 1; h < poly.length; h++) {
      area -= Math.abs(signedRingArea(poly[h]));
    }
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

function pointInBbox(
  pt: Pair,
  bbox: [number, number, number, number]
): boolean {
  return (
    pt[0] >= bbox[0] && pt[0] <= bbox[2] && pt[1] >= bbox[1] && pt[1] <= bbox[3]
  );
}

function buildIndividualParcelFeatures(
  records: ReadonlyArray<ClassifiedParcelRecord>,
  legend: LegendResult,
  sourceName: string
): DigitizerFeature[] {
  return records.map((rec) => {
    const zone = legend.zones[rec.zoneIndex];
    const rawGeometry: Polygon | MultiPolygon =
      rec.mapMultiPoly.length === 1
        ? { type: 'Polygon', coordinates: rec.mapMultiPoly[0] }
        : { type: 'MultiPolygon', coordinates: rec.mapMultiPoly };

    const rewound = rewindGeometry(rawGeometry, false) as
      | Polygon
      | MultiPolygon;

    return {
      id: newFeatureId(),
      geometry: rewound,
      properties: {
        planning_class: zone.description || zone.code,
        raw_zoning_label: zone.code || zone.description,
        confidence: rec.confidence,
        source_type: 'digitized',
        source_name: sourceName,
        human_confirmed: false,
        ...(rec.notes ? { notes: rec.notes } : {})
      }
    };
  });
}

function buildDissolvedZoneFeatures(
  records: ReadonlyArray<ClassifiedParcelRecord>,
  legend: LegendResult,
  sourceName: string
): DigitizerFeature[] {
  const grouped = new Map<number, ClassifiedParcelRecord[]>();
  for (const rec of records) {
    const list = grouped.get(rec.zoneIndex);
    if (list) list.push(rec);
    else grouped.set(rec.zoneIndex, [rec]);
  }

  const features: DigitizerFeature[] = [];

  for (const [zoneIndex, group] of grouped.entries()) {
    const zone = legend.zones[zoneIndex];
    let totalWeight = 0;
    let weightedConf = 0;
    for (const r of group) {
      const w = Math.max(1e-3, r.pdfArea);
      totalWeight += w;
      weightedConf += w * r.confidence;
    }
    const zoneConfidence = roundConfidence(
      totalWeight > 0 ? weightedConf / totalWeight : 0.7
    );

    const fallbackNotes = Array.from(
      new Set(
        group
          .filter((r) => r.notes?.startsWith('High-density fallback'))
          .map((r) => r.notes!)
      )
    );
    const dissolvedNotes =
      fallbackNotes.length > 0 ? fallbackNotes.join('; ') : undefined;

    try {
      const inputs = group.map((r) => r.mapMultiPoly);
      const dissolved: PolyCoords[] =
        inputs.length === 1
          ? inputs[0]
          : polygonClipping.union(inputs[0], ...inputs.slice(1));

      for (const polyCoords of dissolved) {
        if (polyCoords.length === 0 || polyCoords[0].length < 4) continue;
        const rewound = rewindGeometry(
          { type: 'Polygon', coordinates: polyCoords },
          false
        ) as Polygon;
        features.push({
          id: newFeatureId(),
          geometry: rewound,
          properties: {
            planning_class: zone.description || zone.code,
            raw_zoning_label: zone.code || zone.description,
            confidence: zoneConfidence,
            source_type: 'digitized',
            source_name: sourceName,
            human_confirmed: false,
            ...(dissolvedNotes ? { notes: dissolvedNotes } : {})
          }
        });
      }
    } catch {
      // Fallback to individual parcel features if union encounters degenerate topology
      features.push(
        ...buildIndividualParcelFeatures(group, legend, sourceName)
      );
    }
  }

  return features;
}

function buildPdfZoneGeometries(
  polygons: ReadonlyArray<VectorExtractedPolygon>,
  zoneCount: number
): PdfZoneGeometry[] {
  const result: PdfZoneGeometry[] = [];
  for (const vp of polygons) {
    if (
      vp.zoneIndex < 0 ||
      vp.zoneIndex >= zoneCount ||
      vp.outerRing.length < 4
    ) {
      continue;
    }
    const outer = closePdfRing(vp.outerRing.map((p): Pair => [p.x, p.y]));
    if (outer.length < 4) continue;
    const holes = vp.holes
      .map((hole) => closePdfRing(hole.map((p): Pair => [p.x, p.y])))
      .filter((r) => r.length >= 4);
    const pdfPoly: PolyCoords = [outer, ...holes];
    const stats = computeMultiPolyPdfBoundsAndArea([pdfPoly]);
    const pdfArea = vp.pdfArea > 0 ? vp.pdfArea : stats.area;
    if (pdfArea <= 1e-6) continue;
    result.push({
      zoneIndex: vp.zoneIndex,
      pdfPoly,
      pdfBbox: stats.bbox,
      pdfArea,
      confidence: vp.confidence
    });
  }
  return result;
}

function closePdfRing(ring: Ring): Ring {
  const cleaned: Ring = [];
  for (const pt of ring) {
    if (!Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) continue;
    if (cleaned.length > 0) {
      const prev = cleaned[cleaned.length - 1];
      if (prev[0] === pt[0] && prev[1] === pt[1]) continue;
    }
    cleaned.push([pt[0], pt[1]]);
  }
  if (cleaned.length < 3) return [];
  const first = cleaned[0];
  const last = cleaned[cleaned.length - 1];
  if (first[0] !== last[0] || first[1] !== last[1]) {
    cleaned.push([first[0], first[1]]);
  }
  return cleaned.length >= 4 ? cleaned : [];
}

function pdfPolyToMapPoly(
  pdfPoly: PolyCoords,
  transform: SolvedTransform
): PolyCoords | null {
  if (pdfPoly.length === 0 || pdfPoly[0].length < 4) return null;
  const mapRings: Ring[] = [];
  for (let r = 0; r < pdfPoly.length; r++) {
    const transformed: Ring = [];
    for (const [x, y] of pdfPoly[r]) {
      const m = transformPoint(transform, { x, y });
      if (!Number.isFinite(m.lon) || !Number.isFinite(m.lat)) continue;
      if (transformed.length > 0) {
        const prev = transformed[transformed.length - 1];
        if (prev[0] === m.lon && prev[1] === m.lat) continue;
      }
      transformed.push([m.lon, m.lat]);
    }
    if (transformed.length < 3) {
      if (r === 0) return null;
      continue;
    }
    const first = transformed[0];
    const last = transformed[transformed.length - 1];
    if (first[0] !== last[0] || first[1] !== last[1]) {
      transformed.push([first[0], first[1]]);
    }
    if (transformed.length < 4) {
      if (r === 0) return null;
      continue;
    }
    mapRings.push(transformed);
  }
  return mapRings.length > 0 ? mapRings : null;
}

function computeMultiPolyPdfBoundsAndArea(multi: PolyCoords[]): {
  bbox: [number, number, number, number];
  area: number;
} {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let area = 0;

  for (const poly of multi) {
    if (poly.length === 0) continue;
    for (const [x, y] of poly[0]) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    area += Math.abs(signedRingArea(poly[0]));
    for (let h = 1; h < poly.length; h++) {
      area -= Math.abs(signedRingArea(poly[h]));
    }
  }

  return {
    bbox: [minX, minY, maxX, maxY],
    area: Math.max(0, area)
  };
}

function computeMultiPolyAreaOnly(multi: PolyCoords[]): number {
  let area = 0;
  for (const poly of multi) {
    if (poly.length === 0) continue;
    area += Math.abs(signedRingArea(poly[0]));
    for (let h = 1; h < poly.length; h++) {
      area -= Math.abs(signedRingArea(poly[h]));
    }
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

function bboxesIntersect(
  a: [number, number, number, number],
  b: [number, number, number, number]
): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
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

function pointInPolygonWithHoles(point: Pair, poly: PolyCoords): boolean {
  if (poly.length === 0 || !pointInRing(point, poly[0])) return false;
  for (let h = 1; h < poly.length; h++) {
    if (pointInRing(point, poly[h])) return false;
  }
  return true;
}

function minDistanceToPolygonRings(point: Pair, poly: PolyCoords): number {
  let minDistSq = Infinity;
  for (const ring of poly) {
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
          : Math.max(
              0,
              Math.min(1, ((point[0] - ax) * dx + (point[1] - ay) * dy) / lenSq)
            );
      const projX = ax + t * dx;
      const projY = ay + t * dy;
      const dSq =
        (point[0] - projX) * (point[0] - projX) +
        (point[1] - projY) * (point[1] - projY);
      if (dSq < minDistSq) minDistSq = dSq;
    }
  }
  return Math.sqrt(minDistSq);
}

function roundConfidence(value: number): number {
  const clamped = Math.max(0.05, Math.min(0.98, value));
  return Math.round(clamped * 100) / 100;
}
