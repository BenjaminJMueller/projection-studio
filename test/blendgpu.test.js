import test from 'node:test';
import assert from 'node:assert/strict';
import { geometryKey, paramKey, blendProjectors, MAX_BLEND } from '../src/shared/blendgpu.js';
import { newProject } from '../src/shared/project.js';

const sol = (x) => ({ R: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], t: [x, 0, 0], f: 900, cx: 960, cy: 1200, width: 1920, height: 1080, center: [-x, 0, 0], errors: [] });

test('Überblendung: Regler ändern nur den Regler-Schlüssel, nicht die Tiefenbilder', () => {
  const p = newProject();
  p.projectors[0].solution = sol(1);
  p.projectors[1].solution = sol(2);
  const g = geometryKey(p), k = paramKey(p.blend);
  p.blend.width = 0.6;
  p.blend.brightnessStrength = 0.2;
  assert.equal(geometryKey(p), g);
  assert.notEqual(paramKey(p.blend), k);
  // Farbe und Fehlerliste spielen keine Rolle, Bildmodus und Lösung schon
  p.projectors[0].color = '#000000';
  p.projectors[0].solution.errors = [{ id: 1, error: 3 }];
  assert.equal(geometryKey(p), g);
  p.projectors[0].imageMode = 'native';
  p.projectors[0].lens = 'db:epson-eb-535w';
  assert.notEqual(geometryKey(p), g);
});

test('Überblendung: nur kalibrierte, eingeschaltete Projektoren, höchstens 16', () => {
  const p = newProject();
  p.projectors[0].solution = sol(1);
  p.projectors[1].solution = sol(2);
  p.projectors[1].enabled = false;
  assert.deepEqual(blendProjectors(p).map((x) => x.id), [p.projectors[0].id]);
  assert.equal(MAX_BLEND, 16);
});

import { masksKey } from '../src/shared/blendgpu.js';
import { maskActive, paintMask } from '../src/shared/masks.js';
import { migrateProject } from '../src/shared/project.js';

test('Überlappung: näherer Projektor ist Standard, auch für ältere Projekte; Umschalten ändert den Regler-Schlüssel', () => {
  const p = newProject();
  assert.equal(p.blend.priority, 'near');
  const old = JSON.parse(JSON.stringify(p));
  delete old.blend.priority;
  assert.equal(migrateProject(old).blend.priority, 'near');
  const k = paramKey(p.blend);
  p.blend.priority = 'mix';
  assert.notEqual(paramKey(p.blend), k);
});

test('Gemalte Maske: erst mit Pinselstrich aktiv, Radierer allein zählt nicht, Schlüssel folgt allen Projektoren', () => {
  const p = newProject();
  p.projectors[0].solution = sol(1);
  p.projectors[1].solution = sol(2);
  const k0 = masksKey(p);
  const m = paintMask(p.projectors[1], true);
  assert.equal(paintMask(p.projectors[1], true), m, 'nur eine gemalte Maske je Projektor');
  assert.equal(maskActive(m), false);
  assert.equal(masksKey(p), k0, 'leere Maske ändert nichts');
  m.strokes.push({ r: 30, erase: true, pts: [[100, 100]] });
  assert.equal(maskActive(m), false);
  m.strokes.push({ r: 30, erase: false, pts: [[100, 100], [200, 120]] });
  assert.equal(maskActive(m), true);
  assert.notEqual(masksKey(p), k0);
  m.enabled = false;
  assert.equal(masksKey(p), k0);
  // Vieleck wie bisher: erst geschlossen mit 3 Ecken
  assert.equal(maskActive({ points: [[0, 0], [1, 0], [1, 1]], closed: false }), false);
  assert.equal(maskActive({ points: [[0, 0], [1, 0], [1, 1]], closed: true }), true);
});

import { fillSpan, FILL_MAX } from '../src/shared/blendgpu.js';

test('Überblendung: schmale ausgefilterte Streifen werden gefüllt, Breite folgt der Maskengröße', () => {
  assert.equal(fillSpan(1920), FILL_MAX + 1);
  assert.equal(fillSpan(960), Math.round(FILL_MAX / 2) + 1);
  assert.equal(fillSpan(240), 3, 'auch kleine Vorschauen füllen 1–2 Pixel breite Strichel');
});

import { blackKey, blackOn, blackGain } from '../src/shared/blendgpu.js';

