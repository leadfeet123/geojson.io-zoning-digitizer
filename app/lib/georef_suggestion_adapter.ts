import {
  GoogleGenerativeAI,
  SchemaType,
  type Part
} from '@google/generative-ai';
import { logAiError } from 'app/lib/ai_logger';
import { aiEnv } from 'app/lib/env_ai';
import {
  defaultGeorefGeocoder,
  sanitizeRegionValue,
  type GeoBoundingBox,
  type GeorefGeocoder,
  type GroundedIntersectionCandidate,
  type ResolvedJurisdiction
} from 'app/lib/georef_geocoder';
import { isPointInAnyPdfRect, type PdfRect } from 'app/lib/pdf_exclusion';
import {
  classifyPdfTextItems,
  extractJurisdictionHintFromTitleItems,
  extractPdfPageGeorefData,
  inferVectorStreetCrossings,
  renderPdfLandmarkCrops,
  type ExtractedPdfPageContext,
  type PdfLandmarkCrop
} from 'app/lib/pdf_georef_extractor';
import {
  haversineDistanceMeters,
  selectConsistentControlPoints,
  solveAffineTransform,
  type CandidateControlPointOption
} from 'app/lib/transform_engine';
import { nanoid } from 'nanoid';

const GEMINI_TIMEOUT_MS = 30_000;
const CROP_REFINE_TIMEOUT_MS = 12_000;
const FALLBACK_GEMINI_MODELS = [
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
  'gemini-2.5-flash'
];
const DEFAULT_PDF_WIDTH_PT = 612;
const DEFAULT_PDF_HEIGHT_PT = 792;

/** Configured provider category for georeference suggestions. */
export type GeorefSuggestionSource = 'Proxy' | 'Gemini' | 'Heuristic';

/** Granular provenance describing how a suggestion's coordinates were derived. */
export type GeorefSuggestionProvenance =
  | 'geopdf'
  | 'gemini_grounded'
  | 'gemini_estimated'
  | 'vector_text'
  | 'proxy'
  | 'heuristic';

/** Suggested control point pairing unscaled PDF coordinates with WGS-84 coordinates. */
export interface GeorefSuggestion {
  id: string;
  pdf: {
    /** Unscaled PDF user-space X coordinate (points at scale = 1). */
    x: number;
    /** Unscaled PDF user-space Y coordinate (points at scale = 1). */
    y: number;
    page: number;
  };
  map: {
    lon: number;
    lat: number;
  };
  confidence: number;
  rationale: string;
  provenance?: GeorefSuggestionProvenance;
  identifiedRegion?: string;
  /** Optional sanitized diagnostic note when falling back from AI grounding. */
  diagnosticMessage?: string;
}

/** Input payload for requesting georeference control-point suggestions. */
export interface GeorefSuggestionRequest {
  page: number;
  mapCenter: {
    lon: number;
    lat: number;
  };
  mapBounds: {
    west: number;
    south: number;
    east: number;
    north: number;
  };
  base64Image?: string;
  /** Rendered canvas width (legacy fallback when pdfPageWidth is omitted). */
  imageWidth?: number;
  /** Rendered canvas height (legacy fallback when pdfPageHeight is omitted). */
  imageHeight?: number;
  /** Unscaled PDF page width in points (scale = 1). */
  pdfPageWidth?: number;
  /** Unscaled PDF page height in points (scale = 1). */
  pdfPageHeight?: number;
  /** Source PDF file used for high-res offscreen rendering, vector text, and GeoPDF parsing. */
  pdfFile?: File;
  /** Optional filename hint (e.g. "Champaign_Zoning_2025.pdf"). */
  sourceName?: string;
  /** Optional pre-extracted PDF page context. */
  extractedContext?: ExtractedPdfPageContext | null;
  /** Optional PDF rectangular regions in unscaled page points to exclude from analysis. */
  excludedRegions?: ReadonlyArray<PdfRect>;
  /**
   * Optional hook invoked as soon as the target municipality/quadrant bounding box is
   * resolved so the map can zoom to the target area before markers are placed.
   */
  onTargetRegionResolved?: (region: {
    displayName: string;
    bounds: GeoBoundingBox;
  }) => Promise<void> | void;
}

/** Adapter contract for suggesting georeference control point pairs. */
export interface GeorefSuggestionAdapter {
  suggestPoints(request: GeorefSuggestionRequest): Promise<GeorefSuggestion[]>;
}

/**
 * Resolves the active georeference suggestion source label in priority order.
 */
export function resolveGeorefSuggestionSource(
  proxyUrl: string,
  geminiApiKey: string
): GeorefSuggestionSource {
  if (proxyUrl) {
    return 'Proxy';
  }

  if (geminiApiKey) {
    return 'Gemini';
  }

  return 'Heuristic';
}

interface RemoteGeorefSuggestionResponse {
  suggestions: Array<{
    pdf: {
      x: number;
      y: number;
      page: number;
    };
    map: {
      lon: number;
      lat: number;
    };
    confidence: number;
    rationale: string;
  }>;
}

interface LegacyParsedSuggestion {
  pdf?: {
    x?: number;
    y?: number;
    page?: number;
  };
  map?: {
    lon?: number | string;
    lat?: number | string;
  };
  confidence?: number;
  rationale?: string;
}

interface GeminiLandmarkItem {
  street_1?: string;
  street_2?: string;
  /** Native Gemini 2D spatial coordinate [y, x] normalized to 0..1000. */
  point_2d?: number[];
  pdf?: {
    x?: number;
    y?: number;
    page?: number;
  };
  approximate_lon?: number | string;
  approximate_lat?: number | string;
  map?: {
    lon?: number | string;
    lat?: number | string;
  };
  confidence?: number;
  rationale?: string;
}

interface GeminiStructuredGeorefPayload {
  geographic_context?: {
    municipality?: string;
    county?: string;
    state?: string;
    country?: string;
    identified_region?: string;
    north_up?: boolean;
  };
  landmarks?: GeminiLandmarkItem[];
  suggestions?: LegacyParsedSuggestion[];
}

/** Parsed landmark candidate normalized to [0, 1] page fractions before scaling. */
export interface ParsedModelLandmark {
  street1: string;
  street2: string;
  /** Normalized X fraction in [0, 1]. */
  normX: number;
  /** Normalized Y fraction in [0, 1]. */
  normY: number;
  page: number;
  approxLon?: number;
  approxLat?: number;
  confidence: number;
  rationale: string;
}

/**
 * Parses legacy or structured model JSON into GeorefSuggestion items.
 */
export function parseGeorefSuggestionResponse(
  jsonStr: string,
  fallbackPage: number
): GeorefSuggestion[] {
  try {
    const cleaned = stripMarkdownCodeFence(jsonStr);
    const parsed = JSON.parse(cleaned) as GeminiStructuredGeorefPayload;
    if (!Array.isArray(parsed.suggestions)) {
      return [];
    }

    return parsed.suggestions
      .filter((suggestion) => suggestion?.pdf && suggestion?.map)
      .map((suggestion) => {
        const lon = Number(suggestion.map?.lon);
        const lat = Number(suggestion.map?.lat);
        return {
          id: nanoid(10),
          pdf: {
            x: Number(suggestion.pdf?.x) || 0,
            y: Number(suggestion.pdf?.y) || 0,
            page: Number(suggestion.pdf?.page) || fallbackPage
          },
          map: {
            lon: Number.isNaN(lon) ? 0 : lon,
            lat: Number.isNaN(lat) ? 0 : lat
          },
          confidence: clamp01(Number(suggestion.confidence) || 0),
          rationale: String(suggestion.rationale ?? '').trim()
        };
      })
      .filter(
        (suggestion) =>
          suggestion.map.lon !== 0 &&
          suggestion.map.lat !== 0 &&
          Number.isFinite(suggestion.map.lon) &&
          Number.isFinite(suggestion.map.lat)
      );
  } catch {
    return [];
  }
}

/** Optional image/page dimension context used to normalize pixel-space model coordinates. */
export interface LandmarkCoordinateScaleHint {
  imageWidth?: number;
  imageHeight?: number;
  pdfWidth?: number;
  pdfHeight?: number;
}

/**
 * Parses Gemini's structured geographic context and [y, x] 0..1000 landmark output,
 * automatically normalizing pixel-space coordinates if a model emits image/PDF pixels.
 */
