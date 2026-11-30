import type { LegendItem, LegendResult } from 'app/lib/ocr_adapter';

/** 8-bit sRGB color tuple with channels in [0, 255]. */
export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

/** CIE L*a*b* color under D65 standard illuminant. */
export interface LabColor {
  l: number;
  a: number;
  b: number;
}

/** Minimal RGBA pixel buffer compatible with browser ImageData. */
export interface RgbaImageLike {
  width: number;
  height: number;
  data: Uint8ClampedArray | Uint8Array;
}

/** Vector swatch geometry and exact PDF color discovered inside a cropped legend region. */
export interface VectorLegendSwatch {
  /** Normalized [ymin, xmin, ymax, xmax] (0-1000) bounds within the legend crop. */
  box: [number, number, number, number];
  /** Exact PDF fill or stroke RGB color. */
  rgb: RgbColor;
  /** Whether the vector swatch is a solid area fill or a hollow stroked outline. */
  symbolType: 'fill' | 'outline';
}

/** Optional inputs enhancing legend swatch calibration with vector PDF metadata. */
export interface CalibrateLegendOptions {
  /** Exact vector swatches extracted from the PDF operator list within the legend crop. */
  vectorSwatches?: ReadonlyArray<VectorLegendSwatch>;
}

/** Configuration options for building a perceptual CIEDE2000 legend classifier LUT. */
export interface LegendColorLutOptions {
  /** Maximum CIEDE2000 color distance for chromatic fills (default 14 raster, 10 vector). */
  maxDeltaE?: number;
  /** Maximum CIEDE2000 color distance for neutral gray fills (default min(maxDeltaE, 7.0)). */
  maxNeutralDeltaE?: number;
  /** Reference page paper background color (default pure white #ffffff). */
  paperRgb?: RgbColor;
  /** Matching mode affecting default tolerances when swatches are vector-calibrated. */
  mode?: 'raster' | 'vector';
}

/** Result of matching an RGB color against calibrated zoning legend swatches. */
export interface LegendColorMatch {
  zoneIndex: number;
  deltaE: number;
  secondBestDeltaE: number;
  confidence: number;
}

/** Precomputed 64x64x64 CIEDE2000 lookup table and exact matcher for legend colors. */
export interface LegendColorLut {
  readonly zoneCount: number;
  readonly matchableZoneCount: number;
  /** Fast 6-bit-per-channel LUT classification for multi-megapixel raster scans. */
  classifyPixel(
    r: number,
    g: number,
    b: number
  ): {
    zoneIndex: number;
    confidence: number;
    isDarkInk: boolean;
    isPaper: boolean;
    isNeutralZone: boolean;
  };
  /** Exact floating-point CIEDE2000 match for vector PDF fill colors. */
  classifyExact(rgb: RgbColor): LegendColorMatch | null;
}

const DEFAULT_RASTER_MAX_DELTA_E = 14;
const DEFAULT_VECTOR_MAX_DELTA_E = 10;
const DEFAULT_NEUTRAL_MAX_DELTA_E = 7.0;
const VECTOR_CALIBRATED_MAX_DELTA_E = 3.5;
const VECTOR_CALIBRATED_NEUTRAL_MAX_DELTA_E = 2.2;
const DEFAULT_PAPER_RGB: RgbColor = { r: 255, g: 255, b: 255 };
const LUT_BITS = 6;
const LUT_SIDE = 1 << LUT_BITS; // 64
const LUT_SIZE = LUT_SIDE * LUT_SIDE * LUT_SIDE; // 262,144
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const POW_25_7 = Math.pow(25, 7);

/**
 * Parses a hex (#RGB, #RRGGBB) or CSS rgb()/rgba() string into 8-bit sRGB.
 */
export function parseCssOrHexColor(input: string): RgbColor | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();

  const hex6 = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(trimmed);
  if (hex6) {
    return {
      r: parseInt(hex6[1], 16),
      g: parseInt(hex6[2], 16),
      b: parseInt(hex6[3], 16)
    };
  }

  const hex3 = /^#?([a-f\d])([a-f\d])([a-f\d])$/i.exec(trimmed);
  if (hex3) {
    return {
      r: parseInt(hex3[1] + hex3[1], 16),
      g: parseInt(hex3[2] + hex3[2], 16),
      b: parseInt(hex3[3] + hex3[3], 16)
    };
  }

  const rgbMatch =
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*[\d.]+)?\s*\)$/i.exec(
      trimmed
    );
  if (rgbMatch) {
    return {
      r: clampByte(Number(rgbMatch[1])),
      g: clampByte(Number(rgbMatch[2])),
      b: clampByte(Number(rgbMatch[3]))
    };
  }

  return null;
}

/**
 * Formats an 8-bit sRGB color as a lowercase #rrggbb hex string.
 */
export function rgbToHex(rgb: RgbColor): string {
  const to2 = (v: number) => clampByte(v).toString(16).padStart(2, '0');
  return `#${to2(rgb.r)}${to2(rgb.g)}${to2(rgb.b)}`;
}

/**
 * Converts an 8-bit sRGB color into CIE L*a*b* (D65 reference white).
 */
export function rgbToLab(rgb: RgbColor): LabColor {
  const rl = srgbChannelToLinear(rgb.r / 255);
  const gl = srgbChannelToLinear(rgb.g / 255);
  const bl = srgbChannelToLinear(rgb.b / 255);

  // sRGB -> XYZ (D65), normalized by D65 white (Xn=0.95047, Yn=1.0, Zn=1.08883)
  const x = (0.4124564 * rl + 0.3575761 * gl + 0.1804375 * bl) / 0.95047;
  const y = 0.2126729 * rl + 0.7151522 * gl + 0.072175 * bl;
  const z = (0.0193339 * rl + 0.119192 * gl + 0.9503041 * bl) / 1.08883;

  const fx = labForwardTransform(x);
  const fy = labForwardTransform(y);
  const fz = labForwardTransform(z);

  return {
    l: 116 * fy - 16,
    a: 500 * (fx - fy),
    b: 200 * (fy - fz)
  };
}

