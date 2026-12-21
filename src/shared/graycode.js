// Strukturiertes Licht (Gray-Code) für die Kamera-Kalibrierung.
//
// Jeder Projektor zeigt nacheinander Weiß, Schwarz und je Bit ein Streifenmuster samt Umkehrung,
// getrennt für Spalten und Zeilen. Die Kamera vergleicht je Pixel Muster und Umkehrung (robust
// gegen Fremdlicht, Oberflächenfarbe und Helligkeitsabfall) und erhält so, welches Projektorpixel
// sie dort sieht. Die Streifen werden nur bis zu einer Breite verfeinert, die die Kamera noch
// auflöst (2^shift Projektorpixel); daraus entstehen Zellen, deren Schwerpunkt im Kamerabild sehr
// genau bestimmt werden kann.
//
// Der Kontrast der Muster dient zugleich als Schärfemaß: Grobe Streifen haben immer vollen
// Kontrast, feine nur, wenn Kamera und Projektor scharf gestellt sind. Das Verhältnis ist
// unabhängig von Helligkeit, Belichtung und Oberfläche.

/** Unterhalb dieses Kontrasts (Streifen ~3,5 Kamerapixel breit) gilt das Bild als unscharf. */
export const SHARP_LIMIT = 0.45;

export const toGray = (n) => n ^ (n >> 1);
export function fromGray(g) {
  let n = g;
  for (let s = g >> 1; s; s >>= 1) n ^= s;
  return n;
}

/**
 * Ablauf der Muster für einen Projektor mit W×H Pixeln und Streifenbreite 2^shift.
 * Rückgabe: { shift, bits: [bx, by], frames: [{ kind: 'white'|'black'|'gray', axis, bit, inv }] }
 * single: die feinen Bits ohne Umkehrung (solo: true), nur die drei gröbsten je Achse behalten sie. Ein
 * Muster ohne Umkehrung wird gegen die Mitte aus Weiß und Schwarz verglichen; das setzt voraus, dass die
 * Kamera zwischendurch nichts nachregelt (feste Belichtung). Bei den groben Streifen ist das Streulicht
 * im Raum ungleich verteilt, dort ist der Vergleich mit der Umkehrung deutlich sicherer.
 */
export function patternPlan(W, H, shift = 3, { single = false } = {}) {
  const bx = Math.max(1, Math.ceil(Math.log2(Math.ceil(W / 2 ** shift))));
  const by = Math.max(1, Math.ceil(Math.log2(Math.ceil(H / 2 ** shift))));
  const frames = [{ kind: 'white' }, { kind: 'black' }];
  for (const [axis, n] of [['x', bx], ['y', by]]) {
    for (let bit = n - 1; bit >= 0; bit--) {
      if (single && bit < n - 3) { frames.push({ kind: 'gray', axis, bit, inv: false, solo: true }); continue; }
      frames.push({ kind: 'gray', axis, bit, inv: false }, { kind: 'gray', axis, bit, inv: true });
    }
  }
  return { W, H, shift, bits: [bx, by], frames, single };
}

/** Wert (0/1) eines Musters am Projektorpixel (u, v). */
export function patternValue(f, u, v, shift) {
  if (f.kind === 'white' || f.kind === 'focus') return 1;
  if (f.kind === 'black') return 0;
  const c = (f.axis === 'x' ? u : v) >> shift;
  const b = (toGray(c) >> f.bit) & 1;
  return f.inv ? 1 - b : b;
}

/** Helle Abschnitte [von, bis) entlang der Musterachse, zum Zeichnen als Rechtecke. */
export function stripeRuns(f, len, shift) {
  if (f.kind === 'white') return [[0, len]];
  if (f.kind === 'black') return [];
  const runs = [];
  const step = 2 ** shift;
  let start = -1;
  for (let c = 0; c * step < len; c++) {
    const on = patternValue(f, c * step, c * step, shift) === 1;
    if (on && start < 0) start = c * step;
    if (!on && start >= 0) { runs.push([start, c * step]); start = -1; }
  }
  if (start >= 0) runs.push([start, len]);
  return runs;
}

