// Eigene Masken pro Projektor, in Projektorpixeln.
//  * Vieleck: { id, name, mode: 'hide' | 'show', feather: px, points: [[u,v],...], closed: bool, enabled: bool }
//  * Gemalt (eine je Projektor): { id: 'paint', kind: 'paint', mode: 'hide', feather, enabled,
//      strokes: [{ r: Pinselradius px, erase: bool, a: Deckkraft 0..1 (fehlt = 1), pts: [[u,v],...] }], points: [], closed: true }
//  * strength (0..1, fehlt = 1): wie stark eine ausblendende Maske abdunkelt
//    Pinselstriche blenden aus, Radiererstriche nehmen das wieder zurück.

export const PAINT_ID = 'paint';

/** Wirkt die Maske? (gemalt: mindestens ein Pinselstrich; Vieleck: geschlossen mit 3 Ecken) */
export function maskActive(m) {
  if (!m || m.enabled === false) return false;
  if (m.kind === 'paint') return !!m.strokes?.some((s) => !s.erase && s.pts?.length);
  return !!m.closed && m.points?.length >= 3;
}

/** Gemalte Maske eines Projektors, auf Wunsch neu angelegt. */
export function paintMask(p, create = false) {
  let m = p.masks?.find((x) => x.kind === 'paint');
  if (!m && create) {
    m = { id: PAINT_ID, name: 'Gemalt', kind: 'paint', mode: 'hide', feather: 30, strength: 1, strokes: [], points: [], closed: true, enabled: true };
    (p.masks ||= []).push(m);
  }
  return m || null;
}

/** Pinselstriche auf einen Kontext (Transform gesetzt). Radierer schneidet aus, daher eigene Ebene verwenden. */
export function drawStrokes(g, strokes, color = '#fff') {
  g.lineCap = 'round';
  g.lineJoin = 'round';
  for (const s of strokes || []) {
    if (!s.pts?.length) continue;
    g.globalCompositeOperation = s.erase ? 'destination-out' : 'source-over';
    // Deckkraft des Pinsels: Striche übereinander decken immer mehr ab
    g.globalAlpha = Math.max(0, Math.min(1, s.a ?? 1));
    g.strokeStyle = g.fillStyle = color;
    if (s.pts.length === 1) {
      g.beginPath(); g.arc(s.pts[0][0], s.pts[0][1], s.r, 0, Math.PI * 2); g.fill();
      continue;
    }
    g.lineWidth = s.r * 2;
    g.beginPath();
    s.pts.forEach(([u, v], i) => (i ? g.lineTo(u, v) : g.moveTo(u, v)));
    g.stroke();
  }
  g.globalCompositeOperation = 'source-over';
  g.globalAlpha = 1;
}

/** Ebene (Größe w × h, Transform sx/sy) mit der gemalten Fläche in einer Farbe, sonst durchsichtig. */
function paintLayer(m, w, h, transform, color) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d');
  g.setTransform(transform);
  drawStrokes(g, m.strokes, color);
  return c;
}

function polyPath(g, pts) {
  g.beginPath();
  pts.forEach(([u, v], i) => (i ? g.lineTo(u, v) : g.moveTo(u, v)));
  g.closePath();
}

