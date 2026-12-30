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
import { fileUrl, playState, totalDuration, startOf, seekState, clockAt, fadeOf, fadeTo, keepFade, toggleBlack, isVideo } from '../shared/playback.js';
import { STILL_PREFIX, STILL_SECONDS, IMAGE_EXT, isImageFile, stillById, stillIdOf, isBeamerStill } from '../shared/stills.js';
import { loadStill } from '../shared/stillcache.js';
import { createStills } from './stills.js';
import { decodeVerdict, codecLabel, fmtBitrate, fmtFps } from '../shared/mediainfo.js';
import { progressDetail } from '../shared/version.js';
import { createTuning } from './tuning.js';
import { createLights } from './lights.js';
import { createPower } from './power.js';
import { createPatterns, SHADER_EXT } from './patternui.js';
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
    else if (k.startsWith('on')) { if (v) e.addEventListener(k.slice(2), v); }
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
  outTab: 'image', // Reiter im Schritt Ausgabe: 'image' | 'sound' | 'light' | 'link'
  outStats: {},
  thumbs: {}, // outputId -> { url, w, h, at }  kleine Vorschau der Ausgänge
  activeHandle: null,
  activePin: null,
  cluster: { role: 'solo', id: '', name: '', clients: [], status: null, masters: [] },
  remoteOn: false, // Hauptrechner: Ausgänge auf Ausgaberechnern eingeschaltet
  unstableDisplays: new Map(), // displayId -> Meldung: Bildschirm meldet sich ständig neu an, Ausgabe dort angehalten
  dark: new Set(), // Projektor-IDs, deren Bild gerade schwarz ist (nur für diese Sitzung, wird nicht gespeichert)
  black: null, // „Schwarz“ für alle Projektoren, siehe blackLevel (nur für diese Sitzung)
};
const isMaster = () => S.cluster.role === 'master';
/** Ausgang liegt auf einem Ausgaberechner (nur wenn dieser Rechner Hauptrechner ist). */
const isRemote = (o) => isMaster() && !!o.host;
/** Sind Ausgänge eingeschaltet (eigene Fenster oder Ausgaberechner)? */
const outputsOn = () => S.openOutputs.size > 0 || S.remoteOn;
const undoStack = [], redoStack = [];

const active = () => S.project.projectors.find((p) => p.id === S.activeId);
const activePoint = () => active()?.points.find((x) => x.id === S.activePointId);

// Muster und Bilder haben eigene Einstellungen, bei Videos ändert sich nur die Endlosschleife
const itemState = (it) => [it, !!it.loop, isVideo(it) ? '' : JSON.stringify(it)];
// Felder je Projektor, die ein Rückgängig-Schritt zurückholt. solution gehört nicht dazu: die schreibt nur die Kalibrierung.
const UNDO_FIELDS = ['points', 'masks', 'nextPointId', 'centerHint', 'warp', 'output', 'quadrant', 'positionPrior', 'imageMode', 'plan', 'ring', 'enabled', 'name', 'lens', 'mountMode', 'resolution', 'address'];
// Einstellungen des Projekts, die ein Rückgängig-Schritt zurückholt. An/aus (Ton, Licht, Live senden) und Gerätewahl
// gehören nicht dazu: Rückgängig soll nichts am laufenden Betrieb schalten.
const UNDO_PARTS = {
  audio: ['master', 'speakers', 'channels'],
  lights: ['fixtures', 'nextId', 'groupDim', 'master', 'saturation', 'smoothing', 'brightnessFromImage', 'protocol', 'host', 'universe'],
  playback: ['mapping', 'rotate', 'loop', 'fps', 'transition', 'fadeS', 'master'],
  view: ['hideWalls', 'showMask'],
};
/** Zustand für Rückgängig: Einstellungen als Kopie, große unveränderliche Teile (Projektoren, Kamera-Punkte) als Verweis. */
function capture() {
  const pr = S.project;
  return {
    snap: JSON.stringify([pr.projectors.map((p) => [p.id, UNDO_FIELDS.map((k) => p[k] ?? null)]), pr.blend, pr.groups || [], pr.outputs.map((o) => [o.id, o.layout]),
      Object.entries(UNDO_PARTS).map(([part, keys]) => keys.map((k) => pr[part]?.[k] ?? null))]),
    tune: [pr.audio.tuning || null, !!pr.audio.tuning?.enabled],
    projectors: [...pr.projectors],
    auto: pr.projectors.map((p) => [p.autoPoints, p.autoCal]),
    outputs: [...pr.outputs],
    items: pr.playback.items.map(itemState),
    dayRef: pr.dayRef || null, // Referenz des Tagesabgleichs: wird nur als Ganzes ersetzt
    activeId: S.activeId, activePointId: S.activePointId,
  };
}
const sameList = (a, b) => a.length === b.length && a.every((x, i) => (Array.isArray(x) ? sameList(x, b[i]) : x === b[i]));
const sameState = (a, b) => a.snap === b.snap && a.dayRef === b.dayRef && ['projectors', 'auto', 'outputs', 'items', 'tune'].every((k) => sameList(a[k], b[k]));
let lastStepField = null;
function pushUndo() {
  // Pfeile am Zahlenfeld: aufeinanderfolgende Schritte im selben Feld sind ein Rückgängig-Schritt
  // (wie Tippen in einem Textfeld). Jede andere Änderung beginnt einen neuen.
  if (stepping && stepping === lastStepField) return;
  lastStepField = stepping || null;
  const now = capture(), top = undoStack[undoStack.length - 1];
  redoStack.length = 0;
  if (top && sameState(top, now)) return; // seit dem letzten Schritt nichts geändert: kein leerer Schritt
  undoStack.push(now);
  if (undoStack.length > 300) undoStack.shift();
}
function restore(entry) {
  lastStepField = null;
  const [list, blend, groups, layouts, parts] = JSON.parse(entry.snap);
  const pr = S.project;
  pr.projectors = [...entry.projectors];
  const key = (p) => JSON.stringify([p.points, p.positionPrior || null, p.imageMode || 'fit', p.centerHint || null, p.lens, p.mountMode, p.resolution]);
  list.forEach(([, values], i) => {
    const p = pr.projectors[i], before = key(p);
    // Fehlte ein Feld, bleibt es weg (null und „nicht gesetzt“ sind überall gleichbedeutend)
    UNDO_FIELDS.forEach((k, f) => { if (values[f] != null) p[k] = values[f]; else if (p[k] != null) p[k] = null; });
    const [pts, cal] = entry.auto[i], auto = p.autoPoints !== pts;
    if (auto) p.autoPoints = pts;
    p.autoCal = cal;
    if (auto || key(p) !== before) scheduleSolve(p);
  });
  pr.blend = blend;
  pr.groups = groups;
  pr.dayRef = entry.dayRef;
  // Bildschirm und Rechner je Ausgang bleiben, wie sie jetzt sind (Fenster sind evtl. offen)
  pr.outputs = entry.outputs.map((o, i) => Object.assign(pr.outputs.find((x) => x.id === o.id) || o, { layout: layouts[i][1] }));
  if (!sameList(entry.items, pr.playback.items.map(itemState))) {
    editPlaylist(() => {
      for (const [it, loop, snap] of entry.items) {
        if (snap) { for (const k of Object.keys(it)) delete it[k]; Object.assign(it, JSON.parse(snap)); }
        if (loop) it.loop = true; else delete it.loop;
      }
      pr.playback.items = entry.items.map(([it]) => it);
    });
    probeNext(); // Bild, dessen Größe zum gesicherten Zeitpunkt noch nicht gelesen war
  }
  // Übergang und Blendzeit verschieben die Einträge auf der Uhr: Position im laufenden Eintrag halten
  const applyParts = () => Object.entries(UNDO_PARTS).forEach(([part, keys], i) => keys.forEach((k, j) => {
    const v = parts[i][j], o = pr[part];
    if (v != null) o[k] = v; else if (o[k] != null) delete o[k];
  }));
  const pi = Object.keys(UNDO_PARTS).indexOf('playback'), was = (k) => parts[pi][UNDO_PARTS.playback.indexOf(k)];
  if (['transition', 'fadeS'].some((k) => was(k) !== pr.playback[k])) editPlaylist(applyParts); else applyParts();
  const [tuning, tuned] = entry.tune;
  if (tuning) { tuning.enabled = tuned; pr.audio.tuning = tuning; } else delete pr.audio.tuning;
  if (S.play.loop !== pr.playback.loop) S.play = { ...seekState(S.play, clock().t), loop: pr.playback.loop };
  if (pr.audio.enabled) syncAudio();
  S.activeId = pr.projectors.some((p) => p.id === entry.activeId) ? entry.activeId : pr.projectors[0].id;
  S.activePointId = entry.activePointId;
  markDirty();
  refresh();
  if (lights.isOpen()) lights.render();
}
function undo() {
  if (!undoStack.length) return toast('Nichts rückgängig zu machen');
  redoStack.push(capture());
  restore(undoStack.pop());
}
function redo() {
  if (!redoStack.length) return;
  undoStack.push(capture());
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
  // und Kalibrierpunkte nur im Schritt Kalibrieren verschieben
  canEdit: () => !!S.previewBig && (S.mode === 'calibrate' || ['paint', 'masks'].includes(preview.mode)),
  onSmallClick: () => { if (!S.previewBig) setPreviewBig(true); },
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
  undoToast('Gemalte Maske gelöscht.');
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
const paneScroll = {}; // Scrollposition des Inspektors je Schritt
const MODES = ['setup', 'calibrate', 'blend', 'output'];
function setMode(m) {
  if (!MODES.includes(m)) m = 'calibrate';
  const panes = $('.panes');
  if (m !== S.mode) { paneScroll[S.mode] = panes.scrollTop; requestAnimationFrame(() => requestAnimationFrame(() => { panes.scrollTop = paneScroll[m] || 0; })); }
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
  points: ['Projektorbild: Kanten des 3D-Modells aus Sicht des Projektors', 'Weiß: Kanten des 3D-Modells nach der aktuellen Lösung. Kreuze: Kalibrierpunkte. Blauer Kreis: Vorschlag für den nächsten Punkt. Abgedunkelt: schneidet der Projektor ab.'],
  none: ['Projektorbild: noch ohne Lösung (ab 4 Punkten)', 'Ab 4 Punkten erscheinen hier die Kanten des 3D-Modells. Blauer Kreis: Vorschlag für den nächsten Punkt.'],
  warp: ['Projektorbild: Gitter der Feinkorrektur', 'Verzerrungsgitter und freie Punkte der Feinkorrektur im Bild dieses Projektors.'],
  blend: ['Projektorbild: berechnete Überblendmaske', 'Berechnete Helligkeitsmaske dieses Projektors: dunkel, wo andere Projektoren die Fläche mit abdecken.'],
  masks: ['Projektorbild: eigene Masken', 'Eigene weiche Masken dieses Projektors.'],
  paint: ['Projektorbild: Maske malen', 'Mit gedrückter Maustaste malen. Rot: ausgeblendet, ein Nachbarprojektor übernimmt. Alt kehrt Pinsel und Radierer um.'],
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
    preview.set(active(), S.activePointId, { visible: lensFor(active(), S.project).visible, activeHandle: S.activeHandle, activePin: S.activePin, suggest: showSuggest() ? S.results[S.activeId]?.suggest : null, hidePoints: S.mode !== 'calibrate', activeMaskId: S.activeMaskId, brush: S.paintTool ? { r: S.brush / 2, erase: S.paintTool === 'erase', a: S.brushAlpha } : null, blendImg: preview.mode === 'blend' || preview.mode === 'paint' ? blendPreviewFor(active()) : null });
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
function rangeCtl(value, min, max, step, fmt, oninput, onchange, ticks = 0, { def = null, before = null } = {}) {
  const out = el('output', {}, fmt(value));
  const pct = (v) => `${((v - min) / (max - min)) * 100}%`;
  let moving = false; // before() einmal je Zug, vor der ersten Änderung (für Rückgängig)
  const begin = () => { if (!moving) { moving = true; before?.(); } };
  const input = (rg) => { begin(); const v = Number(rg.value); rg.style.setProperty('--p', pct(v)); out.textContent = tr(fmt(v)); oninput?.(v); };
  const change = (rg) => { begin(); moving = false; onchange(Number(rg.value)); };
  const rg = el('input', { type: 'range', min, max, step, value, style: `--p:${pct(value)}`,
    oninput: (e) => input(e.target), onchange: (e) => change(e.target),
    ondblclick: def == null ? null : (e) => { if (Number(e.target.value) === def) return; e.target.value = def; input(e.target); change(e.target); } });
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
  return el('div', { class: `proj-row ${p.id === S.activeId ? 'active' : ''} ${p.enabled ? '' : 'disabled'} ${dark ? 'dark' : ''}`, onclick: () => selectProjector(p.id), role: 'button', tabindex: 0, 'aria-pressed': String(p.id === S.activeId),
    onkeydown: (e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); e.stopPropagation(); selectProjector(p.id); } }, 'aria-label': displayName(p),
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
  document.querySelectorAll('#modes button').forEach((b) => {
    const ok = !!done[b.dataset.mode] && !b.classList.contains('on');
    b.classList.toggle('done', ok);
    const n = b.querySelector('.n'), want = ok ? 'ok' : 'n';
    if (n.dataset.k !== want) { n.dataset.k = want; n.innerHTML = ok ? icon('check', 11) : String(MODES.indexOf(b.dataset.mode) + 1); }
  });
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
    title: 'Signal instabil',
    fix: !info.hz || info.hz > 30 ? 'Ausgabe angehalten. Bildschirm auf 30 Hz stellen.' : 'Ausgabe angehalten. Kabel und Controller prüfen.',
    tip: `${tr('Der Bildschirm meldet sich ständig neu an, meist bei 4K mit 60 Hz am Videowand-Controller.')} ${tr(where)}`,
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
        el('button', { class: 'btn', id: 'btnDisplayGuardOff', 'data-tip': 'Wieder einschalten unter „Ausgabe“ → „Signal überwachen“', onclick: () => setDisplayGuard(false, true) }, 'Nicht mehr warnen'),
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
    if (had && reopen && S.outputsWanted) { await toggleOutputs(true); toast('Warnung ausgeschaltet.'); return; }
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
    localNetwork: ['macOS sperrt das lokale Netz', 'Unter Datenschutz & Sicherheit → Lokales Netzwerk „Projection Studio“ einschalten, dann die App neu starten.', 'Einstellungen öffnen', () => api.localNetworkSettings()],
    firewall: ['Firewall blockiert Ausgaberechner', 'Die macOS-Firewall blockiert die App. „Freigeben“ braucht das Admin-Passwort.', 'Freigeben …', async () => { S.cluster.firewall = await api.clusterFirewallAllow(); refresh(); if (S.cluster.firewall && !S.cluster.firewall.ok) toast('Firewall-Freigabe hat nicht geklappt.'); }],
    timeout: ['Hauptrechner antwortet nicht', 'Am Hauptrechner unter „Einrichten“ → „Mehrere Rechner“ auf „Freigeben“ klicken. Sonst Adresse und Netz prüfen.'],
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
      r('Uhrabgleich', el('span', { class: 'muted' }, st.offset != null ? `±${nf(Math.max(0.1, st.error), 1)} ms` : '–'), { tip: 'Abweichung der Uhr zum Hauptrechner. Ohne Genlock bleibt bis zu etwa ein Bild Versatz.' }),
      r('Dateien', el('span', { class: 'muted' }, f.total ? (f.done === f.total ? `${f.total} bereit · ${fmtMB(f.totalBytes)}` : `${f.done} von ${f.total} · ${fmtMB(f.bytes)} von ${fmtMB(f.totalBytes)}`) : '–'), { tip: 'Bis alles kopiert ist, werden Videos über das Netz gestreamt.' }),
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
        o.solo ? infoBtn('Nur zum Kalibrieren: zeigt immer den links gewählten Projektor im ganzen Bild.') : null),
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
        }, { style: 'width:132px;flex:none', 'aria-label': 'Aufteilung', 'data-tip': 'Modus des Video-Wall-Controllers, z. B. 2 × 2 beim LogiLink HD0054.' })));
  });
}