/**
 * Schachbrett als Fokus-Hilfe: feine Felder (2^shift Pixel) in einem gröberen Raster, damit man
 * auch bei starker Unschärfe noch etwas erkennt und die Kamera nachfokussieren kann.
 */
export function focusValue(u, v, shift) {
  const s = 2 ** shift;
  const coarse = (Math.floor(u / (s * 16)) + Math.floor(v / (s * 16))) & 1;
  const fine = (Math.floor(u / s) + Math.floor(v / s)) & 1;
  return coarse ? fine : 1 - fine;
}

/**
 * Dekodiert die Kamerabilder Schritt für Schritt (es wird nie die ganze Bildserie gehalten).
 * Bilder sind Helligkeitswerte (Uint8Array, w×h, Zeile für Zeile).
 */
export class GrayDecoder {
  constructor(w, h, plan, opt = {}) {
    this.w = w; this.h = h; this.plan = plan;
    this.minShadow = opt.minShadow ?? 12; // Weiß − Schwarz in Graustufen, darunter: kein Licht vom Projektor
    this.minBitAbs = opt.minBitAbs ?? 4;
    this.minBitRel = opt.minBitRel ?? 0.12; // |Muster − Umkehrung| relativ zu Weiß − Schwarz
    const n = w * h;
    this.white = null; this.black = null;
    this.code = [new Uint16Array(n), new Uint16Array(n)];
    // je Pixel und Achse: Anzahl verlässlicher Bits von grob nach fein (bricht beim ersten unsicheren ab)
    this.depth = [new Uint8Array(n), new Uint8Array(n)];
    this.pending = null;
    // Kontrast je Bit (Summe |d| / Summe Weiß−Schwarz über beleuchtete Pixel)
    this.contrast = [new Float64Array(plan.bits[0]), new Float64Array(plan.bits[1])];
    this.tiles = null;
    this.lit = 0;
    this.litSum = 0;
  }

