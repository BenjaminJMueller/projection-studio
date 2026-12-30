// Electron-Hauptprozess: Fenster, Bildschirme, Dateien.
import { app, BrowserWindow, ipcMain, screen, dialog, Menu, nativeTheme, shell, safeStorage } from 'electron';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import dgram from 'node:dgram';
import { oscMessage } from '../core/osc.js';
import { pjlinkRun } from './pjlink.js';
import { sendDmx } from './dmxOut.js';
import { checkForUpdates, updatesEnabled, cancelUpdate } from './updater.js';
import { execFile, spawn } from 'node:child_process';
import { tr, setLang, getLang, LANGS } from '../shared/i18n.js';
import { macWarpScript, warpLanded } from './cursor.js';
import { startMeasureServer, stopMeasureServer, phoneRecord, phoneMessage, startPhoneCamera, phoneCameraAnswer } from './measureServer.js';
import { startMaster, startClient } from './cluster.js';
import { countsEvent, createDisplayGuard, relevantMetrics, sameRect } from './displayGuard.js';
import { isProjectFile, projectFileFromArgs } from '../shared/projectFile.js';
import { probeMedia } from '../shared/mediainfo.js';
import os from 'node:os';
import crypto from 'node:crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..', '..');
const isMac = process.platform === 'darwin';

let mainWin = null;

// ---------------- Projektdatei per Doppelklick öffnen (.psproj, auch ältere .json über „Öffnen mit“)
// Nur eine Instanz: ein zweiter Start (Windows-Doppelklick bei laufender App) gibt seine Datei hierher weiter.
// Die Sperre gilt je Benutzerdaten-Ordner, Tests mit eigenem --user-data-dir laufen weiter parallel.
if (!app.requestSingleInstanceLock()) app.exit(0);
// Handy als Kamera (WebRTC im lokalen Netz, ohne Internet): eigene Adressen nicht hinter mDNS-Namen
// verstecken, sonst muss das Handy sie erst auflösen. Betrifft nur Verbindungen, die die App selbst aufbaut.
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');
/** Datei, die geöffnet werden soll, bevor das Fenster bereit ist. */
let pendingProject = projectFileFromArgs(process.argv);
let rendererReady = false;
function openProjectFile(file) {
  if (!isProjectFile(file)) return;
  if (mainWin && rendererReady) {
    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.focus();
    mainWin.webContents.send('project:open', file);
  } else pendingProject = file;
}
// macOS meldet Doppelklick und Ziehen aufs Dock-Symbol hier, auch schon vor app.whenReady.
app.on('open-file', (e, file) => {
  e.preventDefault();
  openProjectFile(file);
});
app.on('second-instance', (_e, argv) => {
  const file = projectFileFromArgs(argv);
  if (file) openProjectFile(file);
  else if (mainWin) {
    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.focus();
  }
});
// Der Renderer holt die Datei beim Start ab (statt der letzten Sitzung) und bekommt spätere per Nachricht.
ipcMain.handle('project:pending', () => {
  rendererReady = true;
  const f = pendingProject;
  pendingProject = null;
  return f;
});
// Zuletzt benutzt: Dock-Menü (macOS) und Sprungliste (Windows)
ipcMain.handle('project:recent', (_e, file) => { if (isProjectFile(file)) app.addRecentDocument(file); });
// Rückfrage bei ungesicherten Änderungen: 0 Speichern, 1 Nicht speichern, 2 Abbrechen
ipcMain.handle('dialog:unsaved', async (_e, name) => {
  const r = await dialog.showMessageBox(mainWin, {
    type: 'warning',
    message: name ? tr('Änderungen an „{0}“ speichern?').replace('{0}', name) : tr('Änderungen speichern?'),
    detail: tr('Sonst gehen die Änderungen seit dem letzten Speichern verloren.'),
    buttons: [tr('Speichern'), tr('Nicht speichern'), tr('Abbrechen')],
    defaultId: 0,
    cancelId: 2,
  });
  return r.response;
});