export function parseStructuredGeminiLandmarks(
  jsonStr: string,
  fallbackPage: number,
  scaleHint?: LandmarkCoordinateScaleHint
): {
  context: NonNullable<GeminiStructuredGeorefPayload['geographic_context']>;
  landmarks: ParsedModelLandmark[];
} {
  try {
    const cleaned = stripMarkdownCodeFence(jsonStr);
    const parsed = JSON.parse(cleaned) as GeminiStructuredGeorefPayload;
    const rawCtx = parsed.geographic_context ?? {};
    const context: NonNullable<
      GeminiStructuredGeorefPayload['geographic_context']
    > = {
      municipality: sanitizeRegionValue(rawCtx.municipality) || undefined,
      county: sanitizeRegionValue(rawCtx.county) || undefined,
      state: sanitizeRegionValue(rawCtx.state) || undefined,
      country: sanitizeRegionValue(rawCtx.country) || undefined,
      identified_region:
        sanitizeRegionValue(rawCtx.identified_region) || undefined,
      north_up: rawCtx.north_up
    };
    const rawItems: GeminiLandmarkItem[] = Array.isArray(parsed.landmarks)
      ? parsed.landmarks
      : Array.isArray(parsed.suggestions)
        ? parsed.suggestions
        : [];

    // Detect if the model returned image/PDF pixel coordinates (>1005) across the batch
    let maxFirst = 0;
    let maxSecond = 0;
    for (const item of rawItems) {
      if (Array.isArray(item.point_2d) && item.point_2d.length >= 2) {
        const v0 = Number(item.point_2d[0]);
        const v1 = Number(item.point_2d[1]);
        if (Number.isFinite(v0) && v0 > maxFirst) maxFirst = v0;
        if (Number.isFinite(v1) && v1 > maxSecond) maxSecond = v1;
      }
    }

    let denomY = 1000;
    let denomX = 1000;
    if (maxFirst > 1015 || maxSecond > 1015) {
      const imgW = scaleHint?.imageWidth ?? 0;
      const imgH = scaleHint?.imageHeight ?? 0;
      const pdfW = scaleHint?.pdfWidth ?? 0;
      const pdfH = scaleHint?.pdfHeight ?? 0;
      if (
        imgW > 0 &&
        imgH > 0 &&
        maxFirst <= imgH * 1.05 &&
        maxSecond <= imgW * 1.05
      ) {
        denomY = imgH;
        denomX = imgW;
      } else if (
        pdfW > 0 &&
        pdfH > 0 &&
        maxFirst <= pdfH * 1.05 &&
        maxSecond <= pdfW * 1.05
      ) {
        denomY = pdfH;
        denomX = pdfW;
      } else {
        denomY = Math.max(1000, maxFirst);
        denomX = Math.max(1000, maxSecond);
      }
    }

    const landmarks: ParsedModelLandmark[] = [];
    for (const item of rawItems) {
      let normX: number | null = null;
      let normY: number | null = null;

      if (Array.isArray(item.point_2d) && item.point_2d.length >= 2) {
        const rawY = Number(item.point_2d[0]);
        const rawX = Number(item.point_2d[1]);
        if (Number.isFinite(rawY) && Number.isFinite(rawX)) {
          // Native Gemini 0..1000 [y, x] integers (also tolerate 0..1 floats or detected pixel space)
          if (
            denomX === 1000 &&
            denomY === 1000 &&
            rawX <= 1.01 &&
            rawY <= 1.01 &&
            (rawX < 1 || rawY < 1)
          ) {
            normX = rawX;
            normY = rawY;
          } else {
            normX = rawX / denomX;
            normY = rawY / denomY;
          }
        }
      } else if (item.pdf) {
        const px = Number(item.pdf.x);
        const py = Number(item.pdf.y);
        if (Number.isFinite(px) && Number.isFinite(py)) {
          if (px >= -0.01 && px <= 1.01 && py >= -0.01 && py <= 1.01) {
            normX = px;
            normY = py;
          } else if (px >= 0 && px <= 1000 && py >= 0 && py <= 1000) {
            normX = px / 1000;
            normY = py / 1000;
          } else if (
            scaleHint?.imageWidth &&
            scaleHint?.imageHeight &&
            px >= 0 &&
            px <= scaleHint.imageWidth * 1.05 &&
            py >= 0 &&
            py <= scaleHint.imageHeight * 1.05
          ) {
            normX = px / scaleHint.imageWidth;
            normY = py / scaleHint.imageHeight;
          }
        }
      }

      if (
        normX === null ||
        normY === null ||
        normX < -0.02 ||
        normX > 1.02 ||
        normY < -0.02 ||
        normY > 1.02
      ) {
        continue;
      }

      const clampedNormX = clamp01(normX);
      const clampedNormY = clamp01(normY);

      const rawLon = Number(item.approximate_lon ?? item.map?.lon);
      const rawLat = Number(item.approximate_lat ?? item.map?.lat);
      const hasApproxCoord =
        Number.isFinite(rawLon) &&
        Number.isFinite(rawLat) &&
        Math.abs(rawLat) <= 90 &&
        Math.abs(rawLon) <= 180 &&
        !(rawLon === 0 && rawLat === 0);

      const street1 = String(item.street_1 ?? '').trim();
      const street2 = String(item.street_2 ?? '').trim();

      landmarks.push({
        street1,
        street2,
        normX: clampedNormX,
        normY: clampedNormY,
        page: Number(item.pdf?.page) || fallbackPage,
        approxLon: hasApproxCoord ? rawLon : undefined,
        approxLat: hasApproxCoord ? rawLat : undefined,
        confidence: clamp01(Number(item.confidence) || 0.7),
        rationale:
          String(item.rationale ?? '').trim() ||
          (street1 && street2 ? `${street1} & ${street2}` : 'Map landmark')
      });
    }

    return { context, landmarks };
  } catch {
    return { context: {}, landmarks: [] };
  }
}

/**
 * Optional proxy-backed adapter configured from environment variables.
 */
export class RemoteGeorefSuggestionAdapter implements GeorefSuggestionAdapter {
  constructor(
    private readonly apiUrl: string,
    private readonly geminiApiKey = ''
  ) {}

  async suggestPoints(
    request: GeorefSuggestionRequest
  ): Promise<GeorefSuggestion[]> {
    // Strip non-serializable File/callback fields before JSON.stringify
    const {
      pdfFile: _pdfFile,
      extractedContext: _ctx,
      onTargetRegionResolved: _onRegionResolved,
      ...serializable
    } = request;
    const response = await fetch(this.apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(this.geminiApiKey ? { 'X-Gemini-Api-Key': this.geminiApiKey } : {})
      },
      body: JSON.stringify(serializable)
    });

    if (!response.ok) {
      throw new Error(
        `Georef suggestion API failed with status ${response.status}`
      );
    }

    const payload = (await response.json()) as RemoteGeorefSuggestionResponse;
    const excludedRegions = request.excludedRegions ?? [];

    return payload.suggestions
      .filter(
        (suggestion) =>
          excludedRegions.length === 0 ||
          !isPointInAnyPdfRect(suggestion.pdf, excludedRegions)
      )
      .map((suggestion) => ({
        id: nanoid(10),
        pdf: suggestion.pdf,
        map: suggestion.map,
        confidence: suggestion.confidence,
        rationale: suggestion.rationale,
        provenance: 'proxy'
      }));
  }
}

/**
 * Gemini-backed georeferencing adapter with GeoPDF metadata extraction, vector text
 * assistance, road-network intersection grounding, crop-level refinement, and RANSAC verification.
 */
export class GeminiGeorefSuggestionAdapter implements GeorefSuggestionAdapter {
  constructor(
    private readonly apiKey: string,
    private readonly fallback: GeorefSuggestionAdapter = new HeuristicGeorefSuggestionAdapter(),
    private readonly geocoder: GeorefGeocoder = defaultGeorefGeocoder
  ) {}

