// Tagesabgleich: Projektoren verrutschen nach der Referenz um einige Pixel, die Kamera steht nicht genau am alten Platz.
// Der Raum weicht dabei vom Modell ab (Verzerrung je Projektor), das darf den Abgleich nicht stören.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeSimSource } from './e2e/simCamera.js';
import { buildRaycaster, surfacePoint } from '../src/core/autocal.js';
import { makeDayRef, dayCorrection, dropFromRef } from '../src/core/daily.js';
import { patternPlan, GrayDecoder, filterCells } from '../src/shared/graycode.js';
import { projectPoint, cameraCenter } from '../src/core/solver.js';
import { rodrigues, matMul, matVec3 } from '../src/core/linalg.js';
import { makeWarp, defaultWarp, resizeWarp, withoutFix, fixField, fixOffset, warpGLSL, isIdentity } from '../src/shared/warp.js';
import { newProject, migrateProject } from '../src/shared/project.js';

const v = [], f = [];
for (const l of fs.readFileSync(new URL('../examples/Gewoelbedecke_mit_Wandstreifen_16k.obj', import.meta.url), 'utf8').split('\n')) {
  if (l.startsWith('v ')) v.push(l.trim().split(/\s+/).slice(1, 4).map(Number));
  else if (l.startsWith('f ')) { const ix = l.trim().split(/\s+/).slice(1).map((s) => Number(s.split('/')[0]) - 1); for (let k = 1; k + 1 < ix.length; k++) f.push(ix[0], ix[k], ix[k + 1]); }
}
const model = { geometry: { attributes: { position: { array: Float32Array.from(v.flat()), count: v.length } }, index: { array: Uint32Array.from(f) } } };
const intersect = buildRaycaster(model.geometry.attributes.position.array, model.geometry.index.array);
const W = 1920, H = 1080;
const mk = (C, target, up) => {
  const sub = (a, b) => a.map((x, i) => x - b[i]), nrm = (a) => { const l = Math.hypot(...a); return a.map((x) => x / l); };
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const z = nrm(sub(target, C)), x = nrm(cross(z, up)), y = cross(z, x), R = [x, y, z];
  return { R, t: matVec3(R, C).map((c) => -c), f: 0.5 * W, cx: 965, cy: 1.186 * H, mirror: false };
};
const col = [2.0, 0, -1.8];
const inner = (dir, off, h, ty) => mk([col[0] + dir[0] * off, h, col[2] + dir[2] * off], [col[0] + dir[0] * 4, ty, col[2] + dir[2] * 4], dir.map((x) => -x));
const sol = { P1: inner([0, 0, -1], 1.0, -2.0, 0.65), P2: inner([1, 0, 0], 1.0, -1.6, 0.4), P3: inner([-1, 0, 0], 1.0, -1.6, 0.4), P4: inner([0, 0, 1], 1.0, -2.0, 0.65) };
const ids = Object.keys(sol);
/** Projektor etwas gedreht (Grad) und verschoben (m). */
const nudge = (s, deg, move) => {
  const C = cameraCenter(s.R, s.t).map((c, i) => c + move[i]), R = matMul(rodrigues(deg.map((d) => (d * Math.PI) / 180)), s.R);
  return { ...s, R, t: matVec3(R, C).map((c) => -c) };
};
const distort = (k) => (u, w) => [4 * Math.sin((u / W) * 4.1 + k) * Math.cos((w / H) * 2.3 - k), 3.5 * Math.cos((u / W) * 3.3 - 0.7 * k) * Math.sin((w / H) * 3.1 + k)];
const truthsOf = (sols) => Object.fromEntries(ids.map((id, k) => [id, { solution: sols[id], resolution: [W, H], distort: distort(k + 1) }]));
const camera = { w: 640, h: 360, hfov: 95 };
function measure(sols, offset, aim = [2, 1.8, -1.8]) {
  const src = makeSimSource(model, truthsOf(sols), { ...camera, offset });
  src.aimAtPoint(aim); // fester Punkt im Raum, unabhängig von den verrutschten Projektoren
  const views = [];
  for (const id of ids) {
    const plan = patternPlan(W, H, 3), dec = new GrayDecoder(src.width, src.height, plan);
    for (const fr of plan.frames) { src.pattern = { projectors: [id], frame: fr, shift: 3, level: 255 }; dec.add(fr, src.render()); }
    if (dec.litFraction >= 0.005) views.push({ id, cells: filterCells(dec.cells(dec.assess().drop)) });
  }
  return { views, camW: src.width, camH: src.height };
}
/** Abstand (px) zwischen dem Pixel, das eine Raumstelle heute trifft, und dem, auf das die Korrektur ihren alten Inhalt legt. */
function errorOf(id, today, day) {
  const c = reference.ref.sites[0].views.find((x) => x.id === id).cells, us = c.filter((_, i) => i % 4 === 0), vs = c.filter((_, i) => i % 4 === 1);
  const [u0, u1, v0, v1] = [Math.min(...us), Math.max(...us), Math.min(...vs), Math.max(...vs)]; // nur im gemessenen Bereich
  const k = ids.indexOf(id) + 1, w = makeWarp(day ? { ...defaultWarp(2, 2), day } : null), e = [];
  const hit = (s, X) => { const q = projectPoint(s, X); const [a, b] = distort(k)(q.u, q.v); return q.z > 0 ? [q.u + a, q.v + b] : null; };
  for (let i = 0; i < v.length; i += 3) {
    const a = hit(sol[id], v[i]), b = hit(today[id], v[i]);
    if (!a || !b || a[0] < u0 || a[1] < v0 || a[0] > u1 || a[1] > v1) continue;
    const [x, y] = w.forward(a[0] / W, a[1] / H);
    e.push(Math.hypot(x * W - b[0], y * H - b[1]));
  }
  return Math.sqrt(e.reduce((s, x) => s + x * x, 0) / e.length);
}
/** Versatz zwischen zwei Projektoren, wo sie dieselbe Stelle treffen (px): das sieht man als Doppelkante. */
function pairError(today, days) {
  const lands = (id, X) => { // wo der Inhalt, der bei der Referenz auf X lag, heute landet
    const k = ids.indexOf(id) + 1, q = projectPoint(sol[id], X), t = projectPoint(today[id], X);
    if (!(q.z > 0) || q.u < 60 || q.v < 60 || q.u > W - 60 || q.v > H - 60) return null;
    const hit = surfacePoint(sol[id], q.u, q.v, intersect);
    if (!hit || Math.hypot(...hit.map((c, i) => c - X[i])) > 0.02) return null; // verdeckt
    const a = distort(k)(q.u, q.v), b = distort(k)(t.u, t.v), w = makeWarp(days[id] ? { ...defaultWarp(2, 2), day: days[id] } : null);
    const [x, y] = w.forward((q.u + a[0]) / W, (q.v + a[1]) / H);
    return surfacePoint(today[id], x * W - b[0], y * H - b[1], intersect);
  };
  const e = [];
  for (let i = 0; i < v.length; i += 3) {
    const at = ids.map((id) => [id, lands(id, v[i])]).filter((x) => x[1]);
    for (let a = 0; a < at.length; a++) for (let b = a + 1; b < at.length; b++) {
      const px = (id) => { const s1 = projectPoint(sol[id], at[a][1]), s2 = projectPoint(sol[id], at[b][1]); return Math.hypot(s1.u - s2.u, s1.v - s2.v); };
      e.push(Math.min(px(at[a][0]), px(at[b][0])));
    }
  }
  e.sort((x, y) => x - y);
  return { rms: Math.sqrt(e.reduce((s, x) => s + x * x, 0) / e.length), p90: e[Math.floor(0.9 * e.length)], n: e.length };
}
const P = ids.map((id) => ({ id, solution: sol[id], width: W, height: H, warp: null }));
const CAM = [0.3, 4, 0.2]; // sieht alle vier
const reference = makeDayRef({ projectors: P, sessions: [measure(sol, CAM)] }, intersect);