  /** Ein Bild zum Muster frames[i] hinzufügen. */
  add(f, img) {
    if (f.kind === 'white') { this.white = img; return; }
    if (f.kind === 'black') { this.black = img; this.#mask(); return; }
    // Ohne Umkehrung (f.solo): Muster gegen die Mitte aus Weiß und Schwarz, d = 2·Muster − Weiß − Schwarz
    // hat denselben Wertebereich wie Muster − Umkehrung, alle Schwellen und der Kontrast gelten unverändert.
    if (!f.solo && !f.inv) { this.pending = { f, img }; return; }
    const pos = f.solo ? img : this.pending.img, neg = f.solo ? null : img;
    this.pending = null;
    const a = f.axis === 'x' ? 0 : 1;
    const nb = this.plan.bits[a];
    const level = nb - 1 - f.bit; // 0 = gröbstes Bit
    const code = this.code[a], depth = this.depth[a], W = this.white, B = this.black;
    let sd = 0;
    const tSum = this.tiles?.bit[a][f.bit];
    for (let i = 0; i < pos.length; i++) {
      const range = W[i] - B[i];
      if (range < this.minShadow) continue;
      const d = neg ? pos[i] - neg[i] : 2 * pos[i] - W[i] - B[i];
      const ad = d < 0 ? -d : d;
      sd += ad;
      if (tSum) tSum[this.tiles.of[i]] += ad;
      if (depth[i] !== level) continue; // ein gröberes Bit war schon unsicher
      if (ad < this.minBitAbs || ad < this.minBitRel * range) continue;
      if (d > 0) code[i] |= 1 << f.bit;
      depth[i] = level + 1;
    }
    this.contrast[a][f.bit] = this.litSum ? sd / this.litSum : 0;
  }

  #mask() {
    const { white: W, black: B, w, h } = this;
    // Kacheln für die örtliche Schärfekarte (16 × 9)
    const tx = 16, ty = 9;
    const of = new Uint16Array(w * h);
    const range = new Float64Array(tx * ty);
    let lit = 0, sum = 0;
    for (let y = 0; y < h; y++) {
      const ry = Math.min(ty - 1, Math.floor((y * ty) / h));
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const t = ry * tx + Math.min(tx - 1, Math.floor((x * tx) / w));
        of[i] = t;
        const r = W[i] - B[i];
        if (r >= this.minShadow) { lit++; sum += r; range[t] += r; }
      }
    }
    this.lit = lit; this.litSum = sum;
    const bit = this.plan.bits.map((n) => Array.from({ length: n }, () => new Float64Array(tx * ty)));
    this.tiles = { tx, ty, of, range, bit };
  }

  /** Anteil der Kamerapixel, die Licht von diesem Projektor sehen. */
  get litFraction() { return this.lit / (this.w * this.h); }

  /** Kontrast je Bit relativ zu den gröbsten Bits (1 = voller Kontrast). */
  curve(a) {
    const c = this.contrast[a], n = c.length;
    let ref = 0;
    for (let b = Math.max(0, n - 3); b < n; b++) ref = Math.max(ref, c[b]);
    return Array.from(c, (v) => (ref ? v / ref : 0));
  }

  /**
   * Maßstab: Kamerapixel je Projektorpixel, aus groben Zellen (Median der Nachbarabstände).
   */
  scale() {
    const drop = Math.max(0, Math.min(this.plan.bits[0], this.plan.bits[1]) - 4);
    const cells = this.cells(drop);
    const size = 2 ** (this.plan.shift + drop);
    const map = new Map(cells.map((c) => [`${c.u},${c.v}`, c]));
    const d = [];
    for (const c of cells) {
      const r = map.get(`${c.u + size},${c.v}`), b = map.get(`${c.u},${c.v + size}`);
      if (r) d.push(Math.hypot(r.x - c.x, r.y - c.y) / size);
      if (b) d.push(Math.hypot(b.x - c.x, b.y - c.y) / size);
    }
    if (!d.length) return 0;
    d.sort((a, b) => a - b);
    return d[Math.floor(d.length / 2)];
  }

  /**
   * Bewertung nach einer Messung:
   *  scale: Kamerapixel je Projektorpixel
   *  sharp: Kontrast der Streifen mit ~3,5 Kamerapixeln Breite (scharf ≳ 0,6, unscharf < 0,45).
   *         So hängt das Urteil nicht davon ab, wie weit die Kamera weg ist.
   *  drop:  wie viele feinste Bits für die Zellen weggelassen werden (zu fein oder zu kontrastarm)
   */
  assess() {
    const scale = this.scale();
    const { shift, bits } = this.plan;
    const curves = [this.curve(0), this.curve(1)];
    const width = (b) => 2 ** (shift + b) * scale; // Streifenbreite in Kamerapixeln
    let probe = 0;
    if (scale > 0) {
      let best = Infinity;
      for (let b = 0; b < Math.min(bits[0], bits[1]); b++) { const e = Math.abs(Math.log2(width(b) / 3.5)); if (e < best) { best = e; probe = b; } }
    }
    const sharp = Math.min(curves[0][probe] ?? 0, curves[1][probe] ?? 0);
    let drop = 0;
    while (drop < Math.min(bits[0], bits[1]) - 3 && (width(drop) < 2.5 || Math.min(curves[0][drop], curves[1][drop]) < 0.5)) drop++;
    return { scale, sharp, probe, probeWidth: width(probe), drop, curves };
  }

  /** Schärfe als Zahl (siehe assess). */
  sharpness() { return { value: this.assess().sharp }; }

  /** Örtliche Schärfekarte (Kacheln, null = kein Projektorlicht) für das Bit `probe`. */
  sharpnessMap(probe = this.assess().probe) {
    const { tx, ty, range, bit } = this.tiles;
    const out = [];
    // Nur Kacheln mit deutlich Projektorlicht bewerten: an Bildrändern und im Streulicht sind die Streifen
    // kontrastarm, ohne dass etwas unscharf wäre (sonst rot, wo gar kein Bild ist)
    let lit = 0, sum = 0;
    for (let t = 0; t < tx * ty; t++) if (range[t] > 1e-9) { lit++; sum += range[t]; }
    const min = lit ? 0.35 * (sum / lit) : Infinity;
    for (let t = 0; t < tx * ty; t++) {
      if (range[t] < 1e-9 || range[t] < min) { out.push(null); continue; }
      let v = Infinity;
      for (let a = 0; a < 2; a++) {
        const n = bit[a].length;
        let ref = 0;
        for (let b = Math.max(0, n - 3); b < n; b++) ref = Math.max(ref, bit[a][b][t]);
        v = Math.min(v, ref ? bit[a][Math.min(probe, n - 1)][t] / ref : 0);
      }
      out.push(v);
    }
    return { tx, ty, values: out, light: Array.from(range) };
  }

  /**
   * Zellen bilden: Kamerapixel mit gleichem (auf `drop` feinste Bits gekürztem) Code zusammenfassen.
   * Rückgabe: [{ u, v, x, y, n }] in Projektor- und Kamerapixeln (stetige Koordinaten, Pixelmitte = +0,5).
   */
  cells(drop = 0) {
    const { w, h, plan } = this;
    const [bx, by] = plan.bits;
    const need = [bx - drop, by - drop];
    const size = 2 ** (plan.shift + drop);
    const nx = Math.ceil(plan.W / size), ny = Math.ceil(plan.H / size);
    const acc = new Map();
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (this.depth[0][i] < need[0] || this.depth[1][i] < need[1]) continue;
        const cx = fromGray(this.code[0][i] >> drop), cy = fromGray(this.code[1][i] >> drop);
        if (cx >= nx || cy >= ny) continue;
        const k = cy * nx + cx;
        let c = acc.get(k);
        if (!c) { c = { cx, cy, sx: 0, sy: 0, sxx: 0, syy: 0, n: 0 }; acc.set(k, c); }
        const px = x + 0.5, py = y + 0.5;
        c.sx += px; c.sy += py; c.sxx += px * px; c.syy += py * py; c.n++;
      }
    }
    const list = [...acc.values()];
    if (!list.length) return [];
    const ns = list.map((c) => c.n).sort((a, b) => a - b);
    const typical = ns[Math.floor(ns.length * 0.75)];
    const out = [];
    for (const c of list) {
      // angeschnittene Zellen (Rand, Schatten) verschieben den Schwerpunkt: weglassen
      if (c.n < Math.max(3, typical * 0.6)) continue;
      const x = c.sx / c.n, y = c.sy / c.n;
      const sd = Math.sqrt(Math.max(0, c.sxx / c.n - x * x + c.syy / c.n - y * y));
      // zerstreute Pixel = Fehldekodierung (Reflexion, Rauschen)
      if (sd > 2 * Math.sqrt(typical) + 2) continue;
      out.push({ u: (c.cx + 0.5) * size, v: (c.cy + 0.5) * size, x, y, n: c.n });
    }
    return out;
  }
}

