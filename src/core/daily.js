// Tagesabgleich: kleine Verschiebungen der Projektoren seit der Kalibrierung mit der Kamera ausgleichen.
//
// Über Nacht verrutschen Projektoren und Spiegel um wenige Pixel (Wärme, Erschütterung). Neu kalibrieren ist
// dafür unnötig und würde auch die Feinkorrektur von Hand wieder in Frage stellen. Stattdessen:
//
// Referenz (einmal, wenn das Bild sitzt): Die Kamera misst, an welcher Stelle ihres Bilds jeder Projektorpixel
// ankommt. Dazu wird ihre Lage am Modell gemerkt.
// Abgleich (täglich): dieselbe Messung. Aus beiden folgt je Stelle im Raum, welcher Projektorpixel sie damals (a0)
// und welcher sie heute (a1) trifft. Der Inhalt, der damals bei a0 stand, muss heute bei a1 stehen: Versatz a1 − a0.
// Das ist ein Vergleich zweier Messungen: Abweichungen zwischen Raum und Modell, Reste der Kalibrierung und
// Korrekturen von Hand stecken in beiden und heben sich auf.
//
// Die Kamera darf etwas anders stehen als bei der Referenz. Ihre neue Lage folgt robust daraus, dass die meisten
// Projektoren an ihrer Stelle geblieben sind. Verschieben sich alle Projektoren gemeinsam, ist das von einer
// bewegten Kamera nicht zu unterscheiden.
//
// Das Ergebnis ist ein Versatzfeld über das ganze Projektorbild (warp.day). Die Lösung der Kalibrierung und die
// übrige Feinkorrektur bleiben unverändert, jeder Abgleich bezieht sich auf die Referenz (kein Aufsummieren).
import { projectPoint, cameraCenter, levenbergMarquardt } from './solver.js';
import { rodrigues, rodriguesInv, solveSPD, norm3, sub3 } from './linalg.js';
import { solveCamera, surfacePoint } from './autocal.js';
import { thinCells } from '../shared/graycode.js';
import { makeWarp, fixField, sampleField } from '../shared/warp.js';
import { fixGridSize, bilinear, fitField, evalField, stats } from './overlap.js';

const REF_CELLS = 600; // Zellen je Projektor und Standort in der Referenz (liegt in der Projektdatei)
const MAX_DAY = 100; // px: mehr ist keine Tagesschwankung, dann neu kalibrieren
const DAY_SPACING = 120; // px zwischen Stützstellen: das Feld ist glatt, ein grobes Gitter hält Projektdatei und Rückgängig klein
const MIN_PAIRS = 20;
const MIN_SEEN = 0.1; // Anteil des Projektorbilds, der gemessen sein muss: aus einer Ecke lässt sich das ganze Bild nicht ableiten
const r2 = (x) => Math.round(x * 100) / 100;

/**
 * Referenz aus Messungen. o.projectors: [{ id, solution, width, height, warp }],
 * o.sessions: [{ views: [{ id, cells: [{u,v,x,y}] }], camW, camH, image? }].
 * Rückgabe { ok, ref: { sites: [{ camW, camH, cam, image, views: [{ id, w, h, cells: [u,v,x,y, …], day? }] }] }, projectors: [ids] }.
 */
