import { env } from 'app/lib/env_client';
import {
  haversineDistanceMeters,
  type LonLatCoordinate
} from 'app/lib/transform_engine';

const GEOCODER_TIMEOUT_MS = 8_000;
const OVERPASS_TIMEOUT_MS = 15_000;
const INTERSECTION_CLUSTER_RADIUS_METERS = 55;
const NEAR_JUNCTION_TOLERANCE_METERS = 35;

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter'
];

const GENERIC_OVERPASS_STOPWORDS = new Set([
  'street',
  'st',
  'str',
  'avenue',
  'ave',
  'av',
  'road',
  'rd',
  'boulevard',
  'blvd',
  'drive',
  'dr',
  'lane',
  'ln',
  'court',
  'ct',
  'place',
  'pl',
  'circle',
  'cir',
  'parkway',
  'pkwy',
  'highway',
  'hwy',
  'route',
  'rte',
  'state',
  'county',
  'interstate',
  'expressway',
  'expy',
  'freeway',
  'fwy',
  'turnpike',
  'tpke',
  'pike',
  'terrace',
  'ter',
  'alley',
  'aly',
  'plaza',
  'plz',
  'square',
  'sq',
  'trail',
  'trl',
  'way',
  'loop',
  'us',
  'sr',
  'cr',
  'sh',
  'railroad',
  'railway',
  'rail',
  'tracks',
  'track',
  'line',
  'north',
  'south',
  'east',
  'west',
  'old',
  'new'
]);

const RAILWAY_HINT_REGEX =
  /\b(rr|rail|railroad|railway|amtrak|bnsf|csx|metra|union\s+pacific|norfolk\s+southern|canadian\s+national|tracks?)\b/i;

const US_STATE_ABBR_TO_NAME: Record<string, string> = {
  al: 'alabama',
  ak: 'alaska',
  az: 'arizona',
  ar: 'arkansas',
  ca: 'california',
  co: 'colorado',
  ct: 'connecticut',
  de: 'delaware',
  dc: 'district of columbia',
  fl: 'florida',
  ga: 'georgia',
  hi: 'hawaii',
  id: 'idaho',
  il: 'illinois',
  in: 'indiana',
  ia: 'iowa',
  ks: 'kansas',
  ky: 'kentucky',
  la: 'louisiana',
  me: 'maine',
  md: 'maryland',
  ma: 'massachusetts',
  mi: 'michigan',
  mn: 'minnesota',
  ms: 'mississippi',
  mo: 'missouri',
  mt: 'montana',
  ne: 'nebraska',
  nv: 'nevada',
  nh: 'new hampshire',
  nj: 'new jersey',
  nm: 'new mexico',
  ny: 'new york',
  nc: 'north carolina',
  nd: 'north dakota',
  oh: 'ohio',
  ok: 'oklahoma',
  or: 'oregon',
  pa: 'pennsylvania',
  ri: 'rhode island',
  sc: 'south carolina',
  sd: 'south dakota',
  tn: 'tennessee',
  tx: 'texas',
  ut: 'utah',
  vt: 'vermont',
  va: 'virginia',
  wa: 'washington',
  wv: 'west virginia',
  wi: 'wisconsin',
  wy: 'wyoming'
};

const ORDINAL_WORD_TO_NUM: Record<string, string> = {
  first: '1st',
  second: '2nd',
  third: '3rd',
  fourth: '4th',
  fifth: '5th',
  sixth: '6th',
  seventh: '7th',
  eighth: '8th',
  ninth: '9th',
  tenth: '10th',
  eleventh: '11th',
  twelfth: '12th',
  thirteenth: '13th',
  fourteenth: '14th',
  fifteenth: '15th',
  sixteenth: '16th',
  seventeenth: '17th',
  eighteenth: '18th',
  nineteenth: '19th',
  twentieth: '20th'
};

const DIRECTION_MAP: Record<string, string> = {
  n: 'n',
  north: 'n',
  s: 's',
  south: 's',
  e: 'e',
  east: 'e',
  w: 'w',
  west: 'w',
  ne: 'ne',
  northeast: 'ne',
  nw: 'nw',
  northwest: 'nw',
  se: 'se',
  southeast: 'se',
  sw: 'sw',
  southwest: 'sw'
};

const ROAD_TYPE_MAP: Record<string, string> = {
  st: 'st',
  street: 'st',
  str: 'st',
  ave: 'ave',
  av: 'ave',
  avenue: 'ave',
  rd: 'rd',
  road: 'rd',
  blvd: 'blvd',
  boulevard: 'blvd',
  dr: 'dr',
  drive: 'dr',
  ln: 'ln',
  lane: 'ln',
  ct: 'ct',
  court: 'ct',
  pl: 'pl',
  place: 'pl',
  cir: 'cir',
  circle: 'cir',
  pkwy: 'pkwy',
  parkway: 'pkwy',
  hwy: 'hwy',
  highway: 'hwy',
  way: 'way',
  ter: 'ter',
  terrace: 'ter',
  trl: 'trl',
  trail: 'trl',
  pike: 'pike',
  tpke: 'tpke',
  turnpike: 'tpke',
  expy: 'expy',
  expressway: 'expy',
  fwy: 'fwy',
  freeway: 'fwy',
  aly: 'aly',
  alley: 'aly',
  loop: 'loop',
  plz: 'plz',
  plaza: 'plz',
  sq: 'sq',
  square: 'sq'
};

/** Geographic bounding box in decimal degrees. */
export interface GeoBoundingBox {
  west: number;
  south: number;
  east: number;
  north: number;
}

/** Hints extracted from a PDF map title block, filename, or active viewport. */
export interface GeographicRegionHint {
  municipality?: string;
  county?: string;
  state?: string;
  country?: string;
  rawRegionText?: string;
  sourceName?: string;
  /** Optional coordinate hint (such as AI landmark cluster) preferred over an unzoomed viewport. */
  proximityHint?: LonLatCoordinate;
  viewportHint?: {
    center: LonLatCoordinate;
    bounds: GeoBoundingBox;
  };
}

/** Verified geographic search area for a zoning map's jurisdiction. */
export interface ResolvedJurisdiction {
  displayName: string;
  center: LonLatCoordinate;
  /** Padded search bounding box used for road-network intersection queries. */
  bbox: GeoBoundingBox;
  /** Tight municipal/quadrant bounding box used for map camera framing and fallback bounds. */
  focusBbox?: GeoBoundingBox;
  source: 'nominatim' | 'mapbox' | 'viewport' | 'model_estimate';
}

