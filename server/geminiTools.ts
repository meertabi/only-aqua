/**
 * Server-side Gemini Translation (Urdu only, max 50 words) & Apple Books-style Look Up routes.
 *
 * Model fallback order:
 *   1. gemini-3.5-flash-lite
 *   2. gemini-helium
 *   3. gemini-4-hydrogen
 *   4. Any other active free-tier Gemini text model returned by ai.models.list()
 *
 * GEMINI_API_KEY is read strictly from process.env on the server.
 */
import express from 'express';
import { GoogleGenAI } from '@google/genai';
import {
  MAX_TRANSLATE_WORDS,
  PREFERRED_GEMINI_MODELS,
  buildModelFallbackList,
  countWords,
  extractLookupWord,
} from '../src/lib/books/textTools.ts';
import { createLimiter, extractClientIp, sendRateLimit429 } from './security.ts';

let cachedClient: { key: string; ai: GoogleGenAI } | null = null;

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env['GEMINI_API_KEY']?.trim();
  if (!apiKey) return null;
  if (!cachedClient || cachedClient.key !== apiKey) {
    cachedClient = {
      key: apiKey,
      ai: new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      }),
    };
  }
  return cachedClient.ai;
}

let discoveredCache: { at: number; models: string[] } = { at: 0, models: [] };

async function getFallbackModels(ai: GoogleGenAI): Promise<string[]> {
  const now = Date.now();
  if (now - discoveredCache.at < 10 * 60 * 1000 && discoveredCache.models.length > 0) {
    return buildModelFallbackList(discoveredCache.models);
  }
  const discovered: string[] = [];
  try {
    const pager = await ai.models.list();
    for await (const model of pager) {
      const name = typeof model?.name === 'string' ? model.name : '';
      const lower = name.toLowerCase();
      if (!lower.includes('gemini')) continue;
      const actions = Array.isArray((model as { supportedActions?: string[] }).supportedActions)
        ? (model as { supportedActions: string[] }).supportedActions
        : [];
      if (actions.length > 0 && !actions.some((a) => /generateContent|createInteraction|interactions/i.test(a))) {
        continue;
      }
      discovered.push(name);
      if (discovered.length >= 25) break;
    }
    discoveredCache = { at: now, models: discovered };
  } catch (err) {
    console.warn('[gemini-tools] models.list fallback discovery skipped:', err instanceof Error ? err.message : err);
  }
  return buildModelFallbackList(discovered);
}

interface LookupDefinition {
  definition: string;
  example?: string;
  synonyms?: string[];
}

interface LookupMeaning {
  partOfSpeech: string;
  definitions: LookupDefinition[];
}

interface LookupResult {
  word: string;
  phonetic?: string;
  audioUrl?: string;
  meanings: LookupMeaning[];
  source: 'dictionary' | 'ai';
}

