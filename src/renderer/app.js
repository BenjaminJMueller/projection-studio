// Hauptfenster: Zustand, Bedienlogik, Solver-Anbindung, Export.
import { buildModel } from '../shared/scene.js';
import { newProject, migrateProject, groupLabel, groupsOf, addProjector, addOutput, connectionOf, setConnection, MAX_PROJECTORS, MAX_VIDEO_OUTPUTS, QUADRANT_NAMES, LAYOUTS, layoutOf, cellCount, cellName, arrangeOutput, quadrantRect, assignCell, imageToScreen } from '../shared/project.js';
import { LENS_PRESETS, PROJECTOR_DB, OFFSET_FORMATS, offsetToBelow, lensFor, nativeOf, IMAGE_MODES } from '../core/lenses.js';
import { projectPoint, suggestNextImageRegion, pointWeights, visibleImageRect, clampToVisible } from '../core/solver.js';
import { exportProjector } from '../core/export.js';
import { planSolution, planFromSolution, rotatePlan, shownPose } from '../core/plan.js';
import { View3D } from './view3d.js';
import { Preview } from './preview.js';
import { computeBlendMasks, blendPreview } from './blend.js';
import { geometryKey, paramKey, masksKey } from '../shared/blendgpu.js';
import { paintMask, maskActive } from '../shared/masks.js';
import { makeBrowserStub } from './stub.js';
import { icon, hydrateIcons } from './icons.js';
import { fileUrl, playState, totalDuration, startOf, seekState, clockAt } from '../shared/playback.js';
import { decodeVerdict, codecLabel, fmtBitrate, fmtFps } from '../shared/mediainfo.js';
import { progressDetail } from '../shared/version.js';
import { createTuning } from './tuning.js';
import { createLights } from './lights.js';
import { createCamcal } from './camcal.js';
import { peakingResponse } from '../shared/roomeq.js';
import { AudioEngine, MAX_SPEAKERS, SOURCE_CHANNELS, LISTED_SOURCES, SAMPLE_RATES, BUFFER_SIZES, speakerAt, resolveRoute } from './audio.js';
import { defaultWarp, resizeWarp, isIdentity, inverse, forward, gridBase, touchDesignerShader, makeWarp, GRID_SIZES, minJacobian, setBezierHandle, fixOffset } from '../shared/warp.js';
import { visibleBezierHandles } from '../shared/warpdraw.js';
import { tr, setLang, getLang, locale, LANGS, translateDom } from '../shared/i18n.js';
import { PROJECT_EXT, OPEN_EXTS, projectNameOf, isLegacyProjectFile, withProjectExt } from '../shared/projectFile.js';

const api = window.api || makeBrowserStub();
const $ = (s) => document.querySelector(s);
// Texte und diese Attribute laufen durch tr(): Deutsch bleibt unverändert, Englisch wird nachgeschlagen.
const TR_ATTRS = new Set(['data-tip', 'aria-label', 'title', 'placeholder']);
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'html') e.innerHTML = v;
    else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : TR_ATTRS.has(k) ? tr(v) : v);
  }
  for (const k of kids.flat()) if (k != null) e.append(k.nodeType ? k : document.createTextNode(typeof k === 'string' ? tr(k) : String(k)));
  return e;
};

// ------------------------------------------------------------------ Zustand
const S = {
  project: newProject(),
  projectPath: null,
  model: null,
  activeId: 'P1',
  activePointId: null,
  pendingRepick: false,
  pendingAdd: false, // „+“ gedrückt: nächster Klick ins Modell setzt einen neuen Punkt
  activeMaskId: null,
  paintTool: null, // Masken malen: 'paint' (ausblenden), 'erase' (wieder zeigen), null = aus
  brush: Number(localStorage.getItem('kalib.brush')) || 120, // Pinseldurchmesser in Projektorpixeln
  brushAlpha: Number(localStorage.getItem('kalib.brushAlpha')) || 1, // Deckkraft des Pinsels 0,1 … 1
  results: {}, // projectorId -> { warnings, quality, suggest, message }
  displays: [],
  openOutputs: new Set(),
  dirty: false,
  mode: 'calibrate',
  ui: {},
  play: { playing: false, startedAt: 0, pausedAt: 0, loop: true },
  videoInfo: null,
  calTab: 'points', // 'points' | 'warp'
  outStats: {},
  thumbs: {}, // outputId -> { url, w, h, at }  kleine Vorschau der Ausgänge
  activeHandle: null,
  activePin: null,
  cluster: { role: 'solo', id: '', name: '', clients: [], status: null, masters: [] },
  remoteOn: false, // Hauptrechner: Ausgänge auf Ausgaberechnern eingeschaltet
  unstableDisplays: new Map(), // displayId -> Meldung: Bildschirm meldet sich ständig neu an, Ausgabe dort angehalten
  dark: new Set(), // Projektor-IDs, deren Bild gerade schwarz ist (nur für diese Sitzung, wird nicht gespeichert)
};
const isMaster = () => S.cluster.role === 'master';
/** Ausgang liegt auf einem Ausgaberechner (nur wenn dieser Rechner Hauptrechner ist). */
const isRemote = (o) => isMaster() && !!o.host;
/** Sind Ausgänge eingeschaltet (eigene Fenster oder Ausgaberechner)? */
const outputsOn = () => S.openOutputs.size > 0 || S.remoteOn;
const undoStack = [], redoStack = [];

const active = () => S.project.projectors.find((p) => p.id === S.activeId);
const activePoint = () => active()?.points.find((x) => x.id === S.activePointId);

function snapshot() {
  return JSON.stringify(S.project.projectors.map((p) => ({ id: p.id, points: p.points, masks: p.masks, nextPointId: p.nextPointId, centerHint: p.centerHint || null, warp: p.warp || null, output: p.output, quadrant: p.quadrant, positionPrior: p.positionPrior || null, imageMode: p.imageMode || 'fit' })));
}
let lastStepField = null;
function pushUndo() {
  // Pfeile am Zahlenfeld: aufeinanderfolgende Schritte im selben Feld sind ein Rückgängig-Schritt
  // (wie Tippen in einem Textfeld). Jede andere Änderung beginnt einen neuen.
  if (stepping && stepping === lastStepField) return;
  lastStepField = stepping || null;
  undoStack.push({ snap: snapshot(), activeId: S.activeId, activePointId: S.activePointId });
  if (undoStack.length > 300) undoStack.shift();
  redoStack.length = 0;
}
function restore(entry) {
  lastStepField = null;
  const data = JSON.parse(entry.snap);
  for (const d of data) {
    const p = S.project.projectors.find((x) => x.id === d.id);
    if (!p) continue;
    const key = (x) => JSON.stringify([x.points, x.positionPrior || null, x.imageMode || 'fit', x.centerHint || null]);
    const changed = key(p) !== key(d);
    Object.assign(p, d);
    if (changed) scheduleSolve(p);
  }
  S.activeId = entry.activeId;
  S.activePointId = entry.activePointId;
  refresh();
}
function undo() {
  if (!undoStack.length) return toast('Nichts rückgängig zu machen');
  redoStack.push({ snap: snapshot(), activeId: S.activeId, activePointId: S.activePointId });
  restore(undoStack.pop());
}
function redo() {
  if (!redoStack.length) return;
  undoStack.push({ snap: snapshot(), activeId: S.activeId, activePointId: S.activePointId });
  restore(redoStack.pop());
}

// ------------------------------------------------------------------ Solver
const worker = new Worker(new URL('./solverWorker.js', import.meta.url), { type: 'module' });
let solveSeq = 0;
const latestSeq = {};
const solveTimers = {};
const solveQueued = new Set(), answeredSeq = {};
function scheduleSolve(p, delay = 0) {
  clearTimeout(solveTimers[p.id]);
  solveQueued.add(p.id);
  solveTimers[p.id] = setTimeout(() => runSolve(p), delay);
}
/** Anzahl Projektoren, deren neueste Lösung noch aussteht (für die Tests: warten, bis der Solver fertig ist). */
const solvesPending = () => Object.keys(latestSeq).filter((id) => solveQueued.has(id) || answeredSeq[id] !== latestSeq[id]).length;
function runSolve(p) {
  solveQueued.delete(p.id);
  const seq = ++solveSeq;
  // Punkte von Hand neben Kamera-Punkten deutlich stärker (sonst ändern sie fast nichts)
  // (Startpunkte aus der Zeit vor der Messung dagegen kaum)
  const mw = pointWeights(p.points, p.autoPoints?.length || 0);
  latestSeq[p.id] = seq;
  worker.postMessage({
    seq,
    projectorId: p.id,
    req: {
      points: [
        ...p.points.map((x, i) => ({ id: x.id, world: x.world, image: x.image, enabled: x.enabled, weight: mw[i] })).filter((x) => x.world && x.image),
        ...(p.autoPoints || []).map((x, i) => ({ id: `K${i + 1}`, world: x.world, image: x.image, enabled: true, auto: true })),
      ],
      width: p.resolution[0],
      height: p.resolution[1],
      lensId: p.lens,
      lens: lensFor(p, S.project),
      mountMode: p.mountMode,
      previous: p.solution,
      positionPrior: p.positionPrior || null,
      centerHint: p.centerHint || null,
    },
  });
}
/** Sofort neu lösen; erfüllt, sobald diese (oder eine noch neuere) Lösung des Projektors da ist. Ältere
 * Antworten des Solvers verwirft onmessage über latestSeq, sie erfüllen das Versprechen also nicht. */
const solveWaiters = {};
function solveNow(p) {
  clearTimeout(solveTimers[p.id]);
  runSolve(p);
  return new Promise((resolve) => { (solveWaiters[p.id] ||= []).push(resolve); });
}
worker.onmessage = (e) => {
  const { seq, projectorId, res } = e.data;
  if (latestSeq[projectorId] !== seq) return; // veraltet
  answeredSeq[projectorId] = seq;
  for (const done of solveWaiters[projectorId]?.splice(0) || []) queueMicrotask(done);
  const p = S.project.projectors.find((x) => x.id === projectorId);
  if (!p) return;
  S.results[p.id] = { warnings: res.warnings || [], quality: res.quality, suggest: res.suggest, message: res.message };
  if (res.ok) { p.solution = res.solution; sendLive(p); }
  else if (p.points.filter((x) => x.enabled && x.world && x.image).length < 4) p.solution = null;
  S.results[p.id].candidates = res.ok ? suggestModelCandidates(p, res.suggest) : [];
  markDirty();
  refresh();
};

// ------------------------------------------------------------------ Ansichten
const view = new View3D($('#view3d'), {
  onPick: (world, snapped) => onModelPick(world, snapped),
  onSelectPoint: (id) => { selectPoint(id); mouseToPointSoon(activePoint()); },
  onHover: () => {},
});
const preview = new Preview($('#preview3d'), $('#preview2d'), {
  onImagePoint: (u, v, phase) => {
    const pt = activePoint();
    if (!pt) return;
    if (phase === 'start') pushUndo();
    setImage(pt, u, v, phase === 'end' ? 0 : 30);
  },
  onSelectPoint: (id) => selectPoint(id),
  onMaskPointer: (uv, phase, e) => onMaskPointer(uv, phase, e),
  onPaintPointer: (uv, phase, e) => onPaintPointer(uv, phase, e),
  onWarpPointer: (uv, phase) => onWarpPointer(uv, phase),
  // in der kleinen Ansicht nichts ändern (versehentliche Klicks), ein Klick vergrößert sie
  canEdit: () => !!S.previewBig,
  onSmallClick: () => setPreviewBig(true),
});

function setImage(pt, u, v, solveDelay = 0) {
  const p = active();
  pt.image = [clamp(u, 0, p.resolution[0]), clamp(v, 0, p.resolution[1])];
  delete pt.coarse; // von Hand nachgesetzt: zählt wieder voll
  scheduleSolve(p, solveDelay);
  refresh(true);
}
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

function onModelPick(world, snapped) {
  if (!S.model) return;
  const p = active();
  if (S.mode !== 'calibrate' && !S.pickCenter) return;
  if (S.pickCenter) {
    pushUndo();
    p.centerHint = { world };
    S.pickCenter = false;
    if (p.points.length) scheduleSolve(p);
    markDirty();
    toast(`Bildmitte für ${displayName(p)} gesetzt`);
    return refresh();
  }
  S.pendingAdd = false;
  if (S.pendingRepick && activePoint()) {
    pushUndo();
    activePoint().world = world;
    delete activePoint().coarse;
    S.pendingRepick = false;
    scheduleSolve(p);
    toast('3D-Position aktualisiert');
    refresh();
    return mouseToPointSoon(activePoint());
  }
  pushUndo();
  let image;
  // Bildmodus Zoom/Nativ: nur die Mitte des Signals kommt aus dem Projektor, Punkte nur dort
  const vis = lensFor(p, S.project).visible;
  const [W, H] = p.resolution;
  if (p.solution) {
    const pr = projectPoint(p.solution, world);
    const [u0, v0, u1, v1] = visibleImageRect(W, H, vis);
    image = pr.z > 0 && pr.u > u0 - 50 && pr.u < u1 + 50 && pr.v > v0 - 50 && pr.v < v1 + 50 ? clampToVisible(pr.u, pr.v, W, H, vis) : null;
  }
  if (!image) {
    const s = suggestNextImageRegion(p.points.filter((x) => x.image).map((x) => x.image), W, H, vis);
    image = [s.u, s.v];
  }
  // Kleinste freie Nummer: nach dem Löschen werden Lücken wieder belegt, statt hochzuzählen
  const used = new Set(p.points.map((q) => q.id));
  let id = 1;
  while (used.has(id)) id++;
  p.nextPointId = Math.max(...used, id) + 1;
  const pt = { id, world, image, enabled: true, snapped };
  const at = p.points.findIndex((q) => q.id > id);
  if (at < 0) p.points.push(pt); else p.points.splice(at, 0, pt); // Liste bleibt nach Nummer sortiert
  S.activePointId = pt.id;
  scheduleSolve(p);
  markDirty();
  refresh();
  mouseToPointSoon(pt);
}

/** Modell-Ecken, die in der leeren Bildregion landen würden: werden im 3D-Modell blau markiert. */
function suggestModelCandidates(p, suggest) {
  if (!S.model || !p.solution || !suggest) return [];
  const V = S.model.featureVertices;
  const [W, H] = p.resolution;
  const out = [];
  for (let i = 0; i < V.length; i += 3) {
    const X = [V[i], V[i + 1], V[i + 2]];
    const q = projectPoint(p.solution, X);
    if (q.z <= 0 || q.u < 30 || q.v < 30 || q.u > W - 30 || q.v > H - 30) continue;
    const d = Math.hypot(q.u - suggest.u, q.v - suggest.v);
    if (d < 0.18 * W) out.push({ world: X, d });
  }
  out.sort((a, b) => a.d - b.d);
  // räumlich ausdünnen
  const pick = [];
  for (const c of out) {
    if (pick.every((k) => Math.hypot(...k.world.map((v, j) => v - c.world[j])) > S.model.radius * 0.05)) pick.push(c);
    if (pick.length >= 3) break;
  }
  return pick.map((c) => c.world);
}

/** „+“: Auswahl aufheben und auf den Klick ins Modell warten (ein Klick ins Modell setzt ohnehin einen Punkt). */
function startAddPoint() {
  S.pendingAdd = !S.pendingAdd;
  S.pendingRepick = false;
  if (S.pendingAdd) S.activePointId = null;
  refresh();
}

function selectPoint(id) {
  S.activePointId = id;
  S.pendingRepick = false;
  S.pendingAdd = false;
  refresh();
}

function selectProjector(id) {
  if (S.activeId === id) return;
  S.activeId = id;
  S.activePointId = null;
  S.pendingRepick = false;
  S.activeMaskId = null;
  S.paintStroke = null;
  refresh();
}

// ------------------------------------------------------------------ Masken malen
/** Pinsel im Projektorbild: Striche blenden aus, Radierer holt zurück (Alt kehrt das Werkzeug um). */
function onPaintPointer(uv, phase, e) {
  const p = active();
  const pt = [Math.round(uv[0]), Math.round(uv[1])];
  if (phase === 'down') {
    pushUndo();
    const m = paintMask(p, true);
    m.enabled = true;
    const erase = (S.paintTool === 'erase') !== !!e?.altKey;
    S.paintStroke = { r: Math.max(2, Math.round(S.brush / 2)), erase, pts: [pt] };
    if (S.brushAlpha < 1) S.paintStroke.a = Math.round(S.brushAlpha * 100) / 100;
    m.strokes.push(S.paintStroke);
    refresh(true);
  } else if (phase === 'move' && S.paintStroke) {
    const st = S.paintStroke, last = st.pts[st.pts.length - 1];
    if (Math.hypot(pt[0] - last[0], pt[1] - last[1]) < Math.max(2, st.r * 0.15)) return;
    st.pts.push(pt);
    refresh(true);
  } else if (phase === 'up') {
    S.paintStroke = null;
    const m = paintMask(p);
    // Radierer ohne Pinselstriche davor: nichts übrig, Maske leeren
    if (m && !maskActive(m)) m.strokes = [];
    markDirty();
    refresh();
  }
}
function setPaintTool(tool) {
  S.paintTool = tool;
  S.activeMaskId = null;
  // malen geht im großen Projektorbild
  if (tool && !S.previewBig) setPreviewBig(true);
  refresh();
}
/** Werkzeugleiste am großen Projektorbild (Schritt Überblenden): Pinsel, Radierer, Größe, Deckkraft. */
function renderPaintBar() {
  const bar = $('#paintBar');
  const show = S.mode === 'blend' && !!S.model;
  bar.hidden = !show;
  if (!show) return;
  if (!S.previewBig) {
    // kleine Vorschau: ein Knopf führt direkt zum Malen
    bar.className = 'paint-bar small';
    return bar.replaceChildren(el('button', { class: 'paint-pill', id: 'btnPaintSmall', onclick: (e) => { e.stopPropagation(); setPaintTool('paint'); } }, ic('brush', 14), 'Maske malen'));
  }
  bar.className = 'paint-bar';
  const tool = (k, name, label, tip) => el('button', { class: `pb-tool ${S.paintTool === k ? 'on' : ''}`, 'data-k': k, 'data-tip': tip, 'aria-pressed': String(S.paintTool === k), onclick: () => setPaintTool(S.paintTool === k ? null : k) }, ic(name, 16), el('span', {}, label));
  const slider = (label, value, min, max, step, fmt, set, key) => el('label', { class: 'pb-slider' }, el('span', {}, label),
    el('input', { type: 'range', min, max, step, value, style: `--p:${((value - min) / (max - min)) * 100}%`, oninput: (e) => { e.target.style.setProperty('--p', `${((Number(e.target.value) - min) / (max - min)) * 100}%`); set(Number(e.target.value)); e.target.nextSibling.textContent = fmt(Number(e.target.value)); preview.set(active(), S.activePointId, { ...preview.extras, brush: S.paintTool ? { r: S.brush / 2, erase: S.paintTool === 'erase', a: S.brushAlpha } : null }); },
      onchange: (e) => { try { localStorage.setItem(key, String(e.target.value)); } catch { /* egal */ } } }),
    el('output', {}, fmt(value)));
  const pm = paintMask(active());
  bar.replaceChildren(
    tool('paint', 'brush', 'Pinsel', 'Malen: dieser Projektor zeigt dort kein Bild, ein Nachbar übernimmt (Alt: Radierer)'),
    tool('erase', 'eraser', 'Radierer', 'Gemalte Stellen wieder zeigen (Alt: Pinsel)'),
    el('i', { class: 'pb-sep' }),
    slider('Größe', S.brush, 20, 600, 10, (v) => `${v} px`, (v) => { S.brush = v; }, 'kalib.brush'),
    slider('Deckkraft', Math.round(S.brushAlpha * 100), 10, 100, 5, (v) => `${v} %`, (v) => { S.brushAlpha = v / 100; }, 'kalib.brushAlpha'),
    el('i', { class: 'pb-sep' }),
    el('button', { class: 'pb-btn', id: 'btnClearPaintBar', disabled: !pm?.strokes?.length, 'data-tip': 'Alles Gemalte dieses Projektors löschen', onclick: clearPaint }, ic('trash', 15)),
    el('button', { class: 'pb-done', onclick: () => setPreviewBig(false) }, 'Fertig'),
  );
}
function clearPaint() {
  const m = paintMask(active());
  if (!m?.strokes.length) return;
  pushUndo();
  m.strokes = [];
  markDirty();
  refresh();
  toast('Gemalte Maske gelöscht. Mit Strg/Cmd+Z rückgängig.');
}

// ------------------------------------------------------------------ Masken-Editor
function onMaskPointer(uv, phase, e) {
  const p = active();
  let m = p.masks.find((x) => x.id === S.activeMaskId);
  const tol = 12 * (p.resolution[0] / preview.cssW);
  if (phase === 'down') {
    // Eckpunkt greifen?
    if (m) {
      const i = m.points.findIndex(([u, v]) => Math.hypot(u - uv[0], v - uv[1]) < tol);
      if (i >= 0) {
        pushUndo();
        S.maskDrag = { mask: m, index: i };
        return;
      }
    }
    if (!m || m.closed) {
      // neue Maske beginnen
      pushUndo();
      m = { id: `M${Date.now().toString(36)}`, name: `Maske ${p.masks.length + 1}`, mode: 'hide', feather: 40, points: [], closed: false, enabled: true };
      p.masks.push(m);
      S.activeMaskId = m.id;
    }
    if (m.points.length >= 3 && Math.hypot(m.points[0][0] - uv[0], m.points[0][1] - uv[1]) < tol) {
      m.closed = true;
    } else m.points.push(uv);
    markDirty();
    refresh(true);
  } else if (phase === 'move' && S.maskDrag) {
    S.maskDrag.mask.points[S.maskDrag.index] = uv;
    refresh(true);
  } else if (phase === 'up') {
    S.maskDrag = null;
    markDirty();
  } else if (phase === 'dblclick' && m && !m.closed && m.points.length >= 3) {
    m.closed = true;
    refresh();
  }
}

// ------------------------------------------------------------------ Arbeitsschritte
const MODES = ['setup', 'calibrate', 'blend', 'output'];
function setMode(m) {
  if (!MODES.includes(m)) m = 'calibrate';
  S.mode = m;
  try { localStorage.setItem('kalib.mode', m); } catch { /* egal */ }
  for (const x of MODES) document.body.classList.toggle(`mode-${x}`, x === m);
  document.querySelectorAll('#modes button').forEach((b) => { b.classList.toggle('on', b.dataset.mode === m); b.setAttribute('aria-selected', String(b.dataset.mode === m)); });
  if (m !== 'calibrate') { S.pendingRepick = false; S.pendingAdd = false; S.pickCenter = false; }
  if (m !== 'blend') { S.activeMaskId = null; S.paintTool = null; } else S.blendSeen = true;
  refresh();
}
/** Vorschläge nur zeigen, solange noch Punkte fehlen oder die Lösung unsicher ist (die Anleitung erklärt sie dann). */
function showSuggest() {
  const p = active();
  return S.mode === 'calibrate' && (enabledPoints(p) < 6 || !isGood(S.results[p.id]?.quality));
}
/** Beschriftung oben links in der Vorschau: was man dort sieht. */
const PREVIEW_LABELS = {
  points: ['Projektorbild: Kanten des 3D-Modells aus Sicht des Projektors', 'Das Bild dieses Projektors (Signal in voller Größe): weiße Linien sind die Kanten des 3D-Modells, so wie der Projektor sie mit der aktuellen Lösung zeigen würde. Kreuze sind die Kalibrierpunkte, der blaue Kreis schlägt die Stelle für den nächsten Punkt vor. Abgedunkelt: Teil des Signals, den der Projektor im Bildmodus abschneidet.'],
  none: ['Projektorbild: noch ohne Lösung (ab 4 Punkten)', 'Das Bild dieses Projektors (Signal in voller Größe). Ab 4 Punkten erscheinen hier die Kanten des 3D-Modells aus Sicht des Projektors. Der blaue Kreis schlägt die Stelle für den nächsten Punkt vor.'],
  warp: ['Projektorbild: Gitter der Feinkorrektur', 'Verzerrungsgitter und freie Punkte der Feinkorrektur im Bild dieses Projektors.'],
  blend: ['Projektorbild: berechnete Überblendmaske', 'Berechnete Helligkeitsmaske dieses Projektors: dunkel, wo andere Projektoren die Fläche mit abdecken.'],
  masks: ['Projektorbild: eigene Masken', 'Eigene weiche Masken dieses Projektors.'],
  paint: ['Projektorbild: Maske malen', 'Mit gedrückter Maustaste malen. Rot markierte Stellen zeigt dieser Projektor nicht; wo ein anderer Projektor hinkommt, übernimmt er sie in voller Helligkeit. Im Hintergrund die Helligkeit dieses Projektors mit Überblendung. Alt kehrt Pinsel und Radierer um.'],
};
let previewTip = '';
function previewLabel(p, mode) {
  const [text, tip] = PREVIEW_LABELS[mode === 'points' && !p.solution ? 'none' : mode] || PREVIEW_LABELS.points;
  const l = $('#previewLabel');
  previewTip = `${tr(text)}. ${tr(tip)}`;
  if (l.dataset.k === text) return;
  l.dataset.k = text;
  l.textContent = tr(text);
  l.dataset.tip = tr(tip);
}

function previewMode() {
  if (warpEditing()) return 'warp';
  if (S.mode === 'blend') return S.paintTool ? 'paint' : S.activeMaskId ? 'masks' : 'blend';
  if (S.mode === 'output') return S.project.view.showMask ? 'blend' : 'points';
  return 'points';
}

// ------------------------------------------------------------------ UI-Rendering
let refreshQueued = false, lightOnly = true;
function refresh(light = false) {
  lightOnly = lightOnly && light;
  if (refreshQueued) return;
  refreshQueued = true;
  requestAnimationFrame(() => {
    refreshQueued = false;
    const l = lightOnly;
    lightOnly = true;
    if (!l) {
      renderProjList();
      renderSetup();
      renderBlend();
      renderPaintBar();
      renderOutput();
      renderModes();
    }
    renderCalibrate();
    renderGuide();
    renderLegend();
    renderMonitor();
    renderDocState();
    renderTransport();
    if (A().enabled) syncAudio();
    syncToolToggles();
    view.calibrating = S.mode === 'calibrate' || !!S.pickCenter; // Einrast-Ecken nur beim Punkte-Setzen zeigen
    view.blendView = S.mode === 'blend'; // Überblendzonen im Modell zeigen
    view.addMode = S.pendingAdd || !!S.pickCenter; // nach „+“ setzt jeder Klick einen neuen Punkt
    view.update(S.project, S.activeId, S.activePointId, S.pendingRepick, showSuggest() ? S.results[S.activeId]?.candidates : null);
    preview.mode = previewMode();
    preview.set(active(), S.activePointId, { visible: lensFor(active(), S.project).visible, activeHandle: S.activeHandle, activePin: S.activePin, suggest: showSuggest() ? S.results[S.activeId]?.suggest : null, activeMaskId: S.activeMaskId, brush: S.paintTool ? { r: S.brush / 2, erase: S.paintTool === 'erase', a: S.brushAlpha } : null, blendImg: preview.mode === 'blend' || preview.mode === 'paint' ? blendPreviewFor(active()) : null });
    previewLabel(active(), preview.mode);
    $('#previewCaption').replaceChildren(el('span', {}, el('b', {}, displayName(active())), outputLabel(active())), el('span', { class: 'pc-right' }, `${active().resolution[0]} × ${active().resolution[1]}`, infoBtn(previewTip)));
    $('#btnUndo').disabled = !undoStack.length;
    $('#btnRedo').disabled = !redoStack.length;
    broadcast();
  });
}

