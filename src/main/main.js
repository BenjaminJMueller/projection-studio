// Electron-Hauptprozess: Fenster, Bildschirme, Dateien.
import { app, BrowserWindow, ipcMain, screen, dialog, Menu, shell } from 'electron';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import dgram from 'node:dgram';
import { oscMessage } from '../core/osc.js';
import { checkForUpdates, updatesEnabled } from './updater.js';
import { execFile, spawn } from 'node:child_process';
import { tr, setLang, getLang, LANGS } from '../shared/i18n.js';
import { macWarpScript, warpLanded } from './cursor.js';
import { startMeasureServer, stopMeasureServer, phoneRecord, phoneMessage } from './measureServer.js';
import { startMaster, startClient } from './cluster.js';
import os from 'node:os';
import crypto from 'node:crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..', '..');
const isMac = process.platform === 'darwin';

let mainWin = null;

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

function createMainWindow() {
  mainWin = new BrowserWindow({
    width: 1600,
    height: 1000,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#1e1e1f',
    title: 'Projection Studio',
    // Native Fensterleiste in die Werkzeugleiste integrieren (macOS: Ampel links, Windows: Schaltflächen rechts)
    ...(isMac
      ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 15 } }
      : process.platform === 'win32'
        ? { titleBarStyle: 'hidden', titleBarOverlay: { color: '#2b2b2d', symbolColor: '#ececee', height: 44 } }
        : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: false,
    },
  });
  mainWin.loadFile(path.join(ROOT, 'src', 'renderer', 'index.html'));
  mainWin.on('closed', () => {
    mainWin = null;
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
    primary: d.id === primary.id,
  }));
}

function openOutput(displayId, outputName) {
  const d = screen.getAllDisplays().find((x) => x.id === displayId);
  if (!d) return { ok: false, error: 'Bildschirm nicht gefunden' };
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
    win.setBounds(d.bounds);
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
  const w = outputWins.get(displayId);
  if (w && !w.isDestroyed()) w.close();
  outputWins.delete(displayId);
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
ipcMain.handle('file:exists', async (_e, p) => {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
});
ipcMain.handle('dialog:open', async (_e, opts) => {
  const r = await dialog.showOpenDialog(mainWin, opts);
  return r.canceled ? null : r.filePaths;
});
ipcMain.handle('dialog:save', async (_e, opts) => {
  const r = await dialog.showSaveDialog(mainWin, opts);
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
        { label: tr('Ausgänge öffnen'), accelerator: 'CmdOrCtrl+Shift+O', click: send('openOutputs') },
        { label: tr('Ausgänge schließen'), accelerator: 'Escape', click: send('closeOutputs') },
      ],
    },
    {
      label: tr('Ansicht'),
      submenu: [
        { label: tr('Sprache'), submenu: LANGS.map(([id, name]) => ({ label: name, type: 'radio', checked: getLang() === id, click: () => changeLang(id) })) },
        { type: 'separator' },
        { role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'togglefullscreen' }],
    },
    {
      label: tr('Hilfe'),
      role: 'help',
      submenu: [
        { label: tr('Einführung anzeigen'), click: send('onboarding') },
        { type: 'separator' },
        // macOS: im App-Menü (wie gewohnt), Windows: hier im Hilfe-Menü
        ...(!isMac && updatesEnabled() ? [{ label: tr('Nach Updates suchen …'), click: () => checkForUpdates(mainWin, true) }] : []),
        { label: `Version ${app.getVersion()}`, enabled: false },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(async () => {
  const settings = await loadSettings();
  setLang(settings.lang || 'de');
  clusterCfg = { role: 'solo', master: null, ...(settings.cluster || {}) };
  if (!clusterCfg.id) { clusterCfg.id = crypto.randomUUID().slice(0, 8); await saveClusterCfg(); }
  startCluster();
  buildMenu();
  createMainWindow();
  // Eine Update-Prüfung beim Start (höchstens alle 24 h), danach keine Abfragen im Hintergrund.
  setTimeout(() => checkForUpdates(mainWin, false), 8000);
  screen.on('display-added', () => { mainWin?.webContents.send('displays:changed'); cluster?.displaysChanged?.(); });
  screen.on('display-removed', () => { mainWin?.webContents.send('displays:changed'); cluster?.displaysChanged?.(); });
  // Auflösung oder Anordnung geändert: Ausgabefenster wieder bildschirmfüllend setzen
  screen.on('display-metrics-changed', (_e, d) => {
    const w = outputWins.get(d.id);
    if (w && !w.isDestroyed()) {
      if (isMac) { w.setSimpleFullScreen(false); w.setBounds(d.bounds); w.setSimpleFullScreen(true); } else { w.setFullScreen(false); w.setBounds(d.bounds); w.setFullScreen(true); }
    }
    mainWin?.webContents.send('displays:changed');
  });
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

app.on('window-all-closed', () => {
  cluster?.stop();
  app.quit();
});