export function makeDayRef(o, intersect) {
  const byId = new Map(o.projectors.filter((p) => p.solution).map((p) => [p.id, { ...p, full: makeWarp(p.warp || null) }]));
  const sites = [], seen = new Set();
  let message = 'Die Kamera sieht zu wenig von den Projektorbildern auf dem Modell.';
  for (const s of o.sessions) {
    const views = [], pts = [];
    for (const v of s.views) {
      const p = byId.get(v.id);
      if (!p) continue;
      if (v.cells.length < MIN_PAIRS) continue;
      // Ort jeder gemerkten Zelle aus ihren Nachbarn gemittelt: das Rauschen der Referenz bliebe sonst für immer darin
      const smooth = lookup(v.cells, (c) => [c.u, c.v], (c) => [c.x, c.y]);
      const cells = thinCells(v.cells, p.width, p.height, REF_CELLS).map((c) => { const q = smooth(c.u, c.v); return q && { u: c.u, v: c.v, x: q[0], y: q[1] }; }).filter(Boolean);
      if (cells.length < MIN_PAIRS) continue;
      const day = fixField({ day: p.warp?.day }); // heute wirksame Tageskorrektur gehört zum Zustand der Referenz
      views.push({ id: p.id, w: p.width, h: p.height, cells: cells.flatMap((c) => [r2(c.u), r2(c.v), r2(c.x), r2(c.y)]), ...(day ? { day: { cols: day.cols, rows: day.rows, d: day.d } } : {}) });
      const step = Math.max(1, Math.floor(cells.length / 200));
      for (let i = 0; i < cells.length; i += step) {
        const c = cells[i], [su, sv] = p.full.inverse(c.u / p.width, c.v / p.height);
        const X = surfacePoint(p.solution, su * p.width, sv * p.height, intersect);
        if (X) pts.push({ world: X, image: [c.x, c.y] });
      }
    }
    if (views.length < 2) { message = 'Die Kamera sieht nur einen Projektor. Sie muss mindestens zwei sehen.'; continue; }
    const cam = pts.length >= 12 ? solveCamera(pts, s.camW, s.camH) : { ok: false };
    if (!cam.ok) continue;
    const { R, t, f, cx, cy, k1 = 0, k2 = 0 } = cam.solution;
    sites.push({ camW: s.camW, camH: s.camH, cam: { R, t, f, cx, cy, k1, k2, mirror: false }, image: s.image || null, views });
    for (const v of views) seen.add(v.id);
  }
  return sites.length === o.sessions.length ? { ok: true, ref: { sites }, projectors: [...seen] } : { ok: false, message };
}

/** Nachschlagen in Messzellen: key(c) → Ort, val(c) → Wert; örtlich linear zwischen den Nachbarn, null am Rand und in Lücken. */
function lookup(cells, key, val) {
  const K = cells.map(key), V = cells.map(val);
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const [x, y] of K) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  const size = Math.max(1e-6, 1.6 * Math.sqrt(((x1 - x0) * (y1 - y0)) / Math.max(1, cells.length))); // im Mittel gut zwei Zellen je Fach
  const grid = new Map(), at = (x) => Math.floor(x / size);
  K.forEach(([x, y], i) => { const k = at(x) * 65536 + at(y); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(i); });
  return (x, y) => {
    const near = [];
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
      for (const n of grid.get((at(x) + i) * 65536 + at(y) + j) || []) {
        const dx = K[n][0] - x, dy = K[n][1] - y;
        if (dx * dx + dy * dy <= size * size) near.push([dx, dy, n]);
      }
    }
    // Nachbarn auf allen Seiten: nur zwischen Messwerten, nie darüber hinaus
    if (near.length < 4 || !near.some((q) => q[0] <= 0) || !near.some((q) => q[0] >= 0) || !near.some((q) => q[1] <= 0) || !near.some((q) => q[1] >= 0)) return null;
    const A = [[1e-9, 0, 0], [0, 1e-9, 0], [0, 0, 1e-9]], a = [0, 0, 0], b = [0, 0, 0];
    const v0 = V[near[0][2]];
    for (const [dx, dy, n] of near) {
      const q = [1, dx / size, dy / size];
      for (let i = 0; i < 3; i++) { for (let j = 0; j < 3; j++) A[i][j] += q[i] * q[j]; a[i] += q[i] * (V[n][0] - v0[0]); b[i] += q[i] * (V[n][1] - v0[1]); }
    }
    const sa = solveSPD(A, a), sb = solveSPD(A, b);
    return sa && sb ? [v0[0] + sa[0], v0[1] + sb[0]] : null;
  };
}