/** Maske des Projektors für die Vorschau, live aus den Reglern (nur neu, wenn sich etwas geändert hat). */
let blendPrev = { key: '', canvas: null };
function blendPreviewFor(p) {
  if (!S.model || !p?.solution || !p.enabled) return null;
  // Masken aller Projektoren zählen: blendet ein Nachbar etwas aus, übernimmt dieser Projektor dort
  const key = `${p.id}|${p.resolution}|${paramKey(S.project.blend, S.project.view)}|${JSON.stringify(p.masks || [])}|${masksKey(S.project)}|${geometryKey(S.project)}`;
  if (key !== blendPrev.key) blendPrev = { key, canvas: blendPreview(S.model, S.project, p) };
  return blendPrev.canvas;
}

const nf = (n, d = 1, group = false) => Number(n).toLocaleString(locale(), { minimumFractionDigits: d, maximumFractionDigits: d, useGrouping: group });
const QUAD_SHORT = ['oben links', 'oben rechts', 'unten links', 'unten rechts'];
const indexOf = (p) => S.project.projectors.indexOf(p);
const displayName = (p) => (/^P\d+$/.test(p.name) ? tr(`Projektor ${p.name.slice(1)}`) : p.name);
const enabledPoints = (p) => p.points.filter((x) => x.enabled && x.world && x.image).length + (p.autoPoints?.length || 0);
// Einordnung des Reprojektionsfehlers (siehe qualityGrade im Solver)
const QUALITY_TEXT = { 'sehr gut': 'Sehr genau', gut: 'Genau', 'vorläufig': 'Vorläufig, weniger als 5 Punkte oder mehrdeutig', unsicher: 'Ungenau, Punkte prüfen' };
const isGood = (q) => q === 'sehr gut' || q === 'gut';

function outputLabel(p) {
  const o = S.project.outputs.find((x) => x.id === p.output);
  if (!o) return 'Kein Ausgang';
  return cellCount(o) > 1 ? `${o.name} · ${cellName(o, p.quadrant % cellCount(o))}` : o.name;
}

// kleine Bausteine
const put = (sel, ...kids) => {
  const host = $(sel), a = document.activeElement;
  // Fokus (und angefangene Eingabe) im neu aufgebauten Bereich behalten, z. B. beim Steppen mit ↑/↓
  const keep = a?.id && host.contains(a) ? { id: a.id, typed: a.tagName === 'INPUT' && /^(text|number)$/.test(a.type) && a.value !== a.defaultValue ? a.value : null } : null;
  host.replaceChildren(...kids.flat().filter((k) => k != null && k !== false));
  if (keep) {
    const n = document.getElementById(keep.id);
    if (n && n !== a) { if (keep.typed != null && 'value' in n) n.value = keep.typed; n.focus({ preventScroll: true }); }
  }
};
function infoBtn(tip) {
  const b = el('button', { class: 'info', 'data-tip': tip, 'aria-label': 'Info', type: 'button' });
  b.innerHTML = icon('info', 14);
  return b;
}
const ic = (name, size = 16) => el('span', { html: icon(name, size), style: 'display:contents' });
/** Zeile in einer Gruppe: Beschriftung links, Bedienelement rechts. */
function r(label, control, { sub, tip, cls = '' } = {}) {
  const sw = control?.classList?.contains('switch');
  return el('div', { class: `r ${sw ? 'sw' : ''} ${cls}` },
    el('div', { class: 'lbl' }, el('span', {}, label, sub ? el('span', { class: 'sub' }, sub) : null), tip ? infoBtn(tip) : null),
    el('div', { class: 'ctl' }, control));
}
const group = (...rows) => el('div', { class: 'group' }, ...rows.flat().filter(Boolean));
const gtitle = (text, ...actions) => el('div', { class: 'g-title' }, el('span', {}, text), actions.length ? el('div', { class: 'actions' }, ...actions) : null);
function iconBtn(name, tip, onclick, { disabled = false, on = false, id } = {}) {
  return el('button', { class: `icon-btn ${on ? 'on' : ''}`, 'data-tip': tip, 'aria-label': tip, onclick, disabled, id, html: icon(name) });
}
function select(options, value, onchange, attrs = {}) {
  return el('select', { ...attrs, onchange: (e) => onchange(e.target.value) }, ...options.map(([v, l]) => el('option', { value: v, selected: String(v) === String(value) }, l)));
}
function input(value, onchange, type = 'text', attrs = {}) {
  const { stepper: st, ...rest } = attrs;
  const inp = el('input', { type, value, ...rest, onchange: (e) => onchange(type === 'number' ? Number(e.target.value) : e.target.value) });
  const step = Number(st ?? rest.step);
  return Number.isFinite(step) && step > 0 && st !== false ? stepField(inp, step, rest) : inp;
}

/**
 * Zahlenfeld mit Pfeilen rechts (wie NSStepper unter macOS). Klick oder ↑/↓ ändert um eine Stufe,
 * mit ⇧ zehnmal gröber, mit ⌥/Alt zehnmal feiner. Gedrückt halten wiederholt.
 * Der Wert geht über das normale change-Ereignis an das Feld, so gilt dieselbe Prüfung wie beim Tippen.
 */