  async suggestPoints(
    request: GeorefSuggestionRequest
  ): Promise<GeorefSuggestion[]> {
    const context = await resolvePageContext(request);
    const { pdfWidth, pdfHeight } = resolveTargetPdfDimensions(
      request,
      context
    );
    const excludedRegions = request.excludedRegions ?? [];

    // 1. Exact embedded GeoPDF registration metadata takes priority when present
    if (context && context.embeddedGeoPoints.length >= 3) {
      const geoPts = context.embeddedGeoPoints.slice(0, 4);
      const geoBounds = computePointListBounds(geoPts.map((pt) => pt.map));
      if (geoBounds) {
        await request.onTargetRegionResolved?.({
          displayName: 'Embedded GeoPDF area',
          bounds: geoBounds
        });
      }
      return geoPts.map((pt, idx) => ({
        id: nanoid(10),
        pdf: {
          x: roundCoord(pt.pdf.x),
          y: roundCoord(pt.pdf.y),
          page: request.page
        },
        map: pt.map,
        confidence: 0.98,
        rationale: `Embedded GeoPDF registration point ${idx + 1}`,
        provenance: 'geopdf'
      }));
    }

    if (!this.apiKey) {
      return this.fallback.suggestPoints({
        ...request,
        extractedContext: context,
        pdfPageWidth: pdfWidth,
        pdfPageHeight: pdfHeight
      });
    }

    const genAI = new GoogleGenerativeAI(this.apiKey);

    try {
      const imageDataUrl = context?.highResBase64Image ?? request.base64Image;
      const prompt = buildLandmarkExtractionPrompt(request, context);

      const contentParts: Array<string | Part> = [prompt];
      if (imageDataUrl) {
        const inlinePart = dataUrlToGenerativePart(imageDataUrl);
        if (inlinePart) {
          contentParts.push(inlinePart);
        }
      }

      const { text: rawResponseText, modelUsed } =
        await this.generateJsonWithModelFallback(
          genAI,
          contentParts,
          GEMINI_SCHEMA,
          GEMINI_TIMEOUT_MS,
          { thinkingLevel: 'LOW' }
        );

      const { context: geoContext, landmarks: rawLandmarks } =
        parseStructuredGeminiLandmarks(rawResponseText, request.page, {
          imageWidth: context?.renderedWidth ?? request.imageWidth,
          imageHeight: context?.renderedHeight ?? request.imageHeight,
          pdfWidth,
          pdfHeight
        });
      const landmarks =
        excludedRegions.length > 0
          ? rawLandmarks.filter(
              (lm) =>
                !isPointInAnyPdfRect(
                  { x: lm.normX * pdfWidth, y: lm.normY * pdfHeight },
                  excludedRegions
                )
            )
          : rawLandmarks;

      if (landmarks.length === 0) {
        return this.runFallbackWithDiagnostic(
          {
            ...request,
            extractedContext: context,
            pdfPageWidth: pdfWidth,
            pdfPageHeight: pdfHeight
          },
          `Gemini (${modelUsed}) did not identify street intersections on this page`
        );
      }

      const modelCluster = computeModelCoordinateCluster(landmarks);
      const pdfTitleHints = extractJurisdictionHintFromTitleItems(
        context?.titleTextCandidates ?? []
      );

      // 2. Ground municipality/county/state and street intersections on real road geometry
      let jurisdiction = await this.geocoder.resolveJurisdiction({
        municipality: geoContext.municipality || pdfTitleHints.municipality,
        county: geoContext.county || pdfTitleHints.county,
        state: geoContext.state || pdfTitleHints.state,
        country: geoContext.country || 'USA',
        rawRegionText:
          geoContext.identified_region || pdfTitleHints.rawRegionText,
        sourceName: request.sourceName ?? request.pdfFile?.name,
        proximityHint: modelCluster?.center,
        viewportHint: {
          center: request.mapCenter,
          bounds: request.mapBounds
        }
      });

      const contextRegionLabel =
        [
          geoContext.municipality || pdfTitleHints.municipality,
          geoContext.county || pdfTitleHints.county,
          geoContext.state || pdfTitleHints.state
        ]
          .filter(Boolean)
          .join(', ') ||
        geoContext.identified_region ||
        pdfTitleHints.rawRegionText;

      // If jurisdiction lookup failed or only echoed an unrelated map viewport while Gemini's
      // landmark coordinates cluster elsewhere, search road intersections around Gemini's cluster.
      if (
        modelCluster &&
        (!jurisdiction ||
          (jurisdiction.source === 'viewport' &&
            haversineDistanceMeters(jurisdiction.center, modelCluster.center) >
              50_000))
      ) {
        jurisdiction = {
          displayName: contextRegionLabel || 'Estimated map area',
          center: modelCluster.center,
          bbox: modelCluster.bbox,
          focusBbox: modelCluster.focusBbox,
          source: 'model_estimate'
        };
      }

      if (jurisdiction && jurisdiction.source !== 'viewport') {
        await request.onTargetRegionResolved?.({
          displayName: contextRegionLabel || jurisdiction.displayName,
          bounds: jurisdiction.focusBbox ?? jurisdiction.bbox
        });
      }

      const intersectionQueries = landmarks
        .map((lm, idx) => ({
          id: `lm-${idx}`,
          street1: lm.street1,
          street2: lm.street2
        }))
        .filter((q) => q.street1.length > 0 && q.street2.length > 0);

      let groundedMap =
        jurisdiction && intersectionQueries.length > 0
          ? await this.geocoder.resolveIntersections(
              intersectionQueries,
              jurisdiction
            )
          : new Map<string, GroundedIntersectionCandidate[]>();

      let groundedGroupCount = countGroundedGroups(groundedMap);

      // If a named jurisdiction lookup resolved to a homonymous city in the wrong area
      // (yielding <3 road matches while Gemini's coordinates cluster outside that bbox),
      // retry road grounding around Gemini's coordinate cluster.
      if (
        groundedGroupCount < 3 &&
        modelCluster &&
        jurisdiction &&
        jurisdiction.source !== 'model_estimate' &&
        !pointInBbox(modelCluster.center, jurisdiction.bbox) &&
        intersectionQueries.length > 0
      ) {
        const clusterJurisdiction: ResolvedJurisdiction = {
          displayName: contextRegionLabel || jurisdiction.displayName,
          center: modelCluster.center,
          bbox: modelCluster.bbox,
          focusBbox: modelCluster.focusBbox,
          source: 'model_estimate'
        };
        const retryGrounded = await this.geocoder.resolveIntersections(
          intersectionQueries,
          clusterJurisdiction
        );
        if (countGroundedGroups(retryGrounded) > groundedGroupCount) {
          groundedMap = retryGrounded;
          groundedGroupCount = countGroundedGroups(retryGrounded);
          jurisdiction = clusterJurisdiction;
          await request.onTargetRegionResolved?.({
            displayName: clusterJurisdiction.displayName,
            bounds: clusterJurisdiction.focusBbox ?? clusterJurisdiction.bbox
          });
        }
      }

      const regionLabel =
        jurisdiction &&
        jurisdiction.source !== 'viewport' &&
        jurisdiction.source !== 'model_estimate'
          ? jurisdiction.displayName
          : contextRegionLabel;

      interface LandmarkSelectionMeta {
        landmarkIndex: number;
        landmark: ParsedModelLandmark;
        grounded: boolean;
        matchedNames: string;
        sourceConfidence: number;
      }

      const buildCandidateGroups = (
        transposeXY: boolean,
        includeUngrounded: boolean,
        strictBboxFilter: boolean
      ): CandidateControlPointOption<LandmarkSelectionMeta>[][] => {
        const groups: CandidateControlPointOption<LandmarkSelectionMeta>[][] =
          [];

        landmarks.forEach((lm, idx) => {
          const pdfPt = transposeXY
            ? { x: lm.normY * pdfWidth, y: lm.normX * pdfHeight }
            : { x: lm.normX * pdfWidth, y: lm.normY * pdfHeight };
          if (isPointInAnyPdfRect(pdfPt, excludedRegions)) return;
          const groundedHits = groundedMap.get(`lm-${idx}`) ?? [];

          if (groundedHits.length > 0) {
            groups.push(
              groundedHits.map((hit) => ({
                pdf: pdfPt,
                map: { lon: hit.lon, lat: hit.lat },
                priorConfidence: hit.confidence,
                metadata: {
                  landmarkIndex: idx,
                  landmark: lm,
                  grounded: true,
                  matchedNames: hit.matchedNames,
                  sourceConfidence: hit.confidence
                }
              }))
            );
            return;
          }

          if (
            includeUngrounded &&
            lm.approxLon !== undefined &&
            lm.approxLat !== undefined
          ) {
            const withinJurisdiction =
              !strictBboxFilter ||
              !jurisdiction ||
              jurisdiction.source === 'viewport' ||
              jurisdiction.source === 'model_estimate' ||
              (lm.approxLon >= jurisdiction.bbox.west - 0.2 &&
                lm.approxLon <= jurisdiction.bbox.east + 0.2 &&
                lm.approxLat >= jurisdiction.bbox.south - 0.2 &&
                lm.approxLat <= jurisdiction.bbox.north + 0.2);

            if (withinJurisdiction) {
              groups.push([
                {
                  pdf: pdfPt,
                  map: { lon: lm.approxLon, lat: lm.approxLat },
                  priorConfidence: Math.min(0.48, lm.confidence * 0.55),
                  metadata: {
                    landmarkIndex: idx,
                    landmark: lm,
                    grounded: false,
                    matchedNames: lm.rationale,
                    sourceConfidence: Math.min(0.48, lm.confidence * 0.55)
                  }
                }
              ]);
            }
          }
        });

        return groups;
      };

      const pdfSpanHint = Math.max(pdfWidth, pdfHeight);
      const primaryGroups = buildCandidateGroups(
        false,
        groundedGroupCount < 3,
        true
      );

      let consistent =
        selectConsistentControlPoints(primaryGroups, {
          maxPoints: 4,
          expectedRotationDegrees:
            geoContext.north_up === false ? undefined : 0,
          maxRotationDeviationDegrees:
            geoContext.north_up === false ? undefined : 30,
          pdfSpanHint
        }) ??
        // Retry without strict North-up angle gate in case the map is rotated without a detected North arrow
        selectConsistentControlPoints(primaryGroups, {
          maxPoints: 4,
          pdfSpanHint
        });

      // Auto-recover if a model returned [x, y] instead of native [y, x]: swapping axes flips
      // orientation (det < 0 -> det > 0) so a North-up consensus cleanly validates it.
      if (!consistent && geoContext.north_up !== false) {
        const transposedGroups = buildCandidateGroups(
          true,
          groundedGroupCount < 3,
          true
        );
        consistent = selectConsistentControlPoints(transposedGroups, {
          maxPoints: 4,
          expectedRotationDegrees: 0,
          maxRotationDeviationDegrees: 25,
          pdfSpanHint
        });
      }

      // If sparse road matches or noisy approximate coordinates prevented strict consensus,
      // try a relaxed geometric sanity check before giving up on affine filtering.
      if (!consistent) {
        const relaxedGroups = buildCandidateGroups(false, true, false);
        consistent =
          selectConsistentControlPoints(relaxedGroups, {
            maxPoints: 4,
            pdfSpanHint,
            inlierToleranceFraction: 0.1,
            maxAnisotropy: 2.2
          }) ??
          (geoContext.north_up !== false
            ? selectConsistentControlPoints(
                buildCandidateGroups(true, true, false),
                {
                  maxPoints: 4,
                  expectedRotationDegrees: 0,
                  maxRotationDeviationDegrees: 30,
                  pdfSpanHint,
                  inlierToleranceFraction: 0.1,
                  maxAnisotropy: 2.2
                }
              )
            : null);
      }

      if (consistent && consistent.selected.length >= 3) {
        let finalPoints = consistent.selected.map((sel) => ({
          pdf: { ...sel.pdf },
          map: sel.map,
          residualMeters: sel.residualMeters,
          meta: sel.metadata!
        }));

        // 3. Zoomed high-DPI crop refinement on the PDF when pre-refinement residual warrants snapping
        if (
          request.pdfFile &&
          consistent.rmsErrorMeters > 35 &&
          finalPoints.some((pt) => pt.meta.grounded)
        ) {
          finalPoints = await this.refinePdfPointsWithCrops(
            genAI,
            request.pdfFile,
            request.page,
            finalPoints,
            modelUsed,
            excludedRegions
          );
        }

        return finalPoints.map((pt) => {
          const residualPenalty = Math.min(
            0.25,
            pt.residualMeters /
              Math.max(150, consistent.scaleMetersPerPdfUnit * 80)
          );
          const calibratedConfidence = pt.meta.grounded
            ? clamp01(
                Math.max(0.55, pt.meta.sourceConfidence - residualPenalty)
              )
            : clamp01(Math.min(0.48, pt.meta.sourceConfidence));

          const prefix = pt.meta.grounded
            ? 'Verified intersection'
            : 'Estimated landmark (unverified road match)';

          return {
            id: nanoid(10),
            pdf: {
              x: roundCoord(pt.pdf.x),
              y: roundCoord(pt.pdf.y),
              page: pt.meta.landmark.page
            },
            map: pt.map,
            confidence: calibratedConfidence,
            rationale: `${prefix}: ${pt.meta.matchedNames}${regionLabel ? ` (${regionLabel})` : ''}`,
            provenance: pt.meta.grounded
              ? 'gemini_grounded'
              : 'gemini_estimated',
            identifiedRegion: regionLabel
          };
        });
      }

      // Preserve Gemini's actual located intersections rather than collapsing to 4 dummy
      // viewport corners when road-network grounding was incomplete or unavailable.
      const degradedSuggestions = buildDegradedGeminiSuggestions(
        landmarks,
        groundedMap,
        pdfWidth,
        pdfHeight,
        regionLabel,
        jurisdiction,
        modelCluster
      );
      if (degradedSuggestions.length > 0) {
        return degradedSuggestions;
      }

      return this.runFallbackWithDiagnostic(
        {
          ...request,
          extractedContext: context,
          pdfPageWidth: pdfWidth,
          pdfPageHeight: pdfHeight
        },
        'AI returned landmarks without usable map coordinates'
      );
    } catch (error) {
      logAiError('georef', error);
      return this.runFallbackWithDiagnostic(
        {
          ...request,
          extractedContext: context,
          pdfPageWidth: pdfWidth,
          pdfPageHeight: pdfHeight
        },
        summarizeAiFailureReason(error)
      );
    }
  }