/**
 * Computes the perceptual CIEDE2000 (Delta E 2000) color difference between two CIE L*a*b* colors.
 */
export function ciede2000(lab1: LabColor, lab2: LabColor): number {
  const l1 = lab1.l;
  const a1 = lab1.a;
  const b1 = lab1.b;
  const l2 = lab2.l;
  const a2 = lab2.a;
  const b2 = lab2.b;

  const c1 = Math.hypot(a1, b1);
  const c2 = Math.hypot(a2, b2);
  const meanC = (c1 + c2) / 2;
  const meanC7 = Math.pow(meanC, 7);
  const g = 0.5 * (1 - Math.sqrt(meanC7 / (meanC7 + POW_25_7)));

  const a1Prime = (1 + g) * a1;
  const a2Prime = (1 + g) * a2;
  const c1Prime = Math.hypot(a1Prime, b1);
  const c2Prime = Math.hypot(a2Prime, b2);

  const h1Prime = computeHuePrimeDegrees(a1Prime, b1, c1Prime);
  const h2Prime = computeHuePrimeDegrees(a2Prime, b2, c2Prime);

  const deltaLPrime = l2 - l1;
  const deltaCPrime = c2Prime - c1Prime;

  let deltahPrime = 0;
  if (c1Prime * c2Prime !== 0) {
    const diff = h2Prime - h1Prime;
    if (Math.abs(diff) <= 180) {
      deltahPrime = diff;
    } else if (diff > 180) {
      deltahPrime = diff - 360;
    } else {
      deltahPrime = diff + 360;
    }
  }

  const deltaHPrime =
    2 * Math.sqrt(c1Prime * c2Prime) * Math.sin((deltahPrime * DEG_TO_RAD) / 2);

  const meanLPrime = (l1 + l2) / 2;
  const meanCPrime = (c1Prime + c2Prime) / 2;

  let meanhPrime = h1Prime + h2Prime;
  if (c1Prime * c2Prime !== 0) {
    if (Math.abs(h1Prime - h2Prime) <= 180) {
      meanhPrime = (h1Prime + h2Prime) / 2;
    } else if (h1Prime + h2Prime < 360) {
      meanhPrime = (h1Prime + h2Prime + 360) / 2;
    } else {
      meanhPrime = (h1Prime + h2Prime - 360) / 2;
    }
  }

  const t =
    1 -
    0.17 * Math.cos((meanhPrime - 30) * DEG_TO_RAD) +
    0.24 * Math.cos(2 * meanhPrime * DEG_TO_RAD) +
    0.32 * Math.cos((3 * meanhPrime + 6) * DEG_TO_RAD) -
    0.2 * Math.cos((4 * meanhPrime - 63) * DEG_TO_RAD);

  const deltaTheta = 30 * Math.exp(-Math.pow((meanhPrime - 275) / 25, 2));
  const meanCPrime7 = Math.pow(meanCPrime, 7);
  const rc = 2 * Math.sqrt(meanCPrime7 / (meanCPrime7 + POW_25_7));

  const lDiffSq = Math.pow(meanLPrime - 50, 2);
  const sl = 1 + (0.015 * lDiffSq) / Math.sqrt(20 + lDiffSq);
  const sc = 1 + 0.045 * meanCPrime;
  const sh = 1 + 0.015 * meanCPrime * t;
  const rt = -Math.sin(2 * deltaTheta * DEG_TO_RAD) * rc;

  const termL = deltaLPrime / sl;
  const termC = deltaCPrime / sc;
  const termH = deltaHPrime / sh;

  return Math.sqrt(
    Math.max(
      0,
      termL * termL + termC * termC + termH * termH + rt * termC * termH
    )
  );
}

/**
 * Returns true if an sRGB color is indistinguishable from blank white/off-white map paper.
 */
export function isNearPaperColor(
  rgb: RgbColor,
  paperLab: LabColor = rgbToLab(DEFAULT_PAPER_RGB)
): boolean {
  const lab = rgbToLab(rgb);
  const chroma = Math.hypot(lab.a, lab.b);
  if (lab.l > 95.5 && chroma < 3.5) {
    return true;
  }
  return ciede2000(lab, paperLab) < 4.5 && chroma < 4.5 && lab.l > 92;
}

/**
 * Returns true if a legend item represents a solid-fill zoning area suitable for fill color matching.
 * Hollow outlines (e.g., overlay district borders), linear symbols, and paper-white colors return false.
 */
export function isSolidFillLegendItem(zone: LegendItem): boolean {
  if (zone.symbol_type === 'outline' || zone.symbol_type === 'line') {
    return false;
  }
  const rgb = parseCssOrHexColor(zone.color);
  if (!rgb) return false;
  return !isNearPaperColor(rgb);
}

/**
 * Returns true when a pixel's 4-connected neighborhood is locally uniform (within `maxChannelDiff`),
 * rejecting anti-aliased text/border halo pixels that otherwise mimic gray or darker zoning fills.
 */
