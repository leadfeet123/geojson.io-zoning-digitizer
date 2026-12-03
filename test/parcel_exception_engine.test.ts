import {
  applyDefaultZoneGeometrySources,
  classifyHighDensityZone,
  resolveZoneGeometrySource,
  runHighDensityAnomalyPostPass,
  shouldDefaultZoneToPdfOutline,
  type ClassifiedParcelItem,
  type PdfZoneGeometry
} from 'app/lib/parcel_exception_engine';
import polygonClipping from 'polygon-clipping';
import { describe, expect, it } from 'vitest';

type Pair = [number, number];
type Ring = Pair[];
type PolyCoords = Ring[];

function makeRectRing(x0: number, y0: number, x1: number, y1: number): Ring {
  return [
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
    [x0, y0]
  ];
}

function makePdfZone(
  zoneIndex: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  confidence = 0.95
): PdfZoneGeometry {
  return {
    zoneIndex,
    pdfPoly: [makeRectRing(x0, y0, x1, y1)],
    pdfBbox: [x0, y0, x1, y1],
    pdfArea: (x1 - x0) * (y1 - y0),
    confidence
  };
}

function makeParcel(
  id: number,
  zoneIndex: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  confidence = 0.95
): ClassifiedParcelItem {
  const ring = makeRectRing(x0, y0, x1, y1);
  return {
    id,
    zoneIndex,
    confidence,
    mapMultiPoly: [[ring]],
    pdfMultiPoly: [[ring]],
    pdfBbox: [x0, y0, x1, y1],
    pdfArea: (x1 - x0) * (y1 - y0)
  };
}

function multiPolyArea(multi: PolyCoords[]): number {
  let total = 0;
  for (const poly of multi) {
    if (poly.length === 0) continue;
    total += Math.abs(signedRingArea(poly[0]));
    for (let h = 1; h < poly.length; h++) {
      total -= Math.abs(signedRingArea(poly[h]));
    }
  }
  return Math.max(0, total);
}

function signedRingArea(ring: Ring): number {
  let sum = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    sum += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  }
  return sum / 2;
}