function modelRow() {
  const m = S.model;
  return el('div', { class: 'r sw' },
    el('div', { class: 'lbl', style: 'gap:10px' }, ic('model', 20),
      el('span', { style: 'overflow:hidden' }, el('span', { style: 'display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis', 'data-tip': S.project.model.name || '' }, S.project.model.name || 'Kein Modell'), el('span', { class: 'sub' }, m ? `${nf(m.triangles, 0, true)} Dreiecke · ${nf(m.featureVertices.length / 3, 0, true)} Ecken` : S.project.model.path ? 'Datei nicht gefunden' : 'OBJ-Datei wählen'))),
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
    { tip: 'Jeder Projektor zeigt seine Farbe, seinen Namen und sein Feld. Schaltet die Ausgabe dafür ein.' });
}

function renderSetup() {
  const p = active();
  const lens = lensFor(p, S.project);
  const o = S.project.outputs.find((x) => x.id === p.output);
  const set = (fn, solve = false) => { pushUndo(); fn(); if (solve) scheduleSolve(p); markDirty(); refresh(); };
  put('#paneSetup', 
    gtitle('3D-Modell'),
    group(modelRow()),
    gtitle('Bildschirme', infoBtn('Links einen Projektor wählen, dann hier auf sein Feld klicken. „Nummern zeigen“ hilft, die Projektoren zu erkennen.')),
    group(connectionRow(), identRow(), ...outputRows(),
      S.project.outputs.filter((x) => !x.solo).length < MAX_VIDEO_OUTPUTS ? el('div', { class: 'r' }, el('div', { class: 'lbl' }),
        el('div', { class: 'ctl' }, el('button', { class: 'btn', id: 'btnAddOutput', onclick: () => { const o = addOutput(S.project); if (o) { markDirty(); refresh(); toast(`${o.name} angelegt`); } } }, ic('plus', 14), 'Ausgang hinzufügen'))) : null),
    gtitle(displayName(p)),
    group(
      r('Name', input(displayName(p), (v) => set(() => { p.name = v.trim() || `P${indexOf(p) + 1}`; }))),
      r('Verwenden', switchCtl(p.enabled, (v) => set(() => { p.enabled = v; }))),
      r('Gruppe', groupCtl(p, set), { tip: 'Überschrift in der Liste links, z. B. Innenring.' }),
      r('Ausgang', select([...S.project.outputs.filter((x) => !x.solo).map((x) => [x.id, x.name]), ['', 'Keiner']], p.output, (v) => set(() => { p.output = v; }))),
      o && cellCount(o) > 1 ? r('Bildbereich', select(Array.from({ length: cellCount(o) }, (_, i) => [i, cellName(o, i)]), p.quadrant % cellCount(o), (v) => set(() => { p.quadrant = Number(v); }))) : null,
      r('Auflösung', select(resolutionOptions(p), p.resolution.join('x'), (v) => {
        pushUndo();
        const [w, h] = v.split('x').map(Number);
        const sx = w / p.resolution[0], sy = h / p.resolution[1];
        for (const pt of p.points) if (pt.image) pt.image = [pt.image[0] * sx, pt.image[1] * sy];
        p.resolution = [w, h];
        p.solution = null;
        scheduleSolve(p); markDirty(); refresh();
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
        { tip: 'Ob das Bild über oder unter der Objektivachse liegt, je nach Menü-Einstellung (Decke/Tisch). Automatisch prüft beides.' }),
    ),
    gtitle('Planung', infoBtn('Aufbau vorab im 3D-Modell ansehen. Gilt nur, solange der Projektor nicht kalibriert ist, danach bleibt ein gestrichelter Umriss. Bei einem Spiegel zählt die Stelle hinter dem Spiegel.')),
    group(...planRows(p)),
    S.project.projectors.length > 1 ? el('div', { class: 'act' }, el('button', { class: 'link danger', id: 'btnRemoveProj', onclick: () => removeProjector(p) }, 'Projektor entfernen')) : null,
    more('setupAdv', 'TouchDesigner-Namen', more.apart,
      group(
        r('Kamera', input(p.tdCamera, (v) => { p.tdCamera = v; markDirty(); }), { tip: 'Name des Camera COMP in TouchDesigner' }),
        r('Render', input(p.tdRender, (v) => { p.tdRender = v; markDirty(); }), { tip: 'Name des Render TOP, hinter den die Maske gehängt wird' }),
      )),
    gtitle('Mehrere Rechner', infoBtn('Weitere Rechner im selben Netz übernehmen Ausgänge. Dort „Ausgaberechner“ wählen, hier „Hauptrechner“. Projekt und Videos werden übertragen, Ton kommt nur vom Hauptrechner.')),
    group(...clusterGroup()),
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
      { tip: `Abstand geteilt durch Bildbreite, bei diesem Projektor ${lens.throwMin.toFixed(2).replace('.', ',')} bis ${lens.throwMax.toFixed(2).replace('.', ',')}.` }),
    others.length || p.solution ? r('Übernehmen von', select([['', 'Wählen …'], ...(p.solution ? [[p.id, 'Eigene Kalibrierung']] : []), ...others.map((x) => [x.id, `${displayName(x)} (${x.solution ? 'kalibriert' : 'geplant'})`])], '', (id) => {
      const src = S.project.projectors.find((x) => x.id === id);
      const s = src && shownPose(src, S.project);
      if (s) setPlan(planFromSolution(s));
    }, { id: 'selPlanFrom', 'aria-label': 'Übernehmen von' }), { tip: 'Position und Winkel eines anderen Projektors als Startwert übernehmen.' }) : null,
    r('Um Mitte drehen', el('div', { style: 'display:flex;gap:6px' },
      el('button', { class: 'btn', id: 'btnPlanRotL', onclick: () => setPlan(rotatePlan(pl, -90, pivot)) }, '−90°'),
      el('button', { class: 'btn', id: 'btnPlanRotR', onclick: () => setPlan(rotatePlan(pl, 90, pivot)) }, '+90°')),
      { tip: 'Dreht den Projektor um die Mitte des Modells. Praktisch bei Aufbauten rund um eine Säule.' }),
    !p.solution ? r('Kalibrierung', el('button', { class: 'btn', id: 'btnPlanPrior', onclick: () => { pushUndo(); p.positionPrior = { center: [...pl.center], sigma: 0.5 }; scheduleSolve(p); markDirty(); refresh(); toast('Geplante Position als Standort vorgegeben (± 50 cm)'); } }, 'Als Standort vorgeben'),
      { tip: 'Übernimmt die geplante Position als Standort unter „Kalibrieren“.' }) : null,
  );
  return rows;
}

/** Bildmodus am Projektor, nur wenn Signal und Panel nicht gleich sind (z. B. 1080p auf 1280 × 800). */
function imageModeRow(p, set) {
  const nat = nativeOf(p, S.project);
  if (!nat || (nat[0] === p.resolution[0] && nat[1] === p.resolution[1])) return null;
  return r('Bildmodus', select(IMAGE_MODES, p.imageMode || 'fit', (v) => set(() => { p.imageMode = v; }, true), { id: 'selImageMode' }),
    { tip: `Wie im Projektormenü unter Seitenverhältnis. Panel ${nat[0]} × ${nat[1]}, Signal ${p.resolution[0]} × ${p.resolution[1]}. Zoom und Nativ schneiden einen Teil des Signals ab. „Voll“ (gestreckt) geht nicht.` });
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
      { tip: 'Abstand geteilt durch Bildbreite (Wide bis Tele). Festes Objektiv: beide Werte gleich.' }),
    r('Zoom', select([['optisch', 'Optisch'], ['digital', 'Digital'], ['fest', 'Kein Zoom']], t.zoom, (v) => { t.zoom = v; changed(); })),
    r('Objektivachse', select([['fixed', 'Fester Offset'], ['shift', 'Lens Shift']], t.axis.kind, (v) => {
      t.axis = v === 'shift' ? { kind: 'shift', v: [-0.5, 0.5], h: [-0.1, 0.1] } : { kind: 'fixed', below: offsetToBelow(t.offsetFormat || 'full', t.offsetValue || '100') || 0 };
      changed();
    }), { tip: 'Fester Offset: ohne Lens Shift. Sonst den Bereich aus dem Datenblatt eintragen.' }),
    shift ? [
      r('Shift vertikal', el('div', { class: 'pair' }, num(pct(t.axis.v[0]) || 0.0001, (x) => { t.axis.v[0] = -Math.abs(x) / 100; }, { 'aria-label': 'nach unten, Prozent' }), el('span', {}, '% bis +'),
        num(pct(t.axis.v[1]) || 0.0001, (x) => { t.axis.v[1] = x / 100; }, { 'aria-label': 'nach oben, Prozent' }), el('span', {}, '%')),
        { tip: 'Verschiebung der Bildmitte in Prozent der Bildhöhe, nach unten und nach oben. Bei ±50 % beide Felder 50.' }),
      r('Shift horizontal', el('div', { class: 'pair' }, el('span', {}, '±'), num(pct(t.axis.h[1]) || 0.0001, (x) => { t.axis.h = [-x / 100, x / 100]; }, { 'aria-label': 'Prozent' }), el('span', {}, '%'))),
    ] : [
      r('Offset-Angabe', select(OFFSET_FORMATS, t.offsetFormat || 'full', (v) => { t.offsetFormat = v; t.offsetValue = v === 'ratio' ? '10:-1' : v === 'half' ? '100' : '100'; t.axis.below = offsetToBelow(v, t.offsetValue); changed(); }),
        { tip: '100 % volle bzw. 0 % halbe Bildhöhe heißt: Achse an der Bildunterkante.' }),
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
  pushUndo();
  const ps = S.project.projectors;
  const i = ps.indexOf(p);
  ps.splice(i, 1);
  S.activeId = ps[Math.min(i, ps.length - 1)].id;
  S.activePointId = null;
  markDirty();
  refresh();
  undoToast(`${displayName(p)} entfernt`);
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
      ? 'Kontrollfehler: Abweichung an jedem Punkt von Hand, als wäre er nicht verwendet. Zeigt, wie gut das Bild im Raum sitzt. Passung: Abweichung an den verwendeten Punkten, immer kleiner.'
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
      el('span', { class: 'nm' }, `Punkt ${pt.id}`, pt.snapped ? null : el('span', { class: 'sub' }, 'Nicht eingerastet')),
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
    p.points.length ? el('div', { style: 'padding:6px 4px 10px' }, el('button', { class: 'link danger', id: 'btnClearPoints', onclick: clearPoints }, 'Alle Punkte löschen')) : null,
    group(r('Maus springt mit', switchCtl(!!S.project.view.mouseFollow, (v) => { S.project.view.mouseFollow = v; markDirty(); refresh(); }, { id: 'swMouseCal' }),
      { tip: 'Nach einem Klick ins Modell springt der Mauszeiger auf diese Stelle am Projektor.' })),
    ...cameraGroup(p),
    gtitle('Standort', infoBtn('Ungefährer Standort des Projektors. Lösungen, die weiter als die dreifache Toleranz entfernt sind, werden verworfen. Bei einem Spiegel zählt die Stelle hinter dem Spiegel.')),
    group(...positionRows(p)),
    more('calDetails', 'Details und Hilfen', more.apart,
      s ? group(
        r('Mittlerer Fehler', el('span', { class: 'muted' }, `${nf(s.rms, 2)} px`), { tip: 'Passung: mittlere Abweichung zwischen Lösung und allen verwendeten Punkten (RMS).' }),
        s.check ? r('Kontrollfehler', el('span', { class: 'muted' }, tr(`${nf(s.check.rms, 1)} px, größter ${nf(s.check.worst, 1)} px`)), { tip: 'Abweichung an jedem Punkt von Hand, als wäre er nicht verwendet. Zeigt, wie gut das Bild im Raum sitzt.' }) : null,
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
        { tip: 'Ungefähre Mitte des Projektorbilds im Modell anklicken. Hilft bei wenigen oder eng liegenden Punkten.' })),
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
      { tip: 'Kleiner: Die Kalibrierung bleibt näher am Standort.' }),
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
    gtitle('Überlappungen', infoBtn('„Nachmessen“ misst mit der Kamera nur die Überlappungen und gleicht Reste dort aus. Gitter und freie Punkte bleiben unverändert.')),
    group(
      fx ? r('Korrektur', switchCtl(!fx.off, (on) => { pushUndo(); fx.off = !on; markDirty(); refresh(); }, { id: 'swOverlapFix' }),
        { sub: tr(`${when} · ${fx.positions || 1} ${fx.positions > 1 ? 'Standorte' : 'Standort'} · ${nf(fx.before ?? 0, 1)} → ${nf(fx.after ?? 0, 1)} px`), tip: 'Gemessene Korrektur dieses Projektors. Zum Vergleichen ausschalten.' })
        : r('Korrektur', el('span', { class: 'muted' }, 'Noch nicht gemessen'), { tip: 'Gleicht mit der Kamera Reste der Kalibrierung in den Überlappungen aus.' }),
      el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, fx ? 'Neu messen' : 'Messen')),
        el('div', { class: 'ctl' }, el('button', { class: 'btn', id: 'btnOverlapMeasure', disabled: !S.model || others < 2, 'data-tip': 'Misst alle Überlappungen, die die Kamera sieht.', onclick: () => camcal.openOverlap() }, ic('camera', 14), 'Nachmessen …'))),
      r('Prüfbild', el('button', { class: `btn ${checking ? 'on' : ''}`, id: 'btnOverlapCheck', 'aria-pressed': String(checking), onclick: toggleCheck }, checking ? 'Prüfbild aus' : 'Überlappung zeigen'),
        { tip: 'Jeder Projektor zeigt ein Raster in seiner Farbe. Doppelte Linien in den Überlappungen zeigen einen Versatz.' }),
    ),
    fx ? el('div', { class: 'act' }, el('button', { class: 'link danger', id: 'btnOverlapClear', onclick: () => { pushUndo(); delete w.fix; markDirty(); refresh(); undoToast('Korrektur der Überlappungen entfernt.'); } }, 'Korrektur entfernen')) : null,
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
        infoBtn('Gitterpunkte ziehen oder ins Bild klicken für einen freien Punkt. Pfeiltasten: 1 Pixel, mit ⇧ 10. Rechtsklick oder Entf: entfernen bzw. zurücksetzen.'))),
    gtitle('Gitter'),
    group(
      r('Spalten × Zeilen', el('div', { style: 'display:flex;gap:6px;align-items:center' },
        select(sizes, String(w.cols), (v) => resize(Number(v), w.rows), { style: 'width:64px', 'aria-label': 'Spalten' }),
        el('span', { class: 'muted' }, '×'),
        select(sizes, String(w.rows), (v) => resize(w.cols, Number(v)), { style: 'width:64px', 'aria-label': 'Zeilen' })),
        { tip: 'Mehr Punkte: feinere Korrektur. 2 × 2 verschiebt nur die Ecken. Die Form bleibt beim Wechsel erhalten.' }),
      r('Bézier-Anfasser', switchCtl(!!w.bezier, (v) => { pushUndo(); w.bezier = v; markDirty(); refresh(); }),
        { tip: 'Anfasser am gewählten Gitterpunkt, um die Linien zu biegen.' }),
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
        { tip: 'Wie weit ein freier Punkt das Bild mitzieht, in Prozent der Bildhöhe.' }),
    ),
    group(
      r('Ausgewählt', el('span', { class: 'muted' }, selText)),
      r('Testbild', el('button', { class: 'btn', onclick: () => { S.project.view.outputMode = 'grid'; markDirty(); if (!outputsOn()) toggleOutputs(true); refresh(); } }, 'Raster auf Projektoren')),
    ),
    el('div', { class: 'act' },
      S.activePin != null
        ? el('button', { class: 'link danger', onclick: () => removeActivePin(p) }, 'Punkt entfernen')
        : el('button', { class: 'link danger', disabled: S.activeHandle == null, onclick: () => { pushUndo(); w.offsets[S.activeHandle] = [0, 0]; markDirty(); refresh(); } }, 'Punkt zurücksetzen'),
      el('button', { class: 'link danger', disabled: !gridChanged && !pinCount, onclick: () => { pushUndo(); p.warp = Object.assign(defaultWarp(w.cols, w.rows, w.aspect), w.fix ? { fix: w.fix } : {}, w.day ? { day: w.day } : {}); selectWarp(null, null); markDirty(); refresh(); undoToast('Feinkorrektur zurückgesetzt.'); } }, 'Alles zurücksetzen')),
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
const BLEND_DEFAULTS = newProject().blend;
function renderBlend() {
  const b = S.project.blend;
  const p = active();
  const put1 = (k, v) => { S.project.blend[k] = v; markDirty(); refresh(); };
  const set = (k, v) => { pushUndo(); put1(k, v); };
  // Regler: ein Rückgängig-Schritt je Zug, Doppelklick stellt den Standardwert ein
  const opt = (def) => ({ def, before: pushUndo });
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
      r('Auf den Projektoren', switchCtl(v.showMask, (on) => { pushUndo(); v.showMask = on; markDirty(); refresh(); }, { id: 'chkBlendShowMask' }), { tip: 'Überblendung und eigene Masken anwenden' }),
      r('Weich überblenden', switchCtl(b.auto, (v) => set('auto', v)), { tip: 'Blendet die Projektoren in den Überlappungen weich ineinander.' }),
      r('Überlappung', el('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Überlappung', id: 'segPriority' },
        ...[['near', 'Näherer Projektor', 'In Überlappungen zeigt nur der nähere Projektor das Bild: schärfer und ohne Doppelkanten. Weich übergeblendet wird am Bildrand und bei ähnlichem Abstand.'],
          ['mix', 'Mischen', 'Beide Projektoren teilen sich die ganze Überlappung, gewichtet nach Abstand zum eigenen Bildrand.']]
          .map(([k, l, tip]) => el('button', { class: (b.priority ?? 'near') === k ? 'on' : '', 'data-tip': tip, 'data-k': k, role: 'radio', 'aria-checked': String((b.priority ?? 'near') === k), onclick: () => set('priority', k) }, l))),
        { cls: b.auto ? '' : 'dim' }),
      r('Breite', rangeCtl(b.width, 0.05, 1, 0.05, (v) => `${nf(v * 100, 0)} %`, live('width'), (v) => put1('width', v), 5, opt(BLEND_DEFAULTS.width)), { cls: b.auto ? '' : 'dim' }),
      r('Gamma', input(b.gamma, (v) => set('gamma', Math.min(3, Math.max(1, v))), 'number', { step: 0.1, min: 1, max: 3, style: 'width:72px', 'aria-label': 'Gamma' }), { tip: 'Gamma der Beamer, meist 2,2. Verhindert dunkle oder helle Streifen in der Überblendung.' }),
    ),
    gtitle('Bogenseiten', infoBtn('Für Flächen, die nur von unten beleuchtet werden sollen. Gilt für alle Projektoren.')),
    group(
      r('Steile Flächen ausblenden', switchCtl(b.tiltFilter, (v) => set('tiltFilter', v)), { tip: 'Blendet Flächen aus, die steiler als der Grenzwinkel stehen, z. B. die Seiten der Bögen.' }),
      r('ab Neigung', rangeCtl(b.maxTilt, 30, 89, 1, (v) => `${v}°`, live('maxTilt'), (v) => put1('maxTilt', v), 0, opt(BLEND_DEFAULTS.maxTilt)), { cls: b.tiltFilter ? 'indent' : 'indent dim' }),
      r('Streiflicht ausblenden', switchCtl(b.incFilter, (v) => set('incFilter', v)), { tip: 'Blendet Stellen aus, die ein Projektor nur sehr flach trifft. Dort ist das Bild verzerrt und ungleich hell.' }),
      r('ab Winkel', rangeCtl(b.maxIncidence, 50, 89, 1, (v) => `${v}°`, live('maxIncidence'), (v) => put1('maxIncidence', v), 0, opt(BLEND_DEFAULTS.maxIncidence)), { cls: b.incFilter ? 'indent' : 'indent dim' }),
    ),
    gtitle('Helligkeit'),
    group(
      r('Angleichen', switchCtl(b.brightness, (v) => set('brightness', v)), { tip: 'Dimmt hellere Bereiche auf ein gemeinsames Niveau.' }),
      r('Stärke', rangeCtl(b.brightnessStrength, 0, 1, 0.05, (v) => `${nf(v * 100, 0)} %`, live('brightnessStrength'), (v) => put1('brightnessStrength', v), 5, opt(BLEND_DEFAULTS.brightnessStrength)), { cls: b.brightness ? '' : 'dim', tip: '100 % gleicht vollständig an und kostet am meisten Gesamthelligkeit.' }),
    ),
    gtitle('Schwarzwert', infoBtn('Projektoren leuchten auch bei Schwarz etwas, in Überlappungen doppelt. Der Ausgleich hebt Schwarz daneben leicht an, damit keine Kanten zu sehen sind. Kostet etwas Kontrast. Im dunklen Raum mit Testbild „Schwarz“ einstellen.')),
    group(
      r('Schwarz ausgleichen', switchCtl(!!b.black, (v) => set('black', v), { id: 'chkBlack' }), { tip: 'Macht die Kanten der Überlappungen in dunklen Bildern unauffällig.' }),
      r('Schwarzwert', rangeCtl(Math.round((b.blackValue ?? 0.003) * 10000) / 100, 0, 2, 0.02, (v) => `${nf(v, 2)} %`, (v) => { b.blackValue = v / 100; refresh(true); }, (v) => put1('blackValue', v / 100), 5, opt(0.3)), { cls: b.black ? '' : 'dim', tip: 'Erhöhen, bis die Kanten im Schwarzbild verschwinden. Zu hoch: Die Kanten kehren sich um.' }),
      r('Fläche', rangeCtl(b.blackPanel ? Math.round(b.blackPanel * 100) : 99, 99, 160, 1, (v) => (v < 100 ? 'Auto' : `${v} %`), (v) => { b.blackPanel = v < 100 ? null : v / 100; refresh(true); }, (v) => put1('blackPanel', v < 100 ? null : v / 100), 0, opt(99)), { cls: b.black ? '' : 'dim', tip: 'Wie weit das Restlicht über das Bild hinausreicht. Auto nimmt den Wert aus der Kalibrierung. Von Hand: bis an den Kanten kein helles oder dunkles Band bleibt.' }),
      r('Übergang', rangeCtl(b.blackSoft ?? 0.3, 0, 1, 0.05, (v) => `${nf(v * 100, 0)} %`, live('blackSoft'), (v) => put1('blackSoft', v), 5, opt(0.3)), { cls: b.black ? '' : 'dim', tip: 'Breite des Auslaufs am Bildrand. Breiter ist unauffälliger, hebt aber mehr Fläche an.' }),
      r('Angleichen', rangeCtl(b.blackLevel ?? 0, 0, 1, 0.05, (v) => `${nf(v * 100, 0)} %`, live('blackLevel'), (v) => put1('blackLevel', v), 5, opt(0)), { cls: b.black ? '' : 'dim', tip: 'Hebt Schwarz überall an. 100 %: überall dasselbe Grau, kostet am meisten Kontrast.' }),
    ),
    gtitle(`Maske · ${displayName(p)}`, infoBtn('Malen, wo dieser Projektor kein Bild zeigen soll. Ein Nachbarprojektor übernimmt dort automatisch.')),
    group(
      el('div', { class: 'r wide' }, el('button', { class: 'btn paint-start', id: 'btnPaint', onclick: () => setPaintTool(S.paintTool ? null : 'paint') },
        ic('brush', 16), S.paintTool ? 'Malen beenden' : 'Im Projektorbild malen')),
      pm && (pm.strength ?? 1) < 1 ? r('Stärke', rangeCtl(Math.round((pm.strength ?? 1) * 100), 0, 100, 5, (v) => `${v} %`, (v) => { pm.strength = v / 100; refresh(true); }, () => { markDirty(); refresh(); }, 5, opt(100)), { tip: 'Wie stark die ganze gemalte Maske wirkt. Neue Striche steuert die Deckkraft des Pinsels.' }) : null,
      r('Weiche Kante', rangeCtl(pm?.feather ?? 30, 0, 200, 5, (v) => `${v} px`, (v) => { paintMask(p, true).feather = v; refresh(true); }, () => { markDirty(); refresh(); }, 0, opt(30)), { tip: 'Wie weich der Rand der gemalten Fläche ausläuft, in Projektorpixeln.' }),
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
        r('Name', input(m.name, (v) => { pushUndo(); m.name = v; markDirty(); refresh(); })),
        r('Wirkung', select([['hide', 'Bereich ausblenden'], ['show', 'Nur Bereich zeigen']], m.mode, (v) => { pushUndo(); m.mode = v; markDirty(); refresh(); })),
        r('Weiche Kante', rangeCtl(m.feather, 0, 300, 1, (v) => `${v} px`, (v) => { m.feather = v; refresh(true); }, () => { markDirty(); refresh(); }, 0, opt(40))),
        m.mode === 'hide' ? r('Stärke', rangeCtl(Math.round((m.strength ?? 1) * 100), 0, 100, 5, (v) => `${v} %`, (v) => { m.strength = v / 100; refresh(true); }, () => { markDirty(); refresh(); }, 5, opt(100)), { tip: 'Wie stark die Fläche abgedunkelt wird. 100 %: schwarz, ein Nachbarprojektor übernimmt ganz.' }) : null,
        r('Aktiv', switchCtl(m.enabled !== false, (v) => { pushUndo(); m.enabled = v; markDirty(); refresh(); })),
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
// Schritt Ausgabe in Reitern; ein Punkt am Reiter zeigt, dass Ton, Licht oder Live-Verbindung gerade an ist
const OUT_TABS = [['image', 'Bild'], ['sound', 'Ton'], ['light', 'Licht'], ['link', 'Verbindung']];
function setOutTab(k) {
  S.outTab = k;
  try { localStorage.setItem('kalib.outTab', k); } catch { /* egal */ }
  $('.panes').scrollTop = 0;
  refresh();
}
try { S.outTab = localStorage.getItem('kalib.outTab') || S.outTab; } catch { /* egal */ }
function renderOutput() {
  const v = S.project.view;
  const td = S.project.td;
  const isOpen = outputsOn();
  const tab = OUT_TABS.some(([k]) => k === S.outTab) ? S.outTab : 'image';
  const on = { sound: S.project.audio.enabled, light: S.project.lights.enabled, link: td.live };
  const tabs = el('div', { class: 'seg fill', role: 'tablist', 'aria-label': 'Ausgabe', style: 'margin:4px 0 8px' },
    ...OUT_TABS.map(([k, l]) => el('button', { class: k === tab ? 'on' : '', role: 'tab', 'aria-selected': String(k === tab), 'data-out': k, onclick: () => setOutTab(k) }, l, on[k] ? el('i', { class: 'live', role: 'img', 'aria-label': 'An' }) : null)));
  if (tab === 'image') put('#paneOutput', tabs,
    gtitle('Projektoren'),
    group(
      r('Bild ausgeben', switchCtl(isOpen, (on) => toggleOutputs(on), { id: 'swOutputs' }), { tip: 'Vollbild auf den zugeordneten Bildschirmen' }),
      el('div', { class: 'r wide' }, el('div', { class: 'seg fill', role: 'radiogroup', 'aria-label': 'Testbild' },
        ...TEST_MODES.map(([k, l, tip]) => el('button', { class: v.outputMode === k ? 'on' : '', 'data-tip': tip, 'data-mode': k, onclick: () => { v.outputMode = k; markDirty(); refresh(); } }, l)))),
      r('Standbild', el('button', { class: 'btn', id: 'btnTestStill', onclick: () => stills.open() }, v.outputMode === 'still' && stillById(v.still) ? stills.name(v.still) : 'Auswählen …'), { tip: 'Prüfbilder zum Ausrichten, für Helligkeit, Farbe und Schärfe sowie Motive.' }),
      r('Masken anwenden', switchCtl(v.showMask, (on) => { pushUndo(); v.showMask = on; markDirty(); refresh(); }, { id: 'chkShowMask' }), { tip: 'Überblendung und eigene Masken' }),
      r('Signal überwachen', switchCtl(S.displayGuard !== false, (on) => setDisplayGuard(on), { id: 'swDisplayGuard' }), { tip: 'Hält die Ausgabe an, wenn sich ein Bildschirm ständig neu anmeldet. Verhindert Flackern.' }),
      r('Wände ausblenden', switchCtl(!!v.hideWalls, (on) => { pushUndo(); v.hideWalls = on; markDirty(); refresh(); }, { id: 'swHideWalls' }), { sub: S.model && !S.model.wallTriangles ? 'Keine Wände im Modell erkannt' : null, tip: 'Senkrechte Flächen (Wände, Seiten der Bögen) bleiben schwarz, auch im Export für TouchDesigner.' }),
    ),
    gtitle('Wiedergabe', infoBtn('Spielt Videos und Bilder nacheinander über alle Projektoren ab. Reihenfolge durch Ziehen ändern.')),
    playbackGroup(),
  );
  else if (tab === 'sound') put('#paneOutput', tabs, gtitle('Ton', infoBtn('Ton der Videos, bis zu 32 Kanäle.')), audioGroup());
  else if (tab === 'light') put('#paneOutput', tabs, ...lights.pane());
  else put('#paneOutput', tabs,
    ...power.pane(),
    gtitle('TouchDesigner', infoBtn('„Live senden“ schickt Änderungen per OSC. In TouchDesigner einen OSC In DAT mit osc_callbacks.py aus dem Export anlegen.')),
    group(
      r('Live senden', switchCtl(td.live, (on) => { td.live = on; markDirty(); if (on) sendAllLive(); refresh(); }), { sub: td.live ? S.liveStatus || 'Bereit' : null }),
      r('Ziel', el('div', { style: 'display:flex;gap:6px;width:100%' }, input(td.host, (x) => { td.host = x; markDirty(); }, 'text', { 'aria-label': 'Adresse' }), input(td.port, (x) => { td.port = x; markDirty(); }, 'number', { style: 'width:72px;flex:none', 'aria-label': 'Port' }))),
      r('Export', el('button', { class: 'btn', onclick: exportTD, id: 'btnExport' }, 'Exportieren …'), { tip: 'Kameras, Masken und Skript für TouchDesigner' }),
    ),
  );
  const btn = $('#btnOutputs');
  btn.classList.toggle('on', isOpen);
  btn.setAttribute('aria-pressed', String(isOpen));
  const lbl = tr(isOpen ? 'Projektoren an' : 'Projektoren aus');
  if (btn.lastElementChild.textContent !== lbl) btn.lastElementChild.textContent = lbl;
}

// ---------- Wiedergabe: Playlist, Transport, Bildrate, Ton
const fmtTime = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
const VIDEO_EXT = ['mp4', 'm4v', 'mov', 'webm', 'mkv'];
const items = () => S.project.playback.items;
const fade = () => fadeOf(S.project.playback);
const total = () => totalDuration(items(), fade(), S.project.playback.loop);
/** Beginn von Eintrag i auf der gemeinsamen Uhr. */
const startAt = (i) => startOf(items(), i, fade());
/** Aktuelle Position auf der gemeinsamen Uhr (beachtet Videos in Endlosschleife). */
const clock = () => clockAt(items(), S.play, Date.now(), fade());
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
  probing = items().find((it) => it.kind !== 'pattern' && it.duration == null && !it.error) || null;
  // Bild: Größe lesen, Standzeit wie beim vorigen Bild der Liste
  if (probing?.kind === 'image') {
    const it = probing;
    loadStill(it.src, { max: 64 }).then(({ image, width, height }) => { image.close(); return { duration: stillSeconds(), width, height }; }, () => ({ error: true })).then((info) => { if (probing === it) probeDone(info); });
    return;
  }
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
function probeCodecs() { for (const it of items()) if (isVideo(it) && !media.has(it.src)) probeCodec(it.src); }
const mediaOf = (it) => media.get(it?.src) || null;
const fmtSize = (b) => (b >= 1e9 ? `${nf(b / 1e9, 1)} GB` : b >= 1e6 ? `${nf(b / 1e6, 1)} MB` : `${Math.max(1, Math.round(b / 1e3))} KB`);
const chromaOf = (v) => [v.bitDepth ? `${v.bitDepth} Bit` : '', v.chroma || ''].filter(Boolean).join(' ');
/** Zeilen der Medien-Infos (schon übersetzt). */
function mediaLines(m, it) {
  if (it?.kind === 'pattern') return [`${tr('Muster')} · ${it.size} × ${it.size}`];
  if (it && !isVideo(it)) return [[tr('Standbild'), it.width && `${it.width} × ${it.height}`].filter(Boolean).join(' · ')];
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
    ? 'Läuft über den Prozessor und kann ruckeln. Besser mit 8 Bit und 4:2:0 ausgeben, höchstens 4K.'
    : 'Läuft über den Prozessor und kann ruckeln. Besser als H.264 oder HEVC (8 Bit, 4:2:0) ausgeben.'));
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
    el('b', {}, `${list.length > 1 ? `${ci + 1}/${list.length} · ` : ''}${itemName(it)}`),
    ...mediaLines(m, it).slice(0, k === 'sw' || k === 'no' ? -1 : undefined).map((line) => el('div', { class: line.startsWith(`${tr('Dekodierung')}:`) ? `dec ${k}` : '' }, line)),
    el('div', { class: 'tm' }, `${fmtTime(t)} / ${fmtTime(tt)}`),
    ...outs.map((x) => el('div', { class: 'out' }, `${tr('Ausgang')} ${x.outputId}: ${Math.round(x.fps)} fps · ${x.droppedSum || 0} ${tr('Bilder verworfen')}`)));
}


