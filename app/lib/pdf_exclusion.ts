import polygonClipping from 'polygon-clipping';

type Pair = [number, number];
type Ring = Pair[];
type PolyCoords = Ring[];

/**
 * Rectangular region in 2D PDF coordinates (top-left origin).
 * Unscaled page coordinates use scale = 1 (PDF points); rendered coordinates are scaled by viewport scale.
 */
export interface PdfRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * User-defined rectangular region on a 1-based PDF page excluded from all PDF analysis.
 */
export interface PdfExcludedRegion extends PdfRect {
  id: string;
  page: number;
  label?: string;
}

/** Minimal RGBA pixel buffer compatible with browser ImageData. */
export interface MutableRgbaBuffer {
  width: number;
  height: number;
  data: Uint8ClampedArray | Uint8Array;
}

/**
 * Normalizes a rectangle to positive width/height and optionally clamps it to page bounds.
 * Returns null if coordinates are non-finite or the resulting area is zero.
 */
export function normalizePdfRect(
  rect: PdfRect,
  bounds?: { width: number; height: number }
): PdfRect | null {
  if (
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height)
  ) {
    return null;
  }

  let x0 = Math.min(rect.x, rect.x + rect.width);
  let y0 = Math.min(rect.y, rect.y + rect.height);
  let x1 = Math.max(rect.x, rect.x + rect.width);
  let y1 = Math.max(rect.y, rect.y + rect.height);

  if (bounds && bounds.width > 0 && bounds.height > 0) {
    x0 = Math.max(0, Math.min(bounds.width, x0));
    y0 = Math.max(0, Math.min(bounds.height, y0));
    x1 = Math.max(0, Math.min(bounds.width, x1));
    y1 = Math.max(0, Math.min(bounds.height, y1));
  }

  const width = x1 - x0;
  const height = y1 - y0;
  if (width <= 1e-4 || height <= 1e-4) {
    return null;
  }

  return {
    x: Math.round(x0 * 100) / 100,
    y: Math.round(y0 * 100) / 100,
    width: Math.round(width * 100) / 100,
    height: Math.round(height * 100) / 100
  };
}

/**
 * Converts a dragged box in display canvas CSS pixels into unscaled PDF page coordinates (scale = 1).
 */
export function canvasCropToPdfRect(params: {
  cropBoxPx: PdfRect;
  canvasClientRect?: { width: number; height: number };
  pdfPageWidth?: number;
  pdfPageHeight?: number;
  displayScale?: number;
}): PdfRect | null {
  const {
    cropBoxPx,
    canvasClientRect,
    pdfPageWidth = 0,
    pdfPageHeight = 0,
    displayScale = 1
  } = params;

  const hasClientAndPageDims =
    Boolean(canvasClientRect) &&
    (canvasClientRect?.width ?? 0) > 0 &&
    (canvasClientRect?.height ?? 0) > 0 &&
    pdfPageWidth > 0 &&
    pdfPageHeight > 0;

  let rawPdfRect: PdfRect;
  if (hasClientAndPageDims && canvasClientRect) {
    const scaleX = pdfPageWidth / canvasClientRect.width;
    const scaleY = pdfPageHeight / canvasClientRect.height;
    rawPdfRect = {
      x: cropBoxPx.x * scaleX,
      y: cropBoxPx.y * scaleY,
      width: cropBoxPx.width * scaleX,
      height: cropBoxPx.height * scaleY
    };
  } else {
    const safeScale =
      Number.isFinite(displayScale) && displayScale > 0 ? displayScale : 1;
    rawPdfRect = {
      x: cropBoxPx.x / safeScale,
      y: cropBoxPx.y / safeScale,
      width: cropBoxPx.width / safeScale,
      height: cropBoxPx.height / safeScale
    };
  }

  const bounds =
    pdfPageWidth > 0 && pdfPageHeight > 0
      ? { width: pdfPageWidth, height: pdfPageHeight }
      : undefined;

  return normalizePdfRect(rawPdfRect, bounds);
}

/**
 * Returns only the excluded regions belonging to the specified 1-based PDF page.
 */
export function getExcludedRegionsForPage<T extends { page: number }>(
  regions: ReadonlyArray<T>,
  page: number
): T[] {
  return regions.filter((region) => region.page === page);
}

/**
 * Scales unscaled PDF rectangles by a viewport render scale factor into pixel coordinates.
 */
export function scalePdfRects(
  rects: ReadonlyArray<PdfRect>,
  scale: number
): PdfRect[] {
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
  const scaled: PdfRect[] = [];
  for (const rect of rects) {
    if (rect.width <= 0 || rect.height <= 0) continue;
    scaled.push({
      x: rect.x * safeScale,
      y: rect.y * safeScale,
      width: rect.width * safeScale,
      height: rect.height * safeScale
    });
  }
  return scaled;
}

/**
 * Checks whether a 2D point lies inside or on the boundary of a PDF rectangle.
 */
export function isPointInPdfRect(
  point: { x: number; y: number },
  rect: PdfRect
): boolean {
  if (rect.width <= 0 || rect.height <= 0) return false;
  return (
    point.x >= rect.x &&
    point.x <= rect.x + rect.width &&
    point.y >= rect.y &&
    point.y <= rect.y + rect.height
  );
}

/**
 * Checks whether a 2D point falls inside any of the supplied PDF rectangles.
 */
export function isPointInAnyPdfRect(
  point: { x: number; y: number },
  rects: ReadonlyArray<PdfRect>
): boolean {
  for (const rect of rects) {
    if (isPointInPdfRect(point, rect)) {
      return true;
    }
  }
  return false;
}

