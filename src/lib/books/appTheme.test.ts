import test from 'node:test';
import assert from 'node:assert/strict';
import { applyAppThemeClasses, nextAppTheme, normalizeAppTheme } from './appTheme';

test('normalizeAppTheme safely falls back to light', () => {
  assert.equal(normalizeAppTheme('light'), 'light');
  assert.equal(normalizeAppTheme('night'), 'night');
  assert.equal(normalizeAppTheme('oled'), 'oled');
  assert.equal(normalizeAppTheme('invalid'), 'light');
});

test('nextAppTheme cycles light -> night -> oled -> light', () => {
  assert.equal(nextAppTheme('light'), 'night');
  assert.equal(nextAppTheme('night'), 'oled');
  assert.equal(nextAppTheme('oled'), 'light');
});

test('applyAppThemeClasses sets expected root classes for each mode', () => {
  const set = new Set<string>();
  const classList = {
    add: (...tokens: string[]) => tokens.forEach((t) => set.add(t)),
    remove: (...tokens: string[]) => tokens.forEach((t) => set.delete(t)),
  };

  applyAppThemeClasses(classList, 'night');
  assert.deepEqual([...set].sort(), ['dark']);

  applyAppThemeClasses(classList, 'oled');
  assert.deepEqual([...set].sort(), ['dark', 'oled']);

  applyAppThemeClasses(classList, 'light');
  assert.deepEqual([...set], []);
});