  private async runFallbackWithDiagnostic(
    request: GeorefSuggestionRequest,
    diagnosticMessage: string
  ): Promise<GeorefSuggestion[]> {
    const suggestions = await this.fallback.suggestPoints(request);
    return suggestions.map((s) =>
      s.provenance === 'heuristic' ? { ...s, diagnosticMessage } : s
    );
  }

  private async generateJsonWithModelFallback(
    genAI: GoogleGenerativeAI,
    parts: Array<string | Part>,
    responseSchema: Record<string, unknown>,
    timeoutMs: number,
    options: {
      preferredModel?: string;
      thinkingLevel?: 'LOW' | 'MEDIUM';
    } = {}
  ): Promise<{ text: string; modelUsed: string }> {
    const primaryModel = aiEnv.GEMINI_MODEL.trim();
    const orderedCandidates = [
      options.preferredModel?.trim(),
      primaryModel,
      ...FALLBACK_GEMINI_MODELS
    ].filter((m): m is string => Boolean(m));
    const modelsToTry = Array.from(new Set(orderedCandidates));
    const thinkingLevel = options.thinkingLevel ?? 'LOW';

    const startedAt = Date.now();
    const maxTotalMs = Math.max(timeoutMs * 3.5, 110_000);
    let lastError: unknown;
    for (let modelIdx = 0; modelIdx < modelsToTry.length; modelIdx++) {
      const modelName = modelsToTry[modelIdx];
      const attemptVariants = /^gemini-[34]/i.test(modelName)
        ? [true, false]
        : [false];

      for (const includeThinkingConfig of attemptVariants) {
        const remainingMs = maxTotalMs - (Date.now() - startedAt);
        if (modelIdx > 0 && remainingMs < 5_000) {
          break;
        }
        const attemptTimeoutMs = Math.min(
          modelIdx === 0 ? timeoutMs : Math.min(timeoutMs, 25_000),
          Math.max(5_000, remainingMs)
        );
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), attemptTimeoutMs);
        try {
          const generationConfig = buildGeminiGenerationConfig(
            modelName,
            responseSchema,
            thinkingLevel,
            includeThinkingConfig
          );
          const model = genAI.getGenerativeModel({
            model: modelName,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            generationConfig: generationConfig as any
          });

          const result = await model.generateContent(parts, {
            signal: controller.signal
          });
          const text = extractResponseText(result.response);
          if (!text.trim()) {
            throw new Error(`Empty response from Gemini model ${modelName}`);
          }
          return { text, modelUsed: modelName };
        } catch (err) {
          lastError = err;
          const msg = err instanceof Error ? err.message : String(err);

          // Invalid API key will fail identically across every model — fail fast.
          if (isInvalidApiKeyError(msg)) {
            throw err;
          }

          // If thinkingConfig itself triggered a 400 validation error, retry this same model without it.
          if (
            includeThinkingConfig &&
            /400|invalid|unknown\s+name|thinking/i.test(msg)
          ) {
            continue;
          }

          logAiError(`georef:${modelName}`, err);
          // Otherwise move on to the next fallback model (handles 403/429 paid-tier-only, 404, 503, timeouts).
          break;
        } finally {
          clearTimeout(timer);
        }
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error('Gemini georeference generation failed');
  }