let stepping = false;
function stepField(inp, step, { min, max } = {}) {
  // feste Kennung, damit das Feld nach dem Neuaufbau wiedergefunden wird
  const lbl = inp.getAttribute('aria-label');
  inp.id ||= lbl ? `num-${lbl.replace(/[^\wäöüß]+/gi, '-')}` : `num-${++stepFieldSeq}`;
  const id = inp.id;
  const dec = (x) => { const t = String(x); return t.includes('.') ? t.split('.')[1].length : 0; };
  const go = (dir, e) => {
    const n = document.getElementById(id) || inp;
    const f = e?.shiftKey ? 10 : e?.altKey ? 0.1 : 1;
    const d = step * f;
    const cur = Number(String(n.value).replace(',', '.')) || 0;
    const q = Math.min(step, d); // auf die feinste Stufe runden (gegen Gleitkomma-Reste)
    let v = Math.round((cur + dir * d) / q) * q;
    if (min != null) v = Math.max(Number(min), v);
    if (max != null) v = Math.min(Number(max), v);
    const places = Math.max(dec(q), 0);
    n.value = String(Number(v.toFixed(Math.min(places, 6))));
    stepping = id;
    try { n.dispatchEvent(new Event('change')); } finally { stepping = false; }
  };
  inp.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    go(e.key === 'ArrowUp' ? 1 : -1, e);
  });
  const btn = (dir, label) => {
    const b = el('button', { type: 'button', tabindex: '-1', 'aria-label': label, class: dir > 0 ? 'up' : 'down' });
    b.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      stepHold.stop();
      go(dir, e);
      const mods = { shiftKey: e.shiftKey, altKey: e.altKey };
      stepHold.t = setTimeout(function rep() { go(dir, mods); stepHold.t = setTimeout(rep, 70); }, 420);
    });
    return b;
  };
  return el('span', { class: 'stepfield' }, inp, el('span', { class: 'stepper' }, btn(1, 'Erhöhen'), btn(-1, 'Verringern')));
}
let stepFieldSeq = 0;
const stepHold = { t: 0, stop() { clearTimeout(this.t); this.t = 0; } };
for (const ev of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(ev, () => stepHold.stop());
/** Schieberegler im macOS-Stil: dünne Spur mit Füllung, runder Knopf, Wert rechts, optional Teilstriche. */
function rangeCtl(value, min, max, step, fmt, oninput, onchange, ticks = 0) {
  const out = el('output', {}, fmt(value));
  const pct = (v) => `${((v - min) / (max - min)) * 100}%`;
  const rg = el('input', { type: 'range', min, max, step, value, style: `--p:${pct(value)}`,
    oninput: (e) => { const v = Number(e.target.value); e.target.style.setProperty('--p', pct(v)); out.textContent = fmt(v); oninput?.(v); },
    onchange: (e) => onchange(Number(e.target.value)) });
  const track = el('div', { class: 'slider' }, rg, ticks > 1 ? el('div', { class: 'ticks', 'aria-hidden': 'true' }, ...Array.from({ length: ticks }, () => el('i'))) : null);
  return el('div', { class: `range ${ticks > 1 ? 'has-ticks' : ''}` }, track, out);
}
function switchCtl(checked, onchange, attrs = {}) {
  return el('input', { type: 'checkbox', class: 'switch', checked, ...attrs, onchange: (e) => onchange(e.target.checked) });
}
/** Aufklappbereich, merkt sich offen/zu. */
/** Ausklappbereich. Hängt sich an die Gruppe direkt darüber; `apart` steht für sich (gehört nicht zu ihr). */
function more(key, label, ...content) {
  S.ui ||= {};
  const apart = content[0] === more.apart;
  if (apart) content.shift();
  const d = el('details', { class: `more ${apart ? 'apart' : ''}`, open: !!S.ui[key] },
    el('summary', {}, ic('chevron', 14), label), ...content);
  d.addEventListener('toggle', () => { S.ui[key] = d.open; });
  return d;
}
more.apart = Symbol('apart');

// ---------- Seitenleiste
function statusOf(p) {
  const n = enabledPoints(p);
  const q = S.results[p.id]?.quality;
  if (!p.enabled) return { cls: '', node: 'aus' };
  if (p.solution && isGood(q)) return { cls: 'ok', node: ic('checkCircle', 16), tip: p.solution.check ? `Kalibriert, Kontrollfehler ${nf(p.solution.check.rms)} px` : `Kalibriert, Reprojektionsfehler ${nf(p.solution.rms)} px` };
  if (p.solution) return { cls: 'warn', node: ic('alert', 16), tip: QUALITY_TEXT[q] || 'Unsicher' };
  return { cls: '', node: n ? `${n} / 4` : '' };
}

/** Bild eines Projektors schwarz schalten. only: nur dieser bleibt an (alle anderen schwarz), nochmals = alle wieder an. */
function toggleDark(p, only = false) {
  const ids = S.project.projectors.map((x) => x.id);
  if (only) {
    const soloNow = !S.dark.has(p.id) && ids.every((id) => id === p.id || S.dark.has(id));
    S.dark = soloNow ? new Set() : new Set(ids.filter((id) => id !== p.id));
    toast(soloNow ? 'Alle Projektoren wieder an' : `${displayName(p)} · Nur dieser Projektor an`);
  } else {
    if (S.dark.has(p.id)) S.dark.delete(p.id); else S.dark.add(p.id);
    toast(`${displayName(p)} · ${S.dark.has(p.id) ? 'Bild aus' : 'Bild an'}`);
  }
  refresh();
}
const darkTip = (dark) => [dark ? 'Bild ist aus, Klick schaltet es wieder an (B)' : 'Bild dieses Projektors aus (B)',
  api.platform === 'darwin' ? '⌥-Klick: nur diesen Projektor zeigen' : 'Alt-Klick: nur diesen Projektor zeigen',
  'Gilt nur bis zum Beenden, Kalibrierung und Überblendung bleiben unverändert.'].map(tr).join(' ');

function projRow(p) {
  const i = indexOf(p);
  const st = statusOf(p);
  const dark = S.dark.has(p.id);
  return el('div', { class: `proj-row ${p.id === S.activeId ? 'active' : ''} ${p.enabled ? '' : 'disabled'} ${dark ? 'dark' : ''}`, onclick: () => selectProjector(p.id), role: 'button', tabindex: 0, 'aria-label': displayName(p),
    draggable: 'true', ondragstart: (e) => { S.dragProj = p.id; e.dataTransfer.setData('text/x-projector', p.id); e.dataTransfer.effectAllowed = 'move'; }, ondragend: () => { S.dragProj = null; document.querySelectorAll('.proj-group.drop').forEach((x) => x.classList.remove('drop')); } },
    el('span', { class: 'badge', style: `background:${p.color}` }, String(i + 1)),
    el('span', { class: 't' }, el('span', { class: 'name' }, displayName(p)), el('span', { class: 'sub' }, outputLabel(p))),
    el('span', { class: `st ${st.cls}`, 'data-tip': st.tip }, st.node),
    el('button', { class: `icon-btn dark-btn ${dark ? 'on' : ''}`, 'data-tip': darkTip(dark), 'aria-label': dark ? 'Bild an' : 'Bild aus', 'aria-pressed': dark ? 'true' : 'false',
      html: icon(dark ? 'monitorOff' : 'monitor', 14), onclick: (e) => { e.stopPropagation(); toggleDark(p, e.altKey); } }));
}

function renderProjList() {
  const ps = S.project.projectors;
  S.project.groups = groupsOf(S.project);
  $('#projLists').replaceChildren(...S.project.groups.map((g) => {
    const members = ps.filter((p) => (p.ring || '') === g);
    const editing = S.editGroup === g;
    const label = editing
      ? el('input', { class: 'side-label-edit', value: groupLabel(g), 'aria-label': 'Gruppenname',
        onkeydown: (e) => { if (e.key === 'Enter') e.target.blur(); if (e.key === 'Escape') { S.editGroup = null; refresh(); } e.stopPropagation(); },
        onblur: (e) => renameGroup(g, e.target.value) })
      : el('div', { class: 'side-label', ondblclick: () => { S.editGroup = g; refresh(); } },
        el('span', {}, groupLabel(g)),
        el('span', { class: 'acts' },
          iconBtn('edit', 'Gruppe umbenennen', () => { S.editGroup = g; refresh(); }),
          members.length ? null : iconBtn('close', 'Leere Gruppe entfernen', () => { S.project.groups = S.project.groups.filter((x) => x !== g); markDirty(); refresh(); })));
    return el('div', { class: 'proj-group', 'data-group': g,
      ondragover: (e) => { if (!S.dragProj) return; e.preventDefault(); e.currentTarget.classList.add('drop'); },
      ondragleave: (e) => { if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.classList.remove('drop'); },
      ondrop: (e) => {
        e.preventDefault(); e.currentTarget.classList.remove('drop');
        const p = ps.find((x) => x.id === S.dragProj);
        S.dragProj = null;
        if (!p || (p.ring || '') === g) return;
        pushUndo(); p.ring = g; markDirty(); refresh();
        toast(`${displayName(p)} → ${groupLabel(g)}`);
      } },
      label,
      members.length ? el('div', { class: 'proj-list' }, ...members.map(projRow)) : el('div', { class: 'proj-empty' }, 'Projektoren hierher ziehen'));
  }));
  if (S.editGroup != null) requestAnimationFrame(() => { const i = document.querySelector('.side-label-edit'); if (i && document.activeElement !== i) { i.focus(); i.select(); } });
  const add = $('#btnAddProj');
  add.hidden = ps.length >= MAX_PROJECTORS;
  const on = ps.filter((p) => p.enabled);
  const done = on.filter((p) => p.solution && isGood(S.results[p.id]?.quality)).length;
  $('#overall').replaceChildren(el('div', {}, `${done} von ${on.length} kalibriert`), el('div', { class: 'progress' }, el('i', { style: `width:${on.length ? (100 * done) / on.length : 0}%` })));
}

function renderGroupKey(t) {
  const v = t.trim();
  return v === tr('Innenring') || v === 'Innenring' ? 'innen' : v === tr('Außenring') || v === 'Außenring' ? 'außen' : v;
}
function renameGroup(g, text) {
  S.editGroup = null;
  const k = renderGroupKey(text);
  if (!k || k === g) return refresh();
  if (S.project.groups.includes(k)) { toast('Diese Gruppe gibt es schon.'); return refresh(); }
  pushUndo();
  for (const p of S.project.projectors) if ((p.ring || '') === g) p.ring = k;
  S.project.groups = S.project.groups.map((x) => (x === g ? k : x));
  markDirty(); refresh();
}
function addGroup() {
  let n = 1;
  while (S.project.groups.includes(`${tr('Gruppe')} ${n}`)) n++;
  const g = `${tr('Gruppe')} ${n}`;
  S.project.groups.push(g);
  S.editGroup = g;
  markDirty(); refresh();
}

function renderModes() {
  const ps = S.project.projectors.filter((p) => p.enabled);
  const done = {
    setup: !!S.model && S.project.outputs.some((o) => o.displayId != null),
    calibrate: ps.length > 0 && ps.every((p) => p.solution && isGood(S.results[p.id]?.quality)),
    blend: !!S.blendSeen && ps.filter((p) => p.solution).length > 1,
    output: false,
  };
  document.querySelectorAll('#modes button').forEach((b) => b.classList.toggle('done', done[b.dataset.mode] && !b.classList.contains('on')));
}

function renderDocState() {
  $('#projectName').textContent = tr(S.project.name);
  $('#docState').textContent = tr(S.dirty ? (S.projectPath ? 'Bearbeitet' : 'Automatisch gesichert') : S.projectPath ? 'Gespeichert' : '');
}

// ---------- 1 Einrichten
function quadDiagram(o) {
  if (o.solo) {
    const p = active();
    return el('div', { class: 'quad', style: 'grid-template-columns:1fr' }, el('span', { style: `background:${p.color}` }, String(indexOf(p) + 1)));
  }
  const { rows, cols } = layoutOf(o);
  const ps = S.project.projectors.filter((p) => p.output === o.id);
  const n = rows * cols;
  const cells = Array.from({ length: n }, (_, q) => {
    const p = ps.find((x) => (n === 1 ? true : x.quadrant % n === q));
    return el('span', { style: p ? `background:${p.color}` : 'background:var(--bg-select)' }, p ? String(indexOf(p) + 1) : '');
  });
  return el('div', { class: 'quad', style: `grid-template-columns:repeat(${cols},1fr);grid-template-rows:repeat(${rows},1fr)` }, ...cells);
}

/**
 * Schnelle Zuordnung: Felder eines Ausgangs als Knöpfe. Ein Klick legt den gewählten Projektor
 * in dieses Feld (ein Projektor dort tauscht den Platz) und wählt den nächsten Projektor.
 * So sind 8 Projektoren mit 8 Klicks zugeordnet.
 */
function quadPicker(o) {
  const { rows, cols } = layoutOf(o);
  const n = rows * cols;
  const ap = active();
  const cells = Array.from({ length: n }, (_, q) => {
    const p = S.project.projectors.find((x) => x.output === o.id && (n === 1 || x.quadrant % n === q));
    const here = p === ap;
    const where = n > 1 ? `${o.name} · ${cellName(o, q)}` : o.name;
    return el('button', {
      type: 'button', class: here ? 'cur' : '', style: p ? `background:${p.color}` : null,
      'data-tip': here ? `${displayName(ap)} · ${where}` : `${displayName(ap)} → ${where}`,
      'aria-label': p ? `${where}: ${displayName(p)}` : `${where}: frei`,
      onclick: () => {
        if (here) return;
        pushUndo();
        const other = assignCell(S.project, ap.id, o.id, q);
        markDirty();
        const list = S.project.projectors.filter((x) => x.enabled);
        const next = list[(list.indexOf(ap) + 1) % list.length];
        toast(other ? `${displayName(ap)} → ${where} · ${displayName(other)} tauscht den Platz` : `${displayName(ap)} → ${where}`);
        if (next && next !== ap) selectProjector(next.id); else refresh();
      },
    }, p ? String(indexOf(p) + 1) : '');
  });
  return el('div', { class: 'quad pick', style: `grid-template-columns:repeat(${cols},1fr);grid-template-rows:repeat(${rows},1fr)` }, ...cells);
}

/** Merkmal eines Bildschirms, das auch nach Neustart oder Umstecken gleich bleibt. */
const displayKey = (d) => d && `${d.label}|${d.pixelSize.width}x${d.pixelSize.height}`;

/** Bildschirm für einen Ausgang setzen. Hat ihn schon ein anderer Ausgang, werden die beiden getauscht. */
async function assignDisplay(o, displayId) {
  const old = o.displayId;
  const other = displayId != null ? S.project.outputs.find((x) => x !== o && x.displayId === displayId) : null;
  const wasOpen = S.openOutputs.size > 0;
  if (wasOpen) {
    if (old != null) await api.closeOutput(old);
    if (other && displayId != null) await api.closeOutput(displayId);
  }
  o.displayId = displayId;
  o.displayKey = displayKey(S.displays.find((d) => d.id === displayId)) || null;
  if (other) { other.displayId = old; other.displayKey = displayKey(S.displays.find((d) => d.id === old)) || null; }
  if (wasOpen) {
    if (o.displayId != null) await api.openOutput(o.displayId, o.id);
    if (other?.displayId != null) await api.openOutput(other.displayId, other.id);
    await syncOpenOutputs();
  }
  if (other) toast(`${o.name} und ${other.name} haben die Bildschirme getauscht.`);
  markDirty();
  refresh();
}

/** Nach dem An- oder Abstecken: Ausgänge über ihr Merkmal wiederfinden, fehlende schließen, zurückgekehrte öffnen. */
let displaysBusy = null, displaysAgain = false;
async function displaysChanged() {
  // nie zwei Durchläufe gleichzeitig, weitere Meldungen währenddessen zu einem zusammenfassen
  if (displaysBusy) { displaysAgain = true; return displaysBusy; }
  displaysBusy = (async () => {
    do { displaysAgain = false; await displaysChangedOnce(); } while (displaysAgain);
  })();
  try { await displaysBusy; } finally { displaysBusy = null; }
}
async function displaysChangedOnce() {
  S.displays = await api.listDisplays();
  for (const o of S.project.outputs) {
    if (isRemote(o)) continue;
    if (o.displayId != null && S.displays.some((d) => d.id === o.displayId)) continue;
    const again = o.displayKey && S.displays.find((d) => displayKey(d) === o.displayKey && !S.project.outputs.some((x) => x !== o && x.displayId === d.id));
    if (o.displayId != null && S.openOutputs.has(o.displayId)) await api.closeOutput(o.displayId);
    if (again) o.displayId = again.id;
  }
  if (S.outputsWanted) {
    for (const o of S.project.outputs) {
      // angehaltene (instabile) Bildschirme erst nach „Erneut versuchen“ wieder öffnen, sonst beginnt das Flackern von vorn
      if (!isRemote(o) && o.displayId != null && !S.unstableDisplays.has(o.displayId) && S.displays.some((d) => d.id === o.displayId)) await api.openOutput(o.displayId, o.id);
    }
  }
  await syncOpenOutputs();
  refresh();
}

/** Hinweis: ein Bildschirm meldet sich ständig neu an (meist 60 Hz über den Videowand-Controller). Kurz, Einzelheiten im Info-Knopf. Bleibt stehen, bis er geschlossen wird. */
function displayAlertText(info) {
  const mac = api.platform === 'darwin';
  const where = mac ? 'Systemeinstellungen → Bildschirme → Bildwiederholrate' : 'Einstellungen → System → Anzeige → Erweiterte Anzeige → Bildwiederholfrequenz';
  return {
    title: 'Signal instabil, Ausgabe angehalten',
    fix: !info.hz || info.hz > 30 ? 'Auf 30 Hz stellen, dann erneut versuchen.' : 'Kabel und Controller prüfen, dann erneut versuchen.',
    tip: `${tr('Der Bildschirm meldet sich ständig neu an, meist bei 4K mit 60 Hz über den Videowand-Controller.')} ${tr(where)}`,
  };
}
function renderDisplayAlert() {
  const box = $('#displayAlert');
  if (!box) return;
  const list = [...S.unstableDisplays.values()];
  if (!list.length) { box.classList.add('hidden'); box.replaceChildren(); return; }
  const t = displayAlertText(list[0]);
  const names = list.map((x) => x.label).filter(Boolean).join(', ');
  box.replaceChildren(el('div', { class: 'status warn' }, el('div', { class: 'head' }, el('div', { class: 'ic-wrap', html: icon('alert', 16) }),
    el('div', {},
      el('div', { class: 'ttl' }, el('b', {}, tr(t.title)), infoBtn(t.tip)),
      el('span', {}, names ? `${names}: ${tr(t.fix)}` : tr(t.fix)),
      el('div', { class: 'acts' },
        el('button', { class: 'btn', id: 'btnDisplayRetry', onclick: () => { S.unstableDisplays.clear(); renderDisplayAlert(); toggleOutputs(true); } }, 'Erneut versuchen'),
        el('button', { class: 'btn', id: 'btnDisplayGuardOff', 'data-tip': 'Ausgänge bleiben offen, auch wenn sich der Bildschirm oft neu anmeldet. Wieder einschalten unter „Ausgabe“ → „Signal überwachen“.', onclick: () => setDisplayGuard(false, true) }, 'Nicht mehr warnen'),
        el('button', { class: 'btn', id: 'btnDisplayAlertClose', onclick: () => { S.unstableDisplays.clear(); renderDisplayAlert(); } }, 'Schließen'))))));
  box.classList.remove('hidden');
}
/** Überwachung an/aus (gilt für diesen Rechner, nicht für das Projekt). Beim Ausschalten angehaltene Ausgänge wieder öffnen. */
async function setDisplayGuard(on, reopen = false) {
  S.displayGuard = await api.setDisplayGuard(on);
  if (!S.displayGuard) {
    const had = S.unstableDisplays.size > 0;
    S.unstableDisplays.clear();
    renderDisplayAlert();
    if (had && reopen && S.outputsWanted) { await toggleOutputs(true); toast('Warnung „Signal instabil“ ausgeschaltet. Wieder einschalten unter „Ausgabe“ → „Signal überwachen“.'); return; }
  }
  refresh();
}
function displayUnstable(info) {
  if (S.displayGuard === false) return;
  S.unstableDisplays.set(info.id, info);
  renderDisplayAlert();
  displaysChanged();
}

/**
 * Maus auf das Bild des gewählten Projektors setzen (Testausgang bevorzugt): auf den Bildpunkt
 * image = [u, v] in Projektorpixeln, sonst auf die Bildmitte. Nur bei geöffneten Ausgängen auf diesem Rechner.
 */
function mouseToProjector(image = null) {
  if (!S.project.view.mouseFollow || !S.openOutputs.size) return;
  const p = active();
  const solo = S.project.outputs.find((o) => o.solo && o.displayId != null && S.openOutputs.has(o.displayId));
  const o = solo || S.project.outputs.find((x) => x.id === p.output && !isRemote(x) && x.displayId != null && S.openOutputs.has(x.displayId));
  const d = o && S.displays.find((x) => x.id === o.displayId);
  if (!d) return;
  const [W, H] = p.resolution;
  // nie in den Teil des Signals, den der Projektor abschneidet (Bildmodus Zoom/Nativ): dort wäre die Maus unsichtbar
  let [u, v] = clampToVisible(...(image || [W / 2, H / 2]), W, H, lensFor(p, S.project).visible, 0.01 * W);
  // Feinkorrektur verschiebt den Punkt auf dem Ausgang
  if (image && !isIdentity(p.warp)) { const [fu, fv] = forward(p.warp, u / W, v / H); u = fu * W; v = fv * H; }
  const at = imageToScreen(d.bounds, quadrantRect(o, p.quadrant), u, v, W, H);
  api.moveCursor(at.x, at.y).then((r) => {
    // nur einmal je Sitzung melden, sonst kommt bei jedem Punkt dieselbe Meldung
    if (r?.ok === false && !S.cursorFailed) { S.cursorFailed = true; toast(`Maus springt mit: Zeiger ließ sich nicht setzen (${r.error})`); }
  }, () => {});
}
/** Nach dem Setzen eines Punkts im Modell: kurz warten, dann die Maus auf seine Stelle am Projektor setzen. */
let mouseTimer = 0;
function mouseToPointSoon(pt) {
  clearTimeout(mouseTimer);
  if (!S.project.view.mouseFollow || !S.openOutputs.size || !pt?.image) return;
  mouseTimer = setTimeout(() => { if (activePoint() === pt) mouseToProjector(pt.image); }, 250);
}

/** „Projektor 1 bis 4“ bei durchgehender Folge, sonst „Projektoren 1, 3, 9“. */
function numberList(ns) {
  if (ns.length === 1) return `Projektor ${ns[0]}`;
  const contiguous = ns.every((n, i) => !i || n === ns[i - 1] + 1);
  return contiguous ? `Projektor ${ns[0]} bis ${ns[ns.length - 1]}` : `Projektoren ${ns.join(', ')}`;
}
// ------------------------------------------------------------------ Mehrere Rechner
const clusterClient = (id) => S.cluster.clients.find((c) => c.id === id);
const fmtMB = (b) => `${nf(b / 1048576, b < 10485760 ? 1 : 0)} MB`;

/** Ausgang auf einen Rechner legen ('' = dieser Rechner). */
async function setOutputHost(o, host) {
  if ((o.host || '') === host) return;
  pushUndo();
  if (!o.host && o.displayId != null && S.openOutputs.has(o.displayId)) { await api.closeOutput(o.displayId); await syncOpenOutputs(); }
  if (host) { o.host = host; o.hostName = clusterClient(host)?.name || host; o.hostDisplay = clusterClient(host)?.displays?.[0]?.id ?? null; }
  else { delete o.host; delete o.hostName; delete o.hostDisplay; }
  if (outputsOn()) await toggleOutputs(true);
  markDirty(); refresh();
}
function setHostDisplay(o, id) {
  o.hostDisplay = id;
  if (outputsOn()) toggleOutputs(true);
  markDirty(); refresh();
}

async function setClusterRole(role) {
  if (role === S.cluster.role) return;
  if (outputsOn()) await toggleOutputs(false);
  S.cluster = { ...S.cluster, ...(await api.clusterSetRole(role)) };
  S.remoteOn = false;
  if (role === 'master') checkFirewall();
  refresh();
  renderClusterSheet();
}

function clusterStatusText(st) {
  if (!st) return 'wartet auf Meldung';
  const parts = [];
  if (st.offset != null) parts.push(`Uhr ±${nf(Math.max(0.1, st.error), 1)} ms`);
  const f = st.files;
  if (f?.total) parts.push(f.done === f.total ? `${f.total} Dateien bereit` : `Dateien ${f.done} von ${f.total} · ${Math.round((100 * f.bytes) / Math.max(1, f.totalBytes))} %`);
  if (st.outputs?.length) parts.push(`zeigt ${st.outputs.map((x) => `HDMI ${x.split('@')[0]}`).join(', ')}`);
  return parts.join(' · ') || 'verbunden';
}

/** macOS: Firewall des Hauptrechners prüfen (nur in der fertigen App, kostet ein paar ms). */
async function checkFirewall() {
  S.cluster.firewall = await api.clusterFirewall();
  if (S.mode === 'setup') refresh();
}

/** Hinweise, wenn macOS den Verbund sperrt. kind: localNetwork | firewall | timeout | refused | unreachable */
function clusterHint(kind) {
  const H = {
    localNetwork: ['macOS sperrt das lokale Netz', 'Systemeinstellungen → Datenschutz & Sicherheit → Lokales Netzwerk → „Projection Studio“ einschalten. Danach die App neu starten.', 'Einstellungen öffnen', () => api.localNetworkSettings()],
    firewall: ['Firewall blockiert Ausgaberechner', 'Die macOS-Firewall lässt keine Verbindungen zu dieser App zu. „Freigeben“ trägt die App als erlaubt ein (fragt nach dem Admin-Passwort).', 'Freigeben …', async () => { S.cluster.firewall = await api.clusterFirewallAllow(); refresh(); if (S.cluster.firewall && !S.cluster.firewall.ok) toast('Firewall-Freigabe hat nicht geklappt.'); }],
    timeout: ['Hauptrechner antwortet nicht', 'Meist blockiert dort die Firewall. Am Hauptrechner unter Einrichten → Mehrere Rechner auf „Freigeben“ klicken. Sonst Adresse und Netz prüfen.'],
    refused: ['Verbindung abgelehnt', 'Unter dieser Adresse läuft die App nicht als Hauptrechner.'],
    unreachable: ['Hauptrechner nicht erreichbar', 'Adresse und Netzwerkkabel prüfen.'],
  }[kind];
  if (!H) return null;
  return el('div', { class: 'status bad cl-hint', 'data-hint': kind }, el('div', { class: 'head' }, el('div', { class: 'ic-wrap', html: icon('alert', 16) }),
    el('div', {}, el('b', {}, H[0]), el('span', {}, H[1])),
    H[2] ? el('button', { class: 'btn', onclick: H[3] }, H[2]) : null));
}

function clusterGroup() {
  const c = S.cluster;
  const rows = [
    el('div', { class: 'r wide' }, el('div', { class: 'seg fill seg-role', role: 'radiogroup', 'aria-label': 'Rolle dieses Rechners' },
      ...[['solo', 'Nur dieser'], ['master', 'Hauptrechner'], ['client', 'Ausgaberechner']].map(([k, l]) => el('button', { class: c.role === k ? 'on' : '', 'data-role': k, onclick: () => setClusterRole(k) }, l)))),
  ];
  if (c.role === 'master') {
    if (c.problem === 'localNetwork') rows.push(clusterHint('localNetwork'));
    if (c.firewall && !c.firewall.ok) rows.push(clusterHint('firewall'));
    else if (c.firewall?.on) rows.push(r('macOS-Firewall', el('span', { class: 'muted' }, 'an, App freigegeben')));
    if (!c.clients.length) rows.push(el('div', { class: 'empty-note' }, 'Noch kein Ausgaberechner verbunden.'));
    for (const cl of c.clients) {
      rows.push(el('div', { class: 'r' }, el('div', { class: 'lbl', style: 'gap:10px' }, el('span', { class: 'led on' }),
        el('span', {}, cl.name, el('span', { class: 'sub' }, `${cl.address} · ${clusterStatusText(cl.status)}`)))));
    }
  }
  return rows;
}

/** Ausgaberechner: die ganze Oberfläche ist durch diese Statusseite ersetzt. */
function renderClusterSheet() {
  const sh = $('#clusterSheet');
  if (S.cluster.role !== 'client') { sh.classList.add('hidden'); return; }
  sh.classList.remove('hidden');
  const st = S.cluster.status || {};
  const masters = S.cluster.masters || [];
  const conn = st.connected;
  const f = st.files || { total: 0 };
  const outs = (st.outputs || []).map((x) => { const [o, d] = x.split('@'); return { o, d: (st.displays || []).find((y) => String(y.id) === d) }; });
  let addr = st.address || '';
  sh.replaceChildren(el('div', { class: 'sheet cluster' },
    el('div', { class: 'cl-head' }, el('div', { class: 'ci', html: icon('monitor', 28) }),
      el('div', {}, el('h1', {}, 'Ausgaberechner'), el('p', { class: 'lead' }, conn ? `Verbunden mit ${st.masterName || st.address}` : st.address ? `Verbinde mit ${st.address} …` : 'Suche Hauptrechner im Netz …'))),
    !conn && st.problem ? clusterHint(st.problem) : null,
    el('div', { class: 'group' },
      r('Hauptrechner', el('span', { class: `cl-state ${conn ? 'ok' : ''}` }, el('span', { class: `led ${conn ? 'on' : ''}` }), conn ? `${st.masterName} · ${st.address}` : 'nicht verbunden')),
      r('Uhrabgleich', el('span', { class: 'muted' }, st.offset != null ? `±${nf(Math.max(0.1, st.error), 1)} ms` : '–'), { tip: 'Abweichung der Uhr zum Hauptrechner. Darüber starten alle Rechner die Videos gleichzeitig. Ohne Genlock bleibt bis zu etwa ein Bild Versatz.' }),
      r('Dateien', el('span', { class: 'muted' }, f.total ? (f.done === f.total ? `${f.total} bereit · ${fmtMB(f.totalBytes)}` : `${f.done} von ${f.total} · ${fmtMB(f.bytes)} von ${fmtMB(f.totalBytes)}`) : '–'), { tip: 'Modell und Videos werden einmal auf diesen Rechner kopiert. Bis dahin werden Videos über das Netz gestreamt.' }),
      r('Zeigt', el('span', { class: 'muted' }, outs.length ? outs.map(({ o, d }) => `HDMI ${o} → ${d?.label || '?'}`).join(', ') : 'nichts'), { tip: 'Zuordnung am Hauptrechner unter „Einrichten“' })),
    el('div', { class: 'group' },
      ...masters.map((m) => r(m.name, el('button', { class: `btn ${m.address === st.address ? 'on' : ''}`, onclick: async () => { await api.clusterConnect(m.address); } }, m.address === st.address ? 'Gewählt' : 'Verbinden'), { sub: m.address })),
      r('Adresse', el('div', { style: 'display:flex;gap:6px;width:100%' },
        input(addr, (v) => { addr = v; }, 'text', { 'aria-label': 'Adresse des Hauptrechners', placeholder: '192.168.1.10', id: 'clAddr' }),
        el('button', { class: 'btn', id: 'clConnect', onclick: () => api.clusterConnect(addr) }, 'Verbinden')), { tip: 'Nur nötig, wenn der Hauptrechner nicht von selbst erscheint, z. B. in einem anderen Teilnetz.' }),
      r('Diese Bildschirme', el('span', { class: 'muted' }, (st.displays || []).map((d) => `${d.label} (${d.pixelSize.width} × ${d.pixelSize.height})`).join(', ') || '–'))),
    el('div', { class: 'act' },
      el('button', { class: 'link', onclick: async () => { const n = await api.clusterClearCache(); toast(`${n} alte Dateien gelöscht`); } }, 'Zwischenspeicher leeren'),
      el('button', { class: 'btn', id: 'clLeave', onclick: () => setClusterRole('solo') }, 'Verbund verlassen'))));
}

/** Schnellwahl: Projektoren über Video-Wall-Controller oder direkt, je HDMI-Ausgang einer. */
function connectionRow(after = () => {}) {
  const cur = connectionOf(S.project);
  const n = S.project.projectors.filter((p) => p.enabled).length;
  const pick = (kind) => {
    if (kind === cur) return;
    pushUndo();
    const without = setConnection(S.project, kind);
    markDirty(); refresh(); after();
    toast(without ? `Höchstens ${MAX_VIDEO_OUTPUTS} HDMI-Ausgänge: ${without} Projektoren ohne Ausgang.` : kind === 'direct' ? 'Je HDMI-Ausgang ein Projektor.' : 'Je HDMI-Ausgang vier Projektoren (2 × 2).');
  };
  return el('div', { class: 'r wide' }, el('div', { class: 'seg fill seg-conn', role: 'radiogroup', 'aria-label': 'Anschluss' },
    el('button', { class: cur === 'controller' ? 'on' : '', 'data-conn': 'controller', 'data-tip': 'Ein Video-Wall-Controller (z. B. LogiLink HD0054) verteilt jeden HDMI-Ausgang auf vier Projektoren.', onclick: () => pick('controller') }, 'Über Controller'),
    el('button', { class: cur === 'direct' ? 'on' : '', 'data-conn': 'direct', 'data-tip': n > MAX_VIDEO_OUTPUTS ? `Höchstens ${MAX_VIDEO_OUTPUTS} HDMI-Ausgänge, also ${MAX_VIDEO_OUTPUTS} von ${n} Projektoren.` : 'Jeder Projektor hängt an einem eigenen HDMI-Ausgang.', onclick: () => pick('direct') }, 'Direkt, je Ausgang einer')));
}

function outputRows({ solo = true } = {}) {
  const dispOpts = (list) => [['', 'Kein Bildschirm'], ...list.map((d) => [d.id, `${d.label} · ${d.pixelSize.width} × ${d.pixelSize.height}${d.hz ? ` · ${d.hz} Hz` : ''}`])];
  const opts = dispOpts(S.displays);
  const hosts = isMaster() ? [['', 'Dieser Rechner'], ...S.cluster.clients.map((c) => [c.id, c.name])] : null;
  return S.project.outputs.filter((o) => solo || !o.solo).map((o) => {
    const ps = S.project.projectors.filter((p) => p.output === o.id).map((p) => indexOf(p) + 1);
    const remote = isRemote(o);
    const cl = remote ? clusterClient(o.host) : null;
    const d = remote ? cl?.displays?.find((x) => x.id === o.hostDisplay) : S.displays.find((x) => x.id === o.displayId);
    const L = layoutOf(o);
    // passt die Auflösung zur Aufteilung? (je Feld eine Projektorauflösung)
    const first = S.project.projectors.find((p) => p.output === o.id);
    const want = !o.solo && first ? [L.cols * first.resolution[0], L.rows * first.resolution[1]] : null;
    const mismatch = d && want && (d.pixelSize.width !== want[0] || d.pixelSize.height !== want[1]);
    const sub = o.solo ? '' : ps.length ? numberList(ps) : 'nicht belegt';
    return el('div', { class: 'r stack' },
      el('div', { class: 'lbl', style: 'gap:10px' }, o.solo ? quadDiagram(o) : quadPicker(o),
        el('span', {}, o.name, sub ? el('span', { class: 'sub' }, sub) : null,
          mismatch ? el('span', { class: 'sub', style: 'color:var(--warn)' }, `Bildschirm hat ${d.pixelSize.width} × ${d.pixelSize.height}, erwartet ${want[0]} × ${want[1]}`) : null),
        o.solo ? infoBtn('Optional, nur als Hilfe beim Kalibrieren: zeigt immer den Projektor, der gerade links gewählt ist, im ganzen Bild. Ein fest angeschlossener Projektor bekommt dagegen einen normalen HDMI-Ausgang mit „1 Projektor“.') : null),
      hosts && !o.solo && (hosts.length > 1 || o.host) ? el('div', { class: 'ctl' },
        select(o.host && !cl ? [...hosts, [o.host, `${o.hostName || o.host} (nicht verbunden)`]] : hosts, o.host || '', (v) => setOutputHost(o, v), { 'aria-label': `Rechner für ${o.name}`, class: 'sel-host' })) : null,
      el('div', { class: 'ctl' },
        remote
          ? select(dispOpts(cl?.displays || []), o.hostDisplay ?? '', (v) => setHostDisplay(o, v ? Number(v) : null), { 'aria-label': `Bildschirm für ${o.name}` })
          : select(opts, o.displayId ?? '', (v) => assignDisplay(o, v ? Number(v) : null), { 'aria-label': `Bildschirm für ${o.name}` }),
        o.solo ? null : select(Object.entries(LAYOUTS).map(([k, x]) => [k, x.label]), o.layout, (v) => {
          pushUndo();
          o.layout = v;
          const over = arrangeOutput(S.project, o.id);
          markDirty(); refresh();
          toast(over ? `${LAYOUTS[v].label}: nur ${cellCount(o)} Felder für ${ps.length} Projektoren. Überzählige teilen sich ein Feld.` : `${o.name}: Projektoren auf ${LAYOUTS[v].label} verteilt.`);
        }, { style: 'width:132px;flex:none', 'aria-label': 'Aufteilung', 'data-tip': 'Modus des Video-Wall-Controllers, z. B. 2 × 2 beim LogiLink HD0054. Die Projektoren werden der Reihe nach auf die Felder verteilt.' })));
  });
}

function modelRow() {
  const m = S.model;
  return el('div', { class: 'r sw' },
    el('div', { class: 'lbl', style: 'gap:10px' }, ic('model', 20),
      el('span', { style: 'overflow:hidden' }, el('span', { style: 'display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis', 'data-tip': S.project.model.name || '' }, S.project.model.name || 'Kein Modell'), el('span', { class: 'sub' }, m ? `${nf(m.triangles, 0, true)} Dreiecke · ${nf(m.featureVertices.length / 3, 0, true)} Ecken` : 'OBJ-Datei wählen'))),
    el('div', { class: 'ctl' }, el('button', { class: 'btn', onclick: chooseModel }, m ? 'Ändern …' : 'Wählen …')));
}

/** Zuordnung prüfen: Testbild „Nummer“ auf allen Projektoren; nochmal drücken stellt das vorige Testbild wieder her. */
function identOn() { return S.project.view.outputMode === 'ident' && outputsOn(); }
function toggleIdent() {
  const v = S.project.view;
  if (identOn()) v.outputMode = S.prevOutputMode && S.prevOutputMode !== 'ident' ? S.prevOutputMode : 'edges';
  else {
    if (v.outputMode !== 'ident') S.prevOutputMode = v.outputMode;
    v.outputMode = 'ident';
    if (!outputsOn()) toggleOutputs(true);
  }
  markDirty();
  refresh();
}
function identRow() {
  const on = identOn();
  return r('Zuordnung prüfen', el('button', { class: `btn ${on ? 'on' : ''}`, id: 'btnIdent', 'aria-pressed': String(on), onclick: toggleIdent }, ic('projector', 14), on ? 'Nummern ausblenden' : 'Nummern zeigen'),
    { tip: 'Füllt jeden Projektor vollflächig mit seiner Farbe und zeigt Name, Ausgang und Viertel. Schaltet die Ausgabe dafür ein. Entspricht dem Testbild „Nummer“ unter „Ausgabe“.' });
}

function renderSetup() {
  const p = active();
  const lens = lensFor(p, S.project);
  const o = S.project.outputs.find((x) => x.id === p.output);
  const set = (fn, solve = false) => { fn(); if (solve) scheduleSolve(p); markDirty(); refresh(); };
  put('#paneSetup', 
    gtitle('3D-Modell'),
    group(modelRow()),
    gtitle('Bildschirme', infoBtn('Jeder Ausgang der Grafikkarte wird in Viertel geteilt, jedes Viertel geht an einen Projektor. Zuordnen: links einen Projektor wählen und hier auf sein Feld klicken, danach ist der nächste Projektor dran. „Nummern zeigen“ füllt jeden Projektor mit seiner Farbe und Nummer. So sieht man, welcher Beamer welcher ist.')),
    group(connectionRow(), identRow(), ...outputRows(),
      S.project.outputs.filter((x) => !x.solo).length < MAX_VIDEO_OUTPUTS ? el('div', { class: 'r' }, el('div', { class: 'lbl' }),
        el('div', { class: 'ctl' }, el('button', { class: 'btn', id: 'btnAddOutput', onclick: () => { const o = addOutput(S.project); if (o) { markDirty(); refresh(); toast(`${o.name} angelegt`); } } }, ic('plus', 14), 'Ausgang hinzufügen'))) : null,
      r('Maus springt mit', switchCtl(!!S.project.view.mouseFollow, (v) => { S.project.view.mouseFollow = v; markDirty(); refresh(); }),
        { tip: 'Nach dem Klick ins Modell springt der Mauszeiger auf die Stelle des neuen Punkts am Ausgang, beim Wechsel des Projektors auf dessen Bild. So muss man die Maus auf den Projektionen nicht suchen. Auch über das Maus-Symbol in der 3D-Ansicht schaltbar.' })),
    gtitle('Mehrere Rechner', infoBtn('Weitere Rechner im selben Netz können Ausgänge übernehmen. Dort die App starten und „Ausgaberechner“ wählen, hier „Hauptrechner“. Projekt, Modell und Videos werden automatisch übertragen, die Wiedergabe läuft über eine gemeinsame Uhr. Ton kommt nur vom Hauptrechner.')),
    group(...clusterGroup()),
    gtitle(displayName(p)),
    group(
      r('Name', input(displayName(p), (v) => set(() => { p.name = v.trim() || `P${indexOf(p) + 1}`; }))),
      r('Verwenden', switchCtl(p.enabled, (v) => set(() => { p.enabled = v; }))),
      r('Gruppe', groupCtl(p, set), { tip: 'Überschrift in der Liste links, z. B. Innenring oder Wand Nord. Projektoren mit gleicher Gruppe stehen zusammen.' }),
      r('Ausgang', select([...S.project.outputs.filter((x) => !x.solo).map((x) => [x.id, x.name]), ['', 'Keiner']], p.output, (v) => set(() => { p.output = v; }))),
      o && cellCount(o) > 1 ? r('Bildbereich', select(Array.from({ length: cellCount(o) }, (_, i) => [i, cellName(o, i)]), p.quadrant % cellCount(o), (v) => set(() => { p.quadrant = Number(v); }))) : null,
      r('Auflösung', select(resolutionOptions(p), p.resolution.join('x'), (v) => {
        pushUndo();
        const [w, h] = v.split('x').map(Number);
        const sx = w / p.resolution[0], sy = h / p.resolution[1];
        for (const pt of p.points) if (pt.image) pt.image = [pt.image[0] * sx, pt.image[1] * sy];
        p.resolution = [w, h];
        p.solution = null;
        set(() => {}, true);
      }), { tip: 'Auflösung des Signals, das der Beamer bekommt, nicht die native Panelauflösung.' }),
    ),
    group(
      r('Projektor-Typ', typeSelect(p, (v) => {
        if (v === '__new') return newProjectorType(p);
        set(() => { p.lens = v; }, true);
      }), { tip: lens.note }),
      p.lens.startsWith('custom:') ? typeEditor(p) : null,
      imageModeRow(p, set),
      r('Montage', select([['auto', 'Automatisch'], ['normal', 'Achse unter dem Bild'], ['flipped', 'Achse über dem Bild']], p.mountMode, (v) => set(() => { p.mountMode = v; }, true)),
        { tip: 'Kurzdistanz-Beamer projizieren komplett auf eine Seite der Objektivachse. Je nach Menü-Einstellung (Decke/Tisch) liegt sie über oder unter dem Bild. Automatisch prüft beides.' }),
    ),
    gtitle('Planung', infoBtn('Position und Winkel von Hand vorgeben, um den Aufbau vorab im 3D-Modell zu sehen: Bildfläche und Überschneidungen mit den anderen Projektoren. Gilt nur, solange der Projektor nicht kalibriert ist. Danach zeigt das Modell die Kalibrierung, die Planung bleibt als gestrichelter Umriss zum Vergleich. Kalibrierung, Überblendung, Ausgänge und Export verändert die Planung nicht. Bei einem Spiegel zählt das Spiegelbild des Objektivs, also die Stelle hinter dem Spiegel.')),
    group(...planRows(p)),
    S.project.projectors.length > 1 ? el('div', { class: 'act' }, el('span', { class: 'hint' }, S.confirmRemove === p.id ? 'Punkte, Warp und Masken gehen verloren.' : ''),
      el('button', { class: `btn ${S.confirmRemove === p.id ? 'danger' : ''}`, id: 'btnRemoveProj', onclick: () => removeProjector(p) }, S.confirmRemove === p.id ? 'Wirklich entfernen' : 'Projektor entfernen …')) : null,
    more('setupAdv', 'TouchDesigner-Namen',
      group(
        r('Kamera', input(p.tdCamera, (v) => { p.tdCamera = v; markDirty(); }), { tip: 'Name des Camera COMP in TouchDesigner' }),
        r('Render', input(p.tdRender, (v) => { p.tdRender = v; markDirty(); }), { tip: 'Name des Render TOP, hinter den die Maske gehängt wird' }),
      )),
  );
}

/**
 * Planung: Position und Winkel von Hand (p.plan, siehe core/plan.js). Ändert nie p.solution
 * und startet keine Kalibrierung, nur die 3D-Ansicht zeigt sie.
 */
function planRows(p) {
  const pl = p.plan;
  const setPlan = (v) => { pushUndo(); p.plan = v; markDirty(); refresh(); };
  const defaultPlan = () => {
    if (p.solution) return planFromSolution(p.solution);
    const c = S.model?.center, y = S.model?.box.min.y;
    return { center: [c?.x || 0, (y ?? 0) - 1, c?.z || 0].map((v) => Math.round(v * 100) / 100), yaw: 0, pitch: 60, roll: 0 };
  };
  const rows = [r('Position planen', switchCtl(!!pl, (v) => setPlan(v ? defaultPlan() : null), { id: 'swPlan' }),
    { sub: pl && p.solution ? 'Kalibriert: im Modell gilt die Kalibrierung, die Planung ist gestrichelt.' : null })];
  if (!pl) return rows;
  const num = (v) => Number(String(v).replace(',', '.'));
  const m = (v) => { const t = Math.round(v * 1000) / 1000; return t.toFixed(Math.abs(t * 100 - Math.round(t * 100)) > 1e-6 ? 3 : 2); };
  const axis = (k, name) => input(m(pl.center[k]), (v) => { const x = num(v); if (Number.isFinite(x)) setPlan({ ...pl, center: pl.center.map((c, i) => (i === k ? x : c)) }); }, 'text', { inputmode: 'decimal', 'aria-label': `Geplant ${name} in Metern`, stepper: 0.01 });
  const angle = (k, label, tip, min = -180, max = 180) => r(label, input(String(Math.round((pl[k] || 0) * 10) / 10), (v) => { const x = num(v); if (Number.isFinite(x)) setPlan({ ...pl, [k]: Math.max(min, Math.min(max, x)) }); }, 'text', { inputmode: 'decimal', 'aria-label': `${label} in Grad`, stepper: 1, min, max, style: 'width:72px' }), { tip });
  const lens = lensFor(p, S.project);
  const others = S.project.projectors.filter((x) => x !== p && shownPose(x, S.project));
  const pivot = [S.model?.center.x || 0, 0, S.model?.center.z || 0];
  rows.push(
    el('div', { class: 'r stack' }, el('div', { class: 'lbl' }, el('span', {}, 'Position (m)'), infoBtn('Lage des Objektivs im Modell. Pfeile rechts oder ↑/↓ im Feld: 1 cm je Schritt, mit ⇧ 10 cm, mit ⌥ (Alt) 1 mm.')),
      el('div', { class: 'ctl' }, el('div', { class: 'pair' }, el('span', {}, 'X'), axis(0, 'X'), el('span', {}, 'Y'), axis(1, 'Y'), el('span', {}, 'Z'), axis(2, 'Z')))),
    angle('yaw', 'Richtung (°)', 'Wohin die Objektivachse waagerecht zeigt. 0° = entlang +Z, 90° = entlang +X.'),
    angle('pitch', 'Neigung (°)', '0° = waagerecht, 90° = senkrecht nach oben, negativ = nach unten.', -90, 90),
    angle('roll', 'Drehung (°)', 'Drehung des Bildes um die Objektivachse.'),
    r('Wurfverhältnis', input(String(pl.throw || lens.throwNominal), (v) => { const x = num(v); if (x > 0) setPlan({ ...pl, throw: x }); }, 'text', { inputmode: 'decimal', 'aria-label': 'Geplantes Wurfverhältnis', stepper: 0.01, min: 0.1, max: 10, style: 'width:72px' }),
      { tip: `Abstand geteilt durch Bildbreite. ${lens.throwMin.toFixed(2).replace('.', ',')} bis ${lens.throwMax.toFixed(2).replace('.', ',')} bei diesem Projektor-Typ. Die Lage der Objektivachse kommt aus Projektor-Typ und Montage.` }),
    others.length || p.solution ? r('Übernehmen von', select([['', 'Wählen …'], ...(p.solution ? [[p.id, 'Eigene Kalibrierung']] : []), ...others.map((x) => [x.id, `${displayName(x)} (${x.solution ? 'kalibriert' : 'geplant'})`])], '', (id) => {
      const src = S.project.projectors.find((x) => x.id === id);
      const s = src && shownPose(src, S.project);
      if (s) setPlan(planFromSolution(s));
    }, { id: 'selPlanFrom', 'aria-label': 'Übernehmen von' }), { tip: 'Position und Winkel eines anderen Projektors als Startwert nehmen, z. B. vom kalibrierten Nachbarn. Danach um die Modellmitte drehen.' }) : null,
    r('Um Modellmitte drehen', el('div', { style: 'display:flex;gap:6px' },
      el('button', { class: 'btn', id: 'btnPlanRotL', onclick: () => setPlan(rotatePlan(pl, -90, pivot)) }, '−90°'),
      el('button', { class: 'btn', id: 'btnPlanRotR', onclick: () => setPlan(rotatePlan(pl, 90, pivot)) }, '+90°')),
      { tip: 'Dreht Position und Richtung um die senkrechte Achse durch die Mitte des Modells. Praktisch bei Projektoren, die rings um eine Säule stehen.' }),
    !p.solution ? r('Für die Kalibrierung', el('button', { class: 'btn', id: 'btnPlanPrior', onclick: () => { pushUndo(); p.positionPrior = { center: [...pl.center], sigma: 0.5 }; scheduleSolve(p); markDirty(); refresh(); toast('Geplante Position als Standort vorgegeben (± 50 cm)'); } }, 'Als Standort vorgeben'),
      { tip: 'Übernimmt die geplante Position als ungefähren Standort unter „Kalibrieren“. Die Kalibrierung verwirft dann Lösungen, die weit davon entfernt liegen.' }) : null,
  );
  return rows;
}

/** Bildmodus am Projektor, nur wenn Signal und Panel nicht gleich sind (z. B. 1080p auf 1280 × 800). */
function imageModeRow(p, set) {
  const nat = nativeOf(p, S.project);
  if (!nat || (nat[0] === p.resolution[0] && nat[1] === p.resolution[1])) return null;
  return r('Bildmodus', select(IMAGE_MODES, p.imageMode || 'fit', (v) => set(() => { p.imageMode = v; }, true), { id: 'selImageMode' }),
    { tip: `So wie im Menü des Projektors unter Seitenverhältnis eingestellt. Panel ${nat[0]} × ${nat[1]}, Signal ${p.resolution[0]} × ${p.resolution[1]}. Bei Zoom und Nativ schneidet der Projektor einen Teil des Signals ab, das berücksichtigen Kalibrierung und Überblendung. „Voll“ (gestreckt) wird nicht unterstützt.` });
}

const RESOLUTIONS = [[1920, 1080], [1920, 1200], [1280, 800], [1280, 720], [1024, 768], [3840, 2160]];
function resolutionOptions(p) {
  const list = RESOLUTIONS.map((r) => r.join('x'));
  const spec = specOf(p);
  if (spec && !list.includes(spec.native.join('x'))) list.unshift(spec.native.join('x'));
  if (!list.includes(p.resolution.join('x'))) list.unshift(p.resolution.join('x'));
  return list.map((k) => [k, `${k.replace('x', ' × ')}${spec && k === spec.native.join('x') ? ' (nativ)' : ''}`]);
}
function specOf(p) {
  if (p.lens.startsWith('db:')) return PROJECTOR_DB.find((x) => x.id === p.lens.slice(3));
  if (p.lens.startsWith('custom:')) return S.project.projectorTypes.find((x) => x.id === p.lens.slice(7));
  return null;
}
/** Auswahl: allgemeine Voreinstellungen, Datenbank nach Hersteller, eigene Typen. */
function typeSelect(p, onchange) {
  const og = (label, opts) => el('optgroup', { label: tr(label) }, ...opts.map(([v, l]) => el('option', { value: v, selected: v === p.lens }, l)));
  const makers = [...new Set(PROJECTOR_DB.map((x) => x.maker))];
  return el('select', { onchange: (e) => onchange(e.target.value), 'aria-label': 'Projektor-Typ' },
    og('Allgemein', LENS_PRESETS.map((l) => [l.id, l.name])),
    ...makers.map((m) => og(m, PROJECTOR_DB.filter((x) => x.maker === m).map((x) => [`db:${x.id}`, `${x.maker} ${x.model}`]))),
    og('Eigene', [...S.project.projectorTypes.map((x) => [`custom:${x.id}`, x.model || 'Eigener Typ']), ['__new', 'Neu aus Datenblatt …']]));
}
function newProjectorType(p) {
  const base = specOf(p);
  const t = {
    id: `t${Date.now().toString(36)}`, maker: '', model: 'Eigener Projektor',
    native: base ? [...base.native] : [...p.resolution], throw: base ? [...base.throw] : [1.2, 1.6], zoom: 'optisch',
    axis: { kind: 'fixed', below: 0 }, offsetFormat: 'full', offsetValue: '100', source: '',
  };
  S.project.projectorTypes.push(t);
  p.lens = `custom:${t.id}`;
  S.ui = { ...(S.ui || {}), typeEdit: true };
  scheduleSolve(p); markDirty(); refresh();
}
/** Datenblattwerte eines eigenen Typs. Gilt für alle Projektoren mit diesem Typ. */
function typeEditor(p) {
  const t = specOf(p);
  if (!t) return null;
  const users = S.project.projectors.filter((x) => x.lens === p.lens);
  const changed = () => { for (const x of users) scheduleSolve(x); markDirty(); refresh(); };
  const num = (v, fn, attrs = {}) => input(v, (x) => { if (Number.isFinite(x) && x > 0) { fn(x); changed(); } }, 'number', { step: 'any', ...attrs });
  const shift = t.axis.kind === 'shift';
  const pct = (x) => Math.round(x * 1000) / 10;
  return more('typeEdit', 'Datenblatt', group(
    r('Name', input(t.model, (v) => { t.model = v.trim() || 'Eigener Projektor'; markDirty(); refresh(); })),
    r('Native Auflösung', el('div', { class: 'pair' }, num(t.native[0], (x) => { t.native[0] = Math.round(x); }, { 'aria-label': 'Breite' }), el('span', {}, '×'), num(t.native[1], (x) => { t.native[1] = Math.round(x); }, { 'aria-label': 'Höhe' }))),
    r('Wurfverhältnis', el('div', { class: 'pair' }, num(t.throw[0], (x) => { t.throw[0] = x; t.throw[1] = Math.max(t.throw[1], x); }, { 'aria-label': 'Wurfverhältnis von', stepper: 0.01 }), el('span', {}, 'bis'), num(t.throw[1], (x) => { t.throw[1] = Math.max(x, t.throw[0]); }, { 'aria-label': 'Wurfverhältnis bis', stepper: 0.01 })),
      { tip: 'Abstand geteilt durch Bildbreite, wie im Datenblatt (Wide bis Tele). Bei festem Objektiv beide Werte gleich.' }),
    r('Zoom', select([['optisch', 'Optisch'], ['digital', 'Digital'], ['fest', 'Kein Zoom']], t.zoom, (v) => { t.zoom = v; changed(); })),
    r('Objektivachse', select([['fixed', 'Fester Offset'], ['shift', 'Lens Shift']], t.axis.kind, (v) => {
      t.axis = v === 'shift' ? { kind: 'shift', v: [-0.5, 0.5], h: [-0.1, 0.1] } : { kind: 'fixed', below: offsetToBelow(t.offsetFormat || 'full', t.offsetValue || '100') || 0 };
      changed();
    }), { tip: 'Fester Offset: Beamer ohne Lens Shift, das Bild liegt immer gleich zur Objektivachse. Lens Shift: Bild lässt sich verschieben, dann den Bereich aus dem Datenblatt eintragen.' }),
    shift ? [
      r('Shift vertikal', el('div', { class: 'pair' }, num(pct(t.axis.v[0]) || 0.0001, (x) => { t.axis.v[0] = -Math.abs(x) / 100; }, { 'aria-label': 'nach unten, Prozent' }), el('span', {}, '% bis +'),
        num(pct(t.axis.v[1]) || 0.0001, (x) => { t.axis.v[1] = x / 100; }, { 'aria-label': 'nach oben, Prozent' }), el('span', {}, '%')),
        { tip: 'Verschiebung der Bildmitte in Prozent der Bildhöhe, nach unten und nach oben. Bei ±50 % beide Felder 50.' }),
      r('Shift horizontal', el('div', { class: 'pair' }, el('span', {}, '±'), num(pct(t.axis.h[1]) || 0.0001, (x) => { t.axis.h = [-x / 100, x / 100]; }, { 'aria-label': 'Prozent' }), el('span', {}, '%'))),
    ] : [
      r('Offset-Angabe', select(OFFSET_FORMATS, t.offsetFormat || 'full', (v) => { t.offsetFormat = v; t.offsetValue = v === 'ratio' ? '10:-1' : v === 'half' ? '100' : '100'; t.axis.below = offsetToBelow(v, t.offsetValue); changed(); }),
        { tip: 'Hersteller geben den Offset unterschiedlich an. 100 % volle Bildhöhe bzw. 0 % halbe Bildhöhe heißt: Achse an der Bildunterkante.' }),
      r('Offset', input(t.offsetValue ?? '100', (v) => { const b = offsetToBelow(t.offsetFormat || 'full', v); if (Number.isFinite(b)) { t.offsetValue = v; t.axis.below = b; changed(); } else toast('Offset nicht lesbar'); }, 'text', { 'aria-label': 'Offset' }),
        { sub: `Achse ${t.axis.below >= 0 ? `${nf(t.axis.below * 100, 0)} % der Bildhöhe unter dem Bild` : `${nf(-t.axis.below * 100, 0)} % über der Bildunterkante`}` }),
    ],
    r('Quelle', input(t.source || '', (v) => { t.source = v; markDirty(); }, 'text', { placeholder: 'z. B. Link zum Datenblatt' })),
  ));
}

/** Gruppe wählen oder neu benennen: Liste der vorhandenen plus freie Eingabe. */
function groupCtl(p, set) {
  const groups = [...new Set(S.project.projectors.map((x) => x.ring || ''))];
  const id = 'groupNames';
  return el('span', { style: 'display:contents' },
    input(groupLabel(p.ring), (v) => set(() => {
      const t = v.trim();
      p.ring = t === tr('Innenring') || t === 'Innenring' ? 'innen' : t === tr('Außenring') || t === 'Außenring' ? 'außen' : t;
    }), 'text', { list: id, 'aria-label': 'Gruppe' }),
    el('datalist', { id }, ...groups.map((g) => el('option', { value: groupLabel(g) }))));
}

function removeProjector(p) {
  if (S.confirmRemove !== p.id) {
    S.confirmRemove = p.id;
    refresh();
    setTimeout(() => { if (S.confirmRemove === p.id) { S.confirmRemove = null; refresh(); } }, 4000);
    return;
  }
  S.confirmRemove = null;
  const ps = S.project.projectors;
  const i = ps.indexOf(p);
  ps.splice(i, 1);
  delete S.results[p.id];
  undoStack.length = redoStack.length = 0; // Schnappschüsse beziehen sich auf die alte Liste
  S.activeId = ps[Math.min(i, ps.length - 1)].id;
  S.activePointId = null;
  markDirty();
  refresh();
  toast(`${displayName(p)} entfernt`);
}

// ---------- 2 Kalibrieren
function errClass(e) { return e < 3 ? 'e-ok' : e < 8 ? 'e-warn' : 'e-bad'; }

function statusCard(p) {
  const s = p.solution;
  const res = S.results[p.id] || {};
  const n = enabledPoints(p);
  let cls = '', head, sub, mark, headTip = null;
  if (s) {
    const good = isGood(res.quality);
    cls = good ? 'ok' : 'warn';
    mark = ic(good ? 'check' : 'alert', 16);
    // Mit Kontrollfehler (Punkte von Hand, je ohne den Punkt selbst gerechnet) steht der vorn: Er sagt, wie
    // weit das Bild im Raum danebenliegen kann. Der RMS allein misst nur die Passung an den Punkten.
    head = s.check ? `Kontrollfehler ${nf(s.check.rms)} px` : s.pointCount > p.points.length ? `Passung ${nf(s.rms)} px` : `Reprojektionsfehler ${nf(s.rms)} px (RMS)`;
    sub = `${tr(QUALITY_TEXT[res.quality] || 'Berechnet')} · ${s.check ? tr(`Passung ${nf(s.rms)} px`) : tr(`Projektorposition ± ${nf(s.sigmaCenter * 100, 0)} cm`)}`;
    headTip = s.check
      ? 'Kontrollfehler: Für jeden Punkt von Hand wird geschätzt, wie weit die Lösung ohne diesen Punkt an seiner Stelle danebenläge. Das zeigt, wie genau das Bild auch zwischen den Punkten sitzt. Passung: mittlere Abweichung an allen verwendeten Punkten. Sie ist immer kleiner, besonders mit wenigen Punkten oder mit Kamera-Punkten, und sagt allein wenig über die Lage im Raum.'
      : null;
  } else if (n >= 4) {
    mark = String(n); head = 'Rechnet …'; sub = res.message || '';
  } else {
    mark = String(n);
    head = n ? `Noch ${4 - n} ${4 - n === 1 ? 'Punkt' : 'Punkte'}` : 'Noch keine Punkte';
    sub = 'Ab 4 Punkten gibt es eine Lösung.';
  }
  const notes = (res.warnings || []).filter((w) => !(w.level === 'info' && /^Vorläufig/.test(w.text)));
  return el('div', { class: `status ${cls}` },
    el('div', { class: 'head' }, el('div', { class: 'ic-wrap' }, mark), el('div', {}, el('b', {}, head), el('span', {}, sub)), headTip ? infoBtn(headTip) : null),
    el('div', { class: 'steps', 'aria-hidden': 'true' }, ...Array.from({ length: 6 }, (_, i) => el('i', { class: i < n ? 'done' : '' }))),
    notes.length ? el('div', { class: 'notes' }, ...notes.map((w) => el('div', {}, w.level === 'warn' ? ic('alert', 14) : null, el('span', {}, w.text), w.detail ? infoBtn(w.detail) : null))) : null);
}

function renderCalibrate() {
  const p = active();
  const s = p.solution;
  const errs = new Map((s?.errors || []).map((e) => [e.id, e.error]));
  const rows = p.points.map((pt) => {
    const e = errs.get(pt.id);
    return el('div', { class: `r ${pt.id === S.activePointId ? 'active' : ''} ${pt.enabled ? '' : 'off'}`, onclick: () => selectPoint(pt.id) },  // nur auswählen: die Maus springt nur beim Klick in der 3D-Ansicht mit
      el('span', { class: 'pid' }, String(pt.id)),
      el('span', { class: 'nm' }, `Punkt ${pt.id}`, pt.snapped ? null : el('span', { class: 'sub' }, 'Freie Stelle, nicht eingerastet')),
      el('span', { class: 'err' }, e != null && pt.enabled ? [e >= 3 ? el('i', { class: errClass(e) }) : null, `${nf(e)} px`] : ''),
      el('input', { type: 'checkbox', 'aria-label': 'Punkt verwenden', 'data-tip': 'Punkt verwenden', checked: pt.enabled, onclick: (ev) => ev.stopPropagation(), onchange: (ev) => { pushUndo(); pt.enabled = ev.target.checked; if (pt.enabled) delete pt.coarse; scheduleSolve(p); markDirty(); refresh(); } }));
  });
  const tabs = el('div', { class: 'seg fill', role: 'tablist', style: 'margin:4px 0 8px' },
    ...[['points', 'Punkte'], ['warp', 'Feinkorrektur']].map(([k, l]) => el('button', { class: S.calTab === k ? 'on' : '', role: 'tab', 'data-cal': k, onclick: () => { S.calTab = k; if (k === 'warp') ensureWarp(p); refresh(); } }, l)));
  if (S.calTab === 'warp') return put('#paneCalibrate', tabs, warpPane(p));
  put('#paneCalibrate', tabs,
    statusCard(p),
    gtitle('Punkte',
      iconBtn('plus', 'Neuen Punkt hinzufügen: im Modell auf eine Ecke klicken', startAddPoint, { on: S.pendingAdd, id: 'btnAddPoint' }),
      iconBtn('edit', 'Gewählten Punkt im Modell neu setzen', () => { S.pendingRepick = !S.pendingRepick; S.pendingAdd = false; refresh(); }, { disabled: !activePoint(), on: S.pendingRepick, id: 'btnRepick' }),
      iconBtn('trash', 'Gewählten Punkt löschen (Entf)', deleteActivePoint, { disabled: !activePoint(), id: 'btnDeletePoint' })),
    rows.length ? el('div', { class: 'group plist' }, ...rows) : group(el('div', { class: 'empty-note' }, p.autoPoints?.length ? 'Die Kamera-Punkte werden verwendet. Punkte von Hand sind optional.' : 'Klicke im 3D-Modell auf eine Ecke, um den ersten Punkt zu setzen.')),
    p.points.length ? el('div', { style: 'padding:6px 4px 0' }, el('button', { class: 'link danger', id: 'btnClearPoints', onclick: clearPoints }, 'Alle Punkte löschen')) : null,
    group(r('Maus springt mit', switchCtl(!!S.project.view.mouseFollow, (v) => { S.project.view.mouseFollow = v; markDirty(); refresh(); }, { id: 'swMouseCal' }),
      { tip: 'Nach dem Klick ins Modell springt der Mauszeiger auf die Stelle des neuen Punkts am Ausgang. Dort klicken oder ziehen, dann mit der Maus zurück ins Modell.' })),
    ...cameraGroup(p),
    gtitle('Standort', infoBtn('Wo der Projektor ungefähr steht. Lösungen, die weiter als die dreifache Toleranz davon entfernt liegen, werden verworfen. So tauchen unsinnige Positionen nicht mehr auf. Bei einem Spiegel zählt das Spiegelbild des Objektivs, also die Stelle hinter dem Spiegel. Am einfachsten nach einer guten Kalibrierung „Übernehmen“ wählen und die Toleranz klein stellen.')),
    group(...positionRows(p)),
    more('calDetails', 'Details und Hilfen', more.apart,
      s ? group(
        r('Mittlerer Fehler', el('span', { class: 'muted' }, `${nf(s.rms, 2)} px`), { tip: 'Passung: mittlere Abweichung zwischen Lösung und allen verwendeten Punkten (RMS).' }),
        s.check ? r('Kontrollfehler', el('span', { class: 'muted' }, tr(`${nf(s.check.rms, 1)} px, größter ${nf(s.check.worst, 1)} px`)), { tip: 'An den Punkten von Hand, jeweils so, als wäre der Punkt nicht in der Lösung. Zeigt, wie genau das Bild im Raum sitzt.' }) : null,
        r('Positionsgenauigkeit', el('span', { class: 'muted' }, `± ${nf(s.sigmaCenter * 100, 1)} cm`)),
        r('Bildabdeckung', el('span', { class: 'muted' }, `${nf(s.coverage * 100, 0)} %`), { tip: 'Wie weit die Punkte über das Projektorbild verteilt sind. Über 50 % ist gut.' }),
        r('Wurfverhältnis', el('span', { class: 'muted' }, nf(s.throwRatio, 3))),
        r('Objektivachse', el('span', { class: 'muted' }, `${nf((s.cy / p.resolution[1]) * 100, 0)} % Bildhöhe`)),
      ) : null,
      el('div', { style: 'height:8px' }),
      group(r('Bildmitte vorgeben',
        el('div', { style: 'display:flex;gap:10px;align-items:center' },
          p.centerHint ? el('button', { class: 'link quiet', onclick: () => { pushUndo(); p.centerHint = null; scheduleSolve(p); markDirty(); refresh(); } }, 'Entfernen') : null,
          el('button', { class: `btn ${S.pickCenter ? 'on' : ''}`, onclick: () => { S.pickCenter = !S.pickCenter; refresh(); } }, S.pickCenter ? 'Im Modell klicken' : p.centerHint ? 'Neu wählen' : 'Wählen')),
        { tip: 'Wo ungefähr liegt die Mitte des Beamerbildes an der Decke? Ein Klick ins Modell genügt. Hilft bei wenigen oder eng liegenden Punkten.' })),
    ),
  );
}

/** Standort des Projektors vorgeben (positionPrior für den Solver, Modelleinheiten = Meter). */
const TOLERANCES = [0.1, 0.25, 0.5, 1, 2];
function positionRows(p) {
  const pp = p.positionPrior;
  const fromSolution = () => p.solution?.center ? p.solution.center.map((c) => Math.round(c * 100) / 100) : null;
  const setPrior = (v) => { pushUndo(); p.positionPrior = v; scheduleSolve(p); markDirty(); refresh(); };
  const take = el('button', { class: 'btn', id: 'btnPriorTake', disabled: !p.solution, 'data-tip': 'Aktuelle Position aus der Kalibrierung übernehmen', onclick: () => setPrior({ center: fromSolution(), sigma: pp?.sigma || 0.25 }) }, 'Übernehmen');
  const rows = [r('Standort vorgeben', switchCtl(!!pp, (v) => setPrior(v ? { center: fromSolution() || [S.model?.center.x || 0, (S.model?.box.min.y ?? 0) - 1, S.model?.center.z || 0].map((c) => Math.round(c * 100) / 100), sigma: 0.5 } : null), { id: 'swPrior' }),
    {})];
  if (!pp) return rows;
  // Meter mit zwei Stellen, Millimeter nur wenn gesetzt
  const m = (v) => { const t = Math.round(v * 1000) / 1000; return t.toFixed(Math.abs(t * 100 - Math.round(t * 100)) > 1e-6 ? 3 : 2); };
  const axis = (k, name) => input(m(pp.center[k]), (v) => { const x = Number(String(v).replace(',', '.')); if (Number.isFinite(x)) setPrior({ ...pp, center: pp.center.map((c, i) => (i === k ? x : c)) }); }, 'text', { inputmode: 'decimal', 'aria-label': `${name} in Metern`, stepper: 0.01 });
  rows.push(
    el('div', { class: 'r stack' }, el('div', { class: 'lbl' }, el('span', {}, 'Position (m)'), infoBtn('Pfeile rechts oder ↑/↓ im Feld: 1 cm je Schritt, mit ⇧ 10 cm, mit ⌥ (Alt) 1 mm. Gedrückt halten wiederholt.')),
      el('div', { class: 'ctl' }, el('div', { class: 'pair' }, el('span', {}, 'X'), axis(0, 'X'), el('span', {}, 'Y'), axis(1, 'Y'), el('span', {}, 'Z'), axis(2, 'Z')))),
    r('Toleranz', el('div', { style: 'display:flex;gap:8px;align-items:center' }, take,
      select(TOLERANCES.map((t) => [t, `± ${t < 1 ? `${nf(t * 100, 0)} cm` : `${nf(t, 0)} m`}`]), pp.sigma, (v) => setPrior({ ...pp, sigma: Number(v) }), { style: 'width:96px', 'aria-label': 'Toleranz' })),
      { tip: 'Wie genau der Standort bekannt ist. Kleiner heißt: die Kalibrierung bleibt näher an dieser Position.' }),
  );
  return rows;
}

// ---------- Feinkorrektur (Verzerrungsgitter)
const warpEditing = () => S.mode === 'calibrate' && S.calTab === 'warp';

function ensureWarp(p) {
  p.warp ||= defaultWarp(5, 5, p.resolution[0] / p.resolution[1]);
  p.warp.pins ||= [];
  p.warp.radius ??= 0.25;
  p.warp.aspect ??= p.resolution[0] / p.resolution[1];
  return p.warp;
}
const selectWarp = (handle, pin) => { S.activeHandle = handle; S.activePin = pin; };
/** Sichtbare Lage eines freien Punkts (die Überlappungs-Korrektur wirkt dort mit). */
const pinShown = (w, pin) => { const f = fixOffset(w, pin.at[0], pin.at[1]); return [pin.at[0] + pin.off[0] + f[0], pin.at[1] + pin.off[1] + f[1]]; };

/**
 * Überlappungen: mit der Kamera nachgemessene Korrektur (core/overlap.js), getrennt von Gitter und Pins.
 * Dazu das Prüfbild „Überlappung“ auf den Projektoren (Raster je Projektor in seiner Farbe, ohne Überblendung).
 */
function overlapGroup(p, w) {
  const fx = w.fix;
  const checking = S.project.view.outputMode === 'overlap';
  const others = S.project.projectors.filter((x) => x.solution && x.enabled !== false).length;
  const when = fx?.date ? new Date(fx.date).toLocaleDateString(locale()) : '';
  const toggleCheck = () => {
    const v = S.project.view;
    if (checking) v.outputMode = S.prevCheckMode && S.prevCheckMode !== 'overlap' ? S.prevCheckMode : 'edges';
    else { S.prevCheckMode = v.outputMode; v.outputMode = 'overlap'; if (!outputsOn()) toggleOutputs(true); }
    markDirty(); refresh();
  };
  return [
    gtitle('Überlappungen', infoBtn('Wo sich zwei Projektoren überlappen, fällt jeder Rest-Fehler doppelt auf. „Nachmessen“ misst mit der Kamera nur diese Bereiche und gleicht sie aus, weich auslaufend. Gitter und freie Punkte bleiben davon getrennt.')),
    group(
      fx ? r('Korrektur', switchCtl(!fx.off, (on) => { pushUndo(); fx.off = !on; markDirty(); refresh(); }, { id: 'swOverlapFix' }),
        { sub: tr(`${when} · ${fx.positions || 1} Standort(e) · ${nf(fx.before ?? 0, 1)} → ${nf(fx.after ?? 0, 1)} px`), tip: 'Mit der Kamera gemessene Korrektur dieses Projektors in den Überlappungen. Zum Vergleichen aus- und einschalten.' })
        : r('Korrektur', el('span', { class: 'muted' }, 'Noch nicht gemessen'), { tip: 'Misst mit der Kamera, wo die Projektoren in den Überlappungen wirklich auftreffen, und gleicht die Reste der Kalibrierung dort aus.' }),
      el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, fx ? 'Neu messen' : 'Messen')),
        el('div', { class: 'ctl' }, el('button', { class: 'btn', id: 'btnOverlapMeasure', disabled: !S.model || others < 2, 'data-tip': 'Misst alle Überlappungen, die die Kamera an einem Standort sieht. Weitere Standorte kommen dazu.', onclick: () => camcal.openOverlap() }, ic('camera', 14), 'Nachmessen …'))),
      r('Prüfbild', el('button', { class: `btn ${checking ? 'on' : ''}`, id: 'btnOverlapCheck', 'aria-pressed': String(checking), onclick: toggleCheck }, checking ? 'Prüfbild aus' : 'Überlappung zeigen'),
        { tip: 'Jeder Projektor zeigt ein feines Raster in seiner Farbe, ohne Überblendung. Wo die Bilder genau passen, liegen die Linien übereinander. Doppelte Linien zeigen einen Versatz, den freie Punkte oder eine neue Messung beheben.' }),
    ),
    fx ? el('div', { class: 'act' }, el('button', { class: 'link danger', id: 'btnOverlapClear', onclick: () => { pushUndo(); delete w.fix; markDirty(); refresh(); toast('Korrektur der Überlappungen entfernt. Mit Strg/Cmd+Z rückgängig.'); } }, 'Korrektur entfernen')) : null,
  ];
}