async function chooseVideo() {
  const files = await api.openDialog({ title: 'Videos und Bilder hinzufügen', filters: [{ name: 'Video und Bild', extensions: [...VIDEO_EXT, ...IMAGE_EXT] }], properties: ['openFile', 'multiSelections'] });
  if (files?.length) addVideos(files);
}
const itemOf = (file) => ({ src: file, name: file.split(/[\\/]/).pop(), ...(isImageFile(file) ? { kind: 'image' } : {}) });
/** Mitgelieferte Standbilder heißen in der eingestellten Sprache, Dateien wie die Datei. */
const itemName = (it) => (stillIdOf(it.src) ? tr(it.name) : it.name);
/** Standzeit für ein neues Bild: wie das letzte Bild der Liste. */
const stillSeconds = () => items().findLast((it) => it.kind === 'image' && it.duration > 0)?.duration || STILL_SECONDS;
/** Mitgeliefertes Standbild an die Playlist hängen (Testbild bleibt, wie es ist). */
function addStill(id) {
  const s = stillById(id);
  if (!s || isBeamerStill(id)) return;
  pushUndo();
  if (!items().length) S.play = { playing: false, startedAt: Date.now(), pausedAt: 0, loop: S.project.playback.loop };
  const size = s.size || 4096;
  editPlaylist(() => items().push({ src: STILL_PREFIX + id, name: s.name, kind: 'image', duration: stillSeconds(), width: size, height: size }));
  undoToast(`${tr(s.name)} hinzugefügt`);
}
/** Standzeit eines Bilds oder (it = null) aller Bilder. */
function setStillSeconds(it, v) {
  const secs = Math.round(Math.max(1, Math.min(36000, Number(v) || STILL_SECONDS)) * 10) / 10;
  pushUndo();
  editPlaylist(() => { for (const x of it ? [it] : items()) if (x.kind === 'image' && !x.error) x.duration = secs; });
}
const secsField = (it, value) => el('span', { class: 'pl-secs' }, input(value, (v) => setStillSeconds(it, v), 'number', { min: 1, max: 36000, step: 1, stepper: false, 'aria-label': it ? 'Standzeit in Sekunden' : 'Standzeit aller Bilder in Sekunden' }), 's');
const stills = createStills({ el, tr, icon, infoBtn, S, add: addStill,
  show(id) { S.project.view.outputMode = 'still'; S.project.view.still = id; markDirty(); refresh(); } });
