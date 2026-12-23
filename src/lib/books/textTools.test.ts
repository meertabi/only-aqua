import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_TRANSLATE_WORDS,
  PREFERRED_GEMINI_MODELS,
  buildModelFallbackList,
  countWords,
  extractLookupWord,
  isWithinTranslateLimit,
} from './textTools';

const FIFTY_WORD_SAMPLE =
  'The train station was empty except for an old man holding a faded blue envelope. Rain tapped steadily against the cold glass roof as the midnight express arrived. He stepped aboard, leaving behind forty years of regret, ready to finally deliver the truth he had kept hidden for so long.';

test('countWords counts the exact 50-word example and ignores empty strings', () => {
  assert.equal(countWords(''), 0);
  assert.equal(countWords('   ... —  '), 0);
  assert.equal(countWords('Hello world'), 2);
  assert.equal(countWords('یہ ایک کتاب ہے'), 4);
  assert.equal(countWords(FIFTY_WORD_SAMPLE), 50);
  assert.equal(MAX_TRANSLATE_WORDS, 50);
});

test('isWithinTranslateLimit accepts 1..50 words and rejects 0 or 51+', () => {
  assert.equal(isWithinTranslateLimit(''), false);
  assert.equal(isWithinTranslateLimit(FIFTY_WORD_SAMPLE), true);
  assert.equal(isWithinTranslateLimit(`${FIFTY_WORD_SAMPLE} extra`), false);
});

test('extractLookupWord cleans punctuation and restricts to 1-3 words', () => {
  assert.equal(extractLookupWord('“envelope.”'), 'envelope');
  assert.equal(extractLookupWord('  give up! '), 'give up');
  assert.equal(extractLookupWord('once upon a time'), null);
  assert.equal(extractLookupWord('   '), null);
  assert.equal(extractLookupWord('a'.repeat(65)), null);
});

test('buildModelFallbackList prioritizes flash-lite, helium, hydrogen and filters deprecated/non-text models', () => {
  const list = buildModelFallbackList([
    'models/gemini-1.5-flash',
    'models/gemini-2.0-flash',
    'models/gemini-3.1-flash-lite-image',
    'models/gemini-4-neon',
    'models/gemini-3.5-transcribe',
    'models/gemini-2.5-flash',
    'models/gemini-helium',
  ]);
  assert.deepEqual(list.slice(0, 3), [...PREFERRED_GEMINI_MODELS]);
  assert.equal(list.includes('gemini-1.5-flash'), false);
  assert.equal(list.includes('gemini-2.0-flash'), false);
  assert.equal(list.includes('gemini-3.1-flash-lite-image'), false);
  assert.equal(list.includes('gemini-4-neon'), false);
  assert.equal(list.includes('gemini-2.5-flash'), true);
  assert.equal(list.filter((m) => m === 'gemini-helium').length, 1);
});
