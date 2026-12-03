import fs from 'node:fs';
import path from 'node:path';
import { classifyParcelsFromPdfZoning } from 'app/lib/parcel_zoning_classifier';
import { extractVectorZoningFromOperatorList } from 'app/lib/pdf_vector_extractor';
import { transformPoint, type AffineTransform } from 'app/lib/transform_engine';
import { validateFeatureCollection } from 'app/lib/validation_engine';
import polylabel from 'polylabel';
import { describe, expect, it } from 'vitest';

const affineTransform: AffineTransform = {
  type: 'affine',
  lon: { a: 0.0001, b: 0, c: -88.3 },
  lat: { d: 0, e: -0.0001, f: 40.2 }
};

function makeParcelFeatureFromPdfRect(
  x0: number,
  y0: number,
  x1: number,
  y1: number
) {
  const p00 = transformPoint(affineTransform, { x: x0, y: y0 });
  const p10 = transformPoint(affineTransform, { x: x1, y: y0 });
  const p11 = transformPoint(affineTransform, { x: x1, y: y1 });
  const p01 = transformPoint(affineTransform, { x: x0, y: y1 });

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
}

describe('parcel_zoning_classifier', () => {
  const legend = {
    boundary_line: '#000000',
    zones: [
      {
        code: 'R-1',
        description: 'Single-Family Residential',
        color: '#f7eeb5'
      },
      { code: 'C-2', description: 'General Commercial', color: '#e63946' }
    ]
  };

  it('classifies dozens of small parcels from raster PDF even with black borders and text ink', async () => {
    const pdfWidth = 200;
    const pdfHeight = 200;
    const rasterScale = 2; // 400 x 400 raster
    const rw = pdfWidth * rasterScale;
    const rh = pdfHeight * rasterScale;
    const data = new Uint8ClampedArray(rw * rh * 4).fill(255); // white paper

    // Paint 40 small 10x10 PDF-pt parcels: 20 R-1 on top row, 20 C-2 on second row,
    // with black parcel borders AND black text ink across parcel centers!
    const parcelFeatures = [];

    for (let i = 0; i < 20; i++) {
      const x0 = i * 10;
      const x1 = x0 + 10;
      parcelFeatures.push(makeParcelFeatureFromPdfRect(x0, 20, x1, 30));
      parcelFeatures.push(makeParcelFeatureFromPdfRect(x0, 40, x1, 50));

      // Fill R-1 row (y:[20..30] in PDF -> py:[40..60] in raster)
      for (let py = 40; py < 60; py++) {
        for (let px = x0 * 2; px < x1 * 2; px++) {
          const off = (py * rw + px) * 4;
          const isBorder =
            py === 40 || py === 59 || px === x0 * 2 || px === x1 * 2 - 1;
          const isTextStripe = py === 50 && px % 3 === 0;
          data[off] = isBorder || isTextStripe ? 10 : 247;
          data[off + 1] = isBorder || isTextStripe ? 10 : 238;
          data[off + 2] = isBorder || isTextStripe ? 10 : 181;
          data[off + 3] = 255;
        }
      }

      // Fill C-2 row (y:[40..50] in PDF -> py:[80..100] in raster)
      for (let py = 80; py < 100; py++) {
        for (let px = x0 * 2; px < x1 * 2; px++) {
          const off = (py * rw + px) * 4;
          const isBorder =
            py === 80 || py === 99 || px === x0 * 2 || px === x1 * 2 - 1;
          data[off] = isBorder ? 0 : 230;
          data[off + 1] = isBorder ? 0 : 57;
          data[off + 2] = isBorder ? 0 : 70;
          data[off + 3] = 255;
        }
      }
    }

    // Add 5 unzoned white parcels and 2 far-away parcels outside the PDF map
    for (let u = 0; u < 5; u++) {
      parcelFeatures.push(
        makeParcelFeatureFromPdfRect(u * 15, 140, u * 15 + 12, 155)
      );
    }
    parcelFeatures.push(makeParcelFeatureFromPdfRect(5000, 5000, 5020, 5020));

    const parcelBlob = new Blob([
      JSON.stringify({ type: 'FeatureCollection', features: parcelFeatures })
    ]);

    const result = await classifyParcelsFromPdfZoning({
      parcelFile: parcelBlob,
      transform: affineTransform,
      pdfPageWidth: pdfWidth,
      pdfPageHeight: pdfHeight,
      legend,
      sourceName: 'city_zoning.pdf',
      rasterImage: { width: rw, height: rh, data },
      rasterScale,
      mode: 'classify_parcels'
    });

    expect(result.scannedParcelCount).toBe(46);
    expect(result.classifiedParcelCount).toBe(40);
    expect(result.features).toHaveLength(40);
    expect(
      result.features.filter((f) => f.properties.raw_zoning_label === 'R-1')
    ).toHaveLength(20);
    expect(
      result.features.filter((f) => f.properties.raw_zoning_label === 'C-2')
    ).toHaveLength(20);
    expect(validateFeatureCollection(result.features)).toEqual([]);
  });

  it('dissolves adjacent same-zone parcels into district polygons and flags split-zoned parcels', async () => {
    const parcels = [
      makeParcelFeatureFromPdfRect(10, 10, 30, 30), // 100% R-1
      makeParcelFeatureFromPdfRect(30, 10, 50, 30), // 100% R-1 (adjacent!)
      makeParcelFeatureFromPdfRect(60, 10, 100, 30) // 50% R-1 / 50% C-2 split parcel!
    ];
    const parcelBlob = new Blob([
      JSON.stringify({ type: 'FeatureCollection', features: parcels })
    ]);

    const vectorPolygons = [
      {
        legendItem: legend.zones[0],
        zoneIndex: 0,
        outerRing: [
          { x: 10, y: 10 },
          { x: 80, y: 10 },
          { x: 80, y: 30 },
          { x: 10, y: 30 },
          { x: 10, y: 10 }
        ],
        holes: [],
        pdfArea: 1400,
        confidence: 0.95
      },
      {
        legendItem: legend.zones[1],
        zoneIndex: 1,
        outerRing: [
          { x: 80, y: 10 },
          { x: 100, y: 10 },
          { x: 100, y: 30 },
          { x: 80, y: 30 },
          { x: 80, y: 10 }
        ],
        holes: [],
        pdfArea: 400,
        confidence: 0.95
      }
    ];

    const individual = await classifyParcelsFromPdfZoning({
      parcelFile: parcelBlob,
      transform: affineTransform,
      pdfPageWidth: 200,
      pdfPageHeight: 200,
      legend,
      sourceName: 'vector_zoning.pdf',
      vectorPolygons,
      mode: 'classify_parcels'
    });

    expect(individual.features).toHaveLength(3);
    expect(individual.ambiguousParcelCount).toBe(1);
    expect(individual.features[2].properties.confidence).toBeLessThan(0.5);
    expect(individual.features[2].properties.notes).toContain('Split');

    const dissolved = await classifyParcelsFromPdfZoning({
      parcelFile: new Blob([
        JSON.stringify({
          type: 'FeatureCollection',
          features: parcels.slice(0, 2)
        })
      ]),
      transform: affineTransform,
      pdfPageWidth: 200,
      pdfPageHeight: 200,
      legend,
      sourceName: 'vector_zoning.pdf',
      vectorPolygons,
      mode: 'dissolve_parcels'
    });

    // Two adjacent R-1 parcels merge into 1 contiguous R-1 district polygon
    expect(dissolved.features).toHaveLength(1);
    expect(dissolved.features[0].properties.raw_zoning_label).toBe('R-1');
    expect(validateFeatureCollection(dissolved.features)).toEqual([]);
  });

  it('skips parcels covered by excluded PDF tables or legends and classifies uncovered map parcels', async () => {
    const parcels = [
      makeParcelFeatureFromPdfRect(10, 10, 30, 30), // Valid map parcel (R-1)
      makeParcelFeatureFromPdfRect(10, 150, 60, 190) // Parcel located underneath a bottom-left PDF condo table!
    ];
    const parcelBlob = new Blob([
      JSON.stringify({ type: 'FeatureCollection', features: parcels })
    ]);

    const vectorPolygons = [
      {
        legendItem: legend.zones[0],
        zoneIndex: 0,
        outerRing: [
          { x: 10, y: 10 },
          { x: 30, y: 10 },
          { x: 30, y: 30 },
          { x: 10, y: 30 },
          { x: 10, y: 10 }
        ],
        holes: [],
        pdfArea: 400,
        confidence: 0.95
      },
      {
        // Colored header/swatch drawn inside the excluded table area
        legendItem: legend.zones[1],
        zoneIndex: 1,
        outerRing: [
          { x: 10, y: 150 },
          { x: 60, y: 150 },
          { x: 60, y: 190 },
          { x: 10, y: 190 },
          { x: 10, y: 150 }
        ],
        holes: [],
        pdfArea: 2000,
        confidence: 0.95
      }
    ];

    const result = await classifyParcelsFromPdfZoning({
      parcelFile: parcelBlob,
      transform: affineTransform,
      pdfPageWidth: 200,
      pdfPageHeight: 200,
      legend,
      sourceName: 'zoning_with_table.pdf',
      vectorPolygons,
      excludedRegions: [{ x: 0, y: 140, width: 100, height: 60 }],
      mode: 'classify_parcels'
    });

    expect(result.scannedParcelCount).toBe(2);
    expect(result.inBoundsParcelCount).toBe(1);
    expect(result.classifiedParcelCount).toBe(1);
    expect(result.unzonedParcelCount).toBe(0);
    expect(result.features).toHaveLength(1);
    expect(result.features[0].properties.raw_zoning_label).toBe('R-1');
  });

  it('skips unzoned background parcels and edge-grazing neighbors on pure-vector PDFs without falling back to raster noise', async () => {
    const parcels = [
      makeParcelFeatureFromPdfRect(10, 10, 40, 40), // 100% inside R-1 vector zone
      makeParcelFeatureFromPdfRect(40, 10, 80, 40), // Unzoned background parcel adjacent to R-1 (0% overlap)
      makeParcelFeatureFromPdfRect(35, 10, 75, 40), // Unzoned background parcel grazing R-1 by only 12.5% (5/40)
      makeParcelFeatureFromPdfRect(100, 100, 140, 140) // Far unzoned white background parcel
    ];

    // Even if a noisy raster buffer contains white/gray pixels that could mislead fallback,
    // hasRasterMapLayer: false keeps vector fills authoritative.
    const rw = 200;
    const rh = 200;
    const noisyRaster = new Uint8ClampedArray(rw * rh * 4).fill(255);
    const result = await classifyParcelsFromPdfZoning({
      parcelFile: new Blob([
        JSON.stringify({ type: 'FeatureCollection', features: parcels })
      ]),
      transform: affineTransform,
      pdfPageWidth: 200,
      pdfPageHeight: 200,
      legend: {
        boundary_line: '#000000',
        zones: [
          ...legend.zones,
          // Accidental white/outline GAOD entry must never classify background parcels
          {
            code: 'GAOD',
            description: 'Grandview Avenue Overlay District',
            color: '#ffffff',
            symbol_type: 'outline'
          }
        ]
      },
      sourceName: 'gvh_vector.pdf',
      vectorPolygons: [
        {
          legendItem: legend.zones[0],
          zoneIndex: 0,
          outerRing: [
            { x: 10, y: 10 },
            { x: 40, y: 10 },
            { x: 40, y: 40 },
            { x: 10, y: 40 },
            { x: 10, y: 10 }
          ],
          holes: [],
          pdfArea: 900,
          confidence: 0.99
        }
      ],
      rasterImage: { width: rw, height: rh, data: noisyRaster },
      rasterScale: 1,
      hasRasterMapLayer: false,
      mode: 'classify_parcels'
    });

    expect(result.inBoundsParcelCount).toBe(4);
    expect(result.classifiedParcelCount).toBe(1);
    expect(result.unzonedParcelCount).toBe(3);
    expect(result.features).toHaveLength(1);
    expect(result.features[0].properties.raw_zoning_label).toBe('R-1');
  });

  it('rejects unzoned white parcels with anti-aliased gray borders and non-zoning adjacent cities in raster mode while keeping true gray and colored zones', async () => {
    const gvhLegend = {
      boundary_line: '#000000',
      zones: [
        { code: 'P', description: 'Parkland', color: '#4ce600' },
        {
          code: 'PCD',
          description: 'Planned Community District',
          color: '#cccccc'
        },
        {
          code: 'RPU',
          description: 'Residential Planned Unit Development',
          color: '#9c9c9c'
        },
        { code: 'RA', description: 'Residential Apartment', color: '#a87000' },
        { code: 'RS-2', description: 'Residential Single', color: '#ffd37e' }
      ]
    };

    const pdfWidth = 200;
    const pdfHeight = 200;
    const rasterScale = 2; // 400x400
    const rw = pdfWidth * rasterScale;
    const rh = pdfHeight * rasterScale;
    const data = new Uint8ClampedArray(rw * rh * 4).fill(255); // white paper

    const fillRect = (
      x0: number,
      y0: number,
      x1: number,
      y1: number,
      r: number,
      g: number,
      b: number
    ) => {
      for (let py = y0 * rasterScale; py < y1 * rasterScale; py++) {
        for (let px = x0 * rasterScale; px < x1 * rasterScale; px++) {
          const off = (py * rw + px) * 4;
          data[off] = r;
          data[off + 1] = g;
          data[off + 2] = b;
          data[off + 3] = 255;
        }
      }
    };

    // 1. Unzoned white background parcel [10..40, 10..40] with crisp black border + 1px anti-aliased gray (#cccccc & #9c9c9c) halos!
    for (let py = 20; py < 80; py++) {
      for (let px = 20; px < 80; px++) {
        const off = (py * rw + px) * 4;
        const onOuter = py === 20 || py === 79 || px === 20 || px === 79;
        const onAaHalo =
          !onOuter && (py === 21 || py === 78 || px === 21 || px === 78);
        const onTextLine = py === 50 && px >= 30 && px <= 70;
        const onTextHalo = (py === 49 || py === 51) && px >= 30 && px <= 70;
        if (onOuter || onTextLine) {
          data[off] = 15;
          data[off + 1] = 15;
          data[off + 2] = 15;
        } else if (onAaHalo || onTextHalo) {
          // Exact PCD/RPU gray on anti-aliased edge — must be rejected by flatness + paper majority!
          data[off] = onTextHalo ? 0x9c : 0xcc;
          data[off + 1] = onTextHalo ? 0x9c : 0xcc;
          data[off + 2] = onTextHalo ? 0x9c : 0xcc;
        }
      }
    }

    // 2. Neighboring non-zoning municipality Marble Cliff [50..80, 10..40] filled with teal (#7bf4c7)
    fillRect(50, 10, 80, 40, 0x7b, 0xf4, 0xc7);

    // 3. Real solid PCD gray parcel [90..120, 10..40] (#cccccc)
    fillRect(90, 10, 120, 40, 0xcc, 0xcc, 0xcc);

    // 4. Real RS-2 parcel [130..160, 10..40] (#ffd37e) with anti-aliased dark text stripe (#a58952 looks like RA!)
    fillRect(130, 10, 160, 40, 0xff, 0xd3, 0x7e);
    for (let px = 266; px < 314; px++) {
      const midOff = (50 * rw + px) * 4;
      data[midOff] = 15;
      data[midOff + 1] = 15;
      data[midOff + 2] = 15;
      for (const hy of [49, 51]) {
        const hOff = (hy * rw + px) * 4;
        data[hOff] = 0xa8;
        data[hOff + 1] = 0x70;
        data[hOff + 2] = 0x00;
      }
    }

    const parcels = [
      makeParcelFeatureFromPdfRect(10, 10, 40, 40), // Unzoned white with AA gray borders -> MUST BE SKIPPED
      makeParcelFeatureFromPdfRect(50, 10, 80, 40), // Marble Cliff teal (not in legend) -> MUST BE SKIPPED
      makeParcelFeatureFromPdfRect(90, 10, 120, 40), // True PCD gray -> MUST BE PCD
      makeParcelFeatureFromPdfRect(130, 10, 160, 40) // True RS-2 with black+AA text -> MUST BE RS-2
    ];

    const result = await classifyParcelsFromPdfZoning({
      parcelFile: new Blob([
        JSON.stringify({ type: 'FeatureCollection', features: parcels })
      ]),
      transform: affineTransform,
      pdfPageWidth: pdfWidth,
      pdfPageHeight: pdfHeight,
      legend: gvhLegend,
      sourceName: 'gvh_scanned.pdf',
      rasterImage: { width: rw, height: rh, data },
      rasterScale,
      mode: 'classify_parcels'
    });

    expect(result.inBoundsParcelCount).toBe(4);
    expect(result.classifiedParcelCount).toBe(2);
    expect(result.unzonedParcelCount).toBe(2);
    expect(result.features.map((f) => f.properties.raw_zoning_label)).toEqual([
      'PCD',
      'RS-2'
    ]);
  });

  it('combines Option 3 (auto-defaulted RA PDF outlines) and Option 2 (post-pass for stacked condos in M-1) without altering normal parcels', async () => {
    const hybridLegend = {
      boundary_line: '#000000',
      zones: [
        { code: 'RS-2', description: 'Residential Single', color: '#ffd37e' },
        { code: 'RA', description: 'Residential Apartment', color: '#a87000' },
        { code: 'M-1', description: 'Light Industrial', color: '#e600a9' }
      ]
    };

    const makeVectorRect = (
      zoneIndex: number,
      x0: number,
      y0: number,
      x1: number,
      y1: number
    ) => ({
      legendItem: hybridLegend.zones[zoneIndex],
      zoneIndex,
      outerRing: [
        { x: x0, y: y0 },
        { x: x1, y: y0 },
        { x: x1, y: y1 },
        { x: x0, y: y1 },
        { x: x0, y: y0 }
      ],
      holes: [],
      pdfArea: (x1 - x0) * (y1 - y0),
      confidence: 0.96
    });

    const vectorPolygons = [
      // RS-2 residential block [10..50, 10..40]
      makeVectorRect(0, 10, 10, 50, 40),
      // RA apartment complex lot (like 1000 Urlin Ave) [10..60, 60..110]
      makeVectorRect(1, 10, 60, 60, 110),
      // M-1 superblock [80..180, 10..110]: left half normal industrial, right half redeveloped stacked condos + common grounds
      makeVectorRect(2, 80, 10, 180, 110)
    ];

    const parcels = [
      // 2 normal RS-2 single-family parcels
      makeParcelFeatureFromPdfRect(10, 10, 30, 40),
      makeParcelFeatureFromPdfRect(30, 10, 50, 40),
      // 5 stacked condo-unit footprints floating inside RA lot (like 1000 Urlin Ave tower)
      ...Array.from({ length: 5 }, () =>
        makeParcelFeatureFromPdfRect(28, 78, 42, 92)
      ),
      // 2 normal M-1 industrial parcels on left half of M-1 superblock
      makeParcelFeatureFromPdfRect(80, 10, 130, 60),
      makeParcelFeatureFromPdfRect(80, 60, 130, 110),
      // 4 stacked condo footprints inside right half of M-1 superblock (non-RA zone!)
      ...Array.from({ length: 4 }, () =>
        makeParcelFeatureFromPdfRect(145, 45, 165, 75)
      )
    ];

    const parcelBlob = new Blob([
      JSON.stringify({ type: 'FeatureCollection', features: parcels })
    ]);

    const result = await classifyParcelsFromPdfZoning({
      parcelFile: parcelBlob,
      transform: affineTransform,
      pdfPageWidth: 200,
      pdfPageHeight: 200,
      legend: hybridLegend,
      sourceName: 'gvh_hybrid.pdf',
      vectorPolygons,
      hasRasterMapLayer: false,
      mode: 'classify_parcels'
    });

    // Option 3 bypassed RA (1 exact PDF outline replacing 5 stacked RA condo parcels)
    expect(result.pdfOutlineZoneCount).toBe(1);
    expect(result.pdfOutlineFeatureCount).toBe(1);

    // Option 2 circled back on M-1 (replaced 4 stacked M-1 condo parcels, left 2 normal M-1 & 2 normal RS-2 parcels untouched!)
    expect(result.postPassReplacedParcelCount).toBe(4);
    expect(result.postPassFallbackCount).toBe(1);

    // Total features: 2 normal RS-2 + 2 normal M-1 + 1 M-1 post-pass fallback + 1 RA PDF outline = 6
    expect(result.features).toHaveLength(6);

    const rs2Features = result.features.filter(
      (f) => f.properties.raw_zoning_label === 'RS-2'
    );
    const raFeatures = result.features.filter(
      (f) => f.properties.raw_zoning_label === 'RA'
    );
    const m1Features = result.features.filter(
      (f) => f.properties.raw_zoning_label === 'M-1'
    );

    expect(rs2Features).toHaveLength(2);
    expect(raFeatures).toHaveLength(1);
    expect(m1Features).toHaveLength(3);

    // Every feature keeps human_confirmed: false (human-in-the-loop guardrail)
    expect(result.features.every((f) => !f.properties.human_confirmed)).toBe(
      true
    );

    // RA PDF outline feature covers full [10..60, 60..110] lot with high confidence
    expect(raFeatures[0].properties.confidence).toBeGreaterThanOrEqual(0.9);
    expect(raFeatures[0].properties.notes).toContain('PDF outline used');

    // M-1 post-pass fallback is flagged (< 0.5) for human review while normal M-1 parcels stay high-confidence
    const m1Fallback = m1Features.find((f) =>
      f.properties.notes?.includes('High-density fallback')
    );
    const m1Normal = m1Features.filter(
      (f) => !f.properties.notes?.includes('High-density fallback')
    );
    expect(m1Fallback).toBeDefined();
    expect(m1Fallback!.properties.confidence).toBeLessThan(0.5);
    expect(m1Normal).toHaveLength(2);
    expect(m1Normal.every((f) => f.properties.confidence > 0.8)).toBe(true);

    // Normal RS-2 & M-1 parcels + RA PDF outline pass strict schema validation without errors
    const highConfFeatures = result.features.filter(
      (f) => f.properties.confidence >= 0.5
    );
    expect(validateFeatureCollection(highConfFeatures)).toEqual([]);

    // User override: forcing RA back to 'parcel' and disabling post-pass returns raw parcel geometries
    const overridden = await classifyParcelsFromPdfZoning({
      parcelFile: parcelBlob,
      transform: affineTransform,
      pdfPageWidth: 200,
      pdfPageHeight: 200,
      legend: {
        ...hybridLegend,
        zones: hybridLegend.zones.map((z) =>
          z.code === 'RA' ? { ...z, geometry_source: 'parcel' as const } : z
        )
      },
      sourceName: 'gvh_hybrid.pdf',
      vectorPolygons,
      hasRasterMapLayer: false,
      enableHighDensityPostPass: false,
      mode: 'classify_parcels'
    });
    expect(overridden.pdfOutlineFeatureCount).toBe(0);
    expect(overridden.postPassFallbackCount).toBe(0);
    expect(overridden.features).toHaveLength(13);

    // In dissolve_parcels mode, M-1 normal parcels + M-1 post-pass fallback merge into 1 contiguous M-1 polygon
    const dissolved = await classifyParcelsFromPdfZoning({
      parcelFile: parcelBlob,
      transform: affineTransform,
      pdfPageWidth: 200,
      pdfPageHeight: 200,
      legend: hybridLegend,
      sourceName: 'gvh_hybrid.pdf',
      vectorPolygons,
      hasRasterMapLayer: false,
      mode: 'dissolve_parcels'
    });
    expect(
      dissolved.features.filter((f) => f.properties.raw_zoning_label === 'M-1')
    ).toHaveLength(1);
    expect(
      dissolved.features.filter((f) => f.properties.raw_zoning_label === 'RA')
    ).toHaveLength(1);
    expect(
      dissolved.features.filter((f) => f.properties.raw_zoning_label === 'RS-2')
    ).toHaveLength(1);
  });

  it('applies hybrid Option 3 (RA PDF outlines) and Option 2 (M-1 stacked condo fallback) on real GVH map__EMHT.pdf', async () => {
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

    const gvhLegend = {
      boundary_line: '#000000',
      zones: [
        {
          code: 'RS-2',
          description: 'Residential Single',
          color: '#ffd37e',
          symbol_type: 'fill' as const,
          calibration_source: 'vector' as const
        },
        {
          code: 'RA',
          description: 'Residential Apartment',
          color: '#a87000',
          symbol_type: 'fill' as const,
          calibration_source: 'vector' as const
        },
        {
          code: 'M-1',
          description: 'Light Industrial',
          color: '#e600a9',
          symbol_type: 'fill' as const,
          calibration_source: 'vector' as const
        }
      ]
    };

    const legendRect = { x: 2844, y: 2125, width: 498, height: 208 };
    const vectorPolygons = extractVectorZoningFromOperatorList(
      opList,
      vp,
      gvhLegend.zones,
      { metersPerPdfUnit: 0.7, minAreaM2: 8, excludedRegions: [legendRect] }
    );

    const gvhTransform: AffineTransform = {
      type: 'affine',
      lon: { a: 0.000008, b: 0, c: -83.055 },
      lat: { d: 0, e: -0.0000063, f: 40.002 }
    };

    const makeGvhParcelRect = (
      x0: number,
      y0: number,
      x1: number,
      y1: number
    ) => {
      const p00 = transformPoint(gvhTransform, { x: x0, y: y0 });
      const p10 = transformPoint(gvhTransform, { x: x1, y: y0 });
      const p11 = transformPoint(gvhTransform, { x: x1, y: y1 });
      const p01 = transformPoint(gvhTransform, { x: x0, y: y1 });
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

    const largestByCode = (code: string) =>
      vectorPolygons
        .filter((p) => p.legendItem.code === code)
        .sort((a, b) => b.pdfArea - a.pdfArea)[0];

    const largestRa = largestByCode('RA');
    const largestRs2 = largestByCode('RS-2');
    const smallestM1 = vectorPolygons
      .filter((p) => p.legendItem.code === 'M-1')
      .sort((a, b) => a.pdfArea - b.pdfArea)[0];

    const poleOf = (vpPoly: typeof largestRa) => {
      const rings = [
        vpPoly.outerRing.map((p): [number, number] => [p.x, p.y]),
        ...vpPoly.holes.map((h) => h.map((p): [number, number] => [p.x, p.y]))
      ];
      return polylabel(rings, 0.5);
    };

    const raPole = poleOf(largestRa);
    const m1Pole = poleOf(smallestM1);

    // Realistic normal RS-2 single-family lot polygon matching a real RS-2 vector lot on GVH map
    const normalRs2Lot = {
      type: 'Feature',
      properties: {},
      geometry: {
        type: 'Polygon',
        coordinates: [
          largestRs2.outerRing.map((pt) => {
            const m = transformPoint(gvhTransform, pt);
            return [m.lon, m.lat];
          })
        ]
      }
    };

    const parcels = [
      // Normal RS-2 parcel covering its lot cleanly
      normalRs2Lot,
      // 5 stacked condo footprints inside largest RA lot (e.g. 1000 Urlin Ave)
      ...Array.from({ length: 5 }, () =>
        makeGvhParcelRect(
          raPole[0] - 8,
          raPole[1] - 8,
          raPole[0] + 8,
          raPole[1] + 8
        )
      ),
      // 4 stacked condo footprints inside an M-1 block (non-RA zone!)
      ...Array.from({ length: 4 }, () =>
        makeGvhParcelRect(
          m1Pole[0] - 8,
          m1Pole[1] - 8,
          m1Pole[0] + 8,
          m1Pole[1] + 8
        )
      )
    ];

    const result = await classifyParcelsFromPdfZoning({
      parcelFile: new Blob([
        JSON.stringify({ type: 'FeatureCollection', features: parcels })
      ]),
      transform: gvhTransform,
      pdfPageWidth: vp.width,
      pdfPageHeight: vp.height,
      legend: gvhLegend,
      sourceName: 'GVH map__EMHT.pdf',
      vectorPolygons,
      hasRasterMapLayer: false,
      excludedRegions: [legendRect],
      mode: 'classify_parcels'
    });

    // Option 3: RA defaulted to PDF outline -> all 22 real RA vector outlines emitted
    expect(result.pdfOutlineZoneCount).toBe(1);
    expect(result.pdfOutlineFeatureCount).toBe(22);

    // Normal RS-2 parcel kept untouched
    const rs2Features = result.features.filter(
      (f) => f.properties.raw_zoning_label === 'RS-2'
    );
    expect(rs2Features).toHaveLength(1);
    expect(rs2Features[0].properties.confidence).toBeGreaterThan(0.8);

    // Option 2: 4 stacked M-1 condo parcels replaced by 1 clean M-1 PDF outline fallback flagged for review
    expect(result.postPassReplacedParcelCount).toBe(4);
    expect(result.postPassFallbackCount).toBe(1);
    const m1Features = result.features.filter(
      (f) => f.properties.raw_zoning_label === 'M-1'
    );
    expect(m1Features).toHaveLength(1);
    expect(m1Features[0].properties.confidence).toBeLessThan(0.5);
    expect(m1Features[0].properties.human_confirmed).toBe(false);
    expect(m1Features[0].properties.notes).toContain('stacked/overlapping');
  });
});
