// Licht per DMX passend zum Videobild: Leuchtentypen, Farbrechnung, Bildbereiche und Netzwerkpakete
// (Art-Net 4 und sACN/E1.31). Ohne Abhängigkeiten, läuft im Hauptprozess, im Fenster und in den Tests.
//
// Eine Leuchte (fixture) hat einen Typ (PROFILES), eine DMX-Startadresse und einen Bildbereich.
// Leuchten mit einer Farbe lesen ein Rechteck, Pixel-Leuchten (z. B. Tube PIX) eine Linie, entlang der
// die Pixel verteilt sind. Koordinaten sind normiert 0..1 im Videobild, so wie es auf dem Modell liegt.

/**
 * Kanalbelegung je Typ. Kürzel je Kanal:
 * r g b = Farbe, w = Weiß, ww = Warmweiß, dim = Dimmer, *f = Feinkanal (16 bit), 0 = fest 0.
 * pixels: Anzahl Pixel, jeder Pixel wiederholt die Kanäle in `pixel`.
 * Quelle Ape Labs: apelabs.com/en/manual/maxi/dmx.html und …/neon-tube-pix/dmx.html.
 */
export const PROFILES = {
  'apelabs-7': { label: 'Ape Labs · 7 Kanäle', short: 'Ape Labs 7 K.', channels: ['r', 'g', 'b', 'ww', 'dim', '0', '0'] },
  'apelabs-4': { label: 'Ape Labs · 4 Kanäle', short: 'Ape Labs 4 K.', channels: ['r', 'g', 'b', 'ww'] },
  'apelabs-8': { label: 'Ape Labs · 8 Kanäle (16 bit)', short: 'Ape Labs 16 bit', channels: ['r', 'rf', 'g', 'gf', 'b', 'bf', 'ww', 'wwf'] },
  'tubepix-8': { label: 'Ape Labs Tube PIX · 8 Pixel (32 K.)', short: 'Tube PIX 8 px', pixels: 8, pixel: ['r', 'g', 'b', 'ww'] },
  'tubepix-16': { label: 'Ape Labs Tube PIX · 16 Pixel (64 K.)', short: 'Tube PIX 16 px', pixels: 16, pixel: ['r', 'g', 'b', 'ww'] },
  'tubepix-32': { label: 'Ape Labs Tube PIX · 32 Pixel (128 K.)', short: 'Tube PIX 32 px', pixels: 32, pixel: ['r', 'g', 'b', 'ww'] },
  rgb: { label: 'RGB (3 Kanäle)', short: 'RGB', channels: ['r', 'g', 'b'] },
  rgbw: { label: 'RGBW (4 Kanäle)', short: 'RGBW', channels: ['r', 'g', 'b', 'w'] },
  drgb: { label: 'Dimmer + RGB (4 Kanäle)', short: 'Dim + RGB', channels: ['dim', 'r', 'g', 'b'] },
  drgbw: { label: 'Dimmer + RGBW (5 Kanäle)', short: 'Dim + RGBW', channels: ['dim', 'r', 'g', 'b', 'w'] },
  dimmer: { label: 'Nur Dimmer (1 Kanal)', short: 'Dimmer', channels: ['dim'] },
};
export const profileOf = (fx) => PROFILES[fx?.type] || PROFILES.rgb;
export const isPixel = (fx) => !!profileOf(fx).pixels;
export const pixelCount = (fx) => profileOf(fx).pixels || 1;
/** Belegte Kanäle einer Leuchte. */
export function footprint(fx) {
  const p = profileOf(fx);
  return p.pixels ? p.pixels * p.pixel.length : p.channels.length;
}

export const DEFAULT_LIGHTS = () => ({
  enabled: false,
  protocol: 'artnet', // 'artnet' | 'sacn'
  host: '', // leer: Art-Net als Broadcast, sACN als Multicast
  universe: 0, // Art-Net zählt ab 0, sACN ab 1 (wird beim Senden umgerechnet, siehe wireUniverse)
  master: 1,
  groupDim: {}, // Gruppenname -> 0..1
  saturation: 1.2, // > 1 kräftigere Farben (Mittelwerte großer Flächen werden sonst schnell grau)
  gamma: 2.2, // Videowerte -> Leuchtenhelligkeit
  smoothing: 0.4, // 0 = sofort, 1 = sehr träge
  brightnessFromImage: true, // Helligkeit folgt dem Bild; aus: nur der Farbton, Helligkeit über Dimmer
  test: '', // '' = Bild, sonst Testfarbe für alle: 'white' | 'red' | 'green' | 'blue' | 'off'
  fixtures: [],
  nextId: 1,
});

