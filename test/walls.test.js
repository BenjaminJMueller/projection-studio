import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as THREE from 'three';
import { buildModel, classifyWalls, wallMaterial } from '../src/shared/scene.js';
import { paramKey } from '../src/shared/blendgpu.js';
import { newProject, migrateProject } from '../src/shared/project.js';

// Raum als OBJ: 4 senkrechte Wände (je 2 Dreiecke) und eine flache Decke, optional eine leicht schiefe Wandkachel
function roomObj() {
  const v = [[0, 0, 0], [4, 0, 0], [4, 0, 3], [0, 0, 3], [0, 2, 0], [4, 2, 0], [4, 2, 3], [0, 2, 3]];
  const f = [
    [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 4, 8], [3, 8, 7], [4, 1, 5], [4, 5, 8], // Wände
    [5, 6, 7], [5, 7, 8], // Decke
  ];
  return v.map((p) => `v ${p.join(' ')}`).join('\n') + '\n' + f.map((x) => `f ${x.join(' ')}`).join('\n') + '\n';
}

test('Wände: senkrechte Flächen werden erkannt und ans Ende sortiert', () => {
  const m = buildModel(roomObj());
  assert.equal(m.triangles, 10);
  assert.equal(m.wallTriangles, 8);
  assert.equal(m.wallStart, 6);
  assert.deepEqual(m.geometry.groups.map((g) => [g.start, g.count, g.materialIndex]), [[0, 6, 0], [6, 24, 1]]);
  // die ersten beiden Dreiecke sind die Decke (y = 2)
  const P = m.geometry.attributes.position.array;
  for (let i = 0; i < 6; i++) assert.equal(P[i * 3 + 1], 2);
});

test('Wände: Rauschen wird geglättet, ein schiefes Dreieck in der Wand bleibt Wand', () => {
  // fein unterteilte Wand (x = 0..1, y = 0..1, z = 0) mit einem verkippten Dreieck in der Mitte
  const tri = [];
  const N = 6;
  const z = (i, j) => (i === 3 && j === 3 ? 0.12 : 0); // eine Ecke aus der Ebene gezogen (Scan-Rauschen)
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < N; j++) {
      const a = [i / N, j / N, z(i, j)], b = [(i + 1) / N, j / N, z(i + 1, j)], c = [(i + 1) / N, (j + 1) / N, z(i + 1, j + 1)], d = [i / N, (j + 1) / N, z(i, j + 1)];
      tri.push(...a, ...b, ...c, ...a, ...c, ...d);
    }
  }
  const pos = new Float32Array(tri);
  const raw = classifyWalls(pos, { passes: 0 });
  const smooth = classifyWalls(pos);
  assert.ok(raw.some((w) => !w), 'ohne Glättung gibt es Ausreißer');
  assert.ok(smooth.every((w) => w === 1), 'nach dem Glätten ist alles Wand');
});

test('Wände im Beispielmodell: Gewölbe bleibt, Wandstreifen werden erkannt, Geometrie unverändert', () => {
  const text = fs.readFileSync(new URL('../examples/Gewoelbedecke_mit_Wandstreifen_16k.obj', import.meta.url), 'utf8');
  const m = buildModel(text);
  const P = m.geometry.attributes.position.array;
  let lowWall = 0, low = 0, topWall = 0, top = 0;
  for (let t = 0; t < m.triangles; t++) {
    const y = (P[t * 9 + 1] + P[t * 9 + 4] + P[t * 9 + 7]) / 3, w = t * 3 >= m.wallStart;
    if (y < 1.0) { low++; lowWall += w; }
    if (y > 1.95) { top++; topWall += w; }
  }
  assert.ok(lowWall / low > 0.9, `Wandstreifen ${lowWall}/${low}`);
  assert.ok(topWall / top < 0.05, `Gewölbescheitel ${topWall}/${top}`);
  // dieselben Dreiecke wie in der Datei, nur umsortiert: Ecken als Menge gleich
  const corners = (arr) => { const s = []; for (let i = 0; i < arr.length; i += 9) s.push(Array.from(arr.subarray(i, i + 9)).map((x) => x.toFixed(5)).join(',')); return s.sort(); };
  const plain = buildModelUnsorted(text);
  assert.deepEqual(corners(P), corners(plain));
  // Normalen und UV wandern mit (Normale passt zur Fläche)
  const N = m.geometry.attributes.normal.array;
  for (let t = 0; t < m.triangles; t += 97) {
    const o = t * 9;
    const u = [P[o + 3] - P[o], P[o + 4] - P[o + 1], P[o + 5] - P[o + 2]], v = [P[o + 6] - P[o], P[o + 7] - P[o + 1], P[o + 8] - P[o + 2]];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const d = n[0] * N[o] + n[1] * N[o + 1] + n[2] * N[o + 2];
    assert.ok(Math.abs(d) / Math.hypot(...n) > 0.3, `Normale passt nicht zu Dreieck ${t}`);
  }
});

// Referenz: Positionen direkt aus dem OBJ (ohne Sortierung)
function buildModelUnsorted(text) {
  const v = [], out = [];
  for (const l of text.split('\n')) {
    if (l.startsWith('v ')) v.push(l.trim().split(/\s+/).slice(1, 4).map(Number));
    else if (l.startsWith('f ')) {
      const a = l.trim().split(/\s+/).slice(1).map((s) => parseInt(s, 10) - 1);
      for (let i = 1; i + 1 < a.length; i++) out.push(...v[a[0]], ...v[a[i]], ...v[a[i + 1]]);
    }
  }
  return new Float32Array(out);
}

test('Wände ausblenden: Materialpaar nur wenn an, und stabil (kein Neuaufbau je Bild)', () => {
  const m = buildModel(roomObj());
  const a = new THREE.MeshBasicMaterial(), w = new THREE.MeshBasicMaterial();
  assert.equal(wallMaterial(a, w, m, false), a);
  const pair = wallMaterial(a, w, m, true);
  assert.deepEqual(pair, [a, w]);
  assert.equal(wallMaterial(a, w, m, true), pair);
  assert.equal(wallMaterial(a, w, { ...m, wallTriangles: 0 }, true), a);
});

test('Wände ausblenden: Schalter ändert den Masken-Schlüssel, ältere Projekte bleiben aus und unverändert', () => {
  const p = newProject();
  const k = paramKey(p.blend, p.view);
  p.view.hideWalls = true;
  assert.notEqual(paramKey(p.blend, p.view), k);
  const old = newProject();
  delete old.view.hideWalls;
  old.projectors[0].solution = { R: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], t: [1, 2, 3], f: 900, cx: 960, cy: 540, width: 1920, height: 1080 };
  old.projectors[0].points = [{ id: 1, world: [1, 2, 3], image: [10, 20] }];
  const mig = migrateProject(JSON.parse(JSON.stringify(old)));
  assert.equal(mig.view.hideWalls, false);
  assert.deepEqual(mig.projectors[0].solution, old.projectors[0].solution);
  assert.deepEqual(mig.projectors[0].points, old.projectors[0].points);
});