function addVideos(files) {
  files.forEach((f) => { if (!isImageFile(f)) announce.add(f); });
  addItems(files.map(itemOf));
}
function addItems(list) {
  const wasEmpty = !items().length;
  pushUndo();
  S.outTab = 'image';
  items().push(...list);
  if (wasEmpty) S.play = { playing: false, startedAt: Date.now(), pausedAt: 0, loop: S.project.playback.loop };
  S.project.view.outputMode = 'video';
  loadVideoMeta();
  markDirty();
  refresh();
}
/** Ein einzelnes Video setzen (ersetzt die Liste). */
function setVideo(file) {
  if (!isImageFile(file)) announce.add(file);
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
  S.play = seekState(S.play, i >= 0 ? startAt(i) + local : 0);
  updateVideoInfo();
  markDirty();
  refresh();
}
function removeVideo(i) { pushUndo(); const name = itemName(items()[i]); editPlaylist(() => items().splice(i, 1)); undoToast(`${name} entfernt`); }
function moveVideo(from, to) { if (from === to) return; pushUndo(); editPlaylist(() => items().splice(to, 0, items().splice(from, 1)[0])); }

function currentIndex() { return items().length ? clock().index : -1; }
function jumpTo(i) {
  if (!items()[i]) return;
  const loc = clock(), from = loc.from && loc.mix < 0.5 ? loc.from.index : loc.index;
  const blend = S.play.playing && fade() > 0 && S.project.view.outputMode === 'video' && from !== i && (!items()[i].src || items()[from]?.src !== items()[i].src);
  S.play = blend ? fadeTo(S.play, loc, startAt(i)) : seekState(S.play, startAt(i));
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
  if (!items().length) return toast('Erst ein Video oder Bild hinzufügen.');
  const loc = clock();
  S.play = playState({ ...S.play, loop: pb.loop }, action, total(), Date.now(), loc.t);
  if (action !== 'restart') S.play = keepFade(S.play, loc);
  if (action === 'play') S.project.view.outputMode = 'video';
  if (action === 'play' && !outputsOn()) toggleOutputs(true);
  refresh();
}
/** „Schwarz“: alle Projektoren weich ab- und wieder aufblenden. Video und Ton laufen weiter. */
function toggleBlackout() {
  S.black = toggleBlack(S.black, S.project.playback.fadeS);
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
  const tip = tr(S.play.playing ? 'Pause' : 'Abspielen');
  b.dataset.tip = tip; b.setAttribute('aria-label', tip);
  const k = $('#btnBlack'), off = !!S.black?.on;
  k.classList.toggle('on', off);
  k.setAttribute('aria-pressed', String(off));
  k.dataset.tip = tr(off ? 'Bild wieder aufblenden' : 'Alle Projektoren auf Schwarz blenden');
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
  if (tt > 0) for (let i = 1; i < list.length; i++) if (list[i].duration > 0 && !list[i].error) marks.push(el('i', { style: `left:${(startAt(i) / tt) * 100}%` }));
  return el('div', { class: 'r timeline' },
    el('span', { class: 'tl-time', id: 'tlPos' }, fmtTime(t)),
    el('div', { class: 'slider' }, rg, marks.length ? el('div', { class: 'tl-marks', 'aria-hidden': 'true' }, ...marks) : null),
    el('span', { class: 'tl-time', id: 'tlLeft' }, `−${fmtTime(Math.max(0, tt - t))}`));
}

