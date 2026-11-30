import test from 'node:test';
import assert from 'node:assert/strict';
import { solveProjector, projectPoint, cameraCenter } from '../src/core/solver.js';
import { getLensPreset } from '../src/core/lenses.js';
import { absoluteOrientation, rodrigues, matVec3, sub3, norm3, normalize3, cross3, scale3 } from '../src/core/linalg.js';
import { loadObjVertices, rng, gauss } from './helpers.js';

const verts = loadObjVertices(new URL('../examples/Gewoelbedecke_mit_Wandstreifen_16k.obj', import.meta.url));
const lens = getLensPreset('epson-eb535w-1080p');
const W = 1920, H = 1080;

function lookAtCam(C, target, up, f, cx, cy, mirror = false) {
  // OpenCV: z vorwärts, y nach unten
  const z = normalize3(sub3(target, C));
  const x = normalize3(cross3(z, up)); // rechts
  const y = cross3(z, x); // unten
  const R = [x, y, z];
  const t = scale3(matVec3(R, C), -1);
  return { R, t, f, cx, cy, mirror };
}

function visiblePoints(cam) {
  const out = [];
  for (const X of verts) {
    const p = projectPoint(cam, X);
    if (p.z > 0 && p.u > 20 && p.u < W - 20 && p.v > 20 && p.v < H - 20) out.push({ world: X, uv: [p.u, p.v] });
  }
  return out;
}

function makeScenario(seed, { clustered = false, n = 6, noise = 1.5, flipped = false } = {}) {
  const r = rng(seed);
  // virtueller Projektor unterhalb, schräg nach oben auf das Gewölbe
  const C = [-1 + 4 * r(), -1.5 - 1.5 * r(), -4 + 4 * r()];
  const target = [C[0] + (r() - 0.5) * 2, 1.8, C[2] + (r() - 0.5) * 2 + 1.0];
  const cy = flipped ? (1 - lens.cyFrac) * H : lens.cyFrac * H;
  const cam = lookAtCam(C, target, flipped ? [0, -1, 0.1] : [0, 1, 0.1], 0.5 * W, W / 2 + 10, cy);
  const vis = visiblePoints(cam);
  if (vis.length < 50) return null;
  let chosen;
  if (clustered) {
    // alle Punkte in einem Bildausschnitt von ca. 35 % der Breite
    const c0 = vis[Math.floor(r() * vis.length)].uv;
    const near = vis.filter((p) => Math.abs(p.uv[0] - c0[0]) < 0.18 * W && Math.abs(p.uv[1] - c0[1]) < 0.18 * H);
    if (near.length < n) return null;
    chosen = Array.from({ length: n }, () => near[Math.floor(r() * near.length)]);
  } else {
    chosen = Array.from({ length: n }, () => vis[Math.floor(r() * vis.length)]);
  }
  const points = chosen.map((p, i) => ({ id: i + 1, world: p.world, image: [p.uv[0] + noise * gauss(r), p.uv[1] + noise * gauss(r)] }));
  return { cam, center: C, points };
}

test('Horn absolute orientation recovers rotation', () => {
  const R = rodrigues([0.3, -0.5, 1.1]);
  const d = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 2, 3]].map(normalize3);
  const b = d.map((x) => matVec3(R, x));
  const R2 = absoluteOrientation(d, b);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) assert.ok(Math.abs(R[i][j] - R2[i][j]) < 1e-9);
});

