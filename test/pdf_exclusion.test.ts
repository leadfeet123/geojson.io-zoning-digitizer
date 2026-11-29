// @vitest-environment jsdom

import {
  canvasCropToPdfRect,
  clipMultiPolygonAgainstPdfRects,
  getExcludedRegionsForPage,
  isPointInAnyPdfRect,
  isRectFullyExcluded,
  maskExcludedRectsOnCanvas,
  maskExcludedRectsOnRgbaBuffer,
  normalizePdfRect,
  scalePdfRects,
  type PdfExcludedRegion
} from 'app/lib/pdf_exclusion';
import { describe, expect, it, vi } from 'vitest';

describe('pdf_exclusion', () => {
  it('normalizes rectangles and clamps to PDF page bounds', () => {
    expect(
      normalizePdfRect(
        { x: -10, y: 50, width: 110, height: 80 },
        { width: 612, height: 792 }
      )
    ).toEqual({ x: 0, y: 50, width: 100, height: 80 });

    expect(
      normalizePdfRect(
        { x: 700, y: 800, width: 50, height: 50 },
        { width: 612, height: 792 }
      )
    ).toBeNull();
  });

  it('converts zoomed canvas crops into unscaled PDF page coordinates', () => {
    // Page is 612x792 pt rendered at 2x (1224x1584 CSS px)
    const pdfRect = canvasCropToPdfRect({
      cropBoxPx: { x: 100, y: 200, width: 300, height: 160 },
      canvasClientRect: { width: 1224, height: 1584 },
      pdfPageWidth: 612,
      pdfPageHeight: 792,
      displayScale: 2
    });

    expect(pdfRect).toEqual({
      x: 50,
      y: 100,
      width: 150,
      height: 80
    });

    // JSDOM fallback when getBoundingClientRect() has 0 width/height
    const fallbackRect = canvasCropToPdfRect({
      cropBoxPx: { x: 100, y: 200, width: 300, height: 160 },
      canvasClientRect: { width: 0, height: 0 },
      pdfPageWidth: 612,
      pdfPageHeight: 792,
      displayScale: 2
    });

    expect(fallbackRect).toEqual({
      x: 50,
      y: 100,
      width: 150,
      height: 80
    });
  });

  it('filters excluded regions by 1-based page and scales rects to render DPI', () => {
    const regions: PdfExcludedRegion[] = [
      { id: 'r1', page: 1, x: 10, y: 20, width: 100, height: 50 },
      { id: 'r2', page: 2, x: 30, y: 40, width: 80, height: 60 }
    ];

    const page1 = getExcludedRegionsForPage(regions, 1);
    expect(page1).toHaveLength(1);
    expect(page1[0].id).toBe('r1');

    const scaled = scalePdfRects(page1, 3);
    expect(scaled).toEqual([{ x: 30, y: 60, width: 300, height: 150 }]);
  });

  it('detects point containment and full rectangle coverage across adjacent exclusions', () => {
    const exclusions = [
      { x: 0, y: 500, width: 150, height: 200 },
      { x: 150, y: 500, width: 150, height: 200 }
    ];

    expect(isPointInAnyPdfRect({ x: 75, y: 600 }, exclusions)).toBe(true);
    expect(isPointInAnyPdfRect({ x: 400, y: 200 }, exclusions)).toBe(false);

    // Spans across both adjacent excluded boxes -> completely covered!
    expect(
      isRectFullyExcluded(
        { x: 50, y: 520, width: 200, height: 100 },
        exclusions
      )
    ).toBe(true);

    // Extends outside excluded boxes -> not fully excluded
    expect(
      isRectFullyExcluded(
        { x: 50, y: 450, width: 200, height: 100 },
        exclusions
      )
    ).toBe(false);
  });

  it('clips MultiPolygons against excluded rectangles cleanly', () => {
    const exclusion = [{ x: 100, y: 100, width: 100, height: 100 }];

    // 1. Disjoint polygon -> unchanged
    const disjoint: [number, number][][][] = [
      [
        [
          [10, 10],
          [50, 10],
          [50, 50],
          [10, 50],
          [10, 10]
        ]
      ]
    ];
    expect(clipMultiPolygonAgainstPdfRects(disjoint, exclusion)).toEqual(
      disjoint
    );

    // 2. Enclosed table cell -> completely removed
    const enclosed: [number, number][][][] = [
      [
        [
          [120, 120],
          [180, 120],
          [180, 180],
          [120, 180],
          [120, 120]
        ]
      ]
    ];
    expect(clipMultiPolygonAgainstPdfRects(enclosed, exclusion)).toEqual([]);

    // 3. Partially overlapping map polygon [50..150] x [100..200] -> trimmed to [50..100] x [100..200]
    const overlapping: [number, number][][][] = [
      [
        [
          [50, 100],
          [150, 100],
          [150, 200],
          [50, 200],
          [50, 100]
        ]
      ]
    ];
    const clipped = clipMultiPolygonAgainstPdfRects(overlapping, exclusion);
    expect(clipped).toHaveLength(1);
    const xs = clipped[0][0].map(([x]) => x);
    expect(Math.min(...xs)).toBeCloseTo(50, 5);
    expect(Math.max(...xs)).toBeCloseTo(100, 5);
  });

  it('masks RGBA buffers and offscreen canvases safely', () => {
    const data = new Uint8ClampedArray(10 * 10 * 4).fill(128);
    maskExcludedRectsOnRgbaBuffer({ width: 10, height: 10, data }, [
      { x: 2, y: 2, width: 3, height: 3 }
    ]);

    // Inside excluded box (3, 3): alpha = 0
    const insideIdx = (3 * 10 + 3) * 4;
    expect(data[insideIdx + 3]).toBe(0);

    // Outside excluded box (0, 0): unchanged (128)
    expect(data[3]).toBe(128);

    const canvas = document.createElement('canvas');
    canvas.width = 100;
    canvas.height = 100;
    const clearRect = vi.fn();
    const fillRect = vi.fn();
    vi.spyOn(canvas, 'getContext').mockReturnValue({
      clearRect,
      fillRect,
      fillStyle: '#000000'
    } as unknown as CanvasRenderingContext2D);

    maskExcludedRectsOnCanvas(
      canvas,
      [{ x: 10, y: 20, width: 30, height: 40 }],
      'transparent'
    );
    expect(clearRect).toHaveBeenCalledWith(10, 20, 30, 40);

    maskExcludedRectsOnCanvas(
      canvas,
      [{ x: 10, y: 20, width: 30, height: 40 }],
      'white'
    );
    expect(fillRect).toHaveBeenCalledWith(10, 20, 30, 40);
  });
});
