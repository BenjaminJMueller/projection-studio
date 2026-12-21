// Kalibriergenauigkeit: Der gemeldete Fehler (RMS an den Kamera-Punkten) blieb klein, obwohl das Bild im
// Raum daneben lag. Ursachen und Gegenmittel, die hier geprüft werden:
//  1. Die Messkamera verzeichnet (Webcam, einige Prozent am Rand) → k1/k2 werden mitgeschätzt.
//  2. Kamera-Punkte passen immer zu ihrer eigenen Lösung → Kontrollfehler an den Punkten von Hand.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildRaycaster, selfCalibrate, solveCamera, globalCalibrate, projectorRay } from '../src/core/autocal.js';
import { projectPoint, pixelRay, solveProjector, cameraCenter, manualWeight, pointWeights, COARSE_WEIGHT } from '../src/core/solver.js';
import { getLensPreset } from '../src/core/lenses.js';

const v = [], f = [];
for (const l of fs.readFileSync(new URL('../examples/Gewoelbedecke_mit_Wandstreifen_16k.obj', import.meta.url), 'utf8').split('\n')) {
  if (l.startsWith('v ')) v.push(l.trim().split(/\s+/).slice(1, 4).map(Number));
  else if (l.startsWith('f ')) { const ix = l.trim().split(/\s+/).slice(1).map((s) => Number(s.split('/')[0]) - 1); for (let k = 1; k + 1 < ix.length; k++) f.push(ix[0], ix[k], ix[k + 1]); }
}
const intersect = buildRaycaster(Float32Array.from(v.flat()), Uint32Array.from(f));
const lens = getLensPreset('epson-eb535w-1080p');
const W = 1920, H = 1080, CW = 1920, CH = 1080;
const sub = (a, b) => a.map((x, i) => x - b[i]), nrm = (a) => { const l = Math.hypot(...a); return a.map((x) => x / l); };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const look = (C, target, up, fl, cx, cy, extra = {}) => { const z = nrm(sub(target, C)), x = nrm(cross(z, up)), y = cross(z, x), R = [x, y, z]; return { R, t: R.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2])), f: fl, cx, cy, mirror: false, ...extra }; };
// Innenring wie im Gesamttest: Projektor frontal auf eine Wand, darüber das Gewölbe
const truth = look([2, -2, -2.8], [2, 0.65, -5.8], [0, 0, 1], 0.5 * W, 965, 1.186 * H);
const Cp = cameraCenter(truth.R, truth.t);
const rng = (seed) => () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5);

/** Zellen (Projektorpixel ↔ Kamerapixel) so, wie eine Kamera mit radialer Verzeichnung sie misst. */
function measure(k1, k2 = 0, stations = 2, seed = 5) {
  const rnd = rng(seed), gauss = () => { let s = 0; for (let i = 0; i < 6; i++) s += rnd(); return s * Math.SQRT2; };
  const aim = intersect(Cp, pixelRay(truth, W / 2, H / 2)).point;
  const fC = CW / (2 * Math.tan((67 * Math.PI) / 360));
  return [[0.6, 2.6, 0.9], [-0.9, 2.5, 0.5], [0.2, 2.2, -0.6]].slice(0, stations).map((o) => {
    const cam = look(sub(aim, o), aim, [0, 0, 1], fC, CW / 2 + 6, CH / 2 - 4, { k1, k2 }), Cc = cameraCenter(cam.R, cam.t), cells = [];
    for (let a = 0; a < 34; a++) for (let b = 0; b < 20; b++) {
      const u = 20 + (a / 33) * (W - 40), vv = 20 + (b / 19) * (H - 40), X = intersect(Cp, pixelRay(truth, u, vv))?.point;
      if (!X) continue;
      const q = projectPoint(cam, X);
      if (q.z <= 0 || q.u < 5 || q.v < 5 || q.u > CW - 5 || q.v > CH - 5) continue;
      const d = sub(X, Cc), dist = Math.hypot(...d), h2 = intersect(Cc, d.map((x) => x / dist));
      if (!h2 || Math.abs(h2.t - dist) > 2e-3) continue; // verdeckt
      cells.push({ u, v: vv, x: q.u + 0.3 * gauss(), y: q.v + 0.3 * gauss() });
    }
    return { cells, camW: CW, camH: CH, group: 'cam', truth: cam };
  });
}
// Modellecken, die der Projektor wirklich trifft: daran wird der wahre Fehler einer Lösung gemessen
const feats = [];
for (let i = 0; i < v.length; i += 3) {
  const q = projectPoint(truth, v[i]);
  if (q.z <= 0 || q.u < 30 || q.v < 30 || q.u > W - 30 || q.v > H - 30) continue;
  const d = sub(v[i], Cp), dist = Math.hypot(...d), h2 = intersect(Cp, d.map((x) => x / dist));
  if (h2 && Math.abs(h2.t - dist) < 5e-3) feats.push({ X: v[i], p: [q.u, q.v] });
}
const trueError = (sol, shift = [0, 0]) => Math.sqrt(feats.reduce((s, ft) => { const q = projectPoint(sol, ft.X); return s + (q.u - ft.p[0] - shift[0]) ** 2 + (q.v - ft.p[1] - shift[1]) ** 2; }, 0) / feats.length);
const handPoints = (targets, noise, seed = 3, shift = [0, 0]) => { const rnd = rng(seed); return targets.map(([a, b], i) => { const ft = feats.reduce((m, x) => { const d = Math.hypot(x.p[0] - a * W, x.p[1] - b * H); return d < m.d ? { d, x } : m; }, { d: Infinity }).x; return { id: i + 1, world: ft.X, image: [ft.p[0] + shift[0] + 2 * noise * rnd(), ft.p[1] + shift[1] + 2 * noise * rnd()], enabled: true }; }); };
const SPOTS = [[0.1, 0.1], [0.9, 0.1], [0.5, 0.3], [0.1, 0.9], [0.9, 0.9], [0.5, 0.7], [0.3, 0.5], [0.7, 0.5], [0.5, 0.1], [0.5, 0.95]];