/** Gitterpunkt i so verschieben, dass er sichtbar bei (tu, tv) liegt (freie Punkte wirken mit). */
function placeHandle(w, i, tu, tv) {
  const [bu, bv] = gridBase(w, i);
  for (let k = 0; k < 3; k++) {
    const [fu, fv] = makeWarp(w).forward(bu, bv);
    w.offsets[i] = [w.offsets[i][0] + tu - fu, w.offsets[i][1] + tv - fv];
  }
}

function onWarpPointer(uv, phase) {
  const p = active();
  const w = ensureWarp(p);
  const [W, H] = p.resolution;
  const nu = uv[0] / W, nv = uv[1] / H;
  if (phase === 'context') {
    // Rechtsklick: freien Punkt löschen bzw. Gitterpunkt zurücksetzen
    const ev = makeWarp(w);
    const reach = Math.min(0.035, 0.45 / (Math.max(w.cols, w.rows) - 1));
    const dist = (u, v) => Math.hypot((u - nu) * W / H, v - nv);
    let pin = -1, grid = -1, bd = reach;
    w.pins.forEach((q, i) => { const [pu, pv] = pinShown(w, q); const d = dist(pu, pv); if (d < bd) { bd = d; pin = i; } });
    if (pin < 0) w.offsets.forEach((o, i) => { if (Math.hypot(o[0], o[1]) < 1e-6) return; const [bu, bv] = gridBase(w, i); const f = ev.forward(bu, bv); const d = dist(f[0], f[1]); if (d < bd) { bd = d; grid = i; } });
    if (pin >= 0) { S.activePin = pin; removeActivePin(p); toast('Punkt entfernt'); }
    else if (grid >= 0) { pushUndo(); w.offsets[grid] = [0, 0]; selectWarp(null, null); markDirty(); refresh(); toast('Gitterpunkt zurückgesetzt'); }
    return;
  }
  if (phase === 'down') {
    const ev = makeWarp(w);
    const reach = Math.min(0.035, 0.45 / (Math.max(w.cols, w.rows) - 1));
    const dist = (u, v) => Math.hypot((u - nu) * W / H, v - nv);
    let hit = null, bd = reach;
    if (w.bezier && S.activeHandle != null && w.offsets[S.activeHandle]) {
      const h = visibleBezierHandles(w, S.activeHandle, ev);
      for (const k of ['right', 'left', 'down', 'up']) { const d = dist(h[k][0], h[k][1]); if (d < bd) { bd = d; hit = { kind: 'tan', i: S.activeHandle, which: k, pos: h[k], shift: [h.node[0] - w.offsets[S.activeHandle][0] - gridBase(w, S.activeHandle)[0], h.node[1] - w.offsets[S.activeHandle][1] - gridBase(w, S.activeHandle)[1]] }; } }
    }
    if (!hit) w.pins.forEach((pin, i) => { const pos = pinShown(w, pin), d = dist(pos[0], pos[1]); if (d < bd) { bd = d; hit = { kind: 'pin', i, pos }; } });
    if (!hit) {
      w.offsets.forEach((_, i) => { const [bu, bv] = gridBase(w, i); const f = ev.forward(bu, bv); const d = dist(f[0], f[1]); if (d < bd) { bd = d; hit = { kind: 'grid', i, pos: f }; } });
    }
    pushUndo();
    if (!hit) {
      // freier Punkt: hält den Bildinhalt an dieser Stelle fest, bis er gezogen wird
      if (w.pins.length >= 200) { toast('Höchstens 200 freie Punkte.'); return; }
      const at = ev.inverse(nu, nv), f = fixOffset(w, at[0], at[1]);
      w.pins.push({ at, off: [nu - at[0] - f[0], nv - at[1] - f[1]] });
      hit = { kind: 'pin', i: w.pins.length - 1, pos: [nu, nv] };
      markDirty();
    }
    if (hit.kind === 'pin') selectWarp(null, hit.i); else selectWarp(hit.i, null);
    S.warpDrag = { kind: hit.kind, i: hit.i, which: hit.which, shift: hit.shift, grab: [hit.pos[0] - nu, hit.pos[1] - nv] };
    return refresh(true);
  }
  const d = S.warpDrag;
  if (d && (phase === 'move' || phase === 'up')) {
    const tu = nu + d.grab[0], tv = nv + d.grab[1];
    if (d.kind === 'pin') { const pin = w.pins[d.i], f = fixOffset(w, pin.at[0], pin.at[1]); pin.off = [tu - pin.at[0] - f[0], tv - pin.at[1] - f[1]]; }
    else if (d.kind === 'tan') setBezierHandle(w, d.i, d.which, tu - d.shift[0], tv - d.shift[1]);
    else placeHandle(w, d.i, tu, tv);
    if (phase === 'up') { S.warpDrag = null; markDirty(); }
    refresh(true);
  }
}

