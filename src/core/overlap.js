// Überlappungen nachkalibrieren (mit der Kamera, nach der eigentlichen Kalibrierung).
//
// Wo sich zwei Projektoren überlappen, fällt jeder Rest-Fehler doppelt auf: Linien erscheinen doppelt,
// das Bild wird in der Überblendung weich. Ein Lochkamera-Modell (Solver) kann örtliche Fehler wie
// Linsenverzeichnung oder einen leicht welligen Spiegel nicht abbilden.
//
// Messung: Die Kamera sieht an einem Standort die Streifenmuster aller Projektoren. Ihre Lage im Raum
// folgt aus den vorhandenen Lösungen (alle Projektoren zusammen). Jeder Kamerapixel trifft das Modell an
// einer Stelle S. Ein Projektor, dessen Pixel a dort wirklich ankommt, müsste dort den Inhalt von S
// zeigen, die Lösung legt diesen Inhalt aber an die Stelle p = π(S). Der fehlende Versatz a − p (abzüglich
// der Feinkorrektur von Hand) wird als glattes Versatzfeld je Projektor angepasst, nur in den
// Überlappungen und weich auslaufend. Weil alle Projektoren dieselbe Stelle S der Kamera verwenden,
// passen sie in der Überlappung zueinander, auch wenn die Kameralage selbst etwas ungenau ist.
import { projectPoint, cameraCenter, pixelRay, visibleImageRect } from './solver.js';
import { solveCamera, surfacePoint } from './autocal.js';
import { makeWarp, withoutFix, fixField, sampleField } from '../shared/warp.js';

export const FIX_SPACING = 40; // Projektorpixel zwischen zwei Stützstellen der Korrektur
const MAX_FIX = 40; // px: größere Abweichungen sind keine Feinarbeit mehr (erst Gesamtausgleich)

/** Größe des Korrekturgitters für eine Auflösung. */
export function fixGridSize(W, H, spacing = FIX_SPACING) {
  return { cols: Math.max(2, Math.round(W / spacing) + 1), rows: Math.max(2, Math.round(H / spacing) + 1) };
}

/** Sieht Projektor q die Weltstelle X (im sichtbaren Bild, nicht verdeckt)? */
function sees(q, X, intersect) {
  const r = projectPoint(q.solution, X);
  if (!(r.z > 0) || r.u < q.rect.x0 || r.v < q.rect.y0 || r.u > q.rect.x1 || r.v > q.rect.y1) return false;
  const d = [X[0] - q.C[0], X[1] - q.C[1], X[2] - q.C[2]], dist = Math.hypot(...d);
  const hit = intersect(q.C, [d[0] / dist, d[1] / dist, d[2] / dist]);
  return !!hit && Math.abs(hit.t - dist) < 0.01 * dist + 1e-3;
}

/**
 * Überlappungszonen je Projektor auf dem Korrekturgitter.
 * Rückgabe je Projektor { cols, rows, inside: Uint8Array (Stützstelle liegt in einer Überlappung),
 *   zone: Float32Array (1 in der Überlappung, weich auf 0 über `margin` Pixel), partners: [ids] }.
 */
export function overlapZones(P, intersect, { margin = null } = {}) {
  const out = {};
  for (const p of P) {
    const { cols, rows } = p.grid;
    const n = cols * rows, inside = new Uint8Array(n), partners = new Set();
    for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
      const u = (i / (cols - 1)) * p.width, v = (j / (rows - 1)) * p.height;
      if (u < p.rect.x0 - 1 || v < p.rect.y0 - 1 || u > p.rect.x1 + 1 || v > p.rect.y1 + 1) continue;
      const X = surfacePoint(p.solution, u, v, intersect, 0.05);
      if (!X) continue;
      for (const q of P) {
        if (q === p || !sees(q, X, intersect)) continue;
        inside[j * cols + i] = 1;
        partners.add(q.id);
      }
    }
    // weicher Auslauf außerhalb der Überlappung (Abstand in Pixeln zur nächsten Überlappungs-Stützstelle)
    const M = margin ?? Math.max(80, 0.08 * p.height);
    const sx = p.width / (cols - 1), sy = p.height / (rows - 1);
    const zone = new Float32Array(n);
    const ins = [];
    for (let k = 0; k < n; k++) if (inside[k]) ins.push(k);
    for (let k = 0; k < n; k++) {
      if (inside[k]) { zone[k] = 1; continue; }
      const x = (k % cols) * sx, y = Math.floor(k / cols) * sy;
      let best = Infinity;
      for (const m of ins) { const d = Math.hypot((m % cols) * sx - x, Math.floor(m / cols) * sy - y); if (d < best) best = d; }
      if (best < M) { const t = best / M; zone[k] = 1 - t * t * (3 - 2 * t); }
    }
    out[p.id] = { cols, rows, inside, zone, partners: [...partners] };
  }
  return out;
}

