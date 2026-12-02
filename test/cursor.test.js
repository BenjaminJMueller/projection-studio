import test from 'node:test';
import assert from 'node:assert/strict';
import { macWarpScript, warpLanded } from '../src/main/cursor.js';

test('macOS-Skript setzt den Zeiger und liest die Position zurück', () => {
  const s = macWarpScript(2400.5, -120);
  assert.match(s, /CGWarpMouseCursorPosition\(\{ x: 2400\.5, y: -120 \}\)/);
  assert.match(s, /CGPointMake\(2400\.5, -120\)/);
  assert.match(s, /CGEventGetLocation/);
  assert.throws(() => macWarpScript('1; doShellScript()', 0), /invalid position/);
  assert.throws(() => macWarpScript(NaN, 0), /invalid position/);
});

test('Zeigerposition nach dem Setzen auswerten', () => {
  assert.deepEqual(warpLanded('2400,-120\n', 2400.4, -120), { ok: true });
  assert.deepEqual(warpLanded('100,50', 2400, 300), { ok: false, error: 'cursor at 100,50' });
  // ohne lesbare Ausgabe: nicht als Fehler melden
  assert.deepEqual(warpLanded('', 10, 10), { ok: true });
  assert.deepEqual(warpLanded(undefined, 10, 10), { ok: true });
});

import { suggestNextImageRegion, visibleImageRect, clampToVisible } from '../src/core/solver.js';
import { lensFor } from '../src/core/lenses.js';

test('Bildmodus Nativ: Vorschläge und Mausziel bleiben im sichtbaren Teil des Signals', () => {
  // EB-535W, Signal 1920 × 1080, nativ: der Projektor zeigt nur die mittleren 1280 × 800
  const vis = lensFor({ lens: 'epson-eb535w-1080p', imageMode: 'native', resolution: [1920, 1080] }, null).visible;
  assert.ok(Math.abs(vis[0] - 1280 / 1920) < 1e-9 && Math.abs(vis[1] - 800 / 1080) < 1e-9);
  const [u0, v0, u1, v1] = visibleImageRect(1920, 1080, vis);
  assert.deepEqual([u0, v0, u1, v1].map(Math.round), [320, 140, 1600, 940]);
  // erster Vorschlag lag bisher bei (154, 108): abgeschnitten, Maus und Punkt unsichtbar
  const imgs = [];
  for (let i = 0; i < 12; i++) {
    const s = suggestNextImageRegion(imgs, 1920, 1080, vis);
    assert.ok(s.u > u0 && s.u < u1 && s.v > v0 && s.v < v1, `Vorschlag ${i} außerhalb: ${s.u}, ${s.v}`);
    imgs.push([s.u, s.v]);
  }
  assert.deepEqual(clampToVisible(100, 1000, 1920, 1080, vis, 20).map(Math.round), [340, 920]);
  assert.deepEqual(clampToVisible(960, 540, 1920, 1080, vis, 20), [960, 540]);
  // Normal: wie bisher
  assert.deepEqual(suggestNextImageRegion([], 1920, 1080), suggestNextImageRegion([], 1920, 1080, [1, 1]));
  assert.deepEqual(clampToVisible(-5, 2000, 1920, 1080), [0, 1080]);
});
