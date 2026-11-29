import {
  defaultGeorefSuggestionSource,
  defaultGeorefSuggestionAdapter,
  type GeorefSuggestion
} from 'app/lib/georef_suggestion_adapter';
import {
  getExcludedRegionsForPage,
  maskExcludedRectsOnCanvas,
  scalePdfRects
} from 'app/lib/pdf_exclusion';
import { MapContext } from 'app/context/map_context';
import mapboxgl from 'mapbox-gl';
import { useMove } from '@react-aria/interactions';
import { useAtom, useAtomValue } from 'jotai';
import { nanoid } from 'nanoid';
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  solveTransform,
  type TransformControlPoint
} from 'app/lib/transform_engine';
import {
  activeControlPointIdAtom,
  controlPointPlacementModeAtom,
  controlPointsAtom,
  georefSuggestionsAtom,
  pendingPdfPointAtom,
  pdfSuggestionRelocatingIdAtom,
  relocatingTargetAtom,
  showGeorefSuggestionsAtom,
  type ControlPointPair
} from 'state/control_points';
import {
  activePdfAtom,
  activePdfPageAtom,
  digitizerWorkspaceViewAtom,
  pdfExcludedRegionsAtom
} from 'state/digitizer';

const COLLAPSED_PANEL_HEIGHT = 40;
const DEFAULT_EXPANDED_PANEL_HEIGHT = 280;
const MIN_EXPANDED_PANEL_HEIGHT = 180;
const MIN_PDF_VIEWER_HEIGHT = 200;

function formatCoord(value: number): string {
  return value.toFixed(5);
}

function formatPixel(value: number): string {
  return value.toFixed(1);
}

function statusText(
  mode: string,
  relocating: boolean,
  relocatingPdf: boolean
): string {
  if (relocatingPdf) return 'Click the PDF to set this GCP location';
  if (relocating) return 'Click the map to reposition this point';
  if (mode === 'awaiting_pdf') return 'Click a point on the PDF panel';
  if (mode === 'awaiting_map') return 'Now click the matching point on the map';
  return 'Idle';
}

function sourceBadgeClass(source: string): string {
  if (source === 'Proxy') {
    return 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200';
  }

  if (source === 'Gemini') {
    return 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900 dark:text-emerald-200';
  }

  return 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200';
}

function fallbackHintText(source: string): string {
  if (source === 'Proxy') {
    return 'Retry will call your configured proxy again. Automatic fallback is disabled while a proxy URL is configured.';
  }

  if (source === 'Gemini') {
    return 'Retry will call Gemini again. If Gemini is unavailable, suggestions fall back to the built-in heuristic adapter.';
  }

  return 'Using built-in heuristic suggestions because no AI endpoint is configured.';
}

/**
 * Step 1 control-point workflow UI: add pairs, review coordinates, and confirm points.
 */