/** Bilineare Gewichte der Stelle (u, v) in Pixeln auf dem Gitter: [k00, w00, k10, w10, k01, w01, k11, w11]. */
export function bilinear(g, W, H, u, v) {
  const gx = Math.min(1, Math.max(0, u / W)) * (g.cols - 1), gy = Math.min(1, Math.max(0, v / H)) * (g.rows - 1);
  const ix = Math.min(g.cols - 2, Math.floor(gx)), iy = Math.min(g.rows - 2, Math.floor(gy));
  const tx = gx - ix, ty = gy - iy, k = iy * g.cols + ix;
  return [k, (1 - tx) * (1 - ty), k + 1, tx * (1 - ty), k + g.cols, (1 - tx) * ty, k + g.cols + 1, tx * ty];
}

/**
 * Glattes Feld F (zwei Komponenten) auf dem Gitter: Σ (B F − r)² + λ Σ Nachbarn (F_a − F_b)² + μ Σ F².
 * Konjugierte Gradienten; nur Stützstellen mit zone > 0 sind frei, die anderen bleiben 0.
 */
export function fitField(g, samples, zone, lambda, mu) {
  const n = g.cols * g.rows;
  const free = new Int32Array(n).fill(-1), ids = [];
  for (let k = 0; k < n; k++) if (zone[k] > 0) { free[k] = ids.length; ids.push(k); }
  const m = ids.length;
  const F = [new Float64Array(n), new Float64Array(n)];
  if (!m) return F;
  const edges = [];
  for (const k of ids) {
    const i = k % g.cols;
    if (i + 1 < g.cols && free[k + 1] >= 0) edges.push(free[k], free[k + 1]);
    if (k + g.cols < n && free[k + g.cols] >= 0) edges.push(free[k], free[k + g.cols]);
  }
  const Ax = (x, y) => {
    y.fill(0);
    for (const s of samples) {
      const b = s.b;
      let t = 0;
      for (let q = 0; q < 8; q += 2) { const f = free[b[q]]; if (f >= 0) t += b[q + 1] * x[f]; }
      for (let q = 0; q < 8; q += 2) { const f = free[b[q]]; if (f >= 0) y[f] += b[q + 1] * t; }
    }
    for (let e = 0; e < edges.length; e += 2) { const a = edges[e], c = edges[e + 1], d = lambda * (x[a] - x[c]); y[a] += d; y[c] -= d; }
    for (let i = 0; i < m; i++) y[i] += mu * x[i];
  };
  for (let comp = 0; comp < 2; comp++) {
    const rhs = new Float64Array(m);
    for (const s of samples) for (let q = 0; q < 8; q += 2) { const f = free[s.b[q]]; if (f >= 0) rhs[f] += s.b[q + 1] * s.r[comp]; }
    const x = new Float64Array(m), r = Float64Array.from(rhs), d = Float64Array.from(rhs), Ad = new Float64Array(m);
    let rr = r.reduce((a, v) => a + v * v, 0);
    const stop = 1e-10 * rr + 1e-14;
    for (let it = 0; it < 400 && rr > stop; it++) {
      Ax(d, Ad);
      let dAd = 0;
      for (let i = 0; i < m; i++) dAd += d[i] * Ad[i];
      if (!(dAd > 0)) break;
      const a = rr / dAd;
      let rr2 = 0;
      for (let i = 0; i < m; i++) { x[i] += a * d[i]; r[i] -= a * Ad[i]; rr2 += r[i] * r[i]; }
      const beta = rr2 / rr;
      for (let i = 0; i < m; i++) d[i] = r[i] + beta * d[i];
      rr = rr2;
    }
    ids.forEach((k, i) => { F[comp][k] = x[i]; });
  }
  return F;
}

export const evalField = (F, b) => {
  const o = [0, 0];
  for (let q = 0; q < 8; q += 2) { o[0] += b[q + 1] * F[0][b[q]]; o[1] += b[q + 1] * F[1][b[q]]; }
  return o;
};
export const stats = (errs) => {
  if (!errs.length) return { rms: 0, max: 0, p95: 0 };
  const s = [...errs].sort((a, b) => a - b);
  return { rms: Math.sqrt(errs.reduce((a, e) => a + e * e, 0) / errs.length), max: s.at(-1), p95: s[Math.floor(0.95 * (s.length - 1))] };
};