  private async refinePdfPointsWithCrops<
    TMeta extends {
      landmark: ParsedModelLandmark;
    }
  >(
    genAI: GoogleGenerativeAI,
    pdfFile: File,
    page: number,
    points: Array<{
      pdf: { x: number; y: number };
      map: { lon: number; lat: number };
      residualMeters: number;
      meta: TMeta;
    }>,
    preferredModel?: string,
    excludedRegions: ReadonlyArray<PdfRect> = []
  ): Promise<typeof points> {
    try {
      const targets = points.map((pt, idx) => ({
        id: `c${idx}`,
        x: pt.pdf.x,
        y: pt.pdf.y
      }));
      const crops: PdfLandmarkCrop[] = await renderPdfLandmarkCrops(
        pdfFile,
        page,
        targets,
        excludedRegions
      );
      if (crops.length !== points.length) {
        return points;
      }

      const cropDescriptions = points
        .map(
          (pt, idx) =>
            `Crop c${idx}: locate the exact road-centerline intersection of "${pt.meta.landmark.street1}" and "${pt.meta.landmark.street2}" (do NOT point at the street name text label — point at the exact center where the two road centerlines cross).`
        )
        .join('\n');

      const refinePrompt =
        `You are given ${crops.length} zoomed-in map crops in order (c0 to c${crops.length - 1}).\n` +
        `${cropDescriptions}\n` +
        `For each crop id, return 'found': true and 'point_2d': [y, x] normalized 0..1000 within that crop, or 'found': false if the intersection is not inside that crop.`;

      const parts: Array<string | Part> = [refinePrompt];
      for (const crop of crops) {
        const inline = dataUrlToGenerativePart(crop.base64Image);
        if (!inline) return points;
        parts.push(`Crop ${crop.id}:`);
        parts.push(inline);
      }

      const { text } = await this.generateJsonWithModelFallback(
        genAI,
        parts,
        CROP_REFINE_SCHEMA,
        CROP_REFINE_TIMEOUT_MS,
        { preferredModel, thinkingLevel: 'LOW' }
      );

      const parsed = JSON.parse(stripMarkdownCodeFence(text)) as {
        refined?: Array<{
          id?: string;
          found?: boolean;
          point_2d?: number[];
        }>;
      };
      if (!Array.isArray(parsed.refined)) return points;

      const refinedCandidates = points.map((pt, idx) => {
        const match = parsed.refined?.find((r) => r.id === `c${idx}`);
        const crop = crops[idx];
        if (
          !match?.found ||
          !Array.isArray(match.point_2d) ||
          match.point_2d.length < 2
        ) {
          return pt;
        }
        const cy = Number(match.point_2d[0]);
        const cx = Number(match.point_2d[1]);
        if (
          !Number.isFinite(cy) ||
          !Number.isFinite(cx) ||
          cx < 0 ||
          cx > 1000 ||
          cy < 0 ||
          cy > 1000
        ) {
          return pt;
        }

        const nextPdf = {
          x: crop.cropMinX + (cx / 1000) * crop.cropWidth,
          y: crop.cropMinY + (cy / 1000) * crop.cropHeight
        };
        if (
          excludedRegions.length > 0 &&
          isPointInAnyPdfRect(nextPdf, excludedRegions)
        ) {
          return pt;
        }

        return {
          ...pt,
          pdf: nextPdf
        };
      });

      // Only adopt crop-refined coordinates if affine fit improves or stays consistent
      const beforeSolve = solveAffineTransform(points);
      const afterSolve = solveAffineTransform(refinedCandidates);
      if (afterSolve.rmsErrorMeters <= beforeSolve.rmsErrorMeters * 1.15 + 8) {
        return refinedCandidates.map((pt, idx) => ({
          ...pt,
          residualMeters: afterSolve.residuals[idx].errorMeters
        }));
      }

      return points;
    } catch {
      return points;
    }
  }
}

/**
 * Deterministic georeference suggestion adapter that uses embedded GeoPDF metadata
 * or vector PDF street-label crossings + road-network geocoding when available,
 * resolving and zooming to the PDF's municipality before falling back to area estimates.
 */
export class HeuristicGeorefSuggestionAdapter implements GeorefSuggestionAdapter {
  constructor(
    private readonly geocoder: GeorefGeocoder = defaultGeorefGeocoder
  ) {}

  async suggestPoints(
    request: GeorefSuggestionRequest
  ): Promise<GeorefSuggestion[]> {
    const context = await resolvePageContext(request);
    const { pdfWidth, pdfHeight } = resolveTargetPdfDimensions(
      request,
      context
    );

    // 1. Embedded GeoPDF fast path
    if (context && context.embeddedGeoPoints.length >= 3) {
      const geoPts = context.embeddedGeoPoints.slice(0, 4);
      const geoBounds = computePointListBounds(geoPts.map((pt) => pt.map));
      if (geoBounds) {
        await request.onTargetRegionResolved?.({
          displayName: 'Embedded GeoPDF area',
          bounds: geoBounds
        });
      }
      return geoPts.map((pt, idx) => ({
        id: nanoid(10),
        pdf: {
          x: roundCoord(pt.pdf.x),
          y: roundCoord(pt.pdf.y),
          page: request.page
        },
        map: pt.map,
        confidence: 0.98,
        rationale: `Embedded GeoPDF registration point ${idx + 1}`,
        provenance: 'geopdf'
      }));
    }

    const titleHint = extractJurisdictionHintFromTitleItems(
      context?.titleTextCandidates ?? []
    );
    const sourceName = request.sourceName ?? request.pdfFile?.name;
    const hasRegionSignal = Boolean(
      titleHint.municipality ||
      titleHint.county ||
      titleHint.state ||
      sourceName ||
      (context && context.streetTextItems.length >= 4)
    );

    const jurisdiction = hasRegionSignal
      ? await this.geocoder.resolveJurisdiction({
          municipality: titleHint.municipality,
          county: titleHint.county,
          state: titleHint.state,
          country: 'USA',
          rawRegionText: titleHint.rawRegionText,
          sourceName,
          viewportHint: {
            center: request.mapCenter,
            bounds: request.mapBounds
          }
        })
      : null;

    if (jurisdiction && jurisdiction.source !== 'viewport') {
      await request.onTargetRegionResolved?.({
        displayName: jurisdiction.displayName,
        bounds: jurisdiction.focusBbox ?? jurisdiction.bbox
      });
    }

    // 2. Vector street-label crossing + OSM road intersection solver (no AI key needed!)
    if (context && context.streetTextItems.length >= 4 && jurisdiction) {
      const crossings = inferVectorStreetCrossings(
        context.streetTextItems,
        pdfWidth,
        pdfHeight,
        16
      );

      if (crossings.length >= 3) {
        const queries = crossings.map((c, idx) => ({
          id: `vc-${idx}`,
          street1: c.street1,
          street2: c.street2
        }));
        const grounded = await this.geocoder.resolveIntersections(
          queries,
          jurisdiction
        );

        const groups: CandidateControlPointOption<{
          label: string;
          confidence: number;
        }>[][] = [];

        crossings.forEach((c, idx) => {
          const hits = grounded.get(`vc-${idx}`) ?? [];
          if (hits.length > 0) {
            groups.push(
              hits.map((h) => ({
                pdf: c.pdf,
                map: { lon: h.lon, lat: h.lat },
                priorConfidence: h.confidence * 0.85,
                metadata: {
                  label: h.matchedNames,
                  confidence: h.confidence * 0.82
                }
              }))
            );
          }
        });

        const consistent = selectConsistentControlPoints(groups, {
          maxPoints: 4,
          pdfSpanHint: Math.max(pdfWidth, pdfHeight)
        });

        if (consistent && consistent.selected.length >= 3) {
          return consistent.selected.map((sel) => ({
            id: nanoid(10),
            pdf: {
              x: roundCoord(sel.pdf.x),
              y: roundCoord(sel.pdf.y),
              page: request.page
            },
            map: sel.map,
            confidence: clamp01(sel.metadata?.confidence ?? 0.72),
            rationale: `Vector street label crossing: ${sel.metadata?.label ?? ''}`,
            provenance: 'vector_text',
            identifiedRegion:
              jurisdiction.source !== 'viewport'
                ? jurisdiction.displayName
                : undefined
          }));
        }
      }
    }

    // 3. Area-scoped placeholder fallback (uses resolved municipal focusBbox when available)
    const { page } = request;
    const namedJurisdiction =
      jurisdiction && jurisdiction.source !== 'viewport' ? jurisdiction : null;
    const targetMapBounds = namedJurisdiction
      ? (namedJurisdiction.focusBbox ?? namedJurisdiction.bbox)
      : request.mapBounds;
    const targetMapCenter = namedJurisdiction
      ? namedJurisdiction.center
      : request.mapCenter;

    const mapLonSpan = Math.max(
      targetMapBounds.east - targetMapBounds.west,
      0.00001
    );
    const mapLatSpan = Math.max(
      targetMapBounds.north - targetMapBounds.south,
      0.00001
    );

    const pdfFrame = computeActivePdfMapFrame(context, pdfWidth, pdfHeight);
    const pdfLeft = roundCoord(
      pdfFrame.minX + (pdfFrame.maxX - pdfFrame.minX) * 0.22
    );
    const pdfRight = roundCoord(
      pdfFrame.minX + (pdfFrame.maxX - pdfFrame.minX) * 0.78
    );
    const pdfTop = roundCoord(
      pdfFrame.minY + (pdfFrame.maxY - pdfFrame.minY) * 0.22
    );
    const pdfBottom = roundCoord(
      pdfFrame.minY + (pdfFrame.maxY - pdfFrame.minY) * 0.78
    );
    const scopeLabel = namedJurisdiction
      ? `in ${namedJurisdiction.displayName}`
      : 'viewport placeholder';

    const templates = [
      {
        pdf: { x: pdfLeft, y: pdfTop },
        map: {
          lon: targetMapCenter.lon - mapLonSpan * 0.22,
          lat: targetMapCenter.lat + mapLatSpan * 0.18
        },
        confidence: 0.32,
        rationale: `Fallback estimate (upper-left ${scopeLabel} — adjust on PDF and map before confirming)`
      },
      {
        pdf: { x: pdfRight, y: pdfTop },
        map: {
          lon: targetMapCenter.lon + mapLonSpan * 0.22,
          lat: targetMapCenter.lat + mapLatSpan * 0.18
        },
        confidence: 0.3,
        rationale: `Fallback estimate (upper-right ${scopeLabel} — adjust on PDF and map before confirming)`
      },
      {
        pdf: { x: pdfLeft, y: pdfBottom },
        map: {
          lon: targetMapCenter.lon - mapLonSpan * 0.22,
          lat: targetMapCenter.lat - mapLatSpan * 0.18
        },
        confidence: 0.28,
        rationale: `Fallback estimate (lower-left ${scopeLabel} — adjust on PDF and map before confirming)`
      },
      {
        pdf: { x: pdfRight, y: pdfBottom },
        map: {
          lon: targetMapCenter.lon + mapLonSpan * 0.22,
          lat: targetMapCenter.lat - mapLatSpan * 0.18
        },
        confidence: 0.26,
        rationale: `Fallback estimate (lower-right ${scopeLabel} — adjust on PDF and map before confirming)`
      }
    ];

    const excludedRegions = request.excludedRegions ?? [];
    const filteredTemplates =
      excludedRegions.length > 0
        ? templates.filter(
            (template) => !isPointInAnyPdfRect(template.pdf, excludedRegions)
          )
        : templates;

    return filteredTemplates.map((template) => ({
      id: nanoid(10),
      pdf: {
        ...template.pdf,
        page
      },
      map: template.map,
      confidence: template.confidence,
      rationale: template.rationale,
      provenance: 'heuristic',
      identifiedRegion: namedJurisdiction?.displayName
    }));
  }
}

