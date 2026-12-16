// Überlappungen nachkalibrieren: Projektoren mit einer Abweichung vom Lochkamera-Modell (wie Linse oder
// welliger Spiegel), die keine Lösung abbilden kann. Die Kamera misst die Überlappungen, danach müssen
// beide Projektoren in der Überlappung denselben Inhalt an dieselbe Stelle legen.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeSimSource } from './e2e/simCamera.js';
import { buildRaycaster, surfacePoint } from '../src/core/autocal.js';
import { overlapCorrection, overlapZones, fixGridSize } from '../src/core/overlap.js';
import { patternPlan, GrayDecoder, filterCells } from '../src/shared/graycode.js';
import { projectPoint, cameraCenter } from '../src/core/solver.js';
import { makeWarp, isIdentity, warpGLSL, defaultWarp, resizeWarp, fixOffset } from '../src/shared/warp.js';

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
  return { R, t: R.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2])), f: 0.5 * W, cx: 965, cy: 1.186 * H, mirror: false };
};
const col = [2.0, 0, -1.8];
const inner = (dir, off, h, ty) => mk([col[0] + dir[0] * off, h, col[2] + dir[2] * off], [col[0] + dir[0] * 4, ty, col[2] + dir[2] * 4], dir.map((x) => -x));
const sol = { P1: inner([0, 0, -1], 1.0, -2.0, 0.65), P2: inner([1, 0, 0], 1.0, -1.6, 0.4), P3: inner([-1, 0, 0], 1.0, -1.6, 0.4), P4: inner([0, 0, 1], 1.0, -2.0, 0.65) };
const ids = Object.keys(sol);
// je Projektor eine andere, glatte Abweichung von bis zu ~5 px
const distort = (k) => (u, v) => [4 * Math.sin((u / W) * 4.1 + k) * Math.cos((v / H) * 2.3 - k), 3.5 * Math.cos((u / W) * 3.3 - 0.7 * k) * Math.sin((v / H) * 3.1 + k)];
const truths = Object.fromEntries(ids.map((id, k) => [id, { solution: sol[id], resolution: [W, H], distort: distort(k + 1) }]));
const C = Object.fromEntries(ids.map((id) => [id, cameraCenter(sol[id].R, sol[id].t)]));
const seesTrue = (id, X) => {
  const q = projectPoint(sol[id], X);
  if (!(q.z > 0) || q.u < 0 || q.v < 0 || q.u > W || q.v > H) return null;
  const d = X.map((x, i) => x - C[id][i]), dist = Math.hypot(...d), hit = intersect(C[id], d.map((x) => x / dist));
  return hit && Math.abs(hit.t - dist) < 1e-3 * dist + 1e-4 ? q : null;
};
/** Wo im Modell landet der Inhalt, den Projektor id wirklich auf X wirft? (in Pixeln von id gegenüber X) */
const shownError = (id, X, warp) => {
  const q = seesTrue(id, X);
  if (!q) return null;
  const [du, dv] = truths[id].distort(q.u, q.v), a = [q.u + du, q.v + dv];
  const [pu, pv] = makeWarp(warp).inverse(a[0] / W, a[1] / H);
  return [pu * W - q.u, pv * H - q.v]; // Inhalt, der bei X erscheint, gehört eigentlich nach (pu, pv)
};
/** Versatz zwischen zwei Projektoren in ihrer Überlappung (px des feiner auflösenden), an Modellpunkten. */
function pairMismatch(warps) {
  const errs = [];
  for (let i = 0; i < v.length; i += 3) {
    const X = v[i];
    const seen = ids.filter((id) => seesTrue(id, X));
    for (let a = 0; a < seen.length; a++) for (let b = a + 1; b < seen.length; b++) {
      const ea = shownError(seen[a], X, warps[seen[a]]), eb = shownError(seen[b], X, warps[seen[b]]);
      // Inhalt von b in Pixeln von a: über den Modellpunkt, den b zeigt
      const qb = seesTrue(seen[b], X), Xb = surfacePoint(sol[seen[b]], qb.u + eb[0], qb.v + eb[1], intersect);
      const qa = seesTrue(seen[a], X), Xa = surfacePoint(sol[seen[a]], qa.u + ea[0], qa.v + ea[1], intersect);
      if (!Xa || !Xb) continue;
      // in Pixeln des Projektors, der dort feiner auflöst (streifend auftreffende Ränder zählen sonst vielfach)
      const px = (id) => { const s1 = projectPoint(sol[id], Xa), s2 = projectPoint(sol[id], Xb); return Math.hypot(s1.u - s2.u, s1.v - s2.v); };
      errs.push(Math.min(px(seen[a]), px(seen[b])));
    }
  }
  errs.sort((x, y) => x - y);
  return { rms: Math.sqrt(errs.reduce((s, e) => s + e * e, 0) / errs.length), p95: errs[Math.floor(errs.length * 0.95)], n: errs.length };
}