// Sprache: Deutsch ist Standard, die Wahl liegt in userData/settings.json
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
async function loadSettings() {
  try { return JSON.parse(await fs.readFile(settingsFile(), 'utf8')); } catch { return {}; }
}
async function changeLang(l) {
  setLang(l);
  const s = await loadSettings();
  s.lang = getLang();
  await fs.writeFile(settingsFile(), JSON.stringify(s)).catch(() => {});
  buildMenu();
  mainWin?.webContents.send('lang:changed', getLang());
}
/** displayId -> BrowserWindow */
const outputWins = new Map();

/** Windows: Fensterschaltflächen in der Farbe der Werkzeugleiste (--bg-bar in styles.css), hell und dunkel. */
const overlayColors = () => (nativeTheme.shouldUseDarkColors ? { color: '#2a2a2c', symbolColor: '#f2f2f4', height: 51 } : { color: '#ececef', symbolColor: '#1d1d1f', height: 51 });
if (process.platform === 'win32') nativeTheme.on('updated', () => { if (mainWin && !mainWin.isDestroyed()) mainWin.setTitleBarOverlay(overlayColors()); });

function createMainWindow() {
  mainWin = new BrowserWindow({
    width: 1600,
    height: 1000,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1c1c1e' : '#ffffff',
    title: 'Projection Studio',
    // Native Fensterleiste in die Werkzeugleiste integrieren (macOS: Ampel links, Windows: Schaltflächen rechts)
    ...(isMac
      ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 15 } }
      : process.platform === 'win32'
        ? { titleBarStyle: 'hidden', titleBarOverlay: overlayColors() }
        : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: false,
    },
  });
  mainWin.loadFile(path.join(ROOT, 'src', 'renderer', 'index.html'));
  // Nach einem Neuladen (Ansicht → Neu laden) holt der Renderer seine Datei wieder selbst ab.
  mainWin.webContents.on('did-start-loading', () => { rendererReady = false; });
  mainWin.on('closed', () => {
    mainWin = null;
    rendererReady = false;
    for (const w of outputWins.values()) if (!w.isDestroyed()) w.close();
    outputWins.clear();
  });
}

function listDisplays() {
  const primary = screen.getPrimaryDisplay();
  return screen.getAllDisplays().map((d, i) => ({
    id: d.id,
    index: i + 1,
    label: d.label || tr(`Bildschirm ${i + 1}`),
    bounds: d.bounds,
    scaleFactor: d.scaleFactor,
    pixelSize: { width: Math.round(d.bounds.width * d.scaleFactor), height: Math.round(d.bounds.height * d.scaleFactor) },
    hz: d.displayFrequency ? Math.round(d.displayFrequency) : null,
    primary: d.id === primary.id,
    unstable: guardBlocks(d.id),
  }));
}

function openOutput(displayId, outputName) {
  const d = screen.getAllDisplays().find((x) => x.id === displayId);
  if (!d) return { ok: false, error: 'Bildschirm nicht gefunden' };
  // Bildschirm meldet sich gerade ständig neu an: kein Vollbild öffnen, sonst flackern Dock und Menüleiste
  if (guardBlocks(displayId)) return { ok: false, error: 'unstable' };
  let win = outputWins.get(displayId);
  if (win && !win.isDestroyed()) {
    win.webContents.send('output:config', { outputName });
    return { ok: true };
  }
  win = new BrowserWindow({
    x: d.bounds.x,
    y: d.bounds.y,
    width: d.bounds.width,
    height: d.bounds.height,
    frame: false,
    show: false,
    backgroundColor: '#000000',
    enableLargerThanScreen: true,
    hasShadow: false,
    title: `Ausgang ${outputName}`,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: false,
      backgroundThrottling: false,
    },
  });
  win.loadFile(path.join(ROOT, 'src', 'output', 'output.html'), { query: { display: String(displayId), name: outputName } });
  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return;
    const now = screen.getAllDisplays().find((x) => x.id === displayId);
    if (!now) { win.close(); return; }
    win.setBounds(now.bounds);
    if (isMac) win.setSimpleFullScreen(true);
    else win.setFullScreen(true);
    win.showInactive();
    mainWin?.focus();
  });
  win.on('closed', () => {
    outputWins.delete(displayId);
    mainWin?.webContents.send('output:closed', { displayId });
  });
  outputWins.set(displayId, win);
  return { ok: true };
}