export function isPixelLocallyFlat(
  imageData: RgbaImageLike,
  x: number,
  y: number,
  maxChannelDiff = 20
): boolean {
  const { width, height, data } = imageData;
  if (x < 0 || y < 0 || x >= width || y >= height) return false;
  const centerOff = (y * width + x) * 4;
  if (data[centerOff + 3] < 96) return false;

  const cr = data[centerOff];
  const cg = data[centerOff + 1];
  const cb = data[centerOff + 2];

  let checkedNeighbors = 0;
  const offsets: ReadonlyArray<[number, number]> = [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1]
  ];

  for (const [dx, dy] of offsets) {
    const nx = x + dx;
    const ny = y + dy;
    if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
    const nOff = (ny * width + nx) * 4;
    if (data[nOff + 3] < 96) continue;
    checkedNeighbors++;
    if (
      Math.abs(cr - data[nOff]) > maxChannelDiff ||
      Math.abs(cg - data[nOff + 1]) > maxChannelDiff ||
      Math.abs(cb - data[nOff + 2]) > maxChannelDiff
    ) {
      return false;
    }
  }

  return checkedNeighbors > 0;
}

/**
 * Calibrates legend zone hex colors directly from PDF vector swatches (when available)
 * and rendered legend crop pixels so downstream matching uses exact PDF RGB values
 * while detecting hollow outline-only overlay symbols instead of calibrating them to white paper.
 */
