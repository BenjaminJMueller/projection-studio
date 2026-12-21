// Kamera-Kalibrierung: aus Gray-Code-Zellen (Kamerapixel ↔ Projektorpixel) werden Punktpaare
// (3D-Punkt ↔ Projektorpixel) für den bestehenden Solver.
//
// Start sind immer die (groben) Punkte von Hand des Projektors, mindestens 4. Projektor und Kamera(s)
// werden gemeinsam gelöst (jointSolve): Ein Projektorpixel trifft das Modell an genau einer Stelle;
// die Kamera muss diese Stelle an dem Kamerapixel sehen, das die Streifenmuster ergeben haben. Auf
// einer gekrümmten Fläche mit Kanten (Gewölbe, Wand-Decken-Ecke) passt dazu nur eine Lage beider
// Geräte. Die Punkte von Hand liefern nur den Startwert, mehrere Kamera-Standorte machen die Lösung
// genau. Danach: Kamerastrahl je Zelle aufs Modell → 3D-Punkt, robuste Lösung (Ausreißer wie
// Reflexionen oder Kanten des Modells werden verworfen).
//
// Gesamtausgleich (globalAdjust): alle kalibrierten Projektoren und alle Kamera-Standorte gemeinsam.

import { solveProjector, pixelRay, cameraCenter, projectPoint, imageCoverage, visibleImageRect } from './solver.js';
import { sub3, cross3, dot3, add3, scale3, rodrigues, rodriguesInv, solveSPD } from './linalg.js';

// ---------------------------------------------------------------- Strahl ↔ Modell (BVH)
/**
 * Schnitt von Strahlen mit dem Modell. positions: Float32Array (x,y,z je Ecke, je 3 Ecken ein Dreieck),
 * optional index. Einmal aufbauen, dann beliebig viele Abfragen (je ~log n).
 */
export function buildRaycaster(positions, index = null) {
  const nt = index ? index.length / 3 : positions.length / 9;
  const tri = new Float32Array(nt * 9);
  for (let t = 0; t < nt; t++) {
    for (let k = 0; k < 3; k++) {
      const vi = index ? index[t * 3 + k] : t * 3 + k;
      tri[t * 9 + k * 3] = positions[vi * 3]; tri[t * 9 + k * 3 + 1] = positions[vi * 3 + 1]; tri[t * 9 + k * 3 + 2] = positions[vi * 3 + 2];
    }
  }
  const ids = new Uint32Array(nt).map((_, i) => i);
  const cen = new Float32Array(nt * 3);
  for (let t = 0; t < nt; t++) for (let a = 0; a < 3; a++) cen[t * 3 + a] = (tri[t * 9 + a] + tri[t * 9 + 3 + a] + tri[t * 9 + 6 + a]) / 3;
  const nodes = []; // { min, max, left, right, start, count }
  const build = (start, end) => {
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = start; i < end; i++) {
      const t = ids[i];
      for (let k = 0; k < 3; k++) for (let a = 0; a < 3; a++) {
        const v = tri[t * 9 + k * 3 + a];
        if (v < min[a]) min[a] = v;
        if (v > max[a]) max[a] = v;
      }
    }
    const node = { min, max, left: -1, right: -1, start, count: end - start };
    const id = nodes.length;
    nodes.push(node);
    if (end - start <= 8) return id;
    const ext = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
    const axis = ext[0] > ext[1] ? (ext[0] > ext[2] ? 0 : 2) : ext[1] > ext[2] ? 1 : 2;
    const part = ids.subarray(start, end);
    part.sort((a, b) => cen[a * 3 + axis] - cen[b * 3 + axis]);
    const mid = (start + end) >> 1;
    node.left = build(start, mid);
    node.right = build(mid, end);
    node.count = 0;
    return id;
  };
  if (nt) build(0, nt);

  const hitBox = (n, o, inv, tmax) => {
    let t0 = 0, t1 = tmax;
    for (let a = 0; a < 3; a++) {
      let ta = (n.min[a] - o[a]) * inv[a], tb = (n.max[a] - o[a]) * inv[a];
      if (ta > tb) { const s = ta; ta = tb; tb = s; }
      if (ta > t0) t0 = ta;
      if (tb < t1) t1 = tb;
      if (t0 > t1) return false;
    }
    return true;
  };
  /** Nächster Schnittpunkt (Möller-Trumbore) oder null. */
  return function intersect(o, d) {
    if (!nodes.length) return null;
    const inv = [1 / d[0], 1 / d[1], 1 / d[2]];
    let best = Infinity, bestT = -1;
    const stack = [0];
    while (stack.length) {
      const n = nodes[stack.pop()];
      if (!hitBox(n, o, inv, best)) continue;
      if (n.left >= 0) { stack.push(n.left, n.right); continue; }
      for (let i = n.start; i < n.start + n.count; i++) {
        const t = ids[i], b = t * 9;
        const e1x = tri[b + 3] - tri[b], e1y = tri[b + 4] - tri[b + 1], e1z = tri[b + 5] - tri[b + 2];
        const e2x = tri[b + 6] - tri[b], e2y = tri[b + 7] - tri[b + 1], e2z = tri[b + 8] - tri[b + 2];
        const px = d[1] * e2z - d[2] * e2y, py = d[2] * e2x - d[0] * e2z, pz = d[0] * e2y - d[1] * e2x;
        const det = e1x * px + e1y * py + e1z * pz;
        if (Math.abs(det) < 1e-12) continue;
        const id = 1 / det;
        const sx = o[0] - tri[b], sy = o[1] - tri[b + 1], sz = o[2] - tri[b + 2];
        const u = (sx * px + sy * py + sz * pz) * id;
        if (u < 0 || u > 1) continue;
        const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
        const v = (d[0] * qx + d[1] * qy + d[2] * qz) * id;
        if (v < 0 || u + v > 1) continue;
        const tt = (e2x * qx + e2y * qy + e2z * qz) * id;
        if (tt > 1e-6 && tt < best) { best = tt; bestT = t; }
      }
    }
    if (bestT < 0) return null;
    // Normale für Streiflicht-Prüfung
    const b = bestT * 9;
    const n = cross3([tri[b + 3] - tri[b], tri[b + 4] - tri[b + 1], tri[b + 5] - tri[b + 2]], [tri[b + 6] - tri[b], tri[b + 7] - tri[b + 1], tri[b + 8] - tri[b + 2]]);
    const nl = Math.hypot(n[0], n[1], n[2]) || 1;
    return { t: best, point: add3(o, scale3(d, best)), cos: Math.abs(dot3(d, n)) / nl };
  };
}

// ---------------------------------------------------------------- Kamera-Vorwissen
/**
 * Vorwissen für eine Webcam: optische Achse nahe der Bildmitte, Brennweite aus dem horizontalen
 * Bildwinkel (Logitech StreamCam ≈ 67°, viele Webcams 60–80°). Weite Grenzen, damit auch andere passen.
 */
export function cameraLens(hfovDeg = 67) {
  const nominal = 1 / (2 * Math.tan((hfovDeg * Math.PI) / 360));
  return {
    id: 'camera', name: 'Kamera',
    throwMin: 0.3, throwMax: 2.5, throwNominal: nominal, throwSigma: 0.25,
    cxFrac: 0.5, cxSigmaFrac: 0.03, cyFrac: 0.5, cySigmaFrac: 0.03, cyFlip: false,
  };
}