/**
 * Überlappungs-Korrektur aus Kamera-Messungen.
 * o.projectors: [{ id, solution, width, height, visible?: [fx, fy], warp? (Feinkorrektur inkl. bisheriger fix) }]
 * o.sessions: [{ views: [{ id, cells: [{u,v,x,y}] }], camW, camH }] je Kamera-Standort. Zellen ungekürzt.
 * Rückgabe { ok, results: { id: { ok, fix, before, after, samples, partners, measured } }, cameras } oder { ok: false, message }.
 */
export function overlapCorrection(o, intersect) {
  const t0 = Date.now();
  const P = o.projectors.filter((p) => p.solution).map((p) => {
    const [x0, y0, x1, y1] = visibleImageRect(p.width, p.height, p.visible || [1, 1]);
    const full = makeWarp(p.warp || null), hand = makeWarp(withoutFix(p.warp || null));
    const fixOnly = fixField({ fix: p.warp?.fix }); // bisherige Überlappungs-Korrektur ohne Tageskorrektur (die steckt in hand)
    return { ...p, C: cameraCenter(p.solution.R, p.solution.t), rect: { x0, y0, x1, y1 }, grid: fixGridSize(p.width, p.height), full, hand, fixOnly };
  });
  const byId = new Map(P.map((p) => [p.id, p]));
  const zones = overlapZones(P, intersect);
  if (!P.some((p) => zones[p.id].partners.length)) return { ok: false, message: 'Die Projektorbilder überlappen sich nicht.' };

  // 1) Kameralage je Standort aus allen Projektoren, die sie sieht
  const cameras = [];
  const samples = new Map(P.map((p) => [p.id, []]));
  for (const s of o.sessions) {
    const pts = [];
    for (const v of s.views) {
      const p = byId.get(v.id);
      if (!p) continue;
      const step = Math.max(1, Math.floor(v.cells.length / 300));
      for (let i = 0; i < v.cells.length; i += step) {
        const c = v.cells[i];
        const [su, sv] = p.full.inverse(c.u / p.width, c.v / p.height); // Inhalt, den Pixel a gerade zeigt
        const X = surfacePoint(p.solution, su * p.width, sv * p.height, intersect);
        if (X) pts.push({ world: X, image: [c.x, c.y] });
      }
    }
    if (pts.length < 12) { cameras.push(null); continue; }
    const cam = solveCamera(pts, s.camW, s.camH); // mit radialer Verzeichnung der Kamera
    if (!cam.ok) { cameras.push(null); continue; }
    cameras.push({ ...cam.solution, center: cameraCenter(cam.solution.R, cam.solution.t), rms: cam.solution.rms });
    // 2) Je Zelle: Stelle S aus dem Kamerastrahl, gewünschter Versatz im Projektorbild
    for (const v of s.views) {
      const p = byId.get(v.id), z = zones[v.id];
      if (!p || !z.partners.length) continue;
      const list = samples.get(p.id);
      for (const c of v.cells) {
        const S = surfacePoint(cam.solution, c.x, c.y, intersect);
        if (!S) continue;
        const q = projectPoint(p.solution, S);
        if (!(q.z > 0)) continue;
        const b = bilinear(z, p.width, p.height, q.u, q.v);
        let zw = 0;
        for (let k = 0; k < 8; k += 2) zw += b[k + 1] * z.zone[b[k]];
        if (zw <= 0.02 || !sees(p, S, intersect)) continue;
        const e = p.hand.offset(q.u / p.width, q.v / p.height);
        const r = [c.u - q.u - e[0] * p.width, c.v - q.v - e[1] * p.height];
        const f = p.fixOnly ? sampleField(p.fixOnly, q.u / p.width, q.v / p.height) : [0, 0];
        list.push({ b, r, before: [r[0] - f[0] * p.width, r[1] - f[1] * p.height], inside: zw > 0.98 });
      }
    }
  }
  if (!cameras.some(Boolean)) return { ok: false, message: 'Die Kamera sieht zu wenig von den Projektorbildern auf dem Modell.' };

  // 3) Glattes Feld je Projektor, Ausreißer verwerfen, mit bisheriger Korrektur zusammenführen
  const results = {};
  for (const p of P) {
    const z = zones[p.id], g = z;
    if (!z.partners.length) continue;
    let list = samples.get(p.id);
    if (list.length < 20) { results[p.id] = { ok: false, partners: z.partners, message: 'Überlappung nicht gemessen' }; continue; }
    const big = list.filter((s) => Math.hypot(...s.r) > MAX_FIX).length;
    list = list.filter((s) => Math.hypot(...s.r) <= MAX_FIX);
    if (list.length < 20) { results[p.id] = { ok: false, partners: z.partners, message: 'Abweichung zu groß, erst den Gesamtausgleich machen', big }; continue; }
    // Zellen je Stützstelle → Glättung so, dass etwa eine Gitterweite gemittelt wird
    const cnt = new Float64Array(g.cols * g.rows);
    for (const s of list) for (let q = 0; q < 8; q += 2) cnt[s.b[q]] += s.b[q + 1];
    const filled = [...cnt].filter((c) => c > 0.5).sort((a, b) => a - b);
    const typical = filled.length ? filled[Math.floor(filled.length / 2)] : 1;
    const lambda = Math.max(0.5, 0.6 * typical), mu = 0.002 * typical;
    let F = fitField(g, list, z.zone, lambda, mu);
    const res = list.map((s) => { const f = evalField(F, s.b); return Math.hypot(f[0] - s.r[0], f[1] - s.r[1]); });
    const med = [...res].sort((a, b) => a - b)[Math.floor(res.length / 2)];
    const keep = list.filter((_, i) => res[i] <= Math.max(1.5, 3.5 * med));
    if (keep.length < list.length && keep.length >= 20) { list = keep; F = fitField(g, list, z.zone, lambda, mu); }
    // Vertrauen je Stützstelle: wo gemessen wurde 1, sonst bleibt die bisherige Korrektur
    const n = g.cols * g.rows, conf = new Float64Array(n);
    const cntK = new Float64Array(n);
    for (const s of list) for (let q = 0; q < 8; q += 2) cntK[s.b[q]] += s.b[q + 1];
    for (let k = 0; k < n; k++) conf[k] = Math.min(1, cntK[k] / Math.max(1, 0.25 * typical));
    const conf2 = smooth(conf, g.cols, g.rows, 2);
    const old = sameGrid(p.warp?.fix, g) ? p.warp.fix.d : null;
    const d = new Array(2 * n);
    for (let k = 0; k < n; k++) {
      const c = Math.min(1, conf2[k] * 1.5), zk = z.zone[k];
      const nu = (zk * F[0][k]) / p.width, nv = (zk * F[1][k]) / p.height;
      const ou = old ? old[2 * k] : 0, ov = old ? old[2 * k + 1] : 0;
      d[2 * k] = +(c * nu + (1 - c) * ou).toFixed(6);
      d[2 * k + 1] = +(c * nv + (1 - c) * ov).toFixed(6);
    }
    const fix = { cols: g.cols, rows: g.rows, d };
    const after = list.filter((s) => s.inside).map((s) => { const f = bilinearEval(fix, s.b); return Math.hypot(s.r[0] - f[0] * p.width, s.r[1] - f[1] * p.height); });
    const before = list.filter((s) => s.inside).map((s) => Math.hypot(...s.before));
    const ins = [...z.inside.keys()].filter((k) => z.inside[k]);
    const measured = ins.length ? ins.filter((k) => conf[k] >= 0.5).length / ins.length : 0;
    results[p.id] = { ok: true, fix, before: stats(before), after: stats(after), samples: list.length, partners: z.partners, measured, big };
  }
  if (!Object.values(results).some((r) => r.ok)) return { ok: false, message: 'Die Kamera sieht keine Überlappung. Kamera auf eine Stelle richten, an der sich zwei Projektorbilder überschneiden.', results };
  return { ok: true, results, cameras: cameras.map((c) => (c ? { center: c.center, rms: c.rms } : null)), ms: Date.now() - t0 };
}

const sameGrid = (fix, g) => !!fix && fix.cols === g.cols && fix.rows === g.rows && fix.d?.length === 2 * g.cols * g.rows;
function bilinearEval(fix, b) {
  const o = [0, 0];
  for (let q = 0; q < 8; q += 2) { o[0] += b[q + 1] * fix.d[2 * b[q]]; o[1] += b[q + 1] * fix.d[2 * b[q] + 1]; }
  return o;
}
/** Box-Glättung (Radius r Stützstellen), damit Übergänge weich bleiben. */
function smooth(a, cols, rows, r) {
  const out = new Float64Array(a.length);
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    let s = 0, n = 0;
    for (let dj = -r; dj <= r; dj++) for (let di = -r; di <= r; di++) {
      const x = i + di, y = j + dj;
      if (x < 0 || y < 0 || x >= cols || y >= rows) continue;
      s += a[y * cols + x]; n++;
    }
    out[j * cols + i] = s / n;
  }
  return out;
}