function runMany(label, opts, minSuccessRate) {
  test(label, () => {
    let ok = 0, total = 0, worst = 0;
    const times = [];
    const maxes = [];
    for (let seed = 1; total < 30 && seed < 400; seed++) {
      const sc = makeScenario(seed, opts);
      if (!sc) continue;
      total++;
      let centerHint = null;
      if (opts.hint) {
        // Modellpunkt nahe der Bildmitte suchen (so wie ein Nutzer ihn anklicken würde)
        let bd = 1e9;
        for (const X of verts) { const q = projectPoint(sc.cam, X); const d = Math.hypot(q.u - W / 2, q.v - H / 2); if (q.z > 0 && d < bd) { bd = d; centerHint = { world: X }; } }
      }
      const res = solveProjector({ points: sc.points, width: W, height: H, lens, centerHint });
      times.push(res.solution?.solveMs ?? 0);
      if (!res.ok) continue;
      const err = norm3(sub3(res.solution.center, sc.center));
      // Reprojektion eines Bildgitters vergleichen (das, was am Ende zählt)
      let maxPx = 0;
      for (const X of verts.filter((_, i) => i % 50 === 0)) {
        const a = projectPoint(sc.cam, X);
        if (!(a.z > 0 && a.u > 0 && a.u < W && a.v > 0 && a.v < H)) continue;
        const b = projectPoint(res.solution, X);
        maxPx = Math.max(maxPx, Math.hypot(a.u - b.u, a.v - b.v));
      }
      maxes.push(maxPx);
      if (maxPx < 60) ok++; // "kein Kippen": Gesamtbild bleibt nah an der Wahrheit
      worst = Math.max(worst, err);
    }
    const rate = ok / total;
    maxes.sort((a, b) => a - b);
    console.log(`${label}: ${ok}/${total} ok, max-Abweichung im Bild median ${maxes[maxes.length >> 1].toFixed(1)} px, 90% ${maxes[Math.floor(maxes.length * 0.9)].toFixed(1)} px, median solve ${times.sort((a, b) => a - b)[times.length >> 1]} ms`);
    assert.ok(rate >= minSuccessRate, `success rate ${rate}`);
  });
}

runMany('6 verteilte Punkte, 1.5px Rauschen', { n: 6 }, 0.9);
runMany('5 verteilte Punkte', { n: 5 }, 0.85);
runMany('6 eng beieinander liegende Punkte (camSchnappr-Problemfall)', { n: 6, clustered: true }, 0.6);
runMany('6 eng liegende Punkte + Bildmitte im Modell angeklickt', { n: 6, clustered: true, hint: true }, 0.75);
runMany('8 Punkte, Beamer kopfüber montiert', { n: 8, flipped: true }, 0.9);

export function debugScenario(seed, opts) {
  const sc = makeScenario(seed, opts);
  if (!sc) return null;
  const res = solveProjector({ points: sc.points, width: W, height: H, lens });
  return { sc, res };
}

test('Vorgegebener Standort: Lösung bleibt in der Nähe, falscher Standort wird abgelehnt', () => {
  let tested = 0;
  for (let seed = 300; seed < 340 && tested < 4; seed++) {
    const sc = makeScenario(seed, { n: 6, noise: 1 });
    if (!sc) continue;
    tested++;
    const ok = solveProjector({ points: sc.points, width: W, height: H, lens, positionPrior: { center: sc.center.map((c) => c + 0.1), sigma: 0.3 } });
    assert.ok(ok.ok, ok.message);
    assert.ok(norm3(sub3(ok.solution.center, sc.center)) < 0.9, 'Lösung im Toleranzbereich');
    // Standort 6 m daneben mit kleiner Toleranz: keine unsinnige Lösung
    const far = solveProjector({ points: sc.points, width: W, height: H, lens, positionPrior: { center: [sc.center[0] + 6, sc.center[1], sc.center[2]], sigma: 0.25 } });
    assert.ok(!far.ok || norm3(sub3(far.solution.center, [sc.center[0] + 6, sc.center[1], sc.center[2]])) <= 0.75);
  }
  assert.ok(tested >= 2);
});