/** Weltpunkt, den ein Projektor/eine Kamera am Pixel (u, v) auf dem Modell trifft. */
export function surfacePoint(sol, u, v, intersect, minCos = 0.12) {
  const o = cameraCenter(sol.R, sol.t);
  const d = pixelRay(sol, u, v);
  const hit = intersect(o, d);
  if (!hit || hit.cos < minCos) return null; // streifender Einfall: zu ungenau
  return hit.point;
}

/**
 * Solver mit Ausreißer-Entfernung: lösen, Punkte mit großem Fehler weglassen, neu lösen.
 * Die Rückgabe ist immer die Lösung ohne die verworfenen Punkte (nach dem letzten Weglassen wird noch einmal gelöst).
 * guess: gute Näherung (z. B. aus dem gemeinsamen Lösen). Grobe Fehltreffer (Kamerastrahl knapp an einer Kante
 * vorbei, hunderte Pixel daneben) fallen damit schon vor dem ersten Lösen weg; sonst ziehen wenige davon alles mit.
 * opts wie solveProjector. Rückgabe zusätzlich { used, dropped }.
 */
export function robustSolve(opts, { maxIter = 8, minErr = 3, guess = null } = {}) {
  let pts = opts.points;
  let res = null;
  if (guess) {
    const e = pts.map((p) => { const q = projectPoint(guess, p.world); return q.z > 0 ? Math.hypot(q.u - p.image[0], q.v - p.image[1]) : Infinity; });
    const lim = Math.max(25, 6 * [...e].sort((a, b) => a - b)[Math.floor(e.length / 2)]);
    const near = pts.filter((_, i) => e[i] <= lim);
    if (near.length >= 12) pts = near;
  }
  for (let it = 0; it < maxIter; it++) {
    res = solveProjector({ ...opts, points: pts });
    if (!res.ok) return { ...res, used: pts.length, dropped: opts.points.length - pts.length };
    const errs = pts.map((p) => {
      const pr = projectPoint(res.solution, p.world);
      return pr.z > 0 ? Math.hypot(pr.u - p.image[0], pr.v - p.image[1]) : Infinity;
    });
    const sorted = [...errs].sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)];
    const lim = Math.max(minErr, 3.5 * med);
    const keep = pts.filter((_, i) => errs[i] <= lim);
    if (keep.length === pts.length || keep.length < 6 || it === maxIter - 1) break;
    pts = keep;
    opts = { ...opts, previous: res.solution };
  }
  return { ...res, used: pts.length, dropped: opts.points.length - pts.length, points: pts };
}

/**
 * Kamera-Standort über eine (auch grobe) Projektor-Lösung: dessen Zellen (u,v ↔ x,y) aufs Modell werfen.
 * Startwert der Kameras beim gemeinsamen Lösen. Rückgabe wie solveProjector (Lösung = Kamera) oder
 * { ok: false, message }.
 */
export function cameraFromReference(cells, refSolution, intersect, camW, camH, opt = {}) {
  const points = [];
  for (const c of cells) {
    const X = surfacePoint(refSolution, c.u, c.v, intersect);
    if (X) points.push({ world: X, image: [c.x, c.y] });
  }
  if (points.length < 12) return { ok: false, message: 'Die Kamera sieht zu wenig vom Projektorbild auf dem Modell. Grobe Punkte prüfen.' };
  return robustSolve({
    points, width: camW, height: camH, lens: opt.lens || cameraLens(), mountMode: 'normal', allowMirror: false,
    pixelSigma: 1, previous: opt.previous || null,
  });
}

/**
 * Kamera-Standort aus Punktpaaren (3D ↔ Kamerapixel) samt radialer Verzeichnung: erst robust als
 * Lochkamera, dann k1/k2 mitschätzen. Rückgabe wie robustSolve; solution enthält k1, k2 und den neuen rms.
 */
export function solveCamera(points, camW, camH, opt = {}) {
  const lens = opt.lens || cameraLens();
  const res = robustSolve({ points, width: camW, height: camH, lens, mountMode: 'normal', allowMirror: false, pixelSigma: 1, previous: opt.previous || null });
  if (!res.ok || res.points.length < 30) return res; // zu wenige Punkte für zwei weitere Unbekannte
  const s = res.solution, pts = res.points, n = pts.length;
  const x = [...rodriguesInv(s.R), ...s.t, s.f, s.cx, s.cy, 0, 0], N = x.length;
  const pri = [[6, lens.throwNominal * camW, lens.throwSigma * camW], [7, lens.cxFrac * camW, lens.cxSigmaFrac * camW], [8, lens.cyFrac * camH, lens.cySigmaFrac * camH], [9, 0, K1_SIGMA], [10, 0, K2_SIGMA]];
  const camOf = (x) => ({ R: rodrigues([x[0], x[1], x[2]]), t: [x[3], x[4], x[5]], f: x[6], cx: x[7], cy: x[8], k1: x[9], k2: x[10], mirror: false });
  const M = 2 * n + pri.length;
  const resid = (x, out) => {
    const C = camOf(x);
    let i = 0;
    for (const P of pts) {
      const q = projectPoint(C, P.world);
      if (q.z <= 0) { out[i++] = 50; out[i++] = 50; continue; }
      const ex = q.u - P.image[0], ey = q.v - P.image[1], e = Math.hypot(ex, ey), w = e > HUBER ? Math.sqrt(HUBER / e) : 1;
      out[i++] = ex * w; out[i++] = ey * w;
    }
    for (const [j, mu, sg] of pri) out[i++] = (x[j] - mu) / sg;
    return out;
  };
  const ss = (r) => { let t = 0; for (let i = 0; i < r.length; i++) t += r[i] * r[i]; return t; };
  let r = resid(x, new Float64Array(M)), cost = ss(r), lambda = 1e-3;
  const J = new Float64Array(N * M), r1 = new Float64Array(M);
  for (let it = 0; it < 30; it++) {
    for (let j = 0; j < N; j++) {
      const h = 1e-6 * Math.max(1, Math.abs(x[j])), keep = x[j];
      x[j] = keep + h; resid(x, r1); x[j] = keep;
      for (let i = 0; i < M; i++) J[j * M + i] = (r1[i] - r[i]) / h;
    }
    const A = Array.from({ length: N }, () => new Array(N).fill(0)), g = new Array(N).fill(0);
    for (let a = 0; a < N; a++) {
      let t = 0;
      for (let i = 0; i < M; i++) t += J[a * M + i] * r[i];
      g[a] = -t;
      for (let b = a; b < N; b++) { let u = 0; for (let i = 0; i < M; i++) u += J[a * M + i] * J[b * M + i]; A[a][b] = A[b][a] = u; }
    }
    let improved = false;
    for (let tries = 0; tries < 10; tries++) {
      const d = solveSPD(A.map((row, a) => row.map((v, b) => (a === b ? v * (1 + lambda) + 1e-9 : v))), g);
      if (!d) { lambda *= 10; continue; }
      const xn = x.map((v, i) => v + d[i]), rn = resid(xn, new Float64Array(M)), cn = ss(rn);
      if (cn < cost) { const rel = (cost - cn) / Math.max(cost, 1e-30); for (let i = 0; i < N; i++) x[i] = xn[i]; r = rn; cost = cn; lambda = Math.max(lambda / 3, 1e-12); improved = true; if (rel < 1e-8) it = 30; break; }
      lambda *= 4;
    }
    if (!improved) break;
  }
  const C = camOf(x);
  let se = 0;
  for (const P of pts) { const q = projectPoint(C, P.world); se += (q.u - P.image[0]) ** 2 + (q.v - P.image[1]) ** 2; }
  const rms = Math.sqrt(se / n);
  if (!(rms < s.rms)) return res; // keine Verbesserung: bei der Lochkamera bleiben
  return { ...res, solution: { ...s, ...C, center: cameraCenter(C.R, C.t), rms } };
}