function closeOutput(displayId) {
  if (outputWins.has(displayId)) lastOutputAt = Date.now();
  const w = outputWins.get(displayId);
  if (w && !w.isDestroyed()) w.close();
  outputWins.delete(displayId);
}

// ---------------- Bildschirmänderungen
// Ein Signal, das bei 60 Hz nicht stabil ist, lässt den Bildschirm im Sekundentakt neu anmelden.
// Ereignisse werden gebündelt, ein instabiler Bildschirm bekommt kein Vollbild mehr, und die App meldet es einmal.
const displayGuard = createDisplayGuard();
// Überwachung abschaltbar (userData/settings.json, Standard an): manche Controller melden sich auch bei 30 Hz oft neu an,
// ohne dass das Bild stört. Dann bleiben die Ausgänge offen und es gibt keinen Hinweis.
let displayGuardOn = true;
const guardBlocks = (id) => displayGuardOn && displayGuard.isUnstable(id);
async function setDisplayGuardOn(on) {
  displayGuardOn = !!on;
  const s = await loadSettings();
  s.displayGuard = displayGuardOn;
  await fs.writeFile(settingsFile(), JSON.stringify(s)).catch(() => {});
  return displayGuardOn;
}
let lastOutputAt = 0; // wann zuletzt ein Ausgabefenster geschlossen wurde
let displaysTimer = null;
let displaysFirst = 0;
let calmTimer = null;
const refitTimers = new Map();

function sendDisplaysChanged() {
  clearTimeout(displaysTimer);
  displaysTimer = null;
  displaysFirst = 0;
  mainWin?.webContents.send('displays:changed');
  cluster?.displaysChanged?.();
}
/** Renderer erst benachrichtigen, wenn 400 ms Ruhe ist (spätestens nach 2 s). */
function scheduleDisplaysChanged() {
  const now = Date.now();
  if (!displaysFirst) displaysFirst = now;
  clearTimeout(displaysTimer);
  displaysTimer = setTimeout(sendDisplaysChanged, now - displaysFirst > 2000 ? 0 : 400);
}
function displayEvent(id, kind, outputIds = [...outputWins.keys()]) {
  // ohne offene Ausgänge nichts zählen: dann kann nichts flackern, und eine Warnung wäre nur störend
  if (!displayGuardOn || !countsEvent({ kind, id, outputIds, lastOutputAt })) { scheduleDisplaysChanged(); return 'ok'; }
  const r = displayGuard.note(id);
  if (r === 'unstable') {
    const d = screen.getAllDisplays().find((x) => x.id === id);
    // Vollbild auf diesem Bildschirm beenden, damit die App bedienbar bleibt
    if (displayGuard.isUnstable('*')) for (const k of [...outputWins.keys()]) closeOutput(k);
    else closeOutput(id);
    mainWin?.webContents.send('displays:unstable', {
      id,
      label: d?.label || null,
      hz: d?.displayFrequency ? Math.round(d.displayFrequency) : null,
      pixelSize: d ? { width: Math.round(d.bounds.width * d.scaleFactor), height: Math.round(d.bounds.height * d.scaleFactor) } : null,
    });
  }
  if (r !== 'ok') {
    clearTimeout(refitTimers.get(id));
    refitTimers.delete(id);
    // nach der Ruhephase einmal neu einlesen
    clearTimeout(calmTimer);
    const at = displayGuard.calmAt();
    if (at != null) calmTimer = setTimeout(scheduleDisplaysChanged, Math.max(0, at - Date.now()) + 50);
  }
  scheduleDisplaysChanged();
  return r;
}
/** Ausgabefenster nach geänderter Auflösung oder Anordnung wieder bildschirmfüllend setzen, nur wenn es nicht mehr passt. */
function refitOutput(id) {
  if (!outputWins.has(id)) return;
  clearTimeout(refitTimers.get(id));
  refitTimers.set(id, setTimeout(() => {
    refitTimers.delete(id);
    const w = outputWins.get(id);
    const d = screen.getAllDisplays().find((x) => x.id === id);
    if (!w || w.isDestroyed() || !d || guardBlocks(id)) return;
    if (sameRect(w.getBounds(), d.bounds)) return;
    if (isMac) { w.setSimpleFullScreen(false); w.setBounds(d.bounds); w.setSimpleFullScreen(true); } else { w.setFullScreen(false); w.setBounds(d.bounds); w.setFullScreen(true); }
  }, 300));
}