/** Pair of intersecting streets/highways to locate in real-world coordinates. */
export interface StreetIntersectionQuery {
  id: string;
  street1: string;
  street2: string;
}

/** Grounded WGS-84 coordinate candidate for a street intersection. */
export interface GroundedIntersectionCandidate {
  lon: number;
  lat: number;
  source: 'osm_intersection' | 'mapbox_geocoder';
  confidence: number;
  matchedNames: string;
}

/** Minimal OpenStreetMap road/rail way representation used for intersection math. */
export interface OsmRoadWay {
  id: number;
  nodes?: number[];
  geometry: Array<{ lat: number; lon: number }>;
  tags?: Record<string, string>;
}

/** Interface for grounding map regions and street intersections to WGS-84 coordinates. */
export interface GeorefGeocoder {
  resolveJurisdiction(
    hint: GeographicRegionHint
  ): Promise<ResolvedJurisdiction | null>;
  resolveIntersections(
    queries: ReadonlyArray<StreetIntersectionQuery>,
    jurisdiction: ResolvedJurisdiction
  ): Promise<Map<string, GroundedIntersectionCandidate[]>>;
}

interface RouteIdentifier {
  network: 'i' | 'us' | 'sr' | 'cr' | 'any';
  number: string;
}

/** Parsed canonical components of a street or highway name. */
export interface ParsedStreetSignature {
  core: string;
  coreTokens: string[];
  direction?: string;
  roadType?: string;
  routes: RouteIdentifier[];
}

/**
 * Parses a raw street or highway label into canonical tokens and route numbers.
 */
export function parseStreetSignature(raw: string): ParsedStreetSignature[] {
  const parts = raw
    .split(/[()/]|(?:\s+aka\s+)/i)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const signatures: ParsedStreetSignature[] = [];
  for (const part of parts) {
    const sig = parseSingleStreetPart(part);
    if (sig.core.length > 0 || sig.routes.length > 0) {
      signatures.push(sig);
    }
  }

  return signatures.length > 0 ? signatures : [parseSingleStreetPart(raw)];
}

function parseSingleStreetPart(raw: string): ParsedStreetSignature {
  const routes = extractRouteIdentifiers(raw);
  const cleaned = raw
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[.,#]/g, ' ')
    .replace(/[-–—]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) {
    return { core: '', coreTokens: [], routes };
  }

  const rawTokens = cleaned.split(' ').map((tok) => {
    if (ORDINAL_WORD_TO_NUM[tok]) return ORDINAL_WORD_TO_NUM[tok];
    const zeroStripped = tok.replace(/^0+(\d+(?:st|nd|rd|th)?)$/, '$1');
    return zeroStripped;
  });

  // Normalize "saint" -> "st" when followed by a name token so "St Charles Rd" === "Saint Charles Rd"
  const tokens: string[] = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const tok = rawTokens[i];
    if (tok === 'saint' && i + 1 < rawTokens.length) {
      tokens.push('st');
    } else {
      tokens.push(tok);
    }
  }

  let direction: string | undefined;
  let roadType: string | undefined;

  if (tokens.length > 1 && DIRECTION_MAP[tokens[0]]) {
    direction = DIRECTION_MAP[tokens.shift()!];
  }
  if (tokens.length > 1 && DIRECTION_MAP[tokens[tokens.length - 1]]) {
    direction = direction ?? DIRECTION_MAP[tokens.pop()!];
  }

  // Strip trailing road type suffix only when at least one core token remains before it
  if (tokens.length > 1 && ROAD_TYPE_MAP[tokens[tokens.length - 1]]) {
    roadType = ROAD_TYPE_MAP[tokens.pop()!];
  }
  // Occasionally a second trailing direction/suffix remained (e.g. "Main St N" -> "Main St")
  if (tokens.length > 1 && ROAD_TYPE_MAP[tokens[tokens.length - 1]]) {
    roadType = roadType ?? ROAD_TYPE_MAP[tokens.pop()!];
  }

  const coreTokens = tokens.filter((t) => t.length > 0);
  return {
    core: coreTokens.join(' '),
    coreTokens,
    direction,
    roadType,
    routes
  };
}

function extractRouteIdentifiers(raw: string): RouteIdentifier[] {
  const results: RouteIdentifier[] = [];
  const seen = new Set<string>();
  const add = (network: RouteIdentifier['network'], num: string) => {
    const normalized = num.replace(/^0+/, '') || '0';
    const key = `${network}:${normalized}`;
    if (!seen.has(key)) {
      seen.add(key);
      results.push({ network, number: normalized });
    }
  };

  const text = raw.toLowerCase();

  for (const m of text.matchAll(/\b(?:interstate|i)[\s-]*(\d+[a-z]?)\b/g)) {
    add('i', m[1]);
  }
  for (const m of text.matchAll(
    /\b(?:u\.?s\.?\s*(?:hwy|highway|rte|route)?|us)[\s-]*(\d+[a-z]?)\b/g
  )) {
    add('us', m[1]);
  }
  for (const m of text.matchAll(
    /\b(?:county\s*(?:rd|road|hwy|highway|rte|route)|co\.?\s*rd\.?|cr)[\s-]*(\d+[a-z]?)\b/g
  )) {
    add('cr', m[1]);
  }
  for (const m of text.matchAll(
    /\b(?:state\s*(?:rd|road|hwy|highway|rte|route)|sr|sh|st\s*hwy|hwy|highway|route|rte)[\s-]*(\d+[a-z]?)\b/g
  )) {
    add('sr', m[1]);
  }

  // State abbreviation + number (e.g. "IL-130", "WI 50", "CA-1")
  for (const m of text.matchAll(/\b([a-z]{2})[\s-]+(\d+[a-z]?)\b/g)) {
    if (US_STATE_ABBR_TO_NAME[m[1]]) {
      add('sr', m[2]);
    }
  }

  return results;
}

function extractWaySignatures(way: OsmRoadWay): ParsedStreetSignature[] {
  const tags = way.tags ?? {};
  const candidates: string[] = [];

  for (const key of [
    'name',
    'alt_name',
    'official_name',
    'short_name',
    'loc_name',
    'tiger:name_base'
  ]) {
    if (tags[key]) {
      for (const piece of tags[key].split(';')) {
        if (piece.trim()) candidates.push(piece.trim());
      }
    }
  }

  const sigs = candidates.flatMap((c) => parseStreetSignature(c));

  if (tags.ref) {
    const refRoutes: RouteIdentifier[] = [];
    for (const piece of tags.ref.split(';')) {
      const trimmed = piece.trim();
      if (!trimmed) continue;
      const extracted = extractRouteIdentifiers(trimmed);
      if (extracted.length > 0) {
        refRoutes.push(...extracted);
      } else {
        const numMatch = trimmed.match(/\b(\d+[a-z]?)\b/i);
        if (numMatch) {
          refRoutes.push({
            network: 'any',
            number: numMatch[1].toLowerCase().replace(/^0+/, '') || '0'
          });
        }
      }
    }
    if (refRoutes.length > 0) {
      sigs.push({ core: '', coreTokens: [], routes: refRoutes });
    }
  }

  return sigs;
}

