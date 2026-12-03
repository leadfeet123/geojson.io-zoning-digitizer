import { rewindGeometry } from '@placemarkio/geojson-rewind';
import {
  calibrateLegendSwatches,
  isSolidFillLegendItem,
  type VectorLegendSwatch
} from 'app/lib/color_calibration';
import { newFeatureId } from 'app/lib/id';
import {
  ocrAdapter,
  type LegendResult,
  type OcrAdapter
} from 'app/lib/ocr_adapter';
import {
  applyDefaultZoneGeometrySources,
  resolveZoneGeometrySource
} from 'app/lib/parcel_exception_engine';
import {
  isPointInAnyPdfRect,
  isRectFullyExcluded,
  maskExcludedRectsOnCanvas,
  maskExcludedRectsOnRgbaBuffer,
  scalePdfRects,
  type PdfRect
} from 'app/lib/pdf_exclusion';
import {
  createLocalParcelBoundaryIndex,
  snapPolygonToParcelBoundaries
} from 'app/lib/parcel_snapping';
import {
  classifyParcelsFromPdfZoning,
  type ParcelExtractionMode
} from 'app/lib/parcel_zoning_classifier';
import {
  analyzePdfVectorCoverage,
  extractVectorLegendSwatchesFromOperatorList,
  extractVectorZoningFromOperatorList,
  type PdfOperatorListLike,
  type VectorExtractedPolygon
} from 'app/lib/pdf_vector_extractor';
import {
  spatialExtractionEngine,
  type CanvasTextMaskBox,
  type SpatialExtractionEngine
} from 'app/lib/spatial_extraction_engine';
import {
  estimateMetersPerPdfUnit,
  solveTransform,
  transformPoint,
  transformRenderedPoint,
  type TransformControlPoint
} from 'app/lib/transform_engine';
import type { Polygon } from 'types';
import type { DigitizerFeature } from 'types/digitizer';

const TARGET_EXTRACTION_LONG_EDGE_PX = 3800;
const MAX_EXTRACTION_PIXELS = 14_000_000;
const LEGEND_RENDER_SCALE = 4;
const MAX_LEGEND_CROP_SIDE_PX = 2400;

/** Minimal PDF.js page viewport interface used for offscreen rendering and projection. */
export interface PipelinePdfViewportLike {
  width: number;
  height: number;
  transform: number[];
  convertToViewportPoint?(x: number, y: number): number[];
}

/** Minimal PDF.js page interface supporting offscreen high-DPI render, vectors, and text. */
export interface PipelinePdfPageLike<V extends PipelinePdfViewportLike = any> {
  getViewport(params: { scale: number; offsetX?: number; offsetY?: number }): V;
  render(params: {
    canvas: HTMLCanvasElement;
    canvasContext: CanvasRenderingContext2D;
    viewport: V;
  }): { promise: Promise<void>; cancel?: () => void };
  getOperatorList?(): Promise<PdfOperatorListLike>;
  getTextContent?(): Promise<{ items: unknown[] }>;
}

/** Inputs for high-DPI lossless legend extraction and pixel swatch calibration. */
export interface CalibratedLegendCropParams {
  pdfPage?: PipelinePdfPageLike | null;
  displayCanvas: HTMLCanvasElement;
  cropBoxPx: { x: number; y: number; width: number; height: number };
  displayScale: number;
  excludedRegions?: ReadonlyArray<PdfRect>;
  adapter?: OcrAdapter;
}

/** Inputs for the end-to-end high-accuracy zoning & parcel extraction pipeline. */
export interface ZoningExtractionPipelineParams {
  pdfPage?: PipelinePdfPageLike | null;
  displayCanvas: HTMLCanvasElement;
  displayScale: number;
  legend: LegendResult;
  confirmedControlPoints: TransformControlPoint[];
  sourceName: string;
  excludedRegions?: ReadonlyArray<PdfRect>;
  parcelFile?: Blob | null;
  parcelMode?: ParcelExtractionMode;
  snapToleranceMeters?: number;
  /** When true (default), zones resolved to 'pdf_outline' bypass parcel geometry/snapping. */
  enableZonePdfOutlineOverrides?: boolean;
  /** When true (default), runs the post-pass anomaly check for stacked condos and un-parceled gaps. */
  enableHighDensityPostPass?: boolean;
  extractionEngine?: SpatialExtractionEngine;
  onStatus?: (message: string) => void;
}

/** Output features and human-readable status summaries from the extraction pipeline. */
export interface ZoningExtractionPipelineResult {
  features: DigitizerFeature[];
  summaryMessage: string;
  parcelStatusMessage: string | null;
}