/** Punktpaare (3D ↔ Projektorpixel) aus Zellen des zu kalibrierenden Projektors. */
export function projectorPoints(cells, camSolution, intersect) {
  const out = [];
  for (const c of cells) {
    const X = surfacePoint(camSolution, c.x, c.y, intersect);
    if (X) out.push({ world: X, image: [c.u, c.v] });
  }
  return out;
}

/**
 * Bewertung der Abdeckung im Projektorbild (0..1) und Hinweise.
 * points: Projektorpixel; W, H: Auflösung.
 */
export function coverageReport(images, W, H) {
  const cov = imageCoverage(images, W, H);
  const gx = 8, gy = 5;
  const grid = new Uint8Array(gx * gy);
  for (const [u, v] of images) grid[Math.min(gy - 1, Math.floor((v / H) * gy)) * gx + Math.min(gx - 1, Math.floor((u / W) * gx))] = 1;
  const filled = grid.reduce((s, x) => s + x, 0) / grid.length;
  const tips = [];
  if (filled < 0.35) tips.push('Die Kamera sieht nur einen kleinen Teil dieses Projektors. Weitere Kamera-Standorte hinzufügen.');
  else if (filled < 0.7) tips.push('Teile des Projektorbilds fehlen noch. Für die Ränder einen weiteren Kamera-Standort hinzufügen.');
  return { coverage: cov, filled, grid: Array.from(grid), gx, gy, tips };
}

// ---------------------------------------------------------------- Projektor + Kamera gemeinsam
// Innere Kamera-Parameter je Gruppe: Brennweite, Bildmitte und radiale Verzeichnung (k1, k2). Webcams
// verzeichnen am Rand um einige Prozent. Ohne k1/k2 verteilt die Lösung diesen Fehler auf Kamera- und
// Projektorlage: Die Kamerabilder passen dann scheinbar gut, das Bild sitzt im Raum trotzdem daneben.
const GP = 5, GI = [0, 1, 2, 3, 4];
const K1_SIGMA = 0.2, K2_SIGMA = 0.2;
/** Lohnt sich die Verzeichnung? Deutlich kleinerer Kamera-Fehler bei etwa gleich vielen Zellen, oder gleicher Fehler mit deutlich mehr Zellen. */
const betterFit = (a, b) => (a.rms < 0.85 * b.rms && a.n >= 0.9 * b.n) || (a.rms <= b.rms && a.n > 1.05 * b.n);
/** Projektor-Objektiv: eine einzige Unbekannte für alle baugleichen Projektoren, da genügt eine kleinere Verbesserung. */
const lensFit = (a, b) => a.n >= 200 && a.rms < 0.95 * b.rms && a.n >= 0.9 * b.n;
const HUBER = 3; // Kamerapixel: größere Abweichungen zählen nur noch linear (Reflexionen, Kanten)

// Verzeichnung des Projektor-Objektivs, nur als Hilfsgröße beim gemeinsamen Lösen: Schon 0,3 % am Bildrand
// verteilen sich sonst auf Projektor- und Kameralagen (gemeldet 0,6 px, im Raum 4–5 px). Der Strahl zum Pixel
// (u, v) wird um 1 + pk·r² gestreckt (r in Brennweiten ab der optischen Achse). Die Lösung selbst bleibt eine
// Lochkamera, deshalb ändert sich an Ausgabe, Überblendung und Export nichts.
const PK_SIGMA = 0.02;
export function projectorRay(P, u, v) {
  if (!P.pk) return pixelRay(P, u, v);
  const a = u - P.cx, b = v - P.cy, s = 1 + P.pk * ((a * a + b * b) / (P.f * P.f));
  return pixelRay(P, P.cx + a * s, P.cy + b * s);
}

/**
 * Punktpaare aus einer gemeinsam gelösten Lage mit Verzeichnung pk, gleichmäßig über das ganze Bild. Daraus
 * entsteht die Lochkamera, die im ganzen Bild am besten passt. Aus den gemessenen Zellen allein passte sie nur
 * dort, wo die Kamera viel gesehen hat, und läge in den übrigen Ecken um mehrere Pixel daneben.
 */
export function lensPoints(P, pk, W, H, intersect, visible, nx = 26, ny = 15) {
  const [u0, v0, u1, v1] = visibleImageRect(W, H, visible); // Nativ/Zoom: nur der sichtbare Teil des Signals
  const L = { ...P, pk }, C = cameraCenter(P.R, P.t), out = [];
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const u = u0 + ((i + 0.5) / nx) * (u1 - u0), v = v0 + ((j + 0.5) / ny) * (v1 - v0), hit = intersect(C, projectorRay(L, u, v));
    if (hit && hit.cos >= 0.12) out.push({ world: hit.point, image: [u, v] });
  }
  return out;
}

/**
 * Projektor und Kamera-Standorte gemeinsam lösen, ohne Bezug auf andere Projektoren.
 * o.start: grobe Projektor-Lösung (z. B. aus 4 Punkten von Hand), gibt Spiegelung und Startwert vor.
 * o.sessions: [{ cells: [{u,v,x,y}], camW, camH, group? }] je Kamera-Standort. Standorte mit gleicher
 *   group (gleiche Kamera, gleiche Auflösung) teilen sich Brennweite und Bildmitte.
 * o.width/height/lens: Projektor wie bei solveProjector; o.camLens: Vorwissen Kamera.
 * Rückgabe { ok, projector, cameras, camRms, used, dropped, ms } oder { ok: false, message }.
 */
export function jointSolve(o, intersect) {
  const t0 = Date.now();
  if (!o.start) return { ok: false, message: 'Erst grobe Punkte von Hand setzen.' };
  const W = o.width, H = o.height;
  const manual = (o.manual || []).filter((m) => m.world && m.image && m.enabled !== false);
  // Mehrere Startwerte: die grobe Lösung und Varianten mit anderer Brennweite (Brennweite und
  // Abstand lassen sich aus wenigen groben Punkten kaum trennen)
  const starts = [o.start];
  if (manual.length >= 4) {
    for (const k of [0.9, 1.1]) {
      const r = solveProjector({ points: manual, width: W, height: H, lens: o.lens, mountMode: o.mountMode, fixFocal: true, focal: o.start.f * k, pixelSigma: 20, previous: o.start });
      if (r.ok && !!r.solution.mirror === !!o.start.mirror) starts.push(r.solution);
    }
    // Ob gespiegelt (Spiegel am Boden) oder nicht, lässt sich aus wenigen groben Punkten oft nicht sicher
    // sagen. Die andere Variante wird mitgerechnet, die Kamerabilder entscheiden (deutlich schlechtere
    // Passung bei falscher Spiegelung).
    if (o.allowMirror !== false || o.start.mirror) {
      const r = solveProjector({ points: manual, width: W, height: H, lens: o.lens, mountMode: o.mountMode, mirror: !o.start.mirror, pixelSigma: 20 });
      if (r.ok) starts.push(r.solution);
    }
  }
  // Standorte nacheinander dazunehmen (der mit den meisten Zellen zuerst): jeder neue Standort
  // bekommt seinen Startwert von der schon verbesserten Projektor-Lösung
  const order = o.sessions.map((s, i) => i).sort((a, b) => o.sessions[b].cells.length - o.sessions[a].cells.length);
  let best = null, lastError = null;
  // Je Startwert zwei Wege: alle Standorte auf einmal, und nacheinander dazunehmen
  for (const st of starts) for (const stepwise of order.length > 1 ? [false, true] : [false]) {
    let cur = null;
    for (let n = stepwise ? 1 : order.length; n <= order.length; n++) {
      const sub = order.slice(0, n).map((i) => o.sessions[i]);
      cur = jointOnce({ ...o, projectorDistortion: false, start: cur ? cur.projector : st, sessions: sub }, intersect, cur ? cur.cameras : null);
      if (!cur.ok) break;
    }
    if (!cur.ok) { lastError = cur; continue; }
    // Bewertung: Passung der Kamerabilder, dazu die groben Punkte mit realistischer Klickgenauigkeit.
    // So gewinnt bei zwei gleich gut passenden Lagen die, die zu den Punkten von Hand passt.
    let score = cur.camRms ** 2 * cur.used + 9 * cur.dropped;
    for (const m of manual) { const q = projectPoint(cur.projector, m.world); score += q.z > 0 ? ((q.u - m.image[0]) ** 2 + (q.v - m.image[1]) ** 2) / 900 : 1e6; }
    if (!best || score < best.score) best = { ...cur, score };
  }
  if (!best) return lastError || { ok: false, message: 'Keine Lösung gefunden.' };
  // Mit der besten Lage noch einmal, jetzt mit Verzeichnung des Projektor-Objektivs
  if (o.projectorDistortion !== false) {
    const r = jointOnce({ ...o, start: best.projector, sessions: order.map((i) => o.sessions[i]), projectorDistortion: true }, intersect, best.cameras);
    if (r.ok && r.distortion) best = { ...best, ...r };
  }
  // zurück in die Reihenfolge der Standorte
  const back = new Array(order.length);
  order.forEach((i, k) => { back[i] = k; });
  return { ...best, cameras: back.map((k) => best.cameras[k]), cells: back.map((k) => best.cells[k]), ms: Date.now() - t0 };
}