/** Kameralage gegenüber der Referenz: ausgehend von mehreren Startwerten die, bei der die meisten Projektoren an ihrer Stelle liegen. */
function relocate(cam0, groups, camW, camH) {
  const S = Math.max(0.25, camW / 3840); // Maßstab der robusten Gewichtung, in Kamerapixeln
  const sets = groups.map((g) => {
    const step = Math.max(1, Math.floor(g.length / 150)), use = g.filter((_, i) => i % step === 0), w = Math.sqrt(10 / use.length); // zählt wie 10 unabhängige Punkte
    return use.map((p) => ({ ...p, w }));
  });
  const C0 = cameraCenter(cam0.R, cam0.t), r0 = rodriguesInv(cam0.R);
  const camOf = (x) => ({ ...cam0, R: rodrigues([x[0], x[1], x[2]]), t: [x[3], x[4], x[5]], f: x[6] });
  const resid = (pts, s) => (x) => {
    const C = camOf(x), out = [];
    for (const p of pts) {
      const q = projectPoint(C, p.world);
      if (!(q.z > 0)) { out.push(10 * p.w, 0); continue; }
      const ex = q.u - p.image[0], ey = q.v - p.image[1], e2 = (ex * ex + ey * ey) / (s * s);
      // Geman-McClure: Projektoren, die sich bewegt haben, ziehen kaum. Der kleine Anteil Cauchy unterscheidet auch
      // dann noch näher und weiter weg, wenn sich alle bewegt haben.
      const k = (p.w * Math.sqrt(1 / (1 + e2) + 0.15 * (e2 > 1e-9 ? Math.log1p(e2) / e2 : 1))) / s;
      out.push(k * ex, k * ey);
    }
    out.push((x[6] / cam0.f - 1) / 0.01); // Autofokus ändert die Brennweite nur wenig
    // Die Kamera steht ungefähr am alten Platz (Zentimeter, wenige Grad). Ohne das ließe sich auch ein verrutschter
    // Projektor durch eine Kamera an ganz anderer Stelle erklären.
    const far = norm3(sub3(cameraCenter(C.R, C.t), C0)) / 0.1, turn = norm3([x[0] - r0[0], x[1] - r0[1], x[2] - r0[2]]) / 0.05;
    out.push(3.5 * Math.sqrt(Math.log1p(far * far)), Math.sqrt(Math.log1p(turn * turn)));
    return out;
  };
  const vec = (c) => [...rodriguesInv(c.R), ...c.t, c.f, 0, 0];
  const all = sets.flat(), full = resid(all, S);
  const cost = (x) => full(x).reduce((a, r) => a + r * r, 0);
  const fit = (pts, s, x) => levenbergMarquardt(resid(pts, s), x, [0, 1, 2, 3, 4, 5, 6], 25).p;
  let best = null;
  const offer = (x) => { x = fit(all, S, x); const c = cost(x); if (!best || c < best.c) best = { x, c }; };
  // Grobe Lage aus allen, dann jeden Projektor einmal weglassen bzw. allein nehmen: Der verrutschte soll die Kamera nicht mitziehen
  const g = solveCamera(all, camW, camH), starts = [vec(cam0), ...(g.ok ? [vec(g.solution)] : [])].map((x) => fit(all, 20 * S, x));
  for (const x of starts) offer(x);
  const rough = best.x;
  for (let k = 0; k < sets.length; k++) { offer(fit(sets.filter((_, i) => i !== k).flat(), 6 * S, rough)); offer(fit(sets[k], 6 * S, rough)); }
  // Unbewegte Kamera ist der Normalfall (feste Halterung): nur davon abweichen, wenn es klar besser passt
  if (cost(vec(cam0)) <= 1.2 * best.c + 1) return { cam: cam0, moved: 0 };
  const cam = camOf(best.x);
  return { cam, moved: norm3(sub3(cameraCenter(cam.R, cam.t), cameraCenter(cam0.R, cam0.t))) };
}

/** Eine Messung gegen einen Standort der Referenz: Versatz-Proben je Projektor. */
function matchSite(site, s, byId, intersect) {
  const groups = [], views = [];
  for (const v of s.views) {
    const p = byId.get(v.id), r = site.views.find((x) => x.id === v.id);
    if (!p || !r || r.w !== p.width || r.h !== p.height || v.cells.length < MIN_PAIRS) continue;
    const seenAt = lookup(v.cells, (c) => [c.u, c.v], (c) => [c.x, c.y]);
    const ref = [], g = [];
    for (let i = 0; i < r.cells.length; i += 4) {
      const [u, w, x, y] = r.cells.slice(i, i + 4), X = surfacePoint(site.cam, x, y, intersect);
      if (!X) continue;
      ref.push({ u, v: w, world: X });
      const at = seenAt(u, w);
      if (at) g.push({ world: X, image: at });
    }
    if (g.length < MIN_PAIRS) continue;
    groups.push(g); views.push({ p, r, ref, cells: v.cells });
  }
  if (groups.length < 2) return { shared: groups.length, count: 0 };
  const { cam, moved } = relocate(site.cam, groups, s.camW, s.camH);
  const out = new Map();
  let count = 0;
  for (const { p, r, ref, cells } of views) {
    const lit = lookup(cells, (c) => [c.x, c.y], (c) => [c.u, c.v]), list = [];
    for (const q of ref) {
      const c = projectPoint(cam, q.world), a = c.z > 0 ? lit(c.u, c.v) : null;
      if (a) list.push({ u: q.u, v: q.v, d: [a[0] - q.u, a[1] - q.v] });
    }
    count += list.length;
    out.set(p.id, { list, base: r.day || null });
  }
  return { shared: groups.length, count, moved, out };
}