/**
 * Renders the selected legend crop region as a high-DPI lossless PNG, extracts
 * structured legend rows via OCR, and calibrates each swatch hex code directly
 * from the rendered PDF pixels.
 */
export async function extractCalibratedLegendFromCrop(
  params: CalibratedLegendCropParams
): Promise<LegendResult | null> {
  const {
    pdfPage = null,
    displayCanvas,
    cropBoxPx,
    displayScale,
    excludedRegions = [],
    adapter = ocrAdapter
  } = params;

  const safeDisplayScale =
    Number.isFinite(displayScale) && displayScale > 0 ? displayScale : 1;

  const pdfX = cropBoxPx.x / safeDisplayScale;
  const pdfY = cropBoxPx.y / safeDisplayScale;
  const pdfW = Math.max(1, cropBoxPx.width / safeDisplayScale);
  const pdfH = Math.max(1, cropBoxPx.height / safeDisplayScale);
  const cropPdfRect: PdfRect = {
    x: pdfX,
    y: pdfY,
    width: pdfW,
    height: pdfH
  };

  if (
    excludedRegions.length > 0 &&
    isRectFullyExcluded(cropPdfRect, excludedRegions)
  ) {
    return null;
  }

  const tempCanvas = document.createElement('canvas');
  let renderedViaPdfPage = false;

  if (pdfPage) {
    try {
      const maxScaleForSide = MAX_LEGEND_CROP_SIDE_PX / Math.max(pdfW, pdfH, 1);
      const renderScale = Math.max(
        1.5,
        Math.min(LEGEND_RENDER_SCALE, maxScaleForSide)
      );

      const cropWidthPx = Math.max(1, Math.ceil(pdfW * renderScale));
      const cropHeightPx = Math.max(1, Math.ceil(pdfH * renderScale));
      tempCanvas.width = cropWidthPx;
      tempCanvas.height = cropHeightPx;

      const ctx = tempCanvas.getContext('2d');
      if (ctx && typeof pdfPage.render === 'function') {
        const viewport = pdfPage.getViewport({
          scale: renderScale,
          offsetX: -pdfX * renderScale,
          offsetY: -pdfY * renderScale
        });
        await pdfPage.render({
          canvas: tempCanvas,
          canvasContext: ctx,
          viewport
        }).promise;
        renderedViaPdfPage = true;
      }
    } catch {
      renderedViaPdfPage = false;
    }
  }

  if (!renderedViaPdfPage) {
    tempCanvas.width = Math.max(1, Math.round(cropBoxPx.width));
    tempCanvas.height = Math.max(1, Math.round(cropBoxPx.height));
    const ctx = tempCanvas.getContext('2d');
    if (!ctx) return null;
    if (typeof ctx.drawImage === 'function') {
      ctx.drawImage(
        displayCanvas,
        cropBoxPx.x,
        cropBoxPx.y,
        cropBoxPx.width,
        cropBoxPx.height,
        0,
        0,
        tempCanvas.width,
        tempCanvas.height
      );
    }
  }

  const localExcludedRects: PdfRect[] =
    excludedRegions.length > 0
      ? excludedRegions
          .map((region) => {
            const scaleX = tempCanvas.width / pdfW;
            const scaleY = tempCanvas.height / pdfH;
            return {
              x: (region.x - pdfX) * scaleX,
              y: (region.y - pdfY) * scaleY,
              width: region.width * scaleX,
              height: region.height * scaleY
            };
          })
          .filter(
            (r) =>
              r.x + r.width > 0 &&
              r.y + r.height > 0 &&
              r.x < tempCanvas.width &&
              r.y < tempCanvas.height
          )
      : [];

  if (localExcludedRects.length > 0) {
    maskExcludedRectsOnCanvas(tempCanvas, localExcludedRects, 'white');
  }

  const pngDataUrl = tempCanvas.toDataURL('image/png');
  const rawLegend = await adapter.extractLegend(pngDataUrl);
  if (!rawLegend) return null;

  let vectorSwatches: VectorLegendSwatch[] = [];
  if (pdfPage && typeof pdfPage.getOperatorList === 'function') {
    try {
      const unscaledViewport = pdfPage.getViewport({ scale: 1 });
      const operatorList = await pdfPage.getOperatorList();
      const rawSwatches = extractVectorLegendSwatchesFromOperatorList(
        operatorList,
        unscaledViewport,
        cropPdfRect
      );
      vectorSwatches =
        excludedRegions.length > 0
          ? rawSwatches.filter((sw) => {
              const cxPdf =
                cropPdfRect.x +
                ((sw.box[1] + sw.box[3]) / 2000) * cropPdfRect.width;
              const cyPdf =
                cropPdfRect.y +
                ((sw.box[0] + sw.box[2]) / 2000) * cropPdfRect.height;
              return !isPointInAnyPdfRect(
                { x: cxPdf, y: cyPdf },
                excludedRegions
              );
            })
          : rawSwatches;
    } catch {
      vectorSwatches = [];
    }
  }

  const ctx = tempCanvas.getContext('2d');
  if (
    ctx &&
    typeof ctx.getImageData === 'function' &&
    tempCanvas.width > 0 &&
    tempCanvas.height > 0
  ) {
    try {
      const imageData = ctx.getImageData(
        0,
        0,
        tempCanvas.width,
        tempCanvas.height
      );
      if (localExcludedRects.length > 0) {
        const clonedData = new Uint8ClampedArray(imageData.data);
        const maskedImage = {
          width: imageData.width,
          height: imageData.height,
          data: clonedData
        };
        maskExcludedRectsOnRgbaBuffer(maskedImage, localExcludedRects, {
          r: 255,
          g: 255,
          b: 255,
          a: 255
        });
        return applyDefaultZoneGeometrySources(
          calibrateLegendSwatches(maskedImage, rawLegend, {
            vectorSwatches
          })
        );
      }
      return applyDefaultZoneGeometrySources(
        calibrateLegendSwatches(imageData, rawLegend, { vectorSwatches })
      );
    } catch {
      if (vectorSwatches.length > 0) {
        return applyDefaultZoneGeometrySources(
          calibrateLegendSwatches(
            { width: 0, height: 0, data: new Uint8ClampedArray(0) },
            rawLegend,
            { vectorSwatches }
          )
        );
      }
      return applyDefaultZoneGeometrySources(rawLegend);
    }
  }

  if (vectorSwatches.length > 0) {
    return applyDefaultZoneGeometrySources(
      calibrateLegendSwatches(
        { width: 0, height: 0, data: new Uint8ClampedArray(0) },
        rawLegend,
        { vectorSwatches }
      )
    );
  }

  return applyDefaultZoneGeometrySources(rawLegend);
}

