import {
  calibrateLegendSwatches,
  ciede2000,
  createLegendColorLut,
  parseCssOrHexColor,
  rgbToHex,
  rgbToLab
} from 'app/lib/color_calibration';
import { describe, expect, it } from 'vitest';

describe('color_calibration', () => {
  it('parses hex and CSS rgb strings and converts back to hex', () => {
    expect(parseCssOrHexColor('#f4a460')).toEqual({ r: 244, g: 164, b: 96 });
    expect(parseCssOrHexColor('#abc')).toEqual({ r: 170, g: 187, b: 204 });
    expect(parseCssOrHexColor('rgb(12, 34, 56)')).toEqual({
      r: 12,
      g: 34,
      b: 56
    });
    expect(rgbToHex({ r: 244, g: 164, b: 96 })).toBe('#f4a460');
  });

  it('computes accurate CIEDE2000 distances including across red 0/360 hue wrap-around', () => {
    // Classic Sharma-Wu-Dalal (2005) test pair #1:
    // (50.0000, 2.6772, -79.7751) vs (50.0000, 0.0000, -82.7485) => 2.0425
    const d1 = ciede2000(
      { l: 50.0, a: 2.6772, b: -79.7751 },
      { l: 50.0, a: 0.0, b: -82.7485 }
    );
    expect(d1).toBeCloseTo(2.0425, 3);

    // Red slightly above 0 deg (#ff1408) vs slightly below 360 deg (#ff0820)
    const warmRed = rgbToLab({ r: 255, g: 20, b: 8 });
    const coolRed = rgbToLab({ r: 255, g: 8, b: 32 });
    expect(ciede2000(warmRed, coolRed)).toBeLessThan(8);
  });

  it('calibrates LLM-guessed hex codes to exact swatch pixels via swatch_box and patch discovery', () => {
    const width = 100;
    const height = 100;
    const data = new Uint8ClampedArray(width * height * 4).fill(255); // white paper

    // Paint swatch 1 at y:[10..30], x:[10..30] with exact pastel yellow #f7eeb5 (247, 238, 181)
    // and black border at outer 1px
    for (let y = 10; y < 30; y++) {
      for (let x = 10; x < 30; x++) {
        const idx = (y * width + x) * 4;
        const isBorder = y === 10 || y === 29 || x === 10 || x === 29;
        data[idx] = isBorder ? 0 : 247;
        data[idx + 1] = isBorder ? 0 : 238;
        data[idx + 2] = isBorder ? 0 : 181;
        data[idx + 3] = 255;
      }
    }

    // Paint swatch 2 at y:[50..75], x:[10..35] with exact rose-red #d84356 (216, 67, 86), no swatch_box
    for (let y = 50; y < 75; y++) {
      for (let x = 10; x < 35; x++) {
        const idx = (y * width + x) * 4;
        data[idx] = 216;
        data[idx + 1] = 67;
        data[idx + 2] = 86;
        data[idx + 3] = 255;
      }
    }

    const uncalibrated = {
      boundary_line: '#000000',
      zones: [
        {
          code: 'R-1',
          description: 'Single Family',
          color: '#ffffcc', // imprecise LLM guess
          swatch_box: [100, 100, 300, 300] as [number, number, number, number]
        },
        {
          code: 'C-2',
          description: 'General Commercial',
          color: '#cc3344' // imprecise LLM guess without swatch_box
        }
      ]
    };

    const calibrated = calibrateLegendSwatches(
      { width, height, data },
      uncalibrated
    );

    expect(calibrated.zones[0].color).toBe('#f7eeb5');
    expect(calibrated.zones[1].color).toBe('#d84356');
  });

  it('classifies pastel, red-wrapped, and ink/paper pixels accurately via LUT', () => {
    const lut = createLegendColorLut(
      [
        { code: 'R-1', description: 'Residential', color: '#f7eeb5' },
        { code: 'C-1', description: 'Commercial', color: '#ff0a1e' },
        { code: 'M-1', description: 'Industrial', color: '#b8c4cc' }
      ],
      '#000000'
    );

    // Slight anti-aliased shift of #ff0a1e across hue wrap (#fc1205) still matches C-1
    const redMatch = lut.classifyPixel(252, 18, 5);
    expect(redMatch.zoneIndex).toBe(1);
    expect(redMatch.confidence).toBeGreaterThan(0.5);

    // Pastel yellow matches R-1 and not blank white paper
    const pastelMatch = lut.classifyPixel(246, 237, 182);
    expect(pastelMatch.zoneIndex).toBe(0);

    // Black text / parcel border is flagged as dark ink, not Industrial gray
    const inkCheck = lut.classifyPixel(15, 15, 15);
    expect(inkCheck.isDarkInk).toBe(true);
    expect(inkCheck.zoneIndex).toBe(-1);

    // Pure white paper background returns -1 and isPaper = true
    const paperCheck = lut.classifyPixel(255, 255, 255);
    expect(paperCheck.zoneIndex).toBe(-1);
    expect(paperCheck.isPaper).toBe(true);
  });

  it('detects hollow outline-only overlay swatches instead of calibrating them to white paper', () => {
    const width = 100;
    const height = 100;
    const data = new Uint8ClampedArray(width * height * 4).fill(255); // white paper

    // Draw a hollow purple (#8500a8) outline swatch at y:[10..30], x:[10..50] with 2px border and white interior (like GAOD)
    for (let y = 10; y < 30; y++) {
      for (let x = 10; x < 50; x++) {
        const isBorder = y < 12 || y >= 28 || x < 12 || x >= 48;
        if (!isBorder) continue;
        const idx = (y * width + x) * 4;
        data[idx] = 0x85;
        data[idx + 1] = 0x00;
        data[idx + 2] = 0xa8;
        data[idx + 3] = 255;
      }
    }

    // Draw a solid RS-2 orange (#ffd37e) swatch at y:[50..70], x:[10..50]
    for (let y = 50; y < 70; y++) {
      for (let x = 10; x < 50; x++) {
        const idx = (y * width + x) * 4;
        data[idx] = 0xff;
        data[idx + 1] = 0xd3;
        data[idx + 2] = 0x7e;
        data[idx + 3] = 255;
      }
    }

    const calibrated = calibrateLegendSwatches(
      { width, height, data },
      {
        boundary_line: '#000000',
        zones: [
          {
            code: 'GAOD',
            description: 'Grandview Avenue Overlay District',
            color: '#ffffff',
            swatch_box: [100, 100, 300, 500]
          },
          {
            code: 'RS-2',
            description: 'Residential Single',
            color: '#ffcc77',
            swatch_box: [500, 100, 700, 500]
          }
        ]
      }
    );

    expect(calibrated.zones[0].symbol_type).toBe('outline');
    expect(calibrated.zones[0].color).toBe('#8500a8');
    expect(calibrated.zones[1].symbol_type).toBe('fill');
    expect(calibrated.zones[1].color).toBe('#ffd37e');

    // Even if a white or outline-only zone is passed into createLegendColorLut, white paper must NEVER match
    const lut = createLegendColorLut(
      [
        calibrated.zones[0],
        calibrated.zones[1],
        { code: 'BAD_WHITE', description: 'Accidental White', color: '#ffffff' }
      ],
      '#000000'
    );
    expect(lut.matchableZoneCount).toBe(1);
    expect(lut.classifyPixel(255, 255, 255).zoneIndex).toBe(-1);
    expect(lut.classifyPixel(255, 255, 255).isPaper).toBe(true);
    expect(lut.classifyPixel(0xff, 0xd3, 0x7e).zoneIndex).toBe(1);
  });

  it('rejects shifted swatch_box colors that disagree with LLM hue and recovers the true swatch via patch discovery', () => {
    const width = 100;
    const height = 100;
    const data = new Uint8ClampedArray(width * height * 4).fill(255);

    // Row 1 (y:10..30): pink C-1 (#ffbebe)
    for (let y = 10; y < 30; y++) {
      for (let x = 10; x < 40; x++) {
        const idx = (y * width + x) * 4;
        data[idx] = 0xff;
        data[idx + 1] = 0xbe;
        data[idx + 2] = 0xbe;
        data[idx + 3] = 255;
      }
    }
    // Row 2 (y:40..60): light blue C-2 (#bee8ff)
    for (let y = 40; y < 60; y++) {
      for (let x = 10; x < 40; x++) {
        const idx = (y * width + x) * 4;
        data[idx] = 0xbe;
        data[idx + 1] = 0xe8;
        data[idx + 2] = 0xff;
        data[idx + 3] = 255;
      }
    }

    const calibrated = calibrateLegendSwatches(
      { width, height, data },
      {
        boundary_line: '#000000',
        zones: [
          {
            code: 'C-1',
            description: 'Limited Commercial',
            color: '#ffcccc',
            // Shifted swatch_box accidentally pointing at Row 2 (blue) instead of Row 1 (pink)!
            swatch_box: [400, 100, 600, 400]
          },
          {
            code: 'C-2',
            description: 'Neighborhood Commercial',
            color: '#c0e8ff',
            swatch_box: [400, 100, 600, 400]
          }
        ]
      }
    );

    expect(calibrated.zones[0].color).toBe('#ffbebe');
    expect(calibrated.zones[1].color).toBe('#bee8ff');
  });

  it('prevents anti-aliased background grays, table headers, and adjacent non-zoning cities from matching legend zones', () => {
    const gvhZones = [
      {
        code: 'C-1',
        description: 'Limited Commercial',
        color: '#ffbebe',
        calibration_source: 'vector' as const
      },
      {
        code: 'C-2',
        description: 'Neighborhood Commercial',
        color: '#bee8ff',
        calibration_source: 'vector' as const
      },
      {
        code: 'M-1',
        description: 'Light Industrial',
        color: '#e600a9',
        calibration_source: 'vector' as const
      },
      {
        code: 'P',
        description: 'Parkland',
        color: '#4ce600',
        calibration_source: 'vector' as const
      },
      {
        code: 'PCD',
        description: 'Planned Community District',
        color: '#cccccc',
        calibration_source: 'vector' as const
      },
      {
        code: 'RPU',
        description: 'Residential Planned Unit Development',
        color: '#9c9c9c',
        calibration_source: 'vector' as const
      },
      {
        code: 'RS-1',
        description: 'Residential Single',
        color: '#ffffbe',
        calibration_source: 'vector' as const
      },
      {
        code: 'RS-2',
        description: 'Residential Single',
        color: '#ffd37e',
        calibration_source: 'vector' as const
      }
    ];

    const rasterLut = createLegendColorLut(gvhZones, '#000000', {
      mode: 'raster'
    });
    // Near-white anti-aliased gray (#f4f4f4) & light AA gray (#e8e8e8) must NOT match PCD
    expect(rasterLut.classifyPixel(244, 244, 244).zoneIndex).toBe(-1);
    expect(rasterLut.classifyPixel(232, 232, 232).zoneIndex).toBe(-1);
    // Dark gray stroke (#6e6e6e) must NOT match RPU
    expect(rasterLut.classifyPixel(0x6e, 0x6e, 0x6e).zoneIndex).toBe(-1);
    // Adjacent municipality Marble Cliff teal (#7bf4c7) must NOT match Parkland (P)
    expect(rasterLut.classifyPixel(0x7b, 0xf4, 0xc7).zoneIndex).toBe(-1);
    // Uncaptured bright yellow GCMXD (#fefe02) must NOT match RS-1 (#ffffbe)
    expect(rasterLut.classifyPixel(0xfe, 0xfe, 0x02).zoneIndex).toBe(-1);
    // Hollow GAOD purple stroke (#8500a8) must NOT match M-1 (#e600a9)
    expect(rasterLut.classifyPixel(0x85, 0x00, 0xa8).zoneIndex).toBe(-1);
    // Real PCD & RPU & RS-1 fills match cleanly
    expect(rasterLut.classifyPixel(0xcc, 0xcc, 0xcc).zoneIndex).toBe(4);
    expect(rasterLut.classifyPixel(0x9c, 0x9c, 0x9c).zoneIndex).toBe(5);
    expect(rasterLut.classifyPixel(0xff, 0xff, 0xbe).zoneIndex).toBe(6);

    // In vector mode with vector-calibrated swatches, #c0c0c0 table header must NOT match PCD (#cccccc)
    const vectorLut = createLegendColorLut(gvhZones, '#000000', {
      mode: 'vector'
    });
    expect(vectorLut.classifyExact({ r: 0xc0, g: 0xc0, b: 0xc0 })).toBeNull();
    expect(
      vectorLut.classifyExact({ r: 0xcc, g: 0xcc, b: 0xcc })?.zoneIndex
    ).toBe(4);
  });
});
