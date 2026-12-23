/**
 * Pure text helpers for Apple Books-style Look Up and Urdu Translation.
 */

export const MAX_TRANSLATE_WORDS = 50;

/**
 * Fallback model order requested by the user:
 * 1. Gemini 3.5 Flash Lite
 * 2. Gemini Helium
 * 3. Gemini 4 Hydrogen
 * Any other working text model discovered from the Gemini API is appended dynamically on the server.
 */
export const PREFERRED_GEMINI_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-helium',
  'gemini-4-hydrogen',
] as const;

export const DEPRECATED_OR_NON_TEXT_PATTERNS = [
  /gemini-1\.5/i,
  /gemini-2\.0/i,
  /^gemini-pro$/i,
  /image/i,
  /imagen/i,
  /nano-banana/i,
  /veo/i,
  /omni/i,
  /lyria/i,
  /tts/i,
  /transcribe/i,
  /live/i,
  /embed/i,
  /decision/i,
  /genie/i,
  /robotics/i,
  /aqa/i,
  /audio/i,
  /carbon/i,
  /neon/i,
  /argon/i,
];

/** Counts words cleanly across Latin, Urdu/Arabic, punctuation, and whitespace. */
export function countWords(text: string): number {
  const cleaned = text.trim();
  if (!cleaned) return 0;
  // Split on whitespace; drop standalone punctuation tokens like "—" or "...".
  const tokens = cleaned.split(/\s+/).filter((t) => /[\p{L}\p{N}]/u.test(t));
  return tokens.length;
}

export function isWithinTranslateLimit(text: string, maxWords = MAX_TRANSLATE_WORDS): boolean {
  const n = countWords(text);
  return n > 0 && n <= maxWords;
}

/** Extracts a clean word or short phrase (<= 3 words) suitable for dictionary Look Up. */
export function extractLookupWord(text: string): string | null {
  const cleaned = text
    .replace(/^[\s"'“”‘’()[\]{},.;:!?—–-]+|[\s"'“”‘’()[\]{},.;:!?—–-]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  if (cleaned.length > 60) return null;
  const words = countWords(cleaned);
  if (words < 1 || words > 3) return null;
  return cleaned;
}

/** Builds a deduplicated fallback list of candidate Gemini models. */
export function buildModelFallbackList(discoveredModels: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (id: string) => {
    const clean = id.replace(/^models\//, '').trim();
    if (!clean || seen.has(clean)) return;
    if (DEPRECATED_OR_NON_TEXT_PATTERNS.some((re) => re.test(clean))) return;
    seen.add(clean);
    out.push(clean);
  };
  for (const m of PREFERRED_GEMINI_MODELS) {
    seen.add(m);
    out.push(m);
  }
  for (const m of discoveredModels) {
    push(m);
  }
  return out;
}
