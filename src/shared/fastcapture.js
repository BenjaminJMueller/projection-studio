// Schnelle Messung: die Streifenmuster laufen im Takt der Kamera durch, statt nach jedem Muster die
// ganze Verzögerung von Ausgang, Videowall-Controller, Projektor und Kamera abzuwarten.
//
// Die Strecke hat eine feste Verzögerung (lo … hi nach dem Umschalten). Das nächste Muster wird
// gezeigt, sobald genug Zeit für ein paar saubere Kamerabilder des vorigen ist, auch wenn die Kamera
// das vorige noch gar nicht sieht (überlappend wie in einer Pipeline). Jedes Kamerabild wird über seine
// Ankunftszeit genau einem Muster zugeordnet; Bilder, die in einen Übergang fallen könnten, werden
// gar nicht erst ausgelesen. Am Ende prüft captureFast selbst, ob jedes Muster genug saubere Bilder hat
// und diese untereinander gleich sind. Wenn nicht, misst camcal.js normal (automatischer Rückfall).
// DOM-frei, damit es mit nachgebildeter Kamera getestet werden kann.

/**
 * Ein Helligkeitssprung, gemessen nach dem Umschalten: samples = [[t, mittlere Helligkeit]], t ab der
 * Bestätigung des Ausgangs. lo: letztes Bild, das noch nichts vom neuen Muster zeigt, hi: erstes Bild,
 * das es (fast) ganz zeigt. null, wenn sich das nicht sicher bestimmen lässt.
 */
export function stepEdge(before, samples) {
  if (!samples || samples.length < 6) return null;
  let far = before, fd = 0;
  for (const [, m] of samples) if (Math.abs(m - before) > fd) { fd = Math.abs(m - before); far = m; }
  if (fd < 6) return null; // kaum Sprung: Kamera sieht den Projektor nicht
  const r = ([, m]) => (m - before) / (far - before);
  const k = samples.findIndex((s) => r(s) >= 0.05);
  if (k < 1) return null; // schon das erste Bild ist verändert: Verzögerung nicht messbar
  const h = samples.findIndex((s) => r(s) >= 0.95);
  return { lo: samples[k - 1][0], hi: samples[h][0] };
}

/**
 * Feste Kamera: Ist der Sprung angekommen und steht das Bild? Dann muss nicht länger gemessen werden.
 * Die letzten `hold` Bilder liegen alle innerhalb von 3 % der Sprunghöhe beieinander.
 */
export function stepSettled(before, samples, { hold = 8, min = 12 } = {}) {
  const n = samples.length;
  if (n < min) return false;
  let lo = Infinity, hi = -Infinity, s = 0;
  for (let i = n - hold; i < n; i++) { const m = samples[i][1]; lo = Math.min(lo, m); hi = Math.max(hi, m); s += m; }
  const step = Math.abs(s / hold - before);
  if (step < 6 || hi - lo > Math.max(0.5, 0.03 * step)) return false;
  // davor muss es ein Bild ohne das neue Muster geben, sonst ist die Verzögerung nicht messbar
  return Math.abs(samples[0][1] - before) < 0.05 * step;
}

/**
 * Wie weit fällt die Helligkeit nach dem Sprung wieder zurück (Anteil der Sprunghöhe)? Eine Kamera mit
 * Belichtungsautomatik regelt Weiß gleich wieder herunter, eine fest eingestellte nicht.
 */
export function stepDroop(before, samples) {
  if (samples.length < 4) return 0;
  let far = before, fd = 0;
  for (const [, m] of samples) if (Math.abs(m - before) > fd) { fd = Math.abs(m - before); far = m; }
  if (fd < 6) return 0;
  const k = Math.min(3, samples.length);
  let last = 0;
  for (let i = samples.length - k; i < samples.length; i++) last += samples[i][1] / k;
  return Math.abs(far - last) / fd;
}

/**
 * Hat sich die Belichtung zwischen zwei Weißbildern geändert? Mittlere Helligkeit der beleuchteten, nicht
 * übersteuerten Stellen, Unterschied relativ zu Weiß − Schwarz.
 */
