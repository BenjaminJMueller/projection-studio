// Assistent „Mit Kamera kalibrieren“: pro Projektor. Start sind immer die (groben) Punkte von Hand
// dieses Projektors, mindestens 4; danach werden Projektor und Kamera gemeinsam gelöst. Testmuster
// (Gray-Code), Schärfe- und Bewegungsprüfung, mehrere Standorte. Dazu der Gesamtausgleich aller
// kalibrierten Projektoren und das Nachmessen der Überlappungen (Feinkorrektur, core/overlap.js).
// Rechnung: shared/graycode.js (Muster, Dekodierung, Schärfe) und core/autocal.js (3D, Solver).
import { patternPlan, GrayDecoder, filterCells, thinCells, focusMeasure, estimateSettle, cameraMoved, mergeSharpness, SHARP_LIMIT } from '../shared/graycode.js';
import { stepEdge, fastTiming, captureFast, stepSettled, stepDroop, exposureChange } from '../shared/fastcapture.js';
import { lightCells, patternGroups, GroupDecoder } from '../shared/multicap.js';
import { Camera, listCameras, findCamera } from './camera.js';
import { PhoneLink, PHONE_ID } from './phoneCamera.js';
import { projectPoint } from '../core/solver.js';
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
  };
  // Abbrechen muss immer sofort wirken, auch wenn die Kamera gerade nicht antwortet: jeder Schritt der
  // Messung läuft gegen dieses Versprechen, das „Abbrechen“ sofort verwirft.
  let aborted = null, abortNow = () => {};
  function startRun() {
    W.abort = false; W.fastOff = false; W.fastFails = 0; W.steadyOff = false; W.timing = null; W.lastMode = null;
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
      W.message = e.name === 'NotAllowedError' ? tr('Kein Zugriff auf die Kamera. In den Systemeinstellungen unter Datenschutz die Kamera für Projection Studio erlauben.') : tr(`Kamera: ${e.message}`);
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
    if (!W.busy) { W.message = tr('Kamera getrennt. Sobald sie wieder angesteckt ist, wird sie automatisch verbunden.'); render(); }
    // devicechange kommt nicht auf jedem System zuverlässig: zusätzlich alle 1,5 s nachsehen
    clearTimeout(retryTimer);
    retryTimer = setTimeout(reconnect, 1500);
  }
  async function reconnect() {
    clearTimeout(retryTimer);
    if (W.simulated || !sheetOpen() || reconnecting) return;
    if (usingPhone()) { // das Handy verbindet sich selbst neu, dann kommt phone.onstream
      if (W.lost && !W.busy) { W.message = tr('Verbindung zum Handy unterbrochen. Seite auf dem Handy geöffnet und Display an lassen, es verbindet sich selbst neu.'); render(); }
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

  async function open(projectorId, global = false, overlap = false) {
    W.global = global;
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
    if (!fixed && !steady && !W.simulated) W.message = tr('Belichtung bleibt automatisch (diese Kamera lässt sie nicht feststellen). Raum möglichst dunkel halten.');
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
  /** Musterfolge aufnehmen und dekodieren. */
  async function capture(p, label, job = null) {
    const src = W.source;
    const { ids, name, plan, dec } = jobOf(p, job);
    let white0 = null;
    for (let i = 0; i < plan.frames.length; i++) {
      if (W.abort) throw new Error('abort');
      const f = plan.frames[i];
      W.progress = { text: tr(`${label}: Muster ${i + 1} von ${plan.frames.length}`), value: i / plan.frames.length };
      updateProgress();
      await g(showOrFail(ids, f));
      await pause(W.settle);
      const img = await grab(quick() ? 1 : 2);
      if (f.kind === 'white') white0 = img;
      dec.add(f, img);
      if (f.kind === 'black' && dec.litFraction < 0.002) throw Object.assign(new Error(tr(`Die Kamera sieht kein Licht von ${name}. Zeigt die Fläche dieses Projektors gerade Streifen? Wenn nicht: Zuordnung unter „Einrichten“ prüfen. Wenn ja: Kamera so drehen, dass sie mehr von dieser Fläche sieht.`)), { noLight: true });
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
      onProgress: (i) => { W.progress = { text: tr(`${label}: Muster ${Math.min(i + 1, n)} von ${n}`), value: Math.min(1, i / n) }; updateProgress(); },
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
    W.message = tr('Die Kamera regelt noch selbst nach oder das Bild war nicht sicher genug. Es wird wie ohne „Kamera-Automatik aus“ gemessen.'); render();
  }
  /** Schnelle Messung war technisch nicht sicher: nur dieser Durchgang wird normal gemessen, der nächste
   * versucht es wieder schnell. Erst nach zwei Fehlschlägen in Folge bleibt es für diese Messung bei normal. */
  function quickFailed(name) {
    W.lastMode = 'fallback';
    if (++W.fastFails >= 2) { W.fastOff = true; W.message = tr('Schnelle Messung ist hier nicht sicher genug. Es wird normal gemessen.'); } else W.message = tr(`Schnelle Messung war bei ${name} nicht sicher genug, dort wird normal gemessen.`);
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
  let compTimer = 0, compText = '', compT0 = 0;
  const compShow = () => { W.progress = { text: `${compText}\u00a0${Math.round((performance.now() - compT0) / 1000)}\u00a0s`, value: 1 }; updateProgress(); };
  function computing(text) {
    W.message = ''; W.computing = true;
    compT0 = performance.now(); compText = tr(text);
    W.progress = { text: compText, value: 1 };
    show([], { kind: 'black' });
    render();
    clearInterval(compTimer);
    compTimer = setInterval(compShow, 1000);
  }
  /** Woran der Gesamtausgleich gerade rechnet: vier Schritte, mit Zähler je Projektor und Standort. */
  function compStep({ kind, i, n }) {
    if (!W.computing) return;
    compText = kind === 'single' ? tr(`Schritt 1 von 4: Projektor ${i} von ${n} einzeln`)
      : kind === 'site' ? tr(`Schritt 2 von 4: Kamera-Standort ${i} von ${n}`)
        : kind === 'joint' ? tr('Schritt 3 von 4: alle gemeinsam')
          : kind === 'result' ? tr(`Schritt 4 von 4: Ergebnis für Projektor ${i} von ${n}`) : tr(kind);
    compShow();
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
        throw new Error(tr('Schnelle Messung war nicht sicher genug. Kamera fest aufstellen und Raum abdunkeln, oder „Schnell messen“ auf „An“ stellen.'));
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
        if (c.moved && repeats++ < 1) { W.message = tr('Kamera oder Licht hat sich während der Messung verändert. Messung wird wiederholt.'); render(); continue; }
        if (c.moved) throw new Error(tr('Kamera oder Licht verändert sich während der Messung. Kamera fest aufstellen, Raum abdunkeln.'));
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
      const all = calibrated().map((p) => p.id);
      // Gleichzeitig: die Kennung (je Projektor Weiß gegen Schwarz) fällt bei der Helligkeitsprüfung mit an
      const maps = W.overlap || !allAtOnce() ? null : {};
      const dense = !W.overlap && withOverlap() ? [] : null;
      W.groups = null;
      await prepare(all, maps && ((id, w, b) => { maps[id] = lightCells(w, b, W.source.width, W.source.height); }));
      W.progress = { text: tr('Sichtbare Projektoren werden gesucht …'), value: 0 }; updateProgress();
      const ids = maps ? all.filter((id) => maps[id]?.fraction > 0.005) : await visible(all);
      if (!ids.length) throw new Error(tr('Die Kamera sieht keinen kalibrierten Projektor. Kamera auf die Projektionsfläche richten.'));
      if (W.overlap && ids.length < 2) throw new Error(tr('Die Kamera sieht nur einen Projektor. Kamera auf eine Stelle richten, an der sich zwei Projektorbilder überschneiden.'));
      const src = W.source, views = [], skipped = [];
      // Schärfeansicht: alle Projektoren des Standorts in einer Karte, darunter das hellste Weißbild je Pixel
      let sharp = 1, white = null;
      const smaps = [];
      // Durchgänge: nacheinander je Projektor einer; gleichzeitig alle zusammen, die sich im Kamerabild nicht berühren
      const rounds = maps ? patternGroups(ids, maps) : ids.map((id) => [id]);
      if (maps) { W.groups = rounds; render(); }
      for (const [k, round] of rounds.entries()) {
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
        if (!t) { skipped.push(...ps.map(displayName)); continue; }
        for (const { p, dec, assess } of parts) {
          // Überlappungen: alle Zellen (dicht), Gesamtausgleich: gleichmäßig ausgedünnt
          const cells = filterCells(dec.cells(assess.drop));
          views.push({ id: p.id, cells: W.overlap ? cells : thinCells(cells, p.resolution[0], p.resolution[1], 300) });
          dense?.push({ id: p.id, cells });
          sharp = Math.min(sharp, assess.sharp);
          smaps.push(dec.sharpnessMap(assess.probe));
        }
        if (!white) white = { data: t.white.slice(), w: src.width, h: src.height };
        else { const d = white.data, n = t.white; for (let i = 0; i < d.length; i++) if (n[i] > d[i]) d[i] = n[i]; }
      }
      if (!views.length || (W.overlap && skipped.length && views.length < 2)) throw new Error(tr('Schnelle Messung war nicht sicher genug. Kamera fest aufstellen und Raum abdunkeln, oder „Schnell messen“ auf „An“ stellen.'));
      W.sessions.push({ views, dense, skipped, camW: src.width, camH: src.height, group: `${W.cameraId}|${src.width}x${src.height}`, sharp, map: mergeSharpness(smaps), white });
      computing(W.overlap ? 'Überlappungen werden berechnet …' : 'Alle Projektoren und Standorte werden gemeinsam berechnet …');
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
      await prepare([p.id]);
      const src = W.source;
      const t = await captureChecked(p, displayName(p));
      const cells = thinCells(filterCells(t.dec.cells(t.assess.drop)), p.resolution[0], p.resolution[1], 300);
      if (cells.length < 12) throw new Error(tr(`Die Kamera sieht zu wenig von ${displayName(p)}. Kamera mehr auf diesen Projektor richten.`));
      // Projektor und Kamera werden gemeinsam gelöst, Startwert sind die Punkte von Hand.
      // Die Zellen bleiben roh, jeder weitere Standort rechnet alle zusammen neu.
      W.start ||= p.solution; // Startwert bleibt für alle Standorte derselbe
      W.sessions.push({ sharp: t.assess.sharp, map: t.dec.sharpnessMap(t.assess.probe), white: { data: t.white, w: src.width, h: src.height }, scale: t.assess.scale,
        cells, camW: src.width, camH: src.height, group: `${W.cameraId}|${src.width}x${src.height}` });
      computing('Projektor und Kamera werden gemeinsam berechnet …');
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
  const overlapRun = (sessions, solOf = (p) => p.solution) => run({ kind: 'overlap', opts: {
    projectors: calibrated().map((p) => ({ id: p.id, solution: solOf(p), width: p.resolution[0], height: p.resolution[1], visible: lensFor(p, S.project).visible, warp: p.warp || null })),
    sessions,
  } });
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
      if (res?.ok && ds.length) compStep({ kind: 'Überlappungen werden berechnet …' });
      if (res?.ok && ds.length) res.overlap = await overlapRun(ds, (p) => (res.results[p.id]?.ok ? res.results[p.id].solution : p.solution)).catch((e) => ({ ok: false, message: e.message }));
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
  const HAND_TIP = 'Punkte von Hand sind die einzige Kontrolle am echten Raum: So weit liegt die Kamera-Lösung an diesen Punkten daneben. Der Fehler oben sagt nur, wie gut die Kamera-Messung in sich passt. Bei grob gesetzten Punkten zeigt der Wert deren Ungenauigkeit.';
  /** Schalter, sobald es aktive Punkte von Hand gibt. */
  function keepRow() {
    return el('div', { class: 'r sw' }, el('div', { class: 'lbl' }, el('span', {}, 'Punkte von Hand behalten'),
      h.infoBtn('Aus: Die Punkte von Hand waren nur der grobe Start. Unpassende werden beim Übernehmen abgewählt, die übrigen dienen nur noch zur Kontrolle. Ein: Alle Punkte bleiben und zählen stärker als die Kamera-Punkte. Richtig, wenn sie genau gesetzt sind, etwa weil das 3D-Modell vom Raum abweicht. Punkte, die du nach dem Übernehmen setzt oder verschiebst, zählen immer voll.')),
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
    if (ov) h.pushUndo?.();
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
    toast(tr(`Gesamtausgleich: ${n} Projektoren übernommen`) + (off ? ` · ${tr(`${off} Punkte von Hand abgewählt`)}` : '') + (fixed ? ` · ${tr(`Überlappungen bei ${fixed} Projektoren korrigiert`)}` : ''));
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
    toast(tr(`Überlappungen: ${n} Projektoren korrigiert. Mit Strg/Cmd+Z rückgängig.`));
  }

  function apply() {
    if (W.overlap) return applyOverlap();
    if (W.global) return applyGlobal();
    const p = target(), res = W.result;
    if (!res?.ok) return;
    const pts = thinCells(res.points.map((x) => ({ u: x.image[0], v: x.image[1], x: 0, y: 0, pt: x })), p.resolution[0], p.resolution[1], 400).map((c) => c.pt);
    p.autoPoints = pts.map((x) => ({ world: x.world.map((v) => +v.toFixed(5)), image: [+x.image[0].toFixed(2), +x.image[1].toFixed(2)] }));
    p.autoCal = { date: new Date().toISOString(), positions: W.sessions.length, sharp: +Math.min(...W.sessions.map((s) => s.sharp)).toFixed(2), self: true, lens: res.distortion || 0 };
    // Grobe Startpunkte, die nicht zur Kamera-Lösung passen, würden sie nur verziehen: abwählen
    const off = dropMisfits(p, res.solution);
    scheduleSolve(p);
    markDirty();
    close();
    refresh();
    toast(tr(`${displayName(p)}: ${pts.length} Kamera-Punkte übernommen`) + (off ? ` · ${tr(`${off} grobe Punkte abgewählt`)}` : ''));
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
        el('p', {}, 'Kamera-App öffnen, Code scannen, die Warnung zum Zertifikat einmal bestätigen und „Kamera freigeben“ tippen. Handy und Rechner müssen im selben WLAN sein, Internet ist nicht nötig.'),
        el('code', {}, s.url),
        s.addresses?.length > 1 ? el('select', { onchange: (e) => openPhone(e.target.value), 'aria-label': 'Netzwerk' }, ...s.addresses.map((a) => el('option', { value: a.address, selected: a.address === s.ip }, `${a.name} · ${a.address}`))) : null)));
  }
  function focusBar(label = 'Schärfe') {
    return el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, label), h.infoBtn('Bestwert der letzten Sekunden = voller Balken')),
      el('div', { class: 'ctl' }, el('div', { class: 'meter big cam-focus', id: 'camFocus', style: 'width:100%' }, el('i'))));
  }
  const pname = (id) => displayName(S.project.projectors.find((x) => x.id === id));

  function globalSetupStep() {
    const outputsOk = S.openOutputs?.size > 0, n = calibrated().length;
    const camRow = W.simulated ? null : el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, 'Kamera')),
      el('div', { class: 'ctl' }, el('select', { onchange: (e) => chooseCamera(e.target.value) }, ...cameraOptions())));
    const notes = [];
    if (!n) notes.push('Erst Projektoren kalibrieren, von Hand oder mit Kamera. Grobe Lösungen reichen.');
    if (!outputsOk) notes.push('Die Ausgänge sind geschlossen. Zum Messen müssen die Projektoren Bild bekommen.');
    return [
      el('h1', {}, 'Alle Projektoren ausgleichen'),
      el('p', { class: 'lead' }, W.sessions.length
        ? 'Kamera an einen neuen Standort stellen, so dass sie andere Projektoren oder deren Überschneidungen sieht.'
        : 'Kamera fest aufstellen (Stativ), am besten so, dass sie Teile mehrerer Projektoren und ihre Überschneidungen sieht. Alle kalibrierten Projektoren zeigen jetzt ein Schachbrett.'),
      preview(),
      el('div', { class: 'group' }, camRow,
        el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, 'Projektoren'),
          h.infoBtn('Pro Standort werden alle Projektoren gemessen, die die Kamera sieht. Danach werden alle Projektoren und alle Kamera-Standorte gemeinsam gelöst. Wo sich Bilder überschneiden, passen sie danach genau zueinander, und Fehler wandern nicht mehr von einem Projektor zum nächsten.')),
          el('div', { class: 'ctl' }, el('span', { class: 'muted' }, tr(`${n} kalibriert`)))),
        el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, 'Messung'),
          h.infoBtn('Nacheinander: jeder Projektor, den die Kamera sieht, zeigt seine Streifenmuster einzeln. Gleichzeitig: Die Kamera kann irgendwohin zeigen. Ein kurzer Durchgang ermittelt, welche Projektoren sie wo sieht. Projektoren, deren Bilder sich im Kamerabild nicht berühren, zeigen ihre Muster dann zusammen, sich überschneidende wechseln sich ab, alle anderen bleiben dunkel. Gleich genau und schneller, sobald die Kamera mehr als zwei Projektoren sieht. Gilt für diesen Rechner.')),
          el('div', { class: 'ctl' }, el('div', { class: 'seg', id: 'segCamAll' },
            ...[[false, 'Nacheinander'], [true, 'Gleichzeitig']].map(([v, t]) => el('button', { class: allAtOnce() === v ? 'on' : '', onclick: () => { store(ALL_KEY, v); render(); } }, t))))),
        el('div', { class: 'r sw' }, el('div', { class: 'lbl' }, el('span', {}, 'Überlappungen mitmessen'),
          h.infoBtn('Nutzt dieselben Aufnahmen, um nach dem Ausgleich auch die Überlappungen nachzumessen, wie „Überlappungen nachmessen“ in der Feinkorrektur. Das Ergebnis kommt beim Übernehmen in die Feinkorrektur, nur in den Überlappungen und weich auslaufend. Feinkorrektur von Hand bleibt unverändert. Gilt für diesen Rechner.')),
          el('div', { class: 'ctl' }, el('input', { type: 'checkbox', class: 'switch', id: 'swCamOverlap', checked: withOverlap(), onchange: (e) => store(OV_KEY, e.target.checked) }))),
        focusBar(), fastRow()),
      notes.length ? el('div', { class: 'notes cam-notes' }, ...notes.map((t) => el('div', {}, ic('alert', 14), el('span', {}, t)))) : null,
      !outputsOk ? el('button', { class: 'btn', onclick: async () => { await toggleOutputs(true); render(); showAim(); } }, 'Ausgänge öffnen') : null,
      W.message ? el('p', { class: 'lead tune-msg bad' }, W.message) : null,
    ];
  }
  function globalResultStep() {
    const res = W.result;
    let anyHand = false;
    const rows = calibrated().map((p) => {
      const r = res?.results?.[p.id];
      const o = res?.overlap?.ok ? res.overlap.results[p.id] : null;
      const hc = r?.ok ? handCheck(p, r.solution) : null;
      if (hc) anyHand = true;
      const sub = !r ? 'von keinem Standort gesehen' : !r.ok ? r.message : tr(`um ${nf(r.shift?.rms ?? 0, 1)} px verschoben · ${Math.round(r.report.filled * 100)} % abgedeckt`) + (hc ? ` · ${tr(`Punkte von Hand ${nf(hc.rms, 1)} px`)}` : '');
      // mitgemessene Überlappung als zweite Zeile rechts (vorher → mit Korrektur)
      return el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, displayName(p), el('span', { class: 'sub' }, sub))),
        el('div', { class: 'ctl' }, el('span', { class: 'muted', style: 'text-align:right;white-space:nowrap' }, r?.ok ? tr(`Fehler ${nf(r.solution.rms, 2)} px`) : '–',
          r?.ok && o?.ok ? el('br') : null, r?.ok && o?.ok ? tr(`Überlappung ${nf(o.before.rms, 1)} → ${nf(o.after.rms, 1)} px`) : null)));
    });
    const unseen = calibrated().filter((p) => !res?.results?.[p.id]).length;
    const tips = [];
    if (unseen) tips.push('Projektoren ohne Messung bleiben, wie sie sind. Für sie einen weiteren Standort hinzufügen.');
    if (res?.ok && res.camRms > 1.5) tips.push(tr(`Kamera-Bilder passen nicht gut zusammen (${nf(res.camRms, 1)} px). Stand die Kamera bei jeder Messung fest?`));
    const left = W.sessions.at(-1)?.skipped;
    if (left?.length) tips.push(tr(`Schnelle Messung war bei ${left.join(', ')} nicht sicher, an diesem Standort ausgelassen.`));
    if (res?.ok && W.sessions.length === 1) tips.push('Mit weiteren Standorten wird der Ausgleich genauer, besonders an den Bildrändern.');
    if (res?.ok && res.overlap && !res.overlap.ok) tips.push('Überlappungen wurden nicht gemessen: An keinem Standort hat die Kamera eine Stelle gesehen, an der sich zwei Projektorbilder überschneiden.');
    const last = W.sessions.at(-1);
    return [
      el('h1', {}, 'Ergebnis'),
      el('div', { class: `status ${res?.ok && !tips.length ? 'ok' : 'warn'}` },
        el('div', { class: 'head' }, el('div', { class: 'ic-wrap' }, ic(res?.ok ? 'check' : 'alert', 16)),
          el('div', {}, el('b', {}, res?.ok ? tr(`${Object.values(res.results).filter((r) => r.ok).length} Projektoren ausgeglichen`) : 'Keine Lösung'),
            el('span', {}, res?.ok ? tr(`${W.sessions.length} Kamera-Standort(e) · Kamera ${nf(res.camRms, 2)} px`) : res?.message || '')))),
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
      h.infoBtn('Einschalten, wenn Belichtung, Fokus und Weißabgleich an der Kamera fest eingestellt sind, z. B. Spiegelreflexkamera im manuellen Modus. Projection Studio stellt dann nichts an der Kamera ein, misst die Verzögerung kürzer und zeigt die feinen Streifenmuster ohne Umkehrung, also etwa ein Drittel weniger Muster mit je einem Kamerabild. Etwa doppelt so schnell wie „Schnell messen“ allein, das dafür eingeschaltet sein muss. Regelt die Kamera doch nach oder ist das Bild nicht sicher genug, wird automatisch wie gewohnt gemessen. Gilt für diesen Rechner.')),
      el('div', { class: 'ctl' }, el('input', { type: 'checkbox', class: 'switch', id: 'swCamSteady', checked: steadyEnabled(), onchange: (e) => setSteadyEnabled(e.target.checked) })));
  }
  function fastSwitch() {
    const mode = fastMode();
    return el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, 'Schnell messen'),
      h.infoBtn('Zeigt die Streifenmuster im Takt der Kamera, statt nach jedem Muster die ganze Verzögerung von Ausgang, Controller, Projektor und Kamera abzuwarten. Etwa doppelt bis dreimal so schnell, gleich genau. An: Ist die schnelle Messung bei einem Projektor nicht sicher, wird nur dieser normal gemessen, der nächste wieder schnell. Immer: Es wird nie normal nachgemessen. Ein Projektor, bei dem die schnelle Messung zweimal nicht sicher war, wird beim Ausgleich an diesem Standort ausgelassen. Gilt für diesen Rechner.')),
      el('div', { class: 'ctl' }, el('div', { class: 'seg', id: 'segCamFast' },
        ...[['0', 'Aus'], ['1', 'An'], ['2', 'Immer']].map(([v, t]) => el('button', { class: mode === v ? 'on' : '', 'data-fast': v, onclick: () => { setFastMode(v); render(); } }, t)))));
  }
  function startRow(p) {
    const n = p.points.filter((x) => x.enabled !== false && x.world && x.image).length;
    return el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, 'Start'),
      h.infoBtn('Start sind die Punkte von Hand dieses Projektors. 4 reichen, auch wenn sie ungenau sind. Projektor und Kamera werden dann gemeinsam gelöst, jeder weitere Kamera-Standort macht das Ergebnis genauer.')),
      el('div', { class: 'ctl' }, el('span', { class: 'muted' }, tr(`${n} Punkte von Hand`))));
  }
  function overlapSetupStep() {
    const outputsOk = S.openOutputs?.size > 0, n = calibrated().length;
    const camRow = W.simulated ? null : el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, 'Kamera')),
      el('div', { class: 'ctl' }, el('select', { onchange: (e) => chooseCamera(e.target.value) }, ...cameraOptions())));
    const notes = [];
    if (n < 2) notes.push('Erst mindestens zwei Projektoren kalibrieren.');
    if (!outputsOk) notes.push('Die Ausgänge sind geschlossen. Zum Messen müssen die Projektoren Bild bekommen.');
    return [
      el('h1', {}, 'Überlappungen nachmessen'),
      el('p', { class: 'lead' }, W.sessions.length
        ? 'Kamera auf die nächste Überlappung richten. Jede Überlappung, die die Kamera sieht, wird genauer.'
        : 'Kamera fest aufstellen und auf eine Stelle richten, an der sich zwei oder mehr Projektorbilder überschneiden. Je näher und schärfer, desto genauer.'),
      preview(),
      el('div', { class: 'group' }, camRow,
        el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, 'Projektoren'),
          h.infoBtn('Misst, wo jeder Projektor in den Überlappungen wirklich auftrifft, und gleicht die Reste aus, die die Kalibrierung nicht erfasst (Linse, Spiegel, Modell). Das Ergebnis kommt in die Feinkorrektur, nur in den Überlappungen und weich auslaufend. Kalibrierung und Feinkorrektur von Hand bleiben unverändert.')),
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
    if (res?.ok && Object.values(res.results).some((r) => r.ok && r.measured < 0.6)) tips.push('Teile der Überlappungen hat die Kamera nicht gesehen, dort bleibt es wie bisher. Für sie einen weiteren Standort hinzufügen.');
    if (res?.ok && Object.values(res.results).some((r) => !r.ok && r.big)) tips.push('Ein Projektor weicht stark ab. Erst „Alle ausgleichen …“ (Gesamtausgleich), dann die Überlappungen nachmessen.');
    const last = W.sessions.at(-1);
    return [
      el('h1', {}, 'Ergebnis'),
      el('div', { class: `status ${res?.ok && !tips.length ? 'ok' : 'warn'}` },
        el('div', { class: 'head' }, el('div', { class: 'ic-wrap' }, ic(res?.ok ? 'check' : 'alert', 16)),
          el('div', {}, el('b', {}, res?.ok ? tr(`${okN} Projektoren in den Überlappungen angepasst`) : 'Keine Lösung'),
            el('span', {}, res?.ok ? tr(`${W.sessions.length} Kamera-Standort(e)`) : res?.message || '')),
          res?.ok ? h.infoBtn('Mittlere Abweichung in den Überlappungen zwischen Bildinhalt und gemessener Stelle, vorher und mit Korrektur, in Projektorpixeln. Unter 1 px ist sehr gut.') : null)),
      el('div', { class: 'group' }, ...rows),
      last ? resultMaps(last, null, null) : null,
      tips.length ? el('div', { class: 'notes cam-notes' }, ...tips.map((t) => el('div', {}, ic('alert', 14), el('span', {}, t)))) : null,
    ];
  }
  function setupStep() {
    if (W.overlap) return overlapSetupStep();
    if (W.global) return globalSetupStep();
    const p = target();
    const outputsOk = S.openOutputs?.size > 0;
    const camRow = W.simulated ? null : el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, 'Kamera')),
      el('div', { class: 'ctl' }, el('select', { onchange: (e) => chooseCamera(e.target.value) }, ...cameraOptions())));
    const ctl = W.controls;
    const notes = [];
    if (!hasStart()) notes.push('Erst 4 grobe Punkte von Hand setzen. Sie müssen nicht genau sein, die Kamera übernimmt die Feinarbeit.');
    if (!outputsOk) notes.push('Die Ausgänge sind geschlossen. Zum Messen müssen die Projektoren Bild bekommen.');
    if (W.source && !W.simulated && !ctl.exposure) notes.push('Die Belichtung dieser Kamera lässt sich nicht feststellen. Raum abdunkeln, dann ist das Ergebnis trotzdem gut.');
    return [
      el('h1', {}, tr(`${displayName(p)} mit Kamera kalibrieren`)),
      el('p', { class: 'lead' }, W.sessions.length
        ? 'Kamera an einen neuen Standort stellen, so dass sie den fehlenden Teil des Projektorbilds sieht. Etwas Überschneidung mit dem vorigen Standort ist gut.'
        : 'Kamera fest aufstellen (Stativ), so dass sie möglichst viel von diesem Projektor sieht. Er zeigt jetzt ein Schachbrett. Sieht die Kamera nicht alles, kommen danach weitere Standorte dazu.'),
      preview(),
      el('div', { class: 'group' }, camRow, startRow(p), focusBar(), fastRow(),
        ctl.autofocus ? el('div', { class: 'r' }, el('div', { class: 'lbl' }), el('div', { class: 'ctl' }, el('button', { class: 'btn', onclick: async () => { await W.source.autofocus(); W.best = 0; } }, 'Kamera scharfstellen'))) : null),
      notes.length ? el('div', { class: 'notes cam-notes' }, ...notes.map((t) => el('div', {}, ic('alert', 14), el('span', {}, t)))) : null,
      !outputsOk ? el('button', { class: 'btn', onclick: async () => { await toggleOutputs(true); render(); showAim(); } }, 'Ausgänge öffnen') : null,
      W.message ? el('p', { class: 'lead tune-msg bad' }, W.message) : null,
    ];
  }
  function updateProgress() {
    const pr = W.progress, t = document.getElementById('camProgText'), b = document.getElementById('camProg');
    if (t && pr) t.textContent = pr.text;
    if (b && pr) b.firstChild.style.clipPath = `inset(0 ${(100 - pr.value * 100).toFixed(1)}% 0 0)`;
  }
  function measureStep() {
    if (W.blur) return blurStep();
    if (W.computing) return [
      el('h1', {}, 'Rechnet …'),
      el('p', { class: 'lead' }, 'Die Aufnahmen sind fertig, die Projektoren sind wieder dunkel. Jetzt wird gerechnet. Je nach Zahl der Projektoren und Standorte dauert das einige Sekunden bis etwa eine Minute.'),
      el('div', { class: 'meter big cam-prog busy', id: 'camProg', role: 'progressbar', 'aria-label': 'Rechnet' }, el('i')),
      el('p', { class: 'lead tune-msg', id: 'camProgText' }, W.progress?.text || ''),
    ];
    return [
      el('h1', {}, 'Misst …'),
      el('p', { class: 'lead' }, W.groups
        ? tr(`Die Kamera sieht ${W.groups.flat().length} Projektoren. Was sich im Kamerabild nicht berührt, zeigt seine Streifenmuster gleichzeitig: ${W.groups.length} Durchgänge. Kamera nicht bewegen, Licht nicht verändern.`)
        : 'Die Projektoren zeigen nacheinander Streifenmuster. Kamera nicht bewegen, Licht nicht verändern.'),
      // Live-Bild der Kamera auch beim Messen: eigenes Video am selben Stream, kostet keine Rechenzeit
      W.source?.video ? preview() : null,
      el('div', { class: 'meter big cam-prog', id: 'camProg' }, el('i')),
      el('p', { class: 'lead tune-msg', id: 'camProgText' }, W.progress?.text || ''),
      W.message ? el('p', { class: 'lead tune-msg' }, W.message) : null,
    ];
  }
  function blurStep() {
    const b = W.blur, name = displayName(b.projector);
    const cam = W.controls.autofocus && b.cameraTried;
    return [
      el('h1', {}, 'Bild ist unscharf'),
      el('p', { class: 'lead' }, cam
        ? tr(`Die Kamera hat neu scharfgestellt, das hat nicht geholfen. Wahrscheinlich ist ${name} unscharf: Fokusring am Projektor drehen, bis der Balken ganz voll ist.`)
        : W.controls.focus || W.controls.autofocus
          ? tr(`${name} oder die Kamera ist unscharf. Erst den Fokusring am Projektor drehen, bis der Balken voll ist. Hilft das nicht, „Kamera scharfstellen“.`)
          : tr(`${name} oder die Kamera ist unscharf. Fokusring am Projektor drehen, bis der Balken voll ist. Hilft das nicht, die Kamera näher heran oder an ihrem Objektiv scharfstellen.`)),
      preview(),
      el('div', { class: 'group' }, focusBar(),
        el('div', { class: 'r' }, el('div', { class: 'lbl' }, el('span', {}, 'Gemessen')), el('div', { class: 'ctl' }, el('span', { class: 'muted' }, tr(`Kontrast feiner Streifen ${Math.round(b.sharp * 100)} % (gut ab ${Math.round(SHARP_LIMIT * 100)} %)`)))),
        W.controls.autofocus ? el('div', { class: 'r' }, el('div', { class: 'lbl' }), el('div', { class: 'ctl' }, el('button', { class: 'btn', onclick: async () => { await W.source.autofocus(); W.best = 0; } }, 'Kamera scharfstellen'))) : null),
    ];
  }
  function resultStep() {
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
    if (vals.filter((v) => v < SHARP_LIMIT).length > 0.25 * vals.length) tips.push('Teile des Bilds sind unscharf. Projektorfokus auf die Mitte der Fläche stellen.');
    if (ok && res.joint?.camRms > 1.5) tips.push(tr(`Kamera und Projektor passen nicht gut zusammen (${nf(res.joint.camRms, 1)} px). Stand die Kamera fest? Sonst die groben Punkte prüfen.`));
    for (const t of rep?.tips || []) tips.push(t);
    const hc = ok ? handCheck(p, res.solution) : null;
    const good = ok && res.solution.rms < 3 && !tips.length && !hc?.off;
    return [
      el('h1', {}, 'Ergebnis'),
      el('div', { class: `status ${good ? 'ok' : 'warn'}` },
        el('div', { class: 'head' }, el('div', { class: 'ic-wrap' }, ic(ok ? 'check' : 'alert', 16)),
          el('div', {}, el('b', {}, ok ? tr(`Passung ${nf(res.solution.rms, 1)} px`) : 'Keine Lösung'),
            el('span', {}, ok ? tr(`${Math.round(rep.filled * 100)} % des Bilds gemessen · ${W.sessions.length} Kamera-Standort(e)`) : res?.message || '')),
          ok ? h.infoBtn(tr(`Passung: mittlere Abweichung zwischen Kamera-Messung und Lösung im Projektorbild. Sie zeigt, wie gut die Messung in sich passt, nicht, ob das Bild im Raum sitzt. Das zeigen nur Punkte von Hand. ${res.used} Punkte verwendet, ${res.dropped} Ausreißer verworfen.`)) : null)),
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
          ? 'Kamerabild vom letzten Standort. Grün: scharf. Orange: noch brauchbar. Rot: unscharf, dort wird gröber gemessen. Meist hilft der Fokusring am Projektor. Stellen ohne Projektorlicht bleiben ohne Farbe.'
          : cov
            ? 'Oben das ganze Projektorbild, darunter dieselben Kacheln auf dem 3D-Modell. Grün: hier hat die Kamera gemessen. Grau: noch keine Messung, dort wird die Lösung nur hochgerechnet. Für graue Stellen einen weiteren Kamera-Standort hinzufügen. Die Zahlen zeigen die Kamera-Standorte. Ziehen dreht das Modell, Doppelklick stellt die Ansicht zurück.'
            : 'Gemessene Flächen aller Projektoren auf dem 3D-Modell, Rand in Projektorfarbe. Grün: hier hat die Kamera gemessen. Grau: noch keine Messung. Die Zahlen zeigen die Kamera-Standorte. Ziehen dreht das Modell, Doppelklick stellt die Ansicht zurück.')),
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
    const canMeasure = !!W.source && (W.global ? calibrated().length > (W.overlap ? 1 : 0) : hasStart()) && S.openOutputs?.size > 0;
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
      el('div', { class: 'foot' }, el('div', { class: 'dots' }, ...['setup', 'measure', 'result'].map((s) => el('i', { class: s === W.step ? 'on' : '' }))), ...foot.filter(Boolean))));
    updateProgress();
  }

  return { open, openGlobal, openOverlap, close, cancel, render, onShown, useSource, state: W };
}