function moveWarpSelection(p, dx, dy) {
  const w = ensureWarp(p);
  if (S.activePin != null && w.pins[S.activePin]) { const o = w.pins[S.activePin].off; o[0] += dx; o[1] += dy; return true; }
  if (S.activeHandle != null) {
    const [bu, bv] = gridBase(w, S.activeHandle);
    const [fu, fv] = makeWarp(w).forward(bu, bv);
    placeHandle(w, S.activeHandle, fu + dx, fv + dy);
    return true;
  }
  return false;
}

function removeActivePin(p) {
  const w = p.warp;
  if (!w || S.activePin == null || !w.pins[S.activePin]) return false;
  pushUndo();
  w.pins.splice(S.activePin, 1);
  selectWarp(null, null);
  markDirty(); refresh();
  return true;
}

function warpPane(p) {
  const w = ensureWarp(p);
  const [W, H] = p.resolution;
  const ev = makeWarp(w);
  const gridChanged = w.offsets.filter(([a, b]) => Math.hypot(a, b) > 1e-6).length;
  const pinCount = w.pins.length;
  let selText = 'keiner';
  if (S.activePin != null && w.pins[S.activePin]) { const o = w.pins[S.activePin].off; selText = `Freier Punkt · ${nf(o[0] * W, 1)} / ${nf(o[1] * H, 1)} px`; }
  else if (S.activeHandle != null && w.offsets[S.activeHandle]) {
    const [bu, bv] = gridBase(w, S.activeHandle); const [fu, fv] = ev.forward(bu, bv);
    selText = `Gitter · ${nf((fu - bu) * W, 1)} / ${nf((fv - bv) * H, 1)} px`;
  }
  const sizes = GRID_SIZES.map((n) => [String(n), String(n)]);
  const resize = (c, r) => { pushUndo(); p.warp = resizeWarp(w, c, r); selectWarp(null, null); markDirty(); refresh(); };
  const head = !gridChanged && !pinCount ? 'Keine Feinkorrektur'
    : [gridChanged ? `${gridChanged} ${gridChanged === 1 ? 'Gitterpunkt' : 'Gitterpunkte'}` : null, pinCount ? `${pinCount} ${pinCount === 1 ? 'freier Punkt' : 'freie Punkte'}` : null].filter(Boolean).join(', ');
  const folds = (gridChanged || pinCount) && minJacobian(w) < 0.05;
  return [
    folds ? el('div', { class: 'status bad' }, el('div', { class: 'head' }, el('div', { class: 'ic-wrap', html: icon('alert', 16) }),
      el('div', {}, el('b', {}, 'Das Bild faltet sich'), el('span', {}, 'Punkt zurücknehmen oder Reichweite erhöhen.')),
      infoBtn('An einer Stelle ist die Korrektur so stark, dass sich das Bild überschlägt.'))) : null,
    el('div', { class: `status ${gridChanged || pinCount ? 'ok' : ''}` },
      el('div', { class: 'head' }, el('div', { class: 'ic-wrap', html: icon('target', 16) }),
        el('div', {}, el('b', {}, head)),
        infoBtn('Gitterpunkte ziehen oder irgendwo ins Bild klicken, um einen freien Punkt zu setzen. Pfeiltasten: 1 Pixel, mit ⇧ 10 Pixel. Rechtsklick oder Entf entfernt einen freien Punkt bzw. setzt einen Gitterpunkt zurück.'))),
    gtitle('Gitter'),
    group(
      r('Spalten × Zeilen', el('div', { style: 'display:flex;gap:6px;align-items:center' },
        select(sizes, String(w.cols), (v) => resize(Number(v), w.rows), { style: 'width:64px', 'aria-label': 'Spalten' }),
        el('span', { class: 'muted' }, '×'),
        select(sizes, String(w.rows), (v) => resize(w.cols, Number(v)), { style: 'width:64px', 'aria-label': 'Zeilen' })),
        { tip: 'Mehr Punkte erlauben feinere, örtlich begrenzte Korrekturen. Beim Wechsel bleibt die Form erhalten. 2 × 2 verschiebt nur die Ecken.' }),
      r('Bézier-Anfasser', switchCtl(!!w.bezier, (v) => { pushUndo(); w.bezier = v; markDirty(); refresh(); }),
        { tip: 'Zeigt am gewählten Gitterpunkt Anfasser, mit denen sich die Linien zwischen den Punkten biegen lassen. Ausgeschaltet verlaufen sie automatisch weich.' }),
      w.bezier && S.activeHandle != null ? el('div', { class: 'act', style: 'padding:6px 12px' },
        el('button', { class: 'link', onclick: () => { pushUndo(); if (w.tangents?.[S.activeHandle]) w.tangents[S.activeHandle] = [0, 0, 0, 0]; markDirty(); refresh(); } }, 'Anfasser zurücksetzen')) : null,
    ),
    gtitle('Freie Punkte'),
    group(
      pinCount ? el('div', { class: 'pin-list' }, w.pins.map((pin, i) => el('div', { class: `pin-row ${S.activePin === i ? 'on' : ''}` },
        el('button', { class: 'pin-sel', onclick: () => { selectWarp(null, i); refresh(); } },
          el('span', { class: 'pin-dot' }), `Punkt ${i + 1}`,
          el('span', { class: 'muted' }, `${nf(pin.off[0] * W, 0)} / ${nf(pin.off[1] * H, 0)} px`)),
        iconBtn('close', 'Punkt entfernen', () => { S.activePin = i; removeActivePin(p); })))) 
        : r('Gesetzt', el('span', { class: 'muted' }, 'keine'), { tip: 'Ins Bild klicken, um einen zu setzen.' }),
      r('Reichweite', rangeCtl(Math.round(w.radius * 100), 5, 80, 1, (v) => `${v} %`, null, (v) => { pushUndo(); w.radius = v / 100; markDirty(); refresh(); }),
        { tip: 'Wie weit ein freier Punkt das Bild um sich herum mitzieht, in Prozent der Bildhöhe. Kleiner Wert: sehr örtlich.' }),
    ),
    group(
      r('Ausgewählt', el('span', { class: 'muted' }, selText)),
      r('Testbild', el('button', { class: 'btn', onclick: () => { S.project.view.outputMode = 'grid'; markDirty(); if (!outputsOn()) toggleOutputs(true); refresh(); } }, 'Raster auf Projektoren')),
    ),
    el('div', { class: 'act' },
      S.activePin != null
        ? el('button', { class: 'link danger', onclick: () => removeActivePin(p) }, 'Punkt entfernen')
        : el('button', { class: 'link danger', disabled: S.activeHandle == null, onclick: () => { pushUndo(); w.offsets[S.activeHandle] = [0, 0]; markDirty(); refresh(); } }, 'Punkt zurücksetzen'),
      el('button', { class: 'link danger', disabled: !gridChanged && !pinCount, onclick: () => { pushUndo(); p.warp = Object.assign(defaultWarp(w.cols, w.rows, w.aspect), w.fix ? { fix: w.fix } : {}); selectWarp(null, null); markDirty(); refresh(); toast('Feinkorrektur zurückgesetzt. Mit Strg/Cmd+Z rückgängig.'); } }, 'Alles zurücksetzen')),
    ...overlapGroup(p, w),
  ];
}

function coach(num, title, text, ok = false) {
  $('#guide').replaceChildren(el('span', { class: `num ${ok ? 'ok' : ''}` }, num), el('span', { class: 't' }, el('b', {}, title), text ? el('span', {}, text) : null));
}

/**
 * Statuszeile unten in der 3D-Ansicht. Nur, solange ein Klick ins Modell etwas Besonderes tut
 * (Bildmitte wählen, Punkt neu setzen, Maske zeichnen). Erklärungen stehen in den Info-Knöpfen.
 */
function renderGuide() {
  const g = $('#guide');
  const p = active();
  if (!S.model) return g.replaceChildren();
  if (S.mode === 'blend') {
    const m = p.masks.find((x) => x.id === S.activeMaskId);
    if (m && !m.closed) return coach(String(m.points.length), 'Maske zeichnen', 'Rechts Ecken setzen, ersten Punkt anklicken zum Schließen.');
    return g.replaceChildren();
  }
  if (S.mode !== 'calibrate' || warpEditing()) return g.replaceChildren();
  if (S.pickCenter) return coach(ic('focus', 16), 'Bildmitte wählen', `Ungefähr die Bildmitte von ${displayName(p)} anklicken.`);
  if (S.pendingRepick) return coach(String(S.activePointId), `Punkt ${S.activePointId} neu setzen`, 'Die richtige Stelle im Modell anklicken.');
  if (S.pendingAdd) return coach(ic('plus', 16), 'Neuen Punkt setzen', 'Eine Ecke im Modell anklicken, dann dieselbe Stelle am Ausgang treffen.');
  g.replaceChildren();
}

/** Legende im 3D-Bild: was die Farben bedeuten (nur wenn etwas davon zu sehen ist). */
function renderLegend() {
  const g = $('#legend3d'), p = active();
  if (S.model && S.mode === 'blend' && view.showCoverage) {
    // Überblendzonen im Modell erklären
    if (S.project.projectors.filter((x) => x.solution && x.enabled).length < 2) return g.replaceChildren();
    const f = S.project.blend.tiltFilter || S.project.blend.incFilter;
    return g.replaceChildren(
      el('span', {}, el('i', { class: 'sw zone' }), 'Überblendzone'),
      el('span', {}, el('i', { class: 'sw seam' }), 'Mitte der Überblendung (50 %)'),
      f ? el('span', {}, el('i', { class: 'sw off' }), 'Ausgeblendet (Bogenseiten)') : null,
    );
  }
  if (S.model && S.mode === 'setup' && view.showFrustums) {
    const planned = S.project.projectors.some((x) => x.enabled && !x.solution && x.plan);
    const cmp = !!(p.solution && p.plan);
    if (!planned && !cmp) return g.replaceChildren();
    return g.replaceChildren(el('span', {}, el('i', { class: 'sw dash' }), planned ? 'Gestrichelt: geplant, noch nicht kalibriert' : 'Gestrichelt: Planung zum Vergleich'));
  }
  if (!S.model || S.mode !== 'calibrate' || warpEditing()) return g.replaceChildren();
  const errs = (p.solution?.errors || []).filter((e) => typeof e.id === 'number' && p.points.find((x) => x.id === e.id)?.enabled);
  const bad = errs.some((e) => e.error >= 8), warn = errs.some((e) => e.error >= 3 && e.error < 8);
  const items = [];
  if (p.solution) items.push(el('span', {}, el('i', { class: 'sw', style: `background:${p.color}` }), tr(`Bild von ${displayName(p)}`)));
  if (bad) items.push(el('span', {}, el('i', { class: 'ring bad' }), 'Punkt passt nicht (ab 8 px)'));
  if (warn) items.push(el('span', {}, el('i', { class: 'ring warn' }), 'Punkt ungenau (3–8 px)'));
  if (p.solution && (enabledPoints(p) < 6 || !isGood(S.results[p.id]?.quality))) items.push(el('span', {}, el('i', { class: 'ring hint-ring' }), 'Vorschlag für weiteren Punkt'));
  if (bad || warn) items.push(el('span', { class: 'hint' }, 'Punkt neu setzen oder abwählen'));
  g.replaceChildren(...items);
}

// ---------- 3 Überblenden
function renderBlend() {
  const b = S.project.blend;
  const p = active();
  const set = (k, v) => { b[k] = v; markDirty(); refresh(); };
  // Beim Ziehen sofort wirken: Vorschau, 3D-Ansicht und Ausgänge rechnen live auf der GPU
  const live = (k) => (v) => { b[k] = v; refresh(true); };
  const m = p.masks.find((x) => x.id === S.activeMaskId && x.kind !== 'paint');
  const pm = paintMask(p);
  const polys = p.masks.filter((x) => x.kind !== 'paint');
  if ((polys.length || m) && S.ui?.polyMasks == null) (S.ui ||= {}).polyMasks = true;
  const maskRows = polys.map((x) => el('div', { class: `r ${x.id === S.activeMaskId ? 'active' : ''} ${x.enabled === false ? 'off' : ''}`, onclick: () => { S.activeMaskId = x.id === S.activeMaskId ? null : x.id; S.paintTool = null; refresh(); } },
    el('span', { class: 'pid' }, ic('blend', 13)),
    el('span', { class: 'nm' }, x.name, el('span', { class: 'sub' }, `${x.mode === 'hide' ? 'Blendet aus' : 'Zeigt nur diesen Bereich'} · ${x.closed ? `${x.points.length} Ecken` : 'wird gezeichnet'}`)),
    el('span', {}), el('span', {})));
  const v = S.project.view;
  put('#paneBlend', 
    gtitle('Überblendung'),
    group(
      r('Auf den Projektoren', switchCtl(v.showMask, (on) => { v.showMask = on; markDirty(); refresh(); }, { id: 'chkBlendShowMask' }), { tip: 'Überblendung und eigene Masken anwenden' }),
      r('Weich überblenden', switchCtl(b.auto, (v) => set('auto', v)), { tip: 'Wo sich Projektoren überlappen, wird weich übergeblendet. Gewichtet nach Abstand zum eigenen Bildrand.' }),
      r('Überlappung', el('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Überlappung', id: 'segPriority' },
        ...[['near', 'Näherer Projektor', 'Wo sich zwei Bilder überlappen, zeigt nur der nähere Projektor das Bild: schärfer, heller, keine Doppelkanten. Weich übergeblendet wird nur, wo beide etwa gleich weit entfernt sind und am Bildrand.'],
          ['mix', 'Mischen', 'Beide Projektoren teilen sich die ganze Überlappung, gewichtet nach Abstand zum eigenen Bildrand.']]
          .map(([k, l, tip]) => el('button', { class: (b.priority ?? 'near') === k ? 'on' : '', 'data-tip': tip, 'data-k': k, role: 'radio', 'aria-checked': String((b.priority ?? 'near') === k), onclick: () => set('priority', k) }, l))),
        { cls: b.auto ? '' : 'dim' }),
      r('Breite', rangeCtl(b.width, 0.05, 1, 0.05, (v) => `${nf(v * 100, 0)} %`, live('width'), (v) => set('width', v), 5), { cls: b.auto ? '' : 'dim' }),
      r('Gamma', input(b.gamma, (v) => set('gamma', Math.min(3, Math.max(1, v))), 'number', { step: 0.1, min: 1, max: 3, style: 'width:72px', 'aria-label': 'Gamma' }), { tip: 'Gamma der Beamer, meist 2,2. Verhindert dunkle oder helle Streifen in der Überblendung.' }),
    ),
    gtitle('Bogenseiten', infoBtn('Flächen, die nur von unten beleuchtet werden sollen. Gilt für alle Projektoren gleich, damit die Bilder zusammenpassen.')),
    group(
      r('Steile Flächen ausblenden', switchCtl(b.tiltFilter, (v) => set('tiltFilter', v)), { tip: 'Blendet Flächen aus, die steiler als der Grenzwinkel stehen, z. B. die Seiten der Bögen.' }),
      r('ab Neigung', rangeCtl(b.maxTilt, 30, 89, 1, (v) => `${v}°`, live('maxTilt'), (v) => set('maxTilt', v), 0), { cls: b.tiltFilter ? 'indent' : 'indent dim' }),
      r('Streiflicht ausblenden', switchCtl(b.incFilter, (v) => set('incFilter', v)), { tip: 'Blendet Stellen aus, die ein Projektor nur sehr flach trifft. Dort ist das Bild verzerrt und ungleich hell.' }),
      r('ab Winkel', rangeCtl(b.maxIncidence, 50, 89, 1, (v) => `${v}°`, live('maxIncidence'), (v) => set('maxIncidence', v)), { cls: b.incFilter ? 'indent' : 'indent dim' }),
    ),
    gtitle('Helligkeit'),
    group(
      r('Angleichen', switchCtl(b.brightness, (v) => set('brightness', v)), { tip: 'Weiter entfernte oder schräg getroffene Flächen sind dunkler. Hellere Bereiche werden auf ein gemeinsames Niveau gedimmt.' }),
      r('Stärke', rangeCtl(b.brightnessStrength, 0, 1, 0.05, (v) => `${nf(v * 100, 0)} %`, live('brightnessStrength'), (v) => set('brightnessStrength', v), 5), { cls: b.brightness ? '' : 'dim', tip: '100 % gleicht vollständig an und kostet am meisten Gesamthelligkeit.' }),
    ),
    gtitle('Schwarzwert', infoBtn('Ein Projektor gibt auch bei Schwarz etwas Licht ab. Wo sich Bilder überlappen, addiert es sich: Im dunklen Bild sieht man Rechtecke. Der Ausgleich hebt Schwarz neben den Überlappungen leicht an, damit die Kanten verschwinden. Das kostet dort etwas Kontrast, helle Bilder bleiben gleich. Einstellen im abgedunkelten Raum mit dem Testbild Schwarz. Wirkt bei der Wiedergabe und im Schwarzbild.')),
    group(
      r('Schwarz ausgleichen', switchCtl(!!b.black, (v) => set('black', v), { id: 'chkBlack' }), { tip: 'Macht die Kanten der Überlappungen in dunklen Bildern unauffällig.' }),
      r('Schwarzwert', rangeCtl(Math.round((b.blackValue ?? 0.003) * 10000) / 100, 0, 2, 0.02, (v) => `${nf(v, 2)} %`, (v) => { b.blackValue = v / 100; refresh(true); }, (v) => set('blackValue', v / 100), 5), { cls: b.black ? '' : 'dim', tip: 'Restlicht eines Projektors bei Schwarz, als Anteil seines Weiß. So weit erhöhen, bis die Kanten im Schwarzbild verschwinden. Zu hoch: Die Kanten kehren sich um.' }),
      r('Fläche', rangeCtl(b.blackPanel ? Math.round(b.blackPanel * 100) : 99, 99, 160, 1, (v) => (v < 100 ? 'Auto' : `${v} %`), (v) => { b.blackPanel = v < 100 ? null : v / 100; refresh(true); }, (v) => set('blackPanel', v < 100 ? null : v / 100)), { cls: b.black ? '' : 'dim', tip: 'Wie weit das Restlicht eines Projektors über sein Bild hinausreicht, als Breite relativ zum Bild. Auto erkennt es aus der Kalibrierung (digitaler Zoom, Balken). Von Hand: so einstellen, dass im Schwarzbild kein helles Band innen und kein dunkles außen an den Kanten bleibt.' }),
      r('Übergang', rangeCtl(b.blackSoft ?? 0.3, 0, 1, 0.05, (v) => `${nf(v * 100, 0)} %`, live('blackSoft'), (v) => set('blackSoft', v), 5), { cls: b.black ? '' : 'dim', tip: 'Wie breit das Restlicht am Bildrand eines Projektors ausläuft, als Anteil der halben Bildbreite. Breiter ist unauffälliger und hebt mehr Fläche an.' }),
      r('Angleichen', rangeCtl(b.blackLevel ?? 0, 0, 1, 0.05, (v) => `${nf(v * 100, 0)} %`, live('blackLevel'), (v) => set('blackLevel', v), 5), { cls: b.black ? '' : 'dim', tip: 'Hebt Schwarz zusätzlich überall bis zu diesem Anteil der hellsten Überlappung an. 100 %: überall dasselbe Grau, auch Schatten von Bögen verschwinden. Kostet am meisten Kontrast.' }),
    ),
    gtitle(`Maske · ${displayName(p)}`, infoBtn('Im Projektorbild malen, wo dieser Projektor kein Bild zeigen soll. Ein anderer Projektor, der die Stelle erreicht, übernimmt sie automatisch in voller Helligkeit. Rot markiert: ausgeblendet. Mit dem Radierer wieder zurückholen.')),
    group(
      el('div', { class: 'r wide' }, el('button', { class: 'btn paint-start', id: 'btnPaint', onclick: () => setPaintTool(S.paintTool ? null : 'paint') },
        ic('brush', 16), S.paintTool ? 'Malen beenden' : 'Im Projektorbild malen')),
      pm && (pm.strength ?? 1) < 1 ? r('Stärke', rangeCtl(Math.round((pm.strength ?? 1) * 100), 0, 100, 5, (v) => `${v} %`, (v) => { pm.strength = v / 100; refresh(true); }, () => { markDirty(); refresh(); }, 5), { tip: 'Wie stark die ganze gemalte Maske wirkt. Neue Striche steuert die Deckkraft des Pinsels.' }) : null,
      r('Weiche Kante', rangeCtl(pm?.feather ?? 30, 0, 200, 5, (v) => `${v} px`, (v) => { paintMask(p, true).feather = v; refresh(true); }, () => { markDirty(); refresh(); }), { tip: 'Wie weich der Rand der gemalten Fläche ausläuft, in Projektorpixeln. Weich wirkt der Übergang zum Nachbarprojektor unauffälliger.' }),
    ),
    el('div', { class: 'act' },
      el('button', { class: 'link danger', id: 'btnClearPaint', disabled: !pm?.strokes?.length, onclick: clearPaint }, 'Gemalte Maske löschen')),
    more('polyMasks', `Vieleck-Masken${polys.length ? ` (${polys.length})` : ''}`,
      el('div', { class: 'g-title' }, el('span', {}, ''), el('div', { class: 'actions' },
        iconBtn('plus', 'Neue Maske zeichnen', newMask, { id: 'btnNewMask' }),
        iconBtn('trash', 'Gewählte Maske löschen', deleteMask, { disabled: !m, id: 'btnDeleteMask' }))),
      maskRows.length ? el('div', { class: 'group plist' }, ...maskRows) : group(el('div', { class: 'empty-note' }, 'Mit + Ecken einer Fläche setzen. Für gerade Kanten genauer als Malen.')),
      m ? el('div', { style: 'height:8px' }) : null,
      m ? group(
        r('Name', input(m.name, (v) => { m.name = v; markDirty(); refresh(); })),
        r('Wirkung', select([['hide', 'Bereich ausblenden'], ['show', 'Nur Bereich zeigen']], m.mode, (v) => { pushUndo(); m.mode = v; markDirty(); refresh(); })),
        r('Weiche Kante', rangeCtl(m.feather, 0, 300, 1, (v) => `${v} px`, (v) => { m.feather = v; refresh(true); }, () => { markDirty(); refresh(); })),
        m.mode === 'hide' ? r('Stärke', rangeCtl(Math.round((m.strength ?? 1) * 100), 0, 100, 5, (v) => `${v} %`, (v) => { m.strength = v / 100; refresh(true); }, () => { markDirty(); refresh(); }, 5), { tip: 'Wie stark die Fläche abgedunkelt wird. 100 %: schwarz, ein Nachbarprojektor übernimmt ganz.' }) : null,
        r('Aktiv', switchCtl(m.enabled !== false, (v) => { m.enabled = v; markDirty(); refresh(); })),
      ) : null),
  );
}

function newMask() {
  const p = active();
  S.paintTool = null;
  pushUndo();
  const m = { id: `M${Date.now().toString(36)}`, name: `Maske ${p.masks.length + 1}`, mode: 'hide', feather: 40, points: [], closed: false, enabled: true };
  p.masks.push(m);
  S.activeMaskId = m.id;
  refresh();
}
function deleteMask() {
  const p = active();
  const i = p.masks.findIndex((x) => x.id === S.activeMaskId);
  if (i < 0) return;
  pushUndo();
  p.masks.splice(i, 1);
  S.activeMaskId = null;
  markDirty();
  refresh();
}

// ---------- 4 Ausgabe
const TEST_MODES = [['video', 'Video', 'Gewähltes Video auf dem Modell'], ['edges', 'Kanten', 'Kanten des Modells'], ['grid', 'Raster', 'Gleichmäßiges Raster über das Modell'], ['white', 'Weiß', 'Weiße Fläche, zeigt Überblendung und Helligkeit'], ['black', 'Schwarz', 'Schwarzes Bild, zeigt den Schwarzwert-Ausgleich'], ['ident', 'Nummer', 'Projektornummer groß']];
function renderOutput() {
  const v = S.project.view;
  const td = S.project.td;
  const isOpen = outputsOn();
  put('#paneOutput', 
    gtitle('Projektoren'),
    group(
      r('Bild ausgeben', switchCtl(isOpen, (on) => toggleOutputs(on), { id: 'swOutputs' }), { tip: 'Vollbild auf den zugeordneten Bildschirmen' }),
      el('div', { class: 'r wide' }, el('div', { class: 'seg fill', role: 'radiogroup', 'aria-label': 'Testbild' },
        ...TEST_MODES.map(([k, l, tip]) => el('button', { class: v.outputMode === k ? 'on' : '', 'data-tip': tip, 'data-mode': k, onclick: () => { v.outputMode = k; markDirty(); refresh(); } }, l)))),
      r('Masken anwenden', switchCtl(v.showMask, (on) => { v.showMask = on; markDirty(); refresh(); }, { id: 'chkShowMask' }), { tip: 'Überblendung und eigene Masken' }),
      r('Signal überwachen', switchCtl(S.displayGuard !== false, (on) => setDisplayGuard(on), { id: 'swDisplayGuard' }), { tip: 'Hält die Ausgabe an, wenn sich ein Bildschirm mit Ausgang ständig neu anmeldet, damit Dock und Menüleiste nicht flackern. Gilt für diesen Rechner.' }),
      r('Wände ausblenden', switchCtl(!!v.hideWalls, (on) => { v.hideWalls = on; markDirty(); refresh(); }, { id: 'swHideWalls' }), { sub: S.model && !S.model.wallTriangles ? 'Keine Wände im Modell erkannt' : null, tip: 'Senkrechte Flächen des Modells (Wände, Seiten der Bögen) bleiben in allen Testbildern und im Video schwarz. Wirkt auch ohne Masken und im Export für TouchDesigner. Die Kalibrierung bleibt unverändert.' }),
    ),
    gtitle('Wiedergabe', infoBtn('Spielt Videos auf dem Modell ab, über alle Projektoren mit Überblendung und Masken. Mehrere Videos laufen nacheinander, die Reihenfolge lässt sich durch Ziehen ändern. Alle Ausgänge laufen synchron.')),
    playbackGroup(),
    gtitle('Ton', infoBtn('Gibt den Ton der Videos über ein Audiogerät aus, mit bis zu 32 Kanälen. Zuordnung und Einzelpegel stehen unter „Kanäle und Pegel“.')),
    audioGroup(),
    ...lights.pane(),
    gtitle('TouchDesigner', infoBtn('Live senden schickt jede Änderung per OSC an TouchDesigner. Dort einen OSC In DAT mit osc_callbacks.py aus dem Export-Ordner anlegen.')),
    group(
      r('Live senden', switchCtl(td.live, (on) => { td.live = on; markDirty(); if (on) sendAllLive(); refresh(); }), { sub: td.live ? S.liveStatus || 'Bereit' : null }),
      r('Ziel', el('div', { style: 'display:flex;gap:6px;width:100%' }, input(td.host, (x) => { td.host = x; markDirty(); }, 'text', { 'aria-label': 'Adresse' }), input(td.port, (x) => { td.port = x; markDirty(); }, 'number', { style: 'width:72px;flex:none', 'aria-label': 'Port' }))),
      r('Export', el('button', { class: 'btn', onclick: exportTD, id: 'btnExport' }, 'Exportieren …'), { tip: 'Kameras, Masken und Skript für TouchDesigner' }),
    ),
  );
  const btn = $('#btnOutputs');
  btn.classList.toggle('on', isOpen);
  btn.setAttribute('aria-pressed', String(isOpen));
}