/** Wiederholen-Knopf je Eintrag: Video läuft in Endlosschleife, bis ein anderes gewählt wird. */
function loopBtn(it, single) {
  if (single) return el('span');
  const tip = isVideo(it) ? (it.loop ? 'Endlosschleife aus' : 'Dieses Video in Endlosschleife') : it.loop ? 'Nach der Standzeit weiter' : 'Dieses Bild stehen lassen';
  return el('button', { class: `icon-btn pl-loop ${it.loop ? 'on' : ''}`, 'data-tip': tip, 'aria-label': tip, 'aria-pressed': String(!!it.loop),
    onclick: () => { pushUndo(); editPlaylist(() => { if (it.loop) delete it.loop; else it.loop = true; }); }, html: icon('repeat', 14) });
}
function playlistRow(it, i, ci, single) {
  const pat = it.kind === 'pattern', m = mediaOf(it), codec = m?.info?.video?.name;
  const sub = pat ? ['Muster', fmtTime(it.duration)].join(' · ') : it.error ? (codec && m.verdict.kind === 'no' ? `${codec} · ${tr('Lässt sich nicht abspielen')}` : 'Lässt sich nicht abspielen')
    : it.duration == null ? 'Lädt …' : isVideo(it) ? [codec, `${it.width} × ${it.height}`, fmtTime(it.duration)].filter(Boolean).join(' · ') : [tr('Standbild'), stillIdOf(it.src) ? '' : `${it.width} × ${it.height}`].filter(Boolean).join(' · ');
  const row = el('div', { class: `pl-row ${i === ci ? 'cur' : ''} ${it.error ? 'bad' : ''}`, draggable: 'true', 'data-i': i },
    el('span', { class: 'grip', 'aria-hidden': 'true', html: icon('grip', 14) }),
    el('span', { class: 'pl-n' }, String(i + 1)),
    el('button', { class: 'pl-name', 'data-tip': pat ? it.file || 'Abspielen' : stillIdOf(it.src) ? itemName(it) : it.src, onclick: () => jumpTo(i) }, el('b', {}, itemName(it)), el('span', { class: 'sub' }, sub)),
    pat ? patterns.editBtn(it) : it.kind === 'image' && it.duration > 0 ? secsField(it, it.duration) : decodeTag(m) || el('span'),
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
  const pl = el('div', { id: 'playlist', class: 'playlist' }, ...list.flatMap((it, i) => [playlistRow(it, i, ci, list.length < 2), patterns.editing(it) ? patterns.editor(it) : null]).filter(Boolean));
  // Dateien aus dem Finder/Explorer in die Liste ziehen
  pl.addEventListener('dragover', (e) => { if ([...e.dataTransfer.types].includes('Files')) e.preventDefault(); });
  pl.addEventListener('drop', (e) => {
    const files = [...(e.dataTransfer.files || [])].map((f) => api.pathForFile?.(f) || f.path).filter((f) => f && (VIDEO_EXT.includes(f.split('.').pop().toLowerCase()) || isImageFile(f)));
    if (files.length) { e.preventDefault(); addVideos(files); }
  });
  return [
    group(
      list.length ? pl : el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, 'Playlist ist leer'))),
      el('div', { class: 'r sw' }, el('div', { class: 'lbl' }),
        el('div', { class: 'ctl' },
          el('button', { class: 'btn', onclick: () => stills.open(), id: 'btnStills' }, 'Bilder …'),
          el('button', { class: 'btn', onclick: () => patterns.open(), id: 'btnPattern' }, 'Muster …'),
          el('button', { class: 'btn', onclick: chooseVideo, id: 'btnVideo' }, ic('plus', 14), 'Dateien …'))),
    ),
    list.length ? group(
      el('div', { class: 'r sw' },
        el('div', { class: 'lbl', style: 'gap:6px' },
          el('button', { class: 'btn primary', id: 'btnPlay', style: 'min-width:92px', onclick: togglePlay }, ic(S.play.playing ? 'pause' : 'play', 14), S.play.playing ? 'Pause' : 'Abspielen'),
          list.length > 1 ? iconBtn('prev', 'Vorheriger Eintrag', () => step(-1)) : null,
          list.length > 1 ? iconBtn('next', 'Nächster Eintrag', () => step(1)) : null,
          iconBtn('restart', 'Von vorn', () => setPlay('restart')))),
      timeline(),
      list.length > 1 ? r('Übergang', select([['cut', 'Schnitt'], ['fade', 'Ineinander'], ['black', 'Über Schwarz']], pb.transition, (v) => { pushUndo(); editPlaylist(() => { pb.transition = v; }); }, { id: 'selTransition' }),
        { tip: 'Zwischen zwei Einträgen der Liste, auch beim Anklicken und beim Ton. Sie überlappen sich dabei, die Liste wird etwas kürzer.' }) : null,
      r('Blendzeit', rangeCtl(pb.fadeS, 0, 10, 0.5, (v) => `${nf(v)} s`, null, (v) => { editPlaylist(() => { pb.fadeS = v; }); }, 0, { def: 1, before: pushUndo }),
        { tip: 'Für Übergänge in der Liste und für „Schwarz“ (Taste 0).' }),
      r('Helligkeit', rangeCtl(pb.master, 0, 1, 0.01, (v) => `${Math.round(v * 100)} %`, (v) => { pb.master = v; broadcast(); }, (v) => { pb.master = v; markDirty(); refresh(); }, 0, { def: 1, before: pushUndo }),
        { tip: 'Dimmt die Wiedergabe auf allen Projektoren und das Licht. Testbilder bleiben hell.' }),
      r('Abbildung', select([['uv', 'Modell-UV'], ['top', 'Draufsicht']], pb.mapping, (v) => { pushUndo(); pb.mapping = v; markDirty(); refresh(); }),
        { tip: 'Draufsicht: Video von oben über den Grundriss gelegt, Norden oben. Modell-UV: Texturkoordinaten aus dem 3D-Modell.' }),
      r('Drehen', select([[0, '0°'], [90, '90° rechts'], [180, '180°'], [270, '90° links']], pb.rotate || 0, (v) => { pushUndo(); pb.rotate = Number(v); markDirty(); refresh(); }, { id: 'selRotate' }),
        { tip: 'Dreht das Video auf allen Ausgängen. Die Kalibrierung bleibt unverändert.' }),
      r(list.length > 1 ? 'Liste wiederholen' : 'Schleife', switchCtl(pb.loop, (v) => { pushUndo(); S.play = { ...seekState(S.play, clock().t), loop: v }; pb.loop = v; markDirty(); refresh(); }, { id: 'swLoop' }),
        list.length > 1 ? { tip: 'Beginnt nach dem letzten Eintrag von vorn. Einzelne Videos wiederholen: Symbol in der Liste.' } : undefined),
      list.filter((it) => it.kind === 'image' && it.duration > 0).length > 1 ? r('Standzeit aller Bilder', secsField(null, stillSeconds()), { tip: 'So lange bleibt jedes Bild stehen. Einzelne Bilder: Zahl in der Liste.' }) : null,
    ) : null,
    list.length ? more('playMore', 'Bildrate und Synchronisierung', group(
      r('Bildrate', select(FPS_CHOICES.map((f) => [f, f ? `${f} fps` : 'Wie Video']), pb.fps || 0, (v) => { pushUndo(); pb.fps = Number(v); markDirty(); refresh(); }),
        { tip: 'Höchstens so viele Bilder pro Sekunde. Weniger entlastet die Grafikkarte.' }),
      r('Medien-Infos einblenden', switchCtl(mediaHudOn, (v) => setMediaHud(v), { id: 'swMediaHud' }),
        { tip: 'Codec, Bildrate und verworfene Bilder über der 3D-Ansicht einblenden.' }),
      r('Präzise Synchronisierung', switchCtl(!!pb.precise, (v) => { pb.precise = v; markDirty(); refresh(); }, { id: 'swPrecise' }),
        { tip: 'Gleicht ab, wann die Bilder auf den Ausgängen erscheinen. Wichtig bei mehreren Rechnern. Ist ein Projektor langsamer, je Ausgang eine Verzögerung einstellen.' }),
      ...(pb.precise ? S.project.outputs.filter((o) => !o.solo).map((o) => r(`Verzögerung ${o.name}`,
        el('div', { style: 'display:flex;gap:6px;align-items:center' }, input(o.delayMs || 0, (v) => { o.delayMs = Math.max(-200, Math.min(500, Math.round(Number(v) || 0))); markDirty(); refresh(); }, 'number', { style: 'width:72px', step: 1, 'aria-label': `Verzögerung ${o.name} in ms` }), el('span', { class: 'muted' }, 'ms')),
        { sub: o.host ? o.hostName || o.host : null })) : []),
    )) : null,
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
      r('Gesamtpegel', rangeCtl(a.master, -60, 6, 0.5, dbText, (v) => { a.master = v; syncAudio(); }, () => markDirty(), 0, { def: 0, before: pushUndo })),
    ),
    a.enabled ? tuningGroup() : null,
    more('audioSetup', 'Audiogerät',
      group(
        r('Gerät', select([['', 'Standardgerät des Systems'], ...audioDevices.filter((d) => d.deviceId !== 'default' && d.deviceId !== 'communications').map((d) => [d.deviceId, d.label || 'Gerät'])], a.deviceId,
          async (v) => { a.deviceId = v; markDirty(); syncAudio().then(() => refresh()); }), { tip: 'Unter Windows WDM/WASAPI-Geräte, kein ASIO.' }),
        r('Sample-Rate', select(SAMPLE_RATES.map((s) => [s, s ? `${nf(s / 1000, 1)} kHz` : 'Wie Gerät']), a.sampleRate, async (v) => { a.sampleRate = Number(v); markDirty(); syncAudio().then(() => refresh()); }),
          { tip: '„Wie Gerät“ vermeidet Umrechnen.' }),
        r('Puffergröße', select(BUFFER_SIZES.map((b) => [b, `${b} Samples`]), a.buffer, async (v) => { a.buffer = Number(v); markDirty(); syncAudio().then(() => refresh()); }),
          { tip: 'Größer ist stabiler, kleiner reagiert schneller. Die Latenz wird ausgeglichen.' }),
        r('Lautsprecher', select(Array.from({ length: maxCh }, (_, i) => [i + 1, String(i + 1)]), Math.min(a.speakers, maxCh), (v) => { pushUndo(); a.speakers = Number(v); markDirty(); syncAudio(); refresh(); }),
          { tip: `Anzahl der Ausgangskanäle. Das Gerät bietet ${info?.maxChannels ?? '?'} Kanäle, die App nutzt bis zu ${MAX_SPEAKERS}.` }),
        info ? r('Tatsächlich', el('span', { class: 'muted' }, `${nf(info.sampleRate / 1000, 1)} kHz · ${nf(info.latency * 1000, 0)} ms Latenz`)) : null,
      )),
    more('audioMix', 'Kanäle und Pegel',
      el('div', { class: 'group mixer', id: 'mixer' },
        el('div', { class: 'mx-head' }, el('span', { 'data-tip': 'Ausgangskanal am Audiogerät' }, 'Nr.'), el('span', { 'data-tip': 'Kanal des Videos. Auto: Lautsprecher 1 bekommt Kanal 1 usw. Mono mischt alle Kanäle.' }, 'Quelle'), el('span', { 'data-tip': 'Pegelanzeige nach Gesamt- und Einzelpegel' }, 'Pegel'), el('span', {})),
        ...speakers.map((c, k) => el('div', { class: `mx-row ${c.mute ? 'muted-ch' : ''}` },
          el('span', { class: 'mx-n' }, String(k + 1)),
          select(routeOptions(k, srcListed), String(c.route ?? 'auto'), (v) => { pushUndo(); setSpeaker(k, { route: parseRoute(v) }); }, { 'aria-label': `Quelle für Ausgang ${k + 1}` }),
          el('div', { class: 'mx-level' },
            el('div', { class: 'meter', 'data-k': k }, el('i')),
            rangeCtl(c.gain, -60, 6, 0.5, dbText, (v) => setSpeaker(k, { gain: v }, false), () => {}, 0, { def: 0, before: pushUndo })),
          el('button', { class: `icon-btn ${c.mute ? 'on' : ''}`, 'data-tip': c.mute ? 'Ton an' : 'Stumm', 'aria-label': c.mute ? 'Ton an' : 'Stumm', html: icon(c.mute ? 'volumeOff' : 'volume', 14), onclick: () => { pushUndo(); setSpeaker(k, { mute: !c.mute }); } }))),
        el('div', { class: 'r' }, el('div', { class: 'lbl' }),
          el('div', { class: 'ctl' }, el('button', { class: 'btn', onclick: () => { pushUndo(); A().channels = []; markDirty(); syncAudio(); refresh(); undoToast('Kanäle zurückgesetzt.'); } }, 'Zurücksetzen'))))),
  ];
}