/** Masken-Umrisse für den Editor (in Projektorpixeln, Transform muss gesetzt sein). */
export function drawMaskShapes(g, masks, { activeMask, px = 1, editing = false } = {}) {
  for (const m of masks) {
    if (m.kind === 'paint') {
      if (m.enabled === false || !m.strokes?.length) continue;
      // ausgeblendete Fläche rot getönt, mit weicher Kante wie am Ausgang
      const t = g.getTransform();
      const layer = paintLayer(m, g.canvas.width, g.canvas.height, t, 'rgb(255,69,58)');
      g.save();
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.globalAlpha = 0.2 + 0.3 * Math.max(0, Math.min(1, m.strength ?? 1));
      g.filter = m.feather > 0 ? `blur(${(m.feather * t.a) / 2}px)` : 'none';
      g.drawImage(layer, 0, 0);
      g.restore();
      continue;
    }
    if (!m.points.length) continue;
    const active = m.id === activeMask;
    if (m.closed && m.enabled !== false) {
      g.fillStyle = m.mode === 'hide' ? 'rgba(255,90,95,0.18)' : 'rgba(52,199,89,0.12)';
      polyPath(g, m.points);
      g.fill();
    }
    g.strokeStyle = active ? '#4da3ff' : m.mode === 'hide' ? 'rgba(255,90,95,.8)' : 'rgba(52,199,89,.8)';
    g.lineWidth = (active ? 2 : 1) * px;
    g.setLineDash(m.closed ? [] : [6 * px, 4 * px]);
    g.beginPath();
    m.points.forEach(([u, v], i) => (i ? g.lineTo(u, v) : g.moveTo(u, v)));
    if (m.closed) g.closePath();
    g.stroke();
    g.setLineDash([]);
    // Feather-Zone andeuten
    if (active && m.closed && m.feather > 0) {
      g.strokeStyle = 'rgba(77,163,255,.25)';
      g.lineWidth = m.feather;
      polyPath(g, m.points);
      g.stroke();
    }
    if (editing && active) {
      for (const [u, v] of m.points) {
        g.fillStyle = '#4da3ff';
        g.fillRect(u - 4 * px, v - 4 * px, 8 * px, 8 * px);
      }
    }
  }
}

/**
 * Masken als Graustufenbild rendern (weiß = sichtbar, schwarz = aus).
 * Weiche Kante über Gauß-Unschärfe (GPU-beschleunigt im Canvas).
 */
export function renderMaskCanvas(masks, W, H, scale = 1, canvas) {
  const c = canvas || document.createElement('canvas');
  c.width = Math.round(W * scale);
  c.height = Math.round(H * scale);
  const g = c.getContext('2d');
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.fillStyle = '#fff';
  g.fillRect(0, 0, c.width, c.height);
  const active = masks.filter(maskActive);
  const shows = active.filter((m) => m.mode === 'show');
  // gemalte Fläche als eigene Ebene in Zielgröße (Radierer schneidet nur dort aus)
  const layerFor = (m, color) => paintLayer(m, c.width, c.height, new DOMMatrix([scale, 0, 0, scale, 0, 0]), color);
  const hides = active.filter((m) => m.mode === 'hide');
  g.setTransform(scale, 0, 0, scale, 0, 0);
  if (shows.length) {
    // Nur innerhalb der "show"-Formen sichtbar
    const s = document.createElement('canvas');
    s.width = c.width; s.height = c.height;
    const sg = s.getContext('2d');
    sg.fillStyle = '#000';
    sg.fillRect(0, 0, s.width, s.height);
    sg.setTransform(scale, 0, 0, scale, 0, 0);
    for (const m of shows) {
      sg.filter = m.feather > 0 ? `blur(${(m.feather * scale) / 2}px)` : 'none';
      if (m.kind === 'paint') { sg.save(); sg.setTransform(1, 0, 0, 1, 0, 0); sg.drawImage(layerFor(m, '#fff'), 0, 0); sg.restore(); continue; }
      sg.fillStyle = '#fff';
      polyPath(sg, m.points);
      sg.fill();
    }
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalCompositeOperation = 'multiply';
    g.drawImage(s, 0, 0);
    g.globalCompositeOperation = 'source-over';
    g.setTransform(scale, 0, 0, scale, 0, 0);
  }
  for (const m of hides) {
    g.filter = m.feather > 0 ? `blur(${(m.feather * scale) / 2}px)` : 'none';
    // Stärke: 100 % = schwarz, weniger = nur abgedunkelt
    g.globalAlpha = Math.max(0, Math.min(1, m.strength ?? 1));
    if (m.kind === 'paint') {
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.drawImage(layerFor(m, '#000'), 0, 0);
      g.setTransform(scale, 0, 0, scale, 0, 0);
      continue;
    }
    g.fillStyle = '#000';
    polyPath(g, m.points);
    g.fill();
  }
  g.filter = 'none';
  g.globalAlpha = 1;
  g.setTransform(1, 0, 0, 1, 0, 0);
  return c;
}