const GEMINI_SCHEMA = {
  type: SchemaType.OBJECT,
  properties: {
    geographic_context: {
      type: SchemaType.OBJECT,
      properties: {
        municipality: { type: SchemaType.STRING },
        county: { type: SchemaType.STRING },
        state: { type: SchemaType.STRING },
        country: { type: SchemaType.STRING },
        identified_region: { type: SchemaType.STRING },
        north_up: { type: SchemaType.BOOLEAN }
      },
      required: [
        'municipality',
        'county',
        'state',
        'country',
        'identified_region',
        'north_up'
      ]
    },
    landmarks: {
      type: SchemaType.ARRAY,
      items: {
        type: SchemaType.OBJECT,
        properties: {
          street_1: { type: SchemaType.STRING },
          street_2: { type: SchemaType.STRING },
          point_2d: {
            type: SchemaType.ARRAY,
            items: { type: SchemaType.NUMBER }
          },
          approximate_lon: { type: SchemaType.NUMBER },
          approximate_lat: { type: SchemaType.NUMBER },
          confidence: { type: SchemaType.NUMBER },
          rationale: { type: SchemaType.STRING }
        },
        required: [
          'street_1',
          'street_2',
          'point_2d',
          'approximate_lon',
          'approximate_lat',
          'confidence',
          'rationale'
        ]
      }
    }
  },
  required: ['geographic_context', 'landmarks']
};

const CROP_REFINE_SCHEMA = {
  type: SchemaType.OBJECT,
  properties: {
    refined: {
      type: SchemaType.ARRAY,
      items: {
        type: SchemaType.OBJECT,
        properties: {
          id: { type: SchemaType.STRING },
          found: { type: SchemaType.BOOLEAN },
          point_2d: {
            type: SchemaType.ARRAY,
            items: { type: SchemaType.NUMBER }
          }
        },
        required: ['id', 'found', 'point_2d']
      }
    }
  },
  required: ['refined']
};

function buildLandmarkExtractionPrompt(
  request: GeorefSuggestionRequest,
  context: ExtractedPdfPageContext | null
): string {
  const filenameHint = request.sourceName ?? request.pdfFile?.name ?? '';
  const titleHint =
    context && context.titleTextCandidates.length > 0
      ? `EXTRACTED PDF HEADER/TITLE TEXT:\n${context.titleTextCandidates
          .slice(0, 20)
          .map((t) => `- "${t}"`)
          .join('\n')}\n\n`
      : '';

  const streetHints =
    context && context.streetTextItems.length > 0
      ? `EXTRACTED VECTOR STREET LABELS ON PAGE (with [y, x] in 0..1000):\n${context.streetTextItems
          .slice(0, 45)
          .map(
            (s) =>
              `- "${s.text}" near [y=${s.normY}, x=${s.normX}] (angle ${Math.round(s.angleDegrees)}°)`
          )
          .join('\n')}\n\n`
      : '';

  const lonSpan = Math.abs(request.mapBounds.east - request.mapBounds.west);
  const isLocalViewport =
    lonSpan > 0 &&
    lonSpan < 2.5 &&
    !(
      Math.abs(request.mapCenter.lon) < 0.05 &&
      Math.abs(request.mapCenter.lat) < 0.05
    );

  const viewportNote = isLocalViewport
    ? `OPTIONAL TIE-BREAKER ONLY (user's current map camera, ignore completely if the PDF names a different city/county/state): Lon ${request.mapCenter.lon.toFixed(4)}, Lat ${request.mapCenter.lat.toFixed(4)}.\n\n`
    : '';

  return (
    `You are an expert GIS cartographer georeferencing a municipal or county zoning PDF map.\n\n` +
    (filenameHint ? `PDF FILENAME: "${filenameHint}"\n\n` : '') +
    titleHint +
    streetHints +
    viewportNote +
    `STEP 1 — EXACT JURISDICTION:\n` +
    `Read the title block, municipal seal, notes, highway shields, and street names to determine the exact municipality (city/village/town/township), county, state/province, and country, plus whether the map is oriented North-up ('north_up': true/false). Leave any field not visible on the map as an empty string "" — NEVER write "Unknown" or "N/A".\n\n` +
    `STEP 2 — 6 TO 8 WIDELY SPACED ROAD INTERSECTIONS:\n` +
    `Identify 6 to 8 distinct, well-distributed 2-street intersections across all quadrants of the map area (avoid clustering in one corner, and stay inside the actual map neatline—never pick points in the legend or title block). Prefer major arterial roads and numbered highways that appear on OpenStreetMap.\n` +
    `CRITICAL PRECISION RULES:\n` +
    `1. Every landmark MUST be the exact point where TWO named streets, highways, or railroads physically cross ('street_1' and 'street_2'). Include full street names and route numbers if shown (e.g., street_1: "West Springfield Avenue", street_2: "South Neil Street (US-45)").\n` +
    `2. 'point_2d' MUST be [y, x] in integer coordinates from 0 to 1000 (0,0 = top-left corner of the entire image; 1000,1000 = bottom-right corner of the entire image).\n` +
    `3. Place 'point_2d' at the EXACT geometric intersection where the two road centerlines cross—NEVER on the offset street name text label!\n` +
    `4. Provide your best real-world WGS-84 estimate in 'approximate_lon' and 'approximate_lat' (never [0, 0]). Downstream GIS software will verify and snap each (street_1, street_2) intersection against the OpenStreetMap road network.\n`
  );
}