function matchWayScore(
  querySigs: ReadonlyArray<ParsedStreetSignature>,
  waySigs: ReadonlyArray<ParsedStreetSignature>
): number {
  let best = 0;

  for (const q of querySigs) {
    for (const w of waySigs) {
      // 1. Route number match
      for (const qr of q.routes) {
        for (const wr of w.routes) {
          if (qr.number === wr.number) {
            const exactNetwork =
              qr.network === 'any' ||
              wr.network === 'any' ||
              qr.network === wr.network;
            const compatibleHighway =
              (qr.network === 'sr' && wr.network === 'us') ||
              (qr.network === 'us' && wr.network === 'sr') ||
              (qr.network === 'sr' && wr.network === 'cr') ||
              (qr.network === 'cr' && wr.network === 'sr');
            if (exactNetwork) {
              best = Math.max(best, 0.94);
            } else if (compatibleHighway) {
              best = Math.max(best, 0.88);
            }
          }
        }
      }

      if (!q.core || !w.core) continue;

      // 2. Exact canonical core match
      if (q.core === w.core) {
        let score = 0.96;
        if (q.direction && w.direction && q.direction === w.direction) {
          score += 0.02;
        }
        if (q.roadType && w.roadType && q.roadType === w.roadType) {
          score += 0.02;
        }
        best = Math.max(best, Math.min(1, score));
        continue;
      }

      // 3. Collapsed whitespace match (e.g. "Mc Kinley" vs "McKinley")
      const qCompact = q.core.replace(/\s+/g, '');
      const wCompact = w.core.replace(/\s+/g, '');
      if (q.core.length >= 4 && qCompact === wCompact) {
        best = Math.max(best, 0.93);
        continue;
      }

      // 4. Multi-token subset match (e.g. "Martin Luther King" vs "Dr Martin Luther King Jr")
      if (q.coreTokens.length >= 2 && w.coreTokens.length >= 2) {
        const wSet = new Set(w.coreTokens);
        const shared = q.coreTokens.filter(
          (tok) => tok.length >= 3 && wSet.has(tok)
        );
        if (
          shared.length >= 2 &&
          shared.length >=
            Math.min(q.coreTokens.length, w.coreTokens.length) * 0.75
        ) {
          best = Math.max(best, 0.86);
          continue;
        }
      }

      // 5. Single-character vision/OCR typo tolerance on distinctive street names
      if (
        qCompact.length >= 6 &&
        wCompact.length >= 6 &&
        Math.abs(qCompact.length - wCompact.length) <= 1 &&
        isWithinOneEdit(qCompact, wCompact)
      ) {
        best = Math.max(best, 0.87);
      }
    }
  }

  return best;
}

function isWithinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  const lenDiff = Math.abs(a.length - b.length);
  if (lenDiff > 1) return false;

  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    // Also allow a single adjacent transposition (e.g. "springfeild" vs "springfield")
    if (
      edits === 0 &&
      a.length === b.length &&
      i + 1 < a.length &&
      a[i] === b[j + 1] &&
      a[i + 1] === b[j]
    ) {
      edits++;
      i += 2;
      j += 2;
      continue;
    }
    edits++;
    if (edits > 1) return false;
    if (a.length > b.length) {
      i++;
    } else if (b.length > a.length) {
      j++;
    } else {
      i++;
      j++;
    }
  }

  return edits + (a.length - i) + (b.length - j) <= 1;
}

/**
 * Computes exact road-centerline intersection candidates for street pairs from OSM highway ways.
 */
export function findIntersectionsFromOsmWays(
  ways: ReadonlyArray<OsmRoadWay>,
  queries: ReadonlyArray<StreetIntersectionQuery>
): Map<string, GroundedIntersectionCandidate[]> {
  const result = new Map<string, GroundedIntersectionCandidate[]>();
  if (ways.length === 0 || queries.length === 0) {
    return result;
  }

  const validWays = ways.filter(
    (w) => Array.isArray(w.geometry) && w.geometry.length >= 2
  );
  const waySignatures = validWays.map((w) => extractWaySignatures(w));

  for (const query of queries) {
    const q1 = parseStreetSignature(query.street1);
    const q2 = parseStreetSignature(query.street2);
    if (
      q1.every((s) => !s.core && s.routes.length === 0) ||
      q2.every((s) => !s.core && s.routes.length === 0)
    ) {
      continue;
    }

    const ways1: Array<{ way: OsmRoadWay; score: number }> = [];
    const ways2: Array<{ way: OsmRoadWay; score: number }> = [];

    for (let i = 0; i < validWays.length; i++) {
      const s1 = matchWayScore(q1, waySignatures[i]);
      const s2 = matchWayScore(q2, waySignatures[i]);
      if (s1 >= 0.85) ways1.push({ way: validWays[i], score: s1 });
      if (s2 >= 0.85) ways2.push({ way: validWays[i], score: s2 });
    }

    if (ways1.length === 0 || ways2.length === 0) {
      continue;
    }

    const rawHits: Array<{
      lon: number;
      lat: number;
      confidence: number;
      label: string;
    }> = [];

    for (const w1 of ways1) {
      for (const w2 of ways2) {
        if (w1.way.id === w2.way.id) continue;
        // Skip if both ways actually have the identical name (same street meeting itself)
        const n1 = w1.way.tags?.name?.trim().toLowerCase();
        const n2 = w2.way.tags?.name?.trim().toLowerCase();
        if (
          n1 &&
          n2 &&
          n1 === n2 &&
          query.street1.toLowerCase() !== query.street2.toLowerCase()
        ) {
          continue;
        }

        const label = `${w1.way.tags?.name || w1.way.tags?.ref || query.street1} & ${w2.way.tags?.name || w2.way.tags?.ref || query.street2}`;
        const pairScore = Math.min(w1.score, w2.score);

        // Quick bbox overlap check before segment checks
        if (!wayBboxesOverlap(w1.way.geometry, w2.way.geometry, 0.0004)) {
          continue;
        }

        let foundExact = false;

        // 1. Shared topological node IDs
        if (
          w1.way.nodes &&
          w2.way.nodes &&
          w1.way.nodes.length === w1.way.geometry.length &&
          w2.way.nodes.length === w2.way.geometry.length
        ) {
          const nodeIndexMap = new Map<number, number>();
          w1.way.nodes.forEach((nid, idx) => nodeIndexMap.set(nid, idx));
          for (const nid of w2.way.nodes) {
            const idx1 = nodeIndexMap.get(nid);
            if (idx1 !== undefined) {
              const pt = w1.way.geometry[idx1];
              rawHits.push({
                lon: pt.lon,
                lat: pt.lat,
                confidence: 0.94 * pairScore,
                label
              });
              foundExact = true;
            }
          }
        }

        // 2. Geometric 2D segment crossings (handles bridges/overpasses or missing node IDs)
        if (!foundExact) {
          const crossings = computePolylineIntersections(
            w1.way.geometry,
            w2.way.geometry
          );
          for (const pt of crossings) {
            rawHits.push({
              lon: pt.lon,
              lat: pt.lat,
              confidence: 0.92 * pairScore,
              label
            });
            foundExact = true;
          }
        }

        // 3. Near-endpoint T-junctions within 18m (handles dual-carriageway gaps)
        if (!foundExact) {
          const nearPt = findNearJunctionPoint(
            w1.way.geometry,
            w2.way.geometry,
            NEAR_JUNCTION_TOLERANCE_METERS
          );
          if (nearPt) {
            rawHits.push({
              lon: nearPt.lon,
              lat: nearPt.lat,
              confidence: 0.86 * pairScore,
              label
            });
          }
        }
      }
    }

    if (rawHits.length > 0) {
      const clustered = clusterIntersectionHits(
        rawHits,
        INTERSECTION_CLUSTER_RADIUS_METERS
      );
      result.set(query.id, clustered);
    }
  }

  return result;
}