/**
 * Runs the 3-stage maximum-accuracy zoning extraction pipeline:
 * 1. Solves PDF <-> WGS-84 transform and extracts vector zoning paths when available.
 * 2. Renders an offscreen ~3800px high-DPI PDF page when raster analysis is needed.
 * 3. Classifies survey-grade parcels (when Parcel GeoJSON is loaded) with hybrid
 *    high-density PDF-outline exceptions and anomaly post-pass, or selects
 *    the highest-fidelity vector/raster zoning polygons with holes preserved.
 */
export async function runZoningExtractionPipeline(
  params: ZoningExtractionPipelineParams
): Promise<ZoningExtractionPipelineResult> {
  const {
    pdfPage = null,
    displayCanvas,
    displayScale,
    legend,
    confirmedControlPoints,
    sourceName,
    excludedRegions = [],
    parcelFile = null,
    parcelMode = 'classify_parcels',
    snapToleranceMeters = 5,
    enableZonePdfOutlineOverrides = true,
    enableHighDensityPostPass = true,
    extractionEngine = spatialExtractionEngine,
    onStatus
  } = params;

  const safeDisplayScale =
    Number.isFinite(displayScale) && displayScale > 0 ? displayScale : 1;

  const { transform } = solveTransform(confirmedControlPoints);
  const metersPerPdfUnit = estimateMetersPerPdfUnit(transform);

  const unscaledDims = resolveUnscaledPageDimensions(
    pdfPage,
    displayCanvas,
    safeDisplayScale
  );

  // Stage 2A: Attempt exact PDF vector operator list extraction & raster-layer detection
  let vectorPolygons: VectorExtractedPolygon[] = [];
  let hasRasterMapLayer = true;
  if (pdfPage && typeof pdfPage.getOperatorList === 'function') {
    onStatus?.('Inspecting PDF vector fill layers...');
    try {
      const unscaledViewport = pdfPage.getViewport({ scale: 1 });
      const operatorList = await pdfPage.getOperatorList();
      const vectorCoverage = analyzePdfVectorCoverage(
        operatorList,
        unscaledViewport
      );
      vectorPolygons = extractVectorZoningFromOperatorList(
        operatorList,
        unscaledViewport,
        legend.zones,
        {
          boundaryLineColor: legend.boundary_line,
          metersPerPdfUnit,
          minAreaM2: 8,
          excludedRegions
        }
      );
      // Pure vector PDFs without a large embedded raster map image are vector-authoritative:
      // parcels outside vector fills are unzoned background rather than noisy raster candidates.
      hasRasterMapLayer =
        vectorCoverage.hasLargeRasterMapImage || vectorPolygons.length === 0;
    } catch {
      vectorPolygons = [];
      hasRasterMapLayer = true;
    }
  }

  // Stage 3A: Parcel-driven zonal classification (default when Parcel GeoJSON is loaded)
  if (parcelFile && parcelMode !== 'snap_outlines') {
    let highResCanvas: HTMLCanvasElement | null = null;
    let highResImageData: {
      width: number;
      height: number;
      data: Uint8ClampedArray;
    } | null = null;
    let highResScale = safeDisplayScale;

    if (hasRasterMapLayer) {
      onStatus?.('Rendering high-resolution PDF page for spatial analysis...');
      const highRes = await renderHighResolutionPage(
        pdfPage,
        displayCanvas,
        safeDisplayScale,
        unscaledDims,
        excludedRegions
      );
      highResCanvas = highRes.canvas;
      highResImageData = highRes.imageData;
      highResScale = highRes.scale;
    }

    // On raster-only PDFs (no vector fills), optionally extract raster PDF outlines
    // so Option 3 PDF-outline zones and Option 2 anomaly post-pass have PDF reference geometry.
    let rasterZonePolygons: VectorExtractedPolygon[] = [];
    const hasPdfOutlineZones =
      enableZonePdfOutlineOverrides &&
      legend.zones.some(
        (z) =>
          isSolidFillLegendItem(z) &&
          resolveZoneGeometrySource(z) === 'pdf_outline'
      );

    if (
      vectorPolygons.length === 0 &&
      highResCanvas &&
      (hasPdfOutlineZones || enableHighDensityPostPass)
    ) {
      try {
        const targetZones = enableHighDensityPostPass
          ? legend.zones
          : legend.zones.filter(
              (z) =>
                isSolidFillLegendItem(z) &&
                resolveZoneGeometrySource(z) === 'pdf_outline'
            );
        if (targetZones.length > 0) {
          const scaledExcluded = scalePdfRects(excludedRegions, highResScale);
          const rawTextBoxes = await extractCanvasTextMaskBoxes(
            pdfPage,
            highResScale
          );
          const filteredTextBoxes =
            scaledExcluded.length > 0
              ? rawTextBoxes.filter(
                  (box) =>
                    !isPointInAnyPdfRect(
                      { x: box.x + box.width / 2, y: box.y + box.height / 2 },
                      scaledExcluded
                    )
                )
              : rawTextBoxes;
          const extractedRaster = await extractionEngine.extractShapes(
            highResCanvas,
            targetZones,
            {
              boundaryLineColor: legend.boundary_line,
              metersPerPixel: metersPerPdfUnit / highResScale,
              minAreaM2: 10,
              textMaskBoxes: filteredTextBoxes,
              excludedBoxes: scaledExcluded
            }
          );
          const invScale = 1 / Math.max(highResScale, 1e-6);
          rasterZonePolygons = extractedRaster
            .map((rp): VectorExtractedPolygon | null => {
              const zoneIndex = legend.zones.indexOf(rp.legendItem);
              if (zoneIndex < 0 || rp.pdfCoordinates.length < 3) return null;
              const outerRing = rp.pdfCoordinates.map((pt) => ({
                x: pt.x * invScale,
                y: pt.y * invScale
              }));
              const first = outerRing[0];
              const last = outerRing[outerRing.length - 1];
              if (first.x !== last.x || first.y !== last.y) {
                outerRing.push({ ...first });
              }
              if (outerRing.length < 4) return null;
              const holes = (rp.pdfHoles ?? [])
                .map((hole) => {
                  const pts = hole.map((pt) => ({
                    x: pt.x * invScale,
                    y: pt.y * invScale
                  }));
                  if (pts.length >= 3) {
                    const hf = pts[0];
                    const hl = pts[pts.length - 1];
                    if (hf.x !== hl.x || hf.y !== hl.y) {
                      pts.push({ ...hf });
                    }
                  }
                  return pts;
                })
                .filter((h) => h.length >= 4);
              return {
                legendItem: rp.legendItem,
                zoneIndex,
                outerRing,
                holes,
                pdfArea: 0,
                confidence: rp.confidence ?? 0.7
              };
            })
            .filter((item): item is VectorExtractedPolygon => item !== null);
        }
      } catch {
        // Degrade gracefully to parcel-only classification if raster contour extraction is unavailable
        rasterZonePolygons = [];
      }
    }

    const classification = await classifyParcelsFromPdfZoning({
      parcelFile,
      transform,
      pdfPageWidth: unscaledDims.width,
      pdfPageHeight: unscaledDims.height,
      legend,
      sourceName,
      vectorPolygons,
      rasterZonePolygons,
      rasterImage: highResImageData,
      rasterScale: highResScale,
      hasRasterMapLayer,
      excludedRegions,
      mode: parcelMode,
      marginMeters: Math.max(snapToleranceMeters, 25),
      enableZonePdfOutlineOverrides,
      enableHighDensityPostPass,
      onStatus
    });

    const notesParts: string[] = [];
    if (classification.unzonedParcelCount > 0) {
      notesParts.push(
        `${classification.unzonedParcelCount} unzoned/background skipped`
      );
    }
    if (classification.pdfOutlineFeatureCount > 0) {
      notesParts.push(
        `${classification.pdfOutlineFeatureCount} PDF outline${classification.pdfOutlineFeatureCount === 1 ? '' : 's'} used for ${classification.pdfOutlineZoneCount} high-density/override zone${classification.pdfOutlineZoneCount === 1 ? '' : 's'}`
      );
    }
    if (classification.postPassFallbackCount > 0) {
      const replacedText =
        classification.postPassReplacedParcelCount > 0
          ? ` replacing ${classification.postPassReplacedParcelCount} stacked/incomplete parcel${classification.postPassReplacedParcelCount === 1 ? '' : 's'}`
          : '';
      notesParts.push(
        `${classification.postPassFallbackCount} post-pass PDF fallback${classification.postPassFallbackCount === 1 ? '' : 's'}${replacedText}`
      );
    }
    if (classification.ambiguousParcelCount > 0) {
      notesParts.push(
        `${classification.ambiguousParcelCount} split or boundary-ambiguous parcel${classification.ambiguousParcelCount === 1 ? '' : 's'} flagged for review`
      );
    }
    const detailSuffix =
      notesParts.length > 0 ? ` (${notesParts.join('; ')})` : '';

    const summaryNotes: string[] = [];
    if (classification.pdfOutlineFeatureCount > 0) {
      summaryNotes.push(
        `${classification.pdfOutlineFeatureCount} PDF outline${classification.pdfOutlineFeatureCount === 1 ? '' : 's'} for high-density/override zones`
      );
    }
    if (classification.postPassFallbackCount > 0) {
      summaryNotes.push(
        `${classification.postPassFallbackCount} post-pass high-density fallback${classification.postPassFallbackCount === 1 ? '' : 's'}`
      );
    }
    if (classification.ambiguousParcelCount > 0) {
      summaryNotes.push(
        `${classification.ambiguousParcelCount} split or boundary-ambiguous parcel${classification.ambiguousParcelCount === 1 ? '' : 's'} flagged for review`
      );
    }
    const reviewNote =
      summaryNotes.length > 0 ? ` (${summaryNotes.join('; ')})` : '';

    const parcelStatusMessage = `Scanned ${classification.scannedParcelCount} parcels; ${classification.inBoundsParcelCount} in PDF bounds; classified ${classification.classifiedParcelCount} zoned parcel${classification.classifiedParcelCount === 1 ? '' : 's'}${detailSuffix}.`;

    const summaryMessage =
      parcelMode === 'dissolve_parcels'
        ? `Classified ${classification.classifiedParcelCount} parcels and dissolved into ${classification.features.length} zoning district${classification.features.length === 1 ? '' : 's'}${reviewNote}.`
        : `Successfully detected and classified ${classification.features.length} zoning parcel${classification.features.length === 1 ? '' : 's'}${reviewNote}.`;

    return {
      features: classification.features,
      summaryMessage,
      parcelStatusMessage
    };
  }

  // Stage 2B: Render high-DPI offscreen PDF page (~3800 px long edge) for PDF-only extraction
  onStatus?.('Rendering high-resolution PDF page for spatial analysis...');
  const highRes = await renderHighResolutionPage(
    pdfPage,
    displayCanvas,
    safeDisplayScale,
    unscaledDims,
    excludedRegions
  );

  // Stage 3B: PDF-only extraction (or legacy outline-snapping mode)
  onStatus?.('Extracting zoning polygons at full resolution...');
  const scaledExcludedBoxes = scalePdfRects(excludedRegions, highRes.scale);
  const rawTextMaskBoxes = await extractCanvasTextMaskBoxes(
    pdfPage,
    highRes.scale
  );
  const textMaskBoxes =
    scaledExcludedBoxes.length > 0
      ? rawTextMaskBoxes.filter(
          (box) =>
            !isPointInAnyPdfRect(
              { x: box.x + box.width / 2, y: box.y + box.height / 2 },
              scaledExcludedBoxes
            )
        )
      : rawTextMaskBoxes;

  const rasterPolygons = await extractionEngine.extractShapes(
    highRes.canvas,
    legend.zones,
    {
      boundaryLineColor: legend.boundary_line,
      metersPerPixel: metersPerPdfUnit / highRes.scale,
      minAreaM2: 10,
      textMaskBoxes,
      excludedBoxes: scaledExcludedBoxes
    }
  );

  // Prefer exact vector polygons unless the PDF drew coarse block fills subdivided by black stroke parcel lines
  const useVectors =
    vectorPolygons.length > 0 &&
    !(
      vectorPolygons.length < 15 &&
      rasterPolygons.length > vectorPolygons.length * 2.5
    );

  const unifiedPolygons: {
    legendItem: (typeof legend.zones)[number];
    outerMapRing: [number, number][];
    holeMapRings: [number, number][][];
    confidence: number;
  }[] = useVectors
    ? vectorPolygons.map((vp) => ({
        legendItem: vp.legendItem,
        outerMapRing: closeMapRing(
          vp.outerRing.map((pt) => {
            const m = transformPoint(transform, pt);
            return [m.lon, m.lat];
          })
        ),
        holeMapRings: vp.holes
          .map((hole) =>
            closeMapRing(
              hole.map((pt) => {
                const m = transformPoint(transform, pt);
                return [m.lon, m.lat];
              })
            )
          )
          .filter((r) => r.length >= 4),
        confidence: vp.confidence
      }))
    : rasterPolygons.map((rp) => ({
        legendItem: rp.legendItem,
        outerMapRing: closeMapRing(
          rp.pdfCoordinates.map((pt) => {
            const m = transformRenderedPoint(transform, pt, highRes.scale);
            return [m.lon, m.lat];
          })
        ),
        holeMapRings: (rp.pdfHoles ?? [])
          .map((hole) =>
            closeMapRing(
              hole.map((pt) => {
                const m = transformRenderedPoint(transform, pt, highRes.scale);
                return [m.lon, m.lat];
              })
            )
          )
          .filter((r) => r.length >= 4),
        confidence: rp.confidence ?? 0.7
      }));

  const validPolygons = unifiedPolygons.filter(
    (p) => p.outerMapRing.length >= 4
  );

  let parcelStatusMessage: string | null = null;
  let snappedShapeCount = 0;
  let unchangedShapeCount = 0;
  let bypassedSnapShapeCount = 0;
  let snappedVertexCount = 0;

  if (
    parcelFile &&
    parcelMode === 'snap_outlines' &&
    validPolygons.length > 0
  ) {
    onStatus?.('Scanning parcel file for extracted shape boundaries...');
    const localParcelResult = await createLocalParcelBoundaryIndex(
      parcelFile,
      validPolygons.map((p) => p.outerMapRing),
      snapToleranceMeters
    );
    const parcelBoundaryIndex = localParcelResult.parcelIndex;
    parcelStatusMessage = `Scanned ${localParcelResult.scannedParcelCount} parcels; found ${parcelBoundaryIndex?.parcelCount ?? 0} with edges in the buffered extracted-shape bounds.`;

    if (parcelBoundaryIndex) {
      for (const poly of validPolygons) {
        if (
          enableZonePdfOutlineOverrides &&
          resolveZoneGeometrySource(poly.legendItem) === 'pdf_outline'
        ) {
          bypassedSnapShapeCount++;
          unchangedShapeCount++;
          continue;
        }
        const snap = snapPolygonToParcelBoundaries(
          poly.outerMapRing,
          parcelBoundaryIndex,
          snapToleranceMeters
        );
        poly.outerMapRing = snap.coordinates;
        if (snap.applied) {
          snappedShapeCount++;
          snappedVertexCount += snap.snappedVertexCount;
        } else {
          unchangedShapeCount++;
        }
      }
    }
  }

  const features: DigitizerFeature[] = validPolygons.map((poly) => {
    const rawGeom: Polygon = {
      type: 'Polygon',
      coordinates: [poly.outerMapRing, ...poly.holeMapRings]
    };
    const rewound = rewindGeometry(rawGeom, false) as Polygon;

    return {
      id: newFeatureId(),
      geometry: rewound,
      properties: {
        planning_class: poly.legendItem.description || poly.legendItem.code,
        raw_zoning_label: poly.legendItem.code || poly.legendItem.description,
        confidence:
          Math.round(Math.max(0.05, Math.min(0.98, poly.confidence)) * 100) /
          100,
        source_type: 'digitized',
        source_name: sourceName,
        human_confirmed: false
      }
    };
  });

  const engineLabel = useVectors ? 'vector PDF paths' : 'high-DPI PDF analysis';
  const bypassNote =
    bypassedSnapShapeCount > 0
      ? ` (${bypassedSnapShapeCount} bypassed via PDF-outline zone override)`
      : '';
  const snapSummary =
    parcelFile && parcelMode === 'snap_outlines'
      ? parcelStatusMessage?.includes('found 0 ')
        ? ' No parcel edges were found in the extracted-shape bounds; PDF outlines were kept unchanged.'
        : ` Parcel alignment adjusted ${snappedShapeCount} shape${snappedShapeCount === 1 ? '' : 's'} (${snappedVertexCount} vertices); kept ${unchangedShapeCount} PDF outline${unchangedShapeCount === 1 ? '' : 's'} unchanged${bypassNote}.`
      : '';

  return {
    features,
    summaryMessage: `Successfully extracted ${features.length} zoning shape${features.length === 1 ? '' : 's'} via ${engineLabel}.${snapSummary}`,
    parcelStatusMessage
  };
}