export function calibrateLegendSwatches(
  imageData: RgbaImageLike,
  legend: LegendResult,
  options: CalibrateLegendOptions = {}
): LegendResult {
  if (legend.zones.length === 0) {
    return legend;
  }

  const hasValidImage =
    Boolean(imageData) &&
    imageData.width > 0 &&
    imageData.height > 0 &&
    imageData.data.length >= imageData.width * imageData.height * 4;

  const vectorSwatches = (options.vectorSwatches ?? []).map((sw) => ({
    ...sw,
    lab: rgbToLab(sw.rgb),
    cy: (sw.box[0] + sw.box[2]) / 2,
    cx: (sw.box[1] + sw.box[3]) / 2
  }));

  const calibratedZones: (LegendItem | null)[] = new Array(
    legend.zones.length
  ).fill(null);
  const usedVectorIndices = new Set<number>();

  // Stage 1: Exact vector PDF swatch matching (spatial + perceptual) when available
  if (vectorSwatches.length > 0) {
    // Pass 1A: High-confidence spatial match for rows with swatch_box
    for (let zi = 0; zi < legend.zones.length; zi++) {
      const zone = legend.zones[zi];
      if (!zone.swatch_box || zone.swatch_box.length !== 4) continue;

      const fallbackRgb = parseCssOrHexColor(zone.color);
      const fallbackLab = fallbackRgb ? rgbToLab(fallbackRgb) : null;
      const fallbackIsPaper = fallbackRgb
        ? isNearPaperColor(fallbackRgb)
        : true;
      const box = normalizeSwatchBox(zone.swatch_box);
      if (!box) continue;

      const zCy = (box[0] + box[2]) / 2;
      const zCx = (box[1] + box[3]) / 2;

      let bestFillIdx = -1;
      let bestFillScore = Infinity;
      let bestOutlineIdx = -1;
      let bestOutlineScore = Infinity;

      for (let si = 0; si < vectorSwatches.length; si++) {
        if (usedVectorIndices.has(si)) continue;
        const sw = vectorSwatches[si];
        const overlap = computeBoxOverlapFraction(box, sw.box);
        const centerDist = Math.hypot(zCx - sw.cx, zCy - sw.cy);
        if (overlap <= 0 && centerDist > 60) continue;

        const colorDist =
          fallbackLab && !fallbackIsPaper ? ciede2000(fallbackLab, sw.lab) : 0;

        if (sw.symbolType === 'fill') {
          // Reject shifted swatch_box that landed on a completely unrelated hue
          if (fallbackLab && !fallbackIsPaper && colorDist > 30) continue;
          const score =
            (1 - overlap) * 45 + centerDist * 0.4 + colorDist * 1.25;
          if (score < bestFillScore) {
            bestFillScore = score;
            bestFillIdx = si;
          }
        } else {
          if (
            fallbackLab &&
            !fallbackIsPaper &&
            zone.symbol_type !== 'outline' &&
            colorDist > 38
          ) {
            continue;
          }
          const score = (1 - overlap) * 45 + centerDist * 0.4 + colorDist * 0.9;
          if (score < bestOutlineScore) {
            bestOutlineScore = score;
            bestOutlineIdx = si;
          }
        }
      }

      if (bestFillIdx >= 0 && zone.symbol_type !== 'outline') {
        usedVectorIndices.add(bestFillIdx);
        calibratedZones[zi] = {
          ...zone,
          color: rgbToHex(vectorSwatches[bestFillIdx].rgb),
          symbol_type: zone.symbol_type ?? 'fill',
          calibration_source: 'vector'
        };
      } else if (bestOutlineIdx >= 0) {
        usedVectorIndices.add(bestOutlineIdx);
        calibratedZones[zi] = {
          ...zone,
          color: rgbToHex(vectorSwatches[bestOutlineIdx].rgb),
          symbol_type: 'outline',
          calibration_source: 'vector'
        };
      }
    }

    // Pass 1B: Global optimal color (+ optional spatial) assignment to remaining vector swatches
    const pairCandidates: {
      zi: number;
      si: number;
      score: number;
      symbolType: 'fill' | 'outline';
    }[] = [];

    for (let zi = 0; zi < legend.zones.length; zi++) {
      if (calibratedZones[zi]) continue;
      const zone = legend.zones[zi];
      const fallbackRgb = parseCssOrHexColor(zone.color);
      const fallbackLab = fallbackRgb ? rgbToLab(fallbackRgb) : null;
      if (!fallbackLab || (fallbackRgb && isNearPaperColor(fallbackRgb))) {
        continue;
      }

      const box =
        zone.swatch_box && zone.swatch_box.length === 4
          ? normalizeSwatchBox(zone.swatch_box)
          : null;
      const zCy = box ? (box[0] + box[2]) / 2 : null;
      const zCx = box ? (box[1] + box[3]) / 2 : null;

      for (let si = 0; si < vectorSwatches.length; si++) {
        if (usedVectorIndices.has(si)) continue;
        const sw = vectorSwatches[si];
        if (zone.symbol_type === 'outline' && sw.symbolType !== 'outline') {
          continue;
        }
        if (zone.symbol_type !== 'outline' && sw.symbolType === 'outline') {
          continue;
        }
        const colorDist = ciede2000(fallbackLab, sw.lab);
        if (colorDist > 26) continue;
        const spatialPenalty =
          zCy !== null && zCx !== null
            ? Math.min(18, Math.hypot(zCx - sw.cx, zCy - sw.cy) * 0.04)
            : 0;
        pairCandidates.push({
          zi,
          si,
          score: colorDist + spatialPenalty,
          symbolType: sw.symbolType
        });
      }
    }

    pairCandidates.sort((a, b) => a.score - b.score);
    for (const pair of pairCandidates) {
      if (calibratedZones[pair.zi] || usedVectorIndices.has(pair.si)) continue;
      usedVectorIndices.add(pair.si);
      const zone = legend.zones[pair.zi];
      calibratedZones[pair.zi] = {
        ...zone,
        color: rgbToHex(vectorSwatches[pair.si].rgb),
        symbol_type:
          pair.symbolType === 'outline'
            ? 'outline'
            : (zone.symbol_type ?? 'fill'),
        calibration_source: 'vector'
      };
    }

    // Pass 1C: Detect outline-only overlay entries that omitted both swatch_box and symbol_type
    const outlineCandidates: { zi: number; si: number; dist: number }[] = [];
    for (let zi = 0; zi < legend.zones.length; zi++) {
      if (calibratedZones[zi]) continue;
      const zone = legend.zones[zi];
      const fallbackRgb = parseCssOrHexColor(zone.color);
      const fallbackLab = fallbackRgb ? rgbToLab(fallbackRgb) : null;
      if (!fallbackLab || (fallbackRgb && isNearPaperColor(fallbackRgb))) {
        continue;
      }
      for (let si = 0; si < vectorSwatches.length; si++) {
        if (usedVectorIndices.has(si)) continue;
        const sw = vectorSwatches[si];
        if (sw.symbolType !== 'outline') continue;
        const dist = ciede2000(fallbackLab, sw.lab);
        if (dist <= 18) {
          outlineCandidates.push({ zi, si, dist });
        }
      }
    }
    outlineCandidates.sort((a, b) => a.dist - b.dist);
    for (const cand of outlineCandidates) {
      if (calibratedZones[cand.zi] || usedVectorIndices.has(cand.si)) continue;
      usedVectorIndices.add(cand.si);
      const zone = legend.zones[cand.zi];
      calibratedZones[cand.zi] = {
        ...zone,
        color: rgbToHex(vectorSwatches[cand.si].rgb),
        symbol_type: 'outline',
        calibration_source: 'vector'
      };
    }
  }

  // Stage 2: Pixel-level swatch_box inspection with hollow-outline & shifted-box detection
  if (hasValidImage) {
    for (let zi = 0; zi < legend.zones.length; zi++) {
      if (calibratedZones[zi]) continue;
      const zone = legend.zones[zi];
      if (!zone.swatch_box || zone.swatch_box.length !== 4) continue;

      const fallbackRgb = parseCssOrHexColor(zone.color);
      const fallbackLab = fallbackRgb ? rgbToLab(fallbackRgb) : null;
      const fallbackIsPaper = fallbackRgb
        ? isNearPaperColor(fallbackRgb)
        : true;

      const inspection = inspectSwatchBox(imageData, zone.swatch_box);
      if (!inspection) continue;

      if (inspection.kind === 'outline') {
        const outlineRgb = inspection.borderRgb ?? fallbackRgb;
        calibratedZones[zi] = {
          ...zone,
          color: outlineRgb ? rgbToHex(outlineRgb) : zone.color,
          symbol_type: 'outline',
          calibration_source: 'pixel'
        };
        continue;
      }

      if (inspection.kind === 'fill' && inspection.fillRgb) {
        if (zone.symbol_type === 'outline') {
          const borderRgb = inspection.borderRgb ?? fallbackRgb;
          calibratedZones[zi] = {
            ...zone,
            color: borderRgb ? rgbToHex(borderRgb) : zone.color,
            symbol_type: 'outline',
            calibration_source: 'pixel'
          };
          continue;
        }
        const sampledLab = rgbToLab(inspection.fillRgb);
        const agreementDeltaE =
          fallbackLab && !fallbackIsPaper
            ? ciede2000(fallbackLab, sampledLab)
            : 0;
        // Accept pixel swatch when consistent with LLM reading (reject shifted boxes on wrong rows)
        if (!fallbackLab || fallbackIsPaper || agreementDeltaE <= 28) {
          calibratedZones[zi] = {
            ...zone,
            color: rgbToHex(inspection.fillRgb),
            symbol_type: zone.symbol_type ?? 'fill',
            calibration_source: 'pixel'
          };
        }
      }
    }

    // Stage 3: Optimal global flat-patch matching for remaining uncalibrated rows
    const discoveredPatches = discoverUniformColorPatches(imageData);
    if (discoveredPatches.length > 0) {
      const usedPatchIndices = new Set<number>();
      const patchPairs: { zi: number; pi: number; score: number }[] = [];

      for (let zi = 0; zi < legend.zones.length; zi++) {
        if (calibratedZones[zi]) continue;
        const zone = legend.zones[zi];
        if (zone.symbol_type === 'outline' || zone.symbol_type === 'line') {
          continue;
        }
        const fallbackRgb = parseCssOrHexColor(zone.color);
        const fallbackLab = fallbackRgb ? rgbToLab(fallbackRgb) : null;
        if (!fallbackLab || (fallbackRgb && isNearPaperColor(fallbackRgb))) {
          continue;
        }

        const box =
          zone.swatch_box && zone.swatch_box.length === 4
            ? normalizeSwatchBox(zone.swatch_box)
            : null;
        const zCy = box ? (box[0] + box[2]) / 2 : null;
        const zCx = box ? (box[1] + box[3]) / 2 : null;

        for (let pi = 0; pi < discoveredPatches.length; pi++) {
          const patch = discoveredPatches[pi];
          const dist = ciede2000(fallbackLab, patch.lab);
          if (dist > 24) continue;
          const spatialPenalty =
            zCy !== null && zCx !== null
              ? Math.min(14, Math.hypot(zCx - patch.cx, zCy - patch.cy) * 0.03)
              : 0;
          patchPairs.push({ zi, pi, score: dist + spatialPenalty });
        }
      }

      patchPairs.sort((a, b) => a.score - b.score);
      for (const pair of patchPairs) {
        if (calibratedZones[pair.zi] || usedPatchIndices.has(pair.pi)) continue;
        usedPatchIndices.add(pair.pi);
        const zone = legend.zones[pair.zi];
        calibratedZones[pair.zi] = {
          ...zone,
          color: rgbToHex(discoveredPatches[pair.pi].rgb),
          symbol_type: zone.symbol_type ?? 'fill',
          calibration_source: 'pixel'
        };
      }
    }
  }

  const finalZones: LegendItem[] = legend.zones.map((zone, zi) => {
    const calibrated = calibratedZones[zi];
    if (calibrated) return calibrated;

    const fallbackRgb = parseCssOrHexColor(zone.color);
    if (!fallbackRgb) return zone;

    // Never leave an uncalibrated hollow/white overlay unmarked as a solid fill
    if (isNearPaperColor(fallbackRgb)) {
      return {
        ...zone,
        color: rgbToHex(fallbackRgb),
        symbol_type: zone.symbol_type ?? 'outline',
        calibration_source: zone.calibration_source ?? 'llm'
      };
    }

    return {
      ...zone,
      color: rgbToHex(fallbackRgb),
      calibration_source: zone.calibration_source ?? 'llm'
    };
  });

  return {
    ...legend,
    zones: finalZones
  };
}

