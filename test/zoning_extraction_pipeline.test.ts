// @vitest-environment jsdom

import { PDF_DRAW_OPS, PDF_OPS } from 'app/lib/pdf_vector_extractor';
import {
  extractCalibratedLegendFromCrop,
  runZoningExtractionPipeline,
  type PipelinePdfPageLike
} from 'app/lib/zoning_extraction_pipeline';
import {
  transformPoint,
  type AffineTransform,
  type TransformControlPoint
} from 'app/lib/transform_engine';
import { describe, expect, it, vi } from 'vitest';

const knownTransform: AffineTransform = {
  type: 'affine',
  lon: { a: 0.0001, b: 0, c: -88.3 },
  lat: { d: 0, e: -0.0001, f: 40.2 }
};

const gcps: TransformControlPoint[] = [
  {
    pdf: { x: 10, y: 10 },
    map: transformPoint(knownTransform, { x: 10, y: 10 })
  },
  {
    pdf: { x: 500, y: 20 },
    map: transformPoint(knownTransform, { x: 500, y: 20 })
  },
  {
    pdf: { x: 250, y: 600 },
    map: transformPoint(knownTransform, { x: 250, y: 600 })
  }
];

describe('zoning_extraction_pipeline', () => {
  it('extracts and pixel-calibrates legend swatches from high-DPI PNG crops', async () => {
    const displayCanvas = document.createElement('canvas');
    displayCanvas.width = 300;
    displayCanvas.height = 400;

    const swatchPixels = new Uint8ClampedArray(80 * 80 * 4).fill(255);
    for (let y = 10; y < 70; y++) {
      for (let x = 10; x < 70; x++) {
        const off = (y * 80 + x) * 4;
        swatchPixels[off] = 240;
        swatchPixels[off + 1] = 210;
        swatchPixels[off + 2] = 120;
        swatchPixels[off + 3] = 255;
      }
    }

    const getCtxSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue({
        drawImage: vi.fn(),
        getImageData: () => ({ width: 80, height: 80, data: swatchPixels })
      } as unknown as CanvasRenderingContext2D);
    const toDataUrlSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'toDataURL')
      .mockReturnValue('data:image/png;base64,iVBORw0KGgo=');

    const mockAdapter = {
      extractLegend: vi.fn().mockResolvedValue({
        boundary_line: '#000000',
        zones: [
          {
            code: 'R-2',
            description: 'Medium Residential',
            color: '#ffee99',
            swatch_box: [125, 125, 875, 875] as [number, number, number, number]
          }
        ]
      })
    };

    const calibrated = await extractCalibratedLegendFromCrop({
      displayCanvas,
      cropBoxPx: { x: 20, y: 20, width: 80, height: 80 },
      displayScale: 1,
      adapter: mockAdapter
    });

    expect(mockAdapter.extractLegend).toHaveBeenCalledWith(
      expect.stringContaining('data:image/png')
    );
    expect(calibrated?.zones[0].color).toBe('#f0d278');

    getCtxSpy.mockRestore();
    toDataUrlSpy.mockRestore();
  });

  it('recovers dozens of tiny parcels directly from PDF vector operator lists independent of display zoom', async () => {
    // Even if displayCanvas is tiny (e.g. 300x400 zoomed-out Fit view!), all 30 vector lots are extracted
    const displayCanvas = document.createElement('canvas');
    displayCanvas.width = 306;
    displayCanvas.height = 396;

    const fnArray: number[] = [PDF_OPS.setFillRGBColor];
    const argsArray: unknown[][] = [['#f7eeb5']];

    for (let i = 0; i < 30; i++) {
      const x = 30 + (i % 10) * 15;
      const y = 100 + Math.floor(i / 10) * 18;
      const buf = new Float32Array([
        PDF_DRAW_OPS.moveTo,
        x,
        y,
        PDF_DRAW_OPS.lineTo,
        x + 10,
        y,
        PDF_DRAW_OPS.lineTo,
        x + 10,
        y + 12,
        PDF_DRAW_OPS.lineTo,
        x,
        y + 12,
        PDF_DRAW_OPS.closePath
      ]);
      fnArray.push(PDF_OPS.constructPath);
      argsArray.push([PDF_OPS.fill, [buf], [x, y, x + 10, y + 12]]);
    }

    const mockPage: PipelinePdfPageLike = {
      getViewport: ({ scale }) => ({
        width: 612 * scale,
        height: 792 * scale,
        transform: [scale, 0, 0, -scale, 0, 792 * scale]
      }),
      render: () => ({ promise: Promise.resolve() }),
      getOperatorList: () => Promise.resolve({ fnArray, argsArray })
    };

    const mockRasterEngine = {
      extractShapes: vi.fn().mockResolvedValue([])
    };

    const result = await runZoningExtractionPipeline({
      pdfPage: mockPage,
      displayCanvas,
      displayScale: 0.5,
      legend: {
        boundary_line: '#000000',
        zones: [{ code: 'R-1', description: 'Residential', color: '#f7eeb5' }]
      },
      confirmedControlPoints: gcps,
      sourceName: 'zoning_map.pdf',
      extractionEngine: mockRasterEngine
    });

    expect(result.features).toHaveLength(30);
    expect(result.summaryMessage).toContain('30 zoning shapes');
    expect(result.summaryMessage).toContain('vector PDF paths');
  });

  it('excludes vector and raster shapes inside excludedRegions and blocks legend crops inside excluded areas', async () => {
    const displayCanvas = document.createElement('canvas');
    displayCanvas.width = 612;
    displayCanvas.height = 792;

    const mockAdapter = {
      extractLegend: vi.fn()
    };

    // Legend crop completely inside excluded region -> returns null without calling OCR
    const skippedLegend = await extractCalibratedLegendFromCrop({
      displayCanvas,
      cropBoxPx: { x: 20, y: 620, width: 120, height: 100 },
      displayScale: 1,
      excludedRegions: [{ x: 0, y: 600, width: 250, height: 192 }],
      adapter: mockAdapter
    });
    expect(skippedLegend).toBeNull();
    expect(mockAdapter.extractLegend).not.toHaveBeenCalled();

    // Two vector rectangles in PDF coords (remember Y flip: PDF y -> 792 - y):
    // 1. Valid map zone at PDF [100..200, 500..600] -> viewport [100..200, 192..292]
    // 2. Excluded legend/table swatch at PDF [40..120, 40..120] -> viewport [40..120, 672..752]
    const makeBuf = (x: number, y: number, w: number, h: number) =>
      new Float32Array([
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

    const fnArray = [
      PDF_OPS.setFillRGBColor,
      PDF_OPS.constructPath,
      PDF_OPS.constructPath
    ];
    const argsArray: unknown[][] = [
      ['#f7eeb5'],
      [PDF_OPS.fill, [makeBuf(100, 500, 100, 100)], [100, 500, 200, 600]],
      [PDF_OPS.fill, [makeBuf(40, 40, 80, 80)], [40, 40, 120, 120]]
    ];

    const mockPage: PipelinePdfPageLike = {
      getViewport: ({ scale }) => ({
        width: 612 * scale,
        height: 792 * scale,
        transform: [scale, 0, 0, -scale, 0, 792 * scale]
      }),
      render: () => ({ promise: Promise.resolve() }),
      getOperatorList: () => Promise.resolve({ fnArray, argsArray })
    };

    const mockRasterEngine = {
      extractShapes: vi.fn().mockResolvedValue([])
    };

    const result = await runZoningExtractionPipeline({
      pdfPage: mockPage,
      displayCanvas,
      displayScale: 1,
      legend: {
        boundary_line: '#000000',
        zones: [{ code: 'R-1', description: 'Residential', color: '#f7eeb5' }]
      },
      confirmedControlPoints: gcps,
      sourceName: 'zoning_map.pdf',
      excludedRegions: [{ x: 0, y: 650, width: 200, height: 142 }],
      extractionEngine: mockRasterEngine
    });

    expect(result.features).toHaveLength(1);
    expect(mockRasterEngine.extractShapes).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        excludedBoxes: expect.arrayContaining([
          expect.objectContaining({ x: 0 })
        ])
      })
    );
  });

  it('calibrates hollow outline overlays and exact solid fill colors directly from PDF vector operators in legend crops', async () => {
    const displayCanvas = document.createElement('canvas');
    displayCanvas.width = 612;
    displayCanvas.height = 792;

    const makeRectBuf = (x: number, y: number, w: number, h: number) =>
      new Float32Array([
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

    // Legend crop in viewport coords: x:[400..600], y:[600..760] -> PDF y:[32..192] (since viewport y = 792 - pdfY)
    // Solid RS-2 swatch at PDF x:[410..440], y:[140..156] -> viewport y:[636..652] (norm y ~ 225..325, x ~ 50..200)
    // Hollow GAOD outline swatch at PDF x:[410..440], y:[100..116] -> viewport y:[676..692] (norm y ~ 475..575, x ~ 50..200)
    const fnArray = [
      PDF_OPS.setFillRGBColor,
      PDF_OPS.constructPath,
      PDF_OPS.setStrokeRGBColor,
      PDF_OPS.constructPath
    ];
    const argsArray: unknown[][] = [
      ['#ffd37e'],
      [
        PDF_OPS.closeEOFillStroke,
        [makeRectBuf(410, 140, 30, 16)],
        [410, 140, 440, 156]
      ],
      ['#8500a8'],
      [PDF_OPS.stroke, [makeRectBuf(410, 100, 30, 16)], [410, 100, 440, 116]]
    ];

    const mockPage: PipelinePdfPageLike = {
      getViewport: ({ scale }) => ({
        width: 612 * scale,
        height: 792 * scale,
        transform: [scale, 0, 0, -scale, 0, 792 * scale]
      }),
      render: () => ({ promise: Promise.resolve() }),
      getOperatorList: () => Promise.resolve({ fnArray, argsArray })
    };

    const getCtxSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue({
        drawImage: vi.fn(),
        getImageData: () => ({
          width: 200,
          height: 160,
          data: new Uint8ClampedArray(200 * 160 * 4).fill(255)
        })
      } as unknown as CanvasRenderingContext2D);
    const toDataUrlSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'toDataURL')
      .mockReturnValue('data:image/png;base64,iVBORw0KGgo=');

    const mockAdapter = {
      extractLegend: vi.fn().mockResolvedValue({
        boundary_line: '#000000',
        zones: [
          {
            code: 'RS-2',
            description: 'Residential Single',
            color: '#ffcc77',
            swatch_box: [220, 45, 330, 205] as [number, number, number, number]
          },
          {
            code: 'GAOD',
            description: 'Grandview Avenue Overlay District',
            color: '#ffffff',
            swatch_box: [470, 45, 580, 205] as [number, number, number, number]
          }
        ]
      })
    };

    const calibrated = await extractCalibratedLegendFromCrop({
      pdfPage: mockPage,
      displayCanvas,
      cropBoxPx: { x: 400, y: 600, width: 200, height: 160 },
      displayScale: 1,
      adapter: mockAdapter
    });

    expect(calibrated?.zones[0]).toMatchObject({
      code: 'RS-2',
      color: '#ffd37e',
      symbol_type: 'fill',
      calibration_source: 'vector'
    });
    expect(calibrated?.zones[1]).toMatchObject({
      code: 'GAOD',
      color: '#8500a8',
      symbol_type: 'outline',
      calibration_source: 'vector'
    });

    getCtxSpy.mockRestore();
    toDataUrlSpy.mockRestore();
  });

  it('skips unzoned background parcels on vector PDFs and reports skipped count in parcelStatusMessage', async () => {
    const displayCanvas = document.createElement('canvas');
    displayCanvas.width = 612;
    displayCanvas.height = 792;

    const makeRectBuf = (x: number, y: number, w: number, h: number) =>
      new Float32Array([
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

    // Single R-1 vector zone at PDF [100..200, 500..600] -> viewport [100..200, 192..292]
    const mockPage: PipelinePdfPageLike = {
      getViewport: ({ scale }) => ({
        width: 612 * scale,
        height: 792 * scale,
        transform: [scale, 0, 0, -scale, 0, 792 * scale]
      }),
      render: () => ({ promise: Promise.resolve() }),
      getOperatorList: () =>
        Promise.resolve({
          fnArray: [PDF_OPS.setFillRGBColor, PDF_OPS.constructPath],
          argsArray: [
            ['#f7eeb5'],
            [
              PDF_OPS.fill,
              [makeRectBuf(100, 500, 100, 100)],
              [100, 500, 200, 600]
            ]
          ]
        })
    };

    const makeParcel = (x0: number, y0: number, x1: number, y1: number) => {
      const p00 = transformPoint(knownTransform, { x: x0, y: y0 });
      const p10 = transformPoint(knownTransform, { x: x1, y: y0 });
      const p11 = transformPoint(knownTransform, { x: x1, y: y1 });
      const p01 = transformPoint(knownTransform, { x: x0, y: y1 });
      return {
        type: 'Feature',
        properties: {},
        geometry: {
          type: 'Polygon',
          coordinates: [
            [
              [p00.lon, p00.lat],
              [p10.lon, p10.lat],
              [p11.lon, p11.lat],
              [p01.lon, p01.lat],
              [p00.lon, p00.lat]
            ]
          ]
        }
      };
    };

    const parcelFile = new Blob([
      JSON.stringify({
        type: 'FeatureCollection',
        features: [
          makeParcel(110, 200, 190, 280), // Zoned R-1
          makeParcel(320, 200, 400, 280), // Unzoned background mapping
          makeParcel(420, 200, 500, 280) // Unzoned background mapping
        ]
      })
    ]);

    const result = await runZoningExtractionPipeline({
      pdfPage: mockPage,
      displayCanvas,
      displayScale: 1,
      legend: {
        boundary_line: '#000000',
        zones: [
          {
            code: 'R-1',
            description: 'Residential',
            color: '#f7eeb5',
            calibration_source: 'vector'
          },
          {
            code: 'GAOD',
            description: 'Overlay',
            color: '#8500a8',
            symbol_type: 'outline'
          }
        ]
      },
      confirmedControlPoints: gcps,
      sourceName: 'zoning_map.pdf',
      parcelFile,
      parcelMode: 'classify_parcels'
    });

    expect(result.features).toHaveLength(1);
    expect(result.features[0].properties.raw_zoning_label).toBe('R-1');
    expect(result.parcelStatusMessage).toContain(
      '2 unzoned/background skipped'
    );
  });

  it('defaults high-density legend zones to pdf_outline and combines Option 3 + Option 2 in runZoningExtractionPipeline', async () => {
    const displayCanvas = document.createElement('canvas');
    displayCanvas.width = 612;
    displayCanvas.height = 792;

    const getCtxSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue({
        drawImage: vi.fn(),
        getImageData: () => ({
          width: 80,
          height: 80,
          data: new Uint8ClampedArray(80 * 80 * 4).fill(255)
        })
      } as unknown as CanvasRenderingContext2D);
    const toDataUrlSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'toDataURL')
      .mockReturnValue('data:image/png;base64,iVBORw0KGgo=');

    const legend = await extractCalibratedLegendFromCrop({
      displayCanvas,
      cropBoxPx: { x: 20, y: 20, width: 80, height: 80 },
      displayScale: 1,
      adapter: {
        extractLegend: vi.fn().mockResolvedValue({
          boundary_line: '#000000',
          zones: [
            {
              code: 'RS-2',
              description: 'Residential Single',
              color: '#ffd37e'
            },
            {
              code: 'RA',
              description: 'Residential Apartment',
              color: '#a87000'
            },
            {
              code: 'M-1',
              description: 'Light Industrial',
              color: '#e600a9'
            }
          ]
        })
      }
    });

    getCtxSpy.mockRestore();
    toDataUrlSpy.mockRestore();

    expect(legend?.zones[0].geometry_source).toBe('parcel');
    expect(legend?.zones[1].geometry_source).toBe('pdf_outline');
    expect(legend?.zones[2].geometry_source).toBe('parcel');

    const makeRectBuf = (x: number, y: number, w: number, h: number) =>
      new Float32Array([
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

    // Viewport y = 792 - pdfY:
    // RS-2: PDF y:[592..692] -> vp y:[100..200], x:[50..150]
    // RA:   PDF y:[442..542] -> vp y:[250..350], x:[50..150]
    // M-1:  PDF y:[442..642] -> vp y:[150..350], x:[200..400]
    const mockPage: PipelinePdfPageLike = {
      getViewport: ({ scale }) => ({
        width: 612 * scale,
        height: 792 * scale,
        transform: [scale, 0, 0, -scale, 0, 792 * scale]
      }),
      render: () => ({ promise: Promise.resolve() }),
      getOperatorList: () =>
        Promise.resolve({
          fnArray: [
            PDF_OPS.setFillRGBColor,
            PDF_OPS.constructPath,
            PDF_OPS.setFillRGBColor,
            PDF_OPS.constructPath,
            PDF_OPS.setFillRGBColor,
            PDF_OPS.constructPath
          ],
          argsArray: [
            ['#ffd37e'],
            [
              PDF_OPS.fill,
              [makeRectBuf(50, 592, 100, 100)],
              [50, 592, 150, 692]
            ],
            ['#a87000'],
            [
              PDF_OPS.fill,
              [makeRectBuf(50, 442, 100, 100)],
              [50, 442, 150, 542]
            ],
            ['#e600a9'],
            [
              PDF_OPS.fill,
              [makeRectBuf(200, 442, 200, 200)],
              [200, 442, 400, 642]
            ]
          ]
        })
    };

    const makeParcel = (x0: number, y0: number, x1: number, y1: number) => {
      const p00 = transformPoint(knownTransform, { x: x0, y: y0 });
      const p10 = transformPoint(knownTransform, { x: x1, y: y0 });
      const p11 = transformPoint(knownTransform, { x: x1, y: y1 });
      const p01 = transformPoint(knownTransform, { x: x0, y: y1 });
      return {
        type: 'Feature',
        properties: {},
        geometry: {
          type: 'Polygon',
          coordinates: [
            [
              [p00.lon, p00.lat],
              [p10.lon, p10.lat],
              [p11.lon, p11.lat],
              [p01.lon, p01.lat],
              [p00.lon, p00.lat]
            ]
          ]
        }
      };
    };

    const parcelFile = new Blob([
      JSON.stringify({
        type: 'FeatureCollection',
        features: [
          makeParcel(50, 100, 100, 200), // Normal RS-2
          makeParcel(100, 100, 150, 200), // Normal RS-2
          // 3 stacked condo footprints inside RA
          makeParcel(80, 280, 120, 320),
          makeParcel(80, 280, 120, 320),
          makeParcel(80, 280, 120, 320),
          // 1 normal M-1 industrial lot on left half + 3 stacked condo footprints on right half
          makeParcel(200, 150, 300, 350),
          makeParcel(330, 220, 370, 280),
          makeParcel(330, 220, 370, 280),
          makeParcel(330, 220, 370, 280)
        ]
      })
    ]);

    const result = await runZoningExtractionPipeline({
      pdfPage: mockPage,
      displayCanvas,
      displayScale: 1,
      legend: legend!,
      confirmedControlPoints: gcps,
      sourceName: 'gvh_hybrid.pdf',
      parcelFile,
      parcelMode: 'classify_parcels'
    });

    // 2 normal RS-2 + 1 normal M-1 + 1 M-1 post-pass fallback + 1 RA PDF outline = 5 features
    expect(result.features).toHaveLength(5);
    expect(result.parcelStatusMessage).toContain('1 PDF outline used');
    expect(result.parcelStatusMessage).toContain('1 post-pass PDF fallback');
    expect(result.summaryMessage).toContain('1 PDF outline for high-density');
    expect(result.summaryMessage).toContain(
      '1 post-pass high-density fallback'
    );
  });

  it('skips parcel boundary snapping in snap_outlines mode for zones configured as pdf_outline', async () => {
    const displayCanvas = document.createElement('canvas');
    displayCanvas.width = 612;
    displayCanvas.height = 792;

    const makeRectBuf = (x: number, y: number, w: number, h: number) =>
      new Float32Array([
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

    // RA zone at PDF [100..200, 500..600] -> viewport [100..200, 192..292]
    const mockPage: PipelinePdfPageLike = {
      getViewport: ({ scale }) => ({
        width: 612 * scale,
        height: 792 * scale,
        transform: [scale, 0, 0, -scale, 0, 792 * scale]
      }),
      render: () => ({ promise: Promise.resolve() }),
      getOperatorList: () =>
        Promise.resolve({
          fnArray: [PDF_OPS.setFillRGBColor, PDF_OPS.constructPath],
          argsArray: [
            ['#a87000'],
            [
              PDF_OPS.fill,
              [makeRectBuf(100, 500, 100, 100)],
              [100, 500, 200, 600]
            ]
          ]
        })
    };

    // Slightly offset parcel right along the RA boundary (would normally snap vertices!)
    const p00 = transformPoint(knownTransform, { x: 100.2, y: 192.2 });
    const p10 = transformPoint(knownTransform, { x: 200.2, y: 192.2 });
    const p11 = transformPoint(knownTransform, { x: 200.2, y: 292.2 });
    const p01 = transformPoint(knownTransform, { x: 100.2, y: 292.2 });
    const parcelJson = JSON.stringify({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: {},
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [p00.lon, p00.lat],
                [p10.lon, p10.lat],
                [p11.lon, p11.lat],
                [p01.lon, p01.lat],
                [p00.lon, p00.lat]
              ]
            ]
          }
        }
      ]
    });
    const parcelBytes = new TextEncoder().encode(parcelJson);
    const parcelFile = {
      size: parcelBytes.byteLength,
      slice: (start?: number, end?: number) => {
        const sliced = parcelBytes.slice(start, end);
        return {
          arrayBuffer: () =>
            Promise.resolve(
              sliced.buffer.slice(
                sliced.byteOffset,
                sliced.byteOffset + sliced.byteLength
              )
            )
        };
      }
    } as unknown as Blob;

    const result = await runZoningExtractionPipeline({
      pdfPage: mockPage,
      displayCanvas,
      displayScale: 1,
      legend: {
        boundary_line: '#000000',
        zones: [
          {
            code: 'RA',
            description: 'Residential Apartment',
            color: '#a87000',
            calibration_source: 'vector'
          }
        ]
      },
      confirmedControlPoints: gcps,
      sourceName: 'snap_bypass.pdf',
      parcelFile,
      parcelMode: 'snap_outlines',
      snapToleranceMeters: 10,
      extractionEngine: { extractShapes: vi.fn().mockResolvedValue([]) }
    });

    expect(result.features).toHaveLength(1);
    expect(result.summaryMessage).toContain('bypassed via PDF-outline zone');
    // Verify exact PDF coordinates were kept without snapping to the +0.2 offset parcel
    const coords = (result.features[0].geometry as GeoJSON.Polygon)
      .coordinates[0];
    const expectedCorner = transformPoint(knownTransform, { x: 100, y: 192 });
    expect(
      coords.some(
        ([lon, lat]) =>
          Math.abs(lon - expectedCorner.lon) < 1e-9 &&
          Math.abs(lat - expectedCorner.lat) < 1e-9
      )
    ).toBe(true);
  });
});