/**
 * Ausreißer entfernen: Jede Zelle muss zu ihren Nachbarn passen (örtlich affine Abbildung
 * Projektor → Kamera). Funktioniert auch auf gewölbten Flächen, wo eine globale Homographie nicht gilt.
 */
/**
 * Wartezeit nach einem Musterwechsel, bis die Kamera ihn sicher zeigt (Projektor-, Controller- und
 * Kameraverzögerung). b0: mittlere Helligkeit bei Schwarz, samples: [[ms, Helligkeit], …] nach dem
 * Umschalten auf Weiß. Gemessen wird bis zum Spitzenwert, nicht bis zum letzten Wert: eine Kamera mit
 * automatischer Belichtung regelt das Weiß gleich wieder herunter, dann läge der letzte Wert fast beim
 * Schwarz und die Wartezeit wäre viel zu kurz (Kamera „sieht kein Licht“).
 * Ohne erkennbaren Sprung: vorsichtiger Standardwert.
 */
export function estimateSettle(b0, samples, { min = 100, max = 1500, fallback = 700, margin = 120 } = {}) {
  let peak = -Infinity, at = 0;
  for (const [t, m] of samples) if (m > peak) { peak = m; at = t; }
  if (!samples.length || peak - b0 < 4) return fallback;
  const hit = samples.find(([, m]) => m >= b0 + 0.8 * (peak - b0));
  const t = Math.min(hit?.[0] ?? at, at);
  return Math.round(Math.max(min, Math.min(max, t + margin)));
}