function resolveUnscaledPageDimensions(
  pdfPage: PipelinePdfPageLike | null,
  displayCanvas: HTMLCanvasElement,
  displayScale: number
): { width: number; height: number } {
  if (pdfPage) {
    const vp = pdfPage.getViewport({ scale: 1 });
    if (vp.width > 0 && vp.height > 0) {
      return { width: vp.width, height: vp.height };
    }
  }

  const dsWidth = Number(displayCanvas.dataset?.pdfPageWidth);
  const dsHeight = Number(displayCanvas.dataset?.pdfPageHeight);
  if (
    Number.isFinite(dsWidth) &&
    Number.isFinite(dsHeight) &&
    dsWidth > 0 &&
    dsHeight > 0
  ) {
    return { width: dsWidth, height: dsHeight };
  }

  return {
    width: Math.max(1, displayCanvas.width / displayScale),
    height: Math.max(1, displayCanvas.height / displayScale)
  };
}

async function renderHighResolutionPage(
  pdfPage: PipelinePdfPageLike | null,
  displayCanvas: HTMLCanvasElement,
  displayScale: number,
  unscaledDims: { width: number; height: number },
  excludedRegions: ReadonlyArray<PdfRect> = []
): Promise<{
  canvas: HTMLCanvasElement;
  scale: number;
  imageData: { width: number; height: number; data: Uint8ClampedArray } | null;
}> {
  if (pdfPage && typeof pdfPage.render === 'function') {
    const longEdge = Math.max(unscaledDims.width, unscaledDims.height, 1);
    const scaleByEdge = TARGET_EXTRACTION_LONG_EDGE_PX / longEdge;
    const scaleByBudget = Math.sqrt(
      MAX_EXTRACTION_PIXELS /
        Math.max(1, unscaledDims.width * unscaledDims.height)
    );
    const targetScale = Math.max(
      displayScale,
      Math.min(6, scaleByEdge, scaleByBudget)
    );

    const offscreen = document.createElement('canvas');
    const viewport = pdfPage.getViewport({ scale: targetScale });
    offscreen.width = Math.max(1, Math.ceil(viewport.width));
    offscreen.height = Math.max(1, Math.ceil(viewport.height));
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = offscreen.getContext('2d');
    } catch {
      ctx = null;
    }

    if (ctx && typeof pdfPage.render === 'function') {
      try {
        await pdfPage.render({
          canvas: offscreen,
          canvasContext: ctx,
          viewport
        }).promise;
        const scaledExcluded = scalePdfRects(excludedRegions, targetScale);
        if (scaledExcluded.length > 0) {
          maskExcludedRectsOnCanvas(offscreen, scaledExcluded, 'transparent');
        }
        let imageData: {
          width: number;
          height: number;
          data: Uint8ClampedArray;
        } | null = null;
        if (typeof ctx.getImageData === 'function') {
          try {
            const rawImg = ctx.getImageData(
              0,
              0,
              offscreen.width,
              offscreen.height
            );
            if (scaledExcluded.length > 0) {
              const cloned = new Uint8ClampedArray(rawImg.data);
              imageData = {
                width: rawImg.width,
                height: rawImg.height,
                data: cloned
              };
              maskExcludedRectsOnRgbaBuffer(imageData, scaledExcluded);
            } else {
              imageData = rawImg;
            }
          } catch {
            imageData = null;
          }
        }
        return { canvas: offscreen, scale: targetScale, imageData };
      } catch {
        // Fall back to displayCanvas below
      }
    }
  }

  const scaledExcluded = scalePdfRects(excludedRegions, displayScale);
  let targetCanvas = displayCanvas;
  if (
    scaledExcluded.length > 0 &&
    displayCanvas.width > 0 &&
    displayCanvas.height > 0
  ) {
    const clonedCanvas = document.createElement('canvas');
    clonedCanvas.width = displayCanvas.width;
    clonedCanvas.height = displayCanvas.height;
    let cloneCtx: CanvasRenderingContext2D | null = null;
    try {
      cloneCtx = clonedCanvas.getContext('2d');
    } catch {
      cloneCtx = null;
    }
    if (cloneCtx && typeof cloneCtx.drawImage === 'function') {
      cloneCtx.drawImage(displayCanvas, 0, 0);
      maskExcludedRectsOnCanvas(clonedCanvas, scaledExcluded, 'transparent');
      targetCanvas = clonedCanvas;
    }
  }

  let fallbackImageData: {
    width: number;
    height: number;
    data: Uint8ClampedArray;
  } | null = null;
  let displayCtx: CanvasRenderingContext2D | null = null;
  try {
    displayCtx = targetCanvas.getContext('2d');
  } catch {
    displayCtx = null;
  }
  if (
    displayCtx &&
    typeof displayCtx.getImageData === 'function' &&
    targetCanvas.width > 0 &&
    targetCanvas.height > 0
  ) {
    try {
      const rawFallback = displayCtx.getImageData(
        0,
        0,
        targetCanvas.width,
        targetCanvas.height
      );
      if (scaledExcluded.length > 0) {
        const cloned = new Uint8ClampedArray(rawFallback.data);
        fallbackImageData = {
          width: rawFallback.width,
          height: rawFallback.height,
          data: cloned
        };
        maskExcludedRectsOnRgbaBuffer(fallbackImageData, scaledExcluded);
      } else {
        fallbackImageData = rawFallback;
      }
    } catch {
      fallbackImageData = null;
    }
  }

  return {
    canvas: targetCanvas,
    scale: displayScale,
    imageData: fallbackImageData
  };
}

