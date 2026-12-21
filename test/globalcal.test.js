// Gesamtausgleich wie im Gesamttest (Innenring, 4 Projektoren, Kamera an 4 Standorten, simulierte Kamera),
// mit groben Startwerten, die früher danebengingen: falsche Spiegelung (P2, P4) und ein Projektor (P3),
// der sich mit seinen wenigen eigenen Zellen in ein Nebenminimum gelöst hat und die Kameras mitzog.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeSimSource } from './e2e/simCamera.js';
import { buildRaycaster, globalCalibrate, refineStart } from '../src/core/autocal.js';
import { patternPlan, GrayDecoder, filterCells, thinCells } from '../src/shared/graycode.js';
import { projectPoint, solveProjector } from '../src/core/solver.js';
import { getLensPreset } from '../src/core/lenses.js';

const v = [], f = [];
for (const l of fs.readFileSync(new URL('../examples/Gewoelbedecke_mit_Wandstreifen_16k.obj', import.meta.url), 'utf8').split('\n')) {
  if (l.startsWith('v ')) v.push(l.trim().split(/\s+/).slice(1, 4).map(Number));
  else if (l.startsWith('f ')) { const ix = l.trim().split(/\s+/).slice(1).map((s) => Number(s.split('/')[0]) - 1); for (let k = 1; k + 1 < ix.length; k++) f.push(ix[0], ix[k], ix[k + 1]); }
}
const model = { geometry: { attributes: { position: { array: Float32Array.from(v.flat()), count: v.length } }, index: { array: Uint32Array.from(f) } } };
const intersect = buildRaycaster(model.geometry.attributes.position.array, model.geometry.index.array);
const lens = getLensPreset('epson-eb535w-1080p');
const W = 1920, H = 1080;
const mk = (C, target, up) => {
  const sub = (a, b) => a.map((x, i) => x - b[i]), nrm = (a) => { const l = Math.hypot(...a); return a.map((x) => x / l); };
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const z = nrm(sub(target, C)), x = nrm(cross(z, up)), y = cross(z, x), R = [x, y, z];
  return { R, t: R.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2])), f: 0.5 * W, cx: 965, cy: 1.186 * H, mirror: false };
};
// wie in test/e2e/smoke.mjs: Innenring, jeder Beamer schaut frontal auf eine Wand
const col = [2.0, 0, -1.8];
const inner = (dir, off, h, ty) => mk([col[0] + dir[0] * off, h, col[2] + dir[2] * off], [col[0] + dir[0] * 4, ty, col[2] + dir[2] * 4], dir.map((x) => -x));
const truth = { P1: inner([0, 0, -1], 1.0, -2.0, 0.65), P2: inner([1, 0, 0], 1.0, -1.6, 0.4), P3: inner([-1, 0, 0], 1.0, -1.6, 0.4), P4: inner([0, 0, 1], 1.0, -2.0, 0.65) };
const ids = Object.keys(truth);
const imageError = (a, b) => {
  let se = 0, n = 0;
  const pos = model.geometry.attributes.position.array;
  for (let i = 0; i < pos.length; i += 3 * 29) {
    const X = [pos[i], pos[i + 1], pos[i + 2]], p = projectPoint(a, X);
    if (p.z <= 0 || p.u < 0 || p.v < 0 || p.u >= W || p.v >= H) continue;
    const q = projectPoint(b, X);
    se += (p.u - q.u) ** 2 + (p.v - q.v) ** 2; n++;
  }
  return Math.sqrt(se / n);
};