/**
 * Hat sich zwischen zwei Weißbildern (Anfang und Ende einer Musterfolge) etwas bewegt?
 * Eine Kamera mit automatischer Belichtung macht das ganze Bild heller oder dunkler; das ist keine
 * Bewegung. Deshalb wird erst Helligkeit und Kontrast angeglichen (w1 ≈ a·w0 + b über die beleuchteten
 * Pixel), dann bleibt nur die örtliche Abweichung. Rückgabe: mittlere Abweichung relativ zu Weiß − Schwarz.
 */
export function whiteChange(w0, w1, black, step = 5) {
  let n = 0, sx = 0, sy = 0, sxx = 0, sxy = 0, r = 0;
  const idx = [];
  for (let i = 0; i < w0.length; i += step) {
    const rg = w0[i] - black[i];
    if (rg < 12 || w0[i] >= 250 || w1[i] >= 250) continue; // übersteuerte Pixel sagen nichts
    idx.push(i);
    const x = w0[i], y = w1[i];
    n++; sx += x; sy += y; sxx += x * x; sxy += x * y; r += rg;
  }
  if (n < 20) return 0;
  const den = n * sxx - sx * sx;
  let a = den > 1e-9 ? (n * sxy - sx * sy) / den : 1;
  a = Math.max(0.25, Math.min(4, a));
  const b = (sy - a * sx) / n;
  let d = 0;
  for (const i of idx) d += Math.abs(w1[i] - (a * w0[i] + b));
  return d / r;
}

/**
 * Hat sich die Kamera zwischen zwei Weißbildern (Anfang und Ende einer Musterfolge) bewegt?
 * Geprüft wird die Lage, nicht die Helligkeit: Handykameras (iPhone) regeln Belichtung und Tonkurve
 * laufend und auch örtlich nach, das Bild wird heller, dunkler oder kontrastreicher, ohne dass sich etwas
 * verschiebt. Deshalb 1. Tonkurve angleichen (beliebige steigende Kurve w0 → w1, aus allen Pixeln),
 * 2. Verschiebung, Drehung und Maßstab (affin, Lucas-Kanade über die Kanten) schätzen.
 * Rückgabe: { shift: größte Verschiebung am Rand der beleuchteten Fläche in Kamerapixeln,
 *             change: verbleibende Abweichung relativ zu Weiß − Schwarz (nur grobe Lichtänderung zählt) }.
 */