async function runWithModelFallback<T>(
  ai: GoogleGenAI,
  runner: (model: string) => Promise<T>
): Promise<{ result: T; model: string }> {
  // Always try the user's exact 3 preferred models first without spending extra latency listing models.
  let lastErr: unknown = null;
  for (const model of PREFERRED_GEMINI_MODELS) {
    try {
      const result = await runner(model);
      return { result, model };
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[gemini-tools] model ${model} failed, trying next fallback:`, msg.slice(0, 180));
    }
  }

  // All 3 primary models failed: discover any other working Gemini text model on this API key.
  const allCandidates = await getFallbackModels(ai);
  const extras = allCandidates.filter((m) => !(PREFERRED_GEMINI_MODELS as readonly string[]).includes(m));
  for (const model of extras) {
    try {
      const result = await runner(model);
      return { result, model };
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[gemini-tools] fallback model ${model} failed:`, msg.slice(0, 180));
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error('All Gemini models failed.');
}

async function fetchFreeDictionary(word: string): Promise<LookupResult | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const url = `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word.toLowerCase())}`;
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    const data = (await res.json()) as Array<{
      word?: string;
      phonetic?: string;
      phonetics?: Array<{ text?: string; audio?: string }>;
      meanings?: Array<{
        partOfSpeech?: string;
        definitions?: Array<{ definition?: string; example?: string; synonyms?: string[] }>;
        synonyms?: string[];
      }>;
    }>;
    const entry = Array.isArray(data) ? data[0] : null;
    if (!entry || !Array.isArray(entry.meanings) || entry.meanings.length === 0) return null;

    const phonetic =
      entry.phonetic ||
      entry.phonetics?.find((p) => typeof p.text === 'string' && p.text.trim())?.text ||
      undefined;
    const rawAudio = entry.phonetics?.find((p) => typeof p.audio === 'string' && p.audio.startsWith('https://'))?.audio;

    const meanings: LookupMeaning[] = entry.meanings
      .filter((m) => m.partOfSpeech && Array.isArray(m.definitions) && m.definitions.length > 0)
      .slice(0, 4)
      .map((m) => ({
        partOfSpeech: String(m.partOfSpeech),
        definitions: m.definitions!
          .filter((d) => typeof d.definition === 'string' && d.definition.trim())
          .slice(0, 3)
          .map((d) => ({
            definition: String(d.definition).trim(),
            example: typeof d.example === 'string' && d.example.trim() ? d.example.trim() : undefined,
            synonyms: Array.isArray(d.synonyms) && d.synonyms.length
              ? d.synonyms.slice(0, 5)
              : Array.isArray(m.synonyms) && m.synonyms.length
                ? m.synonyms.slice(0, 5)
                : undefined,
          })),
      }))
      .filter((m) => m.definitions.length > 0);

    if (!meanings.length) return null;
    return {
      word: entry.word || word,
      phonetic,
      audioUrl: rawAudio,
      meanings,
      source: 'dictionary',
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function createGeminiToolsRouter() {
  const router = express.Router();
  const translateLimiter = createLimiter({ name: 'urdu_translate', capacity: 20, refillPerSec: 0.4 });
  const lookupLimiter = createLimiter({ name: 'dict_lookup', capacity: 30, refillPerSec: 0.6 });

  router.post('/translate', (req, res) => {
    void (async () => {
      const ip = extractClientIp(req);
      const limit = translateLimiter.take(ip);
      if (!limit.ok) {
        sendRateLimit429(res, limit.retryAfterSec, 'Too many translation requests. Please wait a moment.');
        return;
      }

      const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      if (!text) {
        res.status(400).json({ error: 'Select some text to translate.' });
        return;
      }
      if (text.length > 2000) {
        res.status(400).json({ error: `Text is too long. Please select up to ${MAX_TRANSLATE_WORDS} words.` });
        return;
      }

      const wordCount = countWords(text);
      if (wordCount === 0) {
        res.status(400).json({ error: 'Select some readable text to translate.' });
        return;
      }
      if (wordCount > MAX_TRANSLATE_WORDS) {
        res.status(400).json({
          error: `Maximum ${MAX_TRANSLATE_WORDS} words can be translated at once. You selected ${wordCount} words.`,
          wordCount,
          maxWords: MAX_TRANSLATE_WORDS,
        });
        return;
      }

      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({ error: 'Translation service is unavailable. Please configure GEMINI_API_KEY.' });
        return;
      }

      const { result: translation, model } = await runWithModelFallback(ai, async (candidate) => {
        const interaction = await ai.interactions.create({
          model: candidate,
          input: text,
          system_instruction:
            'You are a literary translator. Translate the user text strictly into natural, fluent Urdu (اردو script ONLY). Output ONLY the Urdu translation with no English words, no transliteration, no quotes, and no explanations.',
          store: false,
        });
        const out = interaction.output_text?.trim();
        if (!out) {
          throw new Error(`Empty response from ${candidate}`);
        }
        return out;
      });

      res.json({
        translation,
        wordCount,
        maxWords: MAX_TRANSLATE_WORDS,
        model,
      });
    })().catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : 'Translation failed.';
      console.error('[gemini-tools] translate error:', msg);
      if (/API_KEY_INVALID|PERMISSION_DENIED/i.test(msg)) {
        res.status(502).json({ error: 'Translation API key is invalid or unauthorized. Please check Secrets.' });
        return;
      }
      if (/RESOURCE_EXHAUSTED|429/i.test(msg)) {
        res.status(429).json({ error: 'Translation quota reached. Please try again in a moment.' });
        return;
      }
      res.status(502).json({ error: 'Could not translate right now. Please try again.' });
    });
  });

  router.post('/lookup', (req, res) => {
    void (async () => {
      const ip = extractClientIp(req);
      const limit = lookupLimiter.take(ip);
      if (!limit.ok) {
        sendRateLimit429(res, limit.retryAfterSec, 'Too many lookup requests. Please wait a moment.');
        return;
      }

      const rawWord = typeof req.body?.word === 'string' ? req.body.word : '';
      const word = extractLookupWord(rawWord);
      if (!word) {
        res.status(400).json({ error: 'Select a single word or short phrase (up to 3 words) to look up.' });
        return;
      }

      // 1. Try fast free dictionary API for English words
      const dictHit = await fetchFreeDictionary(word);
      if (dictHit) {
        res.json(dictHit);
        return;
      }

      // 2. Fall back to Gemini dictionary entry (works for rare/inflected/non-English words too)
      const ai = getGeminiClient();
      if (!ai) {
        res.status(404).json({ error: `No dictionary entry found for "${word}".` });
        return;
      }

      const { result: entry } = await runWithModelFallback(ai, async (candidate) => {
        const interaction = await ai.interactions.create({
          model: candidate,
          input: `Give a concise dictionary entry for: "${word}"`,
          system_instruction:
            'You are a concise Apple Books-style dictionary. Return accurate definitions, optional phonetic pronunciation, short usage example, and up to 4 synonyms. Keep definitions crisp and readable.',
          store: false,
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: {
              type: 'object',
              properties: {
                word: { type: 'string' },
                phonetic: { type: 'string' },
                meanings: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      partOfSpeech: { type: 'string' },
                      definitions: {
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            definition: { type: 'string' },
                            example: { type: 'string' },
                            synonyms: { type: 'array', items: { type: 'string' } },
                          },
                          required: ['definition'],
                        },
                      },
                    },
                    required: ['partOfSpeech', 'definitions'],
                  },
                },
              },
              required: ['word', 'meanings'],
            },
          },
        });
        const raw = interaction.output_text?.trim();
        if (!raw) throw new Error(`Empty lookup from ${candidate}`);
        const parsed = JSON.parse(raw) as Partial<LookupResult>;
        if (!parsed.meanings || !Array.isArray(parsed.meanings) || parsed.meanings.length === 0) {
          throw new Error(`Invalid dictionary JSON from ${candidate}`);
        }
        return {
          word: parsed.word || word,
          phonetic: parsed.phonetic || undefined,
          meanings: parsed.meanings.slice(0, 4),
          source: 'ai' as const,
        };
      });

      res.json(entry);
    })().catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : 'Look up failed.';
      console.error('[gemini-tools] lookup error:', msg);
      res.status(502).json({ error: 'Could not look up this word right now.' });
    });
  });

  return router;
}