// Licht per DMX passend zum Bild (lights.js)
const lights = createLights({ el, ic, icon, tr, nf, api, S, markDirty, refresh, toast, r, group, gtitle, infoBtn, switchCtl, rangeCtl, select, input, more, pushUndo, undoToast });
// Generative Muster (patternui.js)
const patterns = createPatterns({ el, ic, icon, tr, nf, api, r, select, input, rangeCtl, switchCtl, infoBtn, toast, pushUndo, markDirty, refresh, broadcast, addItems, editPlaylist,
  localTime: (it) => { const c = clock(); return items()[c.index] === it ? c.local : null; } });
const power = createPower({ el, ic, icon, api, S, displayName, markDirty, refresh, toast, r, group, gtitle, infoBtn, switchCtl, input, more, pushUndo });
// Raumeinmessung (Assistent in tuning.js)
const tuning = createTuning({ el, ic, icon, tr, nf, api, audio, A, markDirty, refresh, toast, peakingResponse, infoBtn, pushUndo });
const camcal = createCamcal({ el, ic, tr, nf, api, S, active, displayName, lensFor, markDirty, refresh, toast, scheduleSolve, solveNow, infoBtn, pushUndo, ensureWarp, toggleOutputs: (v) => toggleOutputs(v), setPlay: (v) => setPlay(v),
  viewPose: () => ({ position: view.camera.position.clone(), target: view.controls.target.clone() }) });