function wayBboxesOverlap(
  g1: ReadonlyArray<{ lat: number; lon: number }>,
  g2: ReadonlyArray<{ lat: number; lon: number }>,
  padDeg: number
): boolean {
  let minLon1 = Infinity;
  let maxLon1 = -Infinity;
  let minLat1 = Infinity;
  let maxLat1 = -Infinity;
  for (const p of g1) {
    if (p.lon < minLon1) minLon1 = p.lon;
    if (p.lon > maxLon1) maxLon1 = p.lon;
    if (p.lat < minLat1) minLat1 = p.lat;
    if (p.lat > maxLat1) maxLat1 = p.lat;
  }

  let minLon2 = Infinity;
  let maxLon2 = -Infinity;
  let minLat2 = Infinity;
  let maxLat2 = -Infinity;
  for (const p of g2) {
    if (p.lon < minLon2) minLon2 = p.lon;
    if (p.lon > maxLon2) maxLon2 = p.lon;
    if (p.lat < minLat2) minLat2 = p.lat;
    if (p.lat > maxLat2) maxLat2 = p.lat;
  }

  return !(
    maxLon1 + padDeg < minLon2 ||
    maxLon2 + padDeg < minLon1 ||
    maxLat1 + padDeg < minLat2 ||
    maxLat2 + padDeg < minLat1
  );
}

function computePolylineIntersections(
  poly1: ReadonlyArray<{ lat: number; lon: number }>,
  poly2: ReadonlyArray<{ lat: number; lon: number }>
): LonLatCoordinate[] {
  const hits: LonLatCoordinate[] = [];
  for (let i = 0; i < poly1.length - 1; i++) {
    const a1 = poly1[i];
    const a2 = poly1[i + 1];
    for (let j = 0; j < poly2.length - 1; j++) {
      const b1 = poly2[j];
      const b2 = poly2[j + 1];
      const pt = segmentIntersection(a1, a2, b1, b2);
      if (pt) {
        hits.push(pt);
      }
    }
  }
  return hits;
}

function segmentIntersection(
  a1: { lat: number; lon: number },
  a2: { lat: number; lon: number },
  b1: { lat: number; lon: number },
  b2: { lat: number; lon: number }
): LonLatCoordinate | null {
  const dax = a2.lon - a1.lon;
  const day = a2.lat - a1.lat;
  const dbx = b2.lon - b1.lon;
  const dby = b2.lat - b1.lat;

  const denom = dax * dby - day * dbx;
  if (Math.abs(denom) < 1e-14) {
    return null;
  }

  const dx = b1.lon - a1.lon;
  const dy = b1.lat - a1.lat;
  const t = (dx * dby - dy * dbx) / denom;
  const u = (dx * day - dy * dax) / denom;

  const eps = 1e-5;
  if (t >= -eps && t <= 1 + eps && u >= -eps && u <= 1 + eps) {
    return {
      lon: a1.lon + Math.max(0, Math.min(1, t)) * dax,
      lat: a1.lat + Math.max(0, Math.min(1, t)) * day
    };
  }

  return null;
}

function findNearJunctionPoint(
  poly1: ReadonlyArray<{ lat: number; lon: number }>,
  poly2: ReadonlyArray<{ lat: number; lon: number }>,
  toleranceMeters: number
): LonLatCoordinate | null {
  let bestDist = toleranceMeters;
  let bestPoint: LonLatCoordinate | null = null;

  const step1 = Math.max(1, Math.floor(poly1.length / 40));
  for (let i = 0; i < poly1.length; i += step1) {
    const pt = poly1[i];
    for (let j = 0; j < poly2.length - 1; j++) {
      const proj = projectPointOntoSegment(pt, poly2[j], poly2[j + 1]);
      const d = haversineDistanceMeters(pt, proj);
      if (d < bestDist) {
        bestDist = d;
        bestPoint = {
          lon: (pt.lon + proj.lon) / 2,
          lat: (pt.lat + proj.lat) / 2
        };
      }
    }
  }
  // Always ensure the final endpoint of poly1 is checked when step1 > 1
  if (step1 > 1 && poly1.length > 1) {
    const pt = poly1[poly1.length - 1];
    for (let j = 0; j < poly2.length - 1; j++) {
      const proj = projectPointOntoSegment(pt, poly2[j], poly2[j + 1]);
      const d = haversineDistanceMeters(pt, proj);
      if (d < bestDist) {
        bestDist = d;
        bestPoint = {
          lon: (pt.lon + proj.lon) / 2,
          lat: (pt.lat + proj.lat) / 2
        };
      }
    }
  }

  const step2 = Math.max(1, Math.floor(poly2.length / 40));
  for (let j = 0; j < poly2.length; j += step2) {
    const pt = poly2[j];
    for (let i = 0; i < poly1.length - 1; i++) {
      const proj = projectPointOntoSegment(pt, poly1[i], poly1[i + 1]);
      const d = haversineDistanceMeters(pt, proj);
      if (d < bestDist) {
        bestDist = d;
        bestPoint = {
          lon: (pt.lon + proj.lon) / 2,
          lat: (pt.lat + proj.lat) / 2
        };
      }
    }
  }
  if (step2 > 1 && poly2.length > 1) {
    const pt = poly2[poly2.length - 1];
    for (let i = 0; i < poly1.length - 1; i++) {
      const proj = projectPointOntoSegment(pt, poly1[i], poly1[i + 1]);
      const d = haversineDistanceMeters(pt, proj);
      if (d < bestDist) {
        bestDist = d;
        bestPoint = {
          lon: (pt.lon + proj.lon) / 2,
          lat: (pt.lat + proj.lat) / 2
        };
      }
    }
  }

  return bestPoint;
}