test('Referenz: kompakt, übersteht Speichern und Laden, alte Projekte bleiben ohne', () => {
  assert.ok(reference.ok, reference.message);
  assert.ok(reference.projectors.length === 4, reference.projectors.join());
  assert.ok(JSON.stringify(reference.ref).length < 120000);
  assert.equal(migrateProject({ ...newProject(), dayRef: undefined }).dayRef, null);
  assert.deepEqual(migrateProject(JSON.parse(JSON.stringify({ ...newProject(), dayRef: reference.ref }))).dayRef, JSON.parse(JSON.stringify(reference.ref)));
  assert.equal(dropFromRef(reference.ref, ['P9']), reference.ref);
  assert.equal(dropFromRef(reference.ref, ids), null);
  assert.ok(dropFromRef(reference.ref, ['P1']).sites[0].views.every((x) => x.id !== 'P1'));
});

const cases = {
  'nichts verändert': { cam: CAM, today: sol },
  'ein Projektor verrutscht, Kamera fest': { cam: CAM, today: { ...sol, P2: nudge(sol.P2, [0.3, -0.25, 0.15], [0.004, 0, -0.003]) } },
  'alle etwas verrutscht, Kamera 12 cm daneben': { cam: [0.4, 3.95, 0.25], common: true, today: { P1: nudge(sol.P1, [0.1, 0.05, 0], [0, 0.002, 0]), P2: nudge(sol.P2, [0.3, -0.2, 0.1], [0, 0, 0]), P3: nudge(sol.P3, [-0.05, 0.1, -0.1], [0.002, 0, 0]), P4: nudge(sol.P4, [-0.08, 0, 0.1], [0, 0, 0]) } },
  'ein Projektor verrutscht, Kamera 7 cm daneben': { cam: [0.36, 3.97, 0.23], today: { ...sol, P2: nudge(sol.P2, [0.29, -0.23, 0.17], [0, 0, 0]) } },
  'nur die Kamera steht anders': { cam: [0.4, 3.95, 0.25], today: sol },
};
for (const [name, c] of Object.entries(cases)) test(`Abgleich: ${name}`, { timeout: 300000 }, () => {
  const s = measure(c.today, c.cam), t0 = Date.now();
  const res = dayCorrection({ projectors: P, sessions: [s], ref: JSON.parse(JSON.stringify(reference.ref)) }, intersect);
  assert.ok(res.ok, res.message);
  const lines = [];
  for (const [id, r] of Object.entries(res.results)) {
    assert.ok(r.ok, `${id}: ${r.message}`);
    lines.push([id, errorOf(id, c.today, null), errorOf(id, c.today, r.day), r.before.rms, r.after.rms]);
  }
  console.log(name, `Kamera ${(res.moved * 100).toFixed(1)} cm, ${Date.now() - t0} ms ·`, lines.map((l) => `${l[0]} ${l[1].toFixed(1)}→${l[2].toFixed(2)} (gemeldet ${l[3].toFixed(1)}→${l[4].toFixed(2)})`).join(' · '));
  const pair = [pairError(c.today, {}), pairError(c.today, Object.fromEntries(Object.entries(res.results).map(([id, r]) => [id, r.day])))];
  console.log(`  Überlappungen ${pair[0].rms.toFixed(2)} → ${pair[1].rms.toFixed(2)} px (90 %: ${pair[1].p90.toFixed(2)}, ${pair[1].n} Stellen)`);
  assert.ok(pair[1].rms < Math.max(1.2, 0.35 * pair[0].rms), `Überlappungen ${pair[1].rms}`);
  // Haben sich alle bewegt, bleibt offen, was davon die Kamera war: das Gesamtbild darf um wenige Pixel wandern
  if (c.common) assert.ok(lines.every(([, , now]) => now < 9), 'Gesamtbild bleibt ungefähr an seiner Stelle');
  for (const [id, was, now] of lines) if (!c.common) assert.ok(now < Math.max(1.2, 0.35 * was), `${id}: ${was.toFixed(2)} → ${now.toFixed(2)} px`);
  // Nach dem Übernehmen noch einmal gemessen: kaum Rest, gleiche Korrektur (kein Aufsummieren)
  const again = dayCorrection({ projectors: P.map((p) => ({ ...p, warp: res.results[p.id]?.ok ? { ...defaultWarp(5, 5), day: res.results[p.id].day } : null })), sessions: [s], ref: reference.ref }, intersect);
  for (const [id, r] of Object.entries(again.results)) if (r.ok) { assert.ok(r.before.rms < 0.8, `${id} danach ${r.before.rms}`); assert.deepEqual(r.day.d, res.results[id].day.d); }
});