describe('parcel_exception_engine', () => {
  describe('Option 3: high-density zone defaults and per-zone overrides', () => {
    it('defaults apartment, condo, high-rise, and multi-family zones to pdf_outline while keeping normal districts on parcel', () => {
      // Grandview Heights legend districts
      expect(
        shouldDefaultZoneToPdfOutline({
          code: 'RA',
          description: 'Residential Apartment',
          symbol_type: 'fill'
        })
      ).toBe(true);
      expect(
        classifyHighDensityZone({
          code: 'RA',
          description: 'Residential Apartment',
          symbol_type: 'fill'
        }).reason
      ).toContain('apartment');

      const normalGvhZones = [
        { code: 'RS-1', description: 'Residential Single' },
        { code: 'RS-2', description: 'Residential Single' },
        { code: 'RD', description: 'Residential Double' },
        { code: 'C-1', description: 'Limited Commercial' },
        { code: 'C-2', description: 'Neighborhood Commercial' },
        { code: 'M-1', description: 'Light Industrial' },
        { code: 'P', description: 'Parkland' },
        { code: 'PCD', description: 'Planned Community District' },
        { code: 'RPU', description: 'Residential Planned Unit Development' },
        { code: 'PUD', description: 'Planned Urban Development' },
        {
          code: 'GAOD',
          description: 'Grandview Avenue Overlay District',
          symbol_type: 'outline' as const
        }
      ];
      for (const zone of normalGvhZones) {
        expect(shouldDefaultZoneToPdfOutline(zone)).toBe(false);
      }

      // Common US/Ohio high-density codes & descriptions
      const highDensityZones = [
        { code: 'AR-1', description: 'Apartment Residential' },
        { code: 'AR-3', description: '' },
        { code: 'ARLD', description: '' },
        { code: 'APT', description: '' },
        { code: 'MF-2', description: 'Multi-Family Residential' },
        { code: 'RM-2', description: 'Residential Multi-Family' },
        { code: 'HR-1', description: 'High-Rise Residential' },
        { code: 'HDR', description: 'High Density Residential' },
        { code: 'R-4', description: 'Residential District' },
        { code: 'R-12', description: '' },
        { code: 'CD', description: 'Condominium District' },
        { code: 'TH-1', description: 'Townhome Residential' }
      ];
      for (const zone of highDensityZones) {
        expect(shouldDefaultZoneToPdfOutline(zone)).toBe(true);
      }
    });

    it('guards against false positives like Rural Agricultural (RA) or Historic Residential (HR)', () => {
      expect(
        shouldDefaultZoneToPdfOutline({
          code: 'RA',
          description: 'Rural Agricultural'
        })
      ).toBe(false);
      expect(
        shouldDefaultZoneToPdfOutline({
          code: 'HR',
          description: 'Historic Residential'
        })
      ).toBe(false);
      expect(
        shouldDefaultZoneToPdfOutline({
          code: 'R-1',
          description: 'Single-Family Residential'
        })
      ).toBe(false);
      expect(
        shouldDefaultZoneToPdfOutline({
          code: 'R-2',
          description: 'Two-Family Residential'
        })
      ).toBe(false);
    });

    it('honors explicit user overrides and applies defaults without clobbering manual choices', () => {
      expect(
        resolveZoneGeometrySource({
          code: 'RA',
          description: 'Residential Apartment',
          color: '#a87000'
        })
      ).toBe('pdf_outline');

      // User explicitly switches RA back to parcel mode
      expect(
        resolveZoneGeometrySource({
          code: 'RA',
          description: 'Residential Apartment',
          color: '#a87000',
          geometry_source: 'parcel'
        })
      ).toBe('parcel');

      // User explicitly switches M-1 to pdf_outline
      expect(
        resolveZoneGeometrySource({
          code: 'M-1',
          description: 'Light Industrial',
          color: '#e600a9',
          geometry_source: 'pdf_outline'
        })
      ).toBe('pdf_outline');

      const defaulted = applyDefaultZoneGeometrySources({
        boundary_line: '#000000',
        zones: [
          {
            code: 'RA',
            description: 'Residential Apartment',
            color: '#a87000',
            symbol_type: 'fill'
          },
          {
            code: 'RS-2',
            description: 'Residential Single',
            color: '#ffd37e',
            symbol_type: 'fill'
          },
          {
            code: 'M-1',
            description: 'Light Industrial',
            color: '#e600a9',
            symbol_type: 'fill',
            geometry_source: 'pdf_outline'
          },
          {
            code: 'GAOD',
            description: 'Overlay',
            color: '#8500a8',
            symbol_type: 'outline'
          }
        ]
      });

      expect(defaulted.zones[0].geometry_source).toBe('pdf_outline');
      expect(defaulted.zones[1].geometry_source).toBe('parcel');
      expect(defaulted.zones[2].geometry_source).toBe('pdf_outline');
      expect(defaulted.zones[3].geometry_source).toBeUndefined();
    });
  });

  describe('Option 2: high-density anomaly post-pass', () => {
    it('leaves normal tightly tiled single-family/commercial parcels completely untouched', () => {
      const pdfZone = makePdfZone(0, 0, 0, 100, 50);
      const parcels = [
        makeParcel(0, 0, 0, 0, 25, 50),
        makeParcel(1, 0, 25, 0, 50, 50),
        makeParcel(2, 0, 50, 0, 75, 50),
        makeParcel(3, 0, 75, 0, 100, 50)
      ];

      const result = runHighDensityAnomalyPostPass(parcels, [pdfZone], {
        metersPerPdfUnit: 1
      });

      expect(result.retainedParcelIds).toEqual(new Set([0, 1, 2, 3]));
      expect(result.replacedParcelIds.size).toBe(0);
      expect(result.fallbackPolygons).toHaveLength(0);
      expect(result.stackedClusterCount).toBe(0);
      expect(result.footprintIslandCount).toBe(0);
      expect(result.uncoveredGapCount).toBe(0);
    });

    it('replaces stacked condo-unit parcels inside a standalone lot with the full PDF lot outline', () => {
      // 100x100m apartment/condo lot with 8 stacked 25x20m condo unit footprints floating in the center
      const condoLot = makePdfZone(0, 0, 0, 100, 100);
      const adjacentNormalZone = makePdfZone(1, 120, 0, 160, 40);
      const parcels: ClassifiedParcelItem[] = [
        makeParcel(100, 1, 120, 0, 160, 40) // Normal adjacent parcel
      ];
      for (let i = 0; i < 8; i++) {
        parcels.push(makeParcel(i, 0, 35, 40, 60, 60));
      }

      const result = runHighDensityAnomalyPostPass(
        parcels,
        [condoLot, adjacentNormalZone],
        { metersPerPdfUnit: 1 }
      );

      expect(result.retainedParcelIds).toEqual(new Set([100]));
      expect(result.replacedParcelIds.size).toBe(8);
      expect(result.stackedClusterCount).toBe(1);
      expect(result.fallbackPolygons).toHaveLength(1);
      expect(result.fallbackPolygons[0]).toMatchObject({
        zoneIndex: 0,
        reason: 'stacked_parcels',
        replacedParcelCount: 8
      });
      expect(result.fallbackPolygons[0].pdfArea).toBeCloseTo(10_000, 2);
      expect(result.fallbackPolygons[0].confidence).toBeLessThan(0.5);
      expect(result.fallbackPolygons[0].notes).toContain('stacked/overlapping');
    });

    it('in a mixed superblock, keeps all normal parcels untouched and replaces only the stacked condo section with a non-overlapping PDF remainder', () => {
      // 200x100m M-1 superblock: left half [0..100] has 2 normal industrial parcels;
      // right half [100..200] is a redeveloped condo complex with 6 stacked building footprints + white common area
      const superblock = makePdfZone(0, 0, 0, 200, 100);
      const normalA = makeParcel(0, 0, 0, 0, 100, 50);
      const normalB = makeParcel(1, 0, 0, 50, 100, 100);
      const stackedCondos = Array.from({ length: 6 }, (_, i) =>
        makeParcel(10 + i, 0, 130, 30, 170, 70)
      );

      const result = runHighDensityAnomalyPostPass(
        [normalA, normalB, ...stackedCondos],
        [superblock],
        { metersPerPdfUnit: 1 }
      );

      // Both normal industrial parcels remain 100% untouched!
      expect(result.retainedParcelIds).toEqual(new Set([0, 1]));
      expect(result.replacedParcelIds).toEqual(
        new Set([10, 11, 12, 13, 14, 15])
      );
      expect(result.fallbackPolygons).toHaveLength(1);
      expect(result.fallbackPolygons[0].pdfArea).toBeCloseTo(10_000, 2); // Exact [100..200] x [0..100] remainder!

      // Mathematically verify zero overlap between fallback polygon and both retained normal parcels
      const overlapA = polygonClipping.intersection(
        [result.fallbackPolygons[0].pdfPoly],
        normalA.pdfMultiPoly
      ) as PolyCoords[];
      const overlapB = polygonClipping.intersection(
        [result.fallbackPolygons[0].pdfPoly],
        normalB.pdfMultiPoly
      ) as PolyCoords[];
      expect(multiPolyArea(overlapA)).toBeCloseTo(0, 6);
      expect(multiPolyArea(overlapB)).toBeCloseTo(0, 6);
    });

    it('replaces a single non-stacked building-footprint island surrounded by un-parceled common grounds without flagging normal inset lots', () => {
      // Lot 1: 100x100m lot with a single 25x20m (5%) tower footprint floating inside common grounds
      const towerLot = makePdfZone(0, 0, 0, 100, 100);
      const towerFootprint = makeParcel(0, 0, 35, 40, 60, 60);

      // Lot 2: 100x100m zone with a normal 80x80m (64%) inset parcel — must NOT be flagged!
      const normalInsetZone = makePdfZone(1, 200, 0, 300, 100);
      const normalInsetParcel = makeParcel(1, 1, 210, 10, 290, 90);

      const result = runHighDensityAnomalyPostPass(
        [towerFootprint, normalInsetParcel],
        [towerLot, normalInsetZone],
        { metersPerPdfUnit: 1 }
      );

      expect(result.retainedParcelIds).toEqual(new Set([1]));
      expect(result.replacedParcelIds).toEqual(new Set([0]));
      expect(result.footprintIslandCount).toBe(1);
      expect(result.fallbackPolygons).toHaveLength(1);
      expect(result.fallbackPolygons[0]).toMatchObject({
        zoneIndex: 0,
        reason: 'footprint_island',
        replacedParcelCount: 1
      });
      expect(result.fallbackPolygons[0].pdfArea).toBeCloseTo(10_000, 2);
    });

    it('fills an enclosed interior building cutout without falsely filling cross-streets or un-parceled outer regions', () => {
      // Block 1: 100x100m block tiled by 4 surrounding parcels leaving a 30x30m (900 m²) enclosed interior cutout [35..65, 35..65]
      const blockWithCutout = makePdfZone(0, 0, 0, 100, 100);
      const surroundingParcels = [
        makeParcel(0, 0, 0, 0, 100, 35), // Top strip
        makeParcel(1, 0, 0, 65, 100, 100), // Bottom strip
        makeParcel(2, 0, 0, 35, 35, 65), // Left flank
        makeParcel(3, 0, 65, 35, 100, 65) // Right flank
      ];

      // Block 2: 100x50m block split by a 20m-wide cross-street [40..60, 0..50] cutting all the way through
      const blockWithStreet = makePdfZone(1, 200, 0, 300, 50);
      const streetSides = [
        makeParcel(10, 1, 200, 0, 240, 50),
        makeParcel(11, 1, 260, 0, 300, 50)
      ];

      // Block 3: completely un-parceled adjacent zone outside partial parcel coverage
      const unparceledOuterZone = makePdfZone(1, 400, 0, 500, 50);

      const result = runHighDensityAnomalyPostPass(
        [...surroundingParcels, ...streetSides],
        [blockWithCutout, blockWithStreet, unparceledOuterZone],
        { metersPerPdfUnit: 1 }
      );

      // All 6 normal parcels are retained untouched
      expect(result.retainedParcelIds).toEqual(new Set([0, 1, 2, 3, 10, 11]));
      expect(result.replacedParcelIds.size).toBe(0);
      // Only the enclosed interior building cutout [35..65, 35..65] (900 m²) is filled!
      expect(result.uncoveredGapCount).toBe(1);
      expect(result.fallbackPolygons).toHaveLength(1);
      expect(result.fallbackPolygons[0]).toMatchObject({
        zoneIndex: 0,
        reason: 'uncovered_gap',
        replacedParcelCount: 0
      });
      expect(result.fallbackPolygons[0].pdfArea).toBeCloseTo(900, 2);
      expect(result.fallbackPolygons[0].confidence).toBeLessThan(0.5);
    });

    it('never deletes stacked parcels when no PDF reference polygon covers them', () => {
      const stackedA = makeParcel(0, 0, 10, 10, 40, 40);
      const stackedB = makeParcel(1, 0, 10, 10, 40, 40);

      const result = runHighDensityAnomalyPostPass([stackedA, stackedB], [], {
        metersPerPdfUnit: 1
      });

      expect(result.retainedParcelIds).toEqual(new Set([0, 1]));
      expect(result.replacedParcelIds.size).toBe(0);
      expect(result.fallbackPolygons).toHaveLength(0);
    });
  });
});