function rectToPolyCoords(rect: PdfRect): PolyCoords {
  const x0 = rect.x;
  const y0 = rect.y;
  const x1 = rect.x + rect.width;
  const y1 = rect.y + rect.height;
  return [
    [
      [x0, y0],
      [x1, y0],
      [x1, y1],
      [x0, y1],
      [x0, y0]
    ]
  ];
}

function computeMultiPolyBbox(
  multiPoly: ReadonlyArray<PolyCoords>
): [number, number, number, number] {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const poly of multiPoly) {
    if (poly.length === 0) continue;
    for (const [x, y] of poly[0]) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  return [minX, minY, maxX, maxY];
}

/**
 * Subtracts excluded PDF rectangles from a MultiPolygon in PDF coordinate space.
 * Uses fast bounding-box short-circuits for disjoint or fully enclosed polygons.
 */
export function clipMultiPolygonAgainstPdfRects(
  multiPoly: PolyCoords[],
  excludedRects: ReadonlyArray<PdfRect>
): PolyCoords[] {
  if (multiPoly.length === 0 || excludedRects.length === 0) {
    return multiPoly;
  }

  const bbox = computeMultiPolyBbox(multiPoly);
  if (!Number.isFinite(bbox[0])) {
    return [];
  }

  const overlappingClipPolys: PolyCoords[][] = [];
  for (const rect of excludedRects) {
    if (rect.width <= 0 || rect.height <= 0) continue;
    const rx0 = rect.x;
    const ry0 = rect.y;
    const rx1 = rect.x + rect.width;
    const ry1 = rect.y + rect.height;

    // Disjoint fast path
    if (bbox[2] <= rx0 || bbox[0] >= rx1 || bbox[3] <= ry0 || bbox[1] >= ry1) {
      continue;
    }

    // Completely enclosed by a single excluded rectangle fast path
    if (bbox[0] >= rx0 && bbox[2] <= rx1 && bbox[1] >= ry0 && bbox[3] <= ry1) {
      return [];
    }

    overlappingClipPolys.push([rectToPolyCoords(rect)]);
  }

  if (overlappingClipPolys.length === 0) {
    return multiPoly;
  }

  try {
    const diff = polygonClipping.difference(
      multiPoly,
      ...overlappingClipPolys
    ) as PolyCoords[];
    return diff.filter((poly) => poly.length > 0 && poly[0].length >= 4);
  } catch {
    return multiPoly;
  }
}

/**
 * Returns true when a target PDF rectangle is completely covered by one or more excluded rectangles.
 */
export function isRectFullyExcluded(
  target: PdfRect,
  excludedRects: ReadonlyArray<PdfRect>
): boolean {
  if (target.width <= 0 || target.height <= 0 || excludedRects.length === 0) {
    return false;
  }
  const remaining = clipMultiPolygonAgainstPdfRects(
    [rectToPolyCoords(target)],
    excludedRects
  );
  return remaining.length === 0;
}

/**
 * Overwrites pixels inside scaled exclusion rectangles in an RGBA pixel buffer.
 * Defaults to transparent white (a = 0) so downstream raster classifiers ignore masked pixels.
 */
export function maskExcludedRectsOnRgbaBuffer(
  image: MutableRgbaBuffer,
  scaledRects: ReadonlyArray<PdfRect>,
  fill: { r: number; g: number; b: number; a: number } = {
    r: 255,
    g: 255,
    b: 255,
    a: 0
  }
): void {
  if (image.width <= 0 || image.height <= 0 || scaledRects.length === 0) {
    return;
  }

  for (const rect of scaledRects) {
    if (rect.width <= 0 || rect.height <= 0) continue;
    const x0 = Math.max(0, Math.floor(rect.x));
    const y0 = Math.max(0, Math.floor(rect.y));
    const x1 = Math.min(image.width, Math.ceil(rect.x + rect.width));
    const y1 = Math.min(image.height, Math.ceil(rect.y + rect.height));
    if (x1 <= x0 || y1 <= y0) continue;

    for (let y = y0; y < y1; y++) {
      const rowOffset = y * image.width * 4;
      for (let x = x0; x < x1; x++) {
        const off = rowOffset + x * 4;
        image.data[off] = fill.r;
        image.data[off + 1] = fill.g;
        image.data[off + 2] = fill.b;
        image.data[off + 3] = fill.a;
      }
    }
  }
}

/**
 * Masks scaled exclusion rectangles on an offscreen HTMLCanvasElement either with
 * transparent pixels ('transparent') or opaque white ('white') for OCR/vision prompts.
 */
export function maskExcludedRectsOnCanvas(
  canvas: HTMLCanvasElement,
  scaledRects: ReadonlyArray<PdfRect>,
  mode: 'transparent' | 'white'
): void {
  if (scaledRects.length === 0 || canvas.width <= 0 || canvas.height <= 0) {
    return;
  }

  let ctx: CanvasRenderingContext2D | null = null;
  try {
    ctx = canvas.getContext('2d');
  } catch {
    ctx = null;
  }
  if (!ctx) return;

  if (mode === 'transparent') {
    if (typeof ctx.clearRect === 'function') {
      for (const rect of scaledRects) {
        if (rect.width <= 0 || rect.height <= 0) continue;
        ctx.clearRect(rect.x, rect.y, rect.width, rect.height);
      }
    }
    return;
  }

  if (typeof ctx.fillRect === 'function') {
    const prevFill = ctx.fillStyle;
    ctx.fillStyle = '#ffffff';
    for (const rect of scaledRects) {
      if (rect.width <= 0 || rect.height <= 0) continue;
      ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
    }
    ctx.fillStyle = prevFill;
  }
}