export function exposureChange(w0, w1, black, step = 5) {
  let a = 0, b = 0, r = 0, n = 0;
  for (let i = 0; i < w0.length; i += step) {
    const rg = w0[i] - black[i];
    if (rg < 12 || w0[i] >= 250 || w1[i] >= 250) continue;
    a += w0[i]; b += w1[i]; r += rg; n++;
  }
  return n < 20 || r <= 0 ? 0 : Math.abs(b - a) / r;
}

/**
 * Takt der schnellen Messung aus den gemessenen Sprüngen (hell und dunkel) und den Ankunftszeiten der
 * Kamerabilder. frames: so viele Bildabstände liegen sauber in jedem Musterfenster (2 werden gemittelt,
 * eins ist Reserve). null: schnelle Messung hier nicht sicher, also normal messen.
 */
export function fastTiming(edges, times, { frames = 3 } = {}) {
  if (!edges.length || edges.some((e) => !e)) return null;
  const d = [];
  for (let i = 1; i < times.length; i++) if (times[i] > times[i - 1]) d.push(times[i] - times[i - 1]);
  if (d.length < 5) return null;
  d.sort((a, b) => a - b);
  const fi = d[d.length >> 1];
  const lo = Math.min(...edges.map((e) => e.lo)), hi = Math.max(...edges.map((e) => e.hi));
  const margin = Math.round(fi / 2 + 10);
  // Kamera unter 10 Bildern/s, sehr träger Übergang oder keine messbare Verzögerung: normal messen
  if (fi > 100 || hi - lo > 400 || lo < margin) return null;
  return { lo, hi, fi, margin, frames, gap: Math.round(hi - lo + 2 * margin + frames * fi) };
}

/** Mittlere Abweichung zweier Bilder an den Stellen von mask (Indizes). Helligkeit und Kontrast werden
 * vorher angeglichen (b ≈ g·a + o), denn eine Kamera mit Belichtungsautomatik regelt dazwischen nach;
 * übrig bleibt, was örtlich anders ist, z. B. Streifen des Nachbarmusters. */
export function meanDiff(a, b, mask) {
  const n = mask.length;
  if (!n) return 0;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const i of mask) { const x = a[i], y = b[i]; sx += x; sy += y; sxx += x * x; sxy += x * y; }
  const den = n * sxx - sx * sx;
  const g = den > 1e-9 ? Math.max(0.5, Math.min(2, (n * sxy - sx * sy) / den)) : 1;
  const o = (sy - g * sx) / n;
  let s = 0;
  for (const i of mask) s += Math.abs(b[i] - (g * a[i] + o));
  return s / n;
}

/**
 * Passen Muster und Umkehrung zusammen? Licht addiert sich: Muster + Umkehrung = Weiß + Schwarz. Bei den
 * groben Streifen gilt das auch bei gekrümmter Kamerakennlinie, weil jedes Pixel ganz hell oder ganz
 * dunkel ist. Ein Bild, das einem falschen Muster zugeordnet wurde, verletzt das an etwa der Hälfte der
 * Stellen. Rückgabe: Anteil der Stellen mit mehr als 25 % Abweichung (Belichtung vorher angeglichen).
 */
export function pairMismatch(pos, neg, white, black, mask) {
  const n = mask.length;
  if (!n) return 0;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const i of mask) { const x = white[i] + black[i], y = pos[i] + neg[i]; sx += x; sy += y; sxx += x * x; sxy += x * y; }
  const den = n * sxx - sx * sx;
  const g = den > 1e-9 ? Math.max(0.5, Math.min(2, (n * sxy - sx * sy) / den)) : 1;
  const o = (sy - g * sx) / n;
  let bad = 0;
  for (const i of mask) if (Math.abs(pos[i] + neg[i] - (g * (white[i] + black[i]) + o)) > 0.25 * g * (white[i] - black[i])) bad++;
  return bad / n;
}

/**
 * Musterfolge im Takt aufnehmen.
 * frames: Muster in Reihenfolge. Die ersten beiden müssen Weiß und Schwarz sein (für die Prüfmaske).
 * io: show(frame) → Promise (aufgelöst, wenn der Ausgang es zeigt), tick() → Ankunftszeit des nächsten
 *     Kamerabilds, read() → Uint8Array des gerade angekommenen Bilds, now(), wait(ms),
 *     onImage(i, img) bekommt jedes gemittelte Bild in Reihenfolge (darf werfen, z. B. „kein Licht“),
 *     onProgress(i), aborted() → true bricht ab.
 * Rückgabe: { ok, reason?, counts, drift }. ok = false heißt: normal messen.
 */