export function cameraShift(w0, w1, black, w, h, step = 2) {
  // 1. Tonkurve: mittleres w1 je Wert von w0, steigend gemacht (Pool Adjacent Violators)
  const sum = new Float64Array(256), cnt = new Float64Array(256);
  for (let i = 0; i < w0.length; i += step) { if (w0[i] >= 250 || w1[i] >= 250) continue; sum[w0[i]] += w1[i]; cnt[w0[i]]++; }
  const blocks = [];
  for (let v = 0; v < 256; v++) {
    if (!cnt[v]) continue;
    blocks.push({ lo: v, hi: v, s: sum[v], n: cnt[v] });
    while (blocks.length > 1) {
      const B = blocks[blocks.length - 1], A = blocks[blocks.length - 2];
      if (A.s / A.n <= B.s / B.n) break;
      blocks.splice(-2, 2, { lo: A.lo, hi: B.hi, s: A.s + B.s, n: A.n + B.n });
    }
  }
  if (!blocks.length) return { shift: 0, change: 0, explained: 0 };
  const lut = new Float32Array(256), ctr = blocks.map((b) => [(b.lo + b.hi) / 2, b.s / b.n]);
  for (let v = 0, k = 0; v < 256; v++) {
    while (k < ctr.length - 1 && ctr[k + 1][0] <= v) k++;
    const [x0, y0] = ctr[k], [x1, y1] = ctr[Math.min(k + 1, ctr.length - 1)];
    lut[v] = v <= x0 || x1 === x0 ? y0 : v >= x1 ? y1 : y0 + ((v - x0) / (x1 - x0)) * (y1 - y0);
  }
  // 2. Verschiebung je Kachel (3 × 3 über die beleuchtete Fläche, Lucas-Kanade mit einigen Gauss-Newton-
  // Schritten): w1(x + t) ≈ T(x) = lut(w0(x)). Drehung und Maßstab zeigen sich als unterschiedliche
  // Verschiebung der Kacheln. Gradient aus T (fest), w1 bilinear abgetastet.
  const T = (i) => lut[w0[i]];
  let dev = 0, rng = 0, x0 = w, x1 = 0, y0 = h, y1 = 0, n = 0, s0 = 0, q0 = 0, s1 = 0, q1 = 0;
  for (let i = 0; i < w0.length; i += step) {
    if (w0[i] >= 250 || w1[i] >= 250 || w0[i] - black[i] < 12) continue;
    const x = i % w, y = (i / w) | 0;
    dev += Math.abs(w1[i] - T(i)); rng += w0[i] - black[i]; n++; s0 += w0[i]; q0 += w0[i] * w0[i]; s1 += T(i); q1 += T(i) ** 2;
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  // Kontrast fast weg (z. B. Raumlicht an, Bild grau): zählt als Lichtänderung
  const sd = (a, q) => Math.sqrt(Math.max(0, q / n - (a / n) ** 2));
  const contrast = n ? sd(s1, q1) / Math.max(1e-6, sd(s0, q0)) : 1;
  const change = Math.max(rng ? dev / rng : 0, contrast < 0.25 ? 1 : 0);
  if (x1 <= x0 || y1 <= y0) return { shift: 0, change, explained: 0 };
  const at = (X, Y) => {
    if (X < 0) X = 0; if (Y < 0) Y = 0; if (X > w - 1.001) X = w - 1.001; if (Y > h - 1.001) Y = h - 1.001;
    const xi = X | 0, yi = Y | 0, fx = X - xi, fy = Y - yi, k = yi * w + xi;
    return (w1[k] * (1 - fx) + w1[k + 1] * fx) * (1 - fy) + (w1[k + w] * (1 - fx) + w1[k + w + 1] * fx) * fy;
  };
  const K = 3, tw = (x1 - x0 + 1) / K, th = (y1 - y0 + 1) / K;
  let shift = 0, explained = 0;
  for (let ty = 0; ty < K; ty++) for (let tx = 0; tx < K; tx++) {
    const xa = Math.max(2, Math.floor(x0 + tx * tw)), xb = Math.min(w - 3, Math.floor(x0 + (tx + 1) * tw));
    const ya = Math.max(2, Math.floor(y0 + ty * th)), yb = Math.min(h - 3, Math.floor(y0 + (ty + 1) * th));
    const px = [];
    let a = 0, b = 0, c = 0;
    for (let y = ya; y < yb; y += step) for (let x = xa; x < xb; x += step) {
      const i = y * w + x;
      if (w0[i] >= 250 || w1[i] >= 250) continue;
      const gx = (T(i + 1) - T(i - 1)) / 2, gy = (T(i + w) - T(i - w)) / 2;
      if (gx * gx + gy * gy < 4) continue; // flache Stellen tragen nichts bei
      a += gx * gx; b += gx * gy; c += gy * gy;
      px.push(x, y, gx, gy);
    }
    const det = a * c - b * b;
    if (px.length < 4 * 30 || det < 1e-6 * (a + c) ** 2) continue; // zu wenig Struktur in dieser Kachel
    let dx = 0, dy = 0, E0 = 0, E = 0;
    for (let it = 0; it < 8; it++) {
      let rx = 0, ry = 0;
      E = 0;
      for (let k = 0; k < px.length; k += 4) {
        const x = px[k], y = px[k + 1], e = T(y * w + x) - at(x + dx, y + dy);
        E += e * e; rx += px[k + 2] * e; ry += px[k + 3] * e;
      }
      if (!it) E0 = E;
      const ux = (c * rx - b * ry) / det, uy = (a * ry - b * rx) / det;
      dx += Math.max(-4, Math.min(4, ux)); dy += Math.max(-4, Math.min(4, uy));
      if (Math.hypot(ux, uy) < 0.01) break;
    }
    E = 0;
    for (let k = 0; k < px.length; k += 4) { const x = px[k], y = px[k + 1]; E += (T(y * w + x) - at(x + dx, y + dy)) ** 2; }
    const ex = E0 > 0 ? Math.max(0, 1 - E / E0) : 0, sh = Math.hypot(dx, dy);
    // Nur Verschiebungen zählen, die die Abweichung wirklich erklären (sonst Rauschen, Kompression)
    if (ex > 0.2 && sh > shift) { shift = sh; explained = ex; }
  }
  return { shift, change, explained };
}

/** Kamera bewegt (ab 1 Pixel) oder Licht grob verändert? Belichtungsautomatik zählt nicht. */
export function cameraMoved(w0, w1, black, w, h) {
  const { shift, change, explained } = cameraShift(w0, w1, black, w, h);
  return shift > 1 || change > 0.25;
}

function solve6(M, r) {
  const n = 6, A = Array.from({ length: n }, (_, i) => [...M.slice(i * n, i * n + n), r[i]]);
  for (let i = 0; i < n; i++) A[i][i] += 1e-9 + A[i][i] * 1e-6;
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let i = c + 1; i < n; i++) if (Math.abs(A[i][c]) > Math.abs(A[p][c])) p = i;
    if (Math.abs(A[p][c]) < 1e-12) return null;
    [A[c], A[p]] = [A[p], A[c]];
    for (let i = 0; i < n; i++) if (i !== c) { const f = A[i][c] / A[c][c]; for (let k = c; k <= n; k++) A[i][k] -= f * A[c][k]; }
  }
  return A.map((row, i) => row[n] / row[i]);
}