/** Universum im Paket: Art-Net 0..32767, sACN 1..63999. Gespeichert wird die Zahl so, wie sie der Nutzer sieht. */
export function wireUniverse(protocol, u) {
  const n = Math.max(0, Math.round(Number(u) || 0));
  return protocol === 'sacn' ? Math.min(63999, Math.max(1, n)) : Math.min(32767, n);
}

// ------------------------------------------------------------------ Farbe

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);

/**
 * Bildfarbe (0..1, sRGB-Werte aus dem Video) -> Leuchtenfarbe 0..1.
 * Sättigung anheben, Gamma anwenden, optional nur den Farbton behalten (hellster Kanal = 1).
 */
export function processColor([r, g, b], { saturation = 1, gamma = 2.2, brightnessFromImage = true } = {}) {
  const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  if (saturation !== 1) { r = l + (r - l) * saturation; g = l + (g - l) * saturation; b = l + (b - l) * saturation; }
  r = clamp01(r); g = clamp01(g); b = clamp01(b);
  if (!brightnessFromImage) {
    const m = Math.max(r, g, b);
    if (m < 1e-4) return [1, 1, 1]; // Schwarz: als Weiß zeigen, Helligkeit kommt dann allein vom Dimmer
    r /= m; g /= m; b /= m;
  }
  return [r ** gamma, g ** gamma, b ** gamma];
}

export const TEST_COLORS = { white: [1, 1, 1], red: [1, 0, 0], green: [0, 1, 0], blue: [0, 0, 1], off: [0, 0, 0] };

/**
 * Kanalwerte (0..1) einer Leuchte schreiben. colors: je Pixel [r, g, b] 0..1, level: Dimmer 0..1.
 * Weißanteil: bei Typen mit w/ww geht der gemeinsame Anteil von RGB auf den Weißkanal.
 * Ohne eigenen Dimmerkanal wird die Helligkeit in die Farbe eingerechnet.
 */
export function writeFixture(dmx, fx, colors, level) {
  const p = profileOf(fx);
  const chans = p.pixels ? p.pixel : p.channels;
  const hasDim = chans.includes('dim');
  const hasWhite = chans.some((c) => c === 'w' || c === 'ww');
  const n = p.pixels || 1;
  let at = Math.max(1, Math.round(fx.address || 1)) - 1;
  for (let i = 0; i < n; i++) {
    let [r, g, b] = colors[Math.min(i, colors.length - 1)] || [0, 0, 0];
    if (!hasDim) { r *= level; g *= level; b *= level; }
    let w = 0;
    if (hasWhite) { w = Math.min(r, g, b); r -= w; g -= w; b -= w; }
    const val = { r, g, b, w, ww: w, dim: level };
    for (const c of chans) {
      if (at >= 512) return;
      const fine = c.length > 1 && c.endsWith('f') && c !== 'f';
      const base = fine ? c.slice(0, -1) : c;
      const v = c === '0' ? 0 : clamp01(val[base] ?? 0);
      if (fine) dmx[at] = Math.round(v * 65535) & 255;
      else if (chans.includes(`${c}f`)) dmx[at] = Math.round(v * 65535) >> 8;
      else dmx[at] = Math.round(v * 255);
      at++;
    }
  }
}

/** Dimmer einer Leuchte: Gesamt × Gruppe × eigener Regler. */
export function levelOf(lights, fx) {
  const g = lights.groupDim?.[fx.group || ''] ?? 1;
  return clamp01((lights.master ?? 1) * g * (fx.dim ?? 1));
}

/**
 * Alle Universen füllen. colorsById: id -> [[r,g,b] je Pixel] (schon verarbeitet).
 * Rückgabe: Map Universum -> Uint8Array(512).
 */
export function buildUniverses(lights, colorsById) {
  const out = new Map();
  const base = Number(lights.universe) || 0;
  for (const fx of lights.fixtures || []) {
    if (fx.enabled === false) continue;
    const u = fx.universe != null && fx.universe !== '' ? Number(fx.universe) : base;
    let dmx = out.get(u);
    if (!dmx) { dmx = new Uint8Array(512); out.set(u, dmx); }
    const test = TEST_COLORS[lights.test];
    const colors = test ? [test] : colorsById[fx.id] || [[0, 0, 0]];
    writeFixture(dmx, fx, colors, levelOf(lights, fx));
  }
  if (!out.size) out.set(base, new Uint8Array(512));
  return out;
}

