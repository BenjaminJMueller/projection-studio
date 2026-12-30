// Mitgelieferte Standbilder: Prüfbilder, Farbflächen, Bilder im Signal des Projektors und Motive.
// Alle werden gezeichnet statt als Datei mitgeliefert: beliebig scharf, kein Kopieren im Verbund, und dank
// fester Zufallsfolge auf jedem Rechner gleich. draw(g, w, h) läuft im Hintergrund-Thread (stillWorker.js),
// darf also nichts aus dem DOM benutzen. Keine Wörter ins Bild schreiben (App ist zweisprachig).
import { focusValue } from './graycode.js';

export const STILL_PREFIX = 'still:';
export const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'webp', 'avif', 'bmp'];
export const STILL_SECONDS = 10; // Standzeit eines neuen Bilds in der Playlist

export const STILL_GROUPS = [
  ['align', 'Ausrichten'],
  ['tone', 'Helligkeit und Farbe'],
  ['beamer', 'Projektorbild'],
  ['design', 'Motive'],
];

const TAU = Math.PI * 2;
const FONT = '-apple-system, "Segoe UI", "Helvetica Neue", Arial, sans-serif';
const COLORS8 = ['#e5484d', '#f28c28', '#f5d90a', '#46a758', '#12a594', '#0091ff', '#6e56cf', '#d6409f'];

// ---------------------------------------------------------------- Hilfen
function fill(g, w, h, c = '#000') { g.fillStyle = c; g.fillRect(0, 0, w, h); }
function line(g, x0, y0, x1, y1) { g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke(); }
function circle(g, x, y, r, how = 'stroke') { g.beginPath(); g.arc(x, y, Math.max(0, r), 0, TAU); g[how](); }
function text(g, s, x, y, size, color = '#fff', weight = 600) {
  g.font = `${weight} ${size}px ${FONT}`; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillStyle = color; g.fillText(s, x, y);
}
/** Linien eines Rasters mit n Feldern; jede major-te Linie kräftiger. */
function gridLines(g, w, h, n, major, thin, thick, cThin = '#8a8a8a', cThick = '#fff') {
  for (const strong of [false, true]) for (let i = 0; i <= n; i++) {
    if ((i % major === 0) !== strong) continue;
    g.strokeStyle = strong ? cThick : cThin; g.lineWidth = strong ? thick : thin;
    line(g, (i / n) * w, 0, (i / n) * w, h); line(g, 0, (i / n) * h, w, (i / n) * h);
  }
}
const cellName = (i, j) => `${String.fromCharCode(65 + (i % 26))}${j + 1}`;
const gray = (v) => { const k = Math.round(Math.max(0, Math.min(1, v)) * 255); return `rgb(${k},${k},${k})`; };
const mix = (a, b, t) => a + (b - a) * t;
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const smooth = (a, b, x) => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };
/** Feste Zufallsfolge (mulberry32). */
function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function noise2(seed) {
  const r = rng(seed), T = new Float32Array(65536);
  for (let i = 0; i < T.length; i++) T[i] = r();
  const at = (x, y) => T[((y & 255) << 8) | (x & 255)];
  const n = (x, y) => {
    const xi = Math.floor(x), yi = Math.floor(y), fx = x - xi, fy = y - yi, u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy);
    return mix(mix(at(xi, yi), at(xi + 1, yi), u), mix(at(xi, yi + 1), at(xi + 1, yi + 1), u), v);
  };
  /** Mehrere Oktaven, 0..1. */
  return (x, y, oct = 5) => { let s = 0, a = 0.5, t = 0; for (let o = 0; o < oct; o++) { s += a * n(x, y); t += a; a *= 0.5; x = x * 2 + 17.3; y = y * 2 + 9.1; } return s / t; };
}
/** Weiche Bilder je Pixel rechnen (höchstens res Pixel breit) und vergrößern. f(x, y) mit 0..1 → [r, g, b] 0..1. */
function shade(g, w, h, res, f) {
  const W = Math.min(res, Math.round(w)), H = Math.max(1, Math.round((W * h) / w));
  const c = new OffscreenCanvas(W, H), cg = c.getContext('2d'), img = cg.createImageData(W, H), d = img.data;
  for (let y = 0, i = 0; y < H; y++) for (let x = 0; x < W; x++, i += 4) {
    const p = f((x + 0.5) / W, (y + 0.5) / H);
    d[i] = p[0] * 255; d[i + 1] = p[1] * 255; d[i + 2] = p[2] * 255; d[i + 3] = 255;
  }
  cg.putImageData(img, 0, 0);
  g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
  g.drawImage(c, 0, 0, w, h);
}
/** Farbverlauf aus Stützstellen [t, r, g, b] (0..255) → [r, g, b] 0..1. */
function ramp(stops, t) {
  let i = 1;
  while (i < stops.length - 1 && t > stops[i][0]) i++;
  const a = stops[i - 1], b = stops[i], k = clamp01((t - a[0]) / (b[0] - a[0]));
  return [mix(a[1], b[1], k) / 255, mix(a[2], b[2], k) / 255, mix(a[3], b[3], k) / 255];
}