function jointOnce(o, intersect, camInit = null) {
  const t0 = Date.now();
  const W = o.width, H = o.height, lens = o.lens, cl = o.camLens || cameraLens();
  const start = o.start;
  if (!start) return { ok: false, message: 'Erst grobe Punkte von Hand setzen.' };
  const mirror = !!start.mirror;
  // Startwerte der Kameras über die grobe Projektor-Lösung
  const groups = [], gIndex = new Map(), cams = [];
  for (const s of o.sessions) {
    const key = s.group ?? `${s.camW}x${s.camH}`;
    if (!gIndex.has(key)) { gIndex.set(key, groups.length); groups.push({ w: s.camW, h: s.camH }); }
    if (camInit?.[cams.length]) { cams.push(camInit[cams.length]); continue; }
    const c = cameraFromReference(s.cells, start, intersect, s.camW, s.camH, { lens: cl });
    if (!c.ok) return { ok: false, message: c.message };
    cams.push(c.solution);
  }
  const NG = groups.length, K = o.sessions.length;
  const oG = 9, oC = 9 + GP * NG, oL = oC + 6 * K, N = oL + 1;
  const x = new Float64Array(N);
  x.set([...rodriguesInv(start.R), ...start.t, start.f, start.cx, start.cy], 0);
  const gFirst = new Array(NG).fill(-1);
  o.sessions.forEach((s, k) => {
    const g = gIndex.get(s.group ?? `${s.camW}x${s.camH}`);
    if (gFirst[g] < 0) { gFirst[g] = k; x.set([cams[k].f, cams[k].cx, cams[k].cy, cams[k].k1 || 0, cams[k].k2 || 0], oG + GP * g); }
    x.set([...rodriguesInv(cams[k].R), ...cams[k].t], oC + 6 * k);
  });
  const sessG = o.sessions.map((s) => gIndex.get(s.group ?? `${s.camW}x${s.camH}`));
  // Vorwissen Projektor: Achslage wie im Solver (Montage normal/über Kopf nach Startwert)
  const cyMu = lens.cyFlip && Math.abs(start.cy - (1 - lens.cyFrac) * H) < Math.abs(start.cy - lens.cyFrac * H) ? (1 - lens.cyFrac) * H : lens.cyFrac * H;
  const priors = [
    [oL, 0, PK_SIGMA],
    [6, lens.throwNominal * W, lens.throwSigma * W], [7, lens.cxFrac * W, lens.cxSigmaFrac * W], [8, cyMu, lens.cySigmaFrac * H],
  ];
  groups.forEach((g, i) => priors.push([oG + GP * i, cl.throwNominal * g.w, cl.throwSigma * g.w], [oG + GP * i + 1, cl.cxFrac * g.w, cl.cxSigmaFrac * g.w], [oG + GP * i + 2, cl.cyFrac * g.h, cl.cySigmaFrac * g.h], [oG + GP * i + 3, 0, K1_SIGMA], [oG + GP * i + 4, 0, K2_SIGMA]));
  // Grobe Punkte: nur schwach (sie sind absichtlich ungenau), verhindern Abdriften bei wenig Kameradaten
  const manual = (o.manual || []).filter((m) => m.world && m.image && m.enabled !== false);
  const mw = 1 / (o.manualSigma || 80);

  let cells = o.sessions.map((s) => s.cells), kFree = false, pFree = false;
  const proj = (x) => ({ R: rodrigues([x[0], x[1], x[2]]), t: [x[3], x[4], x[5]], f: x[6], cx: x[7], cy: x[8], mirror, pk: x[oL] });
  const cam = (x, k) => {
    const g = oG + GP * sessG[k], c = oC + 6 * k;
    return { R: rodrigues([x[c], x[c + 1], x[c + 2]]), t: [x[c + 3], x[c + 4], x[c + 5]], f: x[g], cx: x[g + 1], cy: x[g + 2], k1: x[g + 3], k2: x[g + 4], mirror: false };
  };
  // Treffer der Projektorstrahlen hängen nur vom Projektor ab: für Kamera-Ableitungen wiederverwenden
  const hitsFor = (P) => {
    const C = cameraCenter(P.R, P.t);
    return cells.map((cs) => cs.map((c) => intersect(C, projectorRay(P, c.u, c.v))?.point || null));
  };
  const nRes = () => cells.reduce((s, cs) => s + 2 * cs.length, 0) + 2 * manual.length + priors.length;
  const residuals = (x, hits, out) => {
    let i = 0;
    for (let k = 0; k < K; k++) {
      const C = cam(x, k), hs = hits[k], cs = cells[k];
      for (let j = 0; j < cs.length; j++) {
        const X = hs[j];
        if (!X) { out[i++] = 0; out[i++] = 0; continue; } // verfehlt das Modell: zählt nicht
        const q = projectPoint(C, X);
        if (q.z <= 0) { out[i++] = 50; out[i++] = 50; continue; }
        const ex = q.u - cs[j].x, ey = q.v - cs[j].y, e = Math.hypot(ex, ey), w = e > HUBER ? Math.sqrt(HUBER / e) : 1;
        out[i++] = ex * w; out[i++] = ey * w;
      }
    }
    const P = proj(x);
    for (const m of manual) { const q = projectPoint(P, m.world); out[i++] = (q.u - m.image[0]) * mw; out[i++] = (q.v - m.image[1]) * mw; }
    for (const [j, mu, sg] of priors) out[i++] = (x[j] - mu) / sg;
    return out;
  };
  const ss = (r) => { let s = 0; for (let i = 0; i < r.length; i++) s += r[i] * r[i]; return s; };

  const lm = (x, maxIter) => {
    let hits = hitsFor(proj(x));
    let M = nRes(), r = residuals(x, hits, new Float64Array(M)), cost = ss(r), lambda = 1e-3;
    const J = new Float64Array(N * M), r1 = new Float64Array(M);
    for (let it = 0; it < maxIter; it++) {
      for (let j = 0; j < N; j++) {
        if (!kFree && j >= oG && j < oC && (j - oG) % GP >= 3) { J.fill(0, j * M, (j + 1) * M); continue; } // k1/k2 festgehalten
        if (!pFree && j === oL) { J.fill(0, j * M, (j + 1) * M); continue; }
        const h = 1e-6 * Math.max(1, Math.abs(x[j])), keep = x[j];
        x[j] = keep + h;
        residuals(x, j < 9 || j === oL ? hitsFor(proj(x)) : hits, r1);
        x[j] = keep;
        for (let i = 0; i < M; i++) J[j * M + i] = (r1[i] - r[i]) / h;
      }
      const A = Array.from({ length: N }, () => new Array(N).fill(0)), g = new Array(N).fill(0);
      for (let a = 0; a < N; a++) {
        const ja = a * M;
        let s = 0;
        for (let i = 0; i < M; i++) s += J[ja + i] * r[i];
        g[a] = -s;
        for (let b = a; b < N; b++) {
          const jb = b * M;
          let t = 0;
          for (let i = 0; i < M; i++) t += J[ja + i] * J[jb + i];
          A[a][b] = A[b][a] = t;
        }
      }
      let improved = false;
      for (let tries = 0; tries < 10; tries++) {
        const Ad = A.map((row, a) => row.map((v, b) => (a === b ? v * (1 + lambda) + 1e-9 : v)));
        const d = solveSPD(Ad, g);
        if (!d) { lambda *= 10; continue; }
        const xn = x.map((v, i) => v + d[i]);
        const hn = hitsFor(proj(xn)), rn = residuals(xn, hn, new Float64Array(M)), cn = ss(rn);
        if (cn < cost) {
          const rel = (cost - cn) / Math.max(cost, 1e-30);
          x.set(xn); hits = hn; r = rn; cost = cn; lambda = Math.max(lambda / 3, 1e-12); improved = true;
          if (rel < 1e-7) it = maxIter;
          break;
        }
        lambda *= 4;
      }
      if (!improved) break;
    }
    return hits;
  };

  // Lösen, Ausreißer weglassen, nachlösen
  const total = cells.reduce((s, cs) => s + cs.length, 0), allCells = cells;
  const rounds = () => {
    let hits = lm(x, 40);
    for (let round = 0; round < 2; round++) {
      const errs = cells.map((cs, k) => { const C = cam(x, k); return cs.map((c, j) => { const X = hits[k][j]; if (!X) return Infinity; const q = projectPoint(C, X); return q.z > 0 ? Math.hypot(q.u - c.x, q.v - c.y) : Infinity; }); });
      const all = errs.flat().filter(Number.isFinite).sort((a, b) => a - b);
      if (all.length < 12) return null;
      const lim = Math.max(1.5, 3.5 * all[Math.floor(all.length / 2)]);
      const next = cells.map((cs, k) => cs.filter((_, j) => errs[k][j] <= lim));
      if (next.every((cs, k) => cs.length === cells[k].length)) break;
      cells = next;
      hits = lm(x, 30);
    }
    return hits;
  };
  const fit = (hits) => {
    let se = 0, n = 0;
    cells.forEach((cs, k) => { const C = cam(x, k); cs.forEach((c, j) => { const X = hits[k][j]; if (!X) return; const q = projectPoint(C, X); se += (q.u - c.x) ** 2 + (q.v - c.y) ** 2; n++; }); });
    return { rms: Math.sqrt(se / Math.max(1, n)), n };
  };
  let hits = rounds();
  if (!hits) return { ok: false, message: 'Die Kamera sieht zu wenig vom Projektorbild auf dem Modell. Grobe Punkte prüfen.' };
  // Verzeichnung der Kamera: mit allen Zellen noch einmal, jetzt mit k1/k2. Nur übernehmen, wenn die
  // Kamerabilder damit deutlich besser passen; sonst bleibt es bei der Lochkamera (wenige Zellen würden
  // zwei weitere Unbekannte nur an das Rauschen anpassen).
  if (o.distortion !== false) {
    const base = { x: x.slice(), cells, hits, ...fit(hits) };
    kFree = true; cells = allCells;
    const h2 = rounds(), f2 = h2 ? fit(h2) : null;
    if (f2 && betterFit(f2, base)) hits = h2;
    else { kFree = false; x.set(base.x); cells = base.cells; hits = base.hits; }
    // Dasselbe für das Projektor-Objektiv (nur in der Schlussrunde, siehe jointSolve)
    if (o.projectorDistortion) {
      const base = { x: x.slice(), cells, hits, ...fit(hits) };
      pFree = true; cells = allCells;
      const h3 = rounds(), f3 = h3 ? fit(h3) : null;
      if (f3 && lensFit(f3, base)) hits = h3;
      else { x.set(base.x); cells = base.cells; hits = base.hits; }
    }
    kFree = false; pFree = false;
  }
  let se = 0, n = 0;
  const cameras = o.sessions.map((s, k) => {
    const C = cam(x, k);
    let sk = 0, nk = 0;
    cells[k].forEach((c, j) => { const X = hits[k][j]; if (!X) return; const q = projectPoint(C, X); const e2 = (q.u - c.x) ** 2 + (q.v - c.y) ** 2; sk += e2; nk++; });
    se += sk; n += nk;
    return { ...C, width: s.camW, height: s.camH, center: cameraCenter(C.R, C.t), rms: Math.sqrt(sk / Math.max(1, nk)), used: nk };
  });
  const P = proj(x), distortion = P.pk;
  delete P.pk;
  return {
    ok: true, distortion, projector: { ...P, width: W, height: H, center: cameraCenter(P.R, P.t) }, cameras,
    camRms: Math.sqrt(se / Math.max(1, n)), used: n, dropped: total - n, cells, ms: Date.now() - t0,
  };
}