/**
 * Builds a precomputed 64x64x64 RGB -> Legend Zone CIEDE2000 classifier LUT
 * and exact perceptual matcher for both raster and vector PDF extraction.
 */
export function createLegendColorLut(
  zones: ReadonlyArray<LegendItem>,
  boundaryHex?: string | null,
  optionsOrMaxDeltaE?: number | LegendColorLutOptions
): LegendColorLut {
  const opts: LegendColorLutOptions =
    typeof optionsOrMaxDeltaE === 'number'
      ? { maxDeltaE: optionsOrMaxDeltaE }
      : (optionsOrMaxDeltaE ?? {});

  const mode = opts.mode ?? 'raster';
  const explicitMaxDeltaE = opts.maxDeltaE;
  const defaultMaxDeltaE =
    explicitMaxDeltaE ??
    (mode === 'vector'
      ? DEFAULT_VECTOR_MAX_DELTA_E
      : DEFAULT_RASTER_MAX_DELTA_E);
  const paperRgb = opts.paperRgb ?? DEFAULT_PAPER_RGB;
  const paperLab = rgbToLab(paperRgb);

  const parsedZones = zones.map((zone) => {
    const rgb = parseCssOrHexColor(zone.color);
    const lab = rgb ? rgbToLab(rgb) : { l: 0, a: 0, b: 0 };
    const chroma = Math.hypot(lab.a, lab.b);
    const isNearWhite = rgb ? isNearPaperColor(rgb, paperLab) : true;
    const isOutlineOrLine =
      zone.symbol_type === 'outline' || zone.symbol_type === 'line';
    const matchable = Boolean(rgb) && !isOutlineOrLine && !isNearWhite;
    const isNeutralGray = chroma < 6.5;
    const isVectorCalibrated = zone.calibration_source === 'vector';

    // Tighter tolerance for neutral grays (avoids anti-aliased text/border bleed)
    // and for exact vector-calibrated swatches in vector extraction mode.
    let zoneMaxDeltaE = defaultMaxDeltaE;
    if (
      mode === 'vector' &&
      isVectorCalibrated &&
      explicitMaxDeltaE === undefined
    ) {
      zoneMaxDeltaE = isNeutralGray
        ? VECTOR_CALIBRATED_NEUTRAL_MAX_DELTA_E
        : VECTOR_CALIBRATED_MAX_DELTA_E;
    } else if (isNeutralGray) {
      const neutralCap =
        opts.maxNeutralDeltaE ??
        Math.min(defaultMaxDeltaE, DEFAULT_NEUTRAL_MAX_DELTA_E);
      zoneMaxDeltaE = Math.min(zoneMaxDeltaE, neutralCap);
    }

    return {
      rgb: rgb ?? { r: 0, g: 0, b: 0 },
      lab,
      chroma,
      matchable,
      isNeutralGray,
      isVeryDark: matchable && lab.l < 24 && chroma < 12,
      zoneMaxDeltaE
    };
  });

  const matchableZoneCount = parsedZones.filter((z) => z.matchable).length;
  const boundaryRgb = boundaryHex ? parseCssOrHexColor(boundaryHex) : null;
  const boundaryLab = boundaryRgb ? rgbToLab(boundaryRgb) : null;
  const hasDarkZone = parsedZones.some((z) => z.isVeryDark);

  const classifyExactWithMeta = (
    rgb: RgbColor
  ): {
    match: LegendColorMatch | null;
    isDarkInk: boolean;
    isPaper: boolean;
    isNeutralZone: boolean;
  } => {
    const lab = rgbToLab(rgb);
    const chroma = Math.hypot(lab.a, lab.b);
    const dToPaper = ciede2000(lab, paperLab);

    // Blank paper rejection is ALWAYS enforced so unzoned white background never matches a zone.
    if (
      (lab.l > 94.5 && chroma < 4.5) ||
      (dToPaper < 5.5 && chroma < 5.5 && lab.l > 91)
    ) {
      return {
        match: null,
        isDarkInk: false,
        isPaper: true,
        isNeutralZone: false
      };
    }

    let bestIndex = -1;
    let bestDeltaE = Infinity;
    let secondBestDeltaE = Infinity;

    for (let i = 0; i < parsedZones.length; i++) {
      const z = parsedZones[i];
      if (!z.matchable) continue;
      const de = ciede2000(lab, z.lab);
      if (de < bestDeltaE) {
        secondBestDeltaE = bestDeltaE;
        bestDeltaE = de;
        bestIndex = i;
      } else if (de < secondBestDeltaE) {
        secondBestDeltaE = de;
      }
    }

    const isDarkInk =
      !hasDarkZone &&
      ((lab.l < 26 && chroma < 14 && bestDeltaE > 7) ||
        (boundaryLab !== null &&
          boundaryLab.l < 45 &&
          ciede2000(lab, boundaryLab) < 9.5 &&
          bestDeltaE > 7));

    if (isDarkInk) {
      return {
        match: null,
        isDarkInk: true,
        isPaper: false,
        isNeutralZone: false
      };
    }

    if (bestIndex < 0) {
      return {
        match: null,
        isDarkInk: false,
        isPaper: false,
        isNeutralZone: false
      };
    }

    const bestZone = parsedZones[bestIndex];

    // Reject pixels closer to white paper than to the best legend swatch
    if (bestDeltaE > 2.5 && bestDeltaE >= dToPaper * 0.95) {
      return {
        match: null,
        isDarkInk: false,
        isPaper: chroma < 6.5,
        isNeutralZone: false
      };
    }

    // Neutral gray zone guards: prevent chromatic pixels and distant lightness grays from bleeding in
    if (bestZone.isNeutralGray) {
      if (
        bestDeltaE > bestZone.zoneMaxDeltaE ||
        chroma > Math.max(10, bestZone.chroma + 6) ||
        Math.abs(lab.l - bestZone.lab.l) >
          (mode === 'vector' && explicitMaxDeltaE === undefined ? 5.5 : 7.5)
      ) {
        return {
          match: null,
          isDarkInk: false,
          isPaper: false,
          isNeutralZone: false
        };
      }
    } else {
      // Chromatic zone guards: reject out-of-tolerance colors and pure neutral gray anti-aliasing
      if (
        bestDeltaE > bestZone.zoneMaxDeltaE ||
        (bestZone.chroma >= 12 && chroma < 4.5 && bestDeltaE > 6)
      ) {
        return {
          match: null,
          isDarkInk: false,
          isPaper: false,
          isNeutralZone: false
        };
      }
    }

    const denom = Math.max(2, bestZone.zoneMaxDeltaE);
    const distScore = Math.max(0, Math.min(1, 1 - bestDeltaE / denom));
    const marginScore = Number.isFinite(secondBestDeltaE)
      ? Math.max(
          0.15,
          Math.min(
            1,
            (secondBestDeltaE - bestDeltaE) / Math.max(5, bestDeltaE + 3.5)
          )
        )
      : 1;
    const confidence = Math.max(
      0.1,
      Math.min(0.99, 0.55 * distScore + 0.45 * marginScore)
    );

    return {
      match: {
        zoneIndex: bestIndex,
        deltaE: bestDeltaE,
        secondBestDeltaE,
        confidence
      },
      isDarkInk: false,
      isPaper: false,
      isNeutralZone: bestZone.isNeutralGray
    };
  };

  // -2 denotes uncomputed cell; -1 denotes non-zone (ink/paper/out-of-tolerance); >= 0 denotes zoneIndex
  const zoneIndices = new Int16Array(LUT_SIZE).fill(-2);
  const confidences = new Uint8Array(LUT_SIZE);
  // Bit flags: 1 = isDarkInk, 2 = isPaper, 4 = isNeutralZone
  const metaFlags = new Uint8Array(LUT_SIZE);

  return {
    zoneCount: parsedZones.length,
    matchableZoneCount,
    classifyPixel(r: number, g: number, b: number) {
      const qr = clampByte(r) >> 2;
      const qg = clampByte(g) >> 2;
      const qb = clampByte(b) >> 2;
      const idx = (qr << 12) | (qg << 6) | qb;

      if (zoneIndices[idx] === -2) {
        const sampleRgb = {
          r: Math.min(255, qr * 4 + 2),
          g: Math.min(255, qg * 4 + 2),
          b: Math.min(255, qb * 4 + 2)
        };
        if (matchableZoneCount === 0) {
          const lab = rgbToLab(sampleRgb);
          const chroma = Math.hypot(lab.a, lab.b);
          zoneIndices[idx] = -1;
          let flags = 0;
          if (lab.l < 26 && chroma < 14) flags |= 1;
          if (lab.l > 94.5 && chroma < 4.5) flags |= 2;
          metaFlags[idx] = flags;
        } else {
          const { match, isDarkInk, isPaper, isNeutralZone } =
            classifyExactWithMeta(sampleRgb);
          let flags = 0;
          if (isDarkInk) flags |= 1;
          if (isPaper) flags |= 2;
          if (isNeutralZone) flags |= 4;
          metaFlags[idx] = flags;

          if (match) {
            zoneIndices[idx] = match.zoneIndex;
            confidences[idx] = Math.round(match.confidence * 255);
          } else {
            zoneIndices[idx] = -1;
          }
        }
      }

      const flags = metaFlags[idx];
      return {
        zoneIndex: zoneIndices[idx],
        confidence: confidences[idx] / 255,
        isDarkInk: (flags & 1) !== 0,
        isPaper: (flags & 2) !== 0,
        isNeutralZone: (flags & 4) !== 0
      };
    },
    classifyExact(rgb: RgbColor): LegendColorMatch | null {
      return classifyExactWithMeta(rgb).match;
    }
  };
}

