// Assistent „Mit Kamera kalibrieren“: pro Projektor. Start sind immer die (groben) Punkte von Hand
// dieses Projektors, mindestens 4; danach werden Projektor und Kamera gemeinsam gelöst. Testmuster
// (Gray-Code), Schärfe- und Bewegungsprüfung, mehrere Standorte. Dazu der Gesamtausgleich aller
// kalibrierten Projektoren, das Nachmessen der Überlappungen (Feinkorrektur, core/overlap.js) und der
// Tagesabgleich gegen eine Referenz (core/daily.js).
// Rechnung: shared/graycode.js (Muster, Dekodierung, Schärfe) und core/autocal.js (3D, Solver).
import { patternPlan, GrayDecoder, filterCells, thinCells, focusMeasure, estimateSettle, cameraMoved, mergeSharpness, SHARP_LIMIT } from '../shared/graycode.js';
import { stepEdge, fastTiming, captureFast, stepSettled, stepDroop, exposureChange } from '../shared/fastcapture.js';
import { lightCells, patternGroups, GroupDecoder } from '../shared/multicap.js';
import { Camera, listCameras, findCamera } from './camera.js';
import { PhoneLink, PHONE_ID } from './phoneCamera.js';
import { projectPoint } from '../core/solver.js';
import { dropFromRef } from '../core/daily.js';
import { suggestImageMode, IMAGE_MODES } from '../core/lenses.js';
import { Coverage3D } from './coverage3d.js';

const SHIFT = 3; // feinste Streifen 8 Projektorpixel; zu feine werden je nach Kameraabstand weggelassen
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// „Schnell messen“ (Rechner-Einstellung, Standard an)
const FAST_KEY = 'kalib.fastMeasure';
export function fastEnabled() { try { return localStorage.getItem(FAST_KEY) !== '0'; } catch { return true; } }
// '0' aus, '1' an (Rückfall auf die normale Messung je Projektor), '2' immer (nie normal nachmessen)
const fastMode = () => { try { return localStorage.getItem(FAST_KEY) ?? '1'; } catch { return '1'; } };
export const fastAlways = () => fastMode() === '2';
function setFastMode(v) { try { localStorage.setItem(FAST_KEY, v); } catch { /* egal */ } }
// Beim Ausgleich: Projektoren, von denen die Kamera weniger als diesen Anteil ihres Bilds sieht (weit weg,
// am Rand), halten die Messung nicht auf. Ihre Schärfe lässt sich aus so wenig Fläche nicht sicher beurteilen.
const WEAK = 0.03;
// „Kamera-Automatik aus“ (Rechner-Einstellung, Standard aus): Kamera mit fest eingestellter Belichtung,
// Fokus und Weißabgleich, z. B. Spiegelreflex. Dann entfällt das Einstellen der Kamera, die Verzögerung
// wird nur so lange gemessen, bis das Bild steht, und die feinen Streifenmuster laufen ohne Umkehrung.
const STEADY_KEY = 'kalib.steadyCamera';
export function steadyEnabled() { try { return localStorage.getItem(STEADY_KEY) === '1'; } catch { return false; } }
function setSteadyEnabled(on) { try { localStorage.setItem(STEADY_KEY, on ? '1' : '0'); } catch { /* egal */ } }
// Gesamtausgleich: Projektoren nacheinander (Standard, wie bisher) oder gleichzeitig messen, und ob aus denselben
// Aufnahmen auch die Überlappungen nachgemessen werden (ohne eigene Wahl: bei „Gleichzeitig“ ja). Rechner-Einstellungen.
const ALL_KEY = 'kalib.allAtOnce', OV_KEY = 'kalib.withOverlap';
const stored = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const store = (k, on) => { try { localStorage.setItem(k, on ? '1' : '0'); } catch { /* egal */ } };
export const allAtOnce = () => stored(ALL_KEY) === '1';
export const withOverlap = () => (stored(OV_KEY) ?? stored(ALL_KEY)) === '1';