/**
 * Projektor mit Kamera: gemeinsam lösen, dann wie gewohnt Punktpaare (3D ↔ Projektorpixel) über die
 * gefundenen Kamera-Standorte erzeugen und mit dem normalen Solver abschließen.
 */
export function selfCalibrate(o, intersect) {
  const j = jointSolve(o, intersect);
  if (!j.ok) return j;
  const points = j.distortion ? lensPoints(j.projector, j.distortion, o.width, o.height, intersect, o.lens.visible) : j.cells.flatMap((cs, k) => projectorPoints(cs, j.cameras[k], intersect));
  const res = robustSolve({ points, width: o.width, height: o.height, lens: o.lens, mountMode: o.mountMode, previous: j.projector, pixelSigma: 1, allowMirror: o.allowMirror }, { guess: j.projector });
  const measured = j.distortion ? j.cells.flat().map((c) => [c.u, c.v]) : null;
  return { ...res, measured, distortion: j.distortion, joint: { camRms: j.camRms, cameras: j.cameras.map((c) => ({ rms: c.rms, used: c.used, center: c.center })), ms: j.ms } };
}

// ---------------------------------------------------------------- Gesamtausgleich
/**
 * Alle Projektoren und alle Kamera-Standorte gemeinsam ausgleichen (Bündelausgleich auf dem Modell).
 * Jeder Standort sieht einen oder mehrere Projektoren; wo sich Bilder in einem Kamerabild
 * überschneiden, werden die Projektoren aneinander gebunden. So wandern Fehler nicht mehr von
 * Projektor zu Projektor.
 * o.projectors: [{ id, start, width, height, lens, manual? }] (start = bisherige Lösung)
 * o.sessions: [{ camW, camH, group?, views: [{ id, cells }] }]
 * Rückgabe { ok, projectors: { [id]: Lösung }, cameras, camRms, used, dropped, cells, ms }.
 */