function projectPointOntoSegment(
  p: { lat: number; lon: number },
  s1: { lat: number; lon: number },
  s2: { lat: number; lon: number }
): LonLatCoordinate {
  const cosLat = Math.cos((s1.lat * Math.PI) / 180);
  const dx = (s2.lon - s1.lon) * cosLat;
  const dy = s2.lat - s1.lat;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-16) {
    return { lon: s1.lon, lat: s1.lat };
  }
  const px = (p.lon - s1.lon) * cosLat;
  const py = p.lat - s1.lat;
  const t = Math.max(0, Math.min(1, (px * dx + py * dy) / len2));
  return {
    lon: s1.lon + t * (s2.lon - s1.lon),
    lat: s1.lat + t * (s2.lat - s1.lat)
  };
}

function clusterIntersectionHits(
  hits: ReadonlyArray<{
    lon: number;
    lat: number;
    confidence: number;
    label: string;
  }>,
  radiusMeters: number
): GroundedIntersectionCandidate[] {
  const clusters: Array<{
    sumLon: number;
    sumLat: number;
    count: number;
    maxConfidence: number;
    label: string;
  }> = [];

  for (const hit of hits) {
    let merged = false;
    for (const cluster of clusters) {
      const center = {
        lon: cluster.sumLon / cluster.count,
        lat: cluster.sumLat / cluster.count
      };
      if (haversineDistanceMeters(center, hit) <= radiusMeters) {
        cluster.sumLon += hit.lon;
        cluster.sumLat += hit.lat;
        cluster.count += 1;
        if (hit.confidence > cluster.maxConfidence) {
          cluster.maxConfidence = hit.confidence;
          cluster.label = hit.label;
        }
        merged = true;
        break;
      }
    }

    if (!merged) {
      clusters.push({
        sumLon: hit.lon,
        sumLat: hit.lat,
        count: 1,
        maxConfidence: hit.confidence,
        label: hit.label
      });
    }
  }

  return clusters
    .map((c) => ({
      lon: c.sumLon / c.count,
      lat: c.sumLat / c.count,
      source: 'osm_intersection' as const,
      confidence: c.maxConfidence,
      matchedNames: c.label
    }))
    .sort((a, b) => b.confidence - a.confidence);
}

const REGION_PLACEHOLDER_REGEX =
  /^(?:unknown|n\/?a|none|null|nil|unspecified|not\s+(?:specified|shown|available|visible|applicable|found|listed)|unnamed|none\s+shown|-+)$/i;

/**
 * Strips placeholder strings (such as "Unknown" or "N/A") emitted by LLMs for
 * required geographic context fields.
 */
export function sanitizeRegionValue(val?: string): string {
  const trimmed = (val ?? '').trim();
  if (!trimmed || REGION_PLACEHOLDER_REGEX.test(trimmed)) {
    return '';
  }
  return trimmed;
}

/**
 * Builds ordered jurisdiction search queries from structured hints and PDF filenames.
 */
