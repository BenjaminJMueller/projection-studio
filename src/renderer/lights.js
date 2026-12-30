// Licht passend zum Bild: liest das laufende Video, mittelt die Farbe je Leuchte (oder je Pixel entlang
// einer Tube) und sendet sie per Art-Net/sACN, z. B. über einen ENTTEC ODE an das Ape Labs Connect.
// Rechnung in core/dmx.js, hier Ablauf, Takt und Oberfläche.
//
// Kosten: ein zusätzlicher Video-Decoder (nur solange „Licht senden“ an ist), 30 × pro Sekunde ein
// kleines Messbild (160 px breit) und 18 Byte bis 2 KB pro Paket. Gesendet wird nur bei Änderung,
// sonst einmal pro Sekunde zum Halten. Das Videobild wird auf der GPU verkleinert (Canvas ohne
// willReadFrequently), zurückgelesen werden nur die kleinen Messbilder, nie das ganze Videobild.
import { PlaylistPlayer } from '../shared/playlistPlayer.js';
import { StillCache } from '../shared/stillcache.js';
import { playlistOf, clockAt, blackLevel, fadeOf } from '../shared/playback.js';
import { isPattern } from '../shared/patterns.js';
import { PatternCanvas } from '../shared/patterngpu.js';
import {
  PROFILES, DEFAULT_LIGHTS, profileOf, isPixel, pixelCount, footprint, processColor, buildUniverses, overlaps, nextAddress,
  integralImage, sampleFixtures, samplesOf, smoothFactor, ringLines, edgeRects, TEST_COLORS,
} from '../core/dmx.js';

const FPS = 30;
const SAMPLE_W = 160;
const UI_COLORS = ['#0a84ff', '#ff9f0a', '#30d158', '#bf5af2', '#ff375f', '#64d2ff', '#ffd60a', '#ac8e68'];