export async function captureFast(frames, timing, io, { minFrames = 2 } = {}) {
  const { show, tick, read, now, wait, onImage, onProgress = () => {}, aborted = () => false } = io;
  const { lo, hi, margin, gap } = timing;
  const n = frames.length;
  const send = new Array(n + 1).fill(null), ack = new Array(n).fill(null);
  let stop = false, showErr = null;
  // Muster zeigen: das nächste, sobald das Fenster des vorigen voll genug ist
  const shower = (async () => {
    for (let i = 0; i < n && !stop; i++) {
      if (i > 0) { const dt = ack[i - 1] + gap - now(); if (dt > 0) await wait(dt); }
      if (stop) return;
      send[i] = now();
      await show(frames[i]);
      ack[i] = now();
    }
    if (!stop) send[n] = ack[n - 1] + gap; // nach dem letzten Muster: gleich langes Fenster
  })().catch((e) => { showErr = e; });

  const counts = new Array(n).fill(0), drift = new Array(n).fill(0), pairs = new Array(n).fill(0);
  // Bits je Achse, für die Paarprüfung der drei gröbsten
  const bits = { x: 0, y: 0 };
  for (const f of frames) if (f.kind === 'gray') bits[f.axis] = Math.max(bits[f.axis], f.bit + 1);
  let mask = null, white = null, black = null, prev = null;
  let cur = 0, sum = null, first = null, last = null;
  const finish = (i) => {
    if (counts[i] < minFrames) return false;
    const img = new Uint8Array(sum.length);
    for (let k = 0; k < sum.length; k++) img[k] = Math.round(sum[k] / counts[i]);
    if (i === 0) white = img;
    if (i === 1) {
      black = img; mask = [];
      for (let k = 0; k < img.length; k += 5) if (white[k] - img[k] >= 20 && white[k] < 250) mask.push(k);
    }
    // Erstes und letztes Bild im Fenster müssen gleich sein, sonst lag eins doch im Übergang
    if (counts[i] > 1) drift[i] = meanDiff(first, last, mask || []);
    const f = frames[i];
    if (f.kind === 'gray' && f.inv && prev && f.bit >= bits[f.axis] - 3) pairs[i] = pairMismatch(prev, img, white, black, mask);
    prev = img;
    onImage(i, img);
    sum = null; first = null; last = null;
    return true;
  };
  try {
    while (cur < n) {
      if (aborted()) throw new Error('abort');
      if (showErr) throw showErr;
      const t = await tick();
      // Fenster, die vorbei sind, abschließen
      while (cur < n && send[cur + 1] != null && t >= send[cur + 1] + lo - margin) {
        if (!finish(cur)) return { ok: false, reason: 'frames', counts, drift, at: cur };
        if (pairs[cur] > 0.2) return { ok: false, reason: 'pairs', counts, drift, pairs, at: cur };
        cur++;
        onProgress(cur);
      }
      if (cur >= n) break;
      if (ack[cur] == null || t < ack[cur] + hi + margin) continue; // noch Übergang: nicht auslesen
      if (send[cur + 1] != null && t >= send[cur + 1] + lo - margin) continue;
      const img = read();
      if (!sum) sum = new Uint16Array(img.length);
      for (let k = 0; k < img.length; k++) sum[k] += img[k];
      if (!first) first = img;
      last = img;
      counts[cur]++;
    }
  } finally {
    stop = true;
    await shower;
  }
  if (showErr) throw showErr;
  // Ausreißer: ein Muster, dessen Bilder deutlich unruhiger sind als die übrigen
  const ds = drift.slice(2).filter((x, i) => counts[i + 2] > 1).sort((a, b) => a - b);
  const med = ds.length ? ds[ds.length >> 1] : 0;
  if (med > 12) return { ok: false, reason: 'drift', counts, drift, pairs };
  for (let i = 2; i < n; i++) if (drift[i] > 2 * med + 4) return { ok: false, reason: 'drift', counts, drift, pairs, at: i };
  return { ok: true, counts, drift, pairs };
}