export function ControlPointsPanel({
  onControlPointClick
}: {
  onControlPointClick?: (controlPointId: string) => void;
}) {
  const map = useContext(MapContext)?.map;
  const [controlPoints, setControlPoints] = useAtom(controlPointsAtom);
  const [activeControlPointId, setActiveControlPointId] = useAtom(
    activeControlPointIdAtom
  );
  const [placementMode, setPlacementMode] = useAtom(
    controlPointPlacementModeAtom
  );
  const [pendingPdfPoint, setPendingPdfPoint] = useAtom(pendingPdfPointAtom);
  const activePdf = useAtomValue(activePdfAtom);
  const [activePdfPage, setActivePdfPage] = useAtom(activePdfPageAtom);
  const excludedRegions = useAtomValue(pdfExcludedRegionsAtom);
  const [workspaceView] = useAtom(digitizerWorkspaceViewAtom);
  const [suggestions, setSuggestions] = useAtom(georefSuggestionsAtom);
  const [isSuggesting, setIsSuggesting] = useState(false);
  const [pendingRegionName, setPendingRegionName] = useState<string | null>(
    null
  );
  const [suggestionError, setSuggestionError] = useState<string | null>(null);
  const [showSuggestions, setShowSuggestions] = useAtom(
    showGeorefSuggestionsAtom
  );
  // Shared atom — also read by ControlPointMapCapture to suppress new-point creation.
  const [relocatingTarget, setRelocatingTarget] = useAtom(relocatingTargetAtom);
  const [pdfSuggestionRelocatingId, setPdfSuggestionRelocatingId] = useAtom(
    pdfSuggestionRelocatingIdAtom
  );
  const [collapsed, setCollapsed] = useState(false);
  const [expandedPanelHeight, setExpandedPanelHeight] = useState(
    DEFAULT_EXPANDED_PANEL_HEIGHT
  );
  const [isResizing, setIsResizing] = useState(false);
  const panelRef = useRef<HTMLElement | null>(null);
  const rawPanelHeightRef = useRef<number | null>(null);
  const priorCursorRef = useRef<string>('');
  const lastPdfFileRef = useRef<File | null>(activePdf?.file ?? null);

  useEffect(() => {
    const nextFile = activePdf?.file ?? null;
    if (lastPdfFileRef.current !== nextFile) {
      lastPdfFileRef.current = nextFile;
      setSuggestions([]);
      setPendingRegionName(null);
      setSuggestionError(null);
    }
  }, [activePdf, setSuggestions]);

  useEffect(() => {
    if (workspaceView === 'pdf') setRelocatingTarget(null);
  }, [workspaceView, setRelocatingTarget]);

  function maximumExpandedPanelHeight(): number {
    const parentHeight = panelRef.current?.parentElement?.clientHeight ?? 0;
    return Math.max(
      MIN_EXPANDED_PANEL_HEIGHT,
      parentHeight - MIN_PDF_VIEWER_HEIGHT
    );
  }

  function constrainPanelHeight(height: number): number {
    return Math.min(
      Math.max(height, MIN_EXPANDED_PANEL_HEIGHT),
      maximumExpandedPanelHeight()
    );
  }

  // Same drag pattern as the existing Resizer/BottomResizer components.
  const { moveProps: panelResizeMoveProps } = useMove({
    onMoveStart() {
      rawPanelHeightRef.current = expandedPanelHeight;
      setIsResizing(true);
    },
    onMove(event) {
      if (rawPanelHeightRef.current === null) return;
      rawPanelHeightRef.current -= event.deltaY;
      setExpandedPanelHeight(constrainPanelHeight(rawPanelHeightRef.current));
    },
    onMoveEnd() {
      rawPanelHeightRef.current = null;
      setIsResizing(false);
    }
  });

  // Wire up the crosshair cursor and single-click handler when a relocation is pending.
  useEffect(() => {
    const mapInstance = map;
    if (!mapInstance || !relocatingTarget) return;

    priorCursorRef.current = mapInstance.getCanvas().style.cursor;
    mapInstance.getCanvas().style.cursor = 'crosshair';

    const onMapClick = (event: mapboxgl.MapMouseEvent) => {
      const { lng, lat } = event.lngLat;
      if (relocatingTarget.type === 'suggestion') {
        setSuggestions((prev) =>
          prev.map((s) =>
            s.id === relocatingTarget.id ? { ...s, map: { lon: lng, lat } } : s
          )
        );
      } else {
        setControlPoints((prev) =>
          prev.map((p) =>
            p.id === relocatingTarget.id
              ? { ...p, map: { lon: lng, lat }, confirmed: false }
              : p
          )
        );
      }
      setRelocatingTarget(null);
    };

    mapInstance.once('click', onMapClick);

    return () => {
      mapInstance.off('click', onMapClick);
      mapInstance.getCanvas().style.cursor = priorCursorRef.current;
    };
  }, [
    map,
    relocatingTarget,
    setControlPoints,
    setRelocatingTarget,
    setSuggestions
  ]);

  useEffect(() => {
    if (!pendingPdfPoint || !pdfSuggestionRelocatingId) return;
    setSuggestions((current) =>
      current.map((suggestion) =>
        suggestion.id === pdfSuggestionRelocatingId
          ? { ...suggestion, pdf: pendingPdfPoint }
          : suggestion
      )
    );
    setPdfSuggestionRelocatingId(null);
    setPendingPdfPoint(null);
    setPlacementMode('idle');
  }, [
    pendingPdfPoint,
    pdfSuggestionRelocatingId,
    setPdfSuggestionRelocatingId,
    setPendingPdfPoint,
    setPlacementMode,
    setSuggestions
  ]);

  const lowConfidenceCount = useMemo(
    () =>
      suggestions.filter((suggestion) => suggestion.confidence < 0.5).length,
    [suggestions]
  );
  const identifiedRegion = useMemo(
    () =>
      suggestions.find((s) => s.identifiedRegion)?.identifiedRegion ??
      pendingRegionName,
    [suggestions, pendingRegionName]
  );
  const usedHeuristicFallback = useMemo(
    () =>
      defaultGeorefSuggestionSource === 'Gemini' &&
      suggestions.length > 0 &&
      suggestions.every((s) => s.provenance === 'heuristic'),
    [suggestions]
  );
  const fallbackDiagnostic = useMemo(
    () =>
      suggestions.find((s) => s.diagnosticMessage)?.diagnosticMessage ?? null,
    [suggestions]
  );

  const confirmedCount = controlPoints.filter(
    (point) => point.confirmed
  ).length;
  const confirmedPoints = useMemo(
    () =>
      controlPoints
        .filter((point) => point.confirmed)
        .map(
          (point) =>
            ({
              pdf: point.pdf,
              map: point.map
            }) satisfies TransformControlPoint
        ),
    [controlPoints]
  );

  const transformStatus = useMemo(() => {
    if (confirmedPoints.length < 3) {
      return {
        canSolve: false,
        message: 'Need at least 3 confirmed points to solve transform'
      } as const;
    }

    try {
      const solution = solveTransform(confirmedPoints);
      return {
        canSolve: true,
        solution
      } as const;
    } catch (error) {
      return {
        canSolve: false,
        message:
          error instanceof Error
            ? error.message
            : 'Failed to solve transform from confirmed control points'
      } as const;
    }
  }, [confirmedPoints]);

  function updatePoint(id: string, updates: Partial<ControlPointPair>): void {
    setControlPoints((current) =>
      current.map((point) =>
        point.id === id
          ? {
              ...point,
              ...updates
            }
          : point
      )
    );
  }

  function updatePdfPoint(
    id: string,
    patch: Partial<ControlPointPair['pdf']>
  ): void {
    setControlPoints((current) =>
      current.map((point) =>
        point.id === id
          ? {
              ...point,
              pdf: {
                ...point.pdf,
                ...patch
              },
              confirmed: false
            }
          : point
      )
    );
  }

  function updateMapPoint(
    id: string,
    patch: Partial<ControlPointPair['map']>
  ): void {
    setControlPoints((current) =>
      current.map((point) =>
        point.id === id
          ? {
              ...point,
              map: {
                ...point.map,
                ...patch
              },
              confirmed: false
            }
          : point
      )
    );
  }

  function removePoint(id: string): void {
    setControlPoints((current) => current.filter((point) => point.id !== id));
    setActiveControlPointId((current) => (current === id ? null : current));
  }

  function cancelPlacement(): void {
    setPlacementMode('idle');
    setPendingPdfPoint(null);
    setPdfSuggestionRelocatingId(null);
    setRelocatingTarget(null);
  }

  function startPlacement(): void {
    cancelPlacement();
    setPlacementMode('awaiting_pdf');
  }

  function waitForMapMoveIfMoving(
    mapInstance: mapboxgl.Map,
    timeoutMs = 950
  ): Promise<void> | undefined {
    if (
      typeof mapInstance.isMoving !== 'function' ||
      !mapInstance.isMoving() ||
      typeof mapInstance.once !== 'function'
    ) {
      return undefined;
    }

    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (typeof mapInstance.off === 'function') {
          mapInstance.off('moveend', finish);
        }
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      mapInstance.once('moveend', finish);
    });
  }

  function zoomMapToGeoBounds(targetBounds: {
    west: number;
    south: number;
    east: number;
    north: number;
  }): Promise<void> | undefined {
    if (!map) return undefined;
    if (
      !Number.isFinite(targetBounds.west) ||
      !Number.isFinite(targetBounds.south) ||
      !Number.isFinite(targetBounds.east) ||
      !Number.isFinite(targetBounds.north)
    ) {
      return undefined;
    }

    const bounds = new mapboxgl.LngLatBounds(
      [targetBounds.west, targetBounds.south],
      [targetBounds.east, targetBounds.north]
    );
    map.fitBounds(bounds, {
      padding: 64,
      maxZoom: 16,
      duration: 750,
      essential: true
    });
    return waitForMapMoveIfMoving(map);
  }

  function fitMapToSuggestions(
    items: ReadonlyArray<GeorefSuggestion>
  ): Promise<void> | undefined {
    if (!map || items.length === 0) return undefined;
    const validItems = items.filter(
      (item) =>
        Number.isFinite(item.map.lon) &&
        Number.isFinite(item.map.lat) &&
        !(item.map.lon === 0 && item.map.lat === 0)
    );
    if (validItems.length === 0) return undefined;
    if (validItems.length === 1) {
      map.flyTo({
        center: [validItems[0].map.lon, validItems[0].map.lat],
        zoom: Math.max(map.getZoom(), 15),
        duration: 750,
        essential: true
      });
      return waitForMapMoveIfMoving(map);
    }
    const bounds = new mapboxgl.LngLatBounds();
    for (const item of validItems) {
      bounds.extend([item.map.lon, item.map.lat]);
    }
    map.fitBounds(bounds, {
      padding: 72,
      maxZoom: 16,
      duration: 750,
      essential: true
    });
    return waitForMapMoveIfMoving(map);
  }

  function focusSuggestion(suggestion: GeorefSuggestion): void {
    setActivePdfPage(suggestion.pdf.page);
    if (!map) return;
    map.flyTo({
      center: [suggestion.map.lon, suggestion.map.lat],
      zoom: Math.max(map.getZoom(), 15),
      essential: true
    });
  }

  async function requestSuggestions(): Promise<void> {
    if (!map) {
      setSuggestionError('Map is not ready for suggestions yet');
      return;
    }

    try {
      setIsSuggesting(true);
      setSuggestionError(null);
      setPendingRegionName(null);

      const center = map.getCenter();
      const bounds = map.getBounds();
      if (!bounds) {
        setSuggestionError('Map bounds are not available yet');
        return;
      }

      const excludedOnPage = getExcludedRegionsForPage(
        excludedRegions,
        activePdfPage
      );
      let base64Image: string | undefined;
      let imageWidth: number | undefined;
      let imageHeight: number | undefined;
      let pdfPageWidth: number | undefined;
      let pdfPageHeight: number | undefined;
      const canvas = document.querySelector<HTMLCanvasElement>(
        `canvas[data-pdf-page="${activePdfPage}"]`
      );
      if (!activePdf && !canvas) {
        setSuggestionError('Open a PDF before requesting AI suggestions');
        return;
      }

      // Clear any previous markers before zooming so pins are never scattered on an unzoomed map.
      setSuggestions([]);
      let zoomedToTargetRegion = false;

      if (canvas) {
        const scale = Number(canvas.dataset.pdfScale) || 1;
        imageWidth = canvas.width;
        imageHeight = canvas.height;
        const parsedPageW = Number(canvas.dataset.pdfPageWidth);
        const parsedPageH = Number(canvas.dataset.pdfPageHeight);
        if (parsedPageW > 0 && parsedPageH > 0) {
          pdfPageWidth = parsedPageW;
          pdfPageHeight = parsedPageH;
        } else {
          pdfPageWidth = canvas.width / scale;
          pdfPageHeight = canvas.height / scale;
        }

        if (
          excludedOnPage.length > 0 &&
          canvas.width > 0 &&
          canvas.height > 0
        ) {
          const maskedCanvas = document.createElement('canvas');
          maskedCanvas.width = canvas.width;
          maskedCanvas.height = canvas.height;
          let maskedCtx: CanvasRenderingContext2D | null = null;
          try {
            maskedCtx = maskedCanvas.getContext('2d');
          } catch {
            maskedCtx = null;
          }
          if (maskedCtx && typeof maskedCtx.drawImage === 'function') {
            maskedCtx.drawImage(canvas, 0, 0);
            maskExcludedRectsOnCanvas(
              maskedCanvas,
              scalePdfRects(excludedOnPage, scale),
              'white'
            );
            base64Image = maskedCanvas.toDataURL('image/jpeg', 0.88);
          } else {
            base64Image = canvas.toDataURL('image/jpeg', 0.88);
          }
        } else {
          base64Image = canvas.toDataURL('image/jpeg', 0.88);
        }
      }

      const nextSuggestions =
        await defaultGeorefSuggestionAdapter.suggestPoints({
          page: activePdfPage,
          mapCenter: {
            lon: center.lng,
            lat: center.lat
          },
          mapBounds: {
            west: bounds.getWest(),
            south: bounds.getSouth(),
            east: bounds.getEast(),
            north: bounds.getNorth()
          },
          base64Image,
          imageWidth,
          imageHeight,
          pdfPageWidth,
          pdfPageHeight,
          pdfFile: activePdf?.file,
          sourceName: activePdf?.file.name,
          ...(excludedOnPage.length > 0
            ? { excludedRegions: excludedOnPage }
            : {}),
          onTargetRegionResolved: async ({
            displayName,
            bounds: targetBounds
          }) => {
            setPendingRegionName(displayName);
            zoomedToTargetRegion = true;
            const pendingZoom = zoomMapToGeoBounds(targetBounds);
            if (pendingZoom) {
              await pendingZoom;
            }
          }
        });

      const ordered = [...nextSuggestions].sort(
        (a, b) => b.confidence - a.confidence
      );

      // Zoom the map to the matched quadrant FIRST and wait for camera motion to finish
      // before placing S1–S4 preview markers onto the map.
      const hasSpecificPoints = ordered.some(
        (s) => s.provenance && s.provenance !== 'heuristic'
      );
      const hasMatchedRegion = ordered.some((s) => Boolean(s.identifiedRegion));
      if (hasSpecificPoints || (!zoomedToTargetRegion && hasMatchedRegion)) {
        const pendingZoom = fitMapToSuggestions(ordered);
        if (pendingZoom) {
          await pendingZoom;
        }
      }

      setSuggestions(ordered);
    } catch (error) {
      setSuggestionError(
        error instanceof Error
          ? error.message
          : 'Failed to generate AI suggestions'
      );
    } finally {
      setPendingRegionName(null);
      setIsSuggesting(false);
    }
  }

  function patchSuggestion(
    id: string,
    patch: Partial<GeorefSuggestion['map']>
  ): void {
    setSuggestions((current) =>
      current.map((suggestion) =>
        suggestion.id === id
          ? {
              ...suggestion,
              map: {
                ...suggestion.map,
                ...patch
              }
            }
          : suggestion
      )
    );
  }

  function acceptSuggestion(suggestion: GeorefSuggestion): void {
    let pdfX = suggestion.pdf.x;
    let pdfY = suggestion.pdf.y;

    // Built-in adapters already emit unscaled PDF coordinates (scale = 1).
    // Only normalize by renderedScale if an external proxy returned oversized canvas pixels.
    if (suggestion.provenance === 'proxy') {
      const pdfCanvas = document.querySelector<HTMLCanvasElement>(
        `canvas[data-pdf-page="${suggestion.pdf.page}"]`
      );
      const scale = Number(pdfCanvas?.dataset.pdfScale) || 1;
      const pageW = Number(pdfCanvas?.dataset.pdfPageWidth) || 0;
      const pageH = Number(pdfCanvas?.dataset.pdfPageHeight) || 0;
      if (
        pageW > 0 &&
        pageH > 0 &&
        scale !== 1 &&
        (pdfX > pageW * 1.02 || pdfY > pageH * 1.02)
      ) {
        pdfX /= scale;
        pdfY /= scale;
      }
    }

    cancelPlacement();
    setControlPoints((current) => [
      ...current,
      {
        id: nanoid(10),
        pdf: {
          x: pdfX,
          y: pdfY,
          page: suggestion.pdf.page
        },
        map: suggestion.map,
        confirmed: false
      }
    ]);
    setSuggestions((current) =>
      current.filter((item) => item.id !== suggestion.id)
    );
  }

  return (
    <section
      ref={panelRef}
      className={`shrink-0 border-t border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 overflow-hidden flex flex-col ${isResizing ? '' : 'transition-[height] duration-200'}`}
      style={{
        height: `${collapsed ? COLLAPSED_PANEL_HEIGHT : expandedPanelHeight}px`
      }}
    >
      {!collapsed && (
        <button
          {...panelResizeMoveProps}
          type="button"
          role="separator"
          aria-label="Resize control points panel"
          aria-orientation="horizontal"
          aria-valuemin={MIN_EXPANDED_PANEL_HEIGHT}
          aria-valuemax={maximumExpandedPanelHeight()}
          aria-valuenow={Math.round(expandedPanelHeight)}
          title="Drag to resize control points panel"
          className={`group h-2 w-full shrink-0 cursor-row-resize touch-none select-none border-b border-gray-200 dark:border-gray-700 ${isResizing ? 'bg-blue-100 dark:bg-blue-950/60' : 'hover:bg-gray-100 dark:hover:bg-gray-800'}`}
        >
          <span className="block mx-auto mt-[3px] h-px w-10 bg-gray-300 dark:bg-gray-600 group-hover:bg-blue-500" />
        </button>
      )}
      <header className="px-3 py-2 border-b border-gray-200 dark:border-gray-700 flex items-center gap-2">
        <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
          Control Points
        </h3>
        <span className="text-xs text-gray-500 dark:text-gray-400">
          {confirmedCount} confirmed / {controlPoints.length} total
        </span>
        <span
          className={`ml-auto text-xs ${
            relocatingTarget || pdfSuggestionRelocatingId
              ? 'font-medium text-blue-700 dark:text-blue-300'
              : 'text-gray-600 dark:text-gray-300'
          }`}
        >
          {statusText(
            placementMode,
            relocatingTarget !== null,
            pdfSuggestionRelocatingId !== null
          )}
        </span>
        <button
          type="button"
          onClick={() => setCollapsed((c) => !c)}
          className="ml-2 text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 text-xs leading-none px-1"
          aria-label={
            collapsed
              ? 'Expand control points panel'
              : 'Collapse control points panel'
          }
        >
          {collapsed ? '▲' : '▼'}
        </button>
      </header>

      <div className="px-3 py-2 flex items-center gap-2 border-b border-gray-200 dark:border-gray-700">
        <button
          type="button"
          onClick={startPlacement}
          disabled={placementMode !== 'idle'}
          className="px-3 py-1 text-xs rounded border border-gray-300 dark:border-gray-600 disabled:opacity-50"
        >
          Add Control Point
        </button>
        <button
          type="button"
          onClick={cancelPlacement}
          disabled={placementMode === 'idle' && !relocatingTarget}
          className="px-3 py-1 text-xs rounded border border-gray-300 dark:border-gray-600 disabled:opacity-50"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={() => {
            setControlPoints([]);
            setActiveControlPointId(null);
          }}
          disabled={controlPoints.length === 0}
          className="px-3 py-1 text-xs rounded border border-gray-300 dark:border-gray-600 disabled:opacity-50"
        >
          Clear All
        </button>
        <button
          type="button"
          onClick={() => {
            setShowSuggestions((current) => !current);
          }}
          className="px-3 py-1 text-xs rounded border border-gray-300 dark:border-gray-600 disabled:opacity-50"
        >
          {showSuggestions ? 'Hide AI Suggestion' : 'Show AI Suggestion'}
        </button>
        {pendingPdfPoint && (
          <span className="text-xs text-gray-600 dark:text-gray-300">
            PDF: ({formatPixel(pendingPdfPoint.x)},{' '}
            {formatPixel(pendingPdfPoint.y)}) p{pendingPdfPoint.page}
          </span>
        )}
      </div>

      <div className="flex-1 overflow-auto">
        {showSuggestions && (
          <div className="px-3 py-2 border-b border-gray-200 dark:border-gray-700">
            <div className="flex items-center gap-2 flex-wrap">
              <p className="text-xs font-medium uppercase tracking-wide text-gray-600 dark:text-gray-300">
                AI suggestions (experimental)
              </p>
              <button
                type="button"
                onClick={() => {
                  void requestSuggestions();
                }}
                disabled={isSuggesting || !map}
                className="px-2 py-1 text-[10px] rounded border border-gray-300 dark:border-gray-600 disabled:opacity-50"
              >
                {isSuggesting ? 'Suggesting...' : 'Suggest Points'}
              </button>
              {suggestions.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    void fitMapToSuggestions(suggestions);
                  }}
                  disabled={!map}
                  className="px-2 py-1 text-[10px] rounded border border-gray-300 dark:border-gray-600 disabled:opacity-50"
                >
                  Zoom map to suggestions
                </button>
              )}
            </div>
            <div className="mt-1 flex items-center gap-2 flex-wrap">
              <span
                className={`inline-flex items-center rounded px-2 py-0.5 text-[10px] font-medium ${sourceBadgeClass(defaultGeorefSuggestionSource)}`}
              >
                Source: {defaultGeorefSuggestionSource}
              </span>
              {identifiedRegion && (
                <span className="inline-flex items-center rounded px-2 py-0.5 text-[10px] font-medium bg-purple-100 text-purple-800 dark:bg-purple-900/40 dark:text-purple-200">
                  Matched region: {identifiedRegion}
                </span>
              )}
            </div>
            <p className="mt-1 text-xs text-gray-600 dark:text-gray-300">
              Preview markers S1–S4 appear on both the PDF and map. Use ‘Pick on
              PDF’ or ‘Pick on map’ to fine-tune before adding.
            </p>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
              {fallbackHintText(defaultGeorefSuggestionSource)}
            </p>
            {usedHeuristicFallback && (
              <p className="mt-1 text-xs font-medium text-amber-700 dark:text-amber-300">
                {fallbackDiagnostic
                  ? `${fallbackDiagnostic}; showing viewport-based placeholders instead.`
                  : 'AI landmark grounding could not verify street intersections for this page; showing viewport-based placeholders instead.'}
              </p>
            )}
            {suggestionError && (
              <div className="mt-1 flex items-center gap-2">
                <p className="text-xs text-red-600">{suggestionError}</p>
                <button
                  type="button"
                  onClick={() => {
                    void requestSuggestions();
                  }}
                  disabled={isSuggesting || !map}
                  className="px-2 py-1 text-[10px] rounded border border-red-300 text-red-700 dark:border-red-700 dark:text-red-300 disabled:opacity-50"
                >
                  Retry
                </button>
              </div>
            )}
            {suggestions.length > 0 && (
              <div className="mt-2 space-y-2">
                {lowConfidenceCount > 0 && (
                  <p className="text-xs text-amber-700 dark:text-amber-300">
                    {lowConfidenceCount} low-confidence suggestion
                    {lowConfidenceCount === 1 ? '' : 's'} below 50% are flagged.
                  </p>
                )}
                {suggestions.map((suggestion, index) => (
                  <div
                    key={suggestion.id}
                    className={
                      suggestion.confidence < 0.5
                        ? 'border border-amber-300 dark:border-amber-700 rounded p-2 bg-amber-50/50 dark:bg-amber-900/10'
                        : 'border border-gray-200 dark:border-gray-700 rounded p-2'
                    }
                  >
                    <p className="text-xs text-gray-700 dark:text-gray-200 flex items-center gap-1.5">
                      <span className="inline-flex items-center justify-center rounded-full bg-purple-600 text-white text-[9px] font-bold px-1.5 py-0.5">
                        S{index + 1}
                      </span>
                      <span>
                        PDF ({formatPixel(suggestion.pdf.x)},{' '}
                        {formatPixel(suggestion.pdf.y)}) p{suggestion.pdf.page}
                      </span>
                    </p>
                    {suggestion.confidence < 0.5 && (
                      <p className="mt-1 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                        Low confidence: review carefully before adding.
                      </p>
                    )}
                    <p className="mt-0.5 text-xs text-gray-600 dark:text-gray-300">
                      Confidence {(suggestion.confidence * 100).toFixed(0)}%:{' '}
                      {suggestion.rationale}
                    </p>
                    <div className="mt-2 flex items-center gap-2 flex-wrap">
                      <label className="text-xs text-gray-700 dark:text-gray-200">
                        Lon
                        <input
                          type="number"
                          value={suggestion.map.lon}
                          onChange={(event) => {
                            const nextValue = Number(event.target.value);
                            if (!Number.isNaN(nextValue)) {
                              patchSuggestion(suggestion.id, {
                                lon: nextValue
                              });
                            }
                          }}
                          className="ml-1 w-28 px-2 py-1 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800"
                        />
                      </label>
                      <label className="text-xs text-gray-700 dark:text-gray-200">
                        Lat
                        <input
                          type="number"
                          value={suggestion.map.lat}
                          onChange={(event) => {
                            const nextValue = Number(event.target.value);
                            if (!Number.isNaN(nextValue)) {
                              patchSuggestion(suggestion.id, {
                                lat: nextValue
                              });
                            }
                          }}
                          className="ml-1 w-28 px-2 py-1 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800"
                        />
                      </label>
                      <button
                        type="button"
                        onClick={() => focusSuggestion(suggestion)}
                        className="px-2 py-1 text-xs rounded border border-gray-300 dark:border-gray-600"
                        title="Center map on this suggested location"
                      >
                        Locate
                      </button>
                      <button
                        type="button"
                        disabled={!map || workspaceView === 'pdf'}
                        onClick={() => {
                          if (relocatingTarget?.id === suggestion.id) {
                            setRelocatingTarget(null);
                          } else {
                            // Cancel any in-flight Add Control Point workflow first
                            // so ControlPointMapCapture doesn't also fire.
                            cancelPlacement();
                            setRelocatingTarget({
                              type: 'suggestion',
                              id: suggestion.id
                            });
                          }
                        }}
                        className={`px-2 py-1 text-xs rounded border ${
                          relocatingTarget?.id === suggestion.id
                            ? 'border-blue-500 bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
                            : 'border-gray-300 dark:border-gray-600 disabled:opacity-50'
                        }`}
                        title={
                          workspaceView === 'pdf'
                            ? 'Restore the split workspace to pick on the map'
                            : 'Click the map to reposition this GPS point'
                        }
                      >
                        {relocatingTarget?.id === suggestion.id
                          ? 'Cancel reposition'
                          : 'Pick on map'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (pdfSuggestionRelocatingId === suggestion.id) {
                            setPdfSuggestionRelocatingId(null);
                            setPlacementMode('idle');
                          } else {
                            cancelPlacement();
                            setPdfSuggestionRelocatingId(suggestion.id);
                            setActivePdfPage(suggestion.pdf.page);
                            setPlacementMode('awaiting_pdf');
                          }
                        }}
                        className={`px-2 py-1 text-xs rounded border ${
                          pdfSuggestionRelocatingId === suggestion.id
                            ? 'border-purple-500 bg-purple-50 text-purple-700 dark:bg-purple-900/30 dark:text-purple-300'
                            : 'border-gray-300 dark:border-gray-600'
                        }`}
                        title="Click the PDF to manually set the PDF location for this GCP"
                      >
                        {pdfSuggestionRelocatingId === suggestion.id
                          ? 'Cancel PDF pick'
                          : 'Pick on PDF'}
                      </button>
                      <button
                        type="button"
                        onClick={() => acceptSuggestion(suggestion)}
                        className="px-2 py-1 text-xs rounded border border-gray-300 dark:border-gray-600"
                      >
                        Add as Control Point
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="px-3 py-2 border-b border-gray-200 dark:border-gray-700">
          <p className="text-xs font-medium uppercase tracking-wide text-gray-600 dark:text-gray-300">
            Transform status
          </p>
          {transformStatus.canSolve ? (
            <div className="mt-1 text-xs text-gray-700 dark:text-gray-200 space-y-1">
              <p>
                {transformStatus.solution.transform.type === 'tps'
                  ? 'TPS'
                  : 'Affine'}{' '}
                transform, {confirmedPoints.length} GCPs
              </p>
              <p>
                RMS residual:{' '}
                {transformStatus.solution.rmsErrorMeters.toFixed(2)} m
              </p>
            </div>
          ) : (
            <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">
              {transformStatus.message}
            </p>
          )}
        </div>

        {transformStatus.canSolve && (
          <div className="px-3 py-2 border-b border-gray-200 dark:border-gray-700">
            <p className="text-xs font-medium uppercase tracking-wide text-gray-600 dark:text-gray-300">
              Residuals by point
            </p>
            <div className="mt-1 text-xs space-y-0.5">
              {transformStatus.solution.residuals.map((residual) => {
                const rms = transformStatus.solution.rmsErrorMeters;
                const isOutlier = residual.errorMeters > 2.5 * rms;
                const isElevated =
                  !isOutlier && residual.errorMeters > 1.5 * rms;
                return (
                  <p
                    key={residual.index}
                    className={
                      isOutlier
                        ? 'text-red-600 dark:text-red-400 font-medium'
                        : isElevated
                          ? 'text-amber-600 dark:text-amber-400'
                          : 'text-gray-700 dark:text-gray-200'
                    }
                  >
                    Point {residual.index + 1}:{' '}
                    {residual.errorMeters.toFixed(2)} m
                    {isOutlier ? ' ⚠ reposition this point' : ''}
                  </p>
                );
              })}
            </div>
          </div>
        )}

        {controlPoints.length === 0 ? (
          <p className="p-3 text-sm text-gray-600 dark:text-gray-300">
            No control points yet. Add at least 3 before running georeference in
            Step 2.
          </p>
        ) : (
          <table className="w-full text-xs">
            <thead className="sticky top-0 bg-gray-50 dark:bg-gray-800 text-gray-600 dark:text-gray-300">
              <tr>
                <th className="text-left px-3 py-2 font-medium">
                  PDF (x, y, page)
                </th>
                <th className="text-left px-3 py-2 font-medium">
                  Map (lon, lat)
                </th>
                <th className="text-left px-3 py-2 font-medium">Confirmed</th>
                <th className="text-left px-3 py-2 font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {controlPoints.map((point) => (
                <tr
                  key={point.id}
                  className={
                    point.id === activeControlPointId
                      ? 'border-t border-amber-300 bg-amber-50/60 dark:border-amber-500 dark:bg-amber-900/20'
                      : 'border-t border-gray-100 dark:border-gray-800'
                  }
                >
                  <td className="px-3 py-2 text-gray-700 dark:text-gray-200">
                    <div className="flex items-center gap-2">
                      <label className="inline-flex items-center gap-1">
                        <span className="sr-only">PDF X</span>
                        <input
                          type="number"
                          step="0.1"
                          value={point.pdf.x}
                          onChange={(event) => {
                            const nextValue = Number(event.target.value);
                            if (!Number.isNaN(nextValue)) {
                              updatePdfPoint(point.id, { x: nextValue });
                            }
                          }}
                          className="w-20 px-1.5 py-1 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800"
                          aria-label="PDF X coordinate"
                        />
                      </label>
                      <label className="inline-flex items-center gap-1">
                        <span className="sr-only">PDF Y</span>
                        <input
                          type="number"
                          step="0.1"
                          value={point.pdf.y}
                          onChange={(event) => {
                            const nextValue = Number(event.target.value);
                            if (!Number.isNaN(nextValue)) {
                              updatePdfPoint(point.id, { y: nextValue });
                            }
                          }}
                          className="w-20 px-1.5 py-1 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800"
                          aria-label="PDF Y coordinate"
                        />
                      </label>
                      <label className="inline-flex items-center gap-1">
                        <span className="sr-only">PDF page</span>
                        <input
                          type="number"
                          step="1"
                          min="1"
                          value={point.pdf.page}
                          onChange={(event) => {
                            const nextValue = Number(event.target.value);
                            if (!Number.isNaN(nextValue)) {
                              updatePdfPoint(point.id, {
                                page: Math.max(1, Math.trunc(nextValue))
                              });
                            }
                          }}
                          className="w-14 px-1.5 py-1 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800"
                          aria-label="PDF page"
                        />
                      </label>
                    </div>
                  </td>
                  <td className="px-3 py-2 text-gray-700 dark:text-gray-200">
                    <div className="flex items-center gap-2">
                      <label className="inline-flex items-center gap-1">
                        <span className="sr-only">Map longitude</span>
                        <input
                          type="number"
                          step="0.000001"
                          value={point.map.lon}
                          onChange={(event) => {
                            const nextValue = Number(event.target.value);
                            if (!Number.isNaN(nextValue)) {
                              updateMapPoint(point.id, { lon: nextValue });
                            }
                          }}
                          className="w-24 px-1.5 py-1 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800"
                          aria-label="Map longitude"
                        />
                      </label>
                      <label className="inline-flex items-center gap-1">
                        <span className="sr-only">Map latitude</span>
                        <input
                          type="number"
                          step="0.000001"
                          value={point.map.lat}
                          onChange={(event) => {
                            const nextValue = Number(event.target.value);
                            if (!Number.isNaN(nextValue)) {
                              updateMapPoint(point.id, { lat: nextValue });
                            }
                          }}
                          className="w-24 px-1.5 py-1 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800"
                          aria-label="Map latitude"
                        />
                      </label>
                    </div>
                  </td>
                  <td className="px-3 py-2">
                    <label className="inline-flex items-center gap-2 text-gray-700 dark:text-gray-200">
                      <input
                        type="checkbox"
                        checked={point.confirmed}
                        onChange={(event) =>
                          updatePoint(point.id, {
                            confirmed: event.target.checked
                          })
                        }
                      />
                      Confirmed
                    </label>
                  </td>
                  <td className="px-3 py-2">
                    <button
                      type="button"
                      onClick={() => {
                        setActivePdfPage(point.pdf.page);
                        setActiveControlPointId(point.id);
                        onControlPointClick?.(point.id);
                      }}
                      className="mr-2 px-2 py-1 rounded border border-gray-300 dark:border-gray-600"
                    >
                      Locate
                    </button>
                    <button
                      type="button"
                      disabled={!map || workspaceView === 'pdf'}
                      onClick={() => {
                        if (relocatingTarget?.id === point.id) {
                          setRelocatingTarget(null);
                        } else {
                          // Cancel any in-flight Add Control Point workflow first
                          // so ControlPointMapCapture doesn't also fire.
                          cancelPlacement();
                          setRelocatingTarget({ type: 'point', id: point.id });
                        }
                      }}
                      className={`mr-2 px-2 py-1 rounded border text-xs ${
                        relocatingTarget?.id === point.id
                          ? 'border-blue-500 bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
                          : 'border-gray-300 dark:border-gray-600 disabled:opacity-50'
                      }`}
                      title={
                        workspaceView === 'pdf'
                          ? 'Restore the split workspace to pick on the map'
                          : 'Click the map to move the GPS location for this point'
                      }
                    >
                      {relocatingTarget?.id === point.id
                        ? 'Cancel'
                        : 'Pick on map'}
                    </button>
                    <button
                      type="button"
                      onClick={() => removePoint(point.id)}
                      className="px-2 py-1 rounded border border-gray-300 dark:border-gray-600"
                    >
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