test('Verzeichnung: Projektion und Rückprojektion passen zusammen, ohne k1/k2 bleibt alles wie bisher', () => {
  const cam = { ...truth, k1: -0.09, k2: 0.02 };
  for (const [u, vv] of [[100, 80], [960, 540], [1800, 1000], [40, 1040]]) {
    const d = pixelRay(cam, u, vv), q = projectPoint(cam, Cp.map((c, i) => c + 3 * d[i]));
    assert.ok(Math.hypot(q.u - u, q.v - vv) < 1e-3, `${u},${vv} → ${q.u},${q.v}`);
  }
  const X = [1.5, 2.0, -4.5], a = projectPoint(truth, X), b = projectPoint({ ...truth, k1: 0, k2: 0 }, X);
  assert.deepEqual([a.u, a.v], [b.u, b.v]);
});

test('Kamera mit Verzeichnung: solveCamera findet k1 und passt deutlich besser als die Lochkamera', () => {
  const s = measure(-0.08)[0];
  const pts = s.cells.map((c) => ({ world: intersect(Cp, pixelRay(truth, c.u, c.v)).point, image: [c.x, c.y] }));
  const res = solveCamera(pts, CW, CH);
  assert.ok(res.ok, res.message);
  assert.ok(Math.abs(res.solution.k1 + 0.08) < 0.02, `k1 ${res.solution.k1}`);
  assert.ok(res.solution.rms < 0.6, `rms ${res.solution.rms}`);
});

test('Kamera-Kalibrierung mit verzeichnender Kamera: wahrer Fehler bleibt klein (früher 9–20 px bei gemeldeten 1–3 px)', { timeout: 300000 }, () => {
  const rough = handPoints([[0.12, 0.15], [0.88, 0.15], [0.5, 0.5], [0.2, 0.88], [0.8, 0.85]], 25, 5);
  const start = solveProjector({ points: rough, width: W, height: H, lens, mountMode: 'auto' }).solution;
  for (const k1 of [-0.08, 0.05, 0]) {
    const res = selfCalibrate({ start, sessions: measure(k1), manual: rough, width: W, height: H, lens, mountMode: 'auto' }, intersect);
    assert.ok(res.ok, res.message);
    const te = trueError(res.solution);
    console.log(`k1 ${k1}: gemeldet ${res.solution.rms.toFixed(2)} px, Kamera ${res.joint.camRms.toFixed(2)} px, wahr ${te.toFixed(2)} px (Start ${trueError(start).toFixed(0)} px)`);
    assert.ok(te < 2, `wahrer Fehler ${te.toFixed(1)} px`);
    assert.ok(res.joint.camRms < 1, `Kamera ${res.joint.camRms}`);
  }
});