function buildGeminiGenerationConfig(
  modelName: string,
  responseSchema: Record<string, unknown>,
  thinkingLevel: 'LOW' | 'MEDIUM',
  includeThinkingConfig: boolean
): Record<string, unknown> {
  const config: Record<string, unknown> = {
    responseMimeType: 'application/json',
    responseSchema
  };
  const isGemini4 = /^gemini-4/i.test(modelName);
  const isGemini3 = /^gemini-3/i.test(modelName);

  // Gemini 4 models deprecate temperature/topP/topK and default to HIGH thinking;
  // setting thinkingConfig explicitly keeps responses fast and deterministic.
  if (!isGemini4) {
    config.temperature = 0.1;
  }
  if (includeThinkingConfig && (isGemini4 || isGemini3)) {
    config.thinkingConfig = {
      thinkingLevel: isGemini3 ? 'LOW' : thinkingLevel
    };
  }
  return config;
}

/**
 * Extracts non-thought answer text from a Gemini generateContent response,
 * preventing thinking-model summary parts from corrupting JSON parsing.
 */
export function extractResponseText(response: {
  text: () => string;
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string; thought?: boolean }>;
    };
  }>;
}): string {
  const parts = response.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts) && parts.length > 0) {
    const answerTexts = parts
      .filter(
        (part) =>
          !part.thought && typeof part.text === 'string' && part.text.length > 0
      )
      .map((part) => part.text as string);
    if (answerTexts.length > 0) {
      return answerTexts.join('');
    }
  }
  return response.text();
}

function isInvalidApiKeyError(message: string): boolean {
  return /API[_\s-]?KEY[_\s-]?INVALID|API key not valid|invalid api key|\b401\b/i.test(
    message
  );
}

function summarizeAiFailureReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  if (isInvalidApiKeyError(raw)) {
    return 'Gemini API key was rejected (check VITE_GEMINI_API_KEY)';
  }
  if (/abort|timeout|timed\s+out/i.test(raw)) {
    return 'Gemini request timed out across available models';
  }
  if (/429|quota|resource[_\s-]?exhausted|rate\s+limit/i.test(raw)) {
    return 'Gemini quota/rate limit reached across available models';
  }
  if (/403|permission|billing|free\s+tier/i.test(raw)) {
    return 'Gemini model access denied for this API key/tier';
  }
  if (/404|not\s+found|not\s+supported/i.test(raw)) {
    return 'Configured Gemini model was not found or unsupported';
  }
  return 'Gemini could not analyze this page';
}

function countGroundedGroups(
  map: Map<string, GroundedIntersectionCandidate[]>
): number {
  let count = 0;
  for (const hits of map.values()) {
    if (hits.length > 0) count++;
  }
  return count;
}

function pointInBbox(
  pt: { lon: number; lat: number },
  bbox: { west: number; south: number; east: number; north: number }
): boolean {
  return (
    pt.lon >= bbox.west &&
    pt.lon <= bbox.east &&
    pt.lat >= bbox.south &&
    pt.lat <= bbox.north
  );
}

interface ModelCoordCluster {
  center: { lon: number; lat: number };
  bbox: { west: number; south: number; east: number; north: number };
  focusBbox: { west: number; south: number; east: number; north: number };
}

function computePointListBounds(
  points: ReadonlyArray<{ lon: number; lat: number }>
): GeoBoundingBox | null {
  const valid = points.filter(
    (p) =>
      Number.isFinite(p.lon) &&
      Number.isFinite(p.lat) &&
      Math.abs(p.lat) <= 90 &&
      Math.abs(p.lon) <= 180 &&
      !(p.lon === 0 && p.lat === 0)
  );
  if (valid.length === 0) return null;

  let minLon = Infinity;
  let maxLon = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  for (const p of valid) {
    if (p.lon < minLon) minLon = p.lon;
    if (p.lon > maxLon) maxLon = p.lon;
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
  }

  const lonPad = Math.max(0.002, (maxLon - minLon) * 0.08);
  const latPad = Math.max(0.0015, (maxLat - minLat) * 0.08);
  return {
    west: minLon - lonPad,
    east: maxLon + lonPad,
    south: minLat - latPad,
    north: maxLat + latPad
  };
}

function computeActivePdfMapFrame(
  context: ExtractedPdfPageContext | null,
  pdfWidth: number,
  pdfHeight: number
): { minX: number; minY: number; maxX: number; maxY: number } {
  if (context && context.streetTextItems.length >= 4) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const s of context.streetTextItems) {
      if (s.x < minX) minX = s.x;
      if (s.x > maxX) maxX = s.x;
      if (s.y < minY) minY = s.y;
      if (s.y > maxY) maxY = s.y;
    }
    if (maxX - minX >= pdfWidth * 0.25 && maxY - minY >= pdfHeight * 0.25) {
      return {
        minX: Math.max(0, minX - pdfWidth * 0.04),
        maxX: Math.min(pdfWidth, maxX + pdfWidth * 0.04),
        minY: Math.max(0, minY - pdfHeight * 0.04),
        maxY: Math.min(pdfHeight, maxY + pdfHeight * 0.04)
      };
    }
  }
  return { minX: 0, minY: 0, maxX: pdfWidth, maxY: pdfHeight };
}

function computeModelCoordinateCluster(
  landmarks: ReadonlyArray<ParsedModelLandmark>
): ModelCoordCluster | null {
  const coords = landmarks
    .filter(
      (
        lm
      ): lm is ParsedModelLandmark & { approxLon: number; approxLat: number } =>
        lm.approxLon !== undefined && lm.approxLat !== undefined
    )
    .map((lm) => ({ lon: lm.approxLon, lat: lm.approxLat }));

  if (coords.length === 0) return null;

  const sortedLon = [...coords].map((c) => c.lon).sort((a, b) => a - b);
  const sortedLat = [...coords].map((c) => c.lat).sort((a, b) => a - b);
  const medLon = sortedLon[Math.floor(sortedLon.length / 2)];
  const medLat = sortedLat[Math.floor(sortedLat.length / 2)];

  // Keep points within ~1.5° of the coordinate median to reject stray hallucinated points
  const inCluster = coords.filter(
    (c) => Math.abs(c.lon - medLon) <= 1.5 && Math.abs(c.lat - medLat) <= 1.5
  );
  const active = inCluster.length > 0 ? inCluster : coords;

  let minLon = Infinity;
  let maxLon = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  for (const c of active) {
    if (c.lon < minLon) minLon = c.lon;
    if (c.lon > maxLon) maxLon = c.lon;
    if (c.lat < minLat) minLat = c.lat;
    if (c.lat > maxLat) maxLat = c.lat;
  }

  const centerLon = (minLon + maxLon) / 2;
  const centerLat = (minLat + maxLat) / 2;
  const halfLon = Math.min(0.45, Math.max(0.06, (maxLon - minLon) / 2 + 0.04));
  const halfLat = Math.min(0.42, Math.max(0.05, (maxLat - minLat) / 2 + 0.035));
  const focusHalfLon = Math.min(
    0.35,
    Math.max(0.008, (maxLon - minLon) / 2 + 0.005)
  );
  const focusHalfLat = Math.min(
    0.32,
    Math.max(0.007, (maxLat - minLat) / 2 + 0.004)
  );

  return {
    center: { lon: centerLon, lat: centerLat },
    bbox: {
      west: centerLon - halfLon,
      east: centerLon + halfLon,
      south: centerLat - halfLat,
      north: centerLat + halfLat
    },
    focusBbox: {
      west: centerLon - focusHalfLon,
      east: centerLon + focusHalfLon,
      south: centerLat - focusHalfLat,
      north: centerLat + focusHalfLat
    }
  };
}