test('Schwarzwert-Ausgleich: Standard aus, alte Projekte unverändert, eigener Schlüssel', () => {
  const p = newProject();
  assert.equal(p.blend.black, false);
  assert.equal(blackOn(p.blend), false);
  assert.equal(blackKey(p.blend), '');
  const old = JSON.parse(JSON.stringify(p));
  for (const k of ['black', 'blackValue', 'blackSoft', 'blackLevel']) delete old.blend[k];
  const m = migrateProject(old);
  assert.equal(m.blend.black, false);
  assert.equal(blackKey(m.blend), '');
  // Die Überblendmaske hängt nicht an den Reglern des Ausgleichs
  const k = paramKey(p.blend);
  p.blend.black = true;
  assert.equal(paramKey(p.blend), k);
  const b1 = blackKey(p.blend);
  assert.notEqual(b1, '');
  p.blend.blackSoft = 0.6;
  const b2 = blackKey(p.blend);
  assert.notEqual(b2, b1);
  p.blend.width = 0.5; // Anteile der Überblendung verteilen die Anhebung
  assert.notEqual(blackKey(p.blend), b2);
  p.blend.blackValue = 0;
  assert.equal(blackOn(p.blend), false);
  // 1 % Restlicht: fehlt einem Projektor das ganze Restlicht eines gleich hellen Nachbarn, hebt er um k / (1 − k) an
  assert.ok(Math.abs(blackGain(0.01) - 0.01 / 0.99) < 1e-12);
  assert.equal(blackGain(-1), 0);
});

import { panelRect } from '../src/core/lenses.js';

test('Schwarzwert-Ausgleich: Panel aus Bildmodus und digitalem Zoom', () => {
  const near = (a, b, eps = 0.005) => assert.ok(Math.abs(a - b) < eps, `${a} ≠ ${b}`);
  const mk = (throwRatio, imageMode) => ({ lens: 'epson-eb535w-1080p', imageMode, resolution: [1920, 1080], solution: { f: throwRatio * 1920, width: 1920, height: 1080 } });
  // Normal ohne Zoom: Panel so breit wie das Signal, oben und unten Balken (800 statt 720 Zeilen), mittig
  let r = panelRect(mk(0.485), null, -1.37);
  near(r.half[0], 1); near(r.half[1], 800 / 720); assert.deepEqual(r.center, [0, 0]);
  // Nativ ohne Zoom: Panel ist genau der sichtbare Teil
  r = panelRect(mk(0.48 / 1.5, 'native'), null, -1.2);
  near(r.half[0], 1280 / 1920); near(r.half[1], 800 / 1080); assert.deepEqual(r.center, [0, 0]);
  // Normal mit digitalem Zoom 1,3: Bild kleiner, Panel leuchtet 1,3-mal so breit; Lage folgt der optischen Achse
  r = panelRect(mk(0.48 * 1.3), null, -(1.3 * (800 / 720)) * (1 + 2 / 8.51));
  near(r.half[0], 1.3); near(r.half[1], 1.3 * 800 / 720); near(r.center[1], 0);
  const up = panelRect(mk(0.48 * 1.3), null, -(1.3 * (800 / 720)) * (1 + 2 / 8.51) + 0.2);
  near(up.center[1], 0.2);
  // nie kleiner als das sichtbare Bild, unbekannter Typ: sichtbarer Teil
  assert.ok(Math.abs(panelRect(mk(0.48 * 1.3), null, 5).center[1]) <= r.half[1] - 1 + 1e-9);
  assert.deepEqual(panelRect({ lens: 'standard-offset', resolution: [1920, 1080] }, null), { half: [1, 1], center: [0, 0] });
});

test('Schwarzwert-Ausgleich: Fläche von Hand ersetzt die Erkennung', () => {
  const p = { lens: 'epson-eb535w-1080p', imageMode: 'native', resolution: [1920, 1080], solution: { f: 0.32 * 1920, width: 1920, height: 1080 } };
  const auto = panelRect(p, null, -1.2);
  const man = panelRect(p, null, -1.2, 1.5);
  assert.ok(Math.abs(auto.half[0] - 1280 / 1920) < 0.005);
  assert.ok(Math.abs(man.half[0] - 1) < 0.005 && man.half[1] > 1.1);
  assert.deepEqual(panelRect({ lens: 'standard-offset', resolution: [1920, 1080] }, null, null, 1.2).half, [1.2, 1.2]);
  const b = { ...newProject().blend, black: true };
  const k = blackKey(b);
  b.blackPanel = 1.2;
  assert.notEqual(blackKey(b), k);
  assert.equal(migrateProject({}).blend.blackPanel, null);
});

import { warpTile, WARP_TILE } from '../src/shared/blendgpu.js';
import { defaultWarp } from '../src/shared/warp.js';

test('Schwarzwert-Ausgleich: Feinkorrektur der Nachbarn als Verschiebungsfeld', () => {
  const [tw, th] = WARP_TILE;
  assert.ok(warpTile(null).every((x) => x === 0));
  const w = defaultWarp(3, 3);
  assert.ok(warpTile(w).every((x) => x === 0), 'unverändertes Gitter verschiebt nichts');
  w.offsets[0] = [0.02, -0.01]; // Ecke oben links
  const t = warpTile(w);
  // nahe der Ecke fast die volle Verschiebung, gegenüber nichts
  assert.ok(Math.abs(t[0] - 0.02) < 0.004 && Math.abs(t[1] + 0.01) < 0.003, `${t[0]}, ${t[1]}`);
  const last = ((th - 1) * tw + tw - 1) * 2;
  assert.ok(Math.abs(t[last]) < 1e-3 && Math.abs(t[last + 1]) < 1e-3);
});
