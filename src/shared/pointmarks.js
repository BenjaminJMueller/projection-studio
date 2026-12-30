// Kalibrierpunkte auf dem Projektor-Ausgang: gleiche Farben wie im 3D-Modell (view3d._marker).
// Reine Zeichenfunktionen für einen Canvas-2D-Kontext, ohne DOM, damit sie testbar bleiben.

export const MARK_COLORS = {
  accent: '#0a84ff',
  bad: '#ff5a52',
  warn: '#f0a531',
  fill: 'rgba(36,36,40,.92)',
  fillOff: 'rgba(60,60,64,.75)',
  ring: 'rgba(255,255,255,.9)',
};

/** Zustand eines Punkts wie im 3D-Modell: off, active, bad (≥ 8 px), warn (≥ 3 px) oder ok. */
export function pointState(pt, error, isActive) {
  if (!pt.enabled) return 'off';
  if (isActive) return 'active';
  if (error != null && error >= 8) return 'bad';
  if (error != null && error >= 3) return 'warn';
  return 'ok';
}

/**
 * Sollen Rahmen und Punkte gezeichnet werden? Beim Kalibrieren und in der Feinkorrektur immer,
 * auch wenn als Testbild „Video“ oder ein Standbild gewählt ist (sonst bleiben die Punkte nach dem Laden eines Videos
 * unsichtbar). Sonst nicht während der Videowiedergabe.
 */
export function overlayVisible(mode, markers, warpEdit) {
  return (mode !== 'video' && mode !== 'still') || !!markers || !!warpEdit;
}

/**
 * Einen Punkt zeichnen: kleines Fadenkreuz genau auf dem Bildpunkt, Ring darum und daneben ein
 * Nummernschild wie im 3D-Modell. Der aktive Punkt ist blau und bekommt ein Fadenkreuz über das
 * ganze Bild (w, h). px = Gerätepixel je CSS-Pixel. dim: Punkt eines anderen Projektors.
 */
export function drawPointMarker(g, u, v, { id, state, px = 1, w = 0, h = 0, dim = false }) {
  const C = MARK_COLORS;
  const active = state === 'active';
  const ring = active ? C.accent : state === 'bad' ? C.bad : state === 'warn' ? C.warn : state === 'off' ? 'rgba(160,160,166,.8)' : C.ring;
  g.save();
  g.globalAlpha = dim ? 0.5 : 1;
  g.lineCap = 'round';
  if (active && w && h) {
    g.strokeStyle = 'rgba(10,132,255,.85)';
    g.lineWidth = 2 * px;
    g.beginPath(); g.moveTo(0, v); g.lineTo(w, v); g.moveTo(u, 0); g.lineTo(u, h); g.stroke();
  }
  // dunkler Rand unter allen Linien: bleibt auf hellem Video und weißem Testbild sichtbar
  const r = (active ? 13 : 10) * px, c = 4 * px;
  const shape = () => {
    g.beginPath(); g.arc(u, v, r, 0, Math.PI * 2);
    g.moveTo(u - c, v); g.lineTo(u + c, v); g.moveTo(u, v - c); g.lineTo(u, v + c);
  };
  g.strokeStyle = 'rgba(0,0,0,.6)';
  g.lineWidth = (active ? 5 : 4) * px;
  shape(); g.stroke();
  g.strokeStyle = ring;
  g.lineWidth = (active ? 3 : 2) * px;
  shape(); g.stroke();
  // Nummernschild oben rechts
  const label = String(id);
  const br = (label.length > 1 ? 12 : 11) * px * (active ? 1.15 : 1);
  const bx = u + r + br * 0.55, by = v - r - br * 0.55;
  g.beginPath(); g.arc(bx, by, br, 0, Math.PI * 2);
  g.fillStyle = active ? C.accent : state === 'off' ? C.fillOff : C.fill;
  g.fill();
  g.lineWidth = (state === 'bad' || state === 'warn' ? 2.5 : 1.5) * px;
  g.strokeStyle = active ? '#ffffff' : ring;
  g.stroke();
  g.fillStyle = state === 'off' ? 'rgba(255,255,255,.6)' : '#ffffff';
  g.font = `600 ${Math.round(br * (label.length > 1 ? 0.95 : 1.1))}px -apple-system, "Segoe UI", sans-serif`;
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(label, bx, by + 0.5 * px);
  g.restore();
}

/**
 * Vorhandener Punkt unter der Maus (Bildschirmkoordinaten in CSS-Pixeln)? Liefert die id des
 * nächsten Punkts innerhalb von radius, sonst null. screenPts: [{ id, x, y }].
 */
export function nearestPoint(screenPts, mx, my, radius) {
  let best = null, bd = radius;
  for (const q of screenPts) {
    const d = Math.hypot(q.x - mx, q.y - my);
    if (d <= bd) { bd = d; best = q.id; }
  }
  return best;
}