import { lensFor, lensFromSpec, PROJECTOR_DB } from '../src/core/lenses.js';
test('Bildmodus am Projektor: Normal, Zoom und Nativ beim EB-535W', () => {
  const spec = PROJECTOR_DB.find((x) => x.id === 'epson-eb-535w');
  const fit = lensFromSpec(spec, [1920, 1080], 'fit');
  assert.ok(Math.abs(fit.cyFrac - lens.cyFrac) < 0.002, 'Normal passt zur Voreinstellung');
  assert.deepEqual(fit.visible, [1, 1]);
  const fill = lensFromSpec(spec, [1920, 1080], 'fill');
  assert.ok(Math.abs(fill.visible[0] - 0.9) < 1e-6 && fill.visible[1] === 1);
  assert.ok(Math.abs(fill.throwNominal - 0.48 * 0.9) < 1e-6);
  const nat = lensFromSpec(spec, [1920, 1080], 'native');
  assert.ok(Math.abs(nat.visible[0] - 2 / 3) < 1e-6 && Math.abs(nat.visible[1] - 800 / 1080) < 1e-6);
  assert.ok(Math.abs(nat.cyFrac - 0.957) < 0.002);
  // Voreinstellung + Bildmodus
  assert.equal(lensFor({ lens: 'epson-eb535w-1080p', resolution: [1920, 1080] }).cyFrac, lens.cyFrac);
  assert.ok(Math.abs(lensFor({ lens: 'epson-eb535w-1080p', resolution: [1920, 1080], imageMode: 'native' }).cyFrac - 0.957) < 0.002);
});

import { suggestImageMode } from '../src/core/lenses.js';
test('Bildmodus-Hinweis: gemessenes Wurfverhältnis passt zu einem anderen Modus', () => {
  const p = { lens: 'epson-eb535w-1080p', resolution: [1920, 1080], imageMode: 'fit' };
  assert.equal(suggestImageMode(p, null, 0.48), null); // passt
  assert.equal(suggestImageMode(p, null, 0.32), 'native'); // Bild 1,5 × kleiner: Nativ
  assert.equal(suggestImageMode({ ...p, imageMode: 'native' }, null, 0.5), 'fit');
  assert.equal(suggestImageMode({ ...p, resolution: [1280, 800] }, null, 0.32), null); // Signal = Panel: kein Bildmodus
});

import { manualWeight } from '../src/core/solver.js';
test('Punkte von Hand wirken neben vielen Kamera-Punkten', () => {
  // Kamera-Punkte einer leicht falschen Lage (Bild 8 px nach links verschoben), Punkte von Hand richtig
  let sc = null;
  for (let seed = 3; !sc; seed++) sc = makeScenario(seed);
  const truth = sc.cam;
  const vis = visiblePoints(truth), r = rng(5);
  const auto = [];
  for (let i = 0; i < vis.length && auto.length < 400; i += Math.max(1, Math.floor(vis.length / 400))) auto.push({ world: vis[i].world, image: [vis[i].uv[0] - 8 + 0.5 * gauss(r), vis[i].uv[1] + 0.5 * gauss(r)] });
  const pick = (fu, fv) => vis.reduce((b, x) => (Math.hypot(x.uv[0] - fu * W, x.uv[1] - fv * H) < Math.hypot(b.uv[0] - fu * W, b.uv[1] - fv * H) ? x : b));
  const manual = [[0.15, 0.2], [0.85, 0.2], [0.5, 0.8]].map(([a, b]) => pick(a, b)).map((x) => ({ world: x.world, image: x.uv }));
  const err = (sol) => Math.max(...manual.map((m) => { const q = projectPoint(sol, m.world); return Math.hypot(q.u - m.image[0], q.v - m.image[1]); }));
  const solve = (w) => solveProjector({ points: [...auto, ...manual.map((m) => ({ ...m, weight: w }))], width: W, height: H, lens, previous: { ...truth, center: sc.center } }).solution;
  const plain = err(solve(1)), weighted = err(solve(manualWeight(manual.length, auto.length)));
  assert.ok(plain > 6, `ohne Gewicht ${plain.toFixed(1)} px`); // Punkte von Hand gehen unter
  assert.ok(weighted < 3, `mit Gewicht ${weighted.toFixed(1)} px`);
  assert.equal(manualWeight(3, 0), 1);
  assert.equal(manualWeight(0, 400), 1);
});
