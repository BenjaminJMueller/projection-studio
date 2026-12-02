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