interface SwatchBoxInspection {
  kind: 'fill' | 'outline';
  fillRgb: RgbColor | null;
  borderRgb: RgbColor | null;
}

function normalizeSwatchBox(
  swatchBox: [number, number, number, number]
): [number, number, number, number] | null {
  const [rawYMin, rawXMin, rawYMax, rawXMax] = swatchBox;
  if (
    !Number.isFinite(rawYMin) ||
    !Number.isFinite(rawXMin) ||
    !Number.isFinite(rawYMax) ||
    !Number.isFinite(rawXMax)
  ) {
    return null;
  }
  const y0 = Math.max(0, Math.min(1000, Math.min(rawYMin, rawYMax)));
  const y1 = Math.max(0, Math.min(1000, Math.max(rawYMin, rawYMax)));
  const x0 = Math.max(0, Math.min(1000, Math.min(rawXMin, rawXMax)));
  const x1 = Math.max(0, Math.min(1000, Math.max(rawXMin, rawXMax)));
  if (x1 <= x0 || y1 <= y0) return null;
  return [y0, x0, y1, x1];
}

function computeBoxOverlapFraction(
  a: [number, number, number, number],
  b: [number, number, number, number]
): number {
  const y0 = Math.max(a[0], b[0]);
  const x0 = Math.max(a[1], b[1]);
  const y1 = Math.min(a[2], b[2]);
  const x1 = Math.min(a[3], b[3]);
  if (x1 <= x0 || y1 <= y0) return 0;
  const inter = (x1 - x0) * (y1 - y0);
  const minArea = Math.min(
    (a[2] - a[0]) * (a[3] - a[1]),
    (b[2] - b[0]) * (b[3] - b[1])
  );
  return minArea > 0 ? inter / minArea : 0;
}