export function buildJurisdictionSearchQueries(
  hint: GeographicRegionHint
): string[] {
  const cleanPart = (val?: string) => {
    const sanitized = sanitizeRegionValue(val);
    if (!sanitized) return '';
    const cleaned = sanitized
      .replace(
        /\b(official|zoning|district|districts|classifications?|comprehensive|land\s+use|future|general|plan|map|maps|ordinance|amended|revised|draft|adopted|page|sheet|source|auditor|prepared|department|january|february|march|april|may|june|july|august|september|october|november|december)\b/gi,
        ' '
      )
      .replace(/\b(19|20)\d{2}\b/g, ' ')
      .replace(/[_\-:()/]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return sanitizeRegionValue(cleaned);
  };

  const muniRaw = cleanPart(hint.municipality);
  const muniShort = muniRaw
    .replace(
      /^(?:city|village|town|township|charter\s+township|borough|parish)\s+of\s+/i,
      ''
    )
    .trim();
  const county = cleanPart(hint.county);
  const state = sanitizeRegionValue(hint.state);
  const country = sanitizeRegionValue(hint.country);

  const queries: string[] = [];
  const pushUnique = (parts: Array<string | undefined>) => {
    const joined = parts
      .map((p) => sanitizeRegionValue(p))
      .filter((p) => p.length > 0)
      .join(', ');
    if (joined.length >= 3 && !queries.includes(joined)) {
      queries.push(joined);
    }
  };

  if (muniRaw) {
    pushUnique([muniRaw, county, state, country]);
    if (muniShort && muniShort !== muniRaw) {
      pushUnique([muniShort, county, state, country]);
    }
    pushUnique([muniShort || muniRaw, state, country]);
    if (!state && !county) {
      pushUnique([muniShort || muniRaw, country]);
    }
  }

  if (county) {
    pushUnique([county, state, country]);
  }

  if (hint.rawRegionText) {
    const cleanedRegion = cleanPart(hint.rawRegionText);
    pushUnique([cleanedRegion]);
  }

  if (hint.sourceName) {
    const fromFile = cleanPart(hint.sourceName.replace(/\.pdf$/i, ''));
    if (fromFile.length >= 3) {
      pushUnique([fromFile, state, country]);
      pushUnique([fromFile]);
    }
  }

  return queries.slice(0, 5);
}

function normalizeStateToken(state?: string): string[] {
  const sanitized = sanitizeRegionValue(state);
  if (!sanitized) return [];
  const cleaned = sanitized
    .toLowerCase()
    .replace(/\./g, '')
    .replace(/^state\s+of\s+/i, '')
    .trim();
  if (!cleaned) return [];

  if (US_STATE_ABBR_TO_NAME[cleaned]) {
    return [cleaned, US_STATE_ABBR_TO_NAME[cleaned]];
  }
  for (const [abbr, full] of Object.entries(US_STATE_ABBR_TO_NAME)) {
    if (full === cleaned) {
      return [cleaned, abbr];
    }
  }

  // Handle parenthetical or compound strings like "Illinois (IL)" or "IL, USA"
  for (const [abbr, full] of Object.entries(US_STATE_ABBR_TO_NAME)) {
    if (
      new RegExp(`\\b${full}\\b`, 'i').test(cleaned) ||
      new RegExp(`\\b${abbr}\\b`, 'i').test(cleaned)
    ) {
      return [full, abbr];
    }
  }

  return [cleaned];
}

function buildTightFocusBbox(raw: GeoBoundingBox): GeoBoundingBox {
  const lonSpan = Math.max(0.008, raw.east - raw.west);
  const latSpan = Math.max(0.007, raw.north - raw.south);
  const lonPad = Math.max(0.003, lonSpan * 0.08);
  const latPad = Math.max(0.0025, latSpan * 0.08);

  const centerLon = (raw.west + raw.east) / 2;
  const centerLat = (raw.south + raw.north) / 2;
  const halfLon = Math.min(0.35, lonSpan / 2 + lonPad);
  const halfLat = Math.min(0.32, latSpan / 2 + latPad);

  return {
    west: centerLon - halfLon,
    east: centerLon + halfLon,
    south: centerLat - halfLat,
    north: centerLat + halfLat
  };
}

function expandJurisdictionBbox(raw: GeoBoundingBox): GeoBoundingBox {
  const lonSpan = Math.max(0.01, raw.east - raw.west);
  const latSpan = Math.max(0.01, raw.north - raw.south);
  // Pad by 25% (at least ~2.5 km) to capture fringe/border intersections, capped to ~95 km span
  const lonPad = Math.max(0.024, lonSpan * 0.25);
  const latPad = Math.max(0.022, latSpan * 0.25);

  const centerLon = (raw.west + raw.east) / 2;
  const centerLat = (raw.south + raw.north) / 2;
  const halfLon = Math.min(0.45, lonSpan / 2 + lonPad);
  const halfLat = Math.min(0.42, latSpan / 2 + latPad);

  return {
    west: centerLon - halfLon,
    east: centerLon + halfLon,
    south: centerLat - halfLat,
    north: centerLat + halfLat
  };
}

function escapeOverpassRegex(token: string): string {
  return token.replace(/[.*+?^${}()|[\]\\"]/g, '\\$&');
}

/**
 * Builds a compact POSIX-ERE regex matching queried street names and route numbers
 * for Overpass QL tag filtering without generic road-type stopwords.
 */
export function buildOverpassStreetRegex(
  queries: ReadonlyArray<StreetIntersectionQuery>
): string | null {
  const tokens = new Set<string>();
  for (const q of queries) {
    for (const raw of [q.street1, q.street2]) {
      for (const sig of parseStreetSignature(raw)) {
        for (const r of sig.routes) {
          if (r.number.length > 0) {
            const escapedNum = escapeOverpassRegex(r.number);
            // POSIX ERE numeric boundary (avoids \b string-escape pitfalls in Overpass QL)
            tokens.add(`(^|[^0-9])${escapedNum}([^0-9]|$)`);
          }
        }
        // Pick longest distinctive non-stopword core token (>=2 chars)
        const distinctiveTokens = sig.coreTokens.filter(
          (t) => t.length >= 2 && !GENERIC_OVERPASS_STOPWORDS.has(t)
        );
        const candidates =
          distinctiveTokens.length > 0
            ? distinctiveTokens
            : sig.routes.length === 0
              ? sig.coreTokens.filter((t) => t.length >= 2)
              : [];
        const bestTok = [...candidates].sort((a, b) => b.length - a.length)[0];
        if (bestTok) {
          tokens.add(escapeOverpassRegex(bestTok));
          // If ordinal like "1st", also include word form "first"
          for (const [word, ord] of Object.entries(ORDINAL_WORD_TO_NUM)) {
            if (ord === bestTok) {
              tokens.add(word);
            }
          }
        }
      }
    }
  }

  if (tokens.size === 0) return null;
  return Array.from(tokens).slice(0, 28).join('|');
}

interface NominatimItem {
  lat?: string;
  lon?: string;
  display_name?: string;
  boundingbox?: [string, string, string, string];
  type?: string;
  class?: string;
  category?: string;
  importance?: number;
  address?: Record<string, string>;
}

interface MapboxV6Feature {
  geometry?: { coordinates?: [number, number] };
  bbox?: [number, number, number, number];
  properties?: {
    full_address?: string;
    name?: string;
    place_formatted?: string;
    feature_type?: string;
  };
  // Legacy v5 fields tolerated for test compatibility
  center?: [number, number];
  place_name?: string;
  relevance?: number;
}

function formatShortJurisdictionContext(
  jurisdiction: ResolvedJurisdiction
): string {
  if (
    jurisdiction.source === 'viewport' ||
    jurisdiction.source === 'model_estimate'
  ) {
    return '';
  }
  const parts = jurisdiction.displayName
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length <= 3) {
    return parts.join(', ');
  }
  // Keep municipality + last two components (typically state + country)
  return [parts[0], parts[parts.length - 2], parts[parts.length - 1]].join(
    ', '
  );
}

/**
 * Browser-compatible geocoder combining OpenStreetMap Nominatim + Overpass road
 * topology with Mapbox Geocoding v6 support. Requires no custom backend.
 */
export class DefaultGeorefGeocoder implements GeorefGeocoder {
  private readonly jurisdictionCache = new Map<string, ResolvedJurisdiction>();
  private readonly overpassCache = new Map<string, OsmRoadWay[]>();

  constructor(private readonly mapboxToken: string = env.MAPBOX_TOKEN ?? '') {}

  async resolveJurisdiction(
    hint: GeographicRegionHint
  ): Promise<ResolvedJurisdiction | null> {
    const queries = buildJurisdictionSearchQueries(hint);
    const stateMatchers = normalizeStateToken(hint.state);
    const countyLower = sanitizeRegionValue(hint.county)
      .toLowerCase()
      .replace(/\bcounty\b/g, '')
      .trim();

    const localViewportCenter =
      hint.viewportHint &&
      hint.viewportHint.bounds.east - hint.viewportHint.bounds.west < 3.0 &&
      !(
        Math.abs(hint.viewportHint.center.lon) < 0.05 &&
        Math.abs(hint.viewportHint.center.lat) < 0.05
      )
        ? hint.viewportHint.center
        : null;

    const validProximityHint =
      hint.proximityHint &&
      Number.isFinite(hint.proximityHint.lon) &&
      Number.isFinite(hint.proximityHint.lat) &&
      !(
        Math.abs(hint.proximityHint.lon) < 0.05 &&
        Math.abs(hint.proximityHint.lat) < 0.05
      )
        ? hint.proximityHint
        : null;

    const biasCenter = validProximityHint ?? localViewportCenter;

    for (const query of queries) {
      const cacheKey = `${query}|${stateMatchers[0] ?? ''}|${countyLower}|${
        biasCenter
          ? `${biasCenter.lon.toFixed(2)},${biasCenter.lat.toFixed(2)}`
          : ''
      }`;
      const cached = this.jurisdictionCache.get(cacheKey);
      if (cached) return cached;

      // Prefer Mapbox Geocoding v6 first when a token is configured (fast & CORS/UA-safe in browsers),
      // falling back to Nominatim when no token is configured or Mapbox returns no match.
      if (this.mapboxToken) {
        const mapboxResult = await this.searchMapboxJurisdiction(
          query,
          stateMatchers,
          countyLower,
          biasCenter
        );
        if (mapboxResult) {
          this.jurisdictionCache.set(cacheKey, mapboxResult);
          return mapboxResult;
        }
      }

      const nominatimResult = await this.searchNominatimJurisdiction(
        query,
        stateMatchers,
        countyLower,
        biasCenter
      );
      if (nominatimResult) {
        this.jurisdictionCache.set(cacheKey, nominatimResult);
        return nominatimResult;
      }
    }

    if (localViewportCenter && hint.viewportHint) {
      return {
        displayName: 'Current map viewport',
        center: localViewportCenter,
        bbox: expandJurisdictionBbox(hint.viewportHint.bounds),
        focusBbox: hint.viewportHint.bounds,
        source: 'viewport'
      };
    }

    return null;
  }

  async resolveIntersections(
    queries: ReadonlyArray<StreetIntersectionQuery>,
    jurisdiction: ResolvedJurisdiction
  ): Promise<Map<string, GroundedIntersectionCandidate[]>> {
    const resolved = new Map<string, GroundedIntersectionCandidate[]>();
    if (queries.length === 0) return resolved;

    // 1. Primary: OpenStreetMap Overpass road-network centerline intersections
    const ways = await this.fetchOverpassRoads(queries, jurisdiction.bbox);
    if (ways.length > 0) {
      const osmMatches = findIntersectionsFromOsmWays(ways, queries);
      for (const [id, candidates] of osmMatches.entries()) {
        resolved.set(id, candidates);
      }
    }

    // 2. Fallback for any unresolved intersection when Mapbox token is configured
    if (this.mapboxToken) {
      const missing = queries.filter((q) => !resolved.has(q.id));
      const fallbackPromises = missing.slice(0, 8).map(async (q) => {
        const geocoded = await this.geocodeIntersectionMapbox(q, jurisdiction);
        if (geocoded.length > 0) {
          resolved.set(q.id, geocoded);
        }
      });
      await Promise.all(fallbackPromises);
    }

    return resolved;
  }

  private async searchNominatimJurisdiction(
    query: string,
    stateMatchers: string[],
    countyLower: string,
    biasCenter: LonLatCoordinate | null
  ): Promise<ResolvedJurisdiction | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GEOCODER_TIMEOUT_MS);
    try {
      const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&limit=5&q=${encodeURIComponent(query)}`;
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (typeof window === 'undefined') {
        headers['User-Agent'] = 'geojson.io-zoning-digitizer/1.0';
      }
      const res = await fetch(url, {
        headers,
        signal: controller.signal
      });
      if (!res.ok) return null;

      const items = (await res.json()) as NominatimItem[];
      if (!Array.isArray(items) || items.length === 0) return null;

      let best: { item: NominatimItem; score: number } | null = null;
      for (const item of items) {
        const lat = Number(item.lat);
        const lon = Number(item.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;

        const text =
          `${item.display_name ?? ''} ${Object.values(item.address ?? {}).join(' ')}`.toLowerCase();

        if (
          stateMatchers.length > 0 &&
          !stateMatchers.some((st) =>
            new RegExp(`\\b${escapeOverpassRegex(st)}\\b`, 'i').test(text)
          )
        ) {
          continue;
        }

        let score = (item.importance ?? 0.4) * 10;
        const itemCategory = item.category ?? item.class;
        if (itemCategory === 'boundary' || itemCategory === 'place') score += 5;
        if (countyLower && text.includes(countyLower)) score += 4;
        if (biasCenter) {
          const distKm =
            haversineDistanceMeters({ lon, lat }, biasCenter) / 1000;
          if (distKm < 50) score += 4;
          else if (distKm < 150) score += 1.5;
        }

        if (!best || score > best.score) {
          best = { item, score };
        }
      }

      if (!best) return null;
      const lat = Number(best.item.lat);
      const lon = Number(best.item.lon);
      const rawBbox = best.item.boundingbox;
      const baseBounds: GeoBoundingBox =
        rawBbox && rawBbox.length === 4
          ? {
              south: Number(rawBbox[0]),
              north: Number(rawBbox[1]),
              west: Number(rawBbox[2]),
              east: Number(rawBbox[3])
            }
          : {
              west: lon - 0.03,
              east: lon + 0.03,
              south: lat - 0.025,
              north: lat + 0.025
            };

      return {
        displayName: best.item.display_name ?? query,
        center: { lon, lat },
        bbox: expandJurisdictionBbox(baseBounds),
        focusBbox: buildTightFocusBbox(baseBounds),
        source: 'nominatim'
      };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async searchMapboxJurisdiction(
    query: string,
    stateMatchers: string[],
    countyLower: string,
    biasCenter: LonLatCoordinate | null
  ): Promise<ResolvedJurisdiction | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GEOCODER_TIMEOUT_MS);
    try {
      const proximityParam = biasCenter
        ? `&proximity=${biasCenter.lon},${biasCenter.lat}`
        : '';
      const url = `https://api.mapbox.com/search/geocode/v6/forward?q=${encodeURIComponent(query)}&types=place,locality,district,postcode&limit=5${proximityParam}&access_token=${encodeURIComponent(this.mapboxToken)}`;
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) return null;

      const data = (await res.json()) as { features?: MapboxV6Feature[] };
      const features = data.features ?? [];
      for (const feat of features) {
        const coords = feat.geometry?.coordinates;
        if (!coords || coords.length < 2) continue;
        const [lon, lat] = coords;
        const label =
          feat.properties?.full_address ||
          [feat.properties?.name, feat.properties?.place_formatted]
            .filter(Boolean)
            .join(', ') ||
          query;
        const lower = label.toLowerCase();

        if (
          stateMatchers.length > 0 &&
          !stateMatchers.some((st) =>
            new RegExp(`\\b${escapeOverpassRegex(st)}\\b`, 'i').test(lower)
          )
        ) {
          continue;
        }
        if (
          countyLower &&
          features.length > 1 &&
          !lower.includes(countyLower) &&
          features.some((f) =>
            (f.properties?.full_address ?? '')
              .toLowerCase()
              .includes(countyLower)
          )
        ) {
          continue;
        }

        const rawBbox = feat.bbox;
        const baseBounds: GeoBoundingBox =
          rawBbox && rawBbox.length === 4
            ? {
                west: rawBbox[0],
                south: rawBbox[1],
                east: rawBbox[2],
                north: rawBbox[3]
              }
            : {
                west: lon - 0.03,
                east: lon + 0.03,
                south: lat - 0.025,
                north: lat + 0.025
              };

        return {
          displayName: label,
          center: { lon, lat },
          bbox: expandJurisdictionBbox(baseBounds),
          focusBbox: buildTightFocusBbox(baseBounds),
          source: 'mapbox'
        };
      }

      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchOverpassRoads(
    queries: ReadonlyArray<StreetIntersectionQuery>,
    bbox: GeoBoundingBox
  ): Promise<OsmRoadWay[]> {
    const regex = buildOverpassStreetRegex(queries);
    if (!regex) return [];

    const wantsRail = queries.some(
      (q) =>
        RAILWAY_HINT_REGEX.test(q.street1) || RAILWAY_HINT_REGEX.test(q.street2)
    );
    const bboxStr = `${bbox.south.toFixed(5)},${bbox.west.toFixed(5)},${bbox.north.toFixed(5)},${bbox.east.toFixed(5)}`;
    const railClause = wantsRail
      ? `way["railway"~"^(rail|light_rail|subway|tram)$"][~"^(name|ref)$"~"${regex}",i](${bboxStr});`
      : '';
    const overpassQl = `[out:json][timeout:14];(way["highway"][~"^(name|ref|alt_name|official_name)$"~"${regex}",i](${bboxStr});${railClause});out body geom;`;
    const cachedWays = this.overpassCache.get(overpassQl);
    if (cachedWays) {
      return cachedWays;
    }

    for (const endpoint of OVERPASS_ENDPOINTS) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), OVERPASS_TIMEOUT_MS);
      try {
        const overpassHeaders: Record<string, string> = {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8'
        };
        if (typeof window === 'undefined') {
          overpassHeaders['User-Agent'] = 'geojson.io-zoning-digitizer/1.0';
        }
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: overpassHeaders,
          body: `data=${encodeURIComponent(overpassQl)}`,
          signal: controller.signal
        });
        if (!res.ok) continue;

        const payload = (await res.json()) as { elements?: OsmRoadWay[] };
        if (Array.isArray(payload.elements)) {
          if (payload.elements.length > 0) {
            if (this.overpassCache.size >= 16) {
              const oldestKey = this.overpassCache.keys().next().value;
              if (oldestKey !== undefined) {
                this.overpassCache.delete(oldestKey);
              }
            }
            this.overpassCache.set(overpassQl, payload.elements);
          }
          return payload.elements;
        }
      } catch {
        // Try backup Overpass mirror
      } finally {
        clearTimeout(timer);
      }
    }

    return [];
  }

  private async geocodeIntersectionMapbox(
    query: StreetIntersectionQuery,
    jurisdiction: ResolvedJurisdiction
  ): Promise<GroundedIntersectionCandidate[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GEOCODER_TIMEOUT_MS);
    try {
      const regionSuffix = formatShortJurisdictionContext(jurisdiction);
      const searchStr = regionSuffix
        ? `${query.street1} and ${query.street2}, ${regionSuffix}`
        : `${query.street1} and ${query.street2}`;
      const { west, south, east, north } = jurisdiction.bbox;
      const proximity = `${jurisdiction.center.lon.toFixed(5)},${jurisdiction.center.lat.toFixed(5)}`;
      const url = `https://api.mapbox.com/search/geocode/v6/forward?q=${encodeURIComponent(searchStr)}&bbox=${west},${south},${east},${north}&proximity=${proximity}&types=address,street&limit=3&access_token=${encodeURIComponent(this.mapboxToken)}`;
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) return [];

      const data = (await res.json()) as { features?: MapboxV6Feature[] };
      const q1 = parseStreetSignature(query.street1);
      const q2 = parseStreetSignature(query.street2);
      const candidates: GroundedIntersectionCandidate[] = [];

      for (const feat of data.features ?? []) {
        const coords = feat.geometry?.coordinates ?? feat.center;
        if (!coords || coords.length < 2) continue;
        const [lon, lat] = coords;
        if (lon < west || lon > east || lat < south || lat > north) continue;

        const label =
          feat.properties?.full_address ||
          [feat.properties?.name, feat.properties?.place_formatted]
            .filter(Boolean)
            .join(', ') ||
          feat.place_name ||
          '';
        const placeName = label.toLowerCase();

        const mentionsFirst = q1.some(
          (s) =>
            (s.core && placeName.includes(s.core)) ||
            s.routes.some((r) =>
              new RegExp(
                `(^|[^0-9])${escapeOverpassRegex(r.number)}([^0-9]|$)`
              ).test(placeName)
            )
        );
        const mentionsSecond = q2.some(
          (s) =>
            (s.core && placeName.includes(s.core)) ||
            s.routes.some((r) =>
              new RegExp(
                `(^|[^0-9])${escapeOverpassRegex(r.number)}([^0-9]|$)`
              ).test(placeName)
            )
        );

        const isIntersectionLabel = /\s(?:&|and|at|\/)\s/i.test(
          feat.properties?.name ?? label
        );

        if (!mentionsFirst && !mentionsSecond) continue;
        if (
          !(mentionsFirst && mentionsSecond) &&
          !isIntersectionLabel &&
          (feat.relevance ?? 0) < 0.85
        ) {
          continue;
        }

        candidates.push({
          lon,
          lat,
          source: 'mapbox_geocoder',
          confidence: mentionsFirst && mentionsSecond ? 0.82 : 0.64,
          matchedNames: label || `${query.street1} & ${query.street2}`
        });
      }

      return candidates;
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Shared default geocoder instance. */
export const defaultGeorefGeocoder: GeorefGeocoder =
  new DefaultGeorefGeocoder();