// ---------------------------------------------------------------- Bausteine für mehrere Bilder
function steps(g, w, h, values, label = true) {
  const n = values.length;
  values.forEach((v, i) => {
    const x0 = Math.round((i / n) * w), x1 = Math.round(((i + 1) / n) * w);
    g.fillStyle = gray(v); g.fillRect(x0, 0, x1 - x0, h);
    if (label) text(g, `${Math.round(v * 100)} %`, (x0 + x1) / 2, h * 0.92, Math.min(w / n / 4, h / 18), v > 0.45 ? '#000' : gray(Math.max(0.35, v + 0.25)));
  });
}
function bars(g, w, h, lv = 191) {
  const c = [[1, 1, 1], [1, 1, 0], [0, 1, 1], [0, 1, 0], [1, 0, 1], [1, 0, 0], [0, 0, 1]];
  c.forEach((k, i) => { g.fillStyle = `rgb(${k.map((x) => x * lv)})`; const x0 = Math.round((i / 7) * w); g.fillRect(x0, 0, Math.round(((i + 1) / 7) * w) - x0, h); });
}
/** Felder knapp über Schwarz bzw. knapp unter Weiß: Welche lassen sich noch unterscheiden? */
function nearSteps(g, w, h, white) {
  fill(g, w, h, white ? '#fff' : '#000');
  const vals = [1, 2, 3, 4, 6, 8, 10, 13, 16, 20, 25, 32], cols = 4, rows = 3, m = 0.08;
  vals.forEach((v, i) => {
    const cw = w / cols, ch = h / rows, x = (i % cols) * cw, y = Math.floor(i / cols) * ch, k = white ? 255 - v : v;
    g.fillStyle = `rgb(${k},${k},${k})`; g.fillRect(x + cw * m, y + ch * m, cw * (1 - 2 * m), ch * (1 - 2 * m));
    text(g, String(k), x + cw / 2, y + ch / 2, Math.min(cw, ch) * 0.16, white ? '#9a9a9a' : '#5a5a5a');
  });
}
function siemens(g, cx, cy, r, n = 36) {
  g.fillStyle = '#fff';
  for (let i = 0; i < n; i++) { const a = (i / n) * TAU; g.beginPath(); g.moveTo(cx, cy); g.arc(cx, cy, r, a, a + TAU / n / 2); g.closePath(); g.fill(); }
}
const flat = (id, name, color, group = 'tone') => ({ id, group, name, size: 64, draw: (g, w, h) => fill(g, w, h, color) });