function cameraGroup(p) {
  const n = p.autoPoints?.length || 0;
  return [
    gtitle('Kamera'),
    group(
      n ? r('Kamera-Punkte', el('div', { style: 'display:flex;gap:10px;align-items:center' },
        el('span', { class: 'muted' }, String(n)),
        el('button', { class: 'link quiet', id: 'btnCamClear', onclick: () => { pushUndo(); p.autoPoints = []; p.autoCal = null; scheduleSolve(p); markDirty(); refresh(); undoToast('Kamera-Punkte entfernt.'); } }, 'Entfernen')),
      { sub: tr(`${p.autoCal?.positions || 1} ${p.autoCal?.positions > 1 ? 'Standorte' : 'Standort'} · ${new Date(p.autoCal?.date || Date.now()).toLocaleDateString(locale())}`), tip: 'Zählen zusammen mit den Punkten von Hand.' }) : null,
      el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, n ? 'Neu messen' : 'Automatisch'), infoBtn('Kalibriert diesen Projektor mit Webcam und Testmustern.')),
        el('div', { class: 'ctl' }, el('button', { class: 'btn', id: 'btnCamcal', disabled: !S.model, onclick: () => camcal.open(p.id) }, ic('camera', 14), 'Mit Kamera kalibrieren …'))),
      r('Gesamtausgleich', el('button', { class: 'btn', id: 'btnCamGlobal', disabled: !S.model || !S.project.projectors.some((x) => x.solution), onclick: () => camcal.openGlobal() }, 'Alle ausgleichen …'),
        { tip: 'Misst mit der Kamera mehrere Projektoren und gleicht sie gemeinsam aus, damit die Übergänge passen. Grobe Lösungen reichen als Start.' }),
      ...dayRows()),
  ];
}
/** Tagesabgleich: Referenz aufnehmen, täglich dagegen abgleichen (core/daily.js). Gilt für alle Projektoren. */
function dayRows() {
  const ref = S.project.dayRef, few = S.project.projectors.filter((x) => x.solution && x.enabled !== false).length < 2;
  const days = S.project.projectors.filter((x) => x.warp?.day).map((x) => x.warp.day);
  const date = (d) => new Date(d || Date.now()).toLocaleDateString(locale());
  const change = (fn) => { pushUndo(); for (const x of S.project.projectors) if (x.warp?.day) fn(x.warp); markDirty(); refresh(); };
  const on = days.some((d) => !d.off);
  const take = (label) => el('button', { class: 'btn', id: 'btnDayRef', disabled: !S.model || few, onclick: () => camcal.openDay('ref') }, label);
  return [
    r('Tagesabgleich', ref ? el('button', { class: 'btn', id: 'btnDay', disabled: !S.model || few, onclick: () => camcal.openDay('check') }, 'Abgleichen …') : take('Referenz aufnehmen …'),
      { tip: 'Gleicht vor der Öffnung aus, was seit der Kalibrierung verrutscht ist. Einmal die Referenz aufnehmen, wenn das Bild sitzt, danach täglich abgleichen. Kalibrierung und Feinkorrektur bleiben unverändert.' }),
    ref ? r('Referenz', take('Neu aufnehmen …'), { sub: date(ref.date) }) : null,
    days.length ? r('Tageskorrektur', el('div', { style: 'display:flex;gap:10px;align-items:center' },
      el('button', { class: 'link quiet', id: 'btnDayClear', onclick: () => { change((w) => { delete w.day; }); undoToast('Tageskorrektur entfernt.'); } }, 'Entfernen'),
      switchCtl(on, (v) => change((w) => { w.day = { ...w.day, off: !v }; }), { id: 'swDay' })),
    { sub: date(days[0].date), tip: 'Gilt für alle abgeglichenen Projektoren. Zum Vergleichen ausschalten.' }) : null,
  ];
}
function tuningGroup() {
  const t = A().tuning;
  const when = t?.date ? new Date(t.date).toLocaleDateString(locale()) : '';
  return group(
    t ? r('Einmessung', switchCtl(!!t.enabled, (on) => { pushUndo(); t.enabled = on; markDirty(); syncAudio(); refresh(); }, { id: 'swTuning' }),
      { sub: `${t.enabled ? 'An' : 'Aus'} · ${t.positions} Messstellen · ${when}`, tip: 'Gleicht Laufzeit, Pegel und Klang der Lautsprecher an. Zum Vergleichen ausschalten.' })
      : r('Einmessung', el('span', { class: 'muted' }, 'Noch nicht gemessen'), { tip: 'Misst die Lautsprecher mit Handy oder Messmikrofon und gleicht Laufzeit, Pegel und Klang an.' }),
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
      // Kamera-Punkte und Referenz braucht die Ausgabe nicht (spart Kopieren bei jeder Änderung)
      project: { ...S.project, dayRef: null, projectors: S.project.projectors.map(({ autoPoints, ...rest }) => rest) },
      activeId: S.activeId,
      activePointId: S.activePointId,
      dark: [...S.dark].filter((id) => S.project.projectors.some((p) => p.id === id)),
      play: S.play,
      black: S.black,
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
  if (unstable) toast('Signal instabil. Auf 30 Hz stellen.');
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
    if (S.mode !== 'calibrate') return; // sonst verschiebt ein versehentlicher Klick am Projektor die Kalibrierung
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
    if (e.key === 'Tab' && (S.activeHandle != null || S.activePin != null || !(e instanceof Event))) { selectWarp(((S.activeHandle ?? -1) + (e.shiftKey ? -1 : 1) + n) % n, null); refresh(true); return true; }
  }
  // Punkte nur im Schritt Kalibrieren ändern, sonst verstellt eine Pfeiltaste unbemerkt die Kalibrierung
  const cal = S.mode === 'calibrate';
  if (cal && mv && pt?.image) {
    if (!e.repeat) pushUndo();
    setImage(pt, pt.image[0] + mv[0], pt.image[1] + mv[1], e.repeat ? 60 : 0);
    return true;
  }
  if (cal && e.key === 'Tab' && p.points.length && (pt || !(e instanceof Event))) {
    const i = p.points.findIndex((x) => x.id === S.activePointId);
    const n = p.points.length;
    selectPoint(p.points[(i + (e.shiftKey ? -1 : 1) + n) % n].id);
    mouseToPointSoon(activePoint());
    return true;
  }
  if ((e.key === 'Delete' || e.key === 'Backspace') && cal && pt) { deleteActivePoint(); return true; }
  if ((e.key === 'Delete' || e.key === 'Backspace') && S.mode === 'blend' && S.activeMaskId) { deleteMask(); return true; }
  if (e.key === ' ' && items().length) { togglePlay(); return true; }
  if (e.key === 'Escape' && S.paintTool) { setPaintTool(null); return true; }
  if (e.key === 'Escape') { S.activePointId = null; S.pendingRepick = false; S.pendingAdd = false; S.pickCenter = false; S.activeMaskId = null; $('#helpMenu').classList.add('hidden'); refresh(); return true; }
  if (e.key.toLowerCase() === 'b' && !e.ctrlKey && !e.metaKey && !e.altKey && p) { toggleDark(p, e.shiftKey); return true; }
  if (e.key === '0' && !e.ctrlKey && !e.metaKey && !e.altKey) { if (!e.repeat) toggleBlackout(); return true; }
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
  labelPreviewBig();
  layoutPreviewBig();
}
function labelPreviewBig() {
  const b = $('#btnPreviewBig'), on = S.previewBig;
  b.setAttribute('aria-pressed', String(on));
  b.dataset.tip = tr(on ? 'Wieder klein (Esc)' : 'Groß anzeigen, um Punkte, Feinkorrektur und Masken zu bearbeiten (Esc schließt)');
  b.setAttribute('aria-label', tr(on ? 'Verkleinern' : 'Vergrößern'));
  b.innerHTML = `${icon(on ? 'shrink' : 'expand', 14)}<span>${tr(on ? 'Verkleinern' : 'Vergrößern')}</span>`;
}
$('#btnPreviewBig').onclick = () => setPreviewBig(!S.previewBig);
setPreviewBig(false);
window.addEventListener('resize', () => { if (S.previewBig) layoutPreviewBig(); });

let tabFocus = false; // Fokus zuletzt mit Tab bewegt
window.addEventListener('pointerdown', () => { tabFocus = false; }, true);
window.addEventListener('keydown', (e) => {
  if (!$('#tuneSheet').classList.contains('hidden')) { if (e.key === 'Escape') tuning.close(); return; }
  if (!$('#patternSheet').classList.contains('hidden')) { if (e.key === 'Escape') patterns.close(); return; }
  if (!$('#lightsSheet').classList.contains('hidden')) {
    const f = document.activeElement, typing = f?.tagName === 'SELECT' || (f?.tagName === 'INPUT' && !['checkbox', 'range'].includes(f.type));
    if (typing) return;
    if (e.key === 'Escape') return lights.close();
    if ((e.ctrlKey || e.metaKey) && ['z', 'y'].includes(e.key.toLowerCase())) { e.preventDefault(); return e.shiftKey || e.key.toLowerCase() === 'y' ? redo() : undo(); }
    if (f?.type !== 'range' && lights.key(e)) e.preventDefault();
    return;
  }
  if (stills.isOpen) { if (e.key === 'Escape') stills.close(); return; }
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
  // Mit Tab angesteuerte Knöpfe behalten Leertaste und Tab; nach einem Mausklick gelten die Kürzel der App
  if ((e.key === ' ' || e.key === 'Tab') && tabFocus && ae && ae !== document.body) return;
  if (handleKey(e)) e.preventDefault();
});
window.addEventListener('keydown', (e) => { if (e.key === 'Tab' && !e.defaultPrevented) tabFocus = true; });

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
  if (files?.[0] && (await loadModelFromPath(files[0]))) { markDirty(); for (const p of S.project.projectors) if (p.points.length && !p.solution) scheduleSolve(p); }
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
  try {
    await api.writeFile(path, serialize());
  } catch (err) {
    toast(`Speichern fehlgeschlagen: ${err.message}`, { label: 'Anderer Ort …', onclick: () => save(true) });
    return false;
  }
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
  if (S.model) toast('Projekt geöffnet'); // sonst steht dort schon, dass das Modell fehlt
}
api.onOpenProject?.((path) => openProject(path));