function inspectSwatchBox(
  imageData: RgbaImageLike,
  swatchBox: [number, number, number, number]
): SwatchBoxInspection | null {
  const box = normalizeSwatchBox(swatchBox);
  if (!box) return null;
  const [y0, x0, y1, x1] = box;

  const boxW = ((x1 - x0) / 1000) * imageData.width;
  const boxH = ((y1 - y0) / 1000) * imageData.height;
  if (boxW < 2 || boxH < 2) return null;

  const fullXStart = Math.max(0, Math.floor((x0 / 1000) * imageData.width));
  const fullXEnd = Math.min(
    imageData.width - 1,
    Math.ceil((x1 / 1000) * imageData.width)
  );
  const fullYStart = Math.max(0, Math.floor((y0 / 1000) * imageData.height));
  const fullYEnd = Math.min(
    imageData.height - 1,
    Math.ceil((y1 / 1000) * imageData.height)
  );
  if (fullXEnd < fullXStart || fullYEnd < fullYStart) return null;

  // Inset by 22% to separate interior fill from swatch outline border
  const insetX = Math.max(1, Math.floor(boxW * 0.22));
  const insetY = Math.max(1, Math.floor(boxH * 0.22));
  const inXStart = Math.min(fullXEnd, fullXStart + insetX);
  const inXEnd = Math.max(inXStart, fullXEnd - insetX);
  const inYStart = Math.min(fullYEnd, fullYStart + insetY);
  const inYEnd = Math.max(inYStart, fullYEnd - insetY);

  const strideX = Math.max(1, Math.floor((fullXEnd - fullXStart + 1) / 20));
  const strideY = Math.max(1, Math.floor((fullYEnd - fullYStart + 1) / 20));

  let interiorTotal = 0;
  let interiorPaperCount = 0;
  const interiorFlatFills: RgbColor[] = [];
  const interiorAllFills: RgbColor[] = [];

  let borderTotal = 0;
  const borderChromatic: RgbColor[] = [];
  const borderDarkOrGray: RgbColor[] = [];

  for (let y = fullYStart; y <= fullYEnd; y += strideY) {
    for (let x = fullXStart; x <= fullXEnd; x += strideX) {
      const offset = (y * imageData.width + x) * 4;
      if (imageData.data[offset + 3] < 128) continue;

      const rgb: RgbColor = {
        r: imageData.data[offset],
        g: imageData.data[offset + 1],
        b: imageData.data[offset + 2]
      };
      const lab = rgbToLab(rgb);
      const chroma = Math.hypot(lab.a, lab.b);
      const isPaper = lab.l > 95 && chroma < 3.5;
      const isDarkInk = lab.l < 20 && chroma < 10;

      const isInterior =
        x >= inXStart && x <= inXEnd && y >= inYStart && y <= inYEnd;

      if (isInterior) {
        interiorTotal++;
        if (isPaper) {
          interiorPaperCount++;
        } else if (!isDarkInk) {
          interiorAllFills.push(rgb);
          if (isPixelLocallyFlat(imageData, x, y, 18)) {
            interiorFlatFills.push(rgb);
          }
        }
      } else {
        borderTotal++;
        if (!isPaper) {
          if (chroma >= 12) {
            borderChromatic.push(rgb);
          } else {
            borderDarkOrGray.push(rgb);
          }
        }
      }
    }
  }

  if (interiorTotal === 0) return null;

  const borderNonPaperCount = borderChromatic.length + borderDarkOrGray.length;
  const borderNonPaperRatio =
    borderTotal > 0 ? borderNonPaperCount / borderTotal : 0;
  const borderMedoid =
    borderChromatic.length >= 2
      ? computeColorMedoid(borderChromatic)
      : borderDarkOrGray.length >= 2
        ? computeColorMedoid(borderDarkOrGray)
        : null;

  const interiorPaperRatio = interiorPaperCount / interiorTotal;
  const interiorFillRatio = interiorAllFills.length / interiorTotal;

  // Hollow outline-only box (e.g. purple/black overlay border with blank white interior)
  if (
    interiorPaperRatio >= 0.78 &&
    interiorFillRatio <= 0.14 &&
    (borderNonPaperRatio >= 0.08 || borderChromatic.length >= 2)
  ) {
    return {
      kind: 'outline',
      fillRgb: null,
      borderRgb: borderMedoid
    };
  }

  const fillPool =
    interiorFlatFills.length >= 3 ? interiorFlatFills : interiorAllFills;
  if (fillPool.length === 0) {
    if (interiorPaperRatio >= 0.78) {
      return {
        kind: 'outline',
        fillRgb: null,
        borderRgb: borderMedoid
      };
    }
    return null;
  }

  return {
    kind: 'fill',
    fillRgb: computeColorMedoid(fillPool),
    borderRgb: borderMedoid
  };
}