async function extractCanvasTextMaskBoxes(
  pdfPage: PipelinePdfPageLike | null,
  renderScale: number
): Promise<CanvasTextMaskBox[]> {
  if (!pdfPage || typeof pdfPage.getTextContent !== 'function') {
    return [];
  }

  try {
    const viewport = pdfPage.getViewport({ scale: renderScale });
    if (typeof viewport.convertToViewportPoint !== 'function') {
      return [];
    }
    const textContent = await pdfPage.getTextContent();
    const boxes: CanvasTextMaskBox[] = [];
    const maxBoxW = viewport.width * 0.2;
    const maxBoxH = viewport.height * 0.05;

    for (const rawItem of textContent.items) {
      if (
        typeof rawItem !== 'object' ||
        rawItem === null ||
        !('str' in rawItem) ||
        !('transform' in rawItem)
      ) {
        continue;
      }
      const item = rawItem as {
        str?: unknown;
        transform?: unknown;
        width?: unknown;
        height?: unknown;
      };
      if (typeof item.str !== 'string' || item.str.trim().length === 0) {
        continue;
      }
      if (!Array.isArray(item.transform) || item.transform.length < 6) {
        continue;
      }
      const tx = Number(item.transform[4]);
      const ty = Number(item.transform[5]);
      const fontPts = Math.max(
        4,
        Number(item.height) ||
          Math.hypot(Number(item.transform[0]), Number(item.transform[1]))
      );
      const widthPts = Math.max(fontPts * 0.5, Number(item.width) || fontPts);

      const [vx, vy] = viewport.convertToViewportPoint(tx, ty);
      const boxW = widthPts * renderScale;
      const boxH = fontPts * renderScale * 1.25;

      if (
        Number.isFinite(vx) &&
        Number.isFinite(vy) &&
        boxW > 1 &&
        boxH > 1 &&
        boxW <= maxBoxW &&
        boxH <= maxBoxH
      ) {
        boxes.push({
          x: vx,
          y: vy - boxH * 0.85,
          width: boxW,
          height: boxH
        });
      }
    }

    return boxes;
  } catch {
    return [];
  }
}

function closeMapRing(ring: [number, number][]): [number, number][] {
  const cleaned: [number, number][] = [];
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
  return cleaned;
}