async function applyProject(data) {
  S.project = migrateProject(data);
  S.activeId = S.project.projectors[0].id;
  S.activePointId = null;
  S.results = {};
  S.dark.clear();
  S.black = null;
  undoStack.length = redoStack.length = 0;
  const mp = S.project.model.path;
  if (mp && (await api.exists(mp))) await loadModelFromPath(mp);
  else if (mp) {
    // nicht still das Modell des vorigen Projekts weiterzeigen
    S.model = null;
    view.clearModel(); preview.clearModel();
    toast(`3D-Modell nicht gefunden: ${mp.split(/[\\/]/).pop()}`, { label: 'Wählen …', onclick: chooseModel });
  }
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
/** Kurze Meldung. Längere Texte stehen länger; mit action ({ label, onclick }) gibt es einen Knopf dazu. */
function toast(text, action = null) {
  const t = $('#toast');
  t.replaceChildren(el('span', {}, tr(text)), ...(action ? [el('button', { type: 'button', onclick: () => { hide(); action.onclick(); } }, action.label)] : []));
  const hide = () => { t.classList.remove('show'); };
  t.classList.toggle('act', !!action);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hide, Math.max(action ? 7000 : 3200, Math.min(9000, t.textContent.length * 65)));
}
/** Meldung nach dem Löschen oder Zurücksetzen, mit Knopf „Rückgängig“ (nur solange nichts anderes dazwischen kam). */
function undoToast(text) {
  const top = undoStack[undoStack.length - 1];
  toast(text, { label: 'Rückgängig', onclick: () => { if (undoStack[undoStack.length - 1] === top) undo(); } });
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
  undoToast('Alle Punkte gelöscht.');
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
      el('p', { class: 'lead' }, 'Mehrere Projektoren zu einem Bild auf einem 3D-Modell verbinden, in vier Schritten:'),
      el('div', { class: 'feats' },
      feat('monitor', 'Einrichten', '3D-Modell laden und Projektoren den HDMI-Ausgängen zuordnen.'),
      feat('target', 'Kalibrieren', 'Ecken im Modell anklicken und dieselbe Stelle im Raum treffen, oder mit Kamera messen.'),
      feat('blend', 'Überblenden', 'Weiche Übergänge und gleichmäßige Helligkeit, automatisch.'),
      feat('projector', 'Ausgabe', 'Videos abspielen oder an TouchDesigner übergeben.')),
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
      el('p', { class: 'lead' }, 'Geht auch später unter „Einrichten“.'),
      el('div', { class: 'group' }, connectionRow(() => renderOnboarding()), ...outputRows({ solo: false }),
        S.project.outputs.filter((x) => !x.solo).length < MAX_VIDEO_OUTPUTS ? el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', { class: 'sub' }, 'Weiterer HDMI-Ausgang')),
          el('div', { class: 'ctl' }, el('button', { class: 'btn', onclick: () => { if (addOutput(S.project)) { markDirty(); refresh(); renderOnboarding(); } } }, ic('plus', 14), 'Ausgang hinzufügen'))) : null),
    ],
    () => [
      el('h1', { id: 'obTitle', style: 'margin-top:8px' }, 'So setzt du einen Punkt'),
      el('p', { class: 'lead' }, 'Vier Punkte pro Projektor reichen für eine erste Lösung. Sechs gut verteilte sind ideal.'),
      el('div', { class: 'how' },
        el('div', {}, el('div', { class: 'pic', html: ART.pick }), el('b', {}, el('span', { class: 'n' }, '1'), 'Ecke anklicken'), el('span', {}, 'Einen weißen Punkt im 3D-Modell anklicken, am besten weit außen.')),
        el('div', {}, el('div', { class: 'pic', html: ART.move }), el('b', {}, el('span', { class: 'n' }, '2'), 'Fadenkreuz schieben'), el('span', {}, 'Die Maus springt auf den Projektor. Fadenkreuz auf dieselbe Ecke ziehen, fein mit den Pfeiltasten.')),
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
  const mod = api.platform === 'darwin' ? '⌘' : 'Strg';
  const sections = [
    ['Überall', [[[mod, '1', '–', '4'], 'Arbeitsschritt wechseln'], [['1', '–', '9'], 'Projektor wählen'], [[mod, '⇧', 'O'], 'Projektoren an/aus'], [['B'], 'Bild des Projektors aus/an'], [['⇧', 'B'], 'Nur diesen Projektor zeigen'], [['0'], 'Alle Projektoren schwarz/wieder an'], [['Leertaste'], 'Video abspielen oder anhalten'], [[mod, 'Z'], 'Rückgängig']]],
    ['Kalibrieren', [[['Klick'], 'Punkt im Modell setzen'], [['←', '→', '↑', '↓'], 'Um 1 Pixel verschieben'], [['⇧'], 'mit Pfeil: 10 Pixel'], [[api.platform === 'darwin' ? '⌥' : 'Alt'], 'mit Pfeil: 0,25 Pixel'], [['Tab'], 'Nächster Punkt'], [['Entf'], 'Punkt löschen'], [['Esc'], 'Auswahl aufheben']]],
    ['Regler', [[['Doppelklick'], 'Standardwert']]],
  ];
  m.replaceChildren(
    el('button', { role: 'menuitem', onclick: () => { m.classList.add('hidden'); showOnboarding(0); } }, ic('book'), 'Einführung anzeigen'),
    el('button', { role: 'menuitem', onclick: () => { m.classList.add('hidden'); chooseModel(); } }, ic('model'), '3D-Modell laden …'),
    el('hr'),
    el('div', { class: 'ttl' }, 'Sprache'),
    el('div', { class: 'seg lang' }, ...LANGS.map(([id, name]) => el('button', { class: getLang() === id ? 'on' : '', onclick: () => api.setLang(id) }, name))),
    el('hr'),
    ...sections.flatMap(([title, keys]) => [el('div', { class: 'ttl' }, title),
    el('div', { class: 'keys' }, ...keys.flatMap(([k, t]) => [el('span', { class: 'k' }, ...k.map((x) => (x === '–' ? el('span', {}, '–') : el('kbd', {}, x)))), el('span', {}, t)]))]));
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
  if (S.project.projectors.length >= MAX_PROJECTORS) return toast(`Höchstens ${MAX_PROJECTORS} Projektoren.`);
  pushUndo();
  const p = addProjector(S.project);
  delete S.results[p.id]; // gleiche Kennung wie ein vorher entfernter
  S.activeId = p.id;
  markDirty();
  setMode('setup');
  refresh();
  toast(p.output ? `${displayName(p)} hinzugefügt, ${outputLabel(p)}` : `${displayName(p)} hinzugefügt. Alle Felder sind belegt, bitte einen Ausgang wählen.`);
};
$('#btnBlack').onclick = () => toggleBlackout();
$('#btnPlayTb').onclick = () => togglePlay();
$('#btnFocus').onclick = () => view.focus();
document.querySelectorAll('#modes button').forEach((b) => { b.onclick = () => goMode(b.dataset.mode); });
function goMode(m) {
  if ([...document.querySelectorAll('.sheet-backdrop')].some((x) => !x.classList.contains('hidden'))) return; // Assistent offen
  // Beim Überblenden will man die Masken auf den Projektoren sehen, nicht nur in der Vorschau.
  // Bisher musste dafür erst unter „Ausgabe“ „Masken anwenden“ eingeschaltet werden (Praxistest).
  if (m === 'blend' && S.mode !== 'blend' && !S.project.view.showMask) { S.project.view.showMask = true; markDirty(); }
  setMode(m);
}

// Dateien ins Fenster ziehen: Projekt öffnen, Modell laden, Videos hinzufügen. Ohne das würde der Browser die Datei anzeigen.
window.addEventListener('dragover', (e) => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
window.addEventListener('drop', async (e) => {
  if (e.defaultPrevented || ![...e.dataTransfer.types].includes('Files')) return;
  e.preventDefault();
  if ([...document.querySelectorAll('.sheet-backdrop')].some((x) => !x.classList.contains('hidden'))) return;
  dropFiles([...e.dataTransfer.files].map((f) => api.pathForFile?.(f) || f.path).filter(Boolean));
});
async function dropFiles(files) {
  const ext = (f) => f.split('.').pop().toLowerCase();
  const proj = files.find((f) => OPEN_EXTS.includes(ext(f))), obj = files.find((f) => ext(f) === 'obj');
  const vids = files.filter((f) => VIDEO_EXT.includes(ext(f)) || isImageFile(f));
  if (proj) return openProject(proj);
  if (obj && (await loadModelFromPath(obj))) markDirty();
  const shaders = files.filter((f) => SHADER_EXT.includes(ext(f)));
  if (vids.length) { addVideos(vids); goMode('output'); }
  if (shaders.length && (await patterns.addShaders(shaders))) goMode('output');
  if (!obj && !vids.length && !shaders.length) toast('Dieses Dateiformat kennt die App nicht.');
}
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

/** Tastenkürzel in der Schreibweise des Systems: mod+Z -> ⌘Z bzw. Strg+Z. */
function keyText(k) {
  const mac = api.platform === 'darwin';
  return k.split('+').map((x) => (x === 'mod' ? (mac ? '⌘' : tr('Strg')) : x === 'shift' ? '⇧' : tr(x))).join(mac ? '' : '+');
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
      tip.replaceChildren(t.dataset.tip, ...(t.dataset.key ? [el('kbd', {}, keyText(t.dataset.key))] : []));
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
  toggleOutputs: () => toggleOutputs(),
  togglePlay: () => togglePlay(),
  toggleBlack: () => toggleBlackout(),
  ...Object.fromEntries(['setup', 'calibrate', 'blend', 'output'].map((m) => [`mode:${m}`, () => goMode(m)])),
  onboarding: () => showOnboarding(0),
})[cmd]?.());

// Sprache wechseln: statisches HTML neu übersetzen, alles Dynamische neu aufbauen
function applyLang(l) {
  setLang(l);
  document.documentElement.lang = getLang();
  translateDom(document.body);
  labelPreviewBig();
  if (!$('#helpMenu').classList.contains('hidden')) { $('#helpMenu').classList.add('hidden'); toggleHelp(); }
  if (!$('#onboarding').classList.contains('hidden')) renderOnboarding();
  stills.render();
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
      restored = !!S.model || !!S.project.model.path; // fehlt nur die Modelldatei, bleibt das Projekt erhalten
      if (S.model) toast('Letzte Sitzung wiederhergestellt');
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
  window.__app = { S, tuning, lights, stills, camcal, view, refresh, assignDisplay, setVideo, addVideos, patterns, jumpTo, audio, setPlay, clock, toggleBlackout, scheduleSolve, solvesPending, selectPoint, selectProjector, computeBlend, preview, undoDepth: () => undoStack.length, undo, redo, removeProjector, dropFiles, goMode, toggleOutputs, setDisplayGuard, setMode, showOnboarding, closeOnboarding, setClusterRole, ready: true };
})();