// ---------------------------------------------------------------- Katalog
/** group 'beamer': direkt im Signal des Projektors, ohne Modell, Feinkorrektur und Masken; geht auch unkalibriert. */
export const STILLS = [
  // ---- Ausrichten
  { id: 'testcard', group: 'align', name: 'Testkarte', draw(g, w, h) {
    const m = Math.min(w, h), u = m / 1000;
    fill(g, w, h, '#1c1c1e');
    gridLines(g, w, h, 20, 5, 1.5 * u, 3 * u, '#77777c', '#d8d8dc');
    g.save(); g.beginPath(); g.arc(w / 2, h / 2, m * 0.4, 0, TAU); g.clip();
    fill(g, w, h, '#000');
    g.save(); g.translate(w * 0.15, h * 0.2); bars(g, w * 0.7, h * 0.2, 191); g.restore();
    g.save(); g.translate(w * 0.1, h * 0.4); steps(g, w * 0.8, h * 0.08, Array.from({ length: 11 }, (_, i) => i / 10), false); g.restore();
    const lg = g.createLinearGradient(w * 0.1, 0, w * 0.9, 0); lg.addColorStop(0, '#000'); lg.addColorStop(1, '#fff');
    g.fillStyle = lg; g.fillRect(w * 0.1, h * 0.48, w * 0.8, h * 0.06);
    siemens(g, w * 0.36, h * 0.67, m * 0.11); siemens(g, w * 0.64, h * 0.67, m * 0.11);
    g.fillStyle = '#fff';
    for (let i = 0; i < 10; i++) { const s = (i % 5 + 1) * 0.8 * u; for (let k = 0; k < 6; k++) g.fillRect(w * 0.47 + (i > 4 ? m * 0.032 : 0) + k * s, h * (0.6 + (i % 5) * 0.03), s / 2, h * 0.024); }
    g.restore();
    g.strokeStyle = '#fff'; g.lineWidth = 5 * u; circle(g, w / 2, h / 2, m * 0.4); circle(g, w / 2, h / 2, m * 0.488);
    g.lineWidth = 2 * u; line(g, 0, 0, w, h); line(g, w, 0, 0, h);
    [['A', 0.07, 0.07], ['B', 0.93, 0.07], ['C', 0.07, 0.93], ['D', 0.93, 0.93]].forEach(([s, x, y], i) => {
      g.fillStyle = COLORS8[i * 2]; circle(g, w * x, h * y, m * 0.045, 'fill'); text(g, s, w * x, h * y, m * 0.05, i === 1 ? '#000' : '#fff', 700);
    });
  } },
  { id: 'grid-32', group: 'align', name: 'Raster fein', draw(g, w, h) {
    const u = Math.min(w, h) / 1000;
    fill(g, w, h); gridLines(g, w, h, 32, 4, 1 * u, 3 * u);
    for (let i = 0; i < 8; i++) for (let j = 0; j < 8; j++) text(g, cellName(i, j), ((i + 0.5) / 8) * w, ((j + 0.5) / 8) * h, 18 * u, '#ffd60a');
  } },
  { id: 'grid-color', group: 'align', name: 'Farbraster', draw(g, w, h) {
    const u = Math.min(w, h) / 1000, n = 8; fill(g, w, h);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      g.fillStyle = COLORS8[(i + j * 3) % 8]; g.globalAlpha = (i + j) % 2 ? 1 : 0.62;
      g.fillRect((i / n) * w, (j / n) * h, w / n + 1, h / n + 1); g.globalAlpha = 1;
      text(g, cellName(i, j), ((i + 0.5) / n) * w, ((j + 0.5) / n) * h, 52 * u, '#fff', 700);
    }
    gridLines(g, w, h, 8, 1, 3 * u, 3 * u);
  } },
  ...[['checker', 'Schachbrett grob', 12], ['checker-fine', 'Schachbrett fein', 48]].map(([id, name, n]) => ({ id, group: 'align', name, draw(g, w, h) {
    fill(g, w, h); g.fillStyle = '#fff';
    const X = (i) => Math.round((i / n) * w), Y = (j) => Math.round((j / n) * h);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) if ((i + j) % 2 === 0) g.fillRect(X(i), Y(j), X(i + 1) - X(i), Y(j + 1) - Y(j));
  } })),
  { id: 'lines-h', group: 'align', name: 'Waagerechte Linien', draw(g, w, h) {
    fill(g, w, h);
    for (let i = 0; i < 40; i++) { g.fillStyle = i % 5 ? '#fff' : '#ffd60a'; g.fillRect(0, Math.round(((i + 0.5) / 40) * h - h / 1000), w, Math.max(1, Math.round(h / 500))); }
  } },
  { id: 'lines-v', group: 'align', name: 'Senkrechte Linien', draw(g, w, h) {
    fill(g, w, h);
    for (let i = 0; i < 40; i++) { g.fillStyle = i % 5 ? '#fff' : '#ffd60a'; g.fillRect(Math.round(((i + 0.5) / 40) * w - w / 1000), 0, Math.max(1, Math.round(w / 500)), h); }
  } },
  { id: 'diagonal', group: 'align', name: 'Diagonalen', draw(g, w, h) {
    const u = Math.min(w, h) / 1000;
    fill(g, w, h); g.lineWidth = 2 * u;
    for (let i = -16; i <= 16; i++) { g.strokeStyle = i % 4 ? '#9a9a9a' : '#fff'; const d = (i / 16); line(g, d * w, 0, (d + 1) * w, h); g.strokeStyle = i % 4 ? '#3a7fc2' : '#64b5ff'; line(g, (1 - d) * w, 0, -d * w, h); }
  } },
  { id: 'dots', group: 'align', name: 'Punktraster', draw(g, w, h) {
    fill(g, w, h); const n = 32, m = Math.min(w, h);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) { const big = i % 4 === 0 && j % 4 === 0; g.fillStyle = big ? '#ff9f0a' : '#fff'; circle(g, ((i + 0.5) / n) * w, ((j + 0.5) / n) * h, m * (big ? 0.0055 : 0.003), 'fill'); }
  } },
  { id: 'crosses', group: 'align', name: 'Passkreuze', draw(g, w, h) {
    const u = Math.min(w, h) / 1000, n = 6; fill(g, w, h);
    for (let j = 0, k = 1; j < n; j++) for (let i = 0; i < n; i++, k++) {
      const x = ((i + 0.5) / n) * w, y = ((j + 0.5) / n) * h;
      g.strokeStyle = '#fff'; g.lineWidth = 1.6 * u; line(g, x - 42 * u, y, x + 42 * u, y); line(g, x, y - 42 * u, x, y + 42 * u);
      g.strokeStyle = COLORS8[(i + j) % 8]; g.lineWidth = 3 * u; circle(g, x, y, 24 * u);
      text(g, String(k), x + 44 * u, y + 40 * u, 24 * u);
    }
  } },
  { id: 'circles', group: 'align', name: 'Kreise', draw(g, w, h) {
    const m = Math.min(w, h), u = m / 1000; fill(g, w, h);
    for (let i = 1; i <= 28; i++) { g.strokeStyle = i % 5 ? '#fff' : '#ff9f0a'; g.lineWidth = (i % 5 ? 1.8 : 4) * u; circle(g, w / 2, h / 2, (i / 20) * m * 0.5); }
    g.strokeStyle = '#64b5ff'; g.lineWidth = 2 * u; line(g, w / 2, 0, w / 2, h); line(g, 0, h / 2, w, h / 2);
  } },
  { id: 'polar', group: 'align', name: 'Ringe und Strahlen', draw(g, w, h) {
    const m = Math.min(w, h), u = m / 1000, R = Math.hypot(w, h) / 2; fill(g, w, h);
    for (let i = 0; i < 72; i++) { const a = (i / 72) * TAU, big = i % 6 === 0; g.strokeStyle = big ? '#fff' : '#77777c'; g.lineWidth = (big ? 3 : 1.4) * u; const r0 = m * (big ? 0.03 : 0.1); line(g, w / 2 + Math.cos(a) * r0, h / 2 + Math.sin(a) * r0, w / 2 + Math.cos(a) * R, h / 2 + Math.sin(a) * R); }
    for (let i = 1; i <= 14; i++) { g.strokeStyle = i % 2 ? '#9a9a9a' : '#fff'; g.lineWidth = (i % 2 ? 1.6 : 3) * u; circle(g, w / 2, h / 2, (i / 10) * m * 0.5); }
    for (let i = 0; i < 12; i++) { const a = (i / 12) * TAU - Math.PI / 2, x = w / 2 + Math.cos(a) * m * 0.425, y = h / 2 + Math.sin(a) * m * 0.425; g.fillStyle = '#000'; circle(g, x, y, 27 * u, 'fill'); text(g, `${i * 30}°`, x, y, 22 * u, '#ffd60a'); }
  } },
  { id: 'orientation', group: 'align', name: 'Oben, unten, Seiten', draw(g, w, h) {
    const m = Math.min(w, h);
    [['A', 0, 0, '#a3262b'], ['B', 1, 0, '#1f6f3c'], ['C', 0, 1, '#1c4f9c'], ['D', 1, 1, '#8a6a00']].forEach(([s, x, y, c]) => { g.fillStyle = c; g.fillRect((x * w) / 2, (y * h) / 2, w / 2 + 1, h / 2 + 1); text(g, s, (x + 0.5) * w / 2 + (x ? 1 : -1) * w * 0.05, (y + 0.5) * h / 2, m * 0.26, '#fff', 700); });
    g.fillStyle = '#fff'; g.beginPath(); g.moveTo(w / 2, h * 0.08);
    for (const [x, y] of [[0.12, 0.3], [0.045, 0.3], [0.045, 0.92], [-0.045, 0.92], [-0.045, 0.3], [-0.12, 0.3]]) g.lineTo(w / 2 + x * m, h * y);
    g.closePath(); g.fill();
  } },
  { id: 'letters', group: 'align', name: 'Schriftgrößen', draw(g, w, h) {
    fill(g, w, h); let y = h * 0.09;
    for (const s of [0.1, 0.075, 0.056, 0.042, 0.032, 0.024, 0.018, 0.0135, 0.01, 0.0075]) { text(g, 'ABC abc 123 RS8B', w / 2, y + (s * h) / 2, s * h); y += s * h * 1.62 + h * 0.012; }
  } },

  // ---- Helligkeit und Farbe
  flat('white', 'Weiß', '#fff'), flat('gray-75', 'Grau 75 %', gray(0.75)), flat('gray-50', 'Grau 50 %', gray(0.5)), flat('gray-25', 'Grau 25 %', gray(0.25)),
  flat('gray-10', 'Grau 10 %', gray(0.1)), flat('gray-5', 'Grau 5 %', gray(0.05)),
  flat('warm', 'Warmweiß', '#ffc58f'), flat('cool', 'Kaltweiß', '#d5e6ff'),
  flat('red', 'Rot', '#f00'), flat('green', 'Grün', '#0f0'), flat('blue', 'Blau', '#00f'),
  flat('cyan', 'Cyan', '#0ff'), flat('magenta', 'Magenta', '#f0f'), flat('yellow', 'Gelb', '#ff0'),
  { id: 'gray-steps', group: 'tone', name: 'Graustufen', size: 2048, draw: (g, w, h) => steps(g, w, h, Array.from({ length: 11 }, (_, i) => i / 10)) },
  { id: 'gray-ramp', group: 'tone', name: 'Grauverlauf', size: 2048, draw(g, w, h) { const l = g.createLinearGradient(0, 0, w, 0); l.addColorStop(0, '#000'); l.addColorStop(1, '#fff'); fill(g, w, h, l); } },
  { id: 'gray-radial', group: 'tone', name: 'Lichtkegel', size: 2048, draw(g, w, h) { const l = g.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, Math.hypot(w, h) / 2); l.addColorStop(0, '#fff'); l.addColorStop(1, '#000'); fill(g, w, h, l); } },
  { id: 'black-steps', group: 'tone', name: 'Schwarzstufen', size: 2048, draw: (g, w, h) => nearSteps(g, w, h, false) },
  { id: 'white-steps', group: 'tone', name: 'Weißstufen', size: 2048, draw: (g, w, h) => nearSteps(g, w, h, true) },
  { id: 'bars', group: 'tone', name: 'Farbbalken', size: 2048, draw: (g, w, h) => bars(g, w, h) },
  { id: 'rgb-ramps', group: 'tone', name: 'RGB-Verläufe', size: 2048, draw(g, w, h) {
    ['#f00', '#0f0', '#00f', '#fff'].forEach((c, i) => { const l = g.createLinearGradient(0, 0, w, 0); l.addColorStop(0, '#000'); l.addColorStop(1, c); g.fillStyle = l; g.fillRect(0, (i / 4) * h, w, h / 4 + 1); });
  } },
  { id: 'hues', group: 'tone', name: 'Farbkreis', size: 2048, draw(g, w, h) {
    const l = g.createConicGradient(-Math.PI / 2, w / 2, h / 2); for (let i = 0; i <= 12; i++) l.addColorStop(i / 12, `hsl(${i * 30} 100% 50%)`);
    fill(g, w, h, l);
    const r = g.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, Math.min(w, h) / 2); r.addColorStop(0, '#fff'); r.addColorStop(1, 'rgba(255,255,255,0)'); fill(g, w, h, r);
  } },

  // ---- Projektorbild (unverzerrt im Signal)
  { id: 'p-focus', group: 'beamer', name: 'Schärfe', draw(g, w, h) {
    const img = g.createImageData(w, h), d = img.data;
    for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i += 4) { d[i] = d[i + 1] = d[i + 2] = focusValue(x, y, 3) * 255; d[i + 3] = 255; }
    const c = new OffscreenCanvas(w, h); c.getContext('2d').putImageData(img, 0, 0); g.drawImage(c, 0, 0);
  } },
  { id: 'p-siemens', group: 'beamer', name: 'Siemenssterne', draw(g, w, h) {
    fill(g, w, h); const r = Math.min(w, h) * 0.15;
    for (const x of [0.12, 0.5, 0.88]) for (const y of [0.18, 0.5, 0.82]) siemens(g, w * x, h * y, r);
  } },
  { id: 'p-frame', group: 'beamer', name: 'Rahmen und Mitte', draw(g, w, h) {
    fill(g, w, h); const u = h / 1080;
    g.strokeStyle = '#fff'; g.lineWidth = Math.max(1, Math.round(2 * u)); g.strokeRect(g.lineWidth / 2, g.lineWidth / 2, w - g.lineWidth, h - g.lineWidth);
    line(g, 0, 0, w, h); line(g, w, 0, 0, h); line(g, w / 2, 0, w / 2, h); line(g, 0, h / 2, w, h / 2);
    g.strokeStyle = '#ff9f0a'; circle(g, w / 2, h / 2, h * 0.45); circle(g, w / 2, h / 2, h * 0.1);
    const s = h * 0.11; for (const [x, y] of [[s, s], [w - s, s], [s, h - s], [w - s, h - s]]) circle(g, x, y, s * 0.92);
    g.strokeStyle = '#64b5ff'; for (const m of [0.05, 0.1]) g.strokeRect(w * m, h * m, w * (1 - 2 * m), h * (1 - 2 * m));
  } },
  { id: 'p-grid', group: 'beamer', name: 'Raster 1 Pixel', draw(g, w, h) {
    fill(g, w, h); g.fillStyle = '#fff'; const s = Math.max(8, Math.round(h / 18));
    for (let x = 0; x < w; x += s) g.fillRect(x, 0, 1, h); g.fillRect(w - 1, 0, 1, h);
    for (let y = 0; y < h; y += s) g.fillRect(0, y, w, 1); g.fillRect(0, h - 1, w, 1);
  } },
  { id: 'p-pixels', group: 'beamer', name: 'Pixel-Schachbrett', draw(g, w, h) {
    const c = new OffscreenCanvas(2, 2), cg = c.getContext('2d'); fill(cg, 2, 2); cg.fillStyle = '#fff'; cg.fillRect(0, 0, 1, 1); cg.fillRect(1, 1, 1, 1);
    fill(g, w, h, g.createPattern(c, 'repeat'));
  } },
  { id: 'p-convergence', group: 'beamer', name: 'Farbdeckung', draw(g, w, h) {
    fill(g, w, h); const s = Math.round(h / 9), q = Math.max(1, Math.round(h / 540));
    ['#f00', '#0f0', '#00f', '#fff'].forEach((c, k) => {
      g.fillStyle = c;
      for (let x = Math.round(s / 2) + k * s, i = 0; x < w; x += 4 * s, i++) g.fillRect(x, 0, q, h);
      for (let y = Math.round(s / 2) + k * s; y < h; y += 4 * s) g.fillRect(0, y, w, q);
    });
  } },
  { id: 'p-steps', group: 'beamer', name: 'Graustufen', draw: (g, w, h) => steps(g, w, h, Array.from({ length: 11 }, (_, i) => i / 10)) },
  { id: 'p-black', group: 'beamer', name: 'Schwarzstufen', draw: (g, w, h) => nearSteps(g, w, h, false) },
  { id: 'p-whites', group: 'beamer', name: 'Weißstufen', draw: (g, w, h) => nearSteps(g, w, h, true) },
  { id: 'p-gamma', group: 'beamer', name: 'Gamma', draw(g, w, h) {
    // Links und rechts jedes Felds Streifen aus Schwarz und Weiß (halbes Licht), in der Mitte der Signalwert dazu.
    // Aus der Entfernung verschwindet die Mitte bei dem Feld, dessen Gamma der Projektor hat.
    fill(g, w, h); g.fillStyle = '#fff'; for (let y = 0; y < h; y += 2) g.fillRect(0, y, w, 1);
    const v = [1.6, 1.8, 2.0, 2.2, 2.4, 2.6, 2.8], cw = w / v.length;
    v.forEach((gm, i) => { const c = gray(0.5 ** (1 / gm)); g.fillStyle = c; g.fillRect(Math.round((i + 0.25) * cw), Math.round(h * 0.2), Math.round(cw / 2), Math.round(h * 0.5)); g.fillStyle = '#000'; g.fillRect(Math.round((i + 0.2) * cw), Math.round(h * 0.76), Math.round(cw * 0.6), Math.round(h * 0.1)); text(g, gm.toFixed(1), (i + 0.5) * cw, h * 0.81, h * 0.055); });
  } },
  { id: 'p-bars', group: 'beamer', name: 'Farbbalken', draw: (g, w, h) => bars(g, w, h) },
  flat('p-white', 'Weiß', '#fff', 'beamer'), flat('p-gray', 'Grau 50 %', gray(0.5), 'beamer'),
  flat('p-red', 'Rot', '#f00', 'beamer'), flat('p-green', 'Grün', '#0f0', 'beamer'), flat('p-blue', 'Blau', '#00f', 'beamer'),

  // ---- Motive
  { id: 'stars', group: 'design', name: 'Sternenhimmel', draw(g, w, h) {
    const n = noise2(11), m = Math.min(w, h);
    shade(g, w, h, 512, (x, y) => {
      const d = (x - y) * 0.9 + (n(x * 3, y * 3, 3) - 0.5) * 0.35, band = Math.exp(-d * d * 22), f = n(x * 7 + 3, y * 7, 6), dust = smooth(0.42, 0.62, n(x * 9 + 40, y * 9, 5));
      const k = band * (0.18 + 0.5 * f) * (0.35 + 0.65 * dust);
      return [0.012 + k * 0.42, 0.018 + k * 0.4, 0.05 + k * 0.62];
    });
    const r = rng(5);
    for (let i = 0; i < 4200; i++) {
      let x = r(), y = r(); if (i % 2) { const t = r(), o = (r() + r() + r() - 1.5) * 0.22; x = t + o; y = t - o; }
      const b = r() ** 16, s = m * (0.0004 + b * 0.0015), c = ['255,255,255', '190,212,255', '255,226,190'][Math.floor(r() * 3)];
      if (b > 0.45) { const gl = g.createRadialGradient(x * w, y * h, 0, x * w, y * h, s * 7); gl.addColorStop(0, `rgba(${c},.3)`); gl.addColorStop(1, `rgba(${c},0)`); g.fillStyle = gl; g.fillRect(x * w - s * 7, y * h - s * 7, s * 14, s * 14); }
      g.fillStyle = `rgba(${c},${0.35 + 0.65 * r()})`; circle(g, x * w, y * h, s, 'fill');
    }
  } },
  { id: 'dusk', group: 'design', name: 'Abendhimmel', size: 2048, draw(g, w, h) {
    const n = noise2(3), S = [[0, 13, 20, 58], [0.35, 40, 48, 110], [0.6, 128, 78, 130], [0.8, 226, 120, 98], [1, 255, 196, 120]];
    shade(g, w, h, 1024, (x, y) => {
      const d = Math.hypot(x - 0.5, y - 0.5) * 1.5, c = smooth(0.5, 0.78, n(x * 4, y * 9, 6)) * smooth(0.15, 0.8, d), p = ramp(S, d + (n(x * 2, y * 2, 3) - 0.5) * 0.12);
      return [mix(p[0], 1, c * 0.5), mix(p[1], 0.62, c * 0.5), mix(p[2], 0.6, c * 0.45)];
    });
  } },
  { id: 'clouds', group: 'design', name: 'Wolken', size: 2048, draw(g, w, h) {
    const n = noise2(21);
    shade(g, w, h, 1024, (x, y) => {
      const q = n(x * 3, y * 3, 4), f = n(x * 4 + q * 1.6, y * 4 + q * 1.6, 7), c = smooth(0.46, 0.7, f), s = smooth(0.55, 0.85, n(x * 4 + q * 1.6 + 0.12, y * 4 + q * 1.6 + 0.12, 5));
      return [mix(0.16 + 0.12 * y, 1 - s * 0.32, c), mix(0.42 + 0.12 * y, 1 - s * 0.27, c), mix(0.8 + 0.06 * y, 1 - s * 0.2, c)];
    });
  } },
  { id: 'aurora', group: 'design', name: 'Polarlicht', size: 2048, draw(g, w, h) {
    const n = noise2(8);
    shade(g, w, h, 1024, (x, y) => {
      let R = 0.01, G = 0.02, B = 0.06;
      for (let k = 0; k < 3; k++) {
        const base = 0.42 + k * 0.2 + (n(x * 2.2 + k * 9, k * 3, 3) - 0.5) * 0.55, d = base - y;
        const c = d > 0 ? Math.exp(-d * 4.6) : Math.exp(d * 60), ray = 0.35 + 0.65 * n(x * 26 + k * 5, y * 0.8, 3), a = c * ray * (0.95 - k * 0.2), t = clamp01(d * 2.4);
        R += a * mix(0.08, 0.5, t); G += a * mix(0.9, 0.18, t); B += a * mix(0.5, 0.66, t);
      }
      return [clamp01(R), clamp01(G), clamp01(B)];
    });
    const r = rng(9); g.fillStyle = 'rgba(255,255,255,.7)'; for (let i = 0; i < 500; i++) circle(g, r() * w, r() * h, Math.min(w, h) * (0.0004 + 0.0009 * r() ** 4), 'fill');
  } },
  { id: 'water', group: 'design', name: 'Wasserlicht', size: 2048, draw(g, w, h) {
    shade(g, w, h, 1024, (x, y) => {
      const px = x * TAU - 250, py = y * TAU - 250; let ix = px, iy = py, c = 1;
      for (let i = 0; i < 5; i++) { const t = 4.2 * (1 - 3.5 / (i + 1)), a = ix, b = iy; ix = px + Math.cos(t - a) + Math.sin(t + b); iy = py + Math.sin(t - b) + Math.cos(t + a); c += 1 / Math.hypot(px / (Math.sin(ix + t) / 0.005), py / (Math.cos(iy + t) / 0.005)); }
      c = 1.17 - (c / 5) ** 1.4; const v = Math.abs(c) ** 8;
      return [clamp01(v), clamp01(v + 0.27), clamp01(v + 0.42)];
    });
  } },
  { id: 'marble', group: 'design', name: 'Marmor', size: 2048, draw(g, w, h) {
    const n = noise2(33);
    shade(g, w, h, 1400, (x, y) => {
      const a = n(x * 3, y * 3, 6), b = n(x * 5 + a * 4, y * 5 - a * 3, 6), v = Math.abs(Math.sin((x * 3 + y * 5 + b * 5) * 1.6)), gold = (1 - smooth(0, 0.045, v)) * smooth(0.4, 0.6, a), gr = (1 - smooth(0, 0.35, Math.abs(Math.sin((x * 4 - y * 2 + a * 6) * 1.3)))) * 0.28, l = 0.9 - gr - (b - 0.5) * 0.22;
      return [mix(l, 0.79, gold), mix(l * 0.985, 0.58, gold), mix(l * 0.96, 0.22, gold)];
    });
  } },
  { id: 'contours', group: 'design', name: 'Höhenlinien', draw(g, w, h) {
    const n = noise2(17);
    shade(g, w, h, 2048, (x, y) => {
      const f = n(x * 2.6, y * 2.6, 3) * 26, e = 0.0012, dx = n((x + e) * 2.6, y * 2.6, 3) * 26 - f, dy = n(x * 2.6, (y + e) * 2.6, 3) * 26 - f, gr = Math.hypot(dx, dy) / e + 1e-3;
      const k = Math.round(f), a = 1 - smooth(0.0009, 0.0024, Math.abs(f - k) / gr), p = ramp([[0, 20, 80, 160], [0.5, 40, 200, 190], [1, 255, 214, 130]], clamp01((f - 6) / 14)), s = k % 5 ? 0.55 : 1;
      return [p[0] * (0.05 + a * s), p[1] * (0.05 + a * s), p[2] * (0.06 + a * s)].map(clamp01);
    });
  } },
  { id: 'glass', group: 'design', name: 'Buntglas', draw(g, w, h) {
    const r = rng(42), n = 16, P = [];
    for (let j = -1; j <= n; j++) for (let i = -1; i <= n; i++) P.push([((i + 0.1 + 0.8 * r()) / n) * w, ((j + 0.1 + 0.8 * r()) / n) * h]);
    fill(g, w, h, '#050505');
    const W = n + 2, cw = w / n;
    P.forEach(([x, y], k) => {
      // Zelle des nächsten Punkts: Quadrat an den Mittelsenkrechten zu den Nachbarn beschneiden
      let poly = [[x - 2 * cw, y - 2 * cw], [x + 2 * cw, y - 2 * cw], [x + 2 * cw, y + 2 * cw], [x - 2 * cw, y + 2 * cw]];
      const ci = k % W, cj = Math.floor(k / W);
      for (let dj = -2; dj <= 2; dj++) for (let di = -2; di <= 2; di++) {
        const a = ci + di, b = cj + dj; if ((!di && !dj) || a < 0 || b < 0 || a >= W || b >= W) continue;
        const [qx, qy] = P[b * W + a], nx = qx - x, ny = qy - y, L = Math.hypot(nx, ny), c = (nx * (x + qx) + ny * (y + qy)) / 2 - L * cw * 0.032, out = [];
        poly.forEach((p, i) => { const q = poly[(i + 1) % poly.length], dp = p[0] * nx + p[1] * ny - c, dq = q[0] * nx + q[1] * ny - c; if (dp <= 0) out.push(p); if (dp * dq < 0) { const t = dp / (dp - dq); out.push([mix(p[0], q[0], t), mix(p[1], q[1], t)]); } });
        poly = out;
      }
      if (poly.length < 3) return;
      const d = Math.hypot(x / w - 0.5, y / h - 0.5), hue = (d * 520 + 200 + r() * 46) % 360, l = 42 + r() * 20, gr = g.createRadialGradient(x, y, 0, x, y, cw);
      gr.addColorStop(0, `hsl(${hue} 88% ${l + 14}%)`); gr.addColorStop(1, `hsl(${hue} 92% ${l - 14}%)`);
      g.fillStyle = gr; g.beginPath(); poly.forEach((p, i) => g[i ? 'lineTo' : 'moveTo'](p[0], p[1])); g.closePath(); g.fill();
    });
  } },
  { id: 'mosaic', group: 'design', name: 'Mosaik', draw(g, w, h) {
    const m = Math.min(w, h), r = rng(7), R = Math.hypot(w, h) / 2, t = m / 95;
    fill(g, w, h, '#0c0a08');
    for (let k = 0, rad = t * 0.6; rad < R; k++, rad += t) {
      const cnt = Math.max(3, Math.round((TAU * rad) / t));
      for (let i = 0; i < cnt; i++) {
        const a = ((i + (k % 2) / 2) / cnt) * TAU, q = rad / m, star = Math.abs(((a * 8) / TAU) % 1 - 0.5) * 2;
        const zone = q < 0.06 ? 0 : q < 0.13 + star * 0.16 ? 1 : q < 0.32 ? 2 : q < 0.35 ? 0 : q < 0.44 ? 3 : q < 0.47 ? 0 : 2;
        const [H, S, L] = [[43, 80, 55], [12, 72, 44], [214, 62, 30], [172, 50, 36]][zone];
        g.save(); g.translate(w / 2 + Math.cos(a) * rad, h / 2 + Math.sin(a) * rad); g.rotate(a + (r() - 0.5) * 0.16);
        g.fillStyle = `hsl(${H + (r() - 0.5) * 16} ${S}% ${L + (r() - 0.5) * 18}%)`; g.fillRect(-t * 0.43, -t * 0.43, t * 0.86, t * 0.86); g.restore();
      }
    }
  } },
  { id: 'coffers', group: 'design', name: 'Kassettendecke', draw(g, w, h) {
    const n = 8, cw = w / n, ch = h / n; fill(g, w, h, '#b89b72');
    const bevel = (x, y, a, b, d, cs) => { // vier Seiten, Licht von oben links
      const pts = [[[0, 0], [a, 0], [a - d, d], [d, d]], [[a, 0], [a, b], [a - d, b - d], [a - d, d]], [[a, b], [0, b], [d, b - d], [a - d, b - d]], [[0, b], [0, 0], [d, d], [d, b - d]]];
      pts.forEach((p, i) => { g.fillStyle = cs[i]; g.beginPath(); p.forEach(([u, v], k) => g[k ? 'lineTo' : 'moveTo'](x + u, y + v)); g.closePath(); g.fill(); });
    };
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      let x = i * cw, y = j * ch, a = cw, b = ch;
      const inset = (k) => { x += k * cw; y += k * ch; a -= 2 * k * cw; b -= 2 * k * ch; };
      inset(0.07); bevel(x, y, a, b, cw * 0.07, ['#4a3822', '#8d7048', '#d9bd90', '#6b5333']); inset(0.07);
      g.fillStyle = '#94764c'; g.fillRect(x, y, a, b); inset(0.05); bevel(x, y, a, b, cw * 0.06, ['#3a2b19', '#7a5e39', '#c9ab7b', '#59432a']); inset(0.06);
      g.fillStyle = '#1d3a5c'; g.fillRect(x, y, a, b);
      const cx = x + a / 2, cy = y + b / 2, R = Math.min(a, b) * 0.4;
      for (const [k, rr, c] of [[8, 1, '#a97b2c'], [8, 0.72, '#dcb25a'], [6, 0.42, '#f3d891']]) for (let p = 0; p < k; p++) { const t = ((p + (rr < 0.9 ? 0.5 : 0)) / k) * TAU; g.fillStyle = c; g.beginPath(); g.ellipse(cx + Math.cos(t) * R * rr * 0.55, cy + Math.sin(t) * R * rr * 0.55, R * rr * 0.45, R * rr * 0.2, t, 0, TAU); g.fill(); }
      g.fillStyle = '#8a5f1c'; circle(g, cx, cy, R * 0.14, 'fill');
    }
  } },
  { id: 'rosette', group: 'design', name: 'Rosette', draw(g, w, h) {
    const m = Math.min(w, h); fill(g, w, h, '#0a0a10'); g.save(); g.translate(w / 2, h / 2); g.strokeStyle = '#cdbb95';
    const glass = (x, y, r, hue) => { const l = g.createRadialGradient(x, y, 0, x, y, r); l.addColorStop(0, `hsl(${hue} 95% 66%)`); l.addColorStop(1, `hsl(${hue} 90% 28%)`); g.fillStyle = l; };
    const ring = (k, rad, r, hues, lw, off = 0) => { for (let i = 0; i < k; i++) { const a = ((i + off) / k) * TAU - Math.PI / 2, x = Math.cos(a) * rad, y = Math.sin(a) * rad; glass(x, y, r, hues[i % hues.length]); circle(g, x, y, r, 'fill'); g.lineWidth = lw; circle(g, x, y, r); } };
    const petals = (k, r0, r1, wd, hues, lw, off = 0) => { for (let i = 0; i < k; i++) { g.save(); g.rotate(((i + off) / k) * TAU); g.beginPath(); g.moveTo(0, -r0); g.bezierCurveTo(wd, -mix(r0, r1, 0.35), wd, -mix(r0, r1, 0.85), 0, -r1); g.bezierCurveTo(-wd, -mix(r0, r1, 0.85), -wd, -mix(r0, r1, 0.35), 0, -r0); const l = g.createLinearGradient(0, -r0, 0, -r1), H = hues[i % hues.length]; l.addColorStop(0, `hsl(${H} 90% 30%)`); l.addColorStop(1, `hsl(${H} 95% 58%)`); g.fillStyle = l; g.fill(); g.lineWidth = lw; g.stroke(); g.restore(); } };
    ring(24, m * 0.445, m * 0.042, [215, 350], m * 0.005); ring(24, m * 0.385, m * 0.019, [45], m * 0.003, 0.5);
    petals(24, m * 0.23, m * 0.4, m * 0.034, [350, 215, 275, 215], m * 0.005); petals(12, m * 0.09, m * 0.245, m * 0.045, [205, 30], m * 0.005, 0.5); ring(12, m * 0.225, m * 0.02, [130], m * 0.003);
    petals(8, m * 0.03, m * 0.115, m * 0.03, [350], m * 0.004); ring(1, 0, m * 0.034, [48], m * 0.005);
    g.lineWidth = m * 0.009; circle(g, 0, 0, m * 0.492); g.restore();
  } },
  { id: 'ornament', group: 'design', name: 'Sternornament', draw(g, w, h) {
    const n = 7, c = w / n, u = c * 0.03; fill(g, w, h, '#0e3b43');
    const star = (x, y, r, col) => { for (const a of [0, Math.PI / 4]) { g.save(); g.translate(x, y); g.rotate(a); g.fillStyle = col; g.fillRect(-r, -r, 2 * r, 2 * r); g.restore(); } };
    for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) {
      const x = i * c, y = (j * h) / n; star(x, y, c * 0.3536, '#e7c878'); star(x, y, c * 0.3536 - u, '#14606b'); star(x, y, c * 0.23, '#e7c878'); star(x, y, c * 0.23 - u, '#0c2d38'); star(x, y, c * 0.1, '#d9643a');
      const X = x + c / 2, Y = y + h / n / 2; star(X, Y, c * 0.15, '#e7c878'); star(X, Y, c * 0.15 - u, '#b8472a'); star(X, Y, c * 0.055, '#f4e3b4');
    }
  } },
  { id: 'waves', group: 'design', name: 'Wellen', draw(g, w, h) {
    const n = 26, l0 = g.createLinearGradient(0, 0, 0, h); l0.addColorStop(0, '#081a33'); l0.addColorStop(1, '#0a2f4f'); fill(g, w, h, l0);
    for (let k = 0; k < n; k++) {
      const t = k / (n - 1), y0 = mix(-0.02, 1.0, t) * h; g.beginPath(); g.moveTo(0, h);
      for (let i = 0; i <= 200; i++) { const x = i / 200; g.lineTo(x * w, y0 + h * (0.028 * Math.sin(x * 7 + k * 0.7) + 0.017 * Math.sin(x * 15 - k * 1.1) + 0.02 * Math.sin(x * 3.1 + k * 0.35))); }
      g.lineTo(w, h); g.closePath(); g.fillStyle = `hsl(${mix(214, 172, t)} ${mix(70, 58, t)}% ${mix(16, 60, t)}%)`; g.fill(); g.strokeStyle = 'rgba(255,255,255,.28)'; g.lineWidth = h / 900; g.stroke();
    }
  } },
  { id: 'bokeh', group: 'design', name: 'Lichtpunkte', draw(g, w, h) {
    const r = rng(77), m = Math.min(w, h), l = g.createLinearGradient(0, 0, w, h); l.addColorStop(0, '#1a0b1f'); l.addColorStop(1, '#0a1030'); fill(g, w, h, l); g.globalCompositeOperation = 'lighter';
    for (let i = 0; i < 190; i++) { const x = r() * w, y = r() * h, s = m * (0.012 + 0.06 * r() ** 2), H = [28, 40, 340, 210][Math.floor(r() * 4)], a = 0.1 + 0.3 * r(), q = g.createRadialGradient(x, y, s * 0.2, x, y, s); q.addColorStop(0, `hsla(${H} 95% 60% / ${a * 0.65})`); q.addColorStop(0.88, `hsla(${H} 95% 62% / ${a})`); q.addColorStop(1, `hsla(${H} 95% 62% / 0)`); g.fillStyle = q; circle(g, x, y, s, 'fill'); }
    g.globalCompositeOperation = 'source-over';
  } },
  { id: 'leaves', group: 'design', name: 'Blätterdach', draw(g, w, h) {
    const r = rng(15), m = Math.min(w, h), s0 = g.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, m * 0.7); s0.addColorStop(0, '#fdf9d8'); s0.addColorStop(0.4, '#cfe6a0'); s0.addColorStop(1, '#4f8a3a'); fill(g, w, h, s0);
    for (let i = 0; i < 3400; i++) {
      const x = r(), y = r(), d = Math.hypot(x - 0.5, y - 0.5); if (r() > smooth(0.04, 0.42, d) + 0.06) continue;
      const s = m * (0.018 + 0.026 * r()), t = i / 3400, H = 78 + r() * 48, L = mix(50, 21, t) + r() * 13; g.save(); g.translate(x * w, y * h); g.rotate(r() * TAU);
      g.fillStyle = `hsla(${H} 58% ${L}% / .93)`; g.beginPath(); g.moveTo(-s, 0); g.quadraticCurveTo(-s * 0.1, -s * 0.72, s, 0); g.quadraticCurveTo(-s * 0.1, s * 0.72, -s, 0); g.fill();
      g.strokeStyle = `hsla(${H} 50% ${L + 15}% / .7)`; g.lineWidth = s * 0.045; line(g, -s, 0, s * 0.85, 0); g.restore();
    }
  } },
  { id: 'parquet', group: 'design', name: 'Fischgrät', draw(g, w, h) {
    // Bretter 1 × 4, je Reihe um eine Brettbreite versetzt
    const r = rng(4), a = w / 28, L = 4; fill(g, w, h, '#1f120a');
    const plank = (x, y, hor) => { const W = hor ? L * a : a, H = hor ? a : L * a, l = 30 + r() * 15; g.fillStyle = `hsl(${24 + r() * 8} ${44 + r() * 12}% ${l}%)`; g.fillRect(x + a * 0.025, y + a * 0.025, W - a * 0.05, H - a * 0.05);
      g.strokeStyle = `hsla(22 50% ${l - 11}% / .45)`; g.lineWidth = a * 0.022; for (let k = 0; k < 6; k++) { const o = a * (0.1 + 0.8 * r()), b = a * 0.12 * (r() - 0.5); g.beginPath(); if (hor) { g.moveTo(x + a * 0.05, y + o); g.quadraticCurveTo(x + W / 2, y + o + b, x + W - a * 0.05, y + o); } else { g.moveTo(x + o, y + a * 0.05); g.quadraticCurveTo(x + o + b, y + H / 2, x + o, y + H - a * 0.05); } g.stroke(); } };
    const cols = 28, rows = Math.ceil(h / a), P = 2 * L;
    for (let j = 0; j < rows; j++) for (let x = (j % P) - P; x < cols; x += P) plank(x * a, j * a, true);
    for (let i = 0; i < cols; i++) for (let y = ((i + 1) % P) - P; y < rows; y += P) plank(i * a, y * a, false);
  } },
];

const BY_ID = new Map(STILLS.map((s) => [s.id, s]));
export const stillById = (id) => BY_ID.get(id) || null;
/** Kennung aus src 'still:<id>', sonst null. */
export const stillIdOf = (src) => (typeof src === 'string' && src.startsWith(STILL_PREFIX) ? src.slice(STILL_PREFIX.length) : null);
/** Liegt das Bild im Signal des Projektors statt auf dem Modell? */
export const isBeamerStill = (id) => BY_ID.get(id)?.group === 'beamer';
export const isImageFile = (f) => IMAGE_EXT.includes(String(f).split('.').pop().toLowerCase());