// ---------- Wiedergabe: Playlist, Transport, Bildrate, Ton
const fmtTime = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
const VIDEO_EXT = ['mp4', 'm4v', 'mov', 'webm', 'mkv'];
const items = () => S.project.playback.items;
const total = () => totalDuration(items());
/** Aktuelle Position auf der gemeinsamen Uhr (beachtet Videos in Endlosschleife). */
const clock = () => clockAt(items(), S.play);
const audio = new AudioEngine();
// Kanalzahl des Videos geändert: „Auto“-Anzeige im Mischpult nachziehen
audio.onSources = () => { if (document.getElementById('mixer')?.offsetParent) refresh(); };

// Länge und Größe der Einträge nacheinander bestimmen (ein Element, nur Metadaten)
const metaVideo = document.createElement('video');
metaVideo.muted = true;
metaVideo.preload = 'metadata';
let probing = null;
function probeNext() {
  if (probing) return;
  probing = items().find((it) => it.duration == null && !it.error) || null;
  if (!probing) { metaVideo.removeAttribute('src'); return; }
  metaVideo.src = fileUrl(probing.src);
  metaVideo.load();
}
function probeDone(info) {
  const it = probing;
  probing = null;
  if (it) Object.assign(it, info);
  updateVideoInfo();
  broadcast();
  refresh();
  probeNext();
}
metaVideo.addEventListener('loadedmetadata', () => probeDone({ duration: metaVideo.duration, width: metaVideo.videoWidth, height: metaVideo.videoHeight }));
metaVideo.addEventListener('error', () => probeDone({ error: true }));
function updateVideoInfo() {
  const t = total();
  S.videoInfo = items().length ? (t > 0 ? { duration: t } : items().every((it) => it.error) ? { error: true } : null) : null;
  renderMediaHud();
}
function loadVideoMeta() { updateVideoInfo(); probing = null; probeNext(); probeCodecs(); }

// ---------- Medien-Infos: Container, Codec, Dekodierung (nur für diese Sitzung, nicht im Projekt gespeichert)
// Den Dateikopf liest der Hauptprozess (api.probeMedia). Ob in Hardware dekodiert wird, sagt Chromium über
// mediaCapabilities.decodingInfo: powerEfficient heißt, ein Hardware-Decoder übernimmt diese Datei.
const media = new Map(); // Pfad -> { info, verdict, pending }
const announce = new Set(); // neu hinzugefügt: Hinweis zeigen, falls Software
async function decodeCap(info) {
  const v = info?.video;
  if (!v?.codecString || !navigator.mediaCapabilities?.decodingInfo) return null;
  try {
    return await navigator.mediaCapabilities.decodingInfo({ type: 'file', video: {
      contentType: `${v.mime}; codecs="${v.codecString}"`, width: v.width || 1920, height: v.height || 1080,
      bitrate: Math.round(v.bitrate || info.bitrate || 2e7), framerate: v.fps || 30 } });
  } catch { return null; }
}
async function probeCodec(src) {
  const m = { pending: true, info: null, verdict: { kind: '', label: '' } };
  media.set(src, m);
  m.info = (await api.probeMedia?.(src).catch(() => null)) || null;
  m.verdict = decodeVerdict(m.info, await decodeCap(m.info));
  m.pending = false;
  if (announce.delete(src) && (m.verdict.kind === 'sw' || m.verdict.kind === 'no')) {
    const name = src.split(/[\\/]/).pop(), c = m.info?.video?.name || '';
    toast(`${name} · ${c} · ${m.verdict.kind === 'no' ? 'Lässt sich nicht abspielen' : 'Ohne Hardware dekodiert, kann ruckeln. Als H.264 oder HEVC ausgeben.'}`);
  }
  if (S.mode === 'output') refresh();
  renderMediaHud();
}
function probeCodecs() { for (const it of items()) if (!media.has(it.src)) probeCodec(it.src); }
const mediaOf = (it) => media.get(it?.src) || null;
const fmtSize = (b) => (b >= 1e9 ? `${nf(b / 1e9, 1)} GB` : b >= 1e6 ? `${nf(b / 1e6, 1)} MB` : `${Math.max(1, Math.round(b / 1e3))} KB`);
const chromaOf = (v) => [v.bitDepth ? `${v.bitDepth} Bit` : '', v.chroma || ''].filter(Boolean).join(' ');
/** Zeilen der Medien-Infos (schon übersetzt). */
function mediaLines(m) {
  const i = m?.info;
  if (!i?.container) return [tr(m?.pending ? 'Wird untersucht …' : 'Format nicht erkannt')];
  const v = i.video, a = i.audio;
  const L = [`${tr('Container')}: ${i.container}${i.size ? ` · ${fmtSize(i.size)}` : ''}`];
  if (v) {
    L.push(`${tr('Video')}: ${[codecLabel(v) + (v.level ? ` ${v.level}` : ''), v.width && `${v.width} × ${v.height}`, fmtFps(v.fps, nf)].filter(Boolean).join(' · ')}`);
    const more = [chromaOf(v), fmtBitrate(v.bitrate, nf)].filter(Boolean).join(' · ');
    if (more) L.push(more);
  }
  if (a) L.push(`${tr('Ton')}: ${[a.name, a.channels ? `${a.channels} ${tr(a.channels === 1 ? 'Kanal' : 'Kanäle')}` : '', a.sampleRate ? `${nf(a.sampleRate / 1000, a.sampleRate % 1000 ? 1 : 0)} kHz` : ''].filter(Boolean).join(' · ')}`);
  if (m.verdict.label) L.push(`${tr('Dekodierung')}: ${tr(m.verdict.label)}`);
  if (m.verdict.kind === 'sw') L.push(tr(['h264', 'hevc'].includes(v?.codec)
    ? 'Läuft über den Prozessor und kann ruckeln. Dieser Rechner hat für diese Datei keinen Hardware-Decoder, oft wegen 10 Bit, 4:2:2 oder mehr als 4K. Mit 8 Bit und 4:2:0 ausgeben.'
    : 'Läuft über den Prozessor und kann ruckeln. Als H.264 oder HEVC (8 Bit, 4:2:0) ausgeben, dann dekodiert die Grafik in Hardware.'));
  if (m.verdict.kind === 'no') L.push(tr('Chromium spielt dieses Format nicht ab. Als H.264 oder HEVC ausgeben.'));
  return L;
}
/** Kleine Marke in der Playlist: HW oder CPU, Details im Tooltip. */
function decodeTag(m) {
  const k = m?.verdict?.kind;
  if (k !== 'hw' && k !== 'sw') return null;
  return el('span', { class: `pl-dec ${k}`, 'data-tip': mediaLines(m).join('\n'), 'aria-label': tr(m.verdict.label) }, k === 'hw' ? 'HW' : 'CPU');
}

// Einblendung über der 3D-Ansicht (Wiedergabe → Medien-Infos), Rechner-Einstellung
let mediaHudOn = false;
try { mediaHudOn = localStorage.getItem('ps.mediaHud') === '1'; } catch { /* egal */ }
let hudTimer = 0;
function setMediaHud(on) {
  mediaHudOn = on;
  try { localStorage.setItem('ps.mediaHud', on ? '1' : '0'); } catch { /* egal */ }
  renderMediaHud();
}
function renderMediaHud() {
  const box = document.getElementById('mediaHud');
  if (!box) return;
  const list = items();
  const show = mediaHudOn && list.length > 0;
  box.hidden = !show;
  clearInterval(hudTimer); hudTimer = 0;
  if (!show) return;
  hudTimer = setInterval(renderMediaHud, 1000);
  const tt = total(), t = clock().t, ci = Math.max(0, currentIndex()), it = list[ci], m = mediaOf(it);
  const now = Date.now();
  const outs = Object.values(S.outStats).filter((x) => now - x.at < 5000 && outputsOn()).sort((a, b) => String(a.outputId).localeCompare(String(b.outputId)));
  const k = m?.verdict?.kind || '';
  box.replaceChildren(
    el('b', {}, `${list.length > 1 ? `${ci + 1}/${list.length} · ` : ''}${it.name}`),
    ...mediaLines(m).slice(0, k === 'sw' || k === 'no' ? -1 : undefined).map((line) => el('div', { class: line.startsWith(`${tr('Dekodierung')}:`) ? `dec ${k}` : '' }, line)),
    el('div', { class: 'tm' }, `${fmtTime(t)} / ${fmtTime(tt)}`),
    ...outs.map((x) => el('div', { class: 'out' }, `${tr('Ausgang')} ${x.outputId}: ${Math.round(x.fps)} fps · ${x.droppedSum || 0} ${tr('Bilder verworfen')}`)));
}


async function chooseVideo() {
  const files = await api.openDialog({ title: 'Videos hinzufügen', filters: [{ name: 'Video', extensions: VIDEO_EXT }], properties: ['openFile', 'multiSelections'] });
  if (files?.length) addVideos(files);
}
const itemOf = (file) => ({ src: file, name: file.split(/[\\/]/).pop() });
function addVideos(files) {
  const wasEmpty = !items().length;
  files.forEach((f) => announce.add(f));
  items().push(...files.map(itemOf));
  if (wasEmpty) S.play = { playing: false, startedAt: Date.now(), pausedAt: 0, loop: S.project.playback.loop };
  S.project.view.outputMode = 'video';
  loadVideoMeta();
  markDirty();
  refresh();
}
/** Ein einzelnes Video setzen (ersetzt die Liste). */
function setVideo(file) {
  announce.add(file);
  S.project.playback.items = [itemOf(file)];
  S.play = { playing: false, startedAt: Date.now(), pausedAt: 0, loop: S.project.playback.loop };
  S.project.view.outputMode = 'video';
  loadVideoMeta();
  markDirty();
  refresh();
}
/** Position halten, wenn sich die Liste ändert (Eintrag bleibt derselbe). */
function editPlaylist(fn) {
  const before = items(), loc = clock(), cur = before.length ? before[loc.index] : null;
  const local = cur ? loc.local : 0;
  fn();
  const i = cur ? items().indexOf(cur) : -1;
  S.play = seekState(S.play, i >= 0 ? startOf(items(), i) + local : 0);
  updateVideoInfo();
  markDirty();
  refresh();
}
function removeVideo(i) { editPlaylist(() => items().splice(i, 1)); }
function moveVideo(from, to) { if (from !== to) editPlaylist(() => items().splice(to, 0, items().splice(from, 1)[0])); }

function currentIndex() { return items().length ? clock().index : -1; }
function jumpTo(i) {
  if (!items()[i]) return;
  S.play = seekState(S.play, startOf(items(), i));
  if (!S.play.playing) setPlay('play'); else refresh();
}
function step(d) {
  const n = items().length;
  if (!n) return;
  const loc = clock();
  // „Zurück“ springt erst an den Anfang des Eintrags, nach 2 s an den vorigen
  if (d < 0 && loc.local > 2) return jumpTo(loc.index);
  jumpTo((loc.index + d + n) % n);
}

function setPlay(action) {
  const pb = S.project.playback;
  if (!items().length) return toast('Erst ein Video wählen.');
  S.play = playState({ ...S.play, loop: pb.loop }, action, total(), Date.now(), clock().t);
  if (action === 'play') S.project.view.outputMode = 'video';
  if (action === 'play' && !outputsOn()) toggleOutputs(true);
  refresh();
}
const togglePlay = () => setPlay(S.play.playing ? 'pause' : 'play');

// Werkzeugleiste: Start/Pause und aktuelle Bildrate, immer sichtbar
function renderTransport() {
  const has = items().length > 0;
  const b = $('#btnPlayTb');
  b.disabled = !has;
  b.classList.toggle('on', S.play.playing);
  b.innerHTML = icon(S.play.playing ? 'pause' : 'play', 15);
  const tip = tr(S.play.playing ? 'Pause (Leertaste)' : 'Abspielen (Leertaste)');
  b.dataset.tip = tip; b.setAttribute('aria-label', tip);
  showOutStats();
}

let playTicker = null;
function tickPlayPos() {
  showTimeline(clock().t);
  const ci = currentIndex();
  document.querySelectorAll('#playlist .pl-row').forEach((r, i) => r.classList.toggle('cur', i === ci));
}

// Zeitleiste: läuft über die ganze Liste (gemeinsame Uhr), feine Striche markieren die Videowechsel.
// Beim Ziehen geht der Zustand nur gedrosselt an die Ausgänge (ganzes Projekt per IPC), beim Loslassen sofort.
const scrub = { on: false, last: 0, timer: 0 };
const SCRUB_MS = 120;
function showTimeline(t) {
  const rg = document.getElementById('timeline');
  if (!rg) return;
  const tt = total();
  if (!scrub.on) { rg.value = String(t); rg.style.setProperty('--p', `${tt > 0 ? (t / tt) * 100 : 0}%`); }
  const a = document.getElementById('tlPos'), b = document.getElementById('tlLeft');
  if (a) a.textContent = fmtTime(t);
  if (b) b.textContent = `−${fmtTime(Math.max(0, tt - t))}`;
}
function seekTo(t, final) {
  const tt = total();
  if (!(tt > 0)) return;
  S.play = seekState(S.play, Math.min(Math.max(0, t), tt));
  showTimeline(t);
  const ci = currentIndex();
  document.querySelectorAll('#playlist .pl-row').forEach((r, i) => r.classList.toggle('cur', i === ci));
  clearTimeout(scrub.timer);
  const send = () => { scrub.last = performance.now(); broadcast(); if (A().enabled) syncAudio(); };
  if (final || performance.now() - scrub.last >= SCRUB_MS) send();
  else scrub.timer = setTimeout(send, SCRUB_MS);
}
function timeline() {
  const tt = total(), t = clock().t;
  const rg = el('input', { type: 'range', id: 'timeline', min: 0, max: tt || 1, step: 'any', value: t, disabled: !(tt > 0),
    style: `--p:${tt > 0 ? (t / tt) * 100 : 0}%`, 'aria-label': 'Zeitleiste',
    oninput: (e) => { const v = Number(e.target.value); scrub.on = true; e.target.style.setProperty('--p', `${(v / tt) * 100}%`); seekTo(v, false); },
    onchange: (e) => { scrub.on = false; seekTo(Number(e.target.value), true); } });
  rg.addEventListener('pointerdown', () => { scrub.on = true; });
  rg.addEventListener('pointerup', () => { scrub.on = false; });
  // Pfeiltasten: 5 s, mit ⇧ 30 s (statt 1 % der Länge)
  rg.addEventListener('keydown', (e) => {
    if (e.key === ' ') { e.preventDefault(); return togglePlay(); }
    const d = { ArrowLeft: -1, ArrowRight: 1, ArrowDown: -1, ArrowUp: 1 }[e.key];
    if (!d) return;
    e.preventDefault(); e.stopPropagation();
    seekTo(clock().t + d * (e.shiftKey ? 30 : 5), true);
  });
  const list = items();
  const marks = [];
  if (tt > 0) for (let i = 1; i < list.length; i++) if (list[i].duration > 0 && !list[i].error) marks.push(el('i', { style: `left:${(startOf(list, i) / tt) * 100}%` }));
  return el('div', { class: 'r timeline' },
    el('span', { class: 'tl-time', id: 'tlPos' }, fmtTime(t)),
    el('div', { class: 'slider' }, rg, marks.length ? el('div', { class: 'tl-marks', 'aria-hidden': 'true' }, ...marks) : null),
    el('span', { class: 'tl-time', id: 'tlLeft' }, `−${fmtTime(Math.max(0, tt - t))}`));
}

/** Wiederholen-Knopf je Eintrag: Video läuft in Endlosschleife, bis ein anderes gewählt wird. */
function loopBtn(it, single) {
  if (single) return el('span');
  const tip = it.loop ? 'Endlosschleife aus' : 'Dieses Video in Endlosschleife';
  return el('button', { class: `icon-btn pl-loop ${it.loop ? 'on' : ''}`, 'data-tip': tip, 'aria-label': tip, 'aria-pressed': String(!!it.loop),
    onclick: () => { S.play = seekState(S.play, clock().t); if (it.loop) delete it.loop; else it.loop = true; markDirty(); refresh(); }, html: icon('repeat', 14) });
}
function playlistRow(it, i, ci, single) {
  const m = mediaOf(it), codec = m?.info?.video?.name;
  const sub = it.error ? (codec && m.verdict.kind === 'no' ? `${codec} · ${tr('Lässt sich nicht abspielen')}` : 'Lässt sich nicht abspielen')
    : it.duration == null ? 'Lädt …' : [codec, `${it.width} × ${it.height}`, fmtTime(it.duration)].filter(Boolean).join(' · ');
  const row = el('div', { class: `pl-row ${i === ci ? 'cur' : ''} ${it.error ? 'bad' : ''}`, draggable: 'true', 'data-i': i },
    el('span', { class: 'grip', 'aria-hidden': 'true', html: icon('grip', 14) }),
    el('span', { class: 'pl-n' }, String(i + 1)),
    el('button', { class: 'pl-name', 'data-tip': it.src, onclick: () => jumpTo(i) }, el('b', {}, it.name), el('span', { class: 'sub' }, sub)),
    decodeTag(m) || el('span'),
    loopBtn(it, single),
    el('button', { class: 'icon-btn', 'data-tip': 'Aus der Liste entfernen', 'aria-label': 'Aus der Liste entfernen', onclick: () => removeVideo(i), html: icon('close', 14) }));
  row.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/x-pl', String(i)); e.dataTransfer.effectAllowed = 'move'; row.classList.add('dragging'); });
  row.addEventListener('dragend', () => row.classList.remove('dragging'));
  row.addEventListener('dragover', (e) => {
    if (![...e.dataTransfer.types].includes('text/x-pl')) return;
    e.preventDefault();
    const below = e.offsetY > row.offsetHeight / 2;
    row.classList.toggle('drop-above', !below); row.classList.toggle('drop-below', below);
  });
  row.addEventListener('dragleave', () => row.classList.remove('drop-above', 'drop-below'));
  row.addEventListener('drop', (e) => {
    const from = Number(e.dataTransfer.getData('text/x-pl'));
    if (Number.isNaN(from)) return;
    e.preventDefault();
    let to = i + (e.offsetY > row.offsetHeight / 2 ? 1 : 0);
    if (from < to) to--;
    moveVideo(from, to);
  });
  return row;
}

function playbackGroup() {
  const pb = S.project.playback;
  const list = items();
  clearInterval(playTicker);
  if (S.play.playing && S.mode === 'output') playTicker = setInterval(tickPlayPos, 250);
  const ci = currentIndex();
  const pl = el('div', { id: 'playlist', class: 'playlist' }, ...list.map((it, i) => playlistRow(it, i, ci, list.length < 2)));
  // Dateien aus dem Finder/Explorer in die Liste ziehen
  pl.addEventListener('dragover', (e) => { if ([...e.dataTransfer.types].includes('Files')) e.preventDefault(); });
  pl.addEventListener('drop', (e) => {
    const files = [...(e.dataTransfer.files || [])].map((f) => api.pathForFile?.(f) || f.path).filter((f) => f && VIDEO_EXT.includes(f.split('.').pop().toLowerCase()));
    if (files.length) { e.preventDefault(); addVideos(files); }
  });
  return [
    group(
      list.length ? pl : el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, 'Keine Videos'))),
      el('div', { class: 'r' }, el('div', { class: 'lbl' }, list.length > 1 ? el('span', { class: 'sub' }, `${list.length} Videos · ${fmtTime(total())}`) : null),
        el('div', { class: 'ctl' }, el('button', { class: 'btn', onclick: chooseVideo, id: 'btnVideo' }, ic('plus', 14), 'Hinzufügen …'))),
    ),
    list.length ? group(
      el('div', { class: 'r sw' },
        el('div', { class: 'lbl', style: 'gap:6px' },
          el('button', { class: 'btn primary', id: 'btnPlay', style: 'min-width:92px', onclick: togglePlay }, ic(S.play.playing ? 'pause' : 'play', 14), S.play.playing ? 'Pause' : 'Abspielen'),
          list.length > 1 ? iconBtn('prev', 'Vorheriges Video', () => step(-1)) : null,
          list.length > 1 ? iconBtn('next', 'Nächstes Video', () => step(1)) : null,
          iconBtn('restart', 'Von vorn', () => setPlay('restart')))),
      timeline(),
      r('Abbildung', select([['uv', 'Modell-UV'], ['top', 'Draufsicht']], pb.mapping, (v) => { pb.mapping = v; markDirty(); refresh(); }),
        { tip: 'Draufsicht legt das Video wie von oben gesehen über den Grundriss, Norden oben. Modell-UV nutzt die Texturkoordinaten aus dem 3D-Modell.' }),
      r('Drehen', select([[0, '0°'], [90, '90° rechts'], [180, '180°'], [270, '90° links']], pb.rotate || 0, (v) => { pb.rotate = Number(v); markDirty(); refresh(); }, { id: 'selRotate' }),
        { tip: 'Dreht das Video auf allen Ausgängen, z. B. wenn es nach dem Umstecken oder durch die Lage des Modells auf dem Kopf steht. Die Kalibrierung bleibt unverändert.' }),
      r(list.length > 1 ? 'Liste wiederholen' : 'Schleife', switchCtl(pb.loop, (v) => { S.play = { ...seekState(S.play, clock().t), loop: v }; pb.loop = v; markDirty(); refresh(); }, { id: 'swLoop' }),
        list.length > 1 ? { tip: 'Spielt nach dem letzten Video wieder das erste. Einzelne Videos in Endlosschleife: in der Liste auf das Wiederholen-Symbol klicken. Ein anderes Video wählen oder „Nächstes Video“ beendet die Schleife.' } : undefined),
      r('Bildrate', select(FPS_CHOICES.map((f) => [f, f ? `${f} fps` : 'Wie Video']), pb.fps || 0, (v) => { pb.fps = Number(v); markDirty(); refresh(); }),
        { tip: 'Höchstens so viele Bilder pro Sekunde ausgeben. „Wie Video“ zeichnet jedes Videobild. Eine niedrigere Rate entlastet die Grafikkarte, z. B. 25 fps für Material mit 50 fps.' }),
      r('Medien-Infos einblenden', switchCtl(mediaHudOn, (v) => setMediaHud(v), { id: 'swMediaHud' }),
        { tip: 'Zeigt über der 3D-Ansicht Codec, Auflösung, Bildrate, Datenrate und ob das Video in Hardware dekodiert wird, dazu je Ausgang Bildrate und verworfene Bilder. Gilt für diesen Rechner.' }),
      r('Präzise Synchronisierung', switchCtl(!!pb.precise, (v) => { pb.precise = v; markDirty(); refresh(); }, { id: 'swPrecise' }),
        { tip: 'Misst bei jedem Videobild, wann es wirklich auf dem Bildschirm erscheint, und gleicht die Ausgänge darauf ab. Wichtig bei mehreren Rechnern. Kostet kaum Rechenzeit. Pro Ausgang lässt sich eine Verzögerung einstellen, z. B. wenn ein Projektor langsamer ist.' }),
      ...(pb.precise ? S.project.outputs.filter((o) => !o.solo).map((o) => r(`Verzögerung ${o.name}`,
        el('div', { style: 'display:flex;gap:6px;align-items:center' }, input(o.delayMs || 0, (v) => { o.delayMs = Math.max(-200, Math.min(500, Math.round(Number(v) || 0))); markDirty(); refresh(); }, 'number', { style: 'width:72px', step: 1, 'aria-label': `Verzögerung ${o.name} in ms` }), el('span', { class: 'muted' }, 'ms')),
        { sub: o.host ? o.hostName || o.host : null })) : []),
    ) : null,
  ];
}
const FPS_CHOICES = [0, 24, 25, 30, 50, 60];

function outStatsText() {
  const now = Date.now();
  const list = Object.values(S.outStats).filter((x) => now - x.at < 5000).sort((a, b) => String(a.outputId).localeCompare(String(b.outputId)));
  if (!list.length) return '';
  return list.map((x) => `${x.outputId}: ${Math.round(x.fps)} fps${x.dropped ? ` · ${x.dropped} verworfen` : ''}`).join('   ');
}
/** Anzeige in der Werkzeugleiste: niedrigste Bildrate aller Ausgänge, Details im Tooltip. */
function showOutStats() {
  const b = $('#fpsBadge');
  const now = Date.now();
  const list = Object.values(S.outStats).filter((x) => now - x.at < 5000 && outputsOn());
  if (!list.length) { b.hidden = true; return; }
  b.hidden = false;
  const playing = list.some((x) => x.playing);
  const min = Math.min(...list.map((x) => x.fps));
  const target = S.project.playback.fps || 60;
  b.textContent = playing ? `${Math.round(min)} fps` : tr('Standbild');
  b.classList.toggle('warn', playing && min < target * 0.8 && min < 23);
  b.dataset.tip = tr(playing ? `Bildrate je Ausgang: ${outStatsText()}` : 'Die Ausgänge zeichnen nur bei Änderungen neu.');
}
setInterval(showOutStats, 2000);

// ---------- Ton
const A = () => S.project.audio;
let audioDevices = [];
async function refreshAudioDevices() { audioDevices = await audio.devices(); }
navigator.mediaDevices?.addEventListener?.('devicechange', async () => { await refreshAudioDevices(); if (S.mode === 'output') refresh(); });
function syncAudio() { return audio.sync(S.project.playback, S.play, A()).catch((e) => console.warn('Ton:', e.message)); }
setInterval(() => { if (A().enabled) syncAudio(); }, 250);

const dbText = (db) => (db <= -60 ? '−∞' : `${db > 0 ? '+' : ''}${nf(db, 1)} dB`);
function setSpeaker(k, patch, rebuild = true) {
  const a = A();
  for (let i = a.channels.length; i <= k; i++) a.channels[i] = speakerAt(a, i);
  Object.assign(a.channels[k], patch);
  markDirty();
  syncAudio();
  if (rebuild) refresh();
}
// Quellen zur Wahl: mindestens 16, mehr wenn das Video mehr Kanäle hat (bis 32)
function routeOptions(k, count) {
  const auto = resolveRoute('auto', k, audio.srcCount);
  return [['auto', `Auto · ${auto + 1}`], ['off', 'Aus'],
    ...Array.from({ length: count }, (_, i) => [String(i), `${i + 1}${i === 0 ? ' · L' : i === 1 ? ' · R' : ''}`]), ['sum', 'Mono']];
}
const parseRoute = (v) => (v === 'off' || v === 'sum' || v === 'auto' ? v : Number(v));

