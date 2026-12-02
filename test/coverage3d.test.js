import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { packGrids, ndcToPixel, tileOf } from '../src/renderer/coverage3d.js';
import { viewProjMatrix } from '../src/shared/scene.js';
import { projectPoint } from '../src/core/solver.js';
import { coverageReport } from '../src/core/autocal.js';

const rotX = (a) => [[1, 0, 0], [0, Math.cos(a), -Math.sin(a)], [0, Math.sin(a), Math.cos(a)]];

test('3D-Ansicht trifft dieselbe Kachel wie die Karte (auch gespiegelt)', () => {
  for (const mirror of [false, true]) {
    const sol = { R: rotX(0.3), t: [0.2, -0.4, 4], f: 1500, cx: 980, cy: 520, width: 1920, height: 1080, mirror };
    const M = viewProjMatrix(sol);
    for (const X of [[0.3, 0.2, 0.1], [-0.6, 0.4, -0.2], [0.9, -0.3, 0.5]]) {
      const q = projectPoint(sol, X);
      const c = new THREE.Vector4(...X, 1).applyMatrix4(M);
      const [u, v] = ndcToPixel(c.x / c.w, c.y / c.w, 1920, 1080);
      assert.ok(Math.abs(u - q.u) < 1e-6 && Math.abs(v - q.v) < 1e-6, `${mirror} ${u},${v} vs ${q.u},${q.v}`);
      const rep = coverageReport([[q.u, q.v]], 1920, 1080);
      const [tx, ty] = tileOf(u, v, 1920, 1080, rep.gx, rep.gy);
      assert.equal(rep.grid[ty * rep.gx + tx], 1);
    }
  }
});

test('Raster mehrerer Projektoren liegen übereinander in einer Textur', () => {
  const a = { grid: [1, 0, 0, 0, 0, 1] }, b = { grid: [0, 1, 0, 0, 0, 0] };
  const d = packGrids([a, b], 3, 2);
  const at = (i, x, y) => d[((i * 2 + y) * 3 + x) * 4];
  assert.equal(at(0, 0, 0), 255);
  assert.equal(at(0, 2, 1), 255);
  assert.equal(at(1, 1, 0), 255);
  assert.equal(at(1, 0, 0), 0);
  assert.equal(d.length, 3 * 2 * 2 * 4);
});