export function createLights(h) {
  const { el, ic, icon, tr, nf, api, S, markDirty, refresh, toast, r, group, gtitle, infoBtn, switchCtl, rangeCtl, select, input, more, pushUndo, undoToast } = h;
  const L = () => (S.project.lights ||= DEFAULT_LIGHTS());

  // ------------------------------------------------------------ Messung und Senden
  const player = new PlaylistPlayer(() => { const v = document.createElement('video'); v.muted = true; v.playsInline = true; v.preload = 'auto'; return v; },
    () => {}, new StillCache({ max: 512 }));
  /** Gezeigtes Bild: Standbild oder Videoelement, mit Größe. */
  const source = () => (player.still ? { img: player.still.image, w: player.still.image.width, h: player.still.image.height } : { img: player.el, w: player.el.videoWidth, h: player.el.videoHeight });
  const cv = document.createElement('canvas');
  const cx = cv.getContext('2d', { willReadFrequently: true });
  // Zwischenstufe auf der GPU: doppelt so groß wie das Messbild, damit der Browser sie beschleunigt
  // (sehr kleine Canvas legt er in den Hauptspeicher, dann würde jedes volle Videobild zurückgelesen)
  const gv = document.createElement('canvas');
  const gx = gv.getContext('2d');
  let sat = null;
  let timer = 0, lastSync = 0, lastTick = 0, lastSend = 0, lastBytes = null, sending = false;
  let smooth = {}; // id -> [[r,g,b] je Pixel], geglättet, nach processColor
  let status = { error: '', frame: false };
  let running = false;

  // Läuft gerade ein generatives Muster, rechnet ein kleines eigenes Canvas dessen Bild
  let entry = null, pattern = false, patternCanvas = null;
  function pickSource() {
    const items = playlistOf(S.project.playback);
    const c = items.length ? clockAt(items, S.play, Date.now(), fadeOf(S.project.playback)) : null;
    entry = c && { ...c, item: items[c.index] };
    pattern = isPattern(entry?.item);
  }
  const layerReady = (l) => isPattern(l.item) || !!l.still || (l.el?.readyState >= 2 && l.el.videoWidth > 0);
  const layerImage = (l) => (isPattern(l.item) ? (patternCanvas ||= new PatternCanvas(SAMPLE_W * 2)).render(l.item, l.local, l.looping) : l.still ? l.still.image : l.el);
  /** Aktuelles Bild (im Übergang beide) so gedreht, wie es auf dem Modell liegt, in ein Canvas zeichnen. */
  function drawFrame(ctx, w, h, level = 1) {
    const rot = ((S.project.playback.rotate || 0) % 360 + 360) % 360;
    const layers = player.layers(S.project.playback, S.play).filter(layerReady);
    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.rotate((rot * Math.PI) / 180);
    const sw = rot % 180 ? h : w, sh = rot % 180 ? w : h;
    if (layers.length > 1 || layers.some((l) => l.w < 1) || level < 1) {
      // Übergang oder gedimmt: Anteile auf Schwarz addieren
      ctx.fillStyle = '#000';
      ctx.fillRect(-sw / 2, -sh / 2, sw, sh);
      ctx.globalCompositeOperation = 'lighter';
    }
    for (const l of layers) { ctx.globalAlpha = l.w * level; ctx.drawImage(layerImage(l), -sw / 2, -sh / 2, sw, sh); }
    ctx.restore();
  }
  /** Seitenverhältnis (Breite/Höhe) des Bilds, wie es auf dem Modell liegt. */
  function frameAspect() {
    if (pattern) return 1;
    const v = source();
    const it = playlistOf(S.project.playback)[0];
    const w = v.w || it?.width || 16, h = v.h || it?.height || 9;
    const rot = ((S.project.playback.rotate || 0) % 180 + 180) % 180;
    return rot ? h / w : w / h;
  }
  const hasFrame = () => player.layers(S.project.playback, S.play).some(layerReady);

  function measure() {
    const lt = L();
    const fixtures = lt.fixtures.filter((f) => f.enabled !== false);
    let raw = null;
    pickSource();
    if (hasFrame() && !lt.test) {
      const a = frameAspect();
      const w = a >= 1 ? SAMPLE_W : Math.max(8, Math.round(SAMPLE_W * a));
      const hh = a >= 1 ? Math.max(8, Math.round(SAMPLE_W / a)) : SAMPLE_W;
      if (cv.width !== w || cv.height !== hh) { cv.width = w; cv.height = hh; gv.width = w * 2; gv.height = hh * 2; }
      gx.imageSmoothingEnabled = true;
      gx.imageSmoothingQuality = 'medium';
      drawFrame(gx, gv.width, gv.height, (S.project.playback.master ?? 1) * blackLevel(S.black));
      cx.imageSmoothingEnabled = true;
      cx.drawImage(gv, 0, 0, w, hh);
      const img = cx.getImageData(0, 0, w, hh);
      sat = integralImage(img.data, w, hh, sat);
      raw = sampleFixtures(sat, w, hh, fixtures);
      status.frame = true;
    } else status.frame = false;
    const now = performance.now();
    const k = smoothFactor(lt.smoothing, Math.min(0.5, (now - (lastTick || now)) / 1000) || 1 / FPS);
    lastTick = now;
    const next = {};
    for (const fx of fixtures) {
      const n = pixelCount(fx);
      const target = raw ? raw[fx.id].map((c) => processColor(c, lt)) : Array.from({ length: n }, () => [0, 0, 0]);
      const prev = smooth[fx.id];
      next[fx.id] = prev && prev.length === n ? target.map((t, i) => prev[i].map((p, j) => p + (t[j] - p) * k)) : target;
    }
    smooth = next;
  }

  async function send(universes) {
    if (sending) return; // nicht stauen, wenn das Netz hängt
    sending = true;
    try {
      const err = await api.dmxSend?.({ protocol: L().protocol, host: L().host, universes: [...universes] });
      if ((err || '') !== status.error) { status.error = err || ''; renderStatus(); }
    } catch (e) { status.error = e.message; } finally { sending = false; }
  }

  function tick() {
    const lt = L();
    const now = performance.now();
    if (now - lastSync > 250) { lastSync = now; player.sync(S.project.playback, S.play); }
    measure();
    const unis = buildUniverses(lt, smooth);
    // nur bei Änderung senden, sonst einmal pro Sekunde (Art-Net/sACN erwarten regelmäßige Pakete)
    const bytes = [...unis].map(([u, d]) => `${u}:${d.join(',')}`).join('|');
    if (bytes !== lastBytes || now - lastSend > 1000) { lastBytes = bytes; lastSend = now; send(unis); }
    swatches();
    if (W.open) drawStage();
  }

  /** Läuft das Senden so, wie es das Projekt verlangt? Wird regelmäßig und nach Änderungen aufgerufen. */
  function sync() {
    const want = !!L().enabled;
    if (want === running) return;
    running = want;
    api.dmxActive?.(want);
    if (want) {
      lastBytes = null; lastTick = 0; smooth = {};
      timer = setInterval(tick, 1000 / FPS);
      tick();
    } else {
      clearInterval(timer); timer = 0;
      // dunkel schalten, dann nichts mehr senden
      const zero = new Map([...buildUniverses({ ...L(), test: 'off' }, {})].map(([u]) => [u, new Uint8Array(512)]));
      send(zero);
      if (!W.open) player.stop();
    }
  }
  setInterval(sync, 500);

  // Leuchtfarbe für die Anzeige (Mittel aller Pixel, mit Dimmer, Gamma zurückgerechnet)
  function displayColor(fx) {
    const lt = L();
    const cols = TEST_COLORS[lt.test] ? [TEST_COLORS[lt.test]] : smooth[fx.id];
    if (!cols?.length || !running) return null;
    const lv = (lt.master ?? 1) * (lt.groupDim?.[fx.group || ''] ?? 1) * (fx.dim ?? 1);
    const g = 1 / (lt.gamma || 2.2);
    return cols.map(([r0, g0, b0]) => `rgb(${[r0, g0, b0].map((c) => Math.round(255 * (c * lv) ** g)).join(',')})`);
  }
  function swatches() {
    for (const n of document.querySelectorAll('[data-fx-swatch]')) {
      const fx = L().fixtures.find((f) => f.id === n.dataset.fxSwatch);
      const c = fx && displayColor(fx);
      const bg = !c ? '' : c.length === 1 ? c[0] : `linear-gradient(90deg, ${c.join(',')})`;
      if (n.style.background !== bg) n.style.background = bg;
    }
  }

  // ------------------------------------------------------------ Leuchten bearbeiten
  const W = { open: false, sel: null, addType: 'tubepix-16', addCount: 6, addLayout: 'ring', addGroup: 'Säule', drag: null };
  const root = () => document.getElementById('lightsSheet');
  const fxById = (id) => L().fixtures.find((f) => f.id === id);
  const uiColor = (fx) => UI_COLORS[(L().fixtures.indexOf(fx) + UI_COLORS.length) % UI_COLORS.length];

  function open() {
    W.open = true;
    root().classList.remove('hidden');
    if (!W.sel && L().fixtures[0]) W.sel = L().fixtures[0].id;
    if (L().fixtures.length) suggestNext();
    player.sync(S.project.playback, S.play);
    render();
    // Vorschau aktualisieren, auch wenn noch nicht gesendet wird
    clearInterval(W.preview);
    W.preview = setInterval(() => { if (!running) { player.sync(S.project.playback, S.play); drawStage(); } }, 100);
  }
  function close() {
    W.open = false;
    clearInterval(W.preview);
    root().classList.add('hidden');
    if (!running) player.stop();
    refresh();
  }

  function suggestNext() {
    const types = new Set(L().fixtures.map((f) => f.type));
    if (!types.has('apelabs-7') && [...types].some((t) => t.startsWith('tubepix'))) Object.assign(W, { addType: 'apelabs-7', addCount: 12, addLayout: 'edge', addGroup: 'Fassade' });
  }

  function addFixtures() {
    const lt = L();
    const n = Math.max(1, Math.min(64, Math.round(W.addCount) || 1));
    const prof = PROFILES[W.addType];
    pushUndo();
    const lines = ringLines(n), rects = edgeRects(n, n > 8 ? 0.1 : 0.14);
    const first = lt.fixtures.length;
    const baseName = prof.pixels ? 'Tube' : W.addType.startsWith('apelabs') ? 'Spot' : 'Leuchte';
    let addr = nextAddress(lt);
    let over = false;
    for (let i = 0; i < n; i++) {
      const fx = { id: `L${lt.nextId++}`, name: `${baseName} ${lt.fixtures.filter((f) => f.name?.startsWith(baseName)).length + 1}`, type: W.addType, group: W.addGroup.trim(), address: addr, dim: 1, enabled: true };
      if (prof.pixels) {
        fx.width = 0.03;
        fx.line = W.addLayout === 'ring' ? lines[i] : W.addLayout === 'edge' ? edgeLine(rects[i]) : { x1: 0.5, y1: 0.4, x2: 0.5, y2: 0.1 };
      } else {
        fx.rect = W.addLayout === 'edge' ? rects[i] : W.addLayout === 'ring' ? ringRect(lines[i]) : { x: 0.42, y: 0.42, w: 0.16, h: 0.16 };
      }
      addr += footprint(fx);
      if (addr - 1 > 512) over = true;
      lt.fixtures.push(fx);
    }
    W.sel = lt.fixtures[first].id;
    if (over) toast('Die Adressen reichen über 512 hinaus. Weitere Leuchten brauchen ein zweites Universum.');
    suggestNext();
    markDirty();
    render();
    refresh();
  }
  const edgeLine = (rc) => ({ x1: rc.x, y1: rc.y + rc.h / 2, x2: rc.x + rc.w, y2: rc.y + rc.h / 2 });
  const ringRect = (ln) => ({ x: ln.x2 - 0.06, y: ln.y2 - 0.06, w: 0.12, h: 0.12 });

  function removeFixture(id) {
    const lt = L();
    const i = lt.fixtures.findIndex((f) => f.id === id);
    if (i < 0) return;
    pushUndo();
    const [gone] = lt.fixtures.splice(i, 1);
    W.sel = lt.fixtures[Math.min(i, lt.fixtures.length - 1)]?.id || null;
    markDirty(); render(); refresh();
    undoToast(`${gone.name} entfernt`);
  }
  /** Adressen aller Leuchten der Reihe nach neu vergeben (ab 1, ohne Lücken). */
  function renumber() {
    pushUndo();
    let a = 1;
    for (const f of L().fixtures) { f.address = a; a += footprint(f); }
    markDirty(); render();
    undoToast('Adressen neu vergeben.');
  }

  // ---- Bühne: Videobild mit Bereichen
  let stage = null;
  function stageBox() {
    const c = stage;
    const W0 = c.clientWidth, H0 = c.clientHeight;
    const a = frameAspect();
    let w = W0, hh = W0 / a;
    if (hh > H0) { hh = H0; w = H0 * a; }
    return { x: (W0 - w) / 2, y: (H0 - hh) / 2, w, h: hh, W: W0, H: H0 };
  }
  function drawStage() {
    if (!stage?.isConnected) return;
    pickSource();
    const dpr = window.devicePixelRatio || 1;
    const W0 = stage.clientWidth, H0 = stage.clientHeight;
    if (stage.width !== Math.round(W0 * dpr) || stage.height !== Math.round(H0 * dpr)) { stage.width = Math.round(W0 * dpr); stage.height = Math.round(H0 * dpr); }
    const g = stage.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W0, H0);
    const b = stageBox();
    g.fillStyle = '#000';
    g.fillRect(b.x, b.y, b.w, b.h);
    if (hasFrame()) {
      g.save(); g.translate(b.x, b.y); drawFrame(g, b.w, b.h); g.restore();
      g.fillStyle = 'rgba(0,0,0,0.25)'; g.fillRect(b.x, b.y, b.w, b.h); // Bereiche besser sichtbar
    } else {
      g.fillStyle = 'rgba(255,255,255,0.45)';
      g.font = '13px -apple-system, "Segoe UI", system-ui, sans-serif';
      g.textAlign = 'center';
      g.fillText(tr(playlistOf(S.project.playback).length ? 'Video wird geladen …' : 'Kein Video. Unter „Wiedergabe“ ein Video hinzufügen.'), b.x + b.w / 2, b.y + b.h / 2);
    }
    const P = (x, y) => [b.x + x * b.w, b.y + y * b.h];
    const sel = fxById(W.sel);
    const list = L().fixtures.filter((f) => f !== sel).concat(sel ? [sel] : []);
    for (const fx of list) {
      const on = fx === sel;
      const col = uiColor(fx);
      const cols = displayColor(fx);
      g.lineWidth = on ? 2 : 1.25;
      g.strokeStyle = on ? col : 'rgba(255,255,255,0.75)';
      if (isPixel(fx)) {
        const l = fx.line;
        const ss = samplesOf(fx);
        ss.forEach((s, i) => {
          const [x0, y0] = P(s.x, s.y);
          const c = cols?.[i];
          if (c) { g.fillStyle = c; g.fillRect(x0, y0, s.w * b.w, s.h * b.h); }
          g.strokeStyle = on ? col : 'rgba(255,255,255,0.55)';
          g.lineWidth = on ? 1.25 : 0.75;
          g.strokeRect(x0, y0, s.w * b.w, s.h * b.h);
        });
        const [a1, b1] = P(l.x1, l.y1), [a2, b2] = P(l.x2, l.y2);
        g.lineWidth = on ? 2 : 1.25; g.strokeStyle = on ? col : 'rgba(255,255,255,0.75)';
        g.beginPath(); g.moveTo(a1, b1); g.lineTo(a2, b2); g.stroke();
        // Pixel 1 als gefüllter Punkt
        const [p1x, p1y] = fx.reverse ? [a2, b2] : [a1, b1];
        g.fillStyle = on ? col : '#fff';
        g.beginPath(); g.arc(p1x, p1y, on ? 5 : 3.5, 0, Math.PI * 2); g.fill();
        if (on) for (const [hx, hy] of [[a1, b1], [a2, b2]]) handle(g, hx, hy, col);
        label(g, fx, (a1 + a2) / 2, Math.min(b1, b2) - 8, on, col);
      } else {
        const rc = fx.rect;
        const [x0, y0] = P(rc.x, rc.y);
        if (cols?.[0]) { g.fillStyle = cols[0]; g.globalAlpha = 0.9; g.fillRect(x0, y0, rc.w * b.w, rc.h * b.h); g.globalAlpha = 1; }
        g.strokeRect(x0, y0, rc.w * b.w, rc.h * b.h);
        if (on) for (const [hx, hy] of corners(rc).map(([x, y]) => P(x, y))) handle(g, hx, hy, col);
        label(g, fx, x0 + (rc.w * b.w) / 2, y0 - 8, on, col);
      }
    }
  }
  function handle(g, x, y, col) {
    g.fillStyle = '#fff'; g.strokeStyle = col; g.lineWidth = 1.5;
    g.beginPath(); g.arc(x, y, 5, 0, Math.PI * 2); g.fill(); g.stroke();
  }
  function label(g, fx, x, y, on, col) {
    g.font = `${on ? 600 : 500} 11px -apple-system, "Segoe UI", system-ui, sans-serif`;
    g.textAlign = 'center';
    g.lineWidth = 3; g.strokeStyle = 'rgba(0,0,0,0.6)';
    g.strokeText(fx.name, x, y);
    g.fillStyle = on ? col : '#fff';
    g.fillText(fx.name, x, y);
  }
  const corners = (rc) => [[rc.x, rc.y], [rc.x + rc.w, rc.y], [rc.x, rc.y + rc.h], [rc.x + rc.w, rc.y + rc.h]];

  function toNorm(e) {
    const rc = stage.getBoundingClientRect();
    const b = stageBox();
    return { x: (e.clientX - rc.left - b.x) / b.w, y: (e.clientY - rc.top - b.y) / b.h, b };
  }
  function hit(p) {
    const tol = 8 / p.b.w, tolY = 8 / p.b.h;
    const near = (x, y) => Math.abs(p.x - x) < tol && Math.abs(p.y - y) < tolY;
    const sel = fxById(W.sel);
    if (sel) {
      if (isPixel(sel)) {
        if (near(sel.line.x1, sel.line.y1)) return { fx: sel, kind: 'p1' };
        if (near(sel.line.x2, sel.line.y2)) return { fx: sel, kind: 'p2' };
      } else {
        const k = corners(sel.rect).findIndex(([x, y]) => near(x, y));
        if (k >= 0) return { fx: sel, kind: `c${k}` };
      }
    }
    // Körper: ausgewählte zuerst, dann die oberste
    const order = [sel, ...[...L().fixtures].reverse().filter((f) => f !== sel)].filter(Boolean);
    for (const fx of order) {
      if (isPixel(fx)) {
        const l = fx.line, dx = l.x2 - l.x1, dy = l.y2 - l.y1;
        const t = Math.max(0, Math.min(1, ((p.x - l.x1) * dx + (p.y - l.y1) * dy) / (dx * dx + dy * dy || 1)));
        const d = Math.hypot((l.x1 + dx * t - p.x) * p.b.w, (l.y1 + dy * t - p.y) * p.b.h);
        if (d < Math.max(8, ((fx.width ?? 0.03) * p.b.w) / 2 + 2)) return { fx, kind: 'move' };
      } else {
        const rc = fx.rect;
        if (p.x >= rc.x && p.x <= rc.x + rc.w && p.y >= rc.y && p.y <= rc.y + rc.h) return { fx, kind: 'move' };
      }
    }
    return null;
  }
  const c01 = (v) => Math.max(0, Math.min(1, v));
  function onDown(e) {
    if (e.button !== 0) return;
    const p = toNorm(e);
    const h0 = hit(p);
    if (h0) {
      if (W.sel !== h0.fx.id) { W.sel = h0.fx.id; renderList(); }
      W.drag = { ...h0, start: p, orig: JSON.parse(JSON.stringify(isPixel(h0.fx) ? h0.fx.line : h0.fx.rect)) };
    } else {
      const sel = fxById(W.sel);
      if (!sel) return;
      // neuer Bereich für die gewählte Leuchte: ziehen
      W.drag = { fx: sel, kind: 'new', start: p, orig: null };
    }
    stage.setPointerCapture(e.pointerId);
    drawStage();
  }
  function onMove(e) {
    if (!W.drag) {
      const h0 = hit(toNorm(e));
      stage.style.cursor = !h0 ? (W.sel ? 'crosshair' : 'default') : h0.kind === 'move' ? 'move' : 'pointer';
      return;
    }
    const p = toNorm(e);
    const d = W.drag, fx = d.fx;
    if (!d.moved) { // Rückgängig-Schritt erst, wenn wirklich gezogen wird
      if (Math.hypot((p.x - d.start.x) * p.b.w, (p.y - d.start.y) * p.b.h) < 3) return;
      d.moved = true;
      pushUndo();
    }
    const dx = p.x - d.start.x, dy = p.y - d.start.y;
    if (d.kind === 'new') {
      if (Math.hypot(dx * p.b.w, dy * p.b.h) < 4) return;
      if (isPixel(fx)) fx.line = { x1: c01(d.start.x), y1: c01(d.start.y), x2: c01(p.x), y2: c01(p.y) };
      else fx.rect = { x: c01(Math.min(d.start.x, p.x)), y: c01(Math.min(d.start.y, p.y)), w: Math.abs(dx), h: Math.abs(dy) };
    } else if (d.kind === 'move') {
      if (isPixel(fx)) {
        const o = d.orig;
        const mx = Math.max(-Math.min(o.x1, o.x2), Math.min(1 - Math.max(o.x1, o.x2), dx));
        const my = Math.max(-Math.min(o.y1, o.y2), Math.min(1 - Math.max(o.y1, o.y2), dy));
        fx.line = { x1: o.x1 + mx, y1: o.y1 + my, x2: o.x2 + mx, y2: o.y2 + my };
      } else {
        const o = d.orig;
        fx.rect = { ...o, x: Math.max(0, Math.min(1 - o.w, o.x + dx)), y: Math.max(0, Math.min(1 - o.h, o.y + dy)) };
      }
    } else if (d.kind === 'p1') fx.line = { ...fx.line, x1: c01(p.x), y1: c01(p.y) };
    else if (d.kind === 'p2') fx.line = { ...fx.line, x2: c01(p.x), y2: c01(p.y) };
    else if (d.kind[0] === 'c') {
      const o = d.orig, k = Number(d.kind[1]);
      const ax = k % 2 ? o.x : o.x + o.w, ay = k < 2 ? o.y + o.h : o.y; // gegenüberliegende Ecke bleibt
      const px = c01(p.x), py = c01(p.y);
      fx.rect = { x: Math.min(ax, px), y: Math.min(ay, py), w: Math.abs(px - ax), h: Math.abs(py - ay) };
    }
    drawStage();
  }
  function onUp() {
    if (!W.drag) return;
    const fx = W.drag.fx;
    if (fx.rect && (fx.rect.w < 0.005 || fx.rect.h < 0.005)) fx.rect = W.drag.orig || { ...fx.rect, w: Math.max(0.02, fx.rect.w), h: Math.max(0.02, fx.rect.h) };
    W.drag = null;
    markDirty();
    drawStage();
  }

  /** Tasten im Leuchten-Fenster: Pfeile verschieben die gewählte Leuchte (1 px, mit ⇧ 10 px), Entf löscht sie. */
  let nudged = { id: null, at: 0 };
  function key(e) {
    const fx = fxById(W.sel);
    if (!fx || e.ctrlKey || e.metaKey) return false;
    if (e.key === 'Delete' || e.key === 'Backspace') { removeFixture(fx.id); return true; }
    const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!d || !stage) return false;
    const b = stageBox(), n = e.shiftKey ? 10 : 1, now = performance.now();
    if (nudged.id !== fx.id || now - nudged.at > 1000) pushUndo(); // schnelle Folge ist ein Schritt
    nudged = { id: fx.id, at: now };
    const lim = (v, lo, hi) => Math.max(-lo, Math.min(1 - hi, v));
    if (isPixel(fx)) {
      const l = fx.line, dx = lim((d[0] * n) / b.w, Math.min(l.x1, l.x2), Math.max(l.x1, l.x2)), dy = lim((d[1] * n) / b.h, Math.min(l.y1, l.y2), Math.max(l.y1, l.y2));
      fx.line = { x1: l.x1 + dx, y1: l.y1 + dy, x2: l.x2 + dx, y2: l.y2 + dy };
    } else {
      const q = fx.rect;
      fx.rect = { ...q, x: q.x + lim((d[0] * n) / b.w, q.x, q.x + q.w), y: q.y + lim((d[1] * n) / b.h, q.y, q.y + q.h) };
    }
    markDirty(); drawStage();
    return true;
  }

  // ---- Liste und Details
  function addrText(fx) {
    const a = Math.round(fx.address || 1);
    const u = fx.universe != null && fx.universe !== '' ? `U${fx.universe} · ` : '';
    return `${u}${a}–${a + footprint(fx) - 1}`;
  }
  function renderList() {
    const host = document.getElementById('lxList');
    if (!host) return;
    const bad = overlaps(L());
    host.replaceChildren(...L().fixtures.map((fx) => el('div', {
      class: `lx-row ${fx.id === W.sel ? 'on' : ''} ${fx.enabled === false ? 'off' : ''}`, role: 'button', tabindex: 0, 'data-fx': fx.id,
      onclick: () => { W.sel = fx.id; renderList(); renderDetail(); drawStage(); },
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); W.sel = fx.id; renderList(); renderDetail(); drawStage(); } },
    },
    el('i', { class: 'lx-key', style: `background:${uiColor(fx)}` }),
    el('span', { class: 'lx-sw', 'data-fx-swatch': fx.id }),
    el('span', { class: 'lx-name' }, fx.name, fx.group ? el('span', { class: 'sub' }, fx.group) : null),
    el('span', { class: `lx-addr ${bad.has(fx.id) ? 'bad' : ''}`, 'data-tip': bad.has(fx.id) ? 'Adressen überschneiden sich oder reichen über 512' : null }, addrText(fx)))));
    swatches();
  }
  function renderDetail() {
    const host = document.getElementById('lxDetail');
    if (!host) return;
    const fx = fxById(W.sel);
    if (!fx) { host.replaceChildren(el('p', { class: 'muted lx-empty' }, 'Leuchten unten hinzufügen. Danach im Bild den Bereich aufziehen, aus dem die Leuchte ihre Farbe nimmt.')); return; }
    const groups = [...new Set(L().fixtures.map((f) => f.group).filter(Boolean))];
    const upd = (fn, rebuild = true) => { pushUndo(); fn(); markDirty(); if (rebuild) { renderList(); renderDetail(); } drawStage(); };
    host.replaceChildren(group(
      r('Name', input(fx.name, (v) => upd(() => { fx.name = v.trim() || fx.name; }), 'text', { 'aria-label': 'Name der Leuchte', id: 'lxName' })),
      r('Gruppe', el('span', { class: 'combo' }, input(fx.group || '', (v) => upd(() => { fx.group = v.trim(); }), 'text', { list: 'lxGroups', 'aria-label': 'Gruppe', id: 'lxGroup' }),
        el('datalist', { id: 'lxGroups' }, ...groups.map((g) => el('option', { value: g })))), { tip: 'Leuchten einer Gruppe haben einen gemeinsamen Dimmer unter „Ausgabe → Licht“.' }),
      r('Typ', select(Object.entries(PROFILES).map(([k, p]) => [k, p.label]), fx.type, (v) => upd(() => {
        const wasPix = isPixel(fx);
        fx.type = v;
        if (isPixel(fx) && !wasPix) { const rc = fx.rect || { x: 0.45, y: 0.2, w: 0.1, h: 0.3 }; fx.line = { x1: rc.x + rc.w / 2, y1: rc.y + rc.h, x2: rc.x + rc.w / 2, y2: rc.y }; fx.width ??= 0.03; }
        if (!isPixel(fx) && wasPix) { const l = fx.line; fx.rect = { x: Math.min(l.x1, l.x2) - 0.03, y: Math.min(l.y1, l.y2), w: Math.abs(l.x2 - l.x1) + 0.06, h: Math.abs(l.y2 - l.y1) || 0.06 }; }
      }), { 'aria-label': 'Typ' }), { tip: 'DMX-Modus wie an der Leuchte bzw. im Connect eingestellt. Ape Labs 7 Kanäle: Rot, Grün, Blau, Warmweiß, Dimmer, Strobe, Musik. Tube PIX: je Pixel Rot, Grün, Blau, Warmweiß.' }),
      r('DMX-Adresse', el('div', { style: 'display:flex;gap:6px;align-items:center' },
        input(Math.round(fx.address || 1), (v) => upd(() => { fx.address = Math.max(1, Math.min(512, Math.round(v) || 1)); }), 'number', { min: 1, max: 512, step: 1, style: 'width:76px', 'aria-label': 'DMX-Adresse' }),
        el('span', { class: 'muted' }, `bis ${Math.round(fx.address || 1) + footprint(fx) - 1}`)), { sub: `${footprint(fx)} Kanäle` }),
      r('Helligkeit', rangeCtl(fx.dim ?? 1, 0, 1, 0.01, (v) => `${Math.round(v * 100)} %`, (v) => { fx.dim = v; }, () => markDirty(), 0, { def: 1, before: pushUndo })),
      isPixel(fx) ? r('Breite', rangeCtl(fx.width ?? 0.03, 0.005, 0.2, 0.005, (v) => `${nf(v * 100, 1)} %`, (v) => { fx.width = v; drawStage(); }, () => markDirty(), 0, { def: 0.03, before: pushUndo }),
        { tip: 'Wie breit der Streifen im Bild ist, aus dem jeder Pixel seine Farbe nimmt.' }) : null,
      isPixel(fx) ? r('Richtung umkehren', switchCtl(!!fx.reverse, (on) => upd(() => { fx.reverse = on; }, false)), { tip: 'Punkt = Pixel 1' }) : null,
      r('Aktiv', switchCtl(fx.enabled !== false, (on) => upd(() => { fx.enabled = on; })), { tip: 'aus: Kanäle bleiben auf 0' }),
    ), el('div', { class: 'act' }, el('span', { class: 'hint' }, isPixel(fx) ? `${pixelCount(fx)} Pixel entlang der Linie. Im Bild ziehen, um sie neu zu setzen.` : 'Im Bild ziehen, um den Bereich neu zu setzen.'),
      el('button', { class: 'btn', id: 'btnLxRemove', onclick: () => removeFixture(fx.id) }, ic('trash', 14), 'Entfernen')));
  }

  function render() {
    const rt = root();
    if (!rt || rt.classList.contains('hidden')) return;
    const lt = L();
    if (!fxById(W.sel)) W.sel = lt.fixtures[0]?.id || null; // nach Rückgängig evtl. weg
    stage = el('canvas', { class: 'lx-stage', 'aria-label': 'Videobild mit Bereichen der Leuchten' });
    stage.addEventListener('pointerdown', onDown);
    stage.addEventListener('pointermove', onMove);
    stage.addEventListener('pointerup', onUp);
    stage.addEventListener('pointercancel', onUp);
    const used = lt.fixtures.reduce((m, f) => Math.max(m, Math.round(f.address || 1) + footprint(f) - 1), 0);
    rt.replaceChildren(el('div', { class: 'sheet lights' },
      el('button', { class: 'sheet-close', type: 'button', 'aria-label': 'Schließen', 'data-tip': 'Schließen (Esc)', onclick: close, html: icon('close', 14) }),
      el('div', { class: 'lx-head' },
        el('h1', {}, 'Leuchten'),
        el('p', { class: 'lead' }, 'Jede Leuchte nimmt ihre Farbe aus einem Bereich des Videos. Leuchte wählen, dann im Bild ziehen.')),
      el('div', { class: 'lx-body' },
        el('div', { class: 'lx-stage-wrap' }, stage),
        el('div', { class: 'lx-side' },
          el('div', { class: 'lx-list', id: 'lxList', role: 'listbox', 'aria-label': 'Leuchten' }),
          el('div', { class: 'lx-detail', id: 'lxDetail' }))),
      el('div', { class: 'foot lx-foot' },
        el('span', { class: 'lx-add' },
          select(Object.entries(PROFILES).map(([k, p]) => [k, p.label]), W.addType, (v) => { W.addType = v; }, { 'aria-label': 'Typ der neuen Leuchten' }),
          input(W.addCount, (v) => { W.addCount = v; }, 'number', { min: 1, max: 64, step: 1, style: 'width:64px', 'aria-label': 'Anzahl' }),
          select([['ring', 'Rund um die Mitte'], ['edge', 'Am Rand entlang'], ['center', 'In der Mitte']], W.addLayout, (v) => { W.addLayout = v; }, { 'aria-label': 'Anordnung im Bild' }),
          input(W.addGroup, (v) => { W.addGroup = v; }, 'text', { style: 'width:100px', placeholder: 'Gruppe', 'aria-label': 'Gruppe der neuen Leuchten' }),
          el('button', { class: 'btn', id: 'btnLxAdd', onclick: addFixtures }, ic('plus', 14), 'Hinzufügen')),
        el('span', { class: 'muted lx-used', 'data-tip': 'Belegte DMX-Kanäle im Universum. Ein Connect überträgt ein Universum (512 Kanäle).' }, `${used} / 512`),
        lt.fixtures.length ? el('button', { class: 'btn ghost', onclick: renumber, 'data-tip': 'Adressen der Reihe nach ab 1 vergeben, ohne Lücken' }, 'Neu nummerieren') : null,
        el('button', { class: 'btn primary', onclick: close }, 'Fertig'))));
    renderList();
    renderDetail();
    requestAnimationFrame(drawStage);
  }
  window.addEventListener('resize', () => { if (W.open) drawStage(); });

  // ------------------------------------------------------------ Bereich unter „Ausgabe“
  let statusNode = null;
  function statusText() {
    const lt = L();
    if (!lt.enabled) return '';
    if (status.error) return `Fehler: ${status.error}`;
    const n = lt.fixtures.filter((f) => f.enabled !== false).length;
    const proto = lt.protocol === 'sacn' ? 'sACN' : 'Art-Net';
    const to = lt.host?.trim() || (lt.protocol === 'sacn' ? 'Multicast' : 'Broadcast');
    return `${n} Leuchten · ${proto} an ${to}${lt.test ? '' : status.frame ? '' : ' · kein Videobild'}`;
  }
  function renderStatus() { if (statusNode?.isConnected) statusNode.textContent = tr(statusText()); }

  function pane() {
    const lt = L();
    const groups = [...new Set(lt.fixtures.map((f) => f.group || ''))].filter((g) => g);
    statusNode = el('span', { class: 'sub', id: 'lightsStatus' }, statusText());
    const tests = [['', 'Bild'], ['white', 'Weiß'], ['red', 'Rot'], ['green', 'Grün'], ['blue', 'Blau'], ['off', 'Aus']];
    return [
      gtitle('Licht', infoBtn('Leuchten nehmen per DMX die Farbe aus dem Video. Ausgabe über Art-Net oder sACN, z. B. an ENTTEC ODE und Ape Labs Connect.')),
      group(
        el('div', { class: 'r sw' },
          el('div', { class: 'lbl' }, el('span', {}, 'Licht ausgeben', statusNode)),
          el('div', { class: 'ctl' }, switchCtl(lt.enabled, (on) => { lt.enabled = on; markDirty(); sync(); refresh(); }, { id: 'swLights' }))),
        r('Gesamthelligkeit', rangeCtl(lt.master ?? 1, 0, 1, 0.01, (v) => `${Math.round(v * 100)} %`, (v) => { lt.master = v; }, () => markDirty(), 0, { def: 1, before: pushUndo })),
        ...groups.map((g) => r(g, rangeCtl(lt.groupDim?.[g] ?? 1, 0, 1, 0.01, (v) => `${Math.round(v * 100)} %`, (v) => { (lt.groupDim ||= {})[g] = v; }, () => markDirty(), 0, { def: 1, before: pushUndo }), { sub: `${lt.fixtures.filter((f) => f.group === g).length} Leuchten` })),
        el('div', { class: 'r wide' }, el('div', { class: 'seg fill', role: 'radiogroup', 'aria-label': 'Farbe der Leuchten' },
          ...tests.map(([k, l]) => el('button', { class: (lt.test || '') === k ? 'on' : '', 'data-light-test': k, 'data-tip': k ? 'Alle Leuchten in dieser Farbe, zum Prüfen der Adressen' : 'Farbe aus dem Video', onclick: () => { lt.test = k; markDirty(); refresh(); } }, l)))),
        el('div', { class: 'r' },
          el('div', { class: 'lbl' }, el('span', {}, lt.fixtures.length ? `${lt.fixtures.length} Leuchten` : 'Keine Leuchten',
            lt.fixtures.length ? el('span', { class: 'lx-dots' }, ...lt.fixtures.slice(0, 40).map((f) => el('i', { 'data-fx-swatch': f.id }))) : null)),
          el('div', { class: 'ctl' }, el('button', { class: 'btn', id: 'btnLights', onclick: open }, ic('bulb', 14), lt.fixtures.length ? 'Bearbeiten …' : 'Einrichten …'))),
      ),
      more('lightsColor', 'Farbe',
        group(
          r('Sättigung', rangeCtl(lt.saturation ?? 1, 0, 2, 0.05, (v) => `${Math.round(v * 100)} %`, (v) => { lt.saturation = v; }, () => markDirty(), 0, { def: 1, before: pushUndo }),
            { tip: 'Mittelwerte großer Bildbereiche wirken schnell grau. Über 100 % werden die Farben kräftiger.' }),
          r('Trägheit', rangeCtl(lt.smoothing ?? 0.4, 0, 1, 0.05, (v) => (v <= 0 ? 'Aus' : `${Math.round(v * 100)} %`), (v) => { lt.smoothing = v; }, () => markDirty(), 0, { def: 0.4, before: pushUndo }),
            { tip: 'Glättet schnelle Wechsel im Video, damit das Licht ruhig bleibt.' }),
          r('Helligkeit aus dem Bild', switchCtl(lt.brightnessFromImage !== false, (on) => { pushUndo(); lt.brightnessFromImage = on; markDirty(); }),
            { tip: 'An: Dunkle Bildbereiche dimmen die Leuchte. Aus: nur der Farbton kommt aus dem Bild.' }),
        )),
      more('lightsNet', 'DMX-Netzwerk',
        group(
          r('Protokoll', select([['artnet', 'Art-Net'], ['sacn', 'sACN (E1.31)']], lt.protocol, (v) => {
            pushUndo();
            if (v !== lt.protocol) lt.universe = v === 'sacn' ? Math.max(1, (lt.universe || 0) + 1) : Math.max(0, (lt.universe || 1) - 1);
            lt.protocol = v; markDirty(); refresh();
          }, { id: 'selDmxProto' }), { tip: 'Am ENTTEC ODE Mk3 dasselbe Protokoll und Universum wählen und den Port auf Ausgang stellen.' }),
          r('Ziel', input(lt.host || '', (v) => { pushUndo(); lt.host = v.trim(); markDirty(); refresh(); }, 'text', { placeholder: lt.protocol === 'sacn' ? 'leer = Multicast' : 'leer = Broadcast', 'aria-label': 'IP-Adresse des Interfaces', id: 'inpDmxHost' }),
            { tip: 'IP-Adresse des Interfaces, z. B. 192.168.0.10. Leer lassen, um an alle Geräte im Netz zu senden.' }),
          r('Universum', input(lt.universe ?? 0, (v) => { pushUndo(); lt.universe = Math.max(lt.protocol === 'sacn' ? 1 : 0, Math.round(v) || 0); markDirty(); refresh(); }, 'number', { min: lt.protocol === 'sacn' ? 1 : 0, step: 1, style: 'width:76px', 'aria-label': 'Universum' }),
            { tip: lt.protocol === 'sacn' ? 'sACN zählt ab 1.' : 'Art-Net zählt ab 0 (Net, Subnet und Universum zusammen).' }),
        )),
    ];
  }

  return { pane, open, close, render, sync, key, state: W, colors: () => smooth, isOpen: () => W.open };
}
