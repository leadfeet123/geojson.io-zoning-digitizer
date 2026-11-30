import fs from 'node:fs';
import path from 'node:path';
import {
  calibrateLegendSwatches,
  isSolidFillLegendItem
} from 'app/lib/color_calibration';
import {
  analyzePdfVectorCoverage,
  extractVectorLegendSwatchesFromOperatorList,
  extractVectorZoningFromOperatorList,
  PDF_DRAW_OPS,
  PDF_OPS
} from 'app/lib/pdf_vector_extractor';
import { describe, expect, it } from 'vitest';

function makeRectDrawOps(
  x: number,
  y: number,
  w: number,
  h: number
): Float32Array {
  return new Float32Array([
    PDF_DRAW_OPS.moveTo,
    x,
    y,
    PDF_DRAW_OPS.lineTo,
    x + w,
    y,
    PDF_DRAW_OPS.lineTo,
    x + w,
    y + h,
    PDF_DRAW_OPS.lineTo,
    x,
    y + h,
    PDF_DRAW_OPS.closePath
  ]);
}

describe('pdf_vector_extractor', () => {
  const viewport = {
    width: 612,
    height: 792,
    // Standard PDF bottom-left to top-left viewport transform
    transform: [1, 0, 0, -1, 0, 792]
  };

  const legend = [
    { code: 'R-1', description: 'Residential', color: '#f7eeb5' },
    { code: 'C-1', description: 'Commercial', color: '#e63946' }
  ];

  it('extracts small vector zoning lots and ignores page background and stroke lines', () => {
    const fnArray: number[] = [];
    const argsArray: unknown[][] = [];

    // 1. Page-sized background rectangle (should be ignored even if close to R-1)
    fnArray.push(PDF_OPS.setFillRGBColor);
    argsArray.push(['#ffffff']);
    fnArray.push(PDF_OPS.constructPath);
    argsArray.push([
      PDF_OPS.fill,
      [makeRectDrawOps(0, 0, 612, 792)],
      [0, 0, 612, 792]
    ]);

    // 2. Twenty tiny 8x10 pt residential parcels (far smaller than 400 px², all preserved!)
    fnArray.push(PDF_OPS.setFillRGBColor);
    argsArray.push(['#f7eeb5']);
    for (let lot = 0; lot < 20; lot++) {
      const lx = 40 + lot * 12;
      const ly = 200;
      fnArray.push(PDF_OPS.constructPath);
      argsArray.push([
        PDF_OPS.fill,
        [makeRectDrawOps(lx, ly, 8, 10)],
        [lx, ly, lx + 8, ly + 10]
      ]);
    }

    // 3. Stroke-only parcel border lines drawn on top (should not emit polygons)
    fnArray.push(PDF_OPS.constructPath);
    argsArray.push([
      PDF_OPS.stroke,
      [makeRectDrawOps(40, 200, 240, 10)],
      [40, 200, 280, 210]
    ]);

    const extracted = extractVectorZoningFromOperatorList(
      { fnArray, argsArray },
      viewport,
      legend,
      { metersPerPdfUnit: 2, minAreaM2: 8 }
    );

    expect(extracted).toHaveLength(20);
    expect(extracted.every((p) => p.legendItem.code === 'R-1')).toBe(true);
    // Verify top-left viewport Y flip: PDF y:[200..210] -> viewport y:[582..592]
    const ys = extracted[0].outerRing.map((pt) => pt.y);
    expect(Math.min(...ys)).toBeCloseTo(582, 5);
    expect(Math.max(...ys)).toBeCloseTo(592, 5);
  });

  it('subtracts z-ordered spot zones to create topological cutout holes without containment overlap', () => {
    // Large R-1 block [100..300] x [100..300], with C-1 spot parcel [160..220] x [160..220] painted on top
    const fnArray = [
      PDF_OPS.setFillRGBColor,
      PDF_OPS.constructPath,
      PDF_OPS.setFillRGBColor,
      PDF_OPS.constructPath
    ];
    const argsArray: unknown[][] = [
      ['#f7eeb5'],
      [
        PDF_OPS.fill,
        [makeRectDrawOps(100, 100, 200, 200)],
        [100, 100, 300, 300]
      ],
      ['#e63946'],
      [PDF_OPS.fill, [makeRectDrawOps(160, 160, 60, 60)], [160, 160, 220, 220]]
    ];

    const extracted = extractVectorZoningFromOperatorList(
      { fnArray, argsArray },
      viewport,
      legend,
      { metersPerPdfUnit: 2, minAreaM2: 8 }
    );

    expect(extracted).toHaveLength(2);
    const r1 = extracted.find((p) => p.legendItem.code === 'R-1')!;
    const c1 = extracted.find((p) => p.legendItem.code === 'C-1')!;

    expect(r1.holes).toHaveLength(1);
    expect(r1.pdfArea).toBeCloseTo(200 * 200 - 60 * 60, 2);
    expect(c1.holes).toHaveLength(0);
    expect(c1.pdfArea).toBeCloseTo(60 * 60, 2);
  });

  it('ignores colored cells in excluded PDF regions and trims partially overlapping polygons', () => {
    // Note: viewport transform flips Y: PDF y -> 792 - y.
    // PDF rect y:[50..150] maps to viewport y:[642..742] (e.g. a bottom-left statistics table).
    const fnArray = [
      PDF_OPS.setFillRGBColor,
      PDF_OPS.constructPath, // Table cell in bottom-left [20..120, 50..130] -> viewport [20..120, 662..742]
      PDF_OPS.setFillRGBColor,
      PDF_OPS.constructPath // Valid map parcel at PDF [200..260, 400..460] -> viewport [200..260, 332..392]
    ];
    const argsArray: unknown[][] = [
      ['#e63946'],
      [PDF_OPS.fill, [makeRectDrawOps(20, 50, 100, 80)], [20, 50, 120, 130]],
      ['#f7eeb5'],
      [PDF_OPS.fill, [makeRectDrawOps(200, 400, 60, 60)], [200, 400, 260, 460]]
    ];

    const extracted = extractVectorZoningFromOperatorList(
      { fnArray, argsArray },
      viewport,
      legend,
      {
        metersPerPdfUnit: 2,
        minAreaM2: 8,
        excludedRegions: [{ x: 0, y: 640, width: 160, height: 152 }]
      }
    );

    expect(extracted).toHaveLength(1);
    expect(extracted[0].legendItem.code).toBe('R-1');
  });

  it('preserves interior holes inside compound multi-subpath constructPath buffers and applies PDF clip masks', () => {
    // Single compound path: outer 200x200 square [100..300] with 60x60 courtyard hole [170..230]
    const outer = makeRectDrawOps(100, 100, 200, 200);
    const hole = makeRectDrawOps(170, 170, 60, 60);
    const compoundBuf = new Float32Array(outer.length + hole.length);
    compoundBuf.set(outer, 0);
    compoundBuf.set(hole, outer.length);

    // Second shape clipped to [400..450] x [100..200] via save -> clip -> constructPath(endPath)
    const fnArray = [
      PDF_OPS.setFillRGBColor,
      PDF_OPS.constructPath,
      PDF_OPS.save,
      PDF_OPS.clip,
      PDF_OPS.constructPath,
      PDF_OPS.setFillRGBColor,
      PDF_OPS.constructPath,
      PDF_OPS.restore
    ];
    const argsArray: unknown[][] = [
      ['#f7eeb5'],
      [PDF_OPS.eoFill, [compoundBuf], [100, 100, 300, 300]],
      [],
      [],
      [
        PDF_OPS.endPath,
        [makeRectDrawOps(400, 100, 50, 100)],
        [400, 100, 450, 200]
      ],
      ['#e63946'],
      [
        PDF_OPS.fill,
        [makeRectDrawOps(380, 100, 120, 100)],
        [380, 100, 500, 200]
      ],
      []
    ];

    const extracted = extractVectorZoningFromOperatorList(
      { fnArray, argsArray },
      viewport,
      legend,
      { metersPerPdfUnit: 2, minAreaM2: 8 }
    );

    expect(extracted).toHaveLength(2);
    const compound = extracted.find((p) => p.legendItem.code === 'R-1')!;
    expect(compound.holes).toHaveLength(1);
    expect(compound.pdfArea).toBeCloseTo(200 * 200 - 60 * 60, 2);

    const clipped = extracted.find((p) => p.legendItem.code === 'C-1')!;
    expect(clipped.pdfArea).toBeCloseTo(50 * 100, 2);
  });

  it('distinguishes vector-only maps with small logos from full-page scanned raster PDFs', () => {
    const logoOnly = analyzePdfVectorCoverage(
      {
        fnArray: [
          PDF_OPS.setFillRGBColor,
          PDF_OPS.constructPath,
          PDF_OPS.save,
          PDF_OPS.transform,
          PDF_OPS.paintImageXObject,
          PDF_OPS.restore
        ],
        argsArray: [
          ['#f7eeb5'],
          [
            PDF_OPS.fill,
            [makeRectDrawOps(50, 50, 120, 120)],
            [50, 50, 170, 170]
          ],
          [],
          [80, 0, 0, 40, 10, 10], // Small 80x40 logo (< 1% of page area)
          ['Im1'],
          []
        ]
      },
      viewport
    );
    expect(logoOnly.filledVectorPathCount).toBe(1);
    expect(logoOnly.hasLargeRasterMapImage).toBe(false);

    const scannedPage = analyzePdfVectorCoverage(
      {
        fnArray: [
          PDF_OPS.save,
          PDF_OPS.transform,
          PDF_OPS.paintImageXObject,
          PDF_OPS.restore
        ],
        argsArray: [[], [600, 0, 0, 780, 6, 6], ['ImScan'], []]
      },
      viewport
    );
    expect(scannedPage.hasLargeRasterMapImage).toBe(true);
    expect(scannedPage.maxRasterImageAreaFraction).toBeGreaterThan(0.9);
  });

  it('accurately decodes legend swatches, detects hollow GAOD outline, and extracts all 12 solid zones on GVH map__EMHT.pdf', async () => {
    const pdfPath = path.resolve(
      process.cwd(),
      'PDF Examples/GVH map__EMHT.pdf'
    );
    if (!fs.existsSync(pdfPath)) return;

    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const data = new Uint8Array(fs.readFileSync(pdfPath));
    const doc = await pdfjs.getDocument({ data, useSystemFonts: true }).promise;
    const page = await doc.getPage(1);
    const vp = page.getViewport({ scale: 1 });
    const opList = await page.getOperatorList();

    // 1. Pure vector map (only small logo image, no large raster map image)
    const coverage = analyzePdfVectorCoverage(opList, vp);
    expect(coverage.hasLargeRasterMapImage).toBe(false);
    expect(coverage.filledVectorPathCount).toBeGreaterThan(250);

    // 2. Vector legend swatches drop occluded underlying map strokes behind white legend box
    const legendRect = { x: 2844, y: 2125, width: 498, height: 208 };
    const swatches = extractVectorLegendSwatchesFromOperatorList(
      opList,
      vp,
      legendRect
    );
    expect(swatches.filter((s) => s.symbolType === 'fill')).toHaveLength(12);
    expect(swatches.filter((s) => s.symbolType === 'outline')).toHaveLength(2);

    // 3. Even when raw OCR guesses imperfect hex codes and white (#ffffff) for hollow GAOD,
    // calibration recovers exact PDF hex codes for all 12 solid zones and marks GAOD as outline
    const calibrated = calibrateLegendSwatches(
      { width: 0, height: 0, data: new Uint8ClampedArray(0) },
      {
        boundary_line: '#000000',
        zones: [
          {
            code: 'C-1',
            description: 'Limited Commercial',
            color: '#ffcccc',
            swatch_box: [590, 15, 670, 85]
          },
          {
            code: 'C-2',
            description: 'Neighborhood Commercial',
            color: '#bbeeff',
            swatch_box: [690, 15, 765, 85]
          },
          {
            code: 'M-1',
            description: 'Light Industrial',
            color: '#ee00aa',
            swatch_box: [790, 15, 865, 85]
          },
          {
            code: 'P',
            description: 'Parkland',
            color: '#44dd00',
            swatch_box: [885, 15, 965, 85]
          },
          {
            code: 'GAOD',
            description: 'Grandview Avenue Overlay District',
            color: '#ffffff',
            swatch_box: [95, 438, 178, 508]
          },
          {
            code: 'NAFOD',
            description: 'Northeast Ashland/First Overlay District',
            color: '#0066ee',
            swatch_box: [200, 438, 278, 508]
          },
          {
            code: 'RA',
            description: 'Residential Apartment',
            color: '#aa6600',
            swatch_box: [300, 438, 378, 508]
          },
          {
            code: 'RD',
            description: 'Residential Double',
            color: '#dd4400',
            swatch_box: [395, 438, 475, 508]
          },
          {
            code: 'PCD',
            description: 'Planned Community District',
            color: '#d0d0d0',
            swatch_box: [495, 438, 575, 508]
          },
          {
            code: 'RPU',
            description: 'Residential Planned Unit Development',
            color: '#999999',
            swatch_box: [590, 438, 670, 508]
          },
          {
            code: 'RS-1',
            description: 'Residential Single',
            color: '#ffffcc',
            swatch_box: [690, 438, 770, 508]
          },
          {
            code: 'RS-2',
            description: 'Residential Single',
            color: '#ffcc77',
            swatch_box: [790, 438, 865, 508]
          },
          {
            code: 'PUD',
            description: 'Planned Urban Development',
            color: '#ee9900',
            swatch_box: [885, 438, 965, 508]
          }
        ]
      },
      { vectorSwatches: swatches }
    );

    const gaod = calibrated.zones.find((z) => z.code === 'GAOD')!;
    expect(gaod.symbol_type).toBe('outline');
    expect(gaod.color).toBe('#8500a8');
    expect(isSolidFillLegendItem(gaod)).toBe(false);
    expect(calibrated.zones.filter(isSolidFillLegendItem)).toHaveLength(12);

    // 4. Vector extraction recovers all 12 districts cleanly with 0 white GAOD boxes
    // and 0 #c0c0c0 table headers misclassified as PCD (only the 2 real PCD map parcels!)
    const extracted = extractVectorZoningFromOperatorList(
      opList,
      vp,
      calibrated.zones,
      { metersPerPdfUnit: 0.7, minAreaM2: 8, excludedRegions: [legendRect] }
    );
    const byCode = extracted.reduce<Record<string, number>>((acc, p) => {
      acc[p.legendItem.code] = (acc[p.legendItem.code] ?? 0) + 1;
      return acc;
    }, {});

    expect(byCode.GAOD).toBeUndefined();
    expect(byCode.PCD).toBe(2);
    expect(byCode.RPU).toBe(1);
    expect(byCode.NAFOD).toBe(1);
    expect(byCode.PUD).toBe(1);
    expect(byCode['RS-2']).toBe(151);
    expect(byCode['C-2']).toBe(33);
    expect(byCode['RS-1']).toBe(19);
    expect(byCode.RA).toBe(22);
    expect(byCode.P).toBe(12);
    expect(byCode['M-1']).toBe(6);
    expect(byCode.RD).toBe(5);
    expect(byCode['C-1']).toBe(4);
    expect(
      extracted.some((p) => p.legendItem.code === 'M-1' && p.holes.length === 1)
    ).toBe(true);
  });
});
