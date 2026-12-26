import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeTile } from '../public/map/mvt.js';

// Tiny protobuf writer, just enough to build test tiles.
const varint = (n) => {
  const out = [];
  while (n > 127) { out.push((n & 127) | 128); n = Math.floor(n / 128); }
  out.push(n);
  return out;
};
const zz = (n) => (n << 1) ^ (n >> 31);
const field = (num, wire, payload) => [...varint((num << 3) | wire), ...payload];
const bytes = (num, data) => field(num, 2, [...varint(data.length), ...data]);
const str = (num, s) => bytes(num, [...new TextEncoder().encode(s)]);
const packed = (num, list) => bytes(num, list.flatMap(varint));

function layer(name, features, keys, values) {
  return bytes(3, [
    ...field(15, 0, varint(2)),
    ...str(1, name),
    ...features.flatMap((f) => bytes(2, f)),
    ...keys.flatMap((k) => str(3, k)),
    ...values.flatMap((v) => bytes(4, str(1, v))),
    ...field(5, 0, varint(4096)),
  ]);
}

test('decodes points, lines and polygons with properties', () => {
  const point = [...packed(2, [0, 0]), ...field(3, 0, [1]), ...packed(4, [9, zz(100), zz(200)])];
  const line = [...field(3, 0, [2]), ...packed(4, [9, zz(10), zz(10), (2 << 3) | 2, zz(5), zz(0), zz(0), zz(5)])];
  const square = [...field(3, 0, [3]), ...packed(4, [9, 0, 0, (3 << 3) | 2, zz(10), 0, 0, zz(10), zz(-10), 0, 7])];
  const tile = new Uint8Array([
    ...layer('place', [point], ['name'], ['Freiburg']),
    ...layer('water', [line, square], [], []),
    ...layer('building', [point], ['name'], ['skipped']),
  ]);

  const layers = decodeTile(tile, new Set(['place', 'water']));
  assert.deepEqual(Object.keys(layers).sort(), ['place', 'water']);
  assert.equal(layers.place.extent, 4096);
  assert.deepEqual(layers.place.features[0], { type: 'point', props: { name: 'Freiburg' }, geometry: [[[100, 200]]] });
  assert.deepEqual(layers.water.features[0].geometry, [[[10, 10], [15, 10], [15, 15]]]);
  assert.equal(layers.water.features[1].type, 'polygon');
  assert.deepEqual(layers.water.features[1].geometry[0], [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]]);
});