export function filterCells(cells, maxErr = 2.5) {
  if (cells.length < 8) return cells;
  const key = (c) => `${c.u},${c.v}`;
  const map = new Map(cells.map((c) => [key(c), c]));
  const us = [...new Set(cells.map((c) => c.u))].sort((a, b) => a - b);
  let step = Infinity;
  for (let i = 1; i < us.length; i++) step = Math.min(step, us[i] - us[i - 1]);
  const out = [];
  for (const c of cells) {
    const nb = [];
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      if (!dx && !dy) continue;
      const o = map.get(`${c.u + dx * step},${c.v + dy * step}`);
      if (o) nb.push(o);
    }
    if (nb.length < 4) { if (nb.length >= 2) out.push(c); continue; }
    const A = fitAffine(nb);
    if (!A) continue;
    const px = A[0] * c.u + A[1] * c.v + A[2], py = A[3] * c.u + A[4] * c.v + A[5];
    if (Math.hypot(px - c.x, py - c.y) <= maxErr) out.push(c);
  }
  return out;
}

function fitAffine(pts) {
  // kleinste Quadrate für x = a u + b v + c (und y entsprechend), Mittelwert-zentriert
  let mu = 0, mv = 0, mx = 0, my = 0;
  for (const p of pts) { mu += p.u; mv += p.v; mx += p.x; my += p.y; }
  const n = pts.length;
  mu /= n; mv /= n; mx /= n; my /= n;
  let suu = 0, suv = 0, svv = 0, sux = 0, svx = 0, suy = 0, svy = 0;
  for (const p of pts) {
    const u = p.u - mu, v = p.v - mv, x = p.x - mx, y = p.y - my;
    suu += u * u; suv += u * v; svv += v * v; sux += u * x; svx += v * x; suy += u * y; svy += v * y;
  }
  const det = suu * svv - suv * suv;
  if (Math.abs(det) < 1e-9) return null;
  const a = (sux * svv - svx * suv) / det, b = (svx * suu - sux * suv) / det;
  const d = (suy * svv - svy * suv) / det, e = (svy * suu - suy * suv) / det;
  return [a, b, mx - a * mu - b * mv, d, e, my - d * mu - e * mv];
}

