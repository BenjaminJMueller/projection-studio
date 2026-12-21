// Mehrere Projektoren gleichzeitig messen („Gleichzeitig“ im Gesamtausgleich).
//
// Statt Projektor für Projektor zeigen alle Projektoren, deren Bilder sich im Kamerabild nicht berühren,
// ihre Streifenmuster zusammen. Die Kennung (je Projektor Weiß gegen Schwarz, fällt bei der
// Helligkeitsprüfung ohnehin an) ergibt, wo im Kamerabild welcher Projektor auftrifft. Projektoren, die
// sich dort überschneiden oder sehr nahe kommen, kommen in verschiedene Durchgänge und wechseln sich ab;
// Projektoren, die die Kamera nicht sieht, bleiben dunkel. Jeder Kamerapixel wird nur dem Projektor
// zugerechnet, in dessen Bereich er liegt, damit ist die Dekodierung so eindeutig wie beim Einzelmessen.
// DOM-frei.
import { patternPlan, GrayDecoder } from './graycode.js';

/**
 * Wo trifft Licht eines Projektors im Kamerabild auf? Grobe Kachelkarte.
 * Hell ist, was deutlich heller als Schwarz ist, gemessen am hellen Teil des Bilds: Streulicht
 * (Rückstrahlung der Fläche) ist viel schwächer als das direkte Bild und zählt nicht.
 * Rückgabe { cell, cw, ch, lit (Kachel beleuchtet), own (um 1 Kachel vergrößert: Bereich, in dem für
 * diesen Projektor dekodiert wird), reach (um 2 Kacheln vergrößert: Sicherheitsabstand), n, fraction }.
 */
export function lightCells(white, black, w, h, { cell = Math.max(4, Math.round(w / 160)), min = 20, rel = 0.25 } = {}) {
  const hist = new Uint32Array(256);
  let cnt = 0;
  for (let i = 0; i < white.length; i++) { const d = white[i] - black[i]; if (d > min) { hist[d]++; cnt++; } }
  // 95-%-Wert der hellen Pixel: so hängt die Schwelle nicht an Belichtung oder Projektorhelligkeit
  let thr = min;
  if (cnt) { let k = 0, s = 0; while (k < 255 && s + hist[k] < 0.95 * cnt) s += hist[k++]; thr = Math.max(min, rel * k); }
  const cw = Math.ceil(w / cell), ch = Math.ceil(h / cell);
  const hits = new Uint32Array(cw * ch), area = new Uint32Array(cw * ch);
  for (let y = 0; y < h; y++) {
    const cy = Math.floor(y / cell) * cw;
    for (let x = 0; x < w; x++) {
      const c = cy + Math.floor(x / cell);
      area[c]++;
      if (white[y * w + x] - black[y * w + x] > thr) hits[c]++;
    }
  }
  const lit = new Uint8Array(cw * ch);
  let n = 0;
  for (let c = 0; c < lit.length; c++) if (hits[c] * 8 >= area[c]) { lit[c] = 1; n++; }
  const grow = (src) => {
    const out = new Uint8Array(cw * ch);
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
      if (!src[y * cw + x]) continue;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const X = x + dx, Y = y + dy;
        if (X >= 0 && Y >= 0 && X < cw && Y < ch) out[Y * cw + X] = 1;
      }
    }
    return out;
  };
  const own = grow(lit);
  return { cell, cw, ch, lit, own, reach: grow(own), n, fraction: n / (cw * ch) };
}

/** Berühren sich zwei Projektoren im Kamerabild (mit Sicherheitsabstand)? Wenn nicht, sind ihre Bereiche (own) getrennt. */
export function touches(a, b) {
  for (let c = 0; c < a.lit.length; c++) if ((a.lit[c] && b.reach[c]) || (b.lit[c] && a.reach[c])) return true;
  return false;
}

/**
 * Durchgänge bilden: Projektoren, die sich nicht berühren, zusammen (Färbung des Berührungsgraphen,
 * größte Fläche zuerst). maps: { [id]: lightCells(…) }. Rückgabe [[id, …], …], jeweils in der Reihenfolge von ids.
 */
export function patternGroups(ids, maps) {
  const order = [...ids].sort((a, b) => maps[b].n - maps[a].n);
  const groups = [];
  for (const id of order) {
    const g = groups.find((m) => m.every((o) => !touches(maps[o], maps[id])));
    if (g) g.push(id); else groups.push([id]);
  }
  for (const g of groups) g.sort((a, b) => ids.indexOf(a) - ids.indexOf(b));
  return groups.sort((a, b) => ids.indexOf(a[0]) - ids.indexOf(b[0]));
}

/** Weißbild nur im eigenen Bereich, sonst Schwarz: Pixel außerhalb zählen für diesen Projektor nicht. */
export function maskWhite(white, black, map, w, h) {
  const out = new Uint8Array(white.length);
  for (let y = 0; y < h; y++) {
    const cy = Math.floor(y / map.cell) * map.cw;
    for (let x = 0; x < w; x++) { const i = y * w + x; out[i] = map.own[cy + Math.floor(x / map.cell)] ? white[i] : black[i]; }
  }
  return out;
}

/**
 * Dekodiert einen Durchgang mit mehreren Projektoren: je Projektor ein eigener GrayDecoder, der nur
 * seinen Bereich des Kamerabilds sieht. Schnittstelle wie GrayDecoder, soweit die Aufnahme sie braucht
 * (plan, add, litFraction, black, assess).
 * members: [{ id, W, H, map: lightCells(…) }]; single: feine Streifen ohne Umkehrung (feste Kamera, siehe patternPlan)
 */
export class GroupDecoder {
  constructor(w, h, members, shift, { single = false } = {}) {
    this.w = w; this.h = h;
    this.parts = members.map((m) => ({ id: m.id, map: m.map, dec: new GrayDecoder(w, h, patternPlan(m.W, m.H, shift, { single })) }));
    // gemeinsame Musterfolge: so viele Bits wie der größte Projektor braucht, kleinere lassen die oberen aus
    this.plan = patternPlan(Math.max(...members.map((m) => m.W)), Math.max(...members.map((m) => m.H)), shift, { single });
    this.white = null; this.black = null;
  }

  add(f, img) {
    if (f.kind === 'white') { this.white = img; return; }
    if (f.kind === 'black') {
      this.black = img;
      for (const p of this.parts) { p.dec.add({ kind: 'white' }, maskWhite(this.white, img, p.map, this.w, this.h)); p.dec.add(f, img); }
      return;
    }
    const a = f.axis === 'x' ? 0 : 1;
    for (const p of this.parts) if (f.bit < p.dec.plan.bits[a]) p.dec.add(f, img);
  }

  get litFraction() { return this.parts.reduce((s, p) => s + p.dec.lit, 0) / (this.w * this.h); }

  /** Bewertung je Projektor (parts[id]); sharp und worst gehören zum unschärfsten. */
  assess() {
    const parts = {};
    let sharp = Infinity, worst = null;
    for (const p of this.parts) {
      const a = p.dec.assess();
      parts[p.id] = a;
      if (a.sharp < sharp) { sharp = a.sharp; worst = p.id; }
    }
    return { sharp, worst, parts };
  }
}