/** Überschneidende Adressen (gleiches Universum). Rückgabe: Set der betroffenen Leuchten-IDs. */
export function overlaps(lights) {
  const bad = new Set();
  const list = (lights.fixtures || []).filter((f) => f.enabled !== false).map((f) => {
    const u = f.universe != null && f.universe !== '' ? Number(f.universe) : Number(lights.universe) || 0;
    const a = Math.max(1, Math.round(f.address || 1));
    return { id: f.id, u, a, e: a + footprint(f) - 1 };
  });
  for (let i = 0; i < list.length; i++) {
    if (list[i].e > 512) bad.add(list[i].id);
    for (let k = i + 1; k < list.length; k++) {
      const x = list[i], y = list[k];
      if (x.u === y.u && x.a <= y.e && y.a <= x.e) { bad.add(x.id); bad.add(y.id); }
    }
  }
  return bad;
}

/** Nächste freie Adresse im Universum (hinter der letzten belegten). */
export function nextAddress(lights) {
  let end = 0;
  for (const f of lights.fixtures || []) {
    if (f.universe != null && f.universe !== '' && Number(f.universe) !== Number(lights.universe)) continue;
    end = Math.max(end, Math.round(f.address || 1) + footprint(f) - 1);
  }
  return end + 1;
}

// ------------------------------------------------------------------ Bildbereiche

/**
 * Summentabelle eines RGBA-Bilds (w × h) für schnelle Mittelwerte beliebiger Rechtecke.
 * Rückgabe: Float64Array((w+1)*(h+1)*3).
 */
export function integralImage(data, w, h, out) {
  const W = w + 1;
  const s = out && out.length === W * (h + 1) * 3 ? out : new Float64Array(W * (h + 1) * 3);
  for (let y = 0; y < h; y++) {
    let r = 0, g = 0, b = 0;
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      r += data[i]; g += data[i + 1]; b += data[i + 2];
      const o = ((y + 1) * W + x + 1) * 3, u = (y * W + x + 1) * 3;
      s[o] = s[u] + r; s[o + 1] = s[u + 1] + g; s[o + 2] = s[u + 2] + b;
    }
  }
  return s;
}

/** Mittelwert (0..1) im Rechteck x,y,w,h (normiert). Mindestens ein Bildpunkt. */
export function boxMean(s, w, h, x, y, bw, bh) {
  let x0 = Math.floor(clamp01(x) * w), y0 = Math.floor(clamp01(y) * h);
  let x1 = Math.ceil(clamp01(x + bw) * w), y1 = Math.ceil(clamp01(y + bh) * h);
  x0 = Math.min(x0, w - 1); y0 = Math.min(y0, h - 1);
  x1 = Math.max(x1, x0 + 1); y1 = Math.max(y1, y0 + 1);
  const W = w + 1, n = (x1 - x0) * (y1 - y0) * 255;
  const a = (y1 * W + x1) * 3, b = (y0 * W + x1) * 3, c = (y1 * W + x0) * 3, d = (y0 * W + x0) * 3;
  return [(s[a] - s[b] - s[c] + s[d]) / n, (s[a + 1] - s[b + 1] - s[c + 1] + s[d + 1]) / n, (s[a + 2] - s[b + 2] - s[c + 2] + s[d + 2]) / n];
}

/**
 * Messstellen einer Leuchte: Rechtecke {x,y,w,h} (normiert), eines je Pixel.
 * Pixel-Leuchten: Linie line {x1,y1,x2,y2} mit Breite width, Pixel 1 am Anfang (reverse dreht).
 */
export function samplesOf(fx) {
  if (!isPixel(fx)) {
    const r = fx.rect || { x: 0.4, y: 0.4, w: 0.2, h: 0.2 };
    return [{ x: r.x, y: r.y, w: Math.max(0.002, r.w), h: Math.max(0.002, r.h) }];
  }
  const n = pixelCount(fx);
  const l = fx.line || { x1: 0.5, y1: 0.45, x2: 0.5, y2: 0.1 };
  const len = Math.hypot(l.x2 - l.x1, l.y2 - l.y1);
  const step = len / n;
  const half = Math.max(0.002, Math.max(step, fx.width ?? 0.03) / 2);
  const out = [];
  for (let i = 0; i < n; i++) {
    const t = (fx.reverse ? n - 1 - i + 0.5 : i + 0.5) / n;
    const cx = l.x1 + (l.x2 - l.x1) * t, cy = l.y1 + (l.y2 - l.y1) * t;
    out.push({ x: cx - half, y: cy - half, w: 2 * half, h: 2 * half });
  }
  return out;
}

/** Rohe Bildfarben (0..1) je Leuchte und Pixel aus der Summentabelle. */
export function sampleFixtures(s, w, h, fixtures) {
  const out = {};
  for (const fx of fixtures) out[fx.id] = samplesOf(fx).map((r) => boxMean(s, w, h, r.x, r.y, r.w, r.h));
  return out;
}