// ---------------- Mehrrechner-Verbund (Rolle je Rechner in settings.json: solo, master, client)
let cluster = null;
let clusterCfg = { role: 'solo', id: '', master: null };
const clusterEvent = (ev) => {
  if (ev.type === 'outputEvent') { mainWin?.webContents.send('output:event', { ...ev.msg, host: ev.host }); return; }
  if (ev.type === 'target') { clusterCfg.master = ev.address; saveClusterCfg(); }
  mainWin?.webContents.send('cluster:event', ev);
};
async function saveClusterCfg() {
  const s = await loadSettings();
  s.cluster = clusterCfg;
  await fs.writeFile(settingsFile(), JSON.stringify(s)).catch(() => {});
}
/** Ausgaberechner: genau diese Ausgabefenster offen halten. */
function clusterOpenOutputs(want) {
  const keep = new Set(want.map((w) => w.displayId));
  for (const id of [...outputWins.keys()]) if (!keep.has(id)) closeOutput(id);
  for (const w of want) openOutput(w.displayId, w.outputId);
}
function startCluster() {
  cluster?.stop();
  cluster = null;
  const name = os.hostname().replace(/\.local$/, '');
  if (clusterCfg.role === 'master') cluster = startMaster({ name, onEvent: clusterEvent });
  else if (clusterCfg.role === 'client') {
    cluster = startClient({
      id: clusterCfg.id, name, cacheDir: path.join(app.getPath('userData'), 'cluster-cache'), target: clusterCfg.master,
      displays: () => listDisplays().map(({ id, label, pixelSize, primary }) => ({ id, label, pixelSize, primary })),
      openOutputs: clusterOpenOutputs,
      toOutputs: (msg) => { for (const w of outputWins.values()) if (!w.isDestroyed()) w.webContents.send('state:update', msg); },
      onEvent: clusterEvent,
    });
  }
}
const clusterInfo = () => ({
  role: clusterCfg.role, id: clusterCfg.id, name: os.hostname().replace(/\.local$/, ''),
  clients: clusterCfg.role === 'master' ? cluster?.clients() || [] : [],
  status: clusterCfg.role === 'client' ? cluster?.status() : null,
  problem: clusterCfg.role === 'master' ? cluster?.problem() : null,
  mac: isMac,
  masters: clusterCfg.role === 'client' ? cluster?.masters() || [] : [],
});
ipcMain.handle('cluster:get', () => clusterInfo());