function buildDegradedGeminiSuggestions(
  landmarks: ReadonlyArray<ParsedModelLandmark>,
  groundedMap: Map<string, GroundedIntersectionCandidate[]>,
  pdfWidth: number,
  pdfHeight: number,
  regionLabel: string | undefined,
  jurisdiction: ResolvedJurisdiction | null,
  modelCluster: ModelCoordCluster | null
): GeorefSuggestion[] {
  const candidates: Array<{
    pdfX: number;
    pdfY: number;
    page: number;
    lon: number;
    lat: number;
    confidence: number;
    rationale: string;
    provenance: 'gemini_grounded' | 'gemini_estimated';
    priority: number;
  }> = [];

  landmarks.forEach((lm, idx) => {
    const pdfX = roundCoord(lm.normX * pdfWidth);
    const pdfY = roundCoord(lm.normY * pdfHeight);
    const hit = groundedMap.get(`lm-${idx}`)?.[0];
    if (hit) {
      candidates.push({
        pdfX,
        pdfY,
        page: lm.page,
        lon: hit.lon,
        lat: hit.lat,
        confidence: 0.52,
        rationale: `Matched intersection (insufficient 3-point consensus): ${hit.matchedNames}${regionLabel ? ` (${regionLabel})` : ''}`,
        provenance: 'gemini_grounded',
        priority: 2
      });
      return;
    }

    if (lm.approxLon !== undefined && lm.approxLat !== undefined) {
      const refBbox =
        jurisdiction && jurisdiction.source !== 'viewport'
          ? jurisdiction.bbox
          : modelCluster?.bbox;
      const inRegion =
        !refBbox ||
        (lm.approxLon >= refBbox.west - 0.35 &&
          lm.approxLon <= refBbox.east + 0.35 &&
          lm.approxLat >= refBbox.south - 0.35 &&
          lm.approxLat <= refBbox.north + 0.35);
      if (inRegion) {
        const name =
          lm.street1 && lm.street2
            ? `${lm.street1} & ${lm.street2}`
            : lm.rationale;
        candidates.push({
          pdfX,
          pdfY,
          page: lm.page,
          lon: lm.approxLon,
          lat: lm.approxLat,
          confidence: clamp01(
            Math.min(0.45, Math.max(0.32, lm.confidence * 0.45))
          ),
          rationale: `Estimated landmark (road verification unavailable — review before adding): ${name}${regionLabel ? ` (${regionLabel})` : ''}`,
          provenance: 'gemini_estimated',
          priority: 1
        });
      }
    }
  });

  if (
    candidates.length === 0 &&
    jurisdiction &&
    jurisdiction.source !== 'viewport'
  ) {
    const activeBounds = jurisdiction.focusBbox ?? jurisdiction.bbox;
    const lonSpan = activeBounds.east - activeBounds.west;
    const latSpan = activeBounds.north - activeBounds.south;
    for (const lm of landmarks) {
      const name =
        lm.street1 && lm.street2
          ? `${lm.street1} & ${lm.street2}`
          : lm.rationale;
      candidates.push({
        pdfX: roundCoord(lm.normX * pdfWidth),
        pdfY: roundCoord(lm.normY * pdfHeight),
        page: lm.page,
        lon: activeBounds.west + lm.normX * lonSpan,
        lat: activeBounds.north - lm.normY * latSpan,
        confidence: 0.25,
        rationale: `Estimated landmark in ${regionLabel || jurisdiction.displayName} (road match unavailable — reposition on map before adding): ${name}`,
        provenance: 'gemini_estimated',
        priority: 1
      });
    }
  }

  if (candidates.length === 0) return [];

  // Prefer grounded hits first, then pick well-spaced points across the PDF up to 4 total
  const grounded = candidates.filter((c) => c.priority === 2);
  const estimated = candidates.filter((c) => c.priority === 1);
  const chosen: typeof candidates = [...grounded.slice(0, 4)];
  const pdfSpan = Math.max(pdfWidth, pdfHeight, 100);

  while (chosen.length < 4 && estimated.length > 0) {
    let bestIdx = 0;
    let bestScore = -Infinity;
    for (let i = 0; i < estimated.length; i++) {
      const cand = estimated[i];
      let minDist = Infinity;
      for (const existing of chosen) {
        const d = Math.hypot(
          cand.pdfX - existing.pdfX,
          cand.pdfY - existing.pdfY
        );
        if (d < minDist) minDist = d;
      }
      const spreadTerm = chosen.length === 0 ? 0 : minDist / pdfSpan;
      const score = spreadTerm + cand.confidence * 0.2;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    chosen.push(estimated.splice(bestIdx, 1)[0]);
  }

  return chosen.map((item) => ({
    id: nanoid(10),
    pdf: {
      x: item.pdfX,
      y: item.pdfY,
      page: item.page
    },
    map: {
      lon: item.lon,
      lat: item.lat
    },
    confidence: item.confidence,
    rationale: item.rationale,
    provenance: item.provenance,
    identifiedRegion: regionLabel
  }));
}

async function resolvePageContext(
  request: GeorefSuggestionRequest
): Promise<ExtractedPdfPageContext | null> {
  const excludedRegions = request.excludedRegions ?? [];
  if (request.extractedContext !== undefined) {
    const ctx = request.extractedContext;
    if (!ctx || excludedRegions.length === 0) {
      return ctx;
    }
    const filteredAll = ctx.allTextItems.filter(
      (item) => !isPointInAnyPdfRect({ x: item.x, y: item.y }, excludedRegions)
    );
    const reclassified =
      filteredAll.length > 0
        ? classifyPdfTextItems(filteredAll, excludedRegions)
        : null;
    return {
      ...ctx,
      embeddedGeoPoints: ctx.embeddedGeoPoints.filter(
        (pt) => !isPointInAnyPdfRect(pt.pdf, excludedRegions)
      ),
      allTextItems: filteredAll,
      streetTextItems: ctx.streetTextItems.filter(
        (item) =>
          !isPointInAnyPdfRect({ x: item.x, y: item.y }, excludedRegions)
      ),
      titleTextCandidates: reclassified
        ? reclassified.titleTextCandidates
        : ctx.titleTextCandidates
    };
  }
  if (request.pdfFile) {
    return extractPdfPageGeorefData(
      request.pdfFile,
      request.page,
      excludedRegions
    );
  }
  return null;
}

function resolveTargetPdfDimensions(
  request: GeorefSuggestionRequest,
  context: ExtractedPdfPageContext | null
): { pdfWidth: number; pdfHeight: number } {
  const pdfWidth =
    (context?.pdfPageWidth && context.pdfPageWidth > 0
      ? context.pdfPageWidth
      : undefined) ??
    (request.pdfPageWidth && request.pdfPageWidth > 0
      ? request.pdfPageWidth
      : undefined) ??
    (request.imageWidth && request.imageWidth > 0
      ? request.imageWidth
      : undefined) ??
    DEFAULT_PDF_WIDTH_PT;

  const pdfHeight =
    (context?.pdfPageHeight && context.pdfPageHeight > 0
      ? context.pdfPageHeight
      : undefined) ??
    (request.pdfPageHeight && request.pdfPageHeight > 0
      ? request.pdfPageHeight
      : undefined) ??
    (request.imageHeight && request.imageHeight > 0
      ? request.imageHeight
      : undefined) ??
    DEFAULT_PDF_HEIGHT_PT;

  return { pdfWidth, pdfHeight };
}

function dataUrlToGenerativePart(dataUrl: string): Part | null {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx < 0) return null;
  const header = dataUrl.slice(0, commaIdx);
  const base64Data = dataUrl.slice(commaIdx + 1);
  if (!base64Data) return null;
  const mimeType = header.match(/:(.*?);/)?.[1] || 'image/png';
  return {
    inlineData: {
      data: base64Data,
      mimeType
    }
  };
}

function stripMarkdownCodeFence(raw: string): string {
  const unfenced = raw
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .trim();

  if (unfenced.startsWith('{') || unfenced.startsWith('[')) {
    return unfenced;
  }

  // Tolerate stray preamble/postamble text around the JSON object
  const firstBrace = unfenced.indexOf('{');
  const lastBrace = unfenced.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return unfenced.slice(firstBrace, lastBrace + 1);
  }

  return unfenced;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function roundCoord(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Creates the default georeference suggestion adapter in Proxy -> Gemini -> Heuristic order.
 */
export function createDefaultGeorefSuggestionAdapter(
  proxyUrl: string,
  geminiApiKey: string
): GeorefSuggestionAdapter {
  if (proxyUrl) {
    return new RemoteGeorefSuggestionAdapter(proxyUrl, geminiApiKey);
  }

  if (geminiApiKey) {
    return new GeminiGeorefSuggestionAdapter(geminiApiKey);
  }

  return new HeuristicGeorefSuggestionAdapter();
}

/** Default singleton georeference suggestion adapter. */
export const defaultGeorefSuggestionAdapter: GeorefSuggestionAdapter =
  createDefaultGeorefSuggestionAdapter(
    aiEnv.GEOREF_SUGGESTION_PROXY_URL,
    aiEnv.GEMINI_API_KEY
  );

/** Active source badge label for the default georeference suggestion adapter. */
export const defaultGeorefSuggestionSource: GeorefSuggestionSource =
  resolveGeorefSuggestionSource(
    aiEnv.GEOREF_SUGGESTION_PROXY_URL,
    aiEnv.GEMINI_API_KEY
  );
