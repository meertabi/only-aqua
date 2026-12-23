import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectVolumeInText,
  naturalCompare,
  orderVolumes,
  seriesKey,
} from './volumes';

test('detectVolumeInText parses English and Roman volume labels', () => {
  assert.deepEqual(detectVolumeInText('Dune Book 2'), { series: 'Dune', no: 2 });
  assert.deepEqual(detectVolumeInText('Chronicles Vol. III'), { series: 'Chronicles', no: 3 });
  assert.equal(detectVolumeInText('Fahrenheit 451'), null);
});

test('naturalCompare orders numeric suffixes naturally', () => {
  const sorted = ['Book 10', 'Book 2', 'Book 1'].sort(naturalCompare);
  assert.deepEqual(sorted, ['Book 1', 'Book 2', 'Book 10']);
});

test('seriesKey normalizes casing and punctuation', () => {
  assert.equal(seriesKey('The Lord: of the Rings'), seriesKey('the lord of the rings'));
});

test('orderVolumes puts multi-volume series in reading order', () => {
  const books = [
    { id: 'c', title: 'Saga Vol. 3' },
    { id: 'a', title: 'Saga Vol. 1' },
    { id: 'b', title: 'Saga Vol. 2' },
  ];
  const ordered = orderVolumes(books);
  assert.deepEqual(
    ordered.map((b) => b.id),
    ['a', 'b', 'c']
  );
});