test('Gesamtausgleich Innenring: grobe Startwerte mit falscher Spiegelung und Nebenminimum', { timeout: 300000 }, () => {
  let r = 19; // diese groben Punkte ergaben früher P1–P4 um 3–7 px daneben
  const rnd = () => ((r = (r * 16807) % 2147483647) / 2147483647 - 0.5);
  const projectors = ids.map((id) => {
    const t = truth[id], vis = [];
    for (const X of v) { const q = projectPoint(t, X); if (q.z > 0 && q.u > 60 && q.u < 1860 && q.v > 60 && q.v < 1020) vis.push({ X, q }); }
    const manual = [[0.12, 0.15], [0.88, 0.15], [0.5, 0.5], [0.2, 0.88], [0.8, 0.85]].map(([a, b]) => {
      const best = vis.reduce((m, x) => { const d = Math.hypot(x.q.u - a * W, x.q.v - b * H); return d < m.d ? { d, x } : m; }, { d: Infinity }).x;
      return { world: best.X, image: [best.q.u + 50 * rnd(), best.q.v + 50 * rnd()], enabled: true };
    });
    return { id, start: solveProjector({ points: manual, width: W, height: H, lens, mountMode: 'auto' }).solution, manual, width: W, height: H, lens, mountMode: 'auto' };
  });
  assert.ok(projectors.some((p) => p.start.mirror), 'Szenario: mindestens ein Startwert falsch gespiegelt');
  const src = makeSimSource(model, Object.fromEntries(ids.map((id) => [id, { solution: truth[id], resolution: [W, H] }])));
  const sessions = [];
  for (const pair of [['P1', 'P2'], ['P2', 'P4'], ['P3', 'P1'], ['P4', 'P3']]) {
    src.aimAt(...pair);
    const views = [];
    for (const id of ids) {
      const plan = patternPlan(W, H, 3), dec = new GrayDecoder(src.width, src.height, plan);
      for (const fr of plan.frames) { src.pattern = { projectors: [id], frame: fr, shift: 3, level: 255 }; dec.add(fr, src.render()); }
      if (dec.litFraction < 0.005) continue;
      views.push({ id, cells: thinCells(filterCells(dec.cells(dec.assess().drop)), W, H, 300) });
    }
    sessions.push({ views, camW: src.width, camH: src.height, group: 'cam' });
  }
  const steps = [];
  const res = globalCalibrate({ projectors, sessions }, intersect, (kind, i, n) => steps.push([kind, i, n]));
  // Anzeige beim Rechnen: vier Schritte in fester Reihenfolge, mit Zähler je Projektor und Standort
  assert.deepEqual([...new Set(steps.map((x) => x[0]))], ['single', 'site', 'joint', 'result']);
  assert.deepEqual(steps.find((x) => x[0] === 'site').slice(1), [1, sessions.length]);
  assert.equal(steps.filter((x) => x[0] === 'single').length, projectors.length);
  assert.ok(res.ok, res.message);
  // Auf mehrere Kerne verteilt (Schritt 1 je Projektor vorab, dann refine: false) kommt genau dasselbe heraus
  const pre = projectors.map((p) => refineStart(structuredClone(p), sessions.map((s) => ({ ...s, views: s.views.filter((x) => x.id === p.id) })), intersect));
  const res2 = globalCalibrate({ projectors: pre, sessions, refine: false }, intersect);
  const pose = (x) => { const { R, t, f, cx, cy, mirror, rms } = x; return { R, t, f, cx, cy, mirror, rms }; };
  for (const id of ids) assert.deepEqual(pose(res2.results[id].solution), pose(res.results[id].solution), `verteilt gerechnet weicht ab: ${id}`);
  const msg = ids.map((id) => `${id}: ${imageError(truth[id], projectors.find((p) => p.id === id).start).toFixed(1)} → ${res.results[id]?.ok ? imageError(truth[id], res.results[id].solution).toFixed(2) : '–'} px`).join(' · ');
  console.log(msg, `· Kamera ${res.camRms.toFixed(2)} px, ${res.ms} ms`);
  for (const id of ids) {
    assert.ok(res.results[id]?.ok, msg);
    assert.ok(imageError(truth[id], res.results[id].solution) < 2, msg);
    assert.equal(res.results[id].solution.mirror, false, msg);
  }
});