function audioGroup() {
  const a = A();
  const info = audio.info();
  const maxCh = Math.min(MAX_SPEAKERS, info?.maxChannels || MAX_SPEAKERS);
  const dev = audioDevices.find((d) => d.deviceId === (a.deviceId || 'default')) || audioDevices.find((d) => d.deviceId === 'default');
  const sub = !a.enabled ? null : info ? `${dev?.label || 'Standardgerät'} · ${Math.min(a.speakers, info.maxChannels)} von ${info.maxChannels} Kanälen · ${nf(info.sampleRate / 1000, 1)} kHz · ${nf(info.latency * 1000, 0)} ms` : 'Startet …';
  const speakers = Array.from({ length: Math.min(a.speakers, maxCh) }, (_, k) => speakerAt(a, k));
  const srcListed = Math.min(SOURCE_CHANNELS, Math.max(LISTED_SOURCES, audio.srcCount, ...speakers.map((c) => (typeof c.route === 'number' ? c.route + 1 : 0))));
  return [
    group(
      r('Ton ausgeben', switchCtl(a.enabled, async (on) => { a.enabled = on; markDirty(); refresh(); if (on) await refreshAudioDevices(); await syncAudio(); refresh(); }, { id: 'swAudio' }), { sub }),
      r('Gesamtpegel', rangeCtl(a.master, -60, 6, 0.5, dbText, (v) => { a.master = v; syncAudio(); }, () => markDirty())),
    ),
    a.enabled ? tuningGroup() : null,
    more('audioSetup', 'Audiogerät',
      group(
        r('Gerät', select([['', 'Standardgerät des Systems'], ...audioDevices.filter((d) => d.deviceId !== 'default' && d.deviceId !== 'communications').map((d) => [d.deviceId, d.label || 'Gerät'])], a.deviceId,
          async (v) => { a.deviceId = v; markDirty(); syncAudio().then(() => refresh()); }), { tip: 'Ausgabegerät, z. B. ein Mehrkanal-Interface. Unter Windows erscheinen hier die WDM/WASAPI-Geräte des Treibers, ASIO wird nicht unterstützt.' }),
        r('Sample-Rate', select(SAMPLE_RATES.map((s) => [s, s ? `${nf(s / 1000, 1)} kHz` : 'Wie Gerät']), a.sampleRate, async (v) => { a.sampleRate = Number(v); markDirty(); syncAudio().then(() => refresh()); }),
          { tip: 'Rate der Verarbeitung. Weicht sie vom Gerät ab, rechnet das System um. „Wie Gerät“ vermeidet das.' }),
        r('Puffergröße', select(BUFFER_SIZES.map((b) => [b, `${b} Samples`]), a.buffer, async (v) => { a.buffer = Number(v); markDirty(); syncAudio().then(() => refresh()); }),
          { tip: 'Wunschwert für das System. Größer ist stabiler, kleiner reagiert schneller. Bild und Ton werden um die tatsächliche Latenz ausgeglichen.' }),
        r('Lautsprecher', select(Array.from({ length: maxCh }, (_, i) => [i + 1, String(i + 1)]), Math.min(a.speakers, maxCh), (v) => { a.speakers = Number(v); markDirty(); syncAudio(); refresh(); }),
          { tip: `Anzahl der Ausgangskanäle. Das Gerät bietet ${info?.maxChannels ?? '?'} Kanäle, die App nutzt bis zu ${MAX_SPEAKERS}.` }),
        info ? r('Tatsächlich', el('span', { class: 'muted' }, `${nf(info.sampleRate / 1000, 1)} kHz · ${nf(info.latency * 1000, 0)} ms Latenz`)) : null,
      )),
    more('audioMix', 'Kanäle und Pegel',
      el('div', { class: 'group mixer', id: 'mixer' },
        el('div', { class: 'mx-head' }, el('span', { 'data-tip': 'Ausgangskanal am Audiogerät' }, 'Nr.'), el('span', { 'data-tip': 'Kanal des Videos. Auto: Lautsprecher 1 bekommt Kanal 1, 2 bekommt 2 usw.; hat das Video weniger Kanäle, geht es reihum weiter. Mono mischt alle Kanäle.' }, 'Quelle'), el('span', { 'data-tip': 'Pegelanzeige nach Gesamt- und Einzelpegel' }, 'Pegel'), el('span', {})),
        ...speakers.map((c, k) => el('div', { class: `mx-row ${c.mute ? 'muted-ch' : ''}` },
          el('span', { class: 'mx-n' }, String(k + 1)),
          select(routeOptions(k, srcListed), String(c.route ?? 'auto'), (v) => setSpeaker(k, { route: parseRoute(v) }), { 'aria-label': `Quelle für Ausgang ${k + 1}` }),
          el('div', { class: 'mx-level' },
            el('div', { class: 'meter', 'data-k': k }, el('i')),
            rangeCtl(c.gain, -60, 6, 0.5, dbText, (v) => setSpeaker(k, { gain: v }, false), () => {})),
          el('button', { class: `icon-btn ${c.mute ? 'on' : ''}`, 'data-tip': c.mute ? 'Ton an' : 'Stumm', 'aria-label': c.mute ? 'Ton an' : 'Stumm', html: icon(c.mute ? 'volumeOff' : 'volume', 14), onclick: () => setSpeaker(k, { mute: !c.mute }) }))),
        el('div', { class: 'r' }, el('div', { class: 'lbl' }),
          el('div', { class: 'ctl' }, el('button', { class: 'btn', onclick: () => { A().channels = []; markDirty(); syncAudio(); refresh(); } }, 'Zurücksetzen'))))),
  ];
}

// Licht per DMX passend zum Bild (lights.js)
const lights = createLights({ el, ic, icon, tr, nf, api, S, markDirty, refresh, toast, r, group, gtitle, infoBtn, switchCtl, rangeCtl, select, input, more });
// Raumeinmessung (Assistent in tuning.js)
const tuning = createTuning({ el, ic, icon, tr, nf, api, audio, A, markDirty, refresh, toast, peakingResponse, infoBtn });
const camcal = createCamcal({ el, ic, tr, nf, api, S, active, displayName, lensFor, markDirty, refresh, toast, scheduleSolve, solveNow, infoBtn, pushUndo, ensureWarp, toggleOutputs: (v) => toggleOutputs(v), setPlay: (v) => setPlay(v),
  viewPose: () => ({ position: view.camera.position.clone(), target: view.controls.target.clone() }) });
function cameraGroup(p) {
  const n = p.autoPoints?.length || 0;
  return [
    gtitle('Kamera'),
    group(
      n ? r('Kamera-Punkte', el('div', { style: 'display:flex;gap:10px;align-items:center' },
        el('span', { class: 'muted' }, String(n)),
        el('button', { class: 'link quiet', id: 'btnCamClear', onclick: () => { p.autoPoints = []; p.autoCal = null; scheduleSolve(p); markDirty(); refresh(); } }, 'Entfernen')),
      { sub: tr(`${p.autoCal?.positions || 1} Standort(e) · ${new Date(p.autoCal?.date || Date.now()).toLocaleDateString(locale())}`), tip: 'Punkte aus der Kamera-Kalibrierung. Sie werden zusammen mit den Punkten von Hand verwendet.' }) : null,
      el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, n ? 'Neu messen' : 'Automatisch'), infoBtn('Kalibriert diesen Projektor mit Webcam und Testmustern.')),
        el('div', { class: 'ctl' }, el('button', { class: 'btn', id: 'btnCamcal', disabled: !S.model, onclick: () => camcal.open(p.id) }, ic('camera', 14), 'Mit Kamera kalibrieren …'))),
      r('Gesamtausgleich', el('button', { class: 'btn', id: 'btnCamGlobal', disabled: !S.model || !S.project.projectors.some((x) => x.solution), onclick: () => camcal.openGlobal() }, 'Alle ausgleichen …'),
        { tip: 'Misst an jedem Kamera-Standort alle Projektoren, die die Kamera sieht, und löst dann alle Projektoren gemeinsam. Überschneidungen passen danach genau zueinander. Grobe Lösungen von Hand reichen als Start. Im Fenster wählbar: Projektoren gleichzeitig messen und die Überlappungen gleich mitmessen.' })),
  ];
}
function tuningGroup() {
  const t = A().tuning;
  const when = t?.date ? new Date(t.date).toLocaleDateString(locale()) : '';
  return group(
    t ? r('Einmessung', switchCtl(!!t.enabled, (on) => { t.enabled = on; markDirty(); syncAudio(); refresh(); }, { id: 'swTuning' }),
      { sub: `${t.enabled ? 'An' : 'Aus'} · ${t.positions} Messstellen · ${when}`, tip: 'Gleicht Laufzeit, Pegel und Klang der Lautsprecher an, gemittelt über die Liegefläche. Zum Vergleichen aus- und einschalten.' })
      : r('Einmessung', el('span', { class: 'muted' }, 'Noch nicht gemessen'), { tip: 'Misst alle Lautsprecher an mehreren Stellen mit dem Handy oder einem Messmikrofon und gleicht Laufzeit, Pegel und Klang an.' }),
    el('div', { class: 'r' }, el('div', { class: 'lbl' }), el('div', { class: 'ctl' }, el('button', { class: 'btn', id: 'btnTune', onclick: () => tuning.open() }, ic('mic', 14), t ? 'Neu einmessen …' : 'Einmessen …'))),
  );
}

// Pegelanzeige nur, solange das Mischpult sichtbar ist und Ton läuft
(function meterLoop() {
  requestAnimationFrame(meterLoop);
  const mx = document.getElementById('mixer');
  if (!mx || !mx.offsetParent || !A().enabled || !S.play.playing) return;
  const lv = audio.levels();
  for (const m of mx.querySelectorAll('.meter')) {
    const db = lv[Number(m.dataset.k)] ?? -90;
    const f = Math.max(0, Math.min(1, (db + 60) / 60));
    m.firstChild.style.clipPath = `inset(0 ${(100 - f * 100).toFixed(1)}% 0 0)`;
    m.classList.toggle('clip', db > -0.5);
  }
})();

// ------------------------------------------------------------------ TouchDesigner live (OSC)
const liveTimers = {};
function sendLive(p, immediate = false) {
  const td = S.project.td;
  if (!td.live || !p.solution) return;
  clearTimeout(liveTimers[p.id]);
  liveTimers[p.id] = setTimeout(async () => {
    const ex = exportProjector(p, { modelRadius: S.model?.radius });
    const res = await api.oscSend(td.host, Number(td.port), '/kalibrator/projector', [JSON.stringify(ex)]);
    S.liveStatus = res.ok ? `Zuletzt ${displayName(p)} um ${new Date().toLocaleTimeString(locale())}` : `Fehler: ${res.error}`;
    if (S.mode === 'output') refresh();
  }, immediate ? 0 : 80);
}
function sendAllLive() {
  for (const p of S.project.projectors) sendLive(p, true);
}

// ------------------------------------------------------------------ Ausgänge
let bcQueued = false;
function broadcast() {
  if ((!outputsOn() && !isMaster()) || bcQueued) return;
  bcQueued = true;
  requestAnimationFrame(() => {
    bcQueued = false;
    api.broadcast({
      type: 'state',
      // Kamera-Punkte braucht die Ausgabe nicht (spart Kopieren bei jeder Änderung)
      project: { ...S.project, projectors: S.project.projectors.map(({ autoPoints, ...rest }) => rest) },
      activeId: S.activeId,
      activePointId: S.activePointId,
      dark: [...S.dark].filter((id) => S.project.projectors.some((p) => p.id === id)),
      play: S.play,
      warpEdit: warpEditing(),
      markers: S.mode === 'calibrate',
      activeHandle: S.activeHandle,
      activePin: S.activePin,
      lang: getLang(),
      thumbs: monitorWanted(),
      thumbsBig: monitorBig,
      modelPath: S.project.model.path,
    });
  });
}

async function syncOpenOutputs() {
  S.openOutputs = new Set(await api.openOutputIds());
}

async function toggleOutputs(force) {
  if (S.cluster.role === 'client') return;
  const open = force ?? !outputsOn();
  S.outputsWanted = open;
  if (!open) {
    await api.closeAllOutputs();
    S.openOutputs.clear();
    S.remoteOn = false;
    if (isMaster()) api.clusterOutputs(false);
    return refresh();
  }
  const assigned = S.project.outputs.filter((o) => !isRemote(o) && o.displayId != null && S.displays.some((d) => d.id === o.displayId));
  const remote = S.project.outputs.filter((o) => isRemote(o) && o.hostDisplay != null);
  if (!assigned.length && !remote.length) {
    toast('Erst unter „Einrichten“ einen Bildschirm für HDMI A oder B wählen.');
    return refresh();
  }
  if (isMaster()) { S.remoteOn = remote.length > 0; api.clusterOutputs(S.remoteOn); broadcast(); }
  S.unstableDisplays.clear();
  renderDisplayAlert();
  let unstable = 0;
  for (const o of assigned) { const r = await api.openOutput(o.displayId, o.id); if (r?.error === 'unstable') unstable++; }
  if (unstable) toast('Signal instabil. Auf 30 Hz stellen und gleich erneut versuchen.');
  await syncOpenOutputs();
  refresh();
  setTimeout(() => { broadcast(); }, 800);
}

api.onOutputEvent((msg) => {
  if (msg.type === 'ready') { broadcast(); return; }
  if (msg.type === 'patternShown') return camcal.onShown(msg);
  if (msg.type === 'key') return handleKey(msg);
  if (msg.type === 'stats') { S.outStats[msg.outputId] = { ...msg, at: Date.now(), droppedSum: (S.outStats[msg.outputId]?.droppedSum || 0) + (msg.dropped || 0) }; return showOutStats(); }
  if (msg.type === 'thumb') { S.thumbs[msg.outputId] = { url: msg.url, w: msg.w, h: msg.h, at: Date.now() }; return renderMonitor(); }
  if (msg.type === 'pointer') {
    // Klick/Ziehen auf einem Projektor-Ausgang
    if (msg.projectorId !== S.activeId) {
      if (msg.phase === 'down') selectProjector(msg.projectorId);
      return;
    }
    const p = active();
    if (warpEditing()) return onWarpPointer([msg.u, msg.v], msg.phase === 'down' ? 'down' : msg.phase === 'up' ? 'up' : 'move');
    // Klickposition auf dem Projektor -> Bildkoordinate vor der Feinkorrektur
    if (!isIdentity(p.warp)) {
      const [su, sv] = inverse(p.warp, msg.u / p.resolution[0], msg.v / p.resolution[1]);
      msg = { ...msg, u: su * p.resolution[0], v: sv * p.resolution[1] };
    }
    let pt = activePoint();
    if (msg.phase === 'down') {
      // nahen Punkt wählen, sonst aktiven Punkt hierher setzen
      const near = p.points.find((x) => x.image && Math.hypot(x.image[0] - msg.u, x.image[1] - msg.v) < 25);
      if (near && near !== pt) { selectPoint(near.id); return; }
      if (!pt) return toast('Erst im Modell einen Punkt anklicken, dann hier auf der Decke platzieren.');
      pushUndo();
    }
    if (pt) setImage(pt, msg.u, msg.v, msg.phase === 'up' ? 0 : 30);
  }
});
api.onOutputClosed(async () => { await syncOpenOutputs(); refresh(); });
api.onDisplaysChanged(() => displaysChanged());
api.onDisplaysUnstable?.((info) => displayUnstable(info));
let clusterRefresh = 0;
api.onClusterEvent((ev) => {
  if (ev.type === 'clients') {
    S.cluster.clients = ev.clients;
    // Ausgaberechner neu verbunden: Zustand und Masken gleich nachschicken
    if (outputsOn()) { S.remoteOn = S.project.outputs.some((o) => isRemote(o) && o.hostDisplay != null); if (S.remoteOn) api.clusterOutputs(true); }
    if (S.mode === 'setup' && Date.now() - clusterRefresh > 400) { clusterRefresh = Date.now(); refresh(); }
  } else if (ev.type === 'client') {
    S.cluster.status = ev.status;
    S.cluster.masters = ev.masters;
    if (!document.activeElement?.closest?.('#clusterSheet')) renderClusterSheet();
  } else if (ev.type === 'problem') {
    S.cluster.problem = ev.problem;
    if (S.mode === 'setup') refresh();
  } else if (ev.type === 'error') {
    toast(`Verbund: ${ev.error}`);
  }
});

// ------------------------------------------------------------------ Tastatur
function handleKey(e) {
  const p = active();
  const pt = activePoint();
  const step = e.shiftKey ? 10 : e.altKey ? 0.25 : 1;
  const mv = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
  if (warpEditing() && p.warp) {
    const n = p.warp.offsets.length;
    if (mv && (S.activeHandle != null || S.activePin != null)) {
      if (!e.repeat) pushUndo();
      moveWarpSelection(p, mv[0] / p.resolution[0], mv[1] / p.resolution[1]);
      markDirty(); refresh(true);
      return true;
    }
    if ((e.key === 'Delete' || e.key === 'Backspace') && removeActivePin(p)) return true;
    if (e.key === 'Escape' && (S.activeHandle != null || S.activePin != null)) { selectWarp(null, null); refresh(true); return true; }
    if (e.key === 'Tab') { selectWarp(((S.activeHandle ?? -1) + (e.shiftKey ? -1 : 1) + n) % n, null); refresh(true); return true; }
  }
  if (mv && pt?.image) {
    if (!e.repeat) pushUndo();
    setImage(pt, pt.image[0] + mv[0], pt.image[1] + mv[1], e.repeat ? 60 : 0);
    return true;
  }
  if (e.key === 'Tab' && p.points.length) {
    const i = p.points.findIndex((x) => x.id === S.activePointId);
    const n = p.points.length;
    selectPoint(p.points[(i + (e.shiftKey ? -1 : 1) + n) % n].id);
    mouseToPointSoon(activePoint());
    return true;
  }
  if ((e.key === 'Delete' || e.key === 'Backspace') && pt) { deleteActivePoint(); return true; }
  if (e.key === ' ' && items().length) { togglePlay(); return true; }
  if (e.key === 'Escape' && S.paintTool) { setPaintTool(null); return true; }
  if (e.key === 'Escape') { S.activePointId = null; S.pendingRepick = false; S.pendingAdd = false; S.pickCenter = false; S.activeMaskId = null; $('#helpMenu').classList.add('hidden'); refresh(); return true; }
  if (e.key.toLowerCase() === 'b' && !e.ctrlKey && !e.metaKey && !e.altKey && p) { toggleDark(p, e.shiftKey); return true; }
  if (/^[1-9]$/.test(e.key) && !e.ctrlKey && !e.metaKey) {
    const target = S.project.projectors[Number(e.key) - 1];
    if (target) selectProjector(target.id);
    return true;
  }
  if (e.key === 'Enter' && S.mode === 'blend') {
    const m = p.masks.find((x) => x.id === S.activeMaskId);
    if (m && !m.closed && m.points.length >= 3) { m.closed = true; refresh(); }
    return true;
  }
  return false;
}
// ------------------------------------------------------------------ Projektorbild groß über der 3D-Ansicht
function layoutPreviewBig() {
  const pb = $('.preview-block');
  if (!S.previewBig) { pb.style.cssText = ''; return; }
  const r = $('.stage').getBoundingClientRect(), pad = 16, cap = 52;
  const w = Math.min(r.width - 2 * pad, ((r.height - 2 * pad - cap) * 16) / 9);
  Object.assign(pb.style, { left: `${r.left + (r.width - w) / 2}px`, top: `${r.top + pad}px`, width: `${w}px` });
}
function setPreviewBig(on) {
  S.previewBig = on;
  if (!on) S.paintTool = null;
  refresh();
  document.body.classList.toggle('preview-big', on);
  const b = $('#btnPreviewBig');
  b.setAttribute('aria-pressed', String(on));
  b.dataset.tip = tr(on ? 'Wieder klein (Esc)' : 'Groß anzeigen, um Punkte, Feinkorrektur und Masken zu bearbeiten (Esc schließt)');
  b.setAttribute('aria-label', tr(on ? 'Verkleinern' : 'Vergrößern'));
  b.innerHTML = `${icon(on ? 'shrink' : 'expand', 14)}<span>${tr(on ? 'Verkleinern' : 'Vergrößern')}</span>`;
  layoutPreviewBig();
}
$('#btnPreviewBig').onclick = () => setPreviewBig(!S.previewBig);
setPreviewBig(false);
window.addEventListener('resize', () => { if (S.previewBig) layoutPreviewBig(); });

window.addEventListener('keydown', (e) => {
  if (!$('#tuneSheet').classList.contains('hidden')) { if (e.key === 'Escape') tuning.close(); return; }
  if (!$('#lightsSheet').classList.contains('hidden')) { if (e.key === 'Escape' && !['INPUT', 'SELECT'].includes(document.activeElement?.tagName)) lights.close(); return; }
  if (!$('#camSheet').classList.contains('hidden')) { if (e.key === 'Escape') camcal.close(); return; }
  if (!$('#onboarding').classList.contains('hidden')) {
    if (e.key === 'Escape') closeOnboarding(false);
    return;
  }
  if (e.key === 'Escape' && S.previewBig && S.activeHandle == null && S.activePin == null && !document.querySelector('.side-label-edit')) { setPreviewBig(false); return; }
  const ae = document.activeElement;
  const tag = ae?.tagName;
  if ((tag === 'INPUT' && ae.type !== 'checkbox') || tag === 'SELECT' || tag === 'TEXTAREA') return;
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); return e.shiftKey ? redo() : undo(); }
  if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); return redo(); }
  if (mod) return;
  if (handleKey(e)) e.preventDefault();
});

function deleteActivePoint() {
  const p = active();
  const i = p.points.findIndex((x) => x.id === S.activePointId);
  if (i < 0) return;
  pushUndo();
  p.points.splice(i, 1);
  S.activePointId = p.points[Math.min(i, p.points.length - 1)]?.id ?? null;
  scheduleSolve(p);
  markDirty();
  refresh();
}

// ------------------------------------------------------------------ Datei / Projekt
const DEMO_FILE = 'Gewoelbedecke_mit_Wandstreifen_16k.obj';
const isDemo = () => (S.project.model.path || '').replace(/\\/g, '/').endsWith(`examples/${DEMO_FILE}`);
async function loadDemo() {
  const { examples } = await api.paths();
  const ok = await loadModelFromPath(`${examples}/${DEMO_FILE}`);
  if (ok) { S.project.model.name = 'Demo: Gewölbedecke'; refresh(); }
  return ok;
}

async function loadModelFromPath(path) {
  try {
    const text = await api.readFile(path, 'utf8');
    S.model = buildModel(text);
    S.project.model = { path, name: path.split(/[\\/]/).pop() };
    view.setModel(S.model);
    preview.setModel(S.model);
    refresh();
    return true;
  } catch (err) {
    toast(`Modell konnte nicht geladen werden: ${err.message}`);
    return false;
  }
}

async function chooseModel() {
  const files = await api.openDialog({ title: '3D-Modell laden', filters: [{ name: 'OBJ', extensions: ['obj'] }], properties: ['openFile'] });
  if (files?.[0]) { await loadModelFromPath(files[0]); markDirty(); }
}

function serialize() {
  return JSON.stringify({ app: 'projection-studio', ...S.project }, null, 1);
}

const PROJECT_FILTER = { name: 'Projection-Studio-Projekt', extensions: [PROJECT_EXT] };

/** Speichern; true, wenn gespeichert wurde. Ältere .json-Projekte werden als .psproj daneben gespeichert, die alte Datei bleibt. */
async function save(as = false) {
  let path = S.projectPath;
  if (!path || as || isLegacyProjectFile(path)) {
    const defaultPath = path ? withProjectExt(path) : `Mapping.${PROJECT_EXT}`;
    path = await api.saveDialog({ title: 'Projekt speichern', defaultPath, filters: [PROJECT_FILTER] });
    if (!path) return false;
  }
  await api.writeFile(path, serialize());
  S.projectPath = path;
  S.dirty = false;
  S.project.name = projectNameOf(path);
  api.addRecent?.(path);
  refresh();
  toast('Gespeichert');
  return true;
}

/** Vor dem Wechsel zu einem anderen Projekt: ungesicherte Änderungen an einer gespeicherten Datei nicht still verwerfen. */
async function confirmDiscard() {
  if (!S.dirty || !S.projectPath || !api.askUnsaved) return true;
  const r = await api.askUnsaved(projectNameOf(S.projectPath));
  if (r === 0) return save();
  return r === 1;
}

async function openProject(path) {
  if (!path) {
    const files = await api.openDialog({ title: 'Projekt öffnen', filters: [{ name: 'Projection-Studio-Projekt', extensions: OPEN_EXTS }], properties: ['openFile'] });
    if (!files?.[0]) return;
    path = files[0];
  }
  if (path === S.projectPath && !S.dirty) return;
  if (!(await confirmDiscard())) return;
  let data;
  try {
    data = JSON.parse(await api.readFile(path, 'utf8'));
    if (!data || !Array.isArray(data.projectors)) throw new Error(tr('keine Projektdatei'));
  } catch (err) {
    toast(`${tr('Projekt konnte nicht geöffnet werden')}: ${err.message}`);
    return;
  }
  await applyProject(data);
  S.projectPath = path;
  S.dirty = false;
  api.addRecent?.(path);
  refresh();
  toast('Projekt geöffnet');
}
api.onOpenProject?.((path) => openProject(path));

async function applyProject(data) {
  S.project = migrateProject(data);
  S.activeId = S.project.projectors[0].id;
  S.activePointId = null;
  S.results = {};
  S.dark.clear();
  undoStack.length = redoStack.length = 0;
  if (S.project.model.path && (await api.exists(S.project.model.path))) await loadModelFromPath(S.project.model.path);
  for (const p of S.project.projectors) if (p.points.length) scheduleSolve(p);
  S.play = { playing: false, startedAt: Date.now(), pausedAt: 0, loop: S.project.playback.loop };
  loadVideoMeta();
  refresh();
}

let autosaveTimer;
async function writeAutosave() {
  const { userData } = await api.paths();
  await api.writeFile(`${userData}/autosave.kalib.json`, serialize());
}
function markDirty() {
  S.dirty = true;
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(writeAutosave, 1500);
}
// Vor dem Neustart für ein Update: ausstehende Sicherung sofort schreiben (vom Hauptprozess aufgerufen).
window.flushAutosave = async () => {
  if (!S.dirty) return;
  clearTimeout(autosaveTimer);
  await writeAutosave();
};

// ------------------------------------------------------------------ Blending + Export
/** Masken in voller Auflösung (nur für den Export; Vorschau und Ausgänge rechnen live). */
function computeBlend() {
  const solved = S.project.projectors.filter((p) => p.solution && p.enabled);
  if (!S.model || !solved.length) return null;
  return computeBlendMasks(S.model, S.project);
}