/** Verschiebung, Drehung, Größe und Trapez (erste Ordnung) als 8 lineare Parameter. */
const row = (x, y) => [[1, x, y, 0, 0, 0, x * x, x * y], [0, 0, 0, 1, x, y, x * y, y * y]];
const TERM_SIGMA = [1e3, 8, 8, 1e3, 8, 8, 6, 6]; // erwartete Größe in px: hält wenig gemessene Bilder ruhig
function fitGlobal(list, W, H) {
  const at = (s) => row((2 * s.u) / W - 1, ((2 * s.v) / H - 1) * (H / W));
  let c = null, w = list.map(() => 1);
  // Start mit dem Median, dann mit fallendem Gewicht für Ausreißer
  const med = [0, 1].map((k) => list.map((s) => s.d[k]).sort((a, b) => a - b)[list.length >> 1]);
  const err = (s, c) => { const r = at(s); return Math.hypot(...[0, 1].map((k) => (c ? r[k].reduce((a, v, i) => a + v * c[i], 0) : med[k]) - s.d[k])); };
  for (let it = 0; it < 8; it++) {
    const e = list.map((s) => err(s, c)), m = Math.max(0.3, [...e].sort((a, b) => a - b)[e.length >> 1]);
    w = e.map((x) => 1 / (1 + (x / (2 * m)) ** 2));
    const A = Array.from({ length: 8 }, () => new Array(8).fill(0)), b = new Array(8).fill(0);
    const k = Math.min(1, 80 / list.length) / 0.25; // benachbarte Zellen sind nicht unabhängig
    list.forEach((s, n) => { const r = at(s); for (let q = 0; q < 2; q++) for (let i = 0; i < 8; i++) { b[i] += k * w[n] * r[q][i] * s.d[q]; for (let j = 0; j < 8; j++) A[i][j] += k * w[n] * r[q][i] * r[q][j]; } });
    for (let i = 0; i < 8; i++) A[i][i] += 1 / TERM_SIGMA[i] ** 2;
    c = solveSPD(A, b) || c;
    if (!c) return null;
  }
  return (u, v) => { const r = row((2 * u) / W - 1, ((2 * v) / H - 1) * (H / W)); return [0, 1].map((q) => r[q].reduce((a, x, i) => a + x * c[i], 0)); };
}

/**
 * Tageskorrektur. o wie bei makeDayRef, dazu o.ref. Welcher Referenz-Standort zu einer Messung gehört, findet sich von selbst.
 * Rückgabe { ok, results: { id: { ok, day: { cols, rows, d }, before, after, measured } }, moved (m), missing: [ids] }.
 * before: Versatz gegenüber der Referenz mit der gerade wirksamen Korrektur, after: Rest mit der neuen (Projektorpixel).
 */
