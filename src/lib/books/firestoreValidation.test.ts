import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_TITLE_LENGTH,
  clampFontSize,
  clampProgress,
  isValidFirestoreId,
  sanitizeString,
  validateBookPayload,
} from './firestoreValidation';

test('isValidFirestoreId enforces length and character allowlist', () => {
  assert.equal(isValidFirestoreId('abc_123-XYZ'), true);
  assert.equal(isValidFirestoreId(''), false);
  assert.equal(isValidFirestoreId('bad id with spaces'), false);
  assert.equal(isValidFirestoreId('a'.repeat(129)), false);
});

test('validateBookPayload matches firestore.rules invariants', () => {
  const valid = {
    ownerId: 'user_1',
    bookHash: 'hash_abc123',
    title: 'Dune',
    author: 'Frank Herbert',
    format: 'epub',
    status: 'reading',
    progress: 0.42,
    location: 'epubcfi(/6/4)',
    chapter: 'Chapter 1',
  };
  assert.equal(validateBookPayload(valid), true);
  assert.equal(validateBookPayload({ ...valid, format: 'exe' }), false);
  assert.equal(validateBookPayload({ ...valid, progress: 1.5 }), false);
  assert.equal(validateBookPayload({ ...valid, progress: -0.1 }), false);
  assert.equal(validateBookPayload({ ...valid, title: 'x'.repeat(MAX_TITLE_LENGTH + 1) }), false);
  assert.equal(validateBookPayload({ ...valid, ownerId: 'bad id' }), false);
});

test('clamp and sanitize helpers enforce blueprint bounds', () => {
  assert.equal(clampProgress(2), 1);
  assert.equal(clampProgress(-1), 0);
  assert.equal(clampFontSize(100), 48);
  assert.equal(clampFontSize(4), 10);
  assert.equal(sanitizeString('hello world', 5), 'hello');
});