function computeColorMedoid(pool: ReadonlyArray<RgbColor>): RgbColor {
  const sortedR = pool.map((p) => p.r).sort((a, b) => a - b);
  const sortedG = pool.map((p) => p.g).sort((a, b) => a - b);
  const sortedB = pool.map((p) => p.b).sort((a, b) => a - b);
  const mid = Math.floor(pool.length / 2);
  const medianLab = rgbToLab({
    r: sortedR[mid],
    g: sortedG[mid],
    b: sortedB[mid]
  });

  let bestPixel = pool[0];
  let bestDist = Infinity;
  for (const candidate of pool) {
    const d = ciede2000(medianLab, rgbToLab(candidate));
    if (d < bestDist) {
      bestDist = d;
      bestPixel = candidate;
    }
  }
  return bestPixel;
}

function discoverUniformColorPatches(imageData: RgbaImageLike): {
  rgb: RgbColor;
  lab: LabColor;
  count: number;
  cx: number;
  cy: number;
}[] {
  const bins = new Map<
    number,
    {
      sumR: number;
      sumG: number;
      sumB: number;
      sumX: number;
      sumY: number;
      count: number;
    }
  >();
  const stride = Math.max(
    1,
    Math.floor(Math.min(imageData.width, imageData.height) / 300)
  );

  for (let y = 0; y < imageData.height; y += stride) {
    for (let x = 0; x < imageData.width; x += stride) {
      const idx = (y * imageData.width + x) * 4;
      if (imageData.data[idx + 3] < 128) continue;

      // Only accumulate locally flat pixels so anti-aliased text/border edges never form fake gray patches
      if (!isPixelLocallyFlat(imageData, x, y, 14)) continue;

      const r = imageData.data[idx];
      const g = imageData.data[idx + 1];
      const b = imageData.data[idx + 2];

      const lab = rgbToLab({ r, g, b });
      const chroma = Math.hypot(lab.a, lab.b);
      if ((lab.l < 22 && chroma < 12) || (lab.l > 95.5 && chroma < 3.5)) {
        continue;
      }

      // Quantize to 5 bits/channel (8-level bins) to group flat swatch pixels
      const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      const entry = bins.get(key);
      if (entry) {
        entry.sumR += r;
        entry.sumG += g;
        entry.sumB += b;
        entry.sumX += x;
        entry.sumY += y;
        entry.count++;
      } else {
        bins.set(key, {
          sumR: r,
          sumG: g,
          sumB: b,
          sumX: x,
          sumY: y,
          count: 1
        });
      }
    }
  }

  const sampledTotal = (imageData.width / stride) * (imageData.height / stride);
  // Support compact swatches in dense 15-20 row legends (~0.02% of crop area)
  const minCount = Math.max(4, Math.floor(sampledTotal * 0.0002));

  return Array.from(bins.values())
    .filter((b) => b.count >= minCount)
    .sort((a, b) => b.count - a.count)
    .slice(0, 64)
    .map((b) => {
      const rgb = {
        r: Math.round(b.sumR / b.count),
        g: Math.round(b.sumG / b.count),
        b: Math.round(b.sumB / b.count)
      };
      return {
        rgb,
        lab: rgbToLab(rgb),
        count: b.count,
        cx: (b.sumX / b.count / Math.max(1, imageData.width)) * 1000,
        cy: (b.sumY / b.count / Math.max(1, imageData.height)) * 1000
      };
    });
}

function srgbChannelToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function labForwardTransform(t: number): number {
  const delta = 6 / 29;
  const delta3 = delta * delta * delta;
  return t > delta3 ? Math.cbrt(t) : t / (3 * delta * delta) + 4 / 29;
}

function computeHuePrimeDegrees(
  aPrime: number,
  b: number,
  cPrime: number
): number {
  if (cPrime === 0) return 0;
  const angle = Math.atan2(b, aPrime) * RAD_TO_DEG;
  return angle < 0 ? angle + 360 : angle;
}

function clampByte(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(255, Math.round(value)));
}
