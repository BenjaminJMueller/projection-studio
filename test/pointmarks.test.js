import test from 'node:test';
import assert from 'node:assert/strict';
import { pointState, overlayVisible, drawPointMarker, MARK_COLORS } from '../src/shared/pointmarks.js';

test('Punkte am Ausgang auch bei gewähltem Video, solange kalibriert wird', () => {
  // Fehlerbild: nach dem Laden eines Videos blieb das Testbild auf „Video“ und die Punkte verschwanden
  assert.equal(overlayVisible('video', true, false), true);
  assert.equal(overlayVisible('video', false, true), true);
  assert.equal(overlayVisible('video', false, false), false); // reine Wiedergabe bleibt sauber
  assert.equal(overlayVisible('edges', false, false), true);
});

test('Punktzustände wie im 3D-Modell', () => {
  assert.equal(pointState({ enabled: true }, 1, true), 'active');
  assert.equal(pointState({ enabled: false }, 1, true), 'off');
  assert.equal(pointState({ enabled: true }, 9, false), 'bad');
  assert.equal(pointState({ enabled: true }, 4, false), 'warn');
  assert.equal(pointState({ enabled: true }, 1, false), 'ok');
  assert.equal(pointState({ enabled: true }, undefined, false), 'ok');
});

/** Minimaler Canvas-Kontext, der Füllfarben und Texte mitschreibt. */
function fakeCtx() {
  const log = { fills: [], texts: [], lines: 0 };
  const g = new Proxy({}, {
    get: (t, k) => {
      if (k === 'fill') return () => log.fills.push(t.fillStyle);
      if (k === 'fillText') return (s) => log.texts.push(s);
      if (k === 'lineTo') return () => { log.lines++; };
      if (k in t) return t[k];
      return () => {};
    },
    set: (t, k, v) => { t[k] = v; return true; },
  });
  return { g, log };
}

test('Aktiver Punkt: blaues Schild, Fadenkreuz über das ganze Bild; andere: dunkles Schild', () => {
  const a = fakeCtx();
  drawPointMarker(a.g, 100, 80, { id: 7, state: 'active', w: 1280, h: 800 });
  assert.deepEqual(a.log.texts, ['7']);
  assert.ok(a.log.fills.includes(MARK_COLORS.accent));
  const b = fakeCtx();
  drawPointMarker(b.g, 100, 80, { id: 3, state: 'ok', w: 1280, h: 800 });
  assert.ok(b.log.fills.includes(MARK_COLORS.fill));
  assert.ok(!b.log.fills.includes(MARK_COLORS.accent));
  assert.ok(a.log.lines > b.log.lines); // zusätzliches großes Fadenkreuz
});

import { nearestPoint } from '../src/shared/pointmarks.js';
test('Klick nahe einem vorhandenen Punkt wählt ihn aus, sonst neuer Punkt', () => {
  const pts = [{ id: 1, x: 100, y: 100 }, { id: 2, x: 130, y: 100 }];
  assert.equal(nearestPoint(pts, 104, 102, 18), 1);
  assert.equal(nearestPoint(pts, 120, 100, 18), 2); // näher an 2
  assert.equal(nearestPoint(pts, 100, 140, 18), null); // freie Stelle
  assert.equal(nearestPoint([], 0, 0, 18), null);
});