test('Referenz mit schon wirksamer Tageskorrektur: gleicher Stand ergibt dieselbe Korrektur', { timeout: 300000 }, () => {
  const g = { cols: 49, rows: 28 }, day = { ...g, d: Array.from({ length: 2 * g.cols * g.rows }, (_, i) => (i % 2 ? -0.002 : 0.003)) };
  const P2 = P.map((p) => ({ ...p, warp: { ...defaultWarp(5, 5), day } })), s = measure(sol, CAM);
  const ref = makeDayRef({ projectors: P2, sessions: [s] }, intersect);
  const res = dayCorrection({ projectors: P2, sessions: [s], ref: ref.ref }, intersect);
  for (const r of Object.values(res.results).filter((x) => x.ok)) { assert.ok(r.before.rms < 0.5, `${r.before.rms}`); assert.ok(Math.abs(r.day.d[100] - 0.003) < 3e-4); }
});

test('Verzerrung: Tageskorrektur wirkt neben der Überlappungs-Korrektur', () => {
  const w = defaultWarp(3, 3), n = 2 * 4 * 3;
  w.fix = { cols: 4, rows: 3, d: new Array(n).fill(0.001) };
  w.day = { cols: 5, rows: 5, d: new Array(50).fill(0.002) };
  assert.ok(Math.abs(fixOffset(w, 0.4, 0.6)[0] - 0.003) < 1e-9);
  assert.ok(Math.abs(makeWarp(w).offset(0.4, 0.6)[1] - 0.003) < 1e-9);
  assert.match(warpGLSL(w), /WARP_FIX\[12\][^;]*0\.003000/);
  assert.equal(fixField(withoutFix(w)), w.day);
  assert.equal(resizeWarp(w, 7, 7).day, w.day);
  w.fix.off = true; w.day.off = true;
  assert.ok(isIdentity(w));
});