test('Feinkorrektur: Überlappungs-Korrektur wirkt bilinear, ist abschaltbar und bleibt beim Gitterwechsel', () => {
  const w = defaultWarp(5, 5);
  assert.ok(isIdentity(w));
  const { cols, rows } = fixGridSize(W, H);
  w.fix = { cols, rows, d: new Array(2 * cols * rows).fill(0) };
  assert.ok(isIdentity(w), 'nur Nullen: keine Korrektur');
  const k = 10 * cols + 20;
  w.fix.d[2 * k] = 0.002; w.fix.d[2 * k + 1] = -0.001;
  assert.ok(!isIdentity(w));
  const at = [20 / (cols - 1), 10 / (rows - 1)];
  const o = makeWarp(w).offset(...at);
  assert.ok(Math.abs(o[0] - 0.002) < 1e-9 && Math.abs(o[1] + 0.001) < 1e-9);
  const half = fixOffset(w, (20.5) / (cols - 1), at[1]);
  assert.ok(Math.abs(half[0] - 0.001) < 1e-9);
  assert.match(warpGLSL(w), /WARP_FIX\[/);
  assert.ok(resizeWarp(w, 9, 9).fix === w.fix);
  w.fix.off = true;
  assert.ok(isIdentity(w), 'ausgeschaltet');
  assert.doesNotMatch(warpGLSL(w), /WARP_FIX\[/);
  assert.doesNotMatch(warpGLSL(defaultWarp(5, 5)), /WARP_FIX\[/);
});

test('Überlappungen nachkalibrieren: Innenring, verzerrte Projektoren, Kamera auf jede Überlappung gerichtet', { timeout: 600000 }, () => {
  const P = ids.map((id) => ({ id, solution: sol[id], width: W, height: H, warp: null }));
  const zones = overlapZones(P.map((p) => ({ ...p, C: C[p.id], rect: { x0: 0, y0: 0, x1: W, y1: H }, grid: fixGridSize(W, H) })), intersect);
  for (const id of ids) assert.ok(zones[id].partners.length >= 1, `${id} überlappt mit niemandem`);
  const src = makeSimSource(model, truths, { w: 560, h: 315 });
  // Kamera auf die Überlappungen richten (wie man es von Hand täte): je Paar Anfang, Mitte und Ende der Zone
  const sessions = [];
  const aims = [];
  for (const id of ids) {
    const z = zones[id];
    for (const other of z.partners) {
      if (other < id) continue;
      const nodes = [];
      for (let k = 0; k < z.inside.length; k++) {
        if (!z.inside[k]) continue;
        const u = (k % z.cols) / (z.cols - 1), vv = Math.floor(k / z.cols) / (z.rows - 1);
        const X = surfacePoint(sol[id], u * W, vv * H, intersect);
        if (X && seesTrue(other, X)) nodes.push([u, vv]);
      }
      if (nodes.length < 4) continue;
      nodes.sort((a, b) => a[0] + a[1] - b[0] - b[1]);
      for (const q of [0.15, 0.5, 0.85]) aims.push([id, ...nodes[Math.floor(q * (nodes.length - 1))]]);
    }
  }
  for (const [id, fu, fv] of aims) {
    src.aimAtImage(id, fu, fv);
    const views = [];
    for (const pid of ids) {
      const plan = patternPlan(W, H, 3), dec = new GrayDecoder(src.width, src.height, plan);
      for (const fr of plan.frames) { src.pattern = { projectors: [pid], frame: fr, shift: 3, level: 255 }; dec.add(fr, src.render()); }
      if (dec.litFraction < 0.005) continue;
      views.push({ id: pid, cells: filterCells(dec.cells(dec.assess().drop)) });
    }
    sessions.push({ views, camW: src.width, camH: src.height });
  }
  const before = pairMismatch({});
  const res = overlapCorrection({ projectors: P, sessions }, intersect);
  assert.ok(res.ok, res.message);
  const warps = Object.fromEntries(ids.map((id) => [id, res.results[id]?.ok ? { ...defaultWarp(5, 5), fix: res.results[id].fix } : null]));
  const after = pairMismatch(warps);
  const info = ids.map((id) => { const r = res.results[id]; return `${id}: ${r?.ok ? `${r.before.rms.toFixed(2)}→${r.after.rms.toFixed(2)} px, ${Math.round(r.measured * 100)} %` : r?.message || '–'}`; }).join(' · ');
  console.log(`Überlappung vorher ${before.rms.toFixed(2)} px (95 %: ${before.p95.toFixed(2)}), nachher ${after.rms.toFixed(2)} px (95 %: ${after.p95.toFixed(2)}), ${before.n} Punkte · ${info} · ${res.ms} ms`);
  assert.ok(after.rms < 0.4 * before.rms, 'Überlappung deutlich besser');
  for (const id of ids) assert.ok(res.results[id].ok && res.results[id].after.rms < 1, `${id} gemessen und angepasst`);
  // Ein zweiter Durchgang mit derselben Messung ersetzt die Korrektur, statt sie doppelt anzuwenden
  const P2 = P.map((p) => ({ ...p, warp: warps[p.id] }));
  const again = overlapCorrection({ projectors: P2, sessions }, intersect);
  const warps2 = Object.fromEntries(ids.map((id) => [id, again.results[id]?.ok ? { ...defaultWarp(5, 5), fix: again.results[id].fix } : warps[id]]));
  const after2 = pairMismatch(warps2);
  assert.ok(after2.rms < after.rms * 1.15 + 0.05, `zweiter Durchgang ${after2.rms.toFixed(2)} px`);
  for (const id of ids) if (again.results[id]?.ok) assert.ok(again.results[id].before.rms < res.results[id].before.rms, `${id}: vorher-Wert zeigt den aktuellen Stand`);
});
