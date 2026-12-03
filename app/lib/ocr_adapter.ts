import { GoogleGenerativeAI, SchemaType } from '@google/generative-ai';
import { aiEnv } from 'app/lib/env_ai';
import { logAiError } from 'app/lib/ai_logger';

const GEMINI_TIMEOUT_MS = 20_000;

/** Visual symbol style of a legend entry ('fill' = solid area fill, 'outline' = hollow border/overlay, 'line' = linear feature, 'hatch' = patterned fill). */
export type LegendSymbolType = 'fill' | 'outline' | 'line' | 'hatch';

/** Geometry source used for a legend zone when a parcel dataset is loaded. */
export type ZoneGeometrySource = 'parcel' | 'pdf_outline';

/** Single zoning entry extracted from a map legend. */
export interface LegendItem {
  color: string;
  code: string;
  description: string;
  /** Optional normalized [ymin, xmin, ymax, xmax] (0-1000) bounding box of the color swatch in the legend image. */
  swatch_box?: [number, number, number, number] | null;
  /** Optional visual style of the legend swatch; outline/line entries are excluded from solid-fill matching. */
  symbol_type?: LegendSymbolType | null;
  /** Optional provenance indicating how `color` was calibrated. */
  calibration_source?: 'vector' | 'pixel' | 'llm';
  /**
   * Optional per-zone geometry source override ('parcel' vs 'pdf_outline').
   * When omitted, high-density / apartment zones default to 'pdf_outline'.
   */
  geometry_source?: ZoneGeometrySource;
}

/** Structured legend extraction output including zones and parcel boundary line color. */
export interface LegendResult {
  zones: LegendItem[];
  boundary_line: string | null;
}

/**
 * Interface for OCR extraction services.
 */
export interface OcrAdapter {
  extractLegend(base64Image: string): Promise<LegendResult | null>;
}

/**
 * Parses raw JSON string returned by the OCR legend service into a LegendResult.
 */
export function parseLegendResponse(jsonStr: string): LegendResult | null {
  try {
    const parsed = JSON.parse(jsonStr);
    return parsed as LegendResult;
  } catch (error) {
    console.error('Failed to parse legend response JSON:', error);
    return null;
  }
}

/**
 * Gemini-based OCR Adapter for extracting structured legend rules.
 */
export class GeminiOcrAdapter implements OcrAdapter {
  async extractLegend(base64Image: string): Promise<LegendResult | null> {
    const apiKey = aiEnv.GEMINI_API_KEY;
    if (!apiKey) {
      console.warn('VITE_GEMINI_API_KEY is not set. Returning null legend.');
      return null;
    }

    const genAI = new GoogleGenerativeAI(apiKey);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);

    // The base64Image comes as a data URL (e.g., 'data:image/png;base64,...')
    // We need to strip the prefix for the API.
    const parts = base64Image.split(',');
    const mimeType = parts[0].match(/:(.*?);/)?.[1] || 'image/png';
    const base64Data = parts[1];

    try {
      const model = genAI.getGenerativeModel({
        model: aiEnv.GEMINI_MODEL,
        generationConfig: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: SchemaType.OBJECT,
            properties: {
              zones: {
                type: SchemaType.ARRAY,
                items: {
                  type: SchemaType.OBJECT,
                  properties: {
                    color: { type: SchemaType.STRING },
                    code: { type: SchemaType.STRING },
                    description: { type: SchemaType.STRING },
                    swatch_box: {
                      type: SchemaType.ARRAY,
                      nullable: true,
                      items: { type: SchemaType.NUMBER }
                    },
                    symbol_type: {
                      type: SchemaType.STRING,
                      nullable: true,
                      format: 'enum',
                      enum: ['fill', 'outline', 'line', 'hatch']
                    }
                  },
                  required: ['color', 'code', 'description']
                }
              },
              boundary_line: {
                type: SchemaType.STRING,
                nullable: true
              }
            },
            required: ['zones', 'boundary_line']
          }
        }
      });

      const imagePart = {
        inlineData: {
          data: base64Data,
          mimeType: mimeType
        }
      };

      const prompt =
        "Analyze this zoning legend carefully. Return a strict JSON object with two keys: 'zones' and 'boundary_line'. The 'zones' array must include ONLY zoning district rows (exclude non-zoning items such as municipal/corporate boundaries, neighboring cities or villages, community authority borders, parcel boundaries, street centerlines, pavement, roads, streams, or railroads). For each zoning row return: 'color' (hex code of the colored fill, or border color if outline-only — NEVER #FFFFFF for a hollow box), 'code' (short zoning code such as RS-1, C-2, M-1, PUD, GCMXD), 'description' (full zoning district name), 'swatch_box' (normalized [ymin, xmin, ymax, xmax] coordinates from 0 to 1000 tightly bounding ONLY that row's swatch rectangle, excluding label text), and 'symbol_type' ('fill' for a solid colored rectangle, 'outline' for a hollow colored/dashed border box with a white/blank interior such as an overlay boundary, 'hatch' for patterned/striped fill, or 'line' for a line symbol). The 'boundary_line' key must contain the hex color of parcel/lot boundary lines, or null if not shown.";

      const result = await model.generateContent([prompt, imagePart]);
      const response = result.response;
      const text = response.text();

      if (!text) {
        return null;
      }

      const jsonStr = text
        .replace(/^```json/m, '')
        .replace(/^```/m, '')
        .trim();

      return parseLegendResponse(jsonStr);
    } catch (error) {
      logAiError('ocr', error);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}

// Export a singleton instance
export const ocrAdapter = new GeminiOcrAdapter();
