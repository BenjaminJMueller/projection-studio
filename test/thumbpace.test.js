import test from 'node:test';
import assert from 'node:assert/strict';
import { thumbInterval, ema, THUMB_MIN_MS, THUMB_MAX_MS } from '../src/shared/thumbpace.js';

test('Vorschau-Takt: ohne Last 10 Bilder/s', () => {
  assert.equal(thumbInterval({ cost: 2, frameMs: 4, budgetMs: 33.3 }), THUMB_MIN_MS);
  assert.equal(thumbInterval({}), THUMB_MIN_MS);
});

test('Vorschau-Takt: teure Vorschau wird seltener (höchstens 4 % der Zeit)', () => {
  assert.equal(thumbInterval({ cost: 8, frameMs: 4, budgetMs: 33.3 }), 200);
  assert.equal(thumbInterval({ cost: 50, frameMs: 4, budgetMs: 33.3 }), THUMB_MAX_MS);
});

test('Vorschau-Takt: volle Ausgabe drosselt stufenlos bis 2 Bilder/s', () => {
  const mid = thumbInterval({ cost: 2, frameMs: 0.62 * 33.3, budgetMs: 33.3 });
  assert.ok(mid > THUMB_MIN_MS && mid < THUMB_MAX_MS, String(mid));
  assert.equal(thumbInterval({ cost: 2, frameMs: 30, budgetMs: 33.3 }), THUMB_MAX_MS);
  assert.equal(thumbInterval({ cost: 2, frameMs: 4, budgetMs: 33.3, dropping: true }), THUMB_MAX_MS);
});

test('Gleitender Mittelwert', () => {
  assert.equal(ema(null, 10), 10);
  assert.equal(ema(10, 20, 0.5), 15);
});