/**
 * Erster Schritt des Gesamtausgleichs für einen Projektor: mit seinen eigenen Aufnahmen verbessern (mehrere
 * Startwerte wie beim ersten Projektor). Hängt nur von diesem Projektor ab, darf also je Projektor in einem
 * eigenen Hintergrund-Thread laufen; globalAdjust bekommt das Ergebnis dann mit `refine: false`.
 */
export function refineStart(p, sessions, intersect, cl = cameraLens()) {
  const own = sessions.flatMap((s) => s.views.filter((v) => v.id === p.id && v.cells.length >= 12).map((v) => ({ cells: v.cells, camW: s.camW, camH: s.camH, group: s.group })));
  if (!p.start || !own.length) return p;
  const j = jointSolve({ start: p.start, sessions: own, manual: p.manual, width: p.width, height: p.height, lens: p.lens, mountMode: p.mountMode, camLens: cl }, intersect);
  return j.ok && j.camRms < 2 ? { ...p, start: { ...j.projector, rms: p.start.rms }, original: p.start } : p;
}

/** `step(kind, i, n)` meldet, woran gerade gerechnet wird (für die Anzeige; optional). */
export function globalAdjust(o, intersect, step = () => {}) {
  const t0 = Date.now();
  const cl = o.camLens || cameraLens();
  // Erst jeden Projektor für sich mit seinen eigenen Aufnahmen verbessern (mehrere Startwerte wie
  // beim ersten Projektor). Ein grob gesetzter Projektor würde sonst als Ganzes als Ausreißer gelten.
  if (o.refine !== false) {
    o = { ...o, projectors: o.projectors.map((p, i) => {
      step('single', i + 1, o.projectors.length);
      return refineStart(p, o.sessions, intersect, cl);
    }) };
  }
  const mwDefault = 1 / (o.manualSigma || 80);
  // nur Projektoren, die mindestens ein Standort sieht
  const seen = new Set(o.sessions.flatMap((s) => s.views.filter((v) => v.cells.length).map((v) => v.id)));
  const P = o.projectors.filter((p) => p.start && seen.has(p.id));
  if (!P.length) return { ok: false, message: 'Die Kamera sieht keinen kalibrierten Projektor.' };
  const pIndex = new Map(P.map((p, i) => [p.id, i]));
  const K = o.sessions.length;
  // Startwerte der Kameras: über alle Projektoren, die der Standort sieht
  const groups = [], gIndex = new Map(), sessG = [], camStart = [];
  for (const s of o.sessions) {
    const key = s.group ?? `${s.camW}x${s.camH}`;
    if (!gIndex.has(key)) { gIndex.set(key, groups.length); groups.push({ w: s.camW, h: s.camH }); }
    sessG.push(gIndex.get(key));
    step('site', sessG.length, K);
    const pts = [];
    for (const v of s.views) {
      const p = P[pIndex.get(v.id)];
      if (!p) continue;
      for (const c of v.cells) { const X = surfacePoint(p.start, c.u, c.v, intersect); if (X) pts.push({ world: X, image: [c.x, c.y] }); }
    }
    if (pts.length < 12) return { ok: false, message: 'Ein Kamera-Standort sieht zu wenig von den kalibrierten Projektoren.' };
    const c = robustSolve({ points: pts, width: s.camW, height: s.camH, lens: cl, mountMode: 'normal', allowMirror: false, pixelSigma: 1 });
    if (!c.ok) return { ok: false, message: c.message };
    camStart.push(c.solution);
  }
  const NP = P.length, NG = groups.length;
  // Projektoren mit gleichem Objektiv teilen sich eine Verzeichnung
  const lensIds = [...new Set(P.map((p) => p.lens.id ?? ''))], lensOf = P.map((p) => lensIds.indexOf(p.lens.id ?? '')), NL = lensIds.length;
  const oG = 9 * NP, oC = oG + GP * NG, oL = oC + 6 * K, N = oL + NL;
  const x = new Float64Array(N);
  P.forEach((p, i) => x.set([...rodriguesInv(p.start.R), ...p.start.t, p.start.f, p.start.cx, p.start.cy], 9 * i));
  const gSet = new Set();
  camStart.forEach((c, k) => {
    const g = sessG[k];
    if (!gSet.has(g)) { gSet.add(g); x.set([c.f, c.cx, c.cy, c.k1 || 0, c.k2 || 0], oG + GP * g); }
    x.set([...rodriguesInv(c.R), ...c.t], oC + 6 * k);
  });
  // Blöcke: (Standort k, Projektor j) mit ihren Zellen
  let blocks = [];
  o.sessions.forEach((s, k) => s.views.forEach((v) => { if (pIndex.has(v.id) && v.cells.length) blocks.push({ k, j: pIndex.get(v.id), cells: v.cells }); }));
  const mirror = P.map((p) => !!p.start.mirror);
  const projOf = (x, j) => ({ R: rodrigues([x[9 * j], x[9 * j + 1], x[9 * j + 2]]), t: [x[9 * j + 3], x[9 * j + 4], x[9 * j + 5]], f: x[9 * j + 6], cx: x[9 * j + 7], cy: x[9 * j + 8], mirror: mirror[j], pk: x[oL + lensOf[j]] });
  const camOf = (x, k) => {
    const g = oG + GP * sessG[k], c = oC + 6 * k;
    return { R: rodrigues([x[c], x[c + 1], x[c + 2]]), t: [x[c + 3], x[c + 4], x[c + 5]], f: x[g], cx: x[g + 1], cy: x[g + 2], k1: x[g + 3], k2: x[g + 4], mirror: false };
  };
  // Parameter, von denen ein Block abhängt (9 Projektor, 5 Kamera innen, 6 Kamera-Lage)
  let kFree = false, pFree = false;
  const blockParams = (b) => [...Array.from({ length: 9 }, (_, a) => 9 * b.j + a), ...(kFree ? GI : GI.slice(0, 3)).map((a) => oG + GP * sessG[b.k] + a), ...Array.from({ length: 6 }, (_, a) => oC + 6 * b.k + a), ...(pFree ? [oL + lensOf[b.j]] : [])];
  const hitsOf = (Pj, cells) => { const C = cameraCenter(Pj.R, Pj.t); return cells.map((c) => intersect(C, projectorRay(Pj, c.u, c.v))?.point || null); };
  const blockRes = (Cam, hits, cells, out, off) => {
    for (let i = 0; i < cells.length; i++) {
      const X = hits[i];
      if (!X) { out[off++] = 0; out[off++] = 0; continue; }
      const q = projectPoint(Cam, X);
      if (q.z <= 0) { out[off++] = 50; out[off++] = 50; continue; }
      const ex = q.u - cells[i].x, ey = q.v - cells[i].y, e = Math.hypot(ex, ey), w = e > HUBER ? Math.sqrt(HUBER / e) : 1;
      out[off++] = ex * w; out[off++] = ey * w;
    }
  };
  // Zusatzterme je Projektor (grobe Punkte, Objektiv) und je Kamera-Gruppe (Objektiv)
  const extraRes = (x) => {
    const r = [];
    P.forEach((p, j) => {
      const Pj = projOf(x, j), W = p.width, H = p.height, lens = p.lens;
      const mw = p.manualWeight ?? mwDefault;
      for (const m of (p.manual || [])) {
        if (!m.world || !m.image || m.enabled === false) continue;
        const q = projectPoint(Pj, m.world);
        r.push({ j, v: (q.u - m.image[0]) * mw }, { j, v: (q.v - m.image[1]) * mw });
      }
      const cyMu = lens.cyFlip && Math.abs(p.start.cy - (1 - lens.cyFrac) * H) < Math.abs(p.start.cy - lens.cyFrac * H) ? (1 - lens.cyFrac) * H : lens.cyFrac * H;
      r.push({ j, v: (Pj.f - lens.throwNominal * W) / (lens.throwSigma * W) }, { j, v: (Pj.cx - lens.cxFrac * W) / (lens.cxSigmaFrac * W) }, { j, v: (Pj.cy - cyMu) / (lens.cySigmaFrac * H) });
    });
    groups.forEach((g, i) => {
      const b = oG + GP * i;
      r.push({ g: i, v: (x[b] - cl.throwNominal * g.w) / (cl.throwSigma * g.w) }, { g: i, v: (x[b + 1] - cl.cxFrac * g.w) / (cl.cxSigmaFrac * g.w) }, { g: i, v: (x[b + 2] - cl.cyFrac * g.h) / (cl.cySigmaFrac * g.h) },
        { g: i, v: x[b + 3] / K1_SIGMA }, { g: i, v: x[b + 4] / K2_SIGMA });
    });
    for (let l = 0; l < NL; l++) r.push({ l, v: x[oL + l] / PK_SIGMA });
    return r;
  };
  const extraParams = (e) => (e.l !== undefined ? (pFree ? [oL + e.l] : []) : e.j !== undefined ? Array.from({ length: 9 }, (_, a) => 9 * e.j + a) : (kFree ? GI : GI.slice(0, 3)).map((a) => oG + GP * e.g + a));

  const evalAll = (x) => {
    const hits = blocks.map((b) => hitsOf(projOf(x, b.j), b.cells));
    const res = blocks.map((b, i) => { const r = new Float64Array(2 * b.cells.length); blockRes(camOf(x, b.k), hits[i], b.cells, r, 0); return r; });
    const ex = extraRes(x);
    let cost = 0;
    for (const r of res) for (let i = 0; i < r.length; i++) cost += r[i] * r[i];
    for (const e of ex) cost += e.v * e.v;
    return { hits, res, ex, cost };
  };

  const lm = (maxIter) => {
    let cur = evalAll(x), lambda = 1e-3;
    for (let it = 0; it < maxIter; it++) {
      const A = Array.from({ length: N }, () => new Float64Array(N)), g = new Float64Array(N);
      const accum = (params, cols, r) => {
        // cols[a][i]: Ableitung der Residuen r nach params[a]
        const n = params.length;
        for (let a = 0; a < n; a++) {
          const ca = cols[a], pa = params[a];
          let s = 0;
          for (let i = 0; i < r.length; i++) s += ca[i] * r[i];
          g[pa] -= s;
          for (let b = a; b < n; b++) {
            const cb = cols[b];
            let t = 0;
            for (let i = 0; i < r.length; i++) t += ca[i] * cb[i];
            A[pa][params[b]] += t;
            if (b !== a) A[params[b]][pa] += t;
          }
        }
      };
      blocks.forEach((b, bi) => {
        const params = blockParams(b), r0 = cur.res[bi], cols = [];
        for (let a = 0; a < params.length; a++) {
          const pj = params[a], h = 1e-6 * Math.max(1, Math.abs(x[pj])), keep = x[pj];
          x[pj] = keep + h;
          const hits = a < 9 || pj >= oL ? hitsOf(projOf(x, b.j), b.cells) : cur.hits[bi];
          const r1 = new Float64Array(r0.length);
          blockRes(camOf(x, b.k), hits, b.cells, r1, 0);
          x[pj] = keep;
          for (let i = 0; i < r1.length; i++) r1[i] = (r1[i] - r0[i]) / h;
          cols.push(r1);
        }
        accum(params, cols, r0);
      });
      // Zusatzterme (wenige, je Projektor oder Gruppe)
      const keys = new Map();
      cur.ex.forEach((e, i) => { const key = e.l !== undefined ? `l${e.l}` : e.j !== undefined ? `p${e.j}` : `g${e.g}`; if (!keys.has(key)) keys.set(key, { e, idx: [] }); keys.get(key).idx.push(i); });
      for (const { e, idx } of keys.values()) {
        const params = extraParams(e), r0 = Float64Array.from(idx.map((i) => cur.ex[i].v)), cols = [];
        for (const pj of params) {
          const h = 1e-6 * Math.max(1, Math.abs(x[pj])), keep = x[pj];
          x[pj] = keep + h;
          const ex = extraRes(x);
          x[pj] = keep;
          cols.push(Float64Array.from(idx.map((i, n) => (ex[i].v - r0[n]) / h)));
        }
        accum(params, cols, r0);
      }
      let improved = false;
      for (let tries = 0; tries < 10; tries++) {
        const Ad = Array.from({ length: N }, (_, a) => Array.from(A[a], (v, b) => (a === b ? v * (1 + lambda) + 1e-9 : v)));
        const d = solveSPD(Ad, Array.from(g));
        if (!d) { lambda *= 10; continue; }
        const keep = x.slice();
        for (let i = 0; i < N; i++) x[i] += d[i];
        const next = evalAll(x);
        if (next.cost < cur.cost) {
          const rel = (cur.cost - next.cost) / Math.max(cur.cost, 1e-30);
          cur = next; lambda = Math.max(lambda / 3, 1e-12); improved = true;
          if (rel < 1e-7) it = maxIter;
          break;
        }
        x.set(keep);
        lambda *= 4;
      }
      if (!improved) break;
    }
    return cur;
  };

  const total = blocks.reduce((s, b) => s + b.cells.length, 0);
  step('joint');
  let cur = lm(40);
  // Ein Projektor, der in einem falschen Nebenminimum gestartet ist, passt deutlich schlechter als die
  // anderen und zieht die Kameras mit. Dann: ohne ihn lösen (saubere Kamera-Lagen), ihn aus diesen
  // Kameras neu bestimmen (über seine Zellen in den guten Kamerabildern) und alles gemeinsam noch einmal lösen.
  const projRms = () => {
    const se = new Float64Array(NP), n = new Float64Array(NP);
    blocks.forEach((b, bi) => {
      const C = camOf(x, b.k);
      b.cells.forEach((c, i) => { const X = cur.hits[bi][i]; if (!X) return; const q = projectPoint(C, X); const e2 = q.z > 0 ? (q.u - c.x) ** 2 + (q.v - c.y) ** 2 : 2500; se[b.j] += Math.min(e2, 2500); n[b.j]++; });
    });
    return Array.from(se, (v, j) => (n[j] ? Math.sqrt(v / n[j]) : 0));
  };
  for (let pass = 0; pass < 2 && NP > 1; pass++) {
    const rms = projRms(), sorted = [...rms].sort((a, b) => a - b), med = sorted[Math.floor((NP - 1) / 2)];
    const bad = rms.map((r, j) => (r > Math.max(1, 3 * med) ? j : -1)).filter((j) => j >= 0);
    if (!bad.length || bad.length > NP / 2) break;
    const all = blocks, keep = x.slice();
    blocks = all.filter((b) => !bad.includes(b.j));
    // Kameras, die nur schlechte Projektoren sehen, lassen sich so nicht neu bestimmen
    const camsOk = new Set(blocks.map((b) => b.k));
    cur = lm(30);
    let changed = false;
    for (const j of bad) {
      const p = P[j];
      const pts = all.filter((b) => b.j === j && camsOk.has(b.k)).flatMap((b) => projectorPoints(b.cells, camOf(x, b.k), intersect));
      if (pts.length < 12) continue;
      const r = robustSolve({ points: pts, width: p.width, height: p.height, lens: p.lens, mountMode: p.mountMode, pixelSigma: 1, allowMirror: p.allowMirror });
      if (!r.ok) continue;
      x.set([...rodriguesInv(r.solution.R), ...r.solution.t, r.solution.f, r.solution.cx, r.solution.cy], 9 * j);
      mirror[j] = !!r.solution.mirror;
      changed = true;
    }
    blocks = all;
    if (!changed) { x.set(keep); cur = evalAll(x); break; }
    cur = lm(40);
  }
  const allBlocks = blocks;
  const rounds = () => {
    for (let round = 0; round < 2; round++) {
      const errs = blocks.map((b, bi) => { const C = camOf(x, b.k); return b.cells.map((c, i) => { const X = cur.hits[bi][i]; if (!X) return Infinity; const q = projectPoint(C, X); return q.z > 0 ? Math.hypot(q.u - c.x, q.v - c.y) : Infinity; }); });
      const all = errs.flat().filter(Number.isFinite).sort((a, b) => a - b);
      if (all.length < 12) return false;
      const med = (a) => { const f = a.filter(Number.isFinite).sort((x, y) => x - y); return f.length ? f[Math.floor(f.length / 2)] : Infinity; };
      // Grenze je Block (Standort × Projektor): ein schlecht passender Projektor verliert so nicht alle Zellen
      const next = blocks.map((b, bi) => { const lim = Math.max(1.5, 3.5 * med(errs[bi])); return { ...b, cells: b.cells.filter((_, i) => errs[bi][i] <= lim) }; });
      if (next.every((b, bi) => b.cells.length === blocks[bi].cells.length)) break;
      blocks = next.filter((b) => b.cells.length);
      cur = lm(30);
    }
    return true;
  };
  const fit = () => {
    let se = 0, n = 0;
    blocks.forEach((b, bi) => { const C = camOf(x, b.k); b.cells.forEach((c, i) => { const X = cur.hits[bi][i]; if (!X) return; const q = projectPoint(C, X); se += (q.u - c.x) ** 2 + (q.v - c.y) ** 2; n++; }); });
    return { rms: Math.sqrt(se / Math.max(1, n)), n };
  };
  if (!rounds()) return { ok: false, message: 'Die Kamera sieht zu wenig von den Projektorbildern auf dem Modell.' };
  // Verzeichnung der Kamera wie beim einzelnen Projektor: mit allen Zellen und k1/k2 noch einmal, nur
  // übernehmen, wenn die Kamerabilder damit deutlich besser passen
  if (o.distortion !== false) {
    const base = { x: x.slice(), blocks, cur, ...fit() };
    kFree = true; blocks = allBlocks;
    cur = lm(30);
    if (!(rounds() && betterFit(fit(), base))) { kFree = false; x.set(base.x); blocks = base.blocks; cur = base.cur; }
    // Dasselbe für das Projektor-Objektiv
    if (o.projectorDistortion !== false) {
      const base = { x: x.slice(), blocks, cur, ...fit() };
      pFree = true; blocks = allBlocks;
      cur = lm(30);
      if (!(rounds() && lensFit(fit(), base))) { x.set(base.x); blocks = base.blocks; cur = base.cur; }
    }
    kFree = false; pFree = false;
  }
  // Ergebnis
  let se = 0, n = 0;
  const camStats = o.sessions.map(() => ({ se: 0, n: 0 }));
  blocks.forEach((b, bi) => {
    const C = camOf(x, b.k);
    b.cells.forEach((c, i) => { const X = cur.hits[bi][i]; if (!X) return; const q = projectPoint(C, X); const e2 = (q.u - c.x) ** 2 + (q.v - c.y) ** 2; camStats[b.k].se += e2; camStats[b.k].n++; se += e2; n++; });
  });
  const cameras = o.sessions.map((s, k) => { const C = camOf(x, k); return { ...C, width: s.camW, height: s.camH, center: cameraCenter(C.R, C.t), rms: Math.sqrt(camStats[k].se / Math.max(1, camStats[k].n)), used: camStats[k].n }; });
  const projectors = {};
  P.forEach((p, j) => { const Pj = projOf(x, j); delete Pj.pk; projectors[p.id] = { ...Pj, width: p.width, height: p.height, center: cameraCenter(Pj.R, Pj.t) }; });
  return { ok: true, projectors, distortion: Object.fromEntries(P.map((p, j) => [p.id, x[oL + lensOf[j]]])), cameras, camRms: Math.sqrt(se / Math.max(1, n)), used: n, dropped: total - n, blocks: blocks.map((b) => ({ k: b.k, id: P[b.j].id, cells: b.cells })), ms: Date.now() - t0 };
}

