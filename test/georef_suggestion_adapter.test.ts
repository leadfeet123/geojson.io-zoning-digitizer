/* eslint-disable @typescript-eslint/require-await */
import {
  createDefaultGeorefSuggestionAdapter,
  extractResponseText,
  GeminiGeorefSuggestionAdapter,
  HeuristicGeorefSuggestionAdapter,
  parseGeorefSuggestionResponse,
  parseStructuredGeminiLandmarks,
  RemoteGeorefSuggestionAdapter,
  resolveGeorefSuggestionSource
} from 'app/lib/georef_suggestion_adapter';
import type { GeorefGeocoder } from 'app/lib/georef_geocoder';
import { transformPoint, type AffineTransform } from 'app/lib/transform_engine';
import { afterEach, describe, expect, it, vi } from 'vitest';

const generateContentMock = vi.fn();
const getGenerativeModelMock = vi.fn();

vi.mock('@google/generative-ai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google/generative-ai')>();
  return {
    ...actual,
    GoogleGenerativeAI: class {
      getGenerativeModel(params: unknown) {
        getGenerativeModelMock(params);
        return {
          generateContent: generateContentMock
        };
      }
    }
  };
});

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  generateContentMock.mockReset();
  getGenerativeModelMock.mockReset();
});

describe('georef_suggestion_adapter', () => {
  it('returns 4 suggestions scoped to the requested page', async () => {
    const adapter = new HeuristicGeorefSuggestionAdapter();

    const suggestions = await adapter.suggestPoints({
      page: 3,
      mapCenter: { lon: -122.45, lat: 37.76 },
      mapBounds: {
        west: -122.52,
        south: 37.7,
        east: -122.39,
        north: 37.82
      }
    });

    expect(suggestions).toHaveLength(4);
    expect(suggestions.every((s) => s.pdf.page === 3)).toBe(true);
    expect(
      suggestions.every((s) => s.confidence >= 0 && s.confidence <= 1)
    ).toBe(true);
  });

  it('forwards Gemini key header to remote suggestion endpoint when configured', async () => {
    const fetchMock = vi.fn(async () =>
      Promise.resolve({
        ok: true,
        json: async () => ({
          suggestions: [
            {
              pdf: { x: 10, y: 20, page: 1 },
              map: { lon: -122.4, lat: 37.7 },
              confidence: 0.77,
              rationale: 'test'
            }
          ]
        })
      })
    ) as unknown as typeof fetch;

    globalThis.fetch = fetchMock;

    const adapter = new RemoteGeorefSuggestionAdapter(
      'https://example.com/suggest',
      'gemini-key'
    );

    const suggestions = await adapter.suggestPoints({
      page: 1,
      mapCenter: { lon: -122.45, lat: 37.76 },
      mapBounds: {
        west: -122.52,
        south: 37.7,
        east: -122.39,
        north: 37.82
      }
    });

    expect(suggestions).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.com/suggest',
      expect.objectContaining({
        headers: expect.objectContaining({
          'Content-Type': 'application/json',
          'X-Gemini-Api-Key': 'gemini-key'
        })
      })
    );
  });

  it('omits Gemini key header when no key is configured', async () => {
    const fetchMock = vi.fn(async () =>
      Promise.resolve({
        ok: true,
        json: async () => ({ suggestions: [] })
      })
    ) as unknown as typeof fetch;

    globalThis.fetch = fetchMock;

    const adapter = new RemoteGeorefSuggestionAdapter(
      'https://example.com/suggest'
    );

    await adapter.suggestPoints({
      page: 1,
      mapCenter: { lon: -122.45, lat: 37.76 },
      mapBounds: {
        west: -122.52,
        south: 37.7,
        east: -122.39,
        north: 37.82
      }
    });

    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.com/suggest',
      expect.objectContaining({
        headers: {
          'Content-Type': 'application/json'
        }
      })
    );
  });

  it('parses model georef suggestions and clamps confidence', () => {
    const parsed = parseGeorefSuggestionResponse(
      JSON.stringify({
        suggestions: [
          {
            pdf: { x: 100, y: 200 },
            map: { lon: -122.4, lat: 37.7 },
            confidence: 1.4,
            rationale: 'corner candidate'
          },
          {
            pdf: { x: 300, y: 400, page: 9 },
            map: { lon: -122.3, lat: 37.8 },
            confidence: -0.2,
            rationale: 'edge candidate'
          }
        ]
      }),
      3
    );

    expect(parsed).toHaveLength(2);
    expect(parsed[0].pdf.page).toBe(3);
    expect(parsed[0].confidence).toBe(1);
    expect(parsed[1].pdf.page).toBe(9);
    expect(parsed[1].confidence).toBe(0);
  });

  it('falls back to heuristic suggestions when Gemini key is missing', async () => {
    const adapter = new GeminiGeorefSuggestionAdapter('');

    const suggestions = await adapter.suggestPoints({
      page: 2,
      mapCenter: { lon: -122.45, lat: 37.76 },
      mapBounds: {
        west: -122.52,
        south: 37.7,
        east: -122.39,
        north: 37.82
      }
    });

    expect(suggestions).toHaveLength(4);
    expect(suggestions.every((suggestion) => suggestion.pdf.page === 2)).toBe(
      true
    );
  });

  it('resolves source label in proxy -> gemini -> heuristic order', () => {
    expect(resolveGeorefSuggestionSource('https://proxy.example', 'key')).toBe(
      'Proxy'
    );
    expect(resolveGeorefSuggestionSource('', 'key')).toBe('Gemini');
    expect(resolveGeorefSuggestionSource('', '')).toBe('Heuristic');
  });

  it('selects concrete adapter in proxy -> gemini -> heuristic order', () => {
    const proxyAdapter = createDefaultGeorefSuggestionAdapter(
      'https://proxy.example',
      'key'
    );
    const geminiAdapter = createDefaultGeorefSuggestionAdapter('', 'key');
    const heuristicAdapter = createDefaultGeorefSuggestionAdapter('', '');

    expect(proxyAdapter).toBeInstanceOf(RemoteGeorefSuggestionAdapter);
    expect(geminiAdapter).toBeInstanceOf(GeminiGeorefSuggestionAdapter);
    expect(heuristicAdapter).toBeInstanceOf(HeuristicGeorefSuggestionAdapter);
  });

  it('parses native Gemini [y, x] 0..1000 spatial landmark coordinates accurately', () => {
    const { context, landmarks } = parseStructuredGeminiLandmarks(
      JSON.stringify({
        geographic_context: {
          municipality: 'Champaign',
          county: 'Champaign County',
          state: 'IL',
          country: 'USA',
          identified_region: 'Champaign, IL',
          north_up: true
        },
        landmarks: [
          {
            street_1: 'W Springfield Ave',
            street_2: 'S Neil St',
            point_2d: [250, 750], // y=250 -> 0.25, x=750 -> 0.75
            approximate_lon: -88.24,
            approximate_lat: 40.11,
            confidence: 0.9,
            rationale: 'Intersection'
          }
        ]
      }),
      1
    );

    expect(context.municipality).toBe('Champaign');
    expect(landmarks).toHaveLength(1);
    expect(landmarks[0].normY).toBeCloseTo(0.25, 5);
    expect(landmarks[0].normX).toBeCloseTo(0.75, 5);
  });

  it('grounds Gemini landmarks against road-network intersections, rejects outliers, and returns unscaled PDF points', async () => {
    // True North-up map in Champaign, IL on an 800x600pt PDF page (while map viewport is in New York!)
    const trueTransform: AffineTransform = {
      type: 'affine',
      lon: { a: 0.0000587, b: 0, c: -88.26 },
      lat: { d: 0, e: -0.0000449, f: 40.13 }
    };

    const p1 = { x: 120, y: 120 }; // point_2d: [200, 150]
    const p2 = { x: 640, y: 120 }; // point_2d: [200, 800]
    const p3 = { x: 120, y: 480 }; // point_2d: [800, 150]
    const p4 = { x: 640, y: 480 }; // point_2d: [800, 800]

    generateContentMock.mockResolvedValueOnce({
      response: {
        text: () =>
          JSON.stringify({
            geographic_context: {
              municipality: 'City of Champaign',
              county: 'Champaign County',
              state: 'IL',
              country: 'USA',
              identified_region: 'Champaign, Champaign County, IL',
              north_up: true
            },
            landmarks: [
              {
                street_1: 'W Bradley Ave',
                street_2: 'N Mattis Ave',
                point_2d: [200, 150],
                // Deliberately wrong LLM approximate GPS (off by ~5 km!)
                approximate_lon: -88.31,
                approximate_lat: 40.16,
                confidence: 0.9,
                rationale: 'NW intersection'
              },
              {
                street_1: 'E Bradley Ave',
                street_2: 'N Neil St',
                point_2d: [200, 800],
                approximate_lon: -88.19,
                approximate_lat: 40.16,
                confidence: 0.9,
                rationale: 'NE intersection'
              },
              {
                street_1: 'W Kirby Ave',
                street_2: 'S Mattis Ave',
                point_2d: [800, 150],
                approximate_lon: -88.31,
                approximate_lat: 40.07,
                confidence: 0.9,
                rationale: 'SW intersection'
              },
              {
                street_1: 'E Kirby Ave',
                street_2: 'S Neil St',
                point_2d: [800, 800],
                approximate_lon: -88.19,
                approximate_lat: 40.07,
                confidence: 0.9,
                rationale: 'SE intersection'
              },
              {
                // Outlier 5th landmark matched to wrong street miles away
                street_1: 'WChurch St',
                street_2: 'Wrong Rd',
                point_2d: [500, 500],
                approximate_lon: -88.25,
                approximate_lat: 40.11,
                confidence: 0.95,
                rationale: 'Bad landmark'
              }
            ]
          })
      }
    });

    const mockGeocoder: GeorefGeocoder = {
      resolveJurisdiction: vi.fn(async () => ({
        displayName: 'Champaign, Champaign County, Illinois, USA',
        center: { lon: -88.2434, lat: 40.1164 },
        bbox: { west: -88.33, south: 40.05, east: -88.18, north: 40.18 },
        source: 'nominatim' as const
      })),
      resolveIntersections: vi.fn(async () => {
        const map = new Map();
        map.set('lm-0', [
          {
            ...transformPoint(trueTransform, p1),
            source: 'osm_intersection',
            confidence: 0.94,
            matchedNames: 'W Bradley Ave & N Mattis Ave'
          }
        ]);
        map.set('lm-1', [
          {
            ...transformPoint(trueTransform, p2),
            source: 'osm_intersection',
            confidence: 0.94,
            matchedNames: 'E Bradley Ave & N Neil St'
          }
        ]);
        map.set('lm-2', [
          {
            ...transformPoint(trueTransform, p3),
            source: 'osm_intersection',
            confidence: 0.94,
            matchedNames: 'W Kirby Ave & S Mattis Ave'
          }
        ]);
        map.set('lm-3', [
          {
            ...transformPoint(trueTransform, p4),
            source: 'osm_intersection',
            confidence: 0.94,
            matchedNames: 'E Kirby Ave & S Neil St'
          }
        ]);
        map.set('lm-4', [
          {
            lon: -88.11,
            lat: 40.25, // Outlier 15 km away
            source: 'osm_intersection',
            confidence: 0.94,
            matchedNames: 'Wrong Rd'
          }
        ]);
        return map;
      })
    };

    const adapter = new GeminiGeorefSuggestionAdapter(
      'test-api-key',
      undefined,
      mockGeocoder
    );

    // Note: imageWidth/imageHeight are zoomed canvas pixels (1600x1200), while unscaled PDF page is 800x600!
    // And user's mapBounds are in New York (-74.0, 40.7), nowhere near Champaign, IL!
    const suggestions = await adapter.suggestPoints({
      page: 1,
      mapCenter: { lon: -74.006, lat: 40.7128 },
      mapBounds: { west: -74.1, south: 40.6, east: -73.9, north: 40.8 },
      imageWidth: 1600,
      imageHeight: 1200,
      pdfPageWidth: 800,
      pdfPageHeight: 600
    });

    expect(suggestions).toHaveLength(4);
    expect(suggestions.every((s) => s.provenance === 'gemini_grounded')).toBe(
      true
    );
    // Must not include the outlier at -88.11, 40.25 or NYC coordinates
    expect(suggestions.every((s) => s.map.lon < -88.2)).toBe(true);
    // Must return unscaled PDF coordinates (within 800x600, e.g. x=120 and x=640, NOT 1280)
    const xs = suggestions.map((s) => s.pdf.x).sort((a, b) => a - b);
    expect(xs).toEqual([120, 120, 640, 640]);
    const expectedNw = transformPoint(trueTransform, p1);
    const nw = suggestions.find((s) => s.pdf.x === 120 && s.pdf.y === 120);
    expect(nw?.map.lon).toBeCloseTo(expectedNw.lon, 6);
    expect(nw?.map.lat).toBeCloseTo(expectedNw.lat, 6);
  });

  it('uses embedded GeoPDF control points directly when available', async () => {
    const adapter = new GeminiGeorefSuggestionAdapter('test-api-key');
    const suggestions = await adapter.suggestPoints({
      page: 1,
      mapCenter: { lon: 0, lat: 0 },
      mapBounds: { west: -10, south: -10, east: 10, north: 10 },
      extractedContext: {
        page: 1,
        pdfPageWidth: 792,
        pdfPageHeight: 612,
        embeddedGeoPoints: [
          { pdf: { x: 50, y: 50 }, map: { lon: -88.27, lat: 40.125 } },
          { pdf: { x: 742, y: 50 }, map: { lon: -88.218, lat: 40.125 } },
          { pdf: { x: 742, y: 562 }, map: { lon: -88.218, lat: 40.095 } },
          { pdf: { x: 50, y: 562 }, map: { lon: -88.27, lat: 40.095 } }
        ],
        titleTextCandidates: [],
        streetTextItems: [],
        allTextItems: []
      }
    });

    expect(generateContentMock).not.toHaveBeenCalled();
    expect(suggestions).toHaveLength(4);
    expect(suggestions[0].provenance).toBe('geopdf');
    expect(suggestions[0].confidence).toBeGreaterThan(0.95);
  });

  it('strips thinking summary parts from Gemini responses before JSON parsing', () => {
    const jsonPayload = JSON.stringify({
      geographic_context: {
        municipality: 'Evanston',
        county: 'Unknown',
        state: 'IL',
        country: 'USA',
        identified_region: 'Evanston, IL',
        north_up: true
      },
      landmarks: [
        {
          street_1: 'Dempster St',
          street_2: 'Dodge Ave',
          point_2d: [420, 610],
          approximate_lon: -87.7,
          approximate_lat: 42.04,
          confidence: 0.85,
          rationale: 'Central arterial intersection'
        }
      ]
    });

    const extracted = extractResponseText({
      text: () => `Thinking process: let me inspect the map...\n${jsonPayload}`,
      candidates: [
        {
          content: {
            parts: [
              {
                thought: true,
                text: 'Thinking process: let me inspect the map...'
              },
              { text: jsonPayload }
            ]
          }
        }
      ]
    });

    const { context, landmarks } = parseStructuredGeminiLandmarks(extracted, 1);
    expect(context.municipality).toBe('Evanston');
    expect(context.county).toBeUndefined();
    expect(landmarks).toHaveLength(1);
    expect(landmarks[0].normX).toBeCloseTo(0.61, 5);
    expect(landmarks[0].normY).toBeCloseTo(0.42, 5);
  });

  it('falls back from paid-tier gemini-4-neon (429/403) to gemini-4-hydrogen and omits deprecated temperature on Gemini 4', async () => {
    const trueTransform: AffineTransform = {
      type: 'affine',
      lon: { a: 0.0000587, b: 0, c: -88.26 },
      lat: { d: 0, e: -0.0000449, f: 40.13 }
    };

    const p1 = { x: 120, y: 120 };
    const p2 = { x: 640, y: 120 };
    const p3 = { x: 120, y: 480 };

    // First model (gemini-4-neon) fails with free-tier 429 quota error; second (gemini-4-hydrogen) succeeds
    generateContentMock
      .mockRejectedValueOnce(
        new Error(
          '429 RESOURCE_EXHAUSTED: Gemini 4 Neon is not available on the free tier'
        )
      )
      .mockResolvedValueOnce({
        response: {
          text: () => 'ignored when non-thought parts exist',
          candidates: [
            {
              content: {
                parts: [
                  { thought: true, text: 'Examining streets...' },
                  {
                    text: JSON.stringify({
                      geographic_context: {
                        municipality: 'Champaign',
                        county: 'Unknown',
                        state: 'Illinois (IL)',
                        country: 'USA',
                        identified_region: 'Champaign, IL',
                        north_up: true
                      },
                      landmarks: [
                        {
                          street_1: 'W Bradley Ave',
                          street_2: 'N Mattis Ave',
                          point_2d: [200, 150],
                          approximate_lon: -88.25,
                          approximate_lat: 40.12,
                          confidence: 0.9,
                          rationale: 'NW'
                        },
                        {
                          street_1: 'E Bradley Ave',
                          street_2: 'N Neil St',
                          point_2d: [200, 800],
                          approximate_lon: -88.22,
                          approximate_lat: 40.12,
                          confidence: 0.9,
                          rationale: 'NE'
                        },
                        {
                          street_1: 'W Kirby Ave',
                          street_2: 'S Mattis Ave',
                          point_2d: [800, 150],
                          approximate_lon: -88.25,
                          approximate_lat: 40.1,
                          confidence: 0.9,
                          rationale: 'SW'
                        }
                      ]
                    })
                  }
                ]
              }
            }
          ]
        }
      });

    const mockGeocoder: GeorefGeocoder = {
      resolveJurisdiction: vi.fn(async () => ({
        displayName: 'Champaign, Illinois, USA',
        center: { lon: -88.2434, lat: 40.1164 },
        bbox: { west: -88.33, south: 40.05, east: -88.18, north: 40.18 },
        source: 'mapbox' as const
      })),
      resolveIntersections: vi.fn(async () => {
        const m = new Map();
        m.set('lm-0', [
          {
            ...transformPoint(trueTransform, p1),
            source: 'osm_intersection',
            confidence: 0.94,
            matchedNames: 'W Bradley Ave & N Mattis Ave'
          }
        ]);
        m.set('lm-1', [
          {
            ...transformPoint(trueTransform, p2),
            source: 'osm_intersection',
            confidence: 0.94,
            matchedNames: 'E Bradley Ave & N Neil St'
          }
        ]);
        m.set('lm-2', [
          {
            ...transformPoint(trueTransform, p3),
            source: 'osm_intersection',
            confidence: 0.94,
            matchedNames: 'W Kirby Ave & S Mattis Ave'
          }
        ]);
        return m;
      })
    };

    const adapter = new GeminiGeorefSuggestionAdapter(
      'free-tier-key',
      undefined,
      mockGeocoder
    );

    const suggestions = await adapter.suggestPoints({
      page: 1,
      mapCenter: { lon: -74.006, lat: 40.7128 },
      mapBounds: { west: -74.1, south: 40.6, east: -73.9, north: 40.8 },
      pdfPageWidth: 800,
      pdfPageHeight: 600
    });

    expect(getGenerativeModelMock).toHaveBeenCalledTimes(2);
    const firstCall = getGenerativeModelMock.mock.calls[0][0] as {
      model: string;
      generationConfig: Record<string, unknown>;
    };
    const secondCall = getGenerativeModelMock.mock.calls[1][0] as {
      model: string;
      generationConfig: Record<string, unknown>;
    };
    expect(firstCall.model).toBe('gemini-4-neon');
    expect(firstCall.generationConfig.temperature).toBeUndefined();
    expect(firstCall.generationConfig.thinkingConfig).toEqual({
      thinkingLevel: 'LOW'
    });
    expect(secondCall.model).toBe('gemini-4-hydrogen');
    expect(suggestions).toHaveLength(3);
    expect(suggestions.every((s) => s.provenance === 'gemini_grounded')).toBe(
      true
    );
  });

  it('preserves Gemini located intersections instead of falling back to 4 viewport corners when road grounding returns empty', async () => {
    generateContentMock.mockResolvedValueOnce({
      response: {
        text: () =>
          JSON.stringify({
            geographic_context: {
              municipality: 'Urbana',
              county: 'Champaign County',
              state: 'IL',
              country: 'USA',
              identified_region: 'Urbana, IL',
              north_up: true
            },
            landmarks: [
              {
                street_1: 'W University Ave',
                street_2: 'N Lincoln Ave',
                point_2d: [310, 290],
                approximate_lon: -88.219,
                approximate_lat: 40.116,
                confidence: 0.85,
                rationale: 'University & Lincoln'
              },
              {
                street_1: 'E Main St',
                street_2: 'N Vine St',
                point_2d: [470, 560],
                approximate_lon: -88.204,
                approximate_lat: 40.111,
                confidence: 0.82,
                rationale: 'Main & Vine'
              },
              {
                street_1: 'E Florida Ave',
                street_2: 'S Philo Rd',
                point_2d: [740, 710],
                approximate_lon: -88.191,
                approximate_lat: 40.098,
                confidence: 0.8,
                rationale: 'Florida & Philo'
              }
            ]
          })
      }
    });

    const failingGeocoder: GeorefGeocoder = {
      resolveJurisdiction: vi.fn(async () => null),
      resolveIntersections: vi.fn(async () => new Map())
    };

    const adapter = new GeminiGeorefSuggestionAdapter(
      'test-key',
      undefined,
      failingGeocoder
    );

    // Viewport is in San Francisco — must NOT return 4 SF viewport corners!
    const suggestions = await adapter.suggestPoints({
      page: 1,
      mapCenter: { lon: -122.45, lat: 37.76 },
      mapBounds: { west: -122.52, south: 37.7, east: -122.39, north: 37.82 },
      pdfPageWidth: 800,
      pdfPageHeight: 600
    });

    expect(suggestions).toHaveLength(3);
    expect(suggestions.every((s) => s.provenance === 'gemini_estimated')).toBe(
      true
    );
    // All estimated suggestions stay honestly below 0.5 confidence for user review
    expect(suggestions.every((s) => s.confidence < 0.5)).toBe(true);
    // Coordinates are in Urbana, IL (around -88.2, 40.1), NOT San Francisco (-122.45)
    expect(
      suggestions.every((s) => s.map.lon > -88.3 && s.map.lon < -88.1)
    ).toBe(true);
    // PDF points reflect Gemini's actual intersection positions, NOT 0.22/0.78 corners
    expect(suggestions.some((s) => Math.abs(s.pdf.x - 232) < 1)).toBe(true);
    // Cluster fallback should also have attempted intersection grounding around Urbana
    expect(failingGeocoder.resolveIntersections).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ source: 'model_estimate' })
    );
  });

  it('auto-recovers when a model returns [x, y] instead of [y, x] against grounded intersections', async () => {
    const trueTransform: AffineTransform = {
      type: 'affine',
      lon: { a: 0.0000587, b: 0, c: -88.26 },
      lat: { d: 0, e: -0.0000449, f: 40.13 }
    };

    // True unscaled PDF positions on 1000x1000 square page -> normX, normY
    const p1 = { x: 150, y: 200 };
    const p2 = { x: 800, y: 200 };
    const p3 = { x: 150, y: 800 };
    const p4 = { x: 800, y: 800 };

    // Model mistakenly outputs [x, y] instead of [y, x]
    generateContentMock.mockResolvedValue({
      response: {
        text: () =>
          JSON.stringify({
            geographic_context: {
              municipality: 'Champaign',
              county: 'Champaign County',
              state: 'IL',
              country: 'USA',
              identified_region: 'Champaign, IL',
              north_up: true
            },
            landmarks: [
              {
                street_1: 'A St',
                street_2: 'B St',
                point_2d: [150, 200], // swapped!
                approximate_lon: -88.25,
                approximate_lat: 40.12,
                confidence: 0.9,
                rationale: 'NW'
              },
              {
                street_1: 'A St',
                street_2: 'C St',
                point_2d: [800, 200], // swapped!
                approximate_lon: -88.21,
                approximate_lat: 40.12,
                confidence: 0.9,
                rationale: 'NE'
              },
              {
                street_1: 'D St',
                street_2: 'B St',
                point_2d: [150, 800], // swapped!
                approximate_lon: -88.25,
                approximate_lat: 40.09,
                confidence: 0.9,
                rationale: 'SW'
              },
              {
                street_1: 'D St',
                street_2: 'C St',
                point_2d: [800, 800], // swapped!
                approximate_lon: -88.21,
                approximate_lat: 40.09,
                confidence: 0.9,
                rationale: 'SE'
              }
            ]
          })
      }
    });

    const mockGeocoder: GeorefGeocoder = {
      resolveJurisdiction: vi.fn(async () => ({
        displayName: 'Champaign, IL',
        center: { lon: -88.24, lat: 40.11 },
        bbox: { west: -88.33, south: 40.05, east: -88.18, north: 40.18 },
        source: 'mapbox' as const
      })),
      resolveIntersections: vi.fn(async () => {
        const m = new Map();
        [p1, p2, p3, p4].forEach((pt, idx) => {
          m.set(`lm-${idx}`, [
            {
              ...transformPoint(trueTransform, pt),
              source: 'osm_intersection',
              confidence: 0.94,
              matchedNames: `Intersection ${idx + 1}`
            }
          ]);
        });
        return m;
      })
    };

    const adapter = new GeminiGeorefSuggestionAdapter(
      'test-key',
      undefined,
      mockGeocoder
    );

    const suggestions = await adapter.suggestPoints({
      page: 1,
      mapCenter: { lon: -74, lat: 40.7 },
      mapBounds: { west: -74.1, south: 40.6, east: -73.9, north: 40.8 },
      pdfPageWidth: 1000,
      pdfPageHeight: 1000
    });

    expect(suggestions).toHaveLength(4);
    expect(suggestions.every((s) => s.provenance === 'gemini_grounded')).toBe(
      true
    );
    const nw = suggestions.find((s) => s.pdf.x === 150 && s.pdf.y === 200);
    expect(nw).toBeDefined();
    expect(nw!.map.lon).toBeCloseTo(transformPoint(trueTransform, p1).lon, 6);

    const filtered = await adapter.suggestPoints({
      page: 1,
      mapCenter: { lon: -74, lat: 40.7 },
      mapBounds: { west: -74.1, south: 40.6, east: -73.9, north: 40.8 },
      pdfPageWidth: 1000,
      pdfPageHeight: 1000,
      excludedRegions: [{ x: 140, y: 190, width: 20, height: 20 }]
    });
    expect(filtered).toHaveLength(3);
    expect(filtered.every((s) => s.provenance === 'gemini_grounded')).toBe(
      true
    );
    expect(filtered.some((s) => s.pdf.x === 150 && s.pdf.y === 200)).toBe(
      false
    );
  });

  it('attaches a sanitized diagnostic message when every Gemini model fails', async () => {
    generateContentMock.mockRejectedValue(
      new Error('401 API_KEY_INVALID: API key not valid')
    );

    const adapter = new GeminiGeorefSuggestionAdapter('bad-key');
    const suggestions = await adapter.suggestPoints({
      page: 1,
      mapCenter: { lon: -122.45, lat: 37.76 },
      mapBounds: { west: -122.52, south: 37.7, east: -122.39, north: 37.82 }
    });

    // Invalid API key should fail fast without retrying all 6 fallback models
    expect(getGenerativeModelMock).toHaveBeenCalledTimes(1);
    expect(suggestions).toHaveLength(4);
    expect(suggestions.every((s) => s.provenance === 'heuristic')).toBe(true);
    expect(suggestions[0].diagnosticMessage).toContain('API key');
  });

  it('filters out georeference suggestions falling inside excluded PDF regions', async () => {
    const adapter = new HeuristicGeorefSuggestionAdapter();
    // Default PDF dims 612x792 -> lower-left placeholder is near (134.64, 617.76)
    const suggestions = await adapter.suggestPoints({
      page: 1,
      mapCenter: { lon: -83.04, lat: 39.98 },
      mapBounds: { west: -83.08, south: 39.95, east: -83.0, north: 40.01 },
      excludedRegions: [{ x: 0, y: 500, width: 250, height: 292 }]
    });

    expect(suggestions).toHaveLength(3);
    expect(suggestions.every((s) => !(s.pdf.x <= 250 && s.pdf.y >= 500))).toBe(
      true
    );
  });

  it('normalizes image-pixel point_2d coordinates (>1000) and invokes onTargetRegionResolved with tight focusBbox', async () => {
    // Model returns pixel coordinates on a 1600x1200 image instead of 0..1000
    generateContentMock.mockResolvedValueOnce({
      response: {
        text: () =>
          JSON.stringify({
            geographic_context: {
              municipality: 'Grandview Heights',
              county: 'Franklin County',
              state: 'OH',
              country: 'USA',
              identified_region: 'Grandview Heights, OH',
              north_up: true
            },
            landmarks: [
              {
                street_1: 'Grandview Av',
                street_2: 'First Av',
                point_2d: [360, 800], // y=360/1200 (0.30), x=800/1600 (0.50)
                approximate_lon: -83.045,
                approximate_lat: 39.985,
                confidence: 0.88,
                rationale: 'Grandview & First'
              },
              {
                street_1: 'Northwest Blvd',
                street_2: 'Sixth Av',
                point_2d: [180, 1280], // x=1280 > 1000! Previously dropped!
                approximate_lon: -83.038,
                approximate_lat: 39.991,
                confidence: 0.86,
                rationale: 'Northwest & Sixth'
              },
              {
                street_1: 'Goodale Blvd',
                street_2: 'Urlin Av',
                point_2d: [1080, 320], // y=1080 > 1000! Previously dropped!
                approximate_lon: -83.055,
                approximate_lat: 39.972,
                confidence: 0.84,
                rationale: 'Goodale & Urlin'
              }
            ]
          })
      }
    });

    const resolvedRegions: Array<{
      displayName: string;
      bounds: { west: number; south: number; east: number; north: number };
    }> = [];

    const mockGeocoder: GeorefGeocoder = {
      resolveJurisdiction: vi.fn(async () => ({
        displayName: 'Grandview Heights, Franklin County, Ohio, United States',
        center: { lon: -83.045, lat: 39.982 },
        bbox: { west: -83.1, south: 39.93, east: -82.99, north: 40.03 },
        focusBbox: {
          west: -83.06,
          south: 39.968,
          east: -83.03,
          north: 39.994
        },
        source: 'nominatim' as const
      })),
      resolveIntersections: vi.fn(async () => new Map())
    };

    const adapter = new GeminiGeorefSuggestionAdapter(
      'test-key',
      undefined,
      mockGeocoder
    );

    const suggestions = await adapter.suggestPoints({
      page: 1,
      mapCenter: { lon: -83.0, lat: 39.96 },
      mapBounds: { west: -83.2, south: 39.85, east: -82.8, north: 40.1 },
      imageWidth: 1600,
      imageHeight: 1200,
      pdfPageWidth: 3456,
      pdfPageHeight: 2592,
      onTargetRegionResolved: (region) => {
        resolvedRegions.push(region);
      }
    });

    expect(resolvedRegions).toHaveLength(1);
    expect(resolvedRegions[0].bounds).toEqual({
      west: -83.06,
      south: 39.968,
      east: -83.03,
      north: 39.994
    });

    // All 3 pixel-space landmarks were preserved (NOT dropped into 4 corner placeholders!)
    expect(suggestions).toHaveLength(3);
    expect(suggestions.every((s) => s.provenance === 'gemini_estimated')).toBe(
      true
    );
    // x = (1280 / 1600) * 3456 = 2764.8, y = (180 / 1200) * 2592 = 388.8
    expect(
      suggestions.some(
        (s) => Math.abs(s.pdf.x - 2764.8) < 1 && Math.abs(s.pdf.y - 388.8) < 1
      )
    ).toBe(true);
  });

  it('recovers from [x, y] axis swap on North-up maps even when Overpass road grounding returns 0 matches', async () => {
    // Model returns [x, y] instead of [y, x], and road geocoder is offline
    generateContentMock.mockResolvedValueOnce({
      response: {
        text: () =>
          JSON.stringify({
            geographic_context: {
              municipality: 'Grandview Heights',
              state: 'OH',
              country: 'USA',
              north_up: true
            },
            landmarks: [
              {
                street_1: 'W First Av',
                street_2: 'Cambridge Blvd',
                point_2d: [150, 200], // intended x=150 (west), y=200 (north)
                approximate_lon: -83.056,
                approximate_lat: 39.988,
                confidence: 0.85,
                rationale: 'NW'
              },
              {
                street_1: 'E Fifth Av',
                street_2: 'oda Av',
                point_2d: [850, 220], // intended x=850 (east), y=220 (north)
                approximate_lon: -83.034,
                approximate_lat: 39.987,
                confidence: 0.85,
                rationale: 'NE'
              },
              {
                street_1: 'Goodale Blvd',
                street_2: 'Grandview Av',
                point_2d: [500, 860], // intended x=500 (mid), y=860 (south)
                approximate_lon: -83.045,
                approximate_lat: 39.971,
                confidence: 0.85,
                rationale: 'South'
              }
            ]
          })
      }
    });

    const offlineGeocoder: GeorefGeocoder = {
      resolveJurisdiction: vi.fn(async () => null),
      resolveIntersections: vi.fn(async () => new Map())
    };

    const adapter = new GeminiGeorefSuggestionAdapter(
      'test-key',
      undefined,
      offlineGeocoder
    );

    const suggestions = await adapter.suggestPoints({
      page: 1,
      mapCenter: { lon: -83.0, lat: 39.96 },
      mapBounds: { west: -83.2, south: 39.85, east: -82.8, north: 40.1 },
      pdfPageWidth: 1000,
      pdfPageHeight: 1000
    });

    expect(suggestions).toHaveLength(3);
    const ne = suggestions.find((s) => s.rationale.includes('NE'));
    expect(ne).toBeDefined();
    // Swapped back to x=850, y=220 rather than transposed x=220, y=850
    expect(ne!.pdf.x).toBeCloseTo(850, 1);
    expect(ne!.pdf.y).toBeCloseTo(220, 1);
  });
});