export function createCamcal(h) {
  const { el, ic, tr, nf, api, S, active, displayName, lensFor, markDirty, refresh, toast, scheduleSolve, toggleOutputs } = h;
  const worker = new Worker(new URL('./camcalWorker.js', import.meta.url), { type: 'module' });
  let seq = 0, meshKey = null;
  const pending = new Map();
  worker.onmessage = (e) => { const p = pending.get(e.data.id); if (e.data.step) return p?.onStep?.(e.data.step); pending.delete(e.data.id); e.data.ok ? p?.resolve(e.data.result) : p?.reject(new Error(e.data.error)); };
  const run = (msg, onStep) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject, onStep }); worker.postMessage({ ...msg, id }); });

  const W = {
    step: 'setup', targetId: null, cameras: [], cameraId: '', cameraLabel: '', cameraIndex: 0, cam: null, source: null, lost: false,
    busy: false, message: '', progress: null, level: 255, settle: 250, live: false, best: 0, focusNow: 0,
    sessions: [], result: null, blur: null, controls: {}, locked: null, abort: false,
    timing: null, fastOff: false, fastFails: 0, steadyOff: false, lastMode: null, computing: false,
    stage: 'prepare', rounds: null, compute: null, comp: null,
  };
  // Abbrechen muss immer sofort wirken, auch wenn die Kamera gerade nicht antwortet: jeder Schritt der
  // Messung läuft gegen dieses Versprechen, das „Abbrechen“ sofort verwirft.
  let aborted = null, abortNow = () => {};
  function startRun() {
    W.abort = false; W.fastOff = false; W.fastFails = 0; W.steadyOff = false; W.timing = null; W.lastMode = null;
    W.stage = 'prepare'; W.rounds = null; W.compute = null; W.comp = null;
    aborted = new Promise((_, reject) => { abortNow = () => reject(new Error('abort')); });
    aborted.catch(() => {});
  }
  function cancel() { W.abort = true; abortNow(); W.blur?.resolve('cancel'); }
  /** p, außer es wird abgebrochen. */
  const g = (p) => (W.abort ? Promise.reject(new Error('abort')) : aborted ? Promise.race([p, aborted]) : p);
  const pause = (ms) => g(wait(ms));
  const grab = (n) => g(W.source.grab(n));
  const frame = (small) => g(W.source.frame(small));
  // Simulation ohne Bildtakt: nichts abwarten. Eine Simulation mit Bildtakt (tick) verhält sich wie eine Kamera.
  const quick = () => W.simulated && !W.source?.tick;
  const root = () => document.getElementById('camSheet');
  const target = () => S.project.projectors.find((p) => p.id === W.targetId);
  // Startwert: die Lösung aus den Punkten von Hand (ab 4 Punkten)
  const hasStart = () => !!target()?.solution;

  // ------------------------------------------------------------ Muster auf den Projektoren
  let pseq = 0;
  const shown = new Map();
  function onShown(msg) {
    const w = shown.get(msg.seq);
    if (!w) return;
    for (const id of msg.mine || []) w.missing.delete(id);
    if (!w.missing.size) { shown.delete(msg.seq); w.resolve(true); }
  }
  function show(projectors, frame) {
    const s = ++pseq;
    const pattern = { projectors, frame, shift: SHIFT, level: W.level, seq: s };
    if (W.source) W.source.pattern = pattern; // Simulation: weiß, was gerade zu sehen ist
    api.broadcast({ type: 'pattern', pattern });
    if (!projectors.length) return Promise.resolve(true);
    return new Promise((resolve) => {
      shown.set(s, { missing: new Set(projectors), resolve });
      setTimeout(() => {
        const w = shown.get(s);
        if (!w) return;
        shown.delete(s);
        resolve(false);
        W.missingOut = [...w.missing];
      }, 2000);
    });
  }
  async function showOrFail(projectors, frame) {
    if (await show(projectors, frame)) return;
    const names = (W.missingOut || projectors).map((id) => displayName(S.project.projectors.find((p) => p.id === id))).join(', ');
    throw new Error(tr(`${names} wird gerade nicht ausgegeben. Ausgänge öffnen und Zuordnung unter „Einrichten“ prüfen.`));
  }
  function clearPattern() {
    if (W.source) W.source.pattern = null;
    api.broadcast({ type: 'pattern', pattern: null });
  }

  // ------------------------------------------------------------ Kamera
  // Handy als Kamera (WLAN, per QR-Code). Kommt sein Bild, wird es wie eine angesteckte Kamera geöffnet.
  const phone = new PhoneLink(api);
  const usingPhone = () => W.cameraId === PHONE_ID;
  phone.onstream = () => { if (usingPhone() && sheetOpen() && !W.busy) openCamera(PHONE_ID).then(() => { if (W.cam) showAim(); }); };
  phone.onlost = () => { if (W.cam?.remote) cameraLost(); };
  phone.onchange = () => { if (usingPhone() && sheetOpen() && !W.busy && !W.cam) render(); };
  async function openPhone(address) {
    W.cam?.close(); W.cam = null; W.source = null;
    try { await phone.start(address); W.message = ''; } catch (e) { W.message = tr(e.message); render(); return; }
    if (!phone.connected) { W.controls = {}; render(); return; }
    W.cam = await new Camera().openStream(phone.stream, phone.remote(), PHONE_ID);
    W.source = W.cam;
    W.cameraLabel = W.cam.label; W.cameraIndex = 0;
    W.lost = false;
    const cam = W.cam;
    cam.onended = () => { if (W.cam === cam) cameraLost(); };
    W.controls = W.cam.controls();
    W.locked = null;
    await W.cam.auto();
    W.message = '';
    render();
  }

  async function openCamera(id = W.cameraId) {
    if (W.simulated) return;
    if (id === PHONE_ID) return openPhone();
    try {
      W.cam?.close();
      W.cam = await new Camera().open(id);
      W.source = W.cam;
      W.cameraId = W.cam.deviceId || id;
      W.cameras = await listCameras(); // Namen sind erst nach der Freigabe sichtbar
      W.cameraLabel = W.cam.label || '';
      W.cameraIndex = Math.max(0, W.cameras.filter((c) => c.label === W.cameraLabel).findIndex((c) => c.deviceId === W.cameraId));
      W.lost = false;
      const cam = W.cam;
      cam.onended = () => { if (W.cam === cam) cameraLost(); };
      W.controls = W.cam.controls();
      W.locked = null;
      await W.cam.auto();
      W.message = '';
    } catch (e) {
      W.source = null;
      W.message = e.name === 'NotAllowedError' ? tr('Kein Zugriff auf die Kamera. In den Systemeinstellungen unter Datenschutz erlauben.') : tr(`Kamera: ${e.message}`);
    }
    render();
  }
  // ------------------------------------------------------------ Kamera ab- und wieder angesteckt
  // Die gewählte Kamera wird beim Wiederanstecken automatisch neu verbunden (auch wenn sie dabei eine neue
  // Geräte-ID bekommt), ohne dass man erst eine andere wählen muss. Gemerkt werden ID und Name.
  const sheetOpen = () => !root()?.classList.contains('hidden');
  const camAlive = () => !!W.cam?.alive();
  let retryTimer = 0, reconnecting = false;
  function cameraLost() {
    if (W.simulated || !sheetOpen()) return;
    W.lost = true;
    if (!W.busy) { W.message = tr('Kamera getrennt. Sie verbindet sich nach dem Anstecken von selbst.'); render(); }
    // devicechange kommt nicht auf jedem System zuverlässig: zusätzlich alle 1,5 s nachsehen
    clearTimeout(retryTimer);
    retryTimer = setTimeout(reconnect, 1500);
  }
  async function reconnect() {
    clearTimeout(retryTimer);
    if (W.simulated || !sheetOpen() || reconnecting) return;
    if (usingPhone()) { // das Handy verbindet sich selbst neu, dann kommt phone.onstream
      if (W.lost && !W.busy) { W.message = tr('Verbindung zum Handy unterbrochen. Seite dort offen und Display an lassen.'); render(); }
      return;
    }
    const list = await listCameras();
    if (!sheetOpen()) return;
    if (camAlive() && !W.lost) { if (list.length !== W.cameras.length || list.some((c, i) => c.deviceId !== W.cameras[i]?.deviceId)) { W.cameras = list; render(); } return; }
    if (W.busy) { retryTimer = setTimeout(reconnect, 1500); return; } // laufende Messung bricht selbst ab, danach weiter
    const hit = findCamera(list, { id: W.cameraId, label: W.cameraLabel, index: W.cameraIndex });
    if (!hit) { W.cameras = list; W.lost = true; render(); retryTimer = setTimeout(reconnect, 1500); return; }
    reconnecting = true;
    try { await openCamera(hit.deviceId); } finally { reconnecting = false; }
    if (!sheetOpen()) return;
    if (camAlive()) { toast?.(tr('Kamera wieder verbunden.')); showAim(); } else cameraLost(); // gefunden, aber noch nicht bereit
  }
  navigator.mediaDevices?.addEventListener?.('devicechange', () => { reconnect(); });
  /** Kameraliste fürs Auswahlfeld; eine gerade getrennte Kamera bleibt als „(getrennt)“ darin stehen. */
  function cameraOptions() {
    const list = W.cameras.length ? [...W.cameras] : [{ deviceId: '', label: 'Standardkamera' }];
    if (phone.available) list.push({ deviceId: PHONE_ID, label: tr('Handy oder iPhone (WLAN)') });
    if (W.lost && W.cameraId && !list.some((c) => c.deviceId === W.cameraId)) list.unshift({ deviceId: W.cameraId, label: `${W.cameraLabel || tr('Kamera')} (${tr('getrennt')})` });
    return list.map((c) => el('option', { value: c.deviceId, selected: c.deviceId === W.cameraId }, c.label || 'Kamera'));
  }
  function chooseCamera(id) {
    if (id !== PHONE_ID) phone.stop();
    W.cameraId = id; W.cameraLabel = W.cameras.find((c) => c.deviceId === id)?.label || ''; W.cameraIndex = 0;
    openCamera(id).then(showAim);
  }

  /** Für Tests: simulierte Kamera statt echter. */
  function useSource(src) { W.simulated = true; W.source = src; W.controls = src.controls?.() || {}; render(); }

  // Live-Vorschau mit Schärfeanzeige (Schritt „Ausrichten“ und bei Unschärfe)
  async function liveLoop() {
    if (W.live) return;
    W.live = true;
    while (W.live && W.source && !root().classList.contains('hidden')) {
      let f;
      try { f = await W.source.frame(true); } catch (e) {
        if (!W.simulated && W.source === W.cam && !camAlive()) cameraLost();
        else if (!W.busy) { W.message = tr(e.message); render(); }
        break;
      }
      const v = focusMeasure(f.data, f.w, f.h);
      W.focusNow = v; W.best = Math.max(W.best * 0.999, v);
      const cv = document.getElementById('camPreview');
      if (cv && !W.source.video) {
        if (cv.width !== f.w) { cv.width = f.w; cv.height = f.h; }
        const g = cv.getContext('2d'), img = g.createImageData(f.w, f.h);
        for (let i = 0, j = 0; j < f.data.length; i += 4, j++) { img.data[i] = img.data[i + 1] = img.data[i + 2] = f.data[j]; img.data[i + 3] = 255; }
        g.putImageData(img, 0, 0);
      }
      const bar = document.getElementById('camFocus');
      if (bar) {
        const rel = W.best ? v / W.best : 0;
        bar.firstChild.style.clipPath = `inset(0 ${(100 - Math.min(1, rel) * 100).toFixed(1)}% 0 0)`;
        bar.dataset.state = rel > 0.93 ? 'ok' : rel > 0.75 ? 'mid' : 'low';
      }
      if (W.source.video) await wait(60); // echte Kamera: Vorschau läuft im Video-Element, Schärfe ~15×/s reicht
    }
    W.live = false;
  }
  const stopLive = () => { W.live = false; };

  // ------------------------------------------------------------ Ablauf
  // Gesamtausgleich: alle kalibrierten Projektoren, je Standort alle, die die Kamera sieht
  const calibrated = () => S.project.projectors.filter((p) => p.solution && p.enabled !== false);
  async function openGlobal() { await open(null, true); }
  /** Überlappungen nachmessen: wie der Gesamtausgleich alle Projektoren je Standort, Ergebnis ist die Feinkorrektur. */
  async function openOverlap() { await open(null, true, true); }

  /** Tagesabgleich: 'ref' nimmt die Referenz auf, 'check' misst dagegen. Ergebnis ist die Tageskorrektur (warp.day). */
  async function openDay(kind) { await open(null, true, false, kind); }

  async function open(projectorId, global = false, overlap = false, day = null) {
    W.global = global;
    W.day = day;
    W.refSite = null;
    W.overlap = overlap;
    W.targetId = global ? null : projectorId || active().id;
    Object.assign(W, { step: 'setup', sessions: [], result: null, keepManual: false, blur: null, message: '', busy: false, progress: null, level: 255, groups: null });
    W.start = null;
    if (room3d) room3d.posed = false; // 3D-Ergebnis startet mit dem aktuellen Blick der Hauptansicht
    root().classList.remove('hidden');
    h.setPlay?.('pause');
    if (!W.simulated) {
      W.cameras = await listCameras();
      // zuletzt gewählte Kamera wiederfinden, auch wenn sie nach dem Neuanstecken eine neue ID hat
      const again = findCamera(W.cameras, { id: W.cameraId, label: W.cameraLabel, index: W.cameraIndex });
      if (!usingPhone()) W.cameraId = again?.deviceId || W.cameras.find((c) => /streamcam|logitech|usb/i.test(c.label))?.deviceId || '';
      await openCamera();
    } else render();
    showAim();
  }
  async function showAim() {
    // Fokusbild auf den gemessenen Projektoren: so lässt sich die Kamera ausrichten und scharfstellen
    const ids = W.global ? calibrated().map((p) => p.id) : [W.targetId];
    await show(ids, { kind: 'focus' });
    W.best = 0;
    liveLoop();
  }
  function close() {
    stopLive();
    cancel();
    computed();
    clearPattern();
    clearTimeout(retryTimer);
    if (!W.simulated) { W.cam?.close(); W.cam = null; W.source = null; W.lost = false; phone.stop(); }
    root().classList.add('hidden');
  }

  async function ensureMesh() {
    const g = S.model?.geometry;
    if (!g) throw new Error(tr('Erst ein 3D-Modell laden.'));
    const key = `${S.project.model.path}|${g.attributes.position.count}`;
    if (meshKey === key) return;
    await run({ kind: 'mesh', positions: g.attributes.position.array, index: g.index?.array || null });
    meshKey = key;
  }

  /** Belichtung festlegen (Weiß darf nicht übersteuern) und Verzögerung Projektor → Kamera messen. */
  async function prepare(ids, onWhite = null) {
    const src = W.source;
    W.stage = 'prepare';
    W.progress = { text: tr('Belichtung wird eingestellt …'), value: 0 }; render();
    // Kamera-Automatik aus: die Kamera ist fest eingestellt, nichts an ihr ändern und nichts einregeln lassen
    const steady = useSteady();
    W.prepIds = ids;
    W.locked = null;
    if (!steady) {
      await g(src.auto?.());
      await g(showOrFail(ids, { kind: 'white' }));
      await pause(quick() ? 0 : 1500);
      W.locked = (await g(src.lock?.())) || null;
    }
    // Kamera ohne feste Belichtung (häufig unter macOS): sie regelt selbst nach, die Messung geht trotzdem,
    // weil jedes Streifenmuster gegen sein Gegenbild verglichen wird. Projektorhelligkeit regelt das Übersteuern.
    const fixed = !!W.locked?.exposure;
    if (!fixed && !steady && !W.simulated) W.message = tr('Belichtung bleibt automatisch. Raum möglichst dunkel halten.');
    // Weiß darf nicht übersteuern: je Projektor einzeln prüfen (Überlappungen wären sonst doppelt hell)
    W.progress = { text: tr('Helligkeit wird geprüft …'), value: 0 }; render();
    await g(showOrFail(ids, { kind: 'black' })); await pause(quick() ? 0 : 400);
    const b = await grab(1);
    for (let k = 0; k < 6; k++) {
      let worst = 0;
      for (const id of ids) {
        await g(showOrFail([id], { kind: 'white' })); await pause(quick() ? 0 : 400);
        const w = await grab(1);
        let lit = 0, sat = 0;
        for (let i = 0; i < w.length; i += 7) if (w[i] - b[i] > 12) { lit++; if (w[i] >= 250) sat++; }
        if (lit) worst = Math.max(worst, sat / lit);
        onWhite?.(id, w, b); // Kennung für „Gleichzeitig“: wo dieser Projektor im Kamerabild auftrifft
      }
      if (worst < 0.02) break;
      if (!(fixed && (await g(src.darker?.(0.6))))) W.level = Math.max(110, Math.round(W.level * 0.75)); // sonst Projektor dunkler
    }
    // Verzögerung: Schwarz → Weiß, bis die Kamera es sieht
    W.progress = { text: tr('Verzögerung wird gemessen …'), value: 0 }; render();
    await g(showOrFail(ids, { kind: 'black' })); await pause(quick() ? 0 : 400);
    const mean = (f) => { let s = 0; for (let i = 0; i < f.data.length; i += 3) s += f.data[i]; return s / (f.data.length / 3); };
    /** Nach dem Umschalten auf kind ms lang Bilder aufnehmen: [[t ab Bestätigung, Helligkeit]] und Ankunftszeiten. */
    const step = async (kind, ms) => {
      const before = mean(await frame(true));
      await g(showOrFail(ids, { kind }));
      const t0 = performance.now(), samples = [], times = [];
      while (performance.now() - t0 < ms) {
        const f = await frame(true);
        const t = f.t ?? performance.now();
        samples.push([t - t0, mean(f)]); times.push(t);
        if (steady && stepSettled(before, samples)) break; // feste Kamera: Sprung ist da und steht
      }
      return { before, samples, times };
    };
    const rise = await step('white', quick() ? 50 : 1500);
    // Regelt die Kamera trotz Haken sichtbar nach (Weiß fällt nach dem Sprung wieder ab)? Dann wie gewohnt.
    if (steady && !quick() && stepDroop(rise.before, rise.samples) > 0.08) { steadyFailed(); return prepare(ids, onWhite); }
    W.settle = quick() ? 0 : estimateSettle(rise.before, rise.samples);
    // Für „Schnell messen“ auch den Sprung nach Schwarz: beide Übergänge müssen in den Takt passen
    W.timing = null;
    if (fastEnabled() && !quick() && W.source.tick && !W.source.remote) {
      const fall = await step('black', 1000);
      if (W.abort) throw new Error('abort');
      W.timing = fastTiming([stepEdge(rise.before, rise.samples), stepEdge(fall.before, fall.samples)], [...rise.times, ...fall.times]);
    }
  }

  /** Musterfolge und Dekoder: ein Projektor, oder mehrere gleichzeitig (job aus measureGlobal). */
  const jobOf = (p, job, single = false) => {
    const plan = job ? job.plan(single) : patternPlan(p.resolution[0], p.resolution[1], SHIFT, { single });
    return { ids: job?.ids || [p.id], name: job?.name || displayName(p), plan, dec: job ? job.decoder(single) : new GrayDecoder(W.source.width, W.source.height, plan) };
  };
  /** Fortschritt beim Messen: der Balken läuft über alle Durchgänge, nicht für jeden Projektor von vorn. */
  function patternProgress(label, i, n) {
    const k = Math.max(0, W.rounds?.findIndex((x) => x.state === 'active') ?? 0), all = W.rounds?.length || 1;
    W.stage = 'measure';
    W.progress = { text: tr(`${label}: Muster ${Math.min(i + 1, n)} von ${n}`), value: (k + Math.min(1, i / n)) / all };
    updateProgress();
  }
  /** Musterfolge aufnehmen und dekodieren. */
  async function capture(p, label, job = null) {
    const src = W.source;
    const { ids, name, plan, dec } = jobOf(p, job);
    let white0 = null;
    for (let i = 0; i < plan.frames.length; i++) {
      if (W.abort) throw new Error('abort');
      const f = plan.frames[i];
      patternProgress(label, i, plan.frames.length);
      await g(showOrFail(ids, f));
      await pause(W.settle);
      const img = await grab(quick() ? 1 : 2);
      if (f.kind === 'white') white0 = img;
      dec.add(f, img);
      if (f.kind === 'black' && dec.litFraction < 0.002) throw Object.assign(new Error(tr(`Kein Licht von ${name} zu sehen. Zeigt er Streifen, die Kamera darauf richten. Sonst Zuordnung unter „Einrichten“ prüfen.`)), { noLight: true });
    }
    // Bewegt? Weiß am Ende mit Weiß am Anfang vergleichen
    await g(showOrFail(ids, { kind: 'white' })); await pause(W.settle);
    const white1 = await grab(quick() ? 1 : 2);
    return { dec, moved: cameraMoved(white0, white1, dec.black, src.width, src.height), white: white0 };
  }

  /** Schnelle Messung (Muster im Kameratakt, shared/fastcapture.js). null: nicht sicher, normal messen. */
  async function captureQuick(p, label, single = false, job = null) {
    const src = W.source;
    const { ids, plan, dec } = jobOf(p, job, single);
    const frames = [...plan.frames, { kind: 'white' }]; // am Ende noch einmal Weiß: Bewegungsprüfung
    let white0 = null, white1 = null;
    const n = plan.frames.length;
    // Feste Kamera: ein sauberes Bild je Muster genügt (kein Nachregeln, das sich ausmitteln müsste)
    const less = single && W.timing.frames >= 2 ? 1 : 0;
    const timing = less ? { ...W.timing, frames: W.timing.frames - less, gap: W.timing.gap - Math.round(W.timing.fi) } : W.timing;
    const r = await captureFast(frames, timing, {
      show: (f) => g(showOrFail(ids, f)),
      tick: () => g(src.tick()),
      read: () => src.read().data,
      now: () => performance.now(),
      wait: (ms) => wait(ms),
      aborted: () => W.abort,
      onProgress: (i) => patternProgress(label, i, n),
      onImage: (i, img) => {
        if (i === n) { white1 = img; return; }
        if (i === 0) white0 = img;
        dec.add(frames[i], img);
        if (i === 1 && dec.litFraction < 0.002) throw Object.assign(new Error('fast: kein Licht'), { fastFail: true });
      },
    }, { minFrames: single ? 1 : 2 }).catch((e) => { if (e.fastFail) return { ok: false, reason: 'light' }; throw e; });
    if (!r.ok) return null;
    // Ohne Umkehrungen muss die Belichtung über die ganze Folge gleich geblieben sein
    if (single && exposureChange(white0, white1, dec.black) > 0.04) return null;
    return { dec, moved: cameraMoved(white0, white1, dec.black, src.width, src.height), white: white0 };
  }
  // Handy: immer Einzelbilder in voller Qualität (der Videostrom ist komprimiert), daher nicht im Kameratakt
  const useQuick = () => !!W.timing && !W.fastOff && fastEnabled() && !!W.source?.tick && !W.source?.remote;
  // Kamera-Automatik aus: nur zusammen mit der Messung im Kameratakt
  const useSteady = () => steadyEnabled() && !W.steadyOff && fastEnabled() && !W.fastOff && !quick() && !!W.source?.tick && !W.source?.remote;
  function steadyFailed() {
    W.steadyOff = true;
    W.message = tr('Kamera regelt noch selbst nach. Es wird ohne „Kamera-Automatik aus“ gemessen.'); render();
  }
  /** Schnelle Messung war technisch nicht sicher: nur dieser Durchgang wird normal gemessen, der nächste
   * versucht es wieder schnell. Erst nach zwei Fehlschlägen in Folge bleibt es für diese Messung bei normal. */
  function quickFailed(name) {
    W.lastMode = 'fallback';
    if (++W.fastFails >= 2) { W.fastOff = true; W.message = tr('Schnell messen ist hier nicht sicher genug. Weiter mit normaler Messung.'); } else W.message = tr(`${name} wird normal gemessen, schnell war nicht sicher genug.`);
    render();
  }
  /** Schärfe-Urteil einer Aufnahme. Beim Ausgleich zählen nur Projektoren, von denen die Kamera genug sieht. */
  function verdict(c) {
    const a = c.dec.assess();
    c.assess = a;
    const parts = c.dec.parts ? c.dec.parts.map((x) => [x.dec, a.parts[x.id], x.id]) : [[c.dec, a, null]];
    let sharp = Infinity, worst = null;
    for (const [dec, pa, id] of parts) {
      if (W.global && dec.litFraction < WEAK) continue;
      if (pa.sharp < sharp) { sharp = pa.sharp; worst = id; }
    }
    return { ok: sharp >= SHARP_LIMIT, sharp, worst };
  }
  // ------------------------------------------------------------ Anzeige beim Rechnen
  // Die Muster sind durch, die Projektoren werden dunkel, der Balken läuft und die Sekunden zählen:
  // so ist zu sehen, dass gerechnet wird und nichts hängt.
  let compTimer = 0, compT0 = 0;
  /** Teile der Rechnung in ihrer Reihenfolge: [Kennung, Text]. */
  const COMP = [['single', 'Jeder Projektor einzeln'], ['site', 'Kamera-Standorte'], ['joint', 'Alle gemeinsam'], ['result', 'Ergebnis je Projektor'], ['overlap', 'Überlappungen']];
  const compShow = () => { W.progress = { text: tr(`${Math.round((performance.now() - compT0) / 1000)} s`), value: 1 }; updateProgress(); };
  function computing() {
    W.message = ''; W.computing = true; W.stage = 'compute'; W.comp = null;
    // nur der Gesamtausgleich rechnet in mehreren Teilen
    W.compute = W.global && !W.overlap && !W.day ? COMP.filter(([k]) => k !== 'overlap' || W.sessions.some((x) => x.dense)) : null;
    compT0 = performance.now();
    show([], { kind: 'black' });
    compShow();
    render();
    clearInterval(compTimer);
    compTimer = setInterval(compShow, 1000);
  }
  /** Woran der Gesamtausgleich gerade rechnet, mit Zähler je Projektor oder Standort. */
  function compStep({ kind, i, n }) {
    if (!W.computing) return;
    W.comp = { kind, i, n };
    updateProgress();
  }
  function computed() { clearInterval(compTimer); W.computing = false; }

  /** Aufnehmen mit Schärfe-, Bewegungs- und Plausibilitätsprüfung; greift bei Unschärfe selbst ein. */
  async function captureChecked(p, label, job = null) {
    let triedAf = false, repeats = 0, slower = false;
    const name = job?.name || displayName(p);
    // Schnell messen: nur übernehmen, wenn alles so gut ist wie bei der normalen Messung (Licht, ruhig, scharf).
    if (useQuick() && useSteady()) {
      // Feste Kamera: weniger Muster, ein Bild je Muster. Gleiche Prüfungen; sonst weiter mit der schnellen Messung.
      const c = await captureQuick(p, label, true, job);
      if (c && !c.moved && verdict(c).ok) { W.lastMode ||= 'steady'; return c; }
      // Ab hier wie ohne Schalter, auch für die folgenden Projektoren: Kamera einstellen lassen und die
      // Verzögerung in voller Länge neu messen (die Kurzmessung gilt nur für eine Kamera, die nicht regelt).
      steadyFailed();
      await prepare(W.prepIds);
    }
    // Eine Aufnahme: schnell, solange das gilt, sonst normal. null = bei „Immer“ an diesem Standort ausgelassen.
    // Auch nach der Schärfe-Hilfe wird so neu gemessen, also wieder schnell.
    let quickHere = true;
    const take = async () => {
      for (let tries = 0; quickHere && useQuick(); tries++) {
        const c = await captureQuick(p, label, false, job);
        if (c && !c.moved) {
          W.fastFails = 0;
          if (!W.lastMode || W.lastMode === 'steady') W.lastMode = 'fast';
          return c;
        }
        if (!fastAlways()) { quickHere = false; quickFailed(name); break; }
        // „Immer“: einmal wiederholen, dann diesen Durchgang auslassen (Ausgleich) oder mit Hinweis aufhören
        if (tries < 1) continue;
        if (W.global) return null;
        throw new Error(tr('Schnell messen war nicht sicher genug. Kamera fest aufstellen, Raum abdunkeln oder „Schnell messen“ auf „An“ stellen.'));
      }
      if (W.lastMode !== 'fallback') W.lastMode = 'normal';
      for (;;) {
        let c;
        try { c = await capture(p, label, job); } catch (e) {
          // Kein Licht gesehen: oft nur zu kurz gewartet (Controller, Kamera mit automatischer Belichtung).
          // Einmal mit langer Wartezeit wiederholen, erst dann aufgeben.
          if (!e.noLight || slower || quick()) throw e;
          slower = true;
          W.settle = Math.max(1200, W.settle * 2);
          continue;
        }
        if (c.moved && repeats++ < 1) { W.message = tr('Kamera oder Licht hat sich verändert. Messung wird wiederholt.'); render(); continue; }
        if (c.moved) throw new Error(tr('Kamera oder Licht verändert sich. Kamera fest aufstellen, Raum abdunkeln.'));
        return c;
      }
    };
    for (;;) {
      const c = await take();
      if (!c) return null;
      const v = verdict(c);
      if (v.ok) return c;
      // Unschärfe: erst die Kamera nachfokussieren lassen, dann neu messen
      if (!triedAf && W.controls.autofocus && !useSteady()) {
        triedAf = true;
        W.progress = { text: tr('Bild ist unscharf. Kamera stellt neu scharf …'), value: 0 }; updateProgress();
        await g(showOrFail(job?.ids || [p.id], { kind: 'focus' }));
        const fm = async () => { const f = await frame(true); return focusMeasure(f.data, f.w, f.h); };
        const before = await fm();
        await g(W.source.autofocus());
        const after = await fm();
        if (after > before * 1.1) continue; // Kamera war unscharf, jetzt neu messen
      }
      // Weiter unscharf: liegt am Projektor (oder Kamera ohne Fokus-Steuerung) → anhalten und anleiten
      const choice = await g(askBlur(v.worst ? S.project.projectors.find((x) => x.id === v.worst) : p, v, triedAf));
      if (choice === 'use') return c;
      if (choice === 'cancel') throw new Error('abort');
      triedAf = false;
    }
  }
  function askBlur(p, a, cameraTried) {
    return new Promise((resolve) => {
      W.blur = { projector: p, sharp: a.sharp, cameraTried, resolve: (v) => { W.blur = null; stopLive(); resolve(v); render(); } };
      render();
      show([p.id], { kind: 'focus' }).then(() => { W.best = 0; liveLoop(); });
    });
  }

  /** Welche Projektoren sieht die Kamera? Je Projektor Weiß gegen Schwarz. */
  async function visible(ids) {
    const src = W.source, out = [];
    await g(showOrFail(ids, { kind: 'black' })); await pause(quick() ? 0 : W.settle);
    const b = await grab(1);
    for (const id of ids) {
      if (W.abort) throw new Error('abort');
      await g(showOrFail([id], { kind: 'white' })); await pause(quick() ? 0 : W.settle);
      const w = await grab(1);
      let lit = 0, n = 0;
      for (let i = 0; i < w.length; i += 3) { n++; if (w[i] - b[i] > 20) lit++; }
      if (lit / n > 0.005) out.push(id);
    }
    return out;
  }

  async function measureGlobal() {
    stopLive();
    Object.assign(W, { busy: true, message: '', step: 'measure' });
    startRun();
    render();
    try {
      await ensureMesh();
      const image = W.day === 'ref' ? await g(aimImage()) : null;
      const all = calibrated().map((p) => p.id);
      // Gleichzeitig: die Kennung (je Projektor Weiß gegen Schwarz) fällt bei der Helligkeitsprüfung mit an
      const maps = W.day || (!W.overlap && allAtOnce()) ? {} : null;
      const dense = !W.overlap && !W.day && withOverlap() ? [] : null;
      W.groups = null;
      await prepare(all, maps && ((id, w, b) => { maps[id] = lightCells(w, b, W.source.width, W.source.height); }));
      W.progress = { text: tr('Sichtbare Projektoren werden gesucht …'), value: 0 }; updateProgress();
      const ids = maps ? all.filter((id) => maps[id]?.fraction > 0.005) : await visible(all);
      if (!ids.length) throw new Error(tr('Die Kamera sieht keinen kalibrierten Projektor. Kamera auf die Projektionsfläche richten.'));
      if (W.overlap && ids.length < 2) throw new Error(tr('Die Kamera sieht nur einen Projektor. Auf eine Überlappung richten.'));
      if (W.day && ids.length < 2) throw new Error(tr('Die Kamera sieht nur einen Projektor. Sie muss mindestens zwei sehen.'));
      const src = W.source, views = [], skipped = [];
      // Schärfeansicht: alle Projektoren des Standorts in einer Karte, darunter das hellste Weißbild je Pixel
      let sharp = 1, white = null;
      const smaps = [];
      // Durchgänge: nacheinander je Projektor einer; gleichzeitig alle zusammen, die sich im Kamerabild nicht berühren
      const rounds = maps ? patternGroups(ids, maps) : ids.map((id) => [id]);
      if (maps) W.groups = rounds;
      W.rounds = rounds.map((x) => ({ ids: x, state: 'open' }));
      render();
      for (const [k, round] of rounds.entries()) {
        W.rounds[k].state = 'active';
        const ps = round.map((id) => S.project.projectors.find((x) => x.id === id));
        let t, parts;
        if (ps.length === 1) {
          t = await captureChecked(ps[0], displayName(ps[0]));
          parts = t && [{ p: ps[0], dec: t.dec, assess: t.assess }];
        } else {
          const members = ps.map((p) => ({ id: p.id, W: p.resolution[0], H: p.resolution[1], map: maps[p.id] }));
          // gemeinsame Musterfolge: so viele Bits, wie der größte Projektor des Durchgangs braucht
          const plan = (single) => patternPlan(Math.max(...members.map((m) => m.W)), Math.max(...members.map((m) => m.H)), SHIFT, { single });
          const job = { ids: round, name: ps.map(displayName).join(', '), plan, decoder: (single) => new GroupDecoder(src.width, src.height, members, SHIFT, { single }) };
          t = await captureChecked(ps[0], tr(`Durchgang ${k + 1} von ${rounds.length}`), job);
          parts = t && t.dec.parts.map((x, i) => ({ p: ps[i], dec: x.dec, assess: t.assess.parts[x.id] }));
        }
        // „Schnell messen: Immer“ und hier nicht sicher: an diesem Standort ausgelassen
        W.rounds[k].state = t ? 'done' : 'skipped';
        if (!t) { skipped.push(...ps.map(displayName)); continue; }
        for (const { p, dec, assess } of parts) {
          // Überlappungen: alle Zellen (dicht), Gesamtausgleich: gleichmäßig ausgedünnt
          const cells = filterCells(dec.cells(assess.drop));
          views.push({ id: p.id, cells: W.overlap || W.day ? cells : thinCells(cells, p.resolution[0], p.resolution[1], 300) });
          dense?.push({ id: p.id, cells });
          sharp = Math.min(sharp, assess.sharp);
          smaps.push(dec.sharpnessMap(assess.probe));
        }
        if (!white) white = { data: t.white.slice(), w: src.width, h: src.height };
        else { const d = white.data, n = t.white; for (let i = 0; i < d.length; i++) if (n[i] > d[i]) d[i] = n[i]; }
      }
      if (!views.length || (W.overlap && skipped.length && views.length < 2)) throw new Error(tr('Schnell messen war nicht sicher genug. Kamera fest aufstellen, Raum abdunkeln oder „Schnell messen“ auf „An“ stellen.'));
      W.sessions.push({ views, dense, skipped, image, camW: src.width, camH: src.height, group: `${W.cameraId}|${src.width}x${src.height}`, sharp, map: mergeSharpness(smaps), white });
      computing();
      const before = W.result;
      await solve();
      if (!W.result?.ok) {
        const msg = W.result?.message;
        W.sessions.pop(); W.result = before;
        throw new Error(msg || tr('Keine Lösung gefunden.'));
      }
      W.step = 'result';
    } catch (e) {
      W.step = W.sessions.length && W.result?.ok && e.message === 'abort' ? 'result' : 'setup';
      if (e.message !== 'abort') W.message = tr(e.message);
      else W.message = '';
    }
    W.busy = false; W.progress = null; computed();
    if (!root().classList.contains('hidden')) { await show([], { kind: 'black' }); render(); if (W.step === 'setup') showAim(); }
  }

  async function measure() {
    if (W.global) return measureGlobal();
    const p = target();
    if (!hasStart()) { W.message = tr('Erst 4 grobe Punkte von Hand setzen.'); return render(); }
    stopLive();
    Object.assign(W, { busy: true, message: '', step: 'measure' });
    startRun();
    render();
    try {
      await ensureMesh();
      W.rounds = [{ ids: [p.id], state: 'open' }];
      await prepare([p.id]);
      const src = W.source;
      W.rounds[0].state = 'active';
      const t = await captureChecked(p, displayName(p));
      W.rounds[0].state = 'done';
      const cells = thinCells(filterCells(t.dec.cells(t.assess.drop)), p.resolution[0], p.resolution[1], 300);
      if (cells.length < 12) throw new Error(tr(`Die Kamera sieht zu wenig von ${displayName(p)}. Mehr darauf richten.`));
      // Projektor und Kamera werden gemeinsam gelöst, Startwert sind die Punkte von Hand.
      // Die Zellen bleiben roh, jeder weitere Standort rechnet alle zusammen neu.
      W.start ||= p.solution; // Startwert bleibt für alle Standorte derselbe
      W.sessions.push({ sharp: t.assess.sharp, map: t.dec.sharpnessMap(t.assess.probe), white: { data: t.white, w: src.width, h: src.height }, scale: t.assess.scale,
        cells, camW: src.width, camH: src.height, group: `${W.cameraId}|${src.width}x${src.height}` });
      computing();
      const before = W.result;
      await solve();
      if (!W.result?.ok) {
        const msg = W.result?.message;
        W.sessions.pop(); W.result = before;
        throw new Error(msg || tr('Keine Lösung gefunden.'));
      }
      W.step = 'result';
    } catch (e) {
      W.step = W.sessions.length && W.result?.ok && e.message === 'abort' ? 'result' : 'setup';
      if (e.message !== 'abort') W.message = tr(e.message);
      else W.message = '';
    }
    W.busy = false; W.progress = null; computed();
    if (!root().classList.contains('hidden')) { await show([], { kind: 'black' }); render(); if (W.step === 'setup') showAim(); }
  }

  /** Überlappungen aus dichten Zellen; solOf(p): Lösung, auf die sich die Korrektur bezieht. */
  const overlapRun = (sessions, solOf = (p) => p.solution, warpOf = (p) => p.warp || null) => run({ kind: 'overlap', opts: {
    projectors: calibrated().map((p) => ({ id: p.id, solution: solOf(p), width: p.resolution[0], height: p.resolution[1], visible: lensFor(p, S.project).visible, warp: warpOf(p) })),
    sessions,
  } });
  /** Neu kalibriert: Tageskorrektur und Referenz dieser Projektoren gelten für die alte Lage und entfallen. */
  function forgetDay(ps) {
    for (const p of ps) if (p.warp?.day) delete p.warp.day;
    const had = S.project.dayRef;
    S.project.dayRef = dropFromRef(had, ps.map((p) => p.id));
    return had !== S.project.dayRef ? ` · ${tr('Referenz für den Tagesabgleich neu aufnehmen')}` : '';
  }
  /** Kamerabild beim Ausrichten, klein, als Vorlage zum Aufstellen an den folgenden Tagen. */
  async function aimImage() {
    const f = await W.source.frame(true), k = Math.max(1, Math.ceil(f.w / 480));
    const c = document.createElement('canvas');
    c.width = Math.floor(f.w / k); c.height = Math.floor(f.h / k);
    const x2 = c.getContext('2d'), img = x2.createImageData(c.width, c.height);
    for (let y = 0, i = 0; y < c.height; y++) for (let x = 0; x < c.width; x++, i += 4) { img.data[i] = img.data[i + 1] = img.data[i + 2] = f.data[y * k * f.w + x * k]; img.data[i + 3] = 255; }
    x2.putImageData(img, 0, 0);
    return c.toDataURL('image/jpeg', 0.6);
  }
  /** Standorte des Gesamtausgleichs, bei denen die Überlappungen mitgemessen wurden. */
  const denseSessions = () => W.sessions.filter((s) => s.dense).map(({ dense, camW, camH }) => ({ views: dense, camW, camH }));
  /**
   * Schritt 1 des Gesamtausgleichs (jeder Projektor für sich) auf mehrere Prozessorkerne verteilt: je Kern ein
   * Hintergrund-Thread, der sich den nächsten Projektor holt. Die Threads leben nur für diese Rechnung.
   * null, wenn es nichts zu verteilen gibt oder etwas schiefgeht: dann rechnet der eine Thread alles wie bisher.
   */
  async function refineAll(projectors, sessions) {
    const n = Math.min(projectors.length, Math.max(1, (navigator.hardwareConcurrency || 2) - 1), 8);
    const geo = S.model?.geometry;
    if (n < 2 || !geo) return null;
    const mesh = { kind: 'mesh', positions: geo.attributes.position.array, index: geo.index?.array || null };
    const out = new Array(projectors.length), pool = [];
    let next = 0, done = 0;
    try {
      await g(Promise.all(Array.from({ length: n }, async () => {
        const w = new Worker(new URL('./camcalWorker.js', import.meta.url), { type: 'module' });
        pool.push(w);
        const call = (msg) => new Promise((resolve, reject) => {
          w.onmessage = (e) => (e.data.ok ? resolve(e.data.result) : reject(new Error(e.data.error)));
          w.onerror = (e) => reject(new Error(e.message));
          w.postMessage({ ...msg, id: 0 });
        });
        await call(mesh);
        while (next < projectors.length) {
          const i = next++, p = projectors[i];
          out[i] = await call({ kind: 'refine', p, sessions: sessions.map((s) => ({ ...s, views: s.views.filter((v) => v.id === p.id) })) });
          compStep({ kind: 'single', i: ++done, n: projectors.length });
        }
      })));
      return out;
    } catch (e) {
      if (W.abort) throw e;
      return null;
    } finally { for (const w of pool) w.terminate(); }
  }

  async function solve() {
    if (W.day) {
      W.result = await run({ kind: W.day === 'ref' ? 'dayRef' : 'day', opts: {
        projectors: calibrated().map((p) => ({ id: p.id, solution: p.solution, width: p.resolution[0], height: p.resolution[1], warp: p.warp || null })),
        sessions: W.sessions.map(({ views, camW, camH, image }) => ({ views, camW, camH, image })),
        ref: W.day === 'ref' ? null : { sites: S.project.dayRef.sites.map(({ image, ...s }) => s) },
      } });
      return;
    }
    if (W.overlap) {
      W.result = await overlapRun(W.sessions.map(({ views, camW, camH }) => ({ views, camW, camH })));
      return;
    }
    if (W.global) {
      W.start ||= Object.fromEntries(calibrated().map((p) => [p.id, p.solution])); // Startwerte bleiben für alle Standorte gleich
      const projectors = calibrated().filter((p) => W.start[p.id]).map((p) => ({ id: p.id, start: W.start[p.id], manual: p.points, width: p.resolution[0], height: p.resolution[1], lens: lensFor(p, S.project), mountMode: p.mountMode }));
      const sessions = W.sessions.map(({ views, camW, camH, group }) => ({ views, camW, camH, group }));
      const refined = await refineAll(projectors, sessions);
      W.cores = refined ? 'multi' : 'single'; // für den Test
      W.result = await run({ kind: 'global', opts: refined ? { projectors: refined, sessions, refine: false } : { projectors, sessions } }, compStep);
      // Überlappungen mitmessen: dieselben Aufnahmen, bezogen auf die ausgeglichenen Lösungen (Vorschau fürs
      // Ergebnis; beim Übernehmen wird mit den endgültigen Lösungen noch einmal gerechnet)
      const ds = denseSessions(), res = W.result;
      if (res?.ok && ds.length) compStep({ kind: 'overlap' });
      if (res?.ok && ds.length) res.overlap = await overlapRun(ds, (p) => (res.results[p.id]?.ok ? res.results[p.id].solution : p.solution),
        (p) => (res.results[p.id]?.ok && p.warp ? { ...p.warp, day: null } : p.warp || null)).catch((e) => ({ ok: false, message: e.message }));
      return;
    }
    const p = target();
    W.result = await run({ kind: 'self', opts: {
      start: W.start, sessions: W.sessions.map(({ cells, camW, camH, group }) => ({ cells, camW, camH, group })),
      manual: p.points, width: p.resolution[0], height: p.resolution[1], lens: lensFor(p, S.project), mountMode: p.mountMode,
    } });
  }

  /** Weiterer Kamera-Standort: Kamera umstellen, neu messen; alle Standorte werden zusammen gelöst. */
  function another() {
    W.step = 'setup';
    render();
    showAim();
  }

  /**
   * Punkte von Hand, die nicht zur Kamera-Lösung passen, abwählen (sie würden sie nur verziehen). Die übrigen
   * bleiben als Kontrolle, gelten aber als grobe Startpunkte: voll gewichtet verschöben auch sie die Lösung
   * um 1–2 px, und die Überlappungen passten nach dem Übernehmen nicht mehr.
   */
  function dropMisfits(p, sol) {
    let off = 0;
    if (W.keepManual) { for (const x of p.points) delete x.coarse; return 0; } // genau gesetzt: ziehen die Lösung an den echten Raum
    const lim = Math.max(4, 3 * sol.rms);
    for (const x of p.points) {
      if (!x.enabled || !x.world || !x.image) continue;
      const q = projectPoint(sol, x.world);
      if (!(q.z > 0) || Math.hypot(q.u - x.image[0], q.v - x.image[1]) > lim) { x.enabled = false; off++; } else x.coarse = true;
    }
    return off;
  }
  /**
   * Kontrolle am Raum: Abweichung der Punkte von Hand von der Kamera-Lösung (Projektorpixel). Die Kamera-Punkte
   * selbst passen immer gut zur Lösung, aus der sie entstanden sind; nur Punkte von Hand sagen, ob das Bild sitzt.
   */
  function handCheck(p, sol) {
    let se = 0, n = 0, off = 0;
    const lim = Math.max(4, 3 * sol.rms);
    for (const x of p.points) {
      if (!x.enabled || !x.world || !x.image) continue;
      const q = projectPoint(sol, x.world), e = q.z > 0 ? Math.hypot(q.u - x.image[0], q.v - x.image[1]) : 999;
      se += e * e; n++;
      if (e > lim) off++;
    }
    return n ? { rms: Math.sqrt(se / n), count: n, off } : null;
  }
  const HAND_TIP = 'Abweichung der Kamera-Lösung an den Punkten von Hand. Nur sie zeigen, ob das Bild im Raum sitzt. Grob gesetzte Punkte weichen immer etwas ab.';
  /** Schalter, sobald es aktive Punkte von Hand gibt. */
  function keepRow() {
    return el('div', { class: 'r sw' }, el('div', { class: 'lbl' }, el('span', {}, 'Punkte von Hand behalten'),
      h.infoBtn('Aus: Unpassende Punkte werden abgewählt, die übrigen dienen nur zur Kontrolle, richtig bei grob gesetzten. Ein: Alle bleiben und zählen stärker als die Kamera, richtig bei genau gesetzten.')),
      el('div', { class: 'ctl' }, el('input', { type: 'checkbox', class: 'switch', id: 'swKeepManual', checked: !!W.keepManual, onchange: (e) => { W.keepManual = e.target.checked; } })));
  }
  const storePoints = (p, res) => {
    const pts = thinCells(res.points.map((x) => ({ u: x.image[0], v: x.image[1], x: 0, y: 0, pt: x })), p.resolution[0], p.resolution[1], 400).map((c) => c.pt);
    p.autoPoints = pts.map((x) => ({ world: x.world.map((v) => +v.toFixed(5)), image: [+x.image[0].toFixed(2), +x.image[1].toFixed(2)] }));
    return pts.length;
  };

  async function applyGlobal() {
    const res = W.result;
    if (!res?.ok || W.busy) return;
    const ov = res.overlap?.ok;
    h.pushUndo?.();
    const note = forgetDay(S.project.projectors.filter((p) => res.results[p.id]?.ok));
    let n = 0, off = 0, fixed = 0;
    const done = [];
    for (const [id, r] of Object.entries(res.results)) {
      const p = S.project.projectors.find((x) => x.id === id);
      if (!p || !r.ok) continue;
      storePoints(p, r);
      p.autoCal = { date: new Date().toISOString(), positions: W.sessions.filter((s) => s.views.some((v) => v.id === id)).length, sharp: +Math.min(...W.sessions.map((s) => s.sharp)).toFixed(2), global: true, lens: res.distortion?.[id] || 0 };
      off += dropMisfits(p, r.solution);
      if (ov && h.solveNow) done.push(h.solveNow(p)); else scheduleSolve(p);
      n++;
    }
    if (ov) {
      // Die Feinkorrektur muss zur Lösung passen, die der Solver aus den übernommenen Punkten wirklich
      // bildet: darauf warten und die Überlappungen damit noch einmal rechnen (dieselben Aufnahmen).
      // Kommt eine Lösung nicht rechtzeitig, gilt die Vorschau (bezogen auf die Lösung des Ausgleichs).
      W.busy = true; render();
      const ds = denseSessions();
      const solved = await Promise.race([Promise.all(done).then(() => true), wait(8000).then(() => false)]);
      const last = solved ? await overlapRun(ds).catch(() => null) : null;
      W.busy = false;
      // Fenster inzwischen geschlossen: die Kamera-Punkte sind übernommen, die Feinkorrektur bleibt, wie sie war
      if (!sheetOpen() || W.result !== res) { markDirty(); refresh(); return; }
      for (const [id, r] of Object.entries((last?.ok ? last : res.overlap).results)) {
        const p = S.project.projectors.find((x) => x.id === id);
        if (!p || !r.ok) continue;
        h.ensureWarp(p).fix = { ...r.fix, date: new Date().toISOString(), positions: ds.length, before: +r.before.rms.toFixed(2), after: +r.after.rms.toFixed(2) };
        fixed++;
      }
    }
    markDirty();
    close();
    refresh();
    toast(tr(`Gesamtausgleich: ${n} Projektoren übernommen`) + (off ? ` · ${tr(`${off} Punkte von Hand abgewählt`)}` : '') + (fixed ? ` · ${tr(`Überlappungen bei ${fixed} Projektoren korrigiert`)}` : '') + note);
  }

  /** Überlappungs-Korrektur in die Feinkorrektur der Projektoren übernehmen (Gitter und Pins bleiben). */
  function applyOverlap() {
    const res = W.result;
    if (!res?.ok) return;
    h.pushUndo?.();
    let n = 0;
    for (const [id, r] of Object.entries(res.results)) {
      const p = S.project.projectors.find((x) => x.id === id);
      if (!p || !r.ok) continue;
      h.ensureWarp(p).fix = { ...r.fix, date: new Date().toISOString(), positions: W.sessions.length, before: +r.before.rms.toFixed(2), after: +r.after.rms.toFixed(2) };
      n++;
    }
    markDirty();
    close();
    refresh();
    toast(tr(`Überlappungen: ${n} Projektoren korrigiert.`));
  }

  /** Referenz bzw. Tageskorrektur übernehmen. Lösung und übrige Feinkorrektur bleiben, wie sie sind. */
  function applyDay() {
    const res = W.result;
    if (!res?.ok) return;
    h.pushUndo?.();
    const date = new Date().toISOString();
    let n = 0;
    if (W.day === 'ref') { S.project.dayRef = { ...res.ref, date }; n = res.projectors.length; }
    else for (const p of S.project.projectors) {
      const r = res.results[p.id];
      if (!r?.ok) continue;
      h.ensureWarp(p).day = { ...r.day, date };
      n++;
    }
    const text = W.day === 'ref' ? `Referenz mit ${n} Projektoren aufgenommen.` : `Tagesabgleich: ${n} Projektoren angepasst.`;
    markDirty();
    close();
    refresh();
    toast(tr(text));
  }

  function apply() {
    if (W.day) return applyDay();
    if (W.overlap) return applyOverlap();
    if (W.global) return applyGlobal();
    const p = target(), res = W.result;
    if (!res?.ok) return;
    h.pushUndo?.();
    const note = forgetDay([p]);
    const pts = thinCells(res.points.map((x) => ({ u: x.image[0], v: x.image[1], x: 0, y: 0, pt: x })), p.resolution[0], p.resolution[1], 400).map((c) => c.pt);
    p.autoPoints = pts.map((x) => ({ world: x.world.map((v) => +v.toFixed(5)), image: [+x.image[0].toFixed(2), +x.image[1].toFixed(2)] }));
    p.autoCal = { date: new Date().toISOString(), positions: W.sessions.length, sharp: +Math.min(...W.sessions.map((s) => s.sharp)).toFixed(2), self: true, lens: res.distortion || 0 };
    // Grobe Startpunkte, die nicht zur Kamera-Lösung passen, würden sie nur verziehen: abwählen
    const off = dropMisfits(p, res.solution);
    scheduleSolve(p);
    markDirty();
    close();
    refresh();
    toast(tr(`${displayName(p)}: ${pts.length} Kamera-Punkte übernommen`) + (off ? ` · ${tr(`${off} grobe Punkte abgewählt`)}` : '') + note);
  }

  // ------------------------------------------------------------ Oberfläche
  function preview() {
    if (usingPhone() && !W.cam && !W.simulated) return phoneBox();
    const v = W.source?.video;
    if (v) { const pv = W.source.preview?.() || v; pv.className = 'cam-video'; return el('div', { class: 'cam-view' }, pv); }
    return el('div', { class: 'cam-view' }, el('canvas', { id: 'camPreview', class: 'cam-video' }));
  }
  /** QR-Code für das Handy, bis sein Bild da ist. */
  function phoneBox() {
    const s = phone.server;
    if (!s) return el('div', { class: 'cam-view cam-phone' }, el('p', { class: 'lead tune-msg' }, W.message || 'Startet …'));
    return el('div', { class: 'cam-view cam-phone' }, el('div', { class: 'tune-qr' },
      el('img', { src: s.qr, alt: 'QR-Code', width: 148, height: 148 }),
      el('div', {},
        el('b', {}, phone.pc ? 'Handy verbindet …' : 'Mit dem Handy scannen'),
        el('p', {}, 'Code scannen, Zertifikat bestätigen, „Kamera freigeben“ tippen. Handy und Rechner im selben WLAN.'),
        el('code', {}, s.url),
        s.addresses?.length > 1 ? el('select', { onchange: (e) => openPhone(e.target.value), 'aria-label': 'Netzwerk' }, ...s.addresses.map((a) => el('option', { value: a.address, selected: a.address === s.ip }, `${a.name} · ${a.address}`))) : null)));
  }
  function focusBar(label = 'Schärfe') {
    return el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, label), h.infoBtn('Voller Balken = bester Wert der letzten Sekunden')),
      el('div', { class: 'ctl' }, el('div', { class: 'meter big cam-focus', id: 'camFocus', style: 'width:100%' }, el('i'))));
  }
  const pname = (id) => displayName(S.project.projectors.find((x) => x.id === id));

  function globalSetupStep() {
    const outputsOk = S.openOutputs?.size > 0, n = calibrated().length;
    const camRow = W.simulated ? null : el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, 'Kamera')),
      el('div', { class: 'ctl' }, el('select', { onchange: (e) => chooseCamera(e.target.value) }, ...cameraOptions())));
    const notes = [];
    if (!n) notes.push('Erst Projektoren kalibrieren, grob reicht.');
    if (!outputsOk) notes.push('Die Ausgänge sind geschlossen.');
    return [
      el('h1', {}, 'Alle Projektoren ausgleichen'),
      el('p', { class: 'lead' }, W.sessions.length
        ? 'Kamera umstellen: auf andere Projektoren oder deren Überlappungen.'
        : 'Kamera auf ein Stativ stellen. Sie sollte mehrere Projektoren und ihre Überlappungen sehen.'),
      preview(),
      el('div', { class: 'group' }, camRow,
        el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, 'Projektoren'),
          h.infoBtn('Gemessen wird, was die Kamera sieht. Danach werden alle Projektoren und Standorte gemeinsam berechnet.')),
          el('div', { class: 'ctl' }, el('span', { class: 'muted' }, tr(`${n} kalibriert`)))),
        el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, 'Messung'),
          h.infoBtn('Gleichzeitig: Projektoren, die sich im Kamerabild nicht berühren, messen zusammen. Gleich genau, schneller ab drei sichtbaren Projektoren.')),
          el('div', { class: 'ctl' }, el('div', { class: 'seg', id: 'segCamAll' },
            ...[[false, 'Nacheinander'], [true, 'Gleichzeitig']].map(([v, t]) => el('button', { class: allAtOnce() === v ? 'on' : '', onclick: () => { store(ALL_KEY, v); render(); } }, t))))),
        el('div', { class: 'r sw' }, el('div', { class: 'lbl' }, el('span', {}, 'Überlappungen mitmessen'),
          h.infoBtn('Gleicht aus denselben Aufnahmen auch Reste in den Überlappungen aus. Das Ergebnis kommt in die Feinkorrektur, Änderungen von Hand bleiben.')),
          el('div', { class: 'ctl' }, el('input', { type: 'checkbox', class: 'switch', id: 'swCamOverlap', checked: withOverlap(), onchange: (e) => store(OV_KEY, e.target.checked) }))),
        focusBar(), fastRow()),
      notes.length ? el('div', { class: 'notes cam-notes' }, ...notes.map((t) => el('div', {}, ic('alert', 14), el('span', {}, t)))) : null,
      !outputsOk ? el('button', { class: 'btn', onclick: async () => { await toggleOutputs(true); render(); showAim(); } }, 'Ausgänge öffnen') : null,
      W.message ? el('p', { class: 'lead tune-msg bad' }, W.message) : null,
    ];
  }
  const spots = () => `${W.sessions.length} ${W.sessions.length === 1 ? 'Kamera-Standort' : 'Kamera-Standorte'}`;
  function globalResultStep() {
    const res = W.result;
    let anyHand = false;
    const rows = calibrated().map((p) => {
      const r = res?.results?.[p.id];
      const o = res?.overlap?.ok ? res.overlap.results[p.id] : null;
      const hc = r?.ok ? handCheck(p, r.solution) : null;
      if (hc) anyHand = true;
      const sub = !r ? 'von keinem Standort gesehen' : !r.ok ? r.message : tr(`um ${nf(r.shift?.rms ?? 0, 1)} px verschoben · ${Math.round(r.report.filled * 100)} % gemessen`);
      // mitgemessene Überlappung als zweite Zeile rechts (vorher → mit Korrektur)
      return el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, displayName(p), el('span', { class: 'sub', style: r?.ok ? 'white-space:nowrap' : null }, sub)),
          hc ? h.infoBtn(tr(`Punkte von Hand liegen ${nf(hc.rms, 1)} px neben der neuen Lösung.`)) : null),
        el('div', { class: 'ctl' }, el('span', { class: 'muted', style: 'text-align:right;white-space:nowrap' }, r?.ok ? tr(`Fehler ${nf(r.solution.rms, 2)} px`) : '–',
          r?.ok && o?.ok ? el('br') : null, r?.ok && o?.ok ? tr(`Überlappung ${nf(o.before.rms, 1)} → ${nf(o.after.rms, 1)} px`) : null)));
    });
    const unseen = calibrated().filter((p) => !res?.results?.[p.id]).length;
    const tips = [];
    if (unseen) tips.push('Nicht gemessene Projektoren bleiben unverändert. Für sie einen weiteren Standort messen.');
    if (res?.ok && res.camRms > 1.5) tips.push(tr(`Kamera-Bilder passen nicht gut zusammen (${nf(res.camRms, 1)} px). Stand die Kamera fest?`));
    const left = W.sessions.at(-1)?.skipped;
    if (left?.length) tips.push(tr(`${left.join(', ')} an diesem Standort ausgelassen, schnell messen war nicht sicher genug.`));
    if (res?.ok && W.sessions.length === 1) tips.push('Weitere Standorte machen das Ergebnis genauer.');
    if (res?.ok && res.overlap && !res.overlap.ok) tips.push('Keine Überlappung gemessen, die Kamera hat keine gesehen.');
    const last = W.sessions.at(-1);
    return [
      el('h1', {}, 'Ergebnis'),
      el('div', { class: `status ${res?.ok && !tips.length ? 'ok' : 'warn'}` },
        el('div', { class: 'head' }, el('div', { class: 'ic-wrap' }, ic(res?.ok ? 'check' : 'alert', 16)),
          el('div', {}, el('b', {}, res?.ok ? tr(`${Object.values(res.results).filter((r) => r.ok).length} Projektoren ausgeglichen`) : 'Keine Lösung'),
            el('span', {}, res?.ok ? tr(`${spots()} · Kamera ${nf(res.camRms, 2)} px`) : res?.message || '')))),
      el('div', { class: 'group' }, ...rows, anyHand ? keepRow() : null),
      last ? resultMaps(last, null, res?.ok ? globalRoom(res) : null) : null,
      tips.length ? el('div', { class: 'notes cam-notes' }, ...tips.map((t) => el('div', {}, ic('alert', 14), el('span', {}, t)))) : null,
    ];
  }

  /** Schalter „Schnell messen“ und „Kamera-Automatik aus“ (gelten für diesen Rechner). */
  function fastRow() {
    return [fastSwitch(), steadySwitch()];
  }
  function steadySwitch() {
    if (usingPhone()) return null; // Handy: Einzelbilder, Automatik lässt sich dort nicht abschalten
    return el('div', { class: 'r sw' }, el('div', { class: 'lbl' }, el('span', {}, 'Kamera-Automatik aus'),
      h.infoBtn('Nur für Kameras mit fest eingestellter Belichtung, Schärfe und Weißabgleich. Etwa doppelt so schnell, braucht „Schnell messen“. Klappt es nicht, wird normal gemessen.')),
      el('div', { class: 'ctl' }, el('input', { type: 'checkbox', class: 'switch', id: 'swCamSteady', checked: steadyEnabled(), onchange: (e) => setSteadyEnabled(e.target.checked) })));
  }
  function fastSwitch() {
    const mode = fastMode();
    return el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, 'Schnell messen'),
      h.infoBtn('Zwei- bis dreimal so schnell, gleich genau. An: Unsichere Projektoren werden normal nachgemessen. Immer: Sie werden beim Ausgleich ausgelassen.')),
      el('div', { class: 'ctl' }, el('div', { class: 'seg', id: 'segCamFast' },
        ...[['0', 'Aus'], ['1', 'An'], ['2', 'Immer']].map(([v, t]) => el('button', { class: mode === v ? 'on' : '', 'data-fast': v, onclick: () => { setFastMode(v); render(); } }, t)))));
  }
  function startRow(p) {
    const n = p.points.filter((x) => x.enabled !== false && x.world && x.image).length;
    return el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, 'Start'),
      h.infoBtn('4 grobe Punkte reichen, die Kamera übernimmt die Feinarbeit.')),
      el('div', { class: 'ctl' }, el('span', { class: 'muted' }, tr(`${n} Punkte von Hand`))));
  }
  function overlapSetupStep() {
    const outputsOk = S.openOutputs?.size > 0, n = calibrated().length;
    const camRow = W.simulated ? null : el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, 'Kamera')),
      el('div', { class: 'ctl' }, el('select', { onchange: (e) => chooseCamera(e.target.value) }, ...cameraOptions())));
    const notes = [];
    if (n < 2) notes.push('Erst mindestens zwei Projektoren kalibrieren.');
    if (!outputsOk) notes.push('Die Ausgänge sind geschlossen.');
    return [
      el('h1', {}, 'Überlappungen nachmessen'),
      el('p', { class: 'lead' }, W.sessions.length
        ? 'Kamera auf die nächste Überlappung richten.'
        : 'Kamera auf ein Stativ stellen und auf eine Überlappung richten. Je näher, desto genauer.'),
      preview(),
      el('div', { class: 'group' }, camRow,
        el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, 'Projektoren'),
          h.infoBtn('Gleicht in den Überlappungen aus, was die Kalibrierung nicht erfasst (Linse, Spiegel, Modell). Kalibrierung und Feinkorrektur von Hand bleiben unverändert.')),
          el('div', { class: 'ctl' }, el('span', { class: 'muted' }, tr(`${n} kalibriert`)))),
        focusBar(), fastRow()),
      notes.length ? el('div', { class: 'notes cam-notes' }, ...notes.map((t) => el('div', {}, ic('alert', 14), el('span', {}, t)))) : null,
      !outputsOk ? el('button', { class: 'btn', onclick: async () => { await toggleOutputs(true); render(); showAim(); } }, 'Ausgänge öffnen') : null,
      W.message ? el('p', { class: 'lead tune-msg bad' }, W.message) : null,
    ];
  }
  function overlapResultStep() {
    const res = W.result;
    const rows = calibrated().map((p) => {
      const r = res?.results?.[p.id];
      if (!r) return null;
      const partners = (r.partners || []).join(', '); // kurz (P2, P3), lange Namen brechen sonst um
      const sub = r.ok ? `${tr('Überlappt mit')} ${partners} · ${tr(`${Math.round(r.measured * 100)} % gemessen`)}` : tr(r.message || 'nicht gemessen');
      return el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, displayName(p), el('span', { class: 'sub' }, sub))),
        el('div', { class: 'ctl' }, el('span', { class: r.ok ? '' : 'muted' }, r.ok ? tr(`${nf(r.before.rms, 1)} → ${nf(r.after.rms, 1)} px`) : '–')));
    }).filter(Boolean);
    const okN = res?.ok ? Object.values(res.results).filter((r) => r.ok).length : 0;
    const tips = [];
    if (res?.ok && Object.values(res.results).some((r) => r.ok && r.measured < 0.6)) tips.push('Teile der Überlappungen fehlen. Weiteren Standort messen.');
    if (res?.ok && Object.values(res.results).some((r) => !r.ok && r.big)) tips.push('Ein Projektor weicht stark ab. Erst „Alle ausgleichen …“ ausführen.');
    const last = W.sessions.at(-1);
    return [
      el('h1', {}, 'Ergebnis'),
      el('div', { class: `status ${res?.ok && !tips.length ? 'ok' : 'warn'}` },
        el('div', { class: 'head' }, el('div', { class: 'ic-wrap' }, ic(res?.ok ? 'check' : 'alert', 16)),
          el('div', {}, el('b', {}, res?.ok ? tr(`${okN} Projektoren in den Überlappungen angepasst`) : 'Keine Lösung'),
            el('span', {}, res?.ok ? tr(`${spots()}`) : res?.message || '')),
          res?.ok ? h.infoBtn('Mittlere Abweichung vorher und mit Korrektur, in Projektorpixeln. Unter 1 px ist sehr gut.') : null)),
      el('div', { class: 'group' }, ...rows),
      last ? resultMaps(last, null, null) : null,
      tips.length ? el('div', { class: 'notes cam-notes' }, ...tips.map((t) => el('div', {}, ic('alert', 14), el('span', {}, t)))) : null,
    ];
  }
  function daySetupStep() {
    const outputsOk = S.openOutputs?.size > 0, n = calibrated().length, ref = W.day === 'ref';
    const camRow = W.simulated ? null : el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, 'Kamera')),
      el('div', { class: 'ctl' }, el('select', { onchange: (e) => chooseCamera(e.target.value) }, ...cameraOptions())));
    const notes = [];
    if (n < 2) notes.push('Erst mindestens zwei Projektoren kalibrieren.');
    if (!outputsOk) notes.push('Die Ausgänge sind geschlossen.');
    // Bild vom Aufnehmen der Referenz halb durchsichtig über dem Kamerabild: so steht die Kamera schnell wieder richtig
    const images = ref ? [] : (S.project.dayRef?.sites || []).map((s) => s.image);
    const at = Math.min(images.length - 1, W.refSite ?? W.sessions.length);
    const view = preview();
    if (images[at] && W.ghost !== false) view.append(el('img', { class: 'cam-ghost', src: images[at], alt: '' }));
    return [
      el('h1', {}, ref ? 'Referenz aufnehmen' : 'Tagesabgleich'),
      el('p', { class: 'lead' }, ref
        ? W.sessions.length ? 'Kamera auf die übrigen Projektoren richten.' : 'Nur aufnehmen, wenn das Bild gut sitzt. Die Kamera sollte möglichst viele Projektoren sehen und täglich dort stehen können.'
        : 'Kamera so aufstellen, dass sich ihr Bild mit dem Referenzbild deckt. Ungefähr reicht.'),
      view,
      el('div', { class: 'group' }, camRow,
        images[at] ? el('div', { class: 'r sw' }, el('div', { class: 'lbl' }, el('span', {}, 'Referenzbild einblenden')),
          el('div', { class: 'ctl', style: 'display:flex;gap:10px;align-items:center' },
            images.length > 1 ? el('div', { class: 'seg', id: 'segDaySite', 'aria-label': 'Standort' }, ...images.map((_, i) => el('button', { class: i === at ? 'on' : '', onclick: () => { W.refSite = i; render(); } }, String(i + 1)))) : null,
            el('input', { type: 'checkbox', class: 'switch', id: 'swDayGhost', checked: W.ghost !== false, onchange: (e) => { W.ghost = e.target.checked; render(); } }))) : null,
        el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, 'Projektoren'),
          h.infoBtn(ref ? 'Merkt sich, wo jeder Projektorpixel im Kamerabild ankommt. Sieht die Kamera nicht alle Projektoren, weitere Standorte aufnehmen.'
            : 'Vergleicht mit der Referenz und schiebt jedes verrutschte Bild zurück. Bewegen sich alle Projektoren gemeinsam, ist das nicht zu erkennen.')),
          el('div', { class: 'ctl' }, el('span', { class: 'muted' }, tr(`${n} kalibriert`)))),
        focusBar(), fastRow()),
      notes.length ? el('div', { class: 'notes cam-notes' }, ...notes.map((t) => el('div', {}, ic('alert', 14), el('span', {}, t)))) : null,
      !outputsOk ? el('button', { class: 'btn', onclick: async () => { await toggleOutputs(true); render(); showAim(); } }, 'Ausgänge öffnen') : null,
      W.message ? el('p', { class: 'lead tune-msg bad' }, W.message) : null,
    ];
  }
  function dayResultStep() {
    const res = W.result, ref = W.day === 'ref', tips = [];
    const inRef = ref ? calibrated() : calibrated().filter((p) => S.project.dayRef?.sites.some((s) => s.views.some((v) => v.id === p.id)));
    let okN = 0, gone = 0, failed = false;
    const rows = inRef.map((p) => {
      const r = ref ? { ok: !!res?.projectors?.includes(p.id) } : res?.results?.[p.id];
      if (r?.ok) okN++; else if (r?.message) failed = true; else gone++;
      const text = !r?.ok ? tr(r?.message || 'nicht gesehen') : ref ? 'aufgenommen'
        : r.before.rms < 0.7 ? 'unverändert' : tr(`${nf(r.before.rms, 1)} → ${nf(r.after.rms, 1)} px`);
      return el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, displayName(p), r?.ok && !ref ? el('span', { class: 'sub' }, tr(`${Math.round(r.measured * 100)} % gemessen`)) : null)),
        el('div', { class: 'ctl' }, el('span', { class: r?.ok && !(r.before?.rms < 0.7) ? '' : 'muted' }, text)));
    });
    if (gone || (ref && okN < inRef.length)) tips.push(ref ? 'Nicht gesehene Projektoren werden nicht abgeglichen. Für sie einen weiteren Standort aufnehmen.' : 'Nicht gesehene Projektoren bleiben unverändert. Für sie einen weiteren Standort messen.');
    if (failed) tips.push('Projektoren ohne Ergebnis bleiben unverändert. Weiteren Standort messen oder neu kalibrieren.');
    if (res?.moved > 0.3) tips.push(tr(`Die Kamera steht etwa ${Math.round(res.moved * 100)} cm neben dem Referenz-Standort. Näher daran wird es genauer.`));
    const last = W.sessions.at(-1);
    return [
      el('h1', {}, 'Ergebnis'),
      el('div', { class: `status ${res?.ok && !tips.length ? 'ok' : 'warn'}` },
        el('div', { class: 'head' }, el('div', { class: 'ic-wrap' }, ic(res?.ok ? 'check' : 'alert', 16)),
          el('div', {}, el('b', {}, !res?.ok ? 'Keine Lösung' : ref ? tr(`${okN} Projektoren in der Referenz`) : tr(`${okN} Projektoren abgeglichen`)),
            el('span', {}, res?.ok ? tr(`${W.sessions.length} Kamera-Standort(e)`) : res?.message || '')),
          res?.ok && !ref ? h.infoBtn('Verschiebung gegenüber der Referenz jetzt und nach dem Übernehmen, in Projektorpixeln.') : null)),
      el('div', { class: 'group' }, ...rows),
      last ? resultMaps(last, null, null) : null,
      tips.length ? el('div', { class: 'notes cam-notes' }, ...tips.map((t) => el('div', {}, ic('alert', 14), el('span', {}, t)))) : null,
    ];
  }
  function setupStep() {
    if (W.day) return daySetupStep();
    if (W.overlap) return overlapSetupStep();
    if (W.global) return globalSetupStep();
    const p = target();
    const outputsOk = S.openOutputs?.size > 0;
    const camRow = W.simulated ? null : el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, 'Kamera')),
      el('div', { class: 'ctl' }, el('select', { onchange: (e) => chooseCamera(e.target.value) }, ...cameraOptions())));
    const ctl = W.controls;
    const notes = [];
    if (!hasStart()) notes.push('Erst 4 grobe Punkte von Hand setzen.');
    if (!outputsOk) notes.push('Die Ausgänge sind geschlossen.');
    if (W.source && !W.simulated && !ctl.exposure) notes.push('Belichtung lässt sich nicht feststellen. Raum abdunkeln.');
    return [
      el('h1', {}, tr(`${displayName(p)} mit Kamera kalibrieren`)),
      el('p', { class: 'lead' }, W.sessions.length
        ? 'Kamera umstellen, so dass sie den fehlenden Teil des Bilds sieht.'
        : 'Kamera auf ein Stativ stellen. Sie sollte möglichst viel vom Schachbrett sehen.'),
      preview(),
      el('div', { class: 'group' }, camRow, startRow(p), focusBar(), fastRow(),
        ctl.autofocus ? el('div', { class: 'r' }, el('div', { class: 'lbl' }), el('div', { class: 'ctl' }, el('button', { class: 'btn', onclick: async () => { await W.source.autofocus(); W.best = 0; } }, 'Kamera scharfstellen'))) : null),
      notes.length ? el('div', { class: 'notes cam-notes' }, ...notes.map((t) => el('div', {}, ic('alert', 14), el('span', {}, t)))) : null,
      !outputsOk ? el('button', { class: 'btn', onclick: async () => { await toggleOutputs(true); render(); showAim(); } }, 'Ausgänge öffnen') : null,
      W.message ? el('p', { class: 'lead tune-msg bad' }, W.message) : null,
    ];
  }
  /** Text und Balken nachführen; die Schrittliste nur neu bauen, wenn sich an ihr etwas geändert hat. */
  let stepsKey = '';
  function updateProgress() {
    const pr = W.progress, list = document.getElementById('camSteps');
    if (list && stepsKey !== stepsState()) list.replaceWith(stepList());
    const t = document.getElementById('camProgText'), b = document.getElementById('camProg');
    if (t && pr) t.textContent = pr.text;
    if (b && pr) b.firstChild.style.clipPath = `inset(0 ${(100 - pr.value * 100).toFixed(1)}% 0 0)`;
  }
  const stepsState = () => JSON.stringify([W.stage, W.rounds, W.compute?.length, W.comp]);
  /** Ein Messlauf in drei Schritten: was fertig ist, was gerade läuft und was noch kommt. */
  function stepList() {
    stepsKey = stepsState();
    const order = ['prepare', 'measure', 'compute'], now = order.indexOf(W.stage);
    const mark = (st) => el('i', { class: `cs-mark ${st}` }, st === 'done' ? ic('check', 12) : null);
    const part = (st, text, extra = null) => el('li', { class: st }, mark(st), el('span', {}, text), extra);
    // Projektoren mit Haken; „Gleichzeitig“ gemessene stehen zusammen in einem Feld
    const chips = W.rounds && (W.rounds.length > 1 || W.rounds[0].ids.length > 1)
      ? el('div', { class: 'cs-chips' }, ...W.rounds.map((x) => el('span', { class: `cs-chip ${x.state}`, 'data-tip': x.state === 'skipped' ? 'An diesem Standort ausgelassen' : null },
        x.ids.join(' + '), x.state === 'done' ? ic('check', 11) : null))) : null;
    const at = W.compute ? Math.max(0, W.compute.findIndex(([k]) => k === W.comp?.kind)) : 0;
    const parts = W.compute && W.stage === 'compute'
      ? el('ul', { class: 'cs-parts' }, ...W.compute.map(([, text], i) => part(i < at ? 'done' : i === at ? 'active' : 'open', text,
        i === at && W.comp?.n ? el('em', {}, tr(`${W.comp.i} von ${W.comp.n}`)) : null))) : null;
    const rows = [['Kamera einstellen', null], ['Muster aufnehmen', chips], ['Berechnen', parts]];
    return el('ol', { class: 'cam-steps', id: 'camSteps' }, ...rows.map(([title, extra], i) => {
      const st = i < now ? 'done' : i === now ? 'active' : 'open';
      return el('li', { class: `cs ${st}`, 'aria-current': st === 'active' ? 'step' : null }, mark(st),
        el('div', { class: 'cs-main' },
          el('div', { class: 'cs-head' }, el('b', {}, title), st === 'active' ? el('span', { id: 'camProgText' }, W.progress?.text || '') : null),
          st === 'active' ? el('div', { class: `meter cam-prog${W.stage === 'measure' ? '' : ' busy'}`, id: 'camProg', role: 'progressbar', 'aria-label': title }, el('i')) : null,
          extra));
    }));
  }
  function measureStep() {
    if (W.blur) return blurStep();
    return [
      el('h1', {}, W.computing ? 'Rechnet …' : 'Misst …'),
      el('p', { class: 'lead' }, W.computing ? 'Aufnahmen fertig, die Kamera darf bewegt werden.' : 'Kamera nicht bewegen, Licht nicht verändern.'),
      // Live-Bild der Kamera auch beim Messen: eigenes Video am selben Stream, kostet keine Rechenzeit
      !W.computing && W.source?.video ? preview() : null,
      stepList(),
      W.message ? el('p', { class: 'lead tune-msg' }, W.message) : null,
    ];
  }
  function blurStep() {
    const b = W.blur, name = displayName(b.projector);
    const cam = W.controls.autofocus && b.cameraTried;
    return [
      el('h1', {}, 'Bild ist unscharf'),
      el('p', { class: 'lead' }, cam
        ? tr(`Wahrscheinlich ist ${name} unscharf. Fokusring am Projektor drehen, bis der Balken voll ist.`)
        : W.controls.focus || W.controls.autofocus
          ? tr(`Fokusring an ${name} drehen, bis der Balken voll ist. Hilft das nicht, „Kamera scharfstellen“.`)
          : tr(`Fokusring an ${name} drehen, bis der Balken voll ist. Hilft das nicht, Kamera näher heran oder am Objektiv scharfstellen.`)),
      preview(),
      el('div', { class: 'group' }, focusBar(),
        el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, 'Gemessen')), el('div', { class: 'ctl' }, el('span', { class: 'muted' }, tr(`Kontrast feiner Streifen ${Math.round(b.sharp * 100)} % (gut ab ${Math.round(SHARP_LIMIT * 100)} %)`)))),
        W.controls.autofocus ? el('div', { class: 'r' }, el('div', { class: 'lbl' }), el('div', { class: 'ctl' }, el('button', { class: 'btn', onclick: async () => { await W.source.autofocus(); W.best = 0; } }, 'Kamera scharfstellen'))) : null),
    ];
  }
  function resultStep() {
    if (W.day) return dayResultStep();
    if (W.overlap) return overlapResultStep();
    if (W.global) return globalResultStep();
    const res = W.result, p = target();
    const last = W.sessions.at(-1);
    const rep = res?.report;
    const ok = res?.ok;
    const tips = [];
    // Bild systematisch zu groß/klein: passt eher zu einem anderen Bildmodus (Projektormenü)
    const mode = ok ? suggestImageMode(p, S.project, res.solution.f / p.resolution[0]) : null;
    if (mode) tips.push(tr(`Die Bildgröße passt eher zum Bildmodus „${IMAGE_MODES.find(([m]) => m === mode)[1].split(' ')[0]}“. Im Projektormenü prüfen und den Bildmodus gleich einstellen.`));
    const vals = last.map.values.filter((v) => v !== null);
    if (vals.filter((v) => v < SHARP_LIMIT).length > 0.25 * vals.length) tips.push('Teile des Bilds sind unscharf. Projektor auf die Mitte der Fläche scharfstellen.');
    if (ok && res.joint?.camRms > 1.5) tips.push(tr(`Kamera und Projektor passen nicht gut zusammen (${nf(res.joint.camRms, 1)} px). Stand die Kamera fest? Sonst die groben Punkte prüfen.`));
    for (const t of rep?.tips || []) tips.push(t);
    const hc = ok ? handCheck(p, res.solution) : null;
    const good = ok && res.solution.rms < 3 && !tips.length && !hc?.off;
    return [
      el('h1', {}, 'Ergebnis'),
      el('div', { class: `status ${good ? 'ok' : 'warn'}` },
        el('div', { class: 'head' }, el('div', { class: 'ic-wrap' }, ic(good ? 'check' : 'alert', 16)),
          el('div', {}, el('b', {}, ok ? tr(`Passung ${nf(res.solution.rms, 1)} px`) : 'Keine Lösung'),
            el('span', {}, ok ? tr(`${Math.round(rep.filled * 100)} % des Bilds gemessen · ${spots()}`) : res?.message || '')),
          ok ? h.infoBtn(tr(`Passung: wie gut die Messung in sich passt. Ob das Bild im Raum sitzt, zeigen nur Punkte von Hand. ${res.used} Punkte verwendet, ${res.dropped} Ausreißer verworfen.`)) : null)),
      hc ? el('div', { class: 'group' },
        el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, 'Punkte von Hand'), h.infoBtn(HAND_TIP)),
          el('div', { class: 'ctl' }, el('span', { class: hc.off ? '' : 'muted', id: 'camHandCheck' }, tr(`${nf(hc.rms, 1)} px Abweichung`)))),
        keepRow()) : null,
      ok ? resultMaps(last, coverageGrid(rep, p), room([coverItem(p, res.solution, rep)], res.joint?.cameras?.map((c) => c.center))) : null,
      // höchstens zwei Hinweise, der wichtigste zuerst
      tips.length ? el('div', { class: 'notes cam-notes' }, ...tips.slice(0, 2).map((t) => el('div', {}, ic('alert', 14), el('span', {}, t)))) : null,
    ];
  }
  /**
   * Eine große Karte mit Umschalter statt zwei kleiner: gemessene Fläche im Projektorbild (darunter dieselbe
   * Fläche auf dem 3D-Modell) / Schärfe im Kamerabild.
   */
  function resultMaps(last, cov, roomEl) {
    const hasCov = !!(cov || roomEl);
    const sharp = !!last && (W.mapView === 'sharp' || !hasCov);
    const legend = (items) => el('div', { class: 'cam-legend' }, ...items.map(([c, t]) => el('span', {}, el('i', { class: c }, c === 'cam' ? '1' : ''), t)));
    return el('div', { class: 'cam-maps' },
      el('div', { class: 'cam-maps-head' },
        el('div', { class: 'seg' },
          hasCov ? el('button', { class: sharp ? '' : 'on', onclick: () => { W.mapView = 'cov'; render(); } }, 'Gemessen') : null,
          last ? el('button', { class: sharp ? 'on' : '', onclick: () => { W.mapView = 'sharp'; render(); } }, 'Schärfe') : null),
        h.infoBtn(sharp
          ? 'Kamerabild vom letzten Standort. Rot ist zu unscharf, meist hilft der Fokusring am Projektor.'
          : cov
            ? 'Oben das Projektorbild, unten dieselben Kacheln im 3D-Modell. Für graue Stellen einen weiteren Standort messen. Ziehen dreht, Doppelklick setzt zurück.'
            : 'Gemessene Flächen im 3D-Modell, Rand in Projektorfarbe. Ziehen dreht, Doppelklick setzt zurück.')),
      sharp ? sharpMap(last) : el('div', { class: 'cam-cov-wrap' }, cov, roomEl),
      sharp ? legend([['ok', 'scharf'], ['mid', 'brauchbar'], ['bad', 'unscharf']])
        : legend([['ok', 'gemessen'], ['off', 'noch nicht gemessen'], ...(roomEl ? [['cam', 'Kamera-Standort']] : [])]));
  }
  // ------------------------------------------------------------ 3D-Ansicht der gemessenen Fläche
  let room3d = null;
  const coverItem = (p, sol, rep) => ({ sol: { ...sol, width: sol.width || p.resolution[0], height: sol.height || p.resolution[1] }, color: p.color, vis: lensFor(p, S.project).visible, grid: rep.grid, gx: rep.gx, gy: rep.gy });
  /** 3D-Modell mit den gemessenen Kacheln; null ohne Modell oder WebGL. */
  function room(items, cams = []) {
    if (!S.model || !items.length) return null;
    try { room3d ||= new Coverage3D(); } catch { return null; }
    room3d.show(S.model, items, (cams || []).filter(Boolean), h.viewPose?.());
    return el('div', { class: 'cam-room-wrap', role: 'img', 'aria-label': '3D-Modell mit gemessener Fläche' }, room3d.attach());
  }
  function globalRoom(res) {
    const items = calibrated().map((p) => [p, res.results?.[p.id]]).filter(([, r]) => r?.ok && r.report).map(([p, r]) => coverItem(p, r.solution, r.report));
    return room(items, res.cameras?.map((c) => c.center));
  }
  function coverageGrid(rep, p) {
    const ar = p.resolution[0] / p.resolution[1];
    return el('div', { class: 'cam-cov small', style: `aspect-ratio:${ar.toFixed(3)};grid-template-columns:repeat(${rep.gx},1fr)` },
      ...rep.grid.map((v) => el('i', { class: v ? 'on' : '' })));
  }
  function sharpMap(s) {
    const c = el('canvas', { class: 'cam-sharp', width: 640, height: Math.round((640 * s.white.h) / s.white.w) });
    requestAnimationFrame(() => {
      const g = c.getContext('2d'), { w, h, data } = s.white, img = g.createImageData(c.width, c.height);
      for (let y = 0; y < c.height; y++) for (let x = 0; x < c.width; x++) {
        const v = data[Math.floor((y * h) / c.height) * w + Math.floor((x * w) / c.width)], i = (y * c.width + x) * 4;
        img.data[i] = img.data[i + 1] = img.data[i + 2] = v * 0.7; img.data[i + 3] = 255;
      }
      g.putImageData(img, 0, 0);
      const { tx, ty, values } = s.map;
      values.forEach((v, t) => {
        if (v === null) return;
        g.fillStyle = v >= 0.6 ? 'rgba(48,161,78,0.45)' : v >= SHARP_LIMIT ? 'rgba(227,163,63,0.5)' : 'rgba(217,75,67,0.55)';
        g.fillRect(((t % tx) * c.width) / tx, (Math.floor(t / tx) * c.height) / ty, c.width / tx - 1, c.height / ty - 1);
      });
    });
    return c;
  }

  function render() {
    const r = root();
    if (!r || r.classList.contains('hidden')) return;
    const body = W.step === 'setup' ? setupStep() : W.step === 'measure' ? measureStep() : resultStep();
    const canMeasure = !!W.source && (W.global ? calibrated().length > (W.overlap || W.day ? 1 : 0) : hasStart()) && S.openOutputs?.size > 0;
    const foot = W.blur
      ? [el('button', { class: 'btn', onclick: () => W.blur.resolve('cancel') }, 'Abbrechen'),
        el('button', { class: 'btn', onclick: () => W.blur.resolve('use') }, 'Trotzdem verwenden'),
        el('button', { class: 'btn primary', id: 'btnCamRetry', onclick: () => W.blur.resolve('retry') }, 'Erneut messen')]
      : W.step === 'setup'
        ? [el('button', { class: 'btn', onclick: close }, 'Abbrechen'),
          W.sessions.length ? el('button', { class: 'btn', onclick: () => { W.step = 'result'; render(); } }, 'Zurück zum Ergebnis') : null,
          el('button', { class: 'btn primary', id: 'btnCamMeasure', disabled: !canMeasure || W.busy || W.lost, onclick: measure }, 'Messen')]
        : W.step === 'measure'
          ? [el('button', { class: 'btn', id: 'btnCamCancel', onclick: cancel }, 'Abbrechen')]
          : [el('button', { class: 'btn', onclick: another, id: 'btnCamAnother', disabled: W.busy }, 'Weiterer Standort'),
            el('button', { class: 'btn primary', onclick: apply, id: 'btnCamApply', disabled: !W.result?.ok || W.busy }, W.busy ? 'Wird übernommen …' : 'Übernehmen')];
    r.replaceChildren(el('div', { class: 'sheet tune cam' },
      el('div', { class: 'body' }, ...body),
      el('div', { class: 'foot' }, el('div', { class: 'cam-nav' }, ...[['setup', 'Aufstellen'], ['measure', 'Messen'], ['result', 'Ergebnis']].map(([k, t]) => el('span', { class: k === W.step ? 'on' : '' }, t)),
        W.sessions.length || W.step === 'measure' ? el('em', {}, tr(`Standort ${W.step === 'result' ? W.sessions.length : W.sessions.length + (W.computing ? 0 : 1)}`)) : null), ...foot.filter(Boolean))));
    updateProgress();
  }

  return { open, openGlobal, openOverlap, openDay, close, cancel, render, onShown, useSource, state: W };
}