/** Mittlere Verschiebung im Projektorbild zwischen zwei Lösungen (an Punkten des Modells), in px. */
export function imageShift(a, b, intersect, W, H, step = 8) {
  const C = cameraCenter(a.R, a.t);
  let se = 0, n = 0, worst = 0;
  for (let i = 0; i <= step; i++) for (let k = 0; k <= step; k++) {
    const u = (i / step) * W, v = (k / step) * H, hit = intersect(C, pixelRay(a, u, v));
    if (!hit) continue;
    const q = projectPoint(b, hit.point);
    if (!(q.z > 0)) continue;
    const e = Math.hypot(q.u - u, q.v - v);
    se += e * e; n++; worst = Math.max(worst, e);
  }
  return n ? { rms: Math.sqrt(se / n), worst } : null;
}

/**
 * Gesamtausgleich und danach je Projektor Punktpaare (3D ↔ Projektorpixel) aus allen Standorten,
 * die ihn sehen, mit dem normalen Solver abgeschlossen. Rückgabe je Projektor { ok, solution, points,
 * shift (Änderung gegenüber vorher) }.
 */
export function globalCalibrate(o, intersect, step = () => {}) {
  const g = globalAdjust(o, intersect, step);
  if (!g.ok) return g;
  const out = {};
  for (const [i, p] of o.projectors.entries()) {
    const start = g.projectors[p.id];
    if (!start) continue;
    step('result', i + 1, o.projectors.length);
    const own = g.blocks.filter((b) => b.id === p.id), pk = g.distortion[p.id];
    const points = pk ? lensPoints(start, pk, p.width, p.height, intersect, p.lens.visible) : own.flatMap((b) => projectorPoints(b.cells, g.cameras[b.k], intersect));
    const res = robustSolve({ points, width: p.width, height: p.height, lens: p.lens, mountMode: p.mountMode, previous: start, pixelSigma: 1, allowMirror: p.allowMirror }, { guess: start });
    out[p.id] = res.ok
      ? { ok: true, solution: res.solution, points: res.points, used: res.used, dropped: res.dropped, shift: imageShift(p.start, res.solution, intersect, p.width, p.height), report: coverageReport(pk ? own.flatMap((b) => b.cells.map((c) => [c.u, c.v])) : res.points.map((x) => x.image), p.width, p.height) }
      : { ok: false, message: res.message };
  }
  return { ok: true, results: out, distortion: g.distortion, camRms: g.camRms, cameras: g.cameras.map((c) => ({ rms: c.rms, used: c.used, center: c.center })), ms: g.ms };
}

export { sub3 };