/**
 * Trägheit: neue Farbe = alt + (neu - alt) * k, k aus smoothing (0..1) und Zeitschritt dt (s).
 * smoothing 0 -> sofort, 0.5 -> ca. 0,15 s Zeitkonstante, 1 -> ca. 1,5 s.
 */
export function smoothFactor(smoothing, dt) {
  if (!(smoothing > 0)) return 1;
  const tau = 0.015 * 100 ** clamp01(smoothing); // 15 ms … 1,5 s
  return 1 - Math.exp(-dt / tau);
}

// ------------------------------------------------------------------ Vorlagen für Bildbereiche

/** n Linien strahlenförmig um die Bildmitte (z. B. Tubes rund um eine Säule). */
export function ringLines(n, { cx = 0.5, cy = 0.5, r0 = 0.08, r1 = 0.3, start = -90 } = {}) {
  return Array.from({ length: n }, (_, i) => {
    const a = ((start + (360 * i) / n) * Math.PI) / 180;
    const c = Math.cos(a), s = Math.sin(a);
    return { x1: cx + c * r0, y1: cy + s * r0, x2: cx + c * r1, y2: cy + s * r1 };
  });
}

/** n Rechtecke am Bildrand entlang, im Uhrzeigersinn ab oben links (z. B. Spots an der Fassade). */
export function edgeRects(n, size = 0.12) {
  const out = [];
  const per = (t) => {
    // Umfang eines Quadrats 0..4: oben, rechts, unten, links
    const m = 1 - size;
    if (t < 1) return { x: t * m, y: 0 };
    if (t < 2) return { x: m, y: (t - 1) * m };
    if (t < 3) return { x: (3 - t) * m, y: m };
    return { x: 0, y: (4 - t) * m };
  };
  for (let i = 0; i < n; i++) out.push({ ...per((4 * (i + 0.5)) / n), w: size, h: size });
  return out;
}

// ------------------------------------------------------------------ Netzwerkpakete

/** Art-Net 4 ArtDmx (Port 6454). universe = Port-Adresse 0..32767 (Net, Sub-Net, Universe). */
export function artnetPacket(universe, data, sequence = 0) {
  const len = 512;
  const p = new Uint8Array(18 + len);
  p.set([0x41, 0x72, 0x74, 0x2d, 0x4e, 0x65, 0x74, 0x00], 0); // "Art-Net\0"
  p[8] = 0x00; p[9] = 0x50; // OpDmx 0x5000, little endian
  p[10] = 0; p[11] = 14; // Protokollversion 14
  p[12] = sequence & 255;
  p[13] = 0; // physischer Port
  p[14] = universe & 255; // SubUni
  p[15] = (universe >> 8) & 0x7f; // Net
  p[16] = len >> 8; p[17] = len & 255;
  p.set(data.subarray(0, len), 18);
  return p;
}

/** sACN / E1.31 Datenpaket (Port 5568), 512 Kanäle. cid: 16 Byte, sourceName max. 63 Zeichen. */
export function sacnPacket(universe, data, sequence, cid, sourceName = 'Projection Studio', priority = 100) {
  const L = 638;
  const p = new Uint8Array(L);
  const dv = new DataView(p.buffer);
  // Root Layer
  dv.setUint16(0, 0x0010); dv.setUint16(2, 0x0000);
  p.set([0x41, 0x53, 0x43, 0x2d, 0x45, 0x31, 0x2e, 0x31, 0x37, 0, 0, 0], 4); // "ASC-E1.17"
  dv.setUint16(16, 0x7000 | (L - 16));
  dv.setUint32(18, 0x00000004);
  p.set(cid.subarray(0, 16), 22);
  // Framing Layer
  dv.setUint16(38, 0x7000 | (L - 38));
  dv.setUint32(40, 0x00000002);
  const name = new TextEncoder().encode(sourceName).subarray(0, 63);
  p.set(name, 44);
  p[108] = priority;
  dv.setUint16(109, 0); // Sync-Adresse
  p[111] = sequence & 255;
  p[112] = 0; // Optionen
  dv.setUint16(113, universe);
  // DMP Layer
  dv.setUint16(115, 0x7000 | (L - 115));
  p[117] = 0x02; p[118] = 0xa1;
  dv.setUint16(119, 0); dv.setUint16(121, 1); dv.setUint16(123, 513);
  p[125] = 0; // Startcode
  p.set(data.subarray(0, 512), 126);
  return p;
}

/** sACN-Multicastadresse eines Universums. */
export const sacnMulticast = (u) => `239.255.${(u >> 8) & 255}.${u & 255}`;