// macOS-Firewall: eingehende Verbindungen zum Hauptrechner (TCP 47810/47812) brauchen eine Freigabe
const FW = '/usr/libexec/ApplicationFirewall/socketfilterfw';
const appBundle = () => path.resolve(process.execPath, '..', '..', '..');
const fwRun = (args) => new Promise((resolve) => execFile(FW, args, { timeout: 5000 }, (_e, out) => resolve(String(out || ''))));
async function firewallStatus() {
  if (!isMac || !app.isPackaged) return null;
  const [g, b, a] = await Promise.all([fwRun(['--getglobalstate']), fwRun(['--getblockall']), fwRun(['--getappblocked', appBundle()])]);
  const on = /enabled/i.test(g) && !/disabled/i.test(g);
  const blockAll = /enabled/i.test(b) && !/disabled/i.test(b);
  const app2 = /permitted|allow/i.test(a) ? 'allowed' : /block/i.test(a) ? 'blocked' : 'unknown';
  return { on, blockAll, app: app2, ok: !on || (!blockAll && app2 === 'allowed') };
}
ipcMain.handle('cluster:firewall', () => firewallStatus());
ipcMain.handle('cluster:firewallAllow', async () => {
  const st = await firewallStatus();
  if (!st || st.ok) return st;
  const q = (x) => `'${x.replace(/'/g, "'\\''")}'`;
  const cmd = [st.blockAll ? `${FW} --setblockall off` : null, `${FW} --add ${q(appBundle())}`, `${FW} --unblockapp ${q(appBundle())}`].filter(Boolean).join('; ');
  const script = `do shell script "${cmd.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}" with administrator privileges`;
  await new Promise((resolve) => execFile('/usr/bin/osascript', ['-e', script], () => resolve()));
  return firewallStatus();
});
ipcMain.handle('cluster:localNetworkSettings', () => shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork'));
ipcMain.handle('cluster:setRole', async (_e, role) => {
  if (!['solo', 'master', 'client'].includes(role)) return clusterInfo();
  for (const id of [...outputWins.keys()]) closeOutput(id);
  clusterCfg.role = role;
  await saveClusterCfg();
  startCluster();
  return clusterInfo();
});
ipcMain.handle('cluster:connect', (_e, address) => { if (clusterCfg.role === 'client') cluster?.connect(String(address || '').trim() || null); return clusterInfo(); });
ipcMain.handle('cluster:outputs', (_e, on) => { if (clusterCfg.role === 'master') cluster?.setOutputs(!!on); });
ipcMain.handle('cluster:clearCache', async () => (clusterCfg.role === 'client' ? cluster?.clearCache() : 0));

ipcMain.handle('displays:list', () => listDisplays());
ipcMain.handle('displayGuard:get', () => displayGuardOn);
ipcMain.handle('displayGuard:set', (_e, on) => setDisplayGuardOn(on));
ipcMain.handle('lang:get', () => getLang());
// Raumeinmessung mit dem Handy als Mikrofon
const measureNotify = (ev) => mainWin?.webContents.send('measure:event', ev);
ipcMain.handle('measure:start', async (_e, address) => {
  try { return { ok: true, ...(await startMeasureServer(app.getPath('userData'), measureNotify, address)) }; } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('measure:stop', () => stopMeasureServer());
ipcMain.handle('measure:message', (_e, text) => phoneMessage(text));
ipcMain.handle('measure:record', async (_e, seconds) => {
  try { return { ok: true, ...(await phoneRecord(seconds, () => measureNotify({ type: 'started' }))) }; } catch (e) { return { ok: false, error: e.message }; }
});
// Kamerakalibrierung mit dem Handy als Kamera (gleicher Server, eigene Seite)
ipcMain.handle('phonecam:start', async (_e, address) => {
  try { return { ok: true, ...(await startPhoneCamera(app.getPath('userData'), measureNotify, address)) }; } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('phonecam:answer', (_e, id, sdp) => phoneCameraAnswer(id, sdp));
ipcMain.handle('phonecam:stop', () => stopMeasureServer('cam'));
ipcMain.handle('lang:set', (_e, l) => changeLang(l));

/**
 * Windows: eine PowerShell bleibt offen und bekommt die Positionen über stdin. Der erste Start
 * (Add-Type) dauert etwa eine Sekunde, danach springt die Maus ohne Verzögerung.
 */
let winPs = null;
function winCursor(x, y) {
  if (!winPs || winPs.exitCode != null || winPs.killed) {
    winPs = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command', '-'], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
    winPs.on('error', () => { winPs = null; });
    winPs.stdin.on('error', () => {});
    winPs.stdin.write(`Add-Type -Name M -Namespace W -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);'\r\n`);
    app.once('will-quit', () => winPs?.kill());
  }
  winPs.stdin.write(`[void][W.M]::SetCursorPos(${x}, ${y})\r\n`);
  return true;
}

/**
 * Mauszeiger setzen (x, y in Bildschirmpunkten wie screen.getAllDisplays). Ohne native Erweiterung.
 * Rückgabe { ok, error }. Das Ausgabefenster unter der Stelle bekommt die Position sofort mitgeteilt:
 * es blendet den Systemzeiger aus und zeichnet sein Fadenkreuz sonst erst bei der nächsten Mausbewegung.
 */
ipcMain.handle('cursor:move', (_e, { x, y }) => new Promise((resolve) => {
  x = Number(x); y = Number(y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return resolve({ ok: false, error: 'invalid position' });
  const done = (err, out, errOut) => {
    const r = err ? { ok: false, error: String(errOut || err.message || err).trim().slice(0, 300) } : isMac ? warpLanded(out, x, y) : { ok: true };
    if (r.ok) showCursorOnOutput(x, y);
    else console.warn('cursor:move', x, y, r.error);
    resolve(r);
  };
  if (isMac) {
    // CoreGraphics über JavaScript for Automation, braucht keine Bedienungshilfen-Freigabe
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', macWarpScript(x, y)], { timeout: 5000 }, done);
  } else if (process.platform === 'win32') {
    const p = screen.dipToScreenPoint({ x, y });
    const ok = winCursor(Math.round(p.x), Math.round(p.y));
    if (ok) showCursorOnOutput(x, y);
    resolve(ok ? { ok: true } : { ok: false, error: 'PowerShell' });
  } else {
    execFile('xdotool', ['mousemove', String(Math.round(x)), String(Math.round(y))], { timeout: 5000 }, done);
  }
}));
/** Position an das Ausgabefenster schicken, in dessen Bildschirm sie liegt (Koordinaten im Fenster). */
function showCursorOnOutput(x, y) {
  for (const w of outputWins.values()) {
    if (w.isDestroyed()) continue;
    const b = w.getBounds();
    if (x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height) w.webContents.send('output:cursor', { x: x - b.x, y: y - b.y });
  }
}
ipcMain.handle('output:open', (_e, { displayId, outputName }) => openOutput(displayId, outputName));
ipcMain.handle('output:close', (_e, { displayId }) => closeOutput(displayId));
ipcMain.handle('output:closeAll', () => {
  for (const id of [...outputWins.keys()]) closeOutput(id);
});
ipcMain.handle('output:openIds', () => [...outputWins.keys()]);

// Hauptfenster -> alle Ausgabefenster
ipcMain.on('state:broadcast', (_e, msg) => {
  // Ausgaberechner: die Ausgänge bekommen ihren Zustand vom Hauptrechner, nicht vom eigenen Fenster
  if (clusterCfg.role === 'client') return;
  for (const w of outputWins.values()) if (!w.isDestroyed()) w.webContents.send('state:update', msg);
  if (clusterCfg.role === 'master') cluster?.broadcast(msg);
});
// Ausgabefenster -> Hauptfenster (Maus/Tastatur auf dem Projektor)
ipcMain.on('output:event', (_e, msg) => {
  if (clusterCfg.role === 'client') cluster?.fromOutput(msg);
  mainWin?.webContents.send('output:event', msg);
});
ipcMain.on('output:focusMain', () => mainWin?.focus());
ipcMain.on('update:cancel', () => cancelUpdate());

// Dateien
ipcMain.handle('file:read', async (_e, p, encoding) => {
  const buf = await fs.readFile(p);
  return encoding ? buf.toString(encoding) : buf;
});
ipcMain.handle('file:write', async (_e, p, data, encoding) => {
  await fs.mkdir(path.dirname(p), { recursive: true });
  if (data instanceof Uint8Array || Buffer.isBuffer(data)) await fs.writeFile(p, Buffer.from(data));
  else await fs.writeFile(p, data, encoding || 'utf8');
  return true;
});
// Videodatei untersuchen (Container, Codec, Bildrate): liest nur Dateikopf und Inhaltsverzeichnis
ipcMain.handle('media:probe', async (_e, p) => {
  let h;
  try {
    h = await fs.open(p, 'r');
    const { size } = await h.stat();
    const read = async (o, n) => {
      const b = Buffer.alloc(Math.max(0, Math.min(n, size - o)));
      const { bytesRead } = await h.read(b, 0, b.length, o);
      return new Uint8Array(b.buffer, b.byteOffset, bytesRead);
    };
    return await probeMedia(read, size);
  } catch {
    return null;
  } finally {
    await h?.close();
  }
});
ipcMain.handle('file:exists', async (_e, p) => {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
});
// Titel und Dateityp-Namen kommen deutsch aus dem Renderer und werden hier übersetzt.
const trDialog = (opts) => ({ ...opts, title: tr(opts.title), filters: opts.filters?.map((f) => ({ ...f, name: tr(f.name) })) });
ipcMain.handle('dialog:open', async (_e, opts) => {
  const r = await dialog.showOpenDialog(mainWin, trDialog(opts));
  return r.canceled ? null : r.filePaths;
});
ipcMain.handle('dialog:save', async (_e, opts) => {
  const r = await dialog.showSaveDialog(mainWin, trDialog(opts));
  return r.canceled ? null : r.filePath;
});
ipcMain.handle('app:paths', () => ({
  userData: app.getPath('userData'),
  documents: app.getPath('documents'),
  examples: path.join(ROOT, 'examples'),
  td: path.join(ROOT, 'td'),
}));
ipcMain.handle('shell:showItem', (_e, p) => shell.showItemInFolder(p));

// ---------------- OSC (Live-Verbindung zu TouchDesigner)
const oscSocket = dgram.createSocket('udp4');
ipcMain.handle('osc:send', (_e, { host, port, address, args }) => new Promise((resolve) => {
  const msg = oscMessage(address, args);
  oscSocket.send(msg, port, host || '127.0.0.1', (err) => resolve(err ? { ok: false, error: err.message } : { ok: true, bytes: msg.length }));
}));

// ---------------- DMX (Licht passend zum Bild, siehe renderer/lights.js)
ipcMain.handle('dmx:send', (_e, frame) => sendDmx(frame));
// Solange Licht gesendet wird, darf das Hauptfenster im Hintergrund nicht gebremst werden (Video und Takt laufen dort).
ipcMain.handle('dmx:active', (e, on) => { e.sender.setBackgroundThrottling(!on); });

// ---------------- Projektoren schalten (PJLink, siehe renderer/power.js)
// Das Passwort liegt verschlüsselt in den Rechner-Einstellungen, nie im Projekt. Entschlüsselt wird erst, wenn
// ein Projektor danach fragt (unter macOS kann dabei der Schlüsselbund nachfragen).
let pjPassword = null; // null = noch nicht gelesen
async function pjlinkPassword() {
  if (pjPassword === null) {
    const { pjlink } = await loadSettings();
    try { pjPassword = pjlink ? safeStorage.decryptString(Buffer.from(pjlink, 'base64')) : ''; } catch { pjPassword = ''; }
  }
  return pjPassword;
}
ipcMain.handle('pjlink:run', async (_e, address, cmd) => {
  const res = await pjlinkRun(address, cmd, pjPassword || '');
  if (res.error !== 'password' || pjPassword !== null) return res;
  return (await pjlinkPassword()) ? pjlinkRun(address, cmd, pjPassword) : res;
});
ipcMain.handle('pjlink:hasPassword', async () => !!pjPassword || !!(await loadSettings()).pjlink);
ipcMain.handle('pjlink:setPassword', async (_e, pw) => {
  pjPassword = String(pw || '');
  const s = await loadSettings();
  delete s.pjlink;
  // Ohne Schlüsselspeicher des Systems gilt es nur bis zum Beenden, statt lesbar auf der Platte zu liegen
  const saved = !pjPassword || safeStorage.isEncryptionAvailable();
  if (pjPassword && saved) s.pjlink = safeStorage.encryptString(pjPassword).toString('base64');
  await fs.writeFile(settingsFile(), JSON.stringify(s)).catch(() => {});
  return { saved };
});

function buildMenu() {
  const send = (cmd) => () => mainWin?.webContents.send('menu', cmd);
  const template = [
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { role: 'about', label: tr('Über Projection Studio') },
        ...(updatesEnabled() ? [{ label: tr('Nach Updates suchen …'), click: () => checkForUpdates(mainWin, true) }] : []),
        { type: 'separator' },
        { role: 'services', label: tr('Dienste') },
        { type: 'separator' },
        { role: 'hide', label: tr('Projection Studio ausblenden') },
        { role: 'hideOthers', label: tr('Andere ausblenden') },
        { role: 'unhide', label: tr('Alle einblenden') },
        { type: 'separator' },
        { role: 'quit', label: tr('Projection Studio beenden') },
      ],
    }] : []),
    {
      label: tr('Datei'),
      submenu: [
        { label: tr('Neues Projekt'), accelerator: 'CmdOrCtrl+N', click: send('new') },
        { label: tr('Projekt öffnen …'), accelerator: 'CmdOrCtrl+O', click: send('open') },
        { label: tr('Speichern'), accelerator: 'CmdOrCtrl+S', click: send('save') },
        { label: tr('Speichern unter …'), accelerator: 'CmdOrCtrl+Shift+S', click: send('saveAs') },
        { type: 'separator' },
        { label: tr('3D-Modell laden …'), click: send('loadModel') },
        { label: tr('Für TouchDesigner exportieren …'), accelerator: 'CmdOrCtrl+E', click: send('export') },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit', label: tr('Beenden') },
      ],
    },
    {
      label: tr('Bearbeiten'),
      submenu: [
        { label: tr('Rückgängig'), accelerator: 'CmdOrCtrl+Z', click: send('undo') },
        { label: tr('Wiederholen'), accelerator: isMac ? 'Cmd+Shift+Z' : 'Ctrl+Y', click: send('redo') },
        { type: 'separator' },
        { role: 'cut', label: tr('Ausschneiden') },
        { role: 'copy', label: tr('Kopieren') },
        { role: 'paste', label: tr('Einfügen') },
      ],
    },
    {
      label: tr('Ausgabe'),
      submenu: [
        // bewusst ohne Esc: das bricht überall nur ab, es darf nie die Projektoren ausschalten
        { label: tr('Projektoren ein- oder ausschalten'), accelerator: 'CmdOrCtrl+Shift+O', click: send('toggleOutputs') },
        { label: tr('Video abspielen oder anhalten'), click: send('togglePlay') },
        { label: tr('Alle Projektoren schwarz/wieder an'), click: send('toggleBlack') },
      ],
    },
    {
      label: tr('Ansicht'),
      submenu: [
        { label: tr('Sprache'), submenu: LANGS.map(([id, name]) => ({ label: name, type: 'radio', checked: getLang() === id, click: () => changeLang(id) })) },
        { type: 'separator' },
        ...[['setup', 'Einrichten'], ['calibrate', 'Kalibrieren'], ['blend', 'Überblenden'], ['output', 'Ausgabe']]
          .map(([m, l], i) => ({ label: tr(l), accelerator: `CmdOrCtrl+${i + 1}`, click: send(`mode:${m}`) })),
        { type: 'separator' },
        { role: 'togglefullscreen', label: tr('Vollbild') },
        // Neu laden nur beim Entwickeln: während einer Vorführung würde es die Wiedergabe abbrechen
        ...(app.isPackaged ? [] : [{ type: 'separator' }, { role: 'reload' }]),
      ],
    },
    {
      label: tr('Hilfe'),
      role: 'help',
      submenu: [
        { label: tr('Einführung anzeigen'), click: send('onboarding') },
        { type: 'separator' },
        // macOS: im App-Menü (wie gewohnt), Windows: hier im Hilfe-Menü
        ...(!isMac && updatesEnabled() ? [{ label: tr('Nach Updates suchen …'), click: () => checkForUpdates(mainWin, true) }] : []),
        { role: 'toggleDevTools', label: tr('Entwicklerwerkzeuge') },
        { label: `Version ${app.getVersion()}`, enabled: false },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(async () => {
  const settings = await loadSettings();
  setLang(settings.lang || 'de');
  displayGuardOn = settings.displayGuard !== false;
  clusterCfg = { role: 'solo', master: null, ...(settings.cluster || {}) };
  if (!clusterCfg.id) { clusterCfg.id = crypto.randomUUID().slice(0, 8); await saveClusterCfg(); }
  startCluster();
  buildMenu();
  createMainWindow();
  // Eine Update-Prüfung beim Start (höchstens alle 24 h), danach keine Abfragen im Hintergrund.
  setTimeout(() => checkForUpdates(mainWin, false), 8000);
  screen.on('display-added', (_e, d) => displayEvent(d.id, 'added'));
  screen.on('display-removed', (_e, d) => {
    const before = [...outputWins.keys()];
    // Ausgabefenster sofort schließen, sonst schiebt macOS es als schwarzes Vollbild auf den Hauptbildschirm
    closeOutput(d.id);
    displayEvent(d.id, 'removed', before);
  });
  screen.on('display-metrics-changed', (_e, d, changed) => {
    // workArea allein ändert sich, wenn Dock oder Menüleiste ein- oder ausgeblendet werden (auch durch das eigene Vollbild).
    // Darauf nicht reagieren, sonst schaukelt sich das zur Schleife auf.
    if (!relevantMetrics(changed)) return;
    if (displayEvent(d.id, 'metrics') === 'ok') refitOutput(d.id);
  });
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

app.on('window-all-closed', () => {
  cluster?.stop();
  app.quit();
});