/** Gleichmäßig verteilte Auswahl (Raster im Projektorbild), höchstens etwa `max` Zellen. */
export function thinCells(cells, W, H, max = 300) {
  if (cells.length <= max) return cells;
  const ar = W / H;
  const gy = Math.max(1, Math.round(Math.sqrt(max / ar))), gx = Math.max(1, Math.round(max / gy));
  const best = new Map();
  for (const c of cells) {
    const ix = Math.min(gx - 1, Math.floor((c.u / W) * gx)), iy = Math.min(gy - 1, Math.floor((c.v / H) * gy));
    const k = iy * gx + ix;
    const cxm = ((ix + 0.5) * W) / gx, cym = ((iy + 0.5) * H) / gy;
    const d = Math.hypot(c.u - cxm, c.v - cym);
    const o = best.get(k);
    if (!o || d < o.d) best.set(k, { c, d });
  }
  return [...best.values()].map((o) => o.c);
}

/**
 * Live-Schärfe eines Kamerabilds mit projiziertem Fokus-Schachbrett: mittlerer Betrag des
 * Laplace-Operators relativ zur mittleren Helligkeit, nur wo Projektorlicht ist.
 * Schnell genug für jedes Kamerabild (auf ~640 px verkleinert).
 */
export function focusMeasure(img, w, h, mask = null) {
  let s = 0, b = 0, n = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (mask && !mask[i]) continue;
      const c = img[i];
      const l = 4 * c - img[i - 1] - img[i + 1] - img[i - w] - img[i + w];
      s += l < 0 ? -l : l; b += c; n++;
    }
  }
  return n && b ? s / b : 0;
}

/**
 * Schärfekarten mehrerer Projektoren im selben Kamerabild zu einer zusammenlegen: je Kachel gilt der
 * Projektor, von dem dort am meisten Licht kommt (null, wo keiner bewertet wurde).
 */
export function mergeSharpness(maps) {
  const first = maps.find(Boolean);
  if (!first) return null;
  const { tx, ty } = first, values = new Array(tx * ty).fill(null), light = new Array(tx * ty).fill(0);
  for (const m of maps) {
    if (!m || m.tx !== tx || m.ty !== ty) continue;
    for (let t = 0; t < tx * ty; t++) {
      const l = m.light?.[t] ?? 0;
      if (m.values[t] !== null && (values[t] === null || l > light[t])) { values[t] = m.values[t]; light[t] = l; }
    }
  }
  return { tx, ty, values, light };
}