export function dayCorrection(o, intersect) {
  const byId = new Map(o.projectors.map((p) => [p.id, p]));
  const samples = new Map();
  let moved = 0, shared = 0;
  for (const s of o.sessions) {
    let best = null;
    for (const site of o.ref.sites) {
      const m = matchSite(site, s, byId, intersect);
      shared = Math.max(shared, m.shared);
      // meiste wiedergefundene Stellen; fast gleich viele: der Standort, dem die Kamera näher ist
      if (m.out && (!best || m.count > 1.1 * best.count || (m.count > 0.9 * best.count && m.moved < best.moved))) best = m;
    }
    if (!best) continue;
    moved = Math.max(moved, best.moved);
    for (const [id, { list, base }] of best.out) {
      const own = samples.get(id) || [];
      // Referenz mit damals schon wirksamer Tageskorrektur: der neue Versatz kommt zu ihr hinzu
      for (const q of list) { const p = byId.get(id), b = base ? sampleField(base, q.u / p.width, q.v / p.height) : [0, 0]; own.push({ ...q, d: [q.d[0] + b[0] * p.width, q.d[1] + b[1] * p.height] }); }
      samples.set(id, own);
    }
  }
  if (!samples.size) return { ok: false, message: shared ? 'Die Kamera sieht nur einen Projektor der Referenz. Sie muss mindestens zwei sehen.' : 'Die Kamera sieht nichts aus der Referenz. Kamera wie auf dem Referenzbild aufstellen.' };
  const results = {};
  for (const [id, all] of samples) {
    const p = byId.get(id), W = p.width, H = p.height;
    const list = all.filter((s) => Math.hypot(...s.d) <= 2 * MAX_DAY);
    const big = all.length - list.length > 0.5 * all.length;
    if (list.length < MIN_PAIRS || big) { results[id] = { ok: false, message: big ? 'zu stark verschoben, neu kalibrieren' : 'zu wenig gesehen' }; continue; }
    const tiles = new Set(list.map((s) => Math.floor((s.v / H) * 9) * 16 + Math.floor((s.u / W) * 16)));
    const measured = tiles.size / 144;
    if (measured < MIN_SEEN) { results[id] = { ok: false, message: 'zu wenig gesehen' }; continue; }
    const model = fitGlobal(list, W, H);
    if (!model) { results[id] = { ok: false, message: 'zu wenig gesehen' }; continue; }
    // Rest (Spiegel, Tiefe im Raum) als glattes Feld, das außerhalb des Gemessenen ausläuft
    const g = fixGridSize(W, H, DAY_SPACING), n = g.cols * g.rows;
    const rest = list.map((s) => { const m = model(s.u, s.v); return { ...s, b: bilinear(g, W, H, s.u, s.v), r: [s.d[0] - m[0], s.d[1] - m[1]] }; });
    const e = rest.map((s) => Math.hypot(...s.r)), med = [...e].sort((a, b) => a - b)[e.length >> 1];
    const keep = rest.filter((_, i) => e[i] <= Math.max(2, 4 * med));
    const F = fitField(g, keep, new Float32Array(n).fill(1), 1, 0.05);
    const d = new Array(2 * n);
    let worst = 0;
    for (let k = 0; k < n; k++) {
      const m = model(((k % g.cols) / (g.cols - 1)) * W, (Math.floor(k / g.cols) / (g.rows - 1)) * H);
      const du = m[0] + F[0][k], dv = m[1] + F[1][k];
      worst = Math.max(worst, Math.hypot(du, dv));
      d[2 * k] = +(du / W).toFixed(6); d[2 * k + 1] = +(dv / H).toFixed(6);
    }
    if (worst > 1.5 * MAX_DAY) { results[id] = { ok: false, message: 'zu stark verschoben, neu kalibrieren' }; continue; }
    const now = fixField({ day: p.warp?.day });
    const before = keep.map((s) => { const f = now ? sampleField(now, s.u / W, s.v / H) : [0, 0]; return Math.hypot(s.d[0] - f[0] * W, s.d[1] - f[1] * H); });
    const after = keep.map((s) => { const m = model(s.u, s.v), f = evalField(F, s.b); return Math.hypot(s.d[0] - m[0] - f[0], s.d[1] - m[1] - f[1]); });
    results[id] = { ok: true, day: { ...g, d }, before: stats(before), after: stats(after), measured, samples: keep.length };
  }
  const known = new Set(o.ref.sites.flatMap((s) => s.views.map((v) => v.id)));
  const missing = [...known].filter((id) => byId.has(id) && !results[id]);
  const ok = Object.values(results).some((r) => r.ok);
  return { ok, results, moved, missing, ...(ok ? {} : { message: 'Die Projektoren sind zu stark verschoben. Bitte neu kalibrieren.' }) };
}

/** Referenz ohne diese Projektoren (sie wurden neu kalibriert). Standorte mit weniger als zwei Projektoren entfallen, null ohne Rest. */
export function dropFromRef(ref, ids) {
  if (!ref) return null;
  if (!ref.sites.some((s) => s.views.some((v) => ids.includes(v.id)))) return ref;
  const sites = ref.sites.map((s) => ({ ...s, views: s.views.filter((v) => !ids.includes(v.id)) })).filter((s) => s.views.length > 1);
  return sites.length ? { ...ref, sites } : null;
}
