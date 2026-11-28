/**
 * Centralized AI environment config. The default Gemini model accepts inline
 * image input for OCR, georeference suggestions, and polygon validation.
 */
export const aiEnv = {
  GEOREF_SUGGESTION_PROXY_URL:
    import.meta.env.VITE_GEOREF_SUGGESTION_PROXY_URL ?? '',
  GEMINI_API_KEY: import.meta.env.VITE_GEMINI_API_KEY ?? '',
  GEMINI_MODEL: import.meta.env.VITE_GEMINI_MODEL || 'gemini-4-neon'
};