async function exportTD() {
  const solved = S.project.projectors.filter((p) => p.solution);
  if (!solved.length) return toast('Noch kein Projektor kalibriert.');
  const dirs = await api.openDialog({ title: 'Ordner der TouchDesigner-Datei wählen (dort entsteht „kalibrierung“)', properties: ['openDirectory', 'createDirectory'] });
  if (!dirs?.[0]) return;
  const base = `${dirs[0]}/kalibrierung`;
  const blend = computeBlend();
  const projectors = [];
  for (const p of solved) {
    const ex = exportProjector(p, { modelRadius: S.model?.radius });
    const b = blend?.[p.id];
    if (b) {
      ex.maskFile = `masken/${p.id}.png`;
      const blob = await new Promise((r) => b.canvas.toBlob(r, 'image/png'));
      await api.writeFile(`${base}/${ex.maskFile}`, new Uint8Array(await blob.arrayBuffer()));
    }
    if (!isIdentity(p.warp)) {
      ex.warp = p.warp;
      ex.warpShader = `feinkorrektur/${p.id}.frag`;
      await api.writeFile(`${base}/${ex.warpShader}`, touchDesignerShader(p.warp));
    }
    projectors.push(ex);
  }
  const out = {
    app: 'Projection Studio',
    version: 1,
    created: new Date().toISOString(),
    model: S.project.model,
    conventions: {
      world: 'Koordinaten des OBJ-Modells (Y oben)',
      matrices: 'row-major, Spaltenvektoren (p\' = M p)',
      touchdesigner: 'Transform-Reihenfolge srt, Rotation xyz, FOV horizontal, winx/winy = Lens Shift',
    },
    blend: S.project.blend,
    projectors,
  };
  await api.writeFile(`${base}/kalibrierung.json`, JSON.stringify(out, null, 2));
  const { td } = await api.paths();
  try {
    for (const n of ['apply_calibration.py', 'osc_callbacks.py']) await api.writeFile(`${base}/${n}`, await api.readFile(`${td}/${n}`, 'utf8'));
  } catch { /* im Browser-Modus nicht vorhanden */ }
  toast(`Export fertig: ${projectors.length} Projektor(en) → ${base}`);
  api.showItem(`${base}/kalibrierung.json`);
}

// ------------------------------------------------------------------ Kleinkram
let toastTimer;
function toast(text) {
  const t = $('#toast');
  t.textContent = tr(text);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
}

function clearPoints() {
  const p = active();
  if (!p.points.length) return;
  pushUndo();
  p.points = [];
  p.solution = null;
  S.activePointId = null;
  S.results[p.id] = {};
  markDirty();
  refresh();
  toast('Alle Punkte gelöscht. Mit Strg/Cmd+Z rückgängig.');
}

// ------------------------------------------------------------------ Einführung
const ACC = 'var(--accent)';
const ART = {
  // Einfarbig: Gewölbe in Grau, ein Projektor mit seinem Lichtkegel in der Akzentfarbe
  welcome: `<svg width="210" height="112" viewBox="0 0 240 128" fill="none" stroke-linecap="round" stroke-linejoin="round">
    <path d="M12 62 Q66 -2 120 26 Q174 -2 228 62" stroke="currentColor" stroke-width="1.6" opacity=".5"/>
    <path d="M40 62 Q80 26 120 38 Q160 26 200 62" stroke="currentColor" stroke-width="1.2" opacity=".28"/>
    <path d="M120 26 V38 M12 62 H228" stroke="currentColor" stroke-width="1.2" opacity=".22"/>
    <path d="M120 118 L66 22 Q93 12 120 26 Q147 12 174 22 Z" fill="${ACC}" opacity=".1"/>
    <path d="M120 118 L66 22 M120 118 L174 22" stroke="${ACC}" stroke-width="1.2" opacity=".55"/>
    <path d="M66 22 Q93 12 120 26 Q147 12 174 22" stroke="${ACC}" stroke-width="2.2"/>
    <rect x="109" y="112" width="22" height="11" rx="3" fill="${ACC}"/>
  </svg>`,
  pick: `<svg viewBox="0 0 160 120" width="100%" height="100%" fill="none" stroke-linecap="round" stroke-linejoin="round">
    <path d="M18 98 Q80 10 142 98" stroke="#8e8e93" stroke-width="2"/><path d="M48 98 Q80 50 112 98" stroke="#8e8e93" stroke-width="1.5" opacity=".6"/>
    <path d="M18 98 H142" stroke="#8e8e93" stroke-width="1.5" opacity=".5"/>
    <circle cx="80" cy="54" r="11" stroke="${ACC}" stroke-width="1.5" opacity=".45"/><circle cx="80" cy="54" r="4.5" fill="${ACC}"/>
    <path d="M88 61 l16 6.5 -6.1 1.6 -1.6 6.1z" fill="#fff" stroke="#111" stroke-width="1.2"/>
  </svg>`,
  move: `<svg viewBox="0 0 160 120" width="100%" height="100%" fill="none" stroke-linecap="round" stroke-linejoin="round">
    <rect x="16" y="18" width="128" height="80" rx="3" stroke="#8e8e93" stroke-width="1.5" opacity=".6"/>
    <path d="M30 98 Q80 30 130 98" stroke="#8e8e93" stroke-width="1.5" opacity=".45"/>
    <g opacity=".45" stroke="${ACC}" stroke-width="1.5"><circle cx="50" cy="44" r="7"/><path d="M50 32v6M50 50v6M38 44h6M56 44h6"/></g>
    <path d="M60 50 Q70 58 74 60" stroke="${ACC}" stroke-width="1.5" stroke-dasharray="3 3"/><path d="M70 63 l5 -2 -1 -5" stroke="${ACC}" stroke-width="1.5"/>
    <g stroke="${ACC}" stroke-width="2"><circle cx="80" cy="64" r="7"/><path d="M80 52v6M80 70v6M68 64h6M86 64h6"/></g>
  </svg>`,
  check: `<svg viewBox="0 0 160 120" width="100%" height="100%" fill="none" stroke-linecap="round" stroke-linejoin="round">
    <path d="M18 70 Q80 4 142 70" stroke="#8e8e93" stroke-width="2"/>
    <path d="M80 112 L30 52 M80 112 L130 52" stroke="${ACC}" stroke-width="1.2" opacity=".5"/><path d="M30 52 Q80 8 130 52" stroke="${ACC}" stroke-width="2.5"/>
    <rect x="70" y="106" width="20" height="10" rx="3" fill="${ACC}"/>
    <circle cx="128" cy="96" r="11" fill="${ACC}"/><path d="M122.5 96 l3.8 3.8 7.2 -7.2" stroke="#fff" stroke-width="2"/>
  </svg>`,
};

let obPage = 0;
let obShown = -1; // zuletzt gezeigte Seite, für die Richtung des Übergangs
const OB_PAGES = 4;
function onboardingSeen() { try { return localStorage.getItem('kalib.onboarded') === '1'; } catch { return false; } }
function showOnboarding(page = 0) {
  obPage = page;
  $('#onboarding').replaceChildren();
  $('#onboarding').classList.remove('hidden');
  renderOnboarding();
}
function closeOnboarding(start = false) {
  $('#onboarding').classList.add('hidden');
  if (!S.model) loadDemo();
  try { localStorage.setItem('kalib.onboarded', '1'); } catch { /* egal */ }
  if (start) { S.activeId = S.project.projectors[0].id; S.activePointId = null; setMode('calibrate'); }
}
function feat(iconName, title, text) {
  return el('div', { class: 'feat' }, el('div', { class: 'fi', html: icon(iconName, 20) }), el('b', {}, title), el('span', {}, text));
}
function renderOnboarding() {
  const pages = [
    () => [
      el('div', { class: 'hero', html: ART.welcome }),
      el('h1', { id: 'obTitle' }, 'Willkommen'),
      el('p', { class: 'lead' }, 'Projection Studio richtet mehrere Projektoren an einem 3D-Modell des Raums aus, blendet sie zu einem Bild zusammen und spielt Inhalte darauf ab. Vier Schritte:'),
      el('div', { class: 'feats' },
      feat('monitor', 'Einrichten', '3D-Modell des Raums laden und festlegen, welcher HDMI-Ausgang welche Projektoren speist, direkt oder über einen Video-Wall-Controller.'),
      feat('target', 'Kalibrieren', 'Pro Projektor einige Ecken im Modell anklicken und dieselbe Stelle im Raum treffen. Daraus ergeben sich Position, Ausrichtung und Objektiv.'),
      feat('blend', 'Überblenden', 'Weiche Übergänge in den Überlappungen und gleichmäßige Helligkeit, automatisch aus der Kalibrierung.'),
      feat('projector', 'Ausgabe', 'Videos über alle Projektoren abspielen oder Kalibrierung und Masken an TouchDesigner übergeben.')),
    ],
    () => [
      el('h1', { id: 'obTitle' }, 'Womit möchtest du starten?'),
      el('p', { class: 'lead' }, 'Die Demo ist eine Gewölbedecke mit acht Projektoren.'),
      el('div', { class: 'choices' },
        el('button', { class: `choice ${S.model && isDemo() ? 'on' : ''}`, id: 'obDemo', onclick: async () => { if (!(S.model && isDemo())) await loadDemo(); renderOnboarding(); } },
          el('div', { class: 'ci', html: icon('model', 26) }), el('b', {}, 'Mit der Demo'), el('span', {}, 'Gewölbedecke, 8 Projektoren')),
        el('button', { class: `choice ${S.model && !isDemo() ? 'on' : ''}`, id: 'obOwn', onclick: async () => { await chooseModel(); renderOnboarding(); } },
          el('div', { class: 'ci', html: icon('file', 26) }), el('b', {}, 'Eigenes 3D-Modell'), el('span', {}, S.model && !isDemo() ? S.project.model.name : 'OBJ-Datei wählen …'))),
    ],
    () => [
      el('h1', { id: 'obTitle' }, 'Bildschirme zuordnen'),
      el('p', { class: 'lead' }, 'Je HDMI-Ausgang ein Projektor direkt oder mehrere über einen Video-Wall-Controller. Geht auch später unter „Einrichten“.'),
      el('div', { class: 'group' }, connectionRow(() => renderOnboarding()), ...outputRows({ solo: false }),
        S.project.outputs.filter((x) => !x.solo).length < MAX_VIDEO_OUTPUTS ? el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', { class: 'sub' }, 'Weiterer HDMI-Ausgang')),
          el('div', { class: 'ctl' }, el('button', { class: 'btn', onclick: () => { if (addOutput(S.project)) { markDirty(); refresh(); renderOnboarding(); } } }, ic('plus', 14), 'Ausgang hinzufügen'))) : null),
    ],
    () => [
      el('h1', { id: 'obTitle', style: 'margin-top:8px' }, 'So setzt du einen Punkt'),
      el('p', { class: 'lead' }, 'Vier Punkte pro Projektor reichen für eine erste Lösung. Sechs gut verteilte sind ideal.'),
      el('div', { class: 'how' },
        el('div', {}, el('div', { class: 'pic', html: ART.pick }), el('b', {}, el('span', { class: 'n' }, '1'), 'Ecke anklicken'), el('span', {}, 'Einen der weißen Punkte im 3D-Modell anklicken, am besten weit außen im Bild des Projektors.')),
        el('div', {}, el('div', { class: 'pic', html: ART.move }), el('b', {}, el('span', { class: 'n' }, '2'), 'Fadenkreuz schieben'), el('span', {}, 'Die Maus springt auf den Projektor. Dort das Fadenkreuz auf dieselbe Ecke im Raum ziehen, fein mit den Pfeiltasten.')),
        el('div', {}, el('div', { class: 'pic', html: ART.check }), el('b', {}, el('span', { class: 'n' }, '3'), 'Prüfen'), el('span', {}, 'Ab vier Punkten erscheinen die Kanten. Wo es nicht passt, nachsetzen.'))),
    ],
  ];
  const last = obPage === OB_PAGES - 1;
  const root = $('#onboarding');
  let sheet = root.querySelector(':scope > .sheet');
  // Blatt und Fußleiste bleiben stehen, nur der Inhalt gleitet weiter: kein sichtbares Neuladen
  if (!sheet) {
    sheet = el('div', { class: 'sheet' },
      el('button', { class: 'sheet-close', id: 'obClose', type: 'button', 'aria-label': 'Einführung schließen', 'data-tip': 'Schließen (Esc)', onclick: () => closeOnboarding(false), html: icon('close', 14) }),
      el('div', { class: 'body' }),
      el('div', { class: 'foot' }, el('div', { class: 'dots' }, ...Array.from({ length: OB_PAGES }, () => el('i')))));
    root.replaceChildren(sheet);
    obShown = -1;
  }
  const body = el('div', { class: 'body' }, ...pages[obPage]());
  if (obShown >= 0 && obShown !== obPage) body.classList.add('ob-swap');
  sheet.querySelector('.body').replaceWith(body);
  obShown = obPage;
  const foot = sheet.querySelector('.foot');
  foot.querySelectorAll('.dots i').forEach((d, i) => d.classList.toggle('on', i === obPage));
  foot.replaceChildren(...[foot.querySelector('.dots'),
    obPage > 0 ? el('button', { class: 'btn', onclick: () => { obPage--; renderOnboarding(); } }, 'Zurück') : null,
    el('button', { class: 'btn primary', id: 'obNext', disabled: obPage === 1 && !S.model, onclick: () => { if (last) closeOnboarding(true); else { obPage++; renderOnboarding(); } } }, last ? `Mit ${displayName(S.project.projectors[0])} beginnen` : 'Weiter')].filter(Boolean));
  $('#obNext').focus();
}

// ------------------------------------------------------------------ Hilfe-Menü
function toggleHelp() {
  const m = $('#helpMenu');
  if (!m.classList.contains('hidden')) return m.classList.add('hidden');
  const keys = [[['Klick'], 'Punkt im Modell setzen'], [['←', '→', '↑', '↓'], 'Fadenkreuz verschieben'], [['⇧'], 'mit Pfeil: 10 Pixel'], [['Tab'], 'Nächster Punkt'], [['Entf'], 'Punkt löschen'], [['1', '–', '9'], 'Projektor wählen'], [['B'], 'Bild des Projektors aus/an'], [['⇧', 'B'], 'Nur diesen Projektor zeigen'], [['Esc'], 'Auswahl aufheben'], [[api.platform === 'darwin' ? '⌘' : 'Strg', 'Z'], 'Rückgängig']];
  m.replaceChildren(
    el('button', { role: 'menuitem', onclick: () => { m.classList.add('hidden'); showOnboarding(0); } }, ic('book'), 'Einführung anzeigen'),
    el('button', { role: 'menuitem', onclick: () => { m.classList.add('hidden'); chooseModel(); } }, ic('model'), '3D-Modell laden …'),
    el('hr'),
    el('div', { class: 'ttl' }, 'Sprache'),
    el('div', { class: 'seg lang' }, ...LANGS.map(([id, name]) => el('button', { class: getLang() === id ? 'on' : '', onclick: () => api.setLang(id) }, name))),
    el('hr'),
    el('div', { class: 'ttl' }, 'Tastenkürzel'),
    el('div', { class: 'keys' }, ...keys.flatMap(([k, t]) => [el('span', { class: 'k' }, ...k.map((x) => (x === '–' ? el('span', {}, '–') : el('kbd', {}, x)))), el('span', {}, t)])));
  m.classList.remove('hidden');
  const b = $('#btnHelp').getBoundingClientRect();
  m.style.top = `${b.bottom + 6}px`;
  m.style.left = `${Math.min(b.left, innerWidth - m.offsetWidth - 8)}px`;
}
document.addEventListener('pointerdown', (e) => {
  if (!e.target.closest('#helpMenu, #btnHelp')) $('#helpMenu').classList.add('hidden');
});

// ------------------------------------------------------------------ Verdrahtung
$('#btnOpen').onclick = () => openProject();
$('#btnSave').onclick = () => save();
$('#btnUndo').onclick = undo;
$('#btnRedo').onclick = redo;
$('#btnHelp').onclick = toggleHelp;
$('#btnOutputs').onclick = () => toggleOutputs();
$('#btnAddGroup').onclick = () => addGroup();
$('#btnAddProj').onclick = () => {
  const p = addProjector(S.project);
  if (!p) return toast(`Höchstens ${MAX_PROJECTORS} Projektoren.`);
  S.activeId = p.id;
  markDirty();
  setMode('setup');
  refresh();
  toast(p.output ? `${displayName(p)} hinzugefügt, ${outputLabel(p)}` : `${displayName(p)} hinzugefügt. Alle Felder sind belegt, bitte einen Ausgang wählen.`);
};
$('#btnPlayTb').onclick = () => togglePlay();
$('#btnFocus').onclick = () => view.focus();
document.querySelectorAll('#modes button').forEach((b) => { b.onclick = () => {
  // Beim Überblenden will man die Masken auf den Projektoren sehen, nicht nur in der Vorschau.
  // Bisher musste dafür erst unter „Ausgabe“ „Masken anwenden“ eingeschaltet werden (Praxistest).
  if (b.dataset.mode === 'blend' && S.mode !== 'blend' && !S.project.view.showMask) { S.project.view.showMask = true; markDirty(); }
  setMode(b.dataset.mode);
}; });
document.querySelectorAll('#viewMode button').forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll('#viewMode button').forEach((x) => x.classList.toggle('on', x === b));
    view.setViewMode(b.dataset.view);
  };
});
function toolToggle(id, get, set) {
  const b = $(id);
  b.onclick = () => { set(!get()); b.classList.toggle('on', get()); b.setAttribute('aria-pressed', String(get())); refresh(); };
}
toolToggle('#tglCoverage', () => view.showCoverage, (v) => { view.showCoverage = v; });
toolToggle('#tglFrustums', () => view.showFrustums, (v) => { view.showFrustums = v; });
toolToggle('#tglSnap', () => view.snap, (v) => { view.snap = v; });
toolToggle('#tglVertices', () => S.project.view.showVertices !== false, (v) => { S.project.view.showVertices = v; markDirty(); });
toolToggle('#tglMouse', () => !!S.project.view.mouseFollow, (v) => {
  S.project.view.mouseFollow = v;
  markDirty();
  toast(v ? (S.openOutputs.size ? 'Maus springt zum gewählten Punkt am Projektor' : 'Maus springt zum gewählten Punkt, sobald die Ausgänge geöffnet sind') : 'Maus bleibt, wo sie ist');
});

// ------------------------------------------------------------------ Ausgänge live (kleine Vorschau)
// Die Ausgabefenster schicken nur dann kleine Bilder, wenn diese Vorschau an ist und Ausgänge laufen.
// Die Einstellung gehört zum Rechner, nicht zum Projekt.
let monitorOn = true, monitorBig = false;
try { monitorOn = localStorage.getItem('kalib.monitor') !== '0'; monitorBig = localStorage.getItem('kalib.monitorBig') === '1'; } catch { /* egal */ }
function monitorWanted() { return monitorOn && outputsOn(); }
/** Ausgänge, die gerade Bild liefern: eigene Fenster und, als Hauptrechner, die der Ausgaberechner. */
function liveOutputs() {
  return S.project.outputs.filter((o) => (isRemote(o) ? S.remoteOn && o.hostDisplay != null : o.displayId != null && S.openOutputs.has(o.displayId)));
}
function renderMonitor() {
  const box = $('#outMonitor');
  const list = monitorWanted() ? liveOutputs() : [];
  if (!list.length) { if (!box.hidden) { box.hidden = true; box.replaceChildren(); box.dataset.key = ''; } S.thumbs = {}; return; }
  box.hidden = false;
  box.classList.toggle('big', monitorBig);
  const key = list.map((o) => `${o.id}:${o.name}`).join('|') + getLang();
  if (box.dataset.key !== key) {
    box.dataset.key = key;
    box.replaceChildren(...list.map((o) => el('figure', { 'data-out': o.id, 'data-tip': tr(monitorBig ? 'Klicken: wieder klein' : 'Klicken: größer'), onclick: () => {
      monitorBig = !monitorBig;
      try { localStorage.setItem('kalib.monitorBig', monitorBig ? '1' : '0'); } catch { /* egal */ }
      box.dataset.key = '';
      renderMonitor();
      broadcast(); // Ausgänge schicken die Vorschau dann in passender Größe
    } },
    el('div', { class: 'frame' }, el('span', { class: 'wait' }, tr('wartet …'))),
    el('figcaption', {}, el('span', {}, o.name || o.id), el('span', {})))));
  }
  for (const o of list) {
    const f = box.querySelector(`figure[data-out="${CSS.escape(o.id)}"]`), t = S.thumbs[o.id];
    if (!f || !t) continue;
    let img = f.querySelector('img');
    if (!img) { img = el('img', { alt: '' }); f.querySelector('.frame').replaceChildren(img); }
    if (img.getAttribute('src') !== t.url) img.src = t.url;
    f.querySelector('.frame').style.aspectRatio = `${t.w} / ${t.h}`;
    f.querySelector('figcaption span:last-child').textContent = `${t.w} × ${t.h}`;
  }
}
toolToggle('#tglMonitor', () => monitorOn, (v) => {
  monitorOn = v;
  try { localStorage.setItem('kalib.monitor', v ? '1' : '0'); } catch { /* egal */ }
  if (!v) S.thumbs = {};
  broadcast();
  if (v && !outputsOn()) toast('Die Vorschau erscheint, sobald die Projektoren eingeschaltet sind.');
});
{ const b = $('#tglMonitor'); b.classList.toggle('on', monitorOn); b.setAttribute('aria-pressed', String(monitorOn)); }

/** Schalter, deren Zustand im Projekt steht (ändert sich auch durch Laden und Rückgängig). */
function syncToolToggles() {
  for (const [id, on] of [['#tglVertices', S.project.view.showVertices !== false], ['#tglMouse', !!S.project.view.mouseFollow]]) {
    const b = $(id);
    if (b.classList.contains('on') !== on) { b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); }
  }
}

// Tooltips (ersetzen lange Hilfetexte): erscheinen nach kurzer Verzögerung
(function tooltips() {
  const tip = $('#tooltip');
  let timer, cur;
  document.addEventListener('pointerover', (e) => {
    const t = e.target.closest('[data-tip]');
    if (t === cur) return;
    cur = t;
    clearTimeout(timer);
    tip.classList.remove('show');
    if (!t || !t.dataset.tip) return;
    timer = setTimeout(() => {
      tip.textContent = t.dataset.tip;
      const rc = t.getBoundingClientRect();
      tip.style.left = '0px'; tip.style.top = '0px';
      const w = tip.offsetWidth, h = tip.offsetHeight;
      const x = Math.min(Math.max(8, rc.left + rc.width / 2 - w / 2), innerWidth - w - 8);
      let y = rc.bottom + 8;
      if (y + h > innerHeight - 8) y = rc.top - h - 8;
      tip.style.left = `${x}px`; tip.style.top = `${y}px`;
      tip.classList.add('show');
    }, t.classList.contains('info') ? 150 : 600);
  });
  document.addEventListener('pointerdown', () => { clearTimeout(timer); tip.classList.remove('show'); });
})();
document.body.classList.add(`platform-${api.platform}`);
try { const k = localStorage.getItem('kalib.knob'); if (k) document.documentElement.dataset.knob = k; } catch { /* egal */ }
hydrateIcons();

api.onMenu((cmd) => ({
  new: async () => { await applyProject(newProject()); loadDemo(); },
  open: () => openProject(),
  save: () => save(),
  saveAs: () => save(true),
  loadModel: chooseModel,
  export: exportTD,
  undo, redo,
  openOutputs: () => toggleOutputs(true),
  closeOutputs: () => toggleOutputs(false),
  onboarding: () => showOnboarding(0),
})[cmd]?.());

// Sprache wechseln: statisches HTML neu übersetzen, alles Dynamische neu aufbauen
function applyLang(l) {
  setLang(l);
  document.documentElement.lang = getLang();
  translateDom(document.body);
  if (!$('#helpMenu').classList.contains('hidden')) { $('#helpMenu').classList.add('hidden'); toggleHelp(); }
  if (!$('#onboarding').classList.contains('hidden')) renderOnboarding();
  renderDocState();
  refresh();
  broadcast();
}
api.onLangChanged((l) => applyLang(l));
api.onUpdateProgress((m) => showUpdateProgress(m));

// Update-Fortschritt: kleine Karte unten rechts, bleibt bis zum Ende stehen (statt kurzer Einblendungen).
// Der Hauptprozess meldet höchstens 4× pro Sekunde; hier wird nur geändert, was sich geändert hat.
function showUpdateProgress(m) {
  const box = $('#updatePanel');
  if (!m || !['connect', 'download', 'verify'].includes(m.phase)) {
    box.classList.remove('show');
    if (m?.phase === 'cancel') toast('Update abgebrochen. Beim nächsten Mal geht es an dieser Stelle weiter.');
    return;
  }
  if (!box.firstChild) {
    box.append(
      el('div', { class: 'upd-head' },
        el('span', { class: 'upd-title' }), el('span', { class: 'upd-ver' }),
        el('button', { class: 'icon-btn upd-x', type: 'button', 'data-tip': 'Laden abbrechen', 'aria-label': 'Laden abbrechen', onclick: () => api.updateCancel(), html: icon('close', 14) })),
      el('div', { class: 'upd-bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100' }, el('i')),
      el('div', { class: 'upd-detail' }));
  }
  const frac = m.phase === 'download' && m.total > 0 ? Math.min(1, m.done / m.total) : null;
  const set = (sel, text) => { const e = box.querySelector(sel); if (e.textContent !== text) e.textContent = text; };
  set('.upd-title', tr(m.phase === 'verify' ? 'Update wird geprüft' : 'Update wird geladen'));
  set('.upd-ver', m.version || '');
  set('.upd-detail', m.phase === 'download' ? tr(progressDetail(m)) : m.phase === 'connect' ? tr('Verbindung wird aufgebaut …') : tr('Prüfsumme wird kontrolliert …'));
  const bar = box.querySelector('.upd-bar');
  bar.classList.toggle('busy', frac == null);
  bar.firstChild.style.width = frac == null ? '' : `${(frac * 100).toFixed(1)}%`;
  if (frac == null) bar.removeAttribute('aria-valuenow'); else bar.setAttribute('aria-valuenow', String(Math.round(frac * 100)));
  box.querySelector('.upd-x').disabled = m.phase === 'verify';
  box.classList.add('show');
}

// Start: letzte Sitzung wiederherstellen, sonst Beispielmodell laden
(async function start() {
  setLang(await api.getLang());
  document.documentElement.lang = getLang();
  translateDom(document.body);
  let mode = 'calibrate';
  try { mode = localStorage.getItem('kalib.mode') || mode; } catch { /* egal */ }
  setMode(mode);
  S.displays = await api.listDisplays();
  S.displayGuard = (await api.getDisplayGuard?.()) !== false;
  // Bildschirme vorbelegen: die beiden größten Nicht-Hauptbildschirme für HDMI A/B
  const ext = S.displays.filter((d) => !d.primary).sort((a, b) => b.pixelSize.width - a.pixelSize.width);
  const { userData } = await api.paths();
  const auto = `${userData}/autosave.kalib.json`;
  let restored = false;
  // Per Doppelklick auf eine Projektdatei gestartet: diese öffnen statt der letzten Sitzung.
  const fileToOpen = await api.pendingProject?.();
  if (fileToOpen) {
    await openProject(fileToOpen);
    restored = S.projectPath === fileToOpen;
  }
  if (!restored && (await api.exists(auto))) {
    try {
      await applyProject(JSON.parse(await api.readFile(auto, 'utf8')));
      restored = !!S.model;
      if (restored) toast('Letzte Sitzung wiederhergestellt');
    } catch { /* ignorieren */ }
  }
  // Beim allerersten Start entscheidet die Einführung, ob mit der Demo begonnen wird.
  if (!restored && onboardingSeen()) await loadDemo();
  S.project.outputs.forEach((o, i) => {
    if (o.host || (o.displayId != null && S.displays.some((d) => d.id === o.displayId))) return;
    const byKey = o.displayKey && S.displays.find((d) => displayKey(d) === o.displayKey);
    o.displayId = byKey ? byKey.id : o.solo ? null : ext[i]?.id ?? null;
  });
  await syncOpenOutputs();
  S.cluster = { ...S.cluster, ...(await api.clusterGet()) };
  if (isMaster()) checkFirewall();
  refresh();
  renderClusterSheet();
  if (!onboardingSeen() && S.cluster.role !== 'client') showOnboarding(0);
  window.__app = { S, tuning, lights, camcal, view, refresh, assignDisplay, setVideo, addVideos, jumpTo, audio, setPlay, scheduleSolve, solvesPending, selectPoint, selectProjector, computeBlend, preview, undoDepth: () => undoStack.length, toggleOutputs, setDisplayGuard, setMode, showOnboarding, closeOnboarding, setClusterRole, ready: true };
})();