test('Kontrollfehler: Punkte von Hand decken auf, wenn Kamera-Punkte gut passen, das Bild aber daneben liegt', () => {
  // Kamera-Punkte einer in sich stimmigen, aber im Raum um 12 px verschobenen Lage (z. B. Modell ≠ Raum)
  const rnd = rng(11), shift = [12, -5];
  const auto = feats.filter((_, i) => i % 3 === 0).map((ft) => ({ world: ft.X, image: [ft.p[0] + rnd(), ft.p[1] + rnd()], enabled: true, auto: true }));
  const only = solveProjector({ points: auto, width: W, height: H, lens, mountMode: 'auto' });
  assert.ok(only.solution.rms < 1);
  assert.equal(only.solution.check, null);
  assert.ok(only.warnings.some((w) => w.text === 'Noch nicht am Raum geprüft'), 'Hinweis ohne Punkte von Hand');
  // drei genau gesetzte Punkte von Hand am echten Raum
  const hand = handPoints(SPOTS.slice(0, 3), 1, 3, shift);
  const mw = manualWeight(hand.length, auto.length);
  const both = solveProjector({ points: [...hand.map((h) => ({ ...h, weight: mw })), ...auto], width: W, height: H, lens, mountMode: 'auto' });
  const s = both.solution;
  console.log(`Passung ${s.rms.toFixed(2)} px, Kontrollfehler ${s.check.rms.toFixed(1)} px an ${s.check.count} Punkten, wahr ${trueError(s, shift).toFixed(1)} px`);
  assert.ok(s.rms < s.check.rms, 'Passung allein sieht besser aus als der Kontrollfehler');
  assert.equal(s.check.count, 3);
  assert.ok(s.check.rms > 6, `Kontrollfehler ${s.check.rms} zeigt die Abweichung`);
  assert.ok(both.warnings.some((w) => /^Punkte von Hand weichen ab/.test(w.text)));
  assert.notEqual(both.quality, 'sehr gut');
  // passen Kamera und Raum zusammen, bleibt der Kontrollfehler klein und es gibt keinen Hinweis
  const fine = solveProjector({ points: [...handPoints(SPOTS.slice(0, 3), 1).map((h) => ({ ...h, weight: mw })), ...auto], width: W, height: H, lens, mountMode: 'auto' });
  assert.ok(fine.solution.check.rms < 3, `Kontrollfehler ${fine.solution.check.rms}`);
  assert.ok(!fine.warnings.some((w) => /Punkte von Hand|geprüft/.test(w.text)));
});

test('Kontrollfehler nur von Hand: ehrlicher als der RMS bei wenigen Punkten, bei zu wenigen keine Aussage', () => {
  const few = solveProjector({ points: handPoints(SPOTS.slice(0, 4), 1.5), width: W, height: H, lens, mountMode: 'auto' });
  assert.ok(few.ok);
  assert.equal(few.solution.check, null, 'mit 4 Punkten keine Kontrolle möglich');
  const res = solveProjector({ points: handPoints(SPOTS, 1.5), width: W, height: H, lens, mountMode: 'auto' });
  const s = res.solution, te = trueError(s);
  console.log(`10 Punkte von Hand: RMS ${s.rms.toFixed(2)} px, Kontrollfehler ${s.check.rms.toFixed(2)} px, wahr ${te.toFixed(2)} px`);
  assert.ok(s.check.rms > s.rms, 'Kontrollfehler liegt über der Passung');
  assert.ok(s.check.rms < 6);
  assert.equal(s.check.auto, 0);
});

test('Startpunkte verziehen die Kamera-Lösung nicht, nachgesetzte Punkte zählen weiter voll', () => {
  const rnd = rng(11);
  const auto = feats.filter((_, i) => i % 3 === 0).map((ft) => ({ world: ft.X, image: [ft.p[0] + rnd(), ft.p[1] + rnd()], enabled: true, auto: true }));
  const hand = handPoints(SPOTS.slice(0, 4), 4); // wie grob geklickt, aber nah genug, um nicht abgewählt zu werden
  const solve = (pts) => { const w = pointWeights(pts, auto.length); return trueError(solveProjector({ points: [...pts.map((x, i) => ({ ...x, weight: w[i] })), ...auto], width: W, height: H, lens, mountMode: 'auto' }).solution); };
  const before = solve(hand), after = solve(hand.map((x) => ({ ...x, coarse: true })));
  console.log(`4 Startpunkte neben ${auto.length} Kamera-Punkten: voll gewichtet ${before.toFixed(2)} px, als Startpunkte ${after.toFixed(2)} px`);
  assert.ok(before > 0.8 && after < 0.3, `${before} → ${after}`);
  // Gewichte: alte Projekte (ohne Markierung) unverändert, Startpunkte zählen beim vollen Gewicht nicht mit
  assert.deepEqual(pointWeights(hand, 400), hand.map(() => manualWeight(4, 400)));
  assert.deepEqual(pointWeights([{ ...hand[0], coarse: true }, hand[1]], 400), [COARSE_WEIGHT, manualWeight(1, 400)]);
  assert.deepEqual(pointWeights(hand.map((x) => ({ ...x, coarse: true })), 0), [1, 1, 1, 1], 'ohne Kamera-Punkte zählen alle gleich');
});

test('Projektor-Objektiv mit Verzeichnung: Gesamtausgleich erkennt sie, ohne Verzeichnung ändert sich nichts', { timeout: 300000 }, () => {
  const other = look([2, -2, -0.8], [2, 0.65, 2.2], [0, 0, -1], 0.498 * W, 955, 1.195 * H), T = { P1: truth, P4: other };
  const fC = CW / (2 * Math.tan((67 * Math.PI) / 360));
  const run = (pk, projectorDistortion) => {
    const rnd = rng(5), gauss = () => { let s = 0; for (let i = 0; i < 6; i++) s += rnd(); return s * Math.SQRT2; };
    const sessions = [[[3, -2, -2.4], [1.6, 2, -2.4]], [[0.8, -2, -1.2], [2.4, 2, -1.2]], [[2, -2, 0], [2, 2, -2.2]], [[2, -2.2, -3.6], [2, 2, -1.6]]].map(([pos, aim]) => {
      const cam = look(pos, aim, [0, 0, 1], fC, CW / 2 + 6, CH / 2 - 4), Cc = cameraCenter(cam.R, cam.t);
      const views = Object.entries(T).map(([id, t]) => {
        const C = cameraCenter(t.R, t.t), cells = [];
        for (let a = 0; a < 24; a++) for (let b = 0; b < 13; b++) {
          const u = 40 + a * 80, vv = 40 + b * 80, X = intersect(C, projectorRay({ ...t, pk }, u, vv))?.point;
          if (!X) continue;
          const q = projectPoint(cam, X);
          if (q.z <= 0 || q.u < 5 || q.v < 5 || q.u > CW - 5 || q.v > CH - 5) continue;
          const d = sub(X, Cc), dist = Math.hypot(...d), h = intersect(Cc, d.map((x) => x / dist));
          if (h && Math.abs(h.t - dist) < 2e-3) cells.push({ u, v: vv, x: q.u + 0.3 * gauss(), y: q.v + 0.3 * gauss() });
        }
        return { id, cells };
      }).filter((x) => x.cells.length >= 12);
      return { views, camW: CW, camH: CH, group: 'cam' };
    });
    const projectors = Object.entries(T).map(([id, t]) => ({ id, start: { ...t, center: cameraCenter(t.R, t.t) }, width: W, height: H, lens, mountMode: 'auto' }));
    const res = globalCalibrate({ projectors, sessions, refine: false, projectorDistortion }, intersect);
    assert.ok(res.ok, res.message);
    // wahrer Fehler: Pixel (u, v) trifft wirklich X, die Lösung legt den Inhalt von X nach π(X)
    const err = Object.fromEntries(Object.entries(T).map(([id, t]) => {
      let se = 0, n = 0;
      for (let u = 60; u < W; u += 120) for (let vv = 60; vv < H; vv += 120) {
        const X = intersect(cameraCenter(t.R, t.t), projectorRay({ ...t, pk }, u, vv))?.point;
        if (!X) continue;
        const q = projectPoint(res.results[id].solution, X); se += (q.u - u) ** 2 + (q.v - vv) ** 2; n++;
      }
      return [id, Math.sqrt(se / n)];
    }));
    return { err, pk: res.distortion.P1, solution: res.results.P1.solution, camRms: res.camRms };
  };
  const old = run(0.005, false), now = run(0.005, true), none = run(0, true), none0 = run(0, false);
  console.log(`0,5 % Verzeichnung: ohne Korrektur ${old.err.P1.toFixed(1)}/${old.err.P4.toFixed(1)} px, mit ${now.err.P1.toFixed(1)}/${now.err.P4.toFixed(1)} px, gefunden ${now.pk.toFixed(4)} · ohne Verzeichnung ${none.err.P1.toFixed(2)} px`);
  assert.ok(Math.abs(now.pk - 0.005) < 0.0015, `pk ${now.pk}`);
  for (const id of ['P1', 'P4']) assert.ok(now.err[id] < 3 && now.err[id] < 0.6 * old.err[id], `${id}: ${old.err[id]} → ${now.err[id]}`);
  assert.equal(none.pk, 0);
  assert.deepEqual(none.solution.R, none0.solution.R);
  assert.equal(now.solution.pk, undefined, 'die Lösung bleibt eine Lochkamera');
});
