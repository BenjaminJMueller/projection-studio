// Updates ohne Apple-Entwicklerkonto und ohne Code-Signatur-Zertifikat.
// Ablauf: latest.json aus dem neuesten GitHub-Release lesen -> neuere Version? -> nachfragen ->
// Datei laden (Zwischenspeicher in userData, per SHA-256 geprüft) -> macOS: App-Bundle nach dem Beenden
// austauschen und neu starten, Windows: Installer im Update-Modus starten.
// Die Update-Information entsteht im Build (siehe .github/workflows/build.yml, Schritt „Release“).
// Ressourcen: keine Abfragen im Hintergrund, nur eine Prüfung beim Start (höchstens alle 24 h) und auf Wunsch.
import { app, dialog, net, shell } from 'electron';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isNewer, pickFile, autoCheckDue, macInstallBlocker, manualDownloadUrl, releasePageUrl, rateStep } from '../shared/version.js';
import { tr } from '../shared/i18n.js';

let busy = false;
let loading = false; // Update wird gerade geladen (nach Zustimmung)
const platform = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : null;
const portable = () => !!process.env.PORTABLE_EXECUTABLE_FILE;

function readPkg() {
  try { return JSON.parse(fs.readFileSync(path.join(app.getAppPath(), 'package.json'), 'utf8')); } catch { return {}; }
}
/** Adresse von latest.json aus package.json (updateFeed). */
export function updateFeed() { return process.env.UPDATE_TEST_FEED || readPkg().updateFeed || null; }
/** Menüpunkt anzeigen? Nur unter macOS und Windows und mit Update-Adresse. */
export function updatesEnabled() { return !!platform && !!updateFeed(); }

// ---- Einstellungen (userData/settings.json, Schlüssel "update": { lastCheck, skip })
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
async function loadUpdateSettings() {
  try { return JSON.parse(await fsp.readFile(settingsFile(), 'utf8')).update || {}; } catch { return {}; }
}
async function saveUpdateSettings(patch) {
  let s = {};
  try { s = JSON.parse(await fsp.readFile(settingsFile(), 'utf8')); } catch { /* neu */ }
  s.update = { ...(s.update || {}), ...patch };
  await fsp.writeFile(settingsFile(), JSON.stringify(s)).catch(() => {});
}

const cacheDir = () => path.join(app.getPath('userData'), 'update-cache');
// Kurzes Protokoll des letzten Updates (userData/update.log), hilft bei der Fehlersuche.
const logFile = () => path.join(app.getPath('userData'), 'update.log');
function log(text) {
  try { fs.appendFileSync(logFile(), `${new Date().toISOString()} ${text}\n`); } catch { /* egal */ }
}

async function sha256File(file) {
  const h = createHash('sha256');
  await pipeline(fs.createReadStream(file), h);
  return h.digest('hex');
}

/**
 * Lädt url nach file und liefert den SHA-256 (hex). onProgress(done, total) mit Bytes.
 * Liegt von einem abgebrochenen Versuch schon ein Teil da, wird nur der Rest geladen (HTTP Range).
 */
async function download(url, file, onProgress, signal, expected = 0) {
  let have = 0;
  try { have = fs.statSync(file).size; } catch { /* neu */ }
  if (expected && have >= expected) have = 0; // passt nicht, neu laden
  let res = await net.fetch(url, { cache: 'no-store', signal, headers: have ? { Range: `bytes=${have}-` } : {} });
  // Rest nur annehmen, wenn der Server genau ab dieser Stelle liefert; sonst ganz neu.
  if (have && !(res.status === 206 && (res.headers.get('content-range') || '').startsWith(`bytes ${have}-`))) {
    if (res.status === 206 || res.status === 416) {
      await res.body?.cancel().catch(() => {});
      res = await net.fetch(url, { cache: 'no-store', signal });
    }
    have = 0;
  }
  if (!res.ok) throw new Error(`${tr('Download fehlgeschlagen')} (${res.status})`);
  if (have) log(`Setze Download bei ${have} Bytes fort`);
  const len = Number(res.headers.get('content-length')) || 0;
  const total = len ? have + len : expected;
  let done = have;
  onProgress(done, total);
  // Jeden Block kopieren: net.fetch kann den Puffer wiederverwenden, bevor er auf der Platte ist.
  const copy = new Transform({
    transform(c, _enc, cb) { done += c.length; onProgress(done, total); cb(null, Buffer.from(c)); },
  });
  await pipeline(Readable.fromWeb(res.body), copy, fs.createWriteStream(file, { flags: have ? 'a' : 'w' }), { signal });
  if (total && fs.statSync(file).size !== total) throw new Error(`${tr('Download fehlgeschlagen')} (${fs.statSync(file).size} / ${total})`);
  // Prüfsumme der Datei auf der Platte, nicht der übertragenen Blöcke
  onProgress(-1, total);
  return sha256File(file);
}

/** Update-Datei aus dem Zwischenspeicher oder neu laden; ältere Versionen dort werden entfernt. */
async function fetchUpdate(info, file, feed, win, signal) {
  const dir = path.join(cacheDir(), info.version.replace(/[^\w.-]/g, '_'));
  const target = path.join(dir, file.name);
  for (const n of await fsp.readdir(cacheDir()).catch(() => [])) {
    if (path.join(cacheDir(), n) !== dir) await fsp.rm(path.join(cacheDir(), n), { recursive: true, force: true });
  }
  const version = info.version;
  if (fs.existsSync(target)) {
    progress(win, { phase: 'verify', version });
    if ((await sha256File(target)) === file.sha256) return target;
  }
  await fsp.mkdir(dir, { recursive: true });
  const part = `${target}.part`;
  progress(win, { phase: 'connect', version });
  // Anzeige höchstens 4× pro Sekunde, Geschwindigkeit über halbe Sekunden geglättet.
  let rate = 0, mark = null, sent = 0, started = 0;
  const sha = await download(new URL(file.name, feed).href, part, (done, total) => {
    const now = Date.now();
    if (done < 0) { progress(win, { phase: 'verify', version }); if (win && !win.isDestroyed()) win.setProgressBar(2); return; }
    if (!mark) { mark = { t: now, b: done }; started = now; }
    else if (now - mark.t >= 500) { rate = rateStep(rate, done - mark.b, now - mark.t); mark = { t: now, b: done }; }
    if (now - sent < 250 && !(total && done >= total)) return;
    sent = now;
    if (win && !win.isDestroyed()) win.setProgressBar(total ? done / total : 2);
    progress(win, { phase: 'download', version, done, total, rate: now - started >= 1500 ? rate : 0 });
  }, signal, Number(file.size) || 0);
  if (win && !win.isDestroyed()) win.setProgressBar(-1);
  if (sha !== file.sha256) {
    await fsp.rm(part, { force: true });
    throw new Error(tr('Die geladene Datei ist beschädigt (Prüfsumme stimmt nicht). Bitte später erneut versuchen.'));
  }
  await fsp.rename(part, target);
  return target;
}

/** Zustand an die Anzeige im Hauptfenster: { phase: connect|download|verify|done|cancel|error, version, done, total, rate }. */
function progress(win, msg) {
  if (win && !win.isDestroyed()) win.webContents.send('update:progress', msg);
}

let abort = null;
/** Laden abbrechen (Knopf in der Anzeige). Der geladene Teil bleibt liegen, beim nächsten Mal geht es dort weiter. */
export function cancelUpdate() { abort?.abort(); }

/** Pfad des laufenden .app-Bundles (…/Projection Studio.app). */
function macBundle() {
  const p = process.execPath.split('/Contents/MacOS/')[0];
  return p.endsWith('.app') ? p : null;
}
function writable(p) {
  try { fs.accessSync(p, fs.constants.W_OK); return true; } catch { return false; }
}
/** Warum die Mac-App nicht selbst ersetzt werden kann (null = es geht). */
function macBlocker() {
  const b = macBundle();
  return macInstallBlocker(b, !!b && writable(path.dirname(b)) && writable(b));
}
const BLOCKER_TEXT = {
  translocated: 'Projection Studio läuft nicht aus dem Ordner „Programme“. Bitte die App dorthin ziehen und von dort starten, dann klappt das Update automatisch.',
  volume: 'Projection Studio läuft direkt aus dem DMG. Bitte die App in den Ordner „Programme“ ziehen und von dort starten, dann klappt das Update automatisch.',
  readonly: 'Projection Studio darf an seinem Ort nicht ersetzt werden (keine Schreibrechte). Bitte die neue Version von Hand installieren.',
  nobundle: 'Das App-Bundle wurde nicht gefunden. Bitte die neue Version von Hand installieren.',
  portable: 'Die portable Version kann sich nicht selbst ersetzen. Bitte die neue Datei laden und die alte damit ersetzen.',
};

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    c.stderr.on('data', (d) => { err += d; });
    c.on('error', reject);
    c.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${path.basename(cmd)} endete mit ${code}: ${err.trim().slice(0, 300)}`))));
  });
}

/** Ungesicherte Änderungen sofort in die automatische Sicherung schreiben (sonst bis zu 1,5 s Verzug). */
async function flushAutosave(win) {
  if (!win || win.isDestroyed()) return;
  await Promise.race([
    win.webContents.executeJavaScript('window.flushAutosave ? window.flushAutosave() : null', true).catch(() => {}),
    new Promise((r) => setTimeout(r, 3000)),
  ]);
}

// Entpacken und Austausch laufen als eigener launchd-Auftrag, nicht als Kindprozess der App:
// macOS (App-Verwaltung, ab 13) verbietet einer nicht beglaubigten App, App-Bundles anzulegen oder zu ersetzen,
// und rechnet ihr dabei auch ihre Kindprozesse zu.
const MAC_SCRIPT = `#!/bin/sh
APP="$1"; ZIP="$2"; PID="$3"; TMP="$4"; LABEL="$5"
log() { echo "$(date -u +%FT%TZ) $*"; }
log "Austausch: warte auf Ende von $PID"
while kill -0 "$PID" 2>/dev/null; do sleep 0.3; done
NEW=""
if /usr/bin/ditto -x -k "$ZIP" "$TMP/neu"; then
  for a in "$TMP/neu"/*.app; do [ -d "$a" ] && NEW="$a" && break; done
fi
if [ -z "$NEW" ]; then
  log "Update ließ sich nicht entpacken, alte Version bleibt"
else
  rm -rf "$APP.alt"
  if mv "$APP" "$APP.alt" && /usr/bin/ditto "$NEW" "$APP"; then
    rm -rf "$APP.alt"
    rm -f "$ZIP"
    log "Austausch fertig"
  else
    log "Austausch fehlgeschlagen, alte Version zurück"
    rm -rf "$APP"; mv "$APP.alt" "$APP"
  fi
fi
/usr/bin/xattr -dr com.apple.quarantine "$APP" 2>/dev/null
/usr/bin/open "$APP"
rm -rf "$TMP"
/bin/launchctl remove "$LABEL" 2>/dev/null
`;

const xml = (t) => String(t).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

async function installMac(zipFile, win) {
  const bundle = macBundle();
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'projection-studio-update-'));
  const script = path.join(tmp, 'update.sh');
  await fsp.writeFile(script, MAC_SCRIPT, { mode: 0o755 });
  const label = `de.pixelcampus.projection-studio.update.${process.pid}`;
  const args = ['/bin/sh', script, bundle, zipFile, String(process.pid), tmp, label];
  const plist = path.join(tmp, `${label}.plist`);
  await fsp.writeFile(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${xml(label)}</string>
<key>ProgramArguments</key><array>${args.map((a) => `<string>${xml(a)}</string>`).join('')}</array>
<key>RunAtLoad</key><true/>
<key>StandardOutPath</key><string>${xml(logFile())}</string>
<key>StandardErrorPath</key><string>${xml(logFile())}</string>
</dict></plist>
`);
  await flushAutosave(win);
  log(`Austausch vorbereitet: ${bundle}`);
  try {
    await run('/bin/launchctl', ['bootstrap', `gui/${process.getuid()}`, plist]);
  } catch (e) {
    log(`launchctl: ${e.message}, starte direkt`);
    spawn(args[0], args.slice(1), { detached: true, stdio: 'ignore' }).unref();
  }
  app.quit();
}

async function installWin(exe, win) {
  await flushAutosave(win);
  log(`Installer gestartet: ${exe}`);
  // --updated: der Installer überspringt Begrüßung und Ordnerwahl und nimmt den bisherigen Ort.
  spawn(exe, ['--updated'], { detached: true, stdio: 'ignore' }).unref();
  app.quit();
}

// UPDATE_TEST_YES: Abfragen im automatischen Test (test/e2e/mac-update.mjs) mit der Standardtaste beantworten.
const box = (win, opts) => (process.env.UPDATE_TEST_YES ? Promise.resolve({ response: opts.defaultId ?? 0 })
  : win && !win.isDestroyed() ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts));

/** Kein automatisches Ersetzen möglich: Hinweis mit Download-Link. */
async function offerManual(win, feed, info, reason) {
  const r = await box(win, {
    type: 'info',
    message: `${tr('Projection Studio')} ${info.version} ${tr('ist verfügbar.')}`,
    detail: tr(BLOCKER_TEXT[reason]),
    buttons: [tr('Download öffnen'), tr('Abbrechen')],
    defaultId: 0,
    cancelId: 1,
  });
  if (r.response === 0) shell.openExternal(manualDownloadUrl(feed, platform, reason === 'portable'));
}

/**
 * Nach Updates suchen.
 * manual = true (Menüpunkt): auch „aktuell“ und Fehler melden, übersprungene Versionen trotzdem anbieten.
 * manual = false (Start): höchstens alle 24 h, still bei Fehlern, übersprungene Version nicht erneut anbieten.
 */
export async function checkForUpdates(win, manual = false) {
  const feed = updateFeed();
  if (busy) {
    if (manual) box(win, { type: 'info', message: tr('Das Update wird bereits geladen.') });
    return;
  }
  if (!platform || !feed || (!app.isPackaged && !process.env.UPDATE_TEST)) {
    if (manual) box(win, { type: 'info', message: tr('Updates sind in dieser Version nicht verfügbar.') });
    return;
  }
  const prefs = await loadUpdateSettings();
  if (!manual && !autoCheckDue(prefs.lastCheck)) return;
  busy = true;
  try {
    const res = await net.fetch(feed, { cache: 'no-store' });
    if (!res.ok) throw new Error(res.status === 404 ? tr('Keine Update-Informationen gefunden.') : `${tr('Server antwortet mit')} ${res.status}`);
    const info = await res.json();
    await saveUpdateSettings({ lastCheck: Date.now() });
    const current = app.getVersion();
    if (!isNewer(info.version, current)) {
      if (manual) await box(win, { type: 'info', message: tr('Projection Studio ist auf dem neuesten Stand.'), detail: `${tr('Version')} ${current}` });
      return;
    }
    if (!manual && prefs.skip === info.version) return;
    const file = pickFile(info, platform);
    if (!file) throw new Error(tr('Für dieses System gibt es keine Update-Datei.'));
    const blocker = portable() ? 'portable' : platform === 'mac' ? macBlocker() : null;
    log(`Neue Version ${info.version} (installiert ${current}), ${blocker ? `kein Austausch möglich: ${blocker}` : 'Austausch möglich'}`);
    if (blocker) { await offerManual(win, feed, info, blocker); return; }

    const buttons = [tr('Update installieren'), tr('Später')];
    if (!manual) buttons.push(tr('Diese Version überspringen'));
    const ask = await box(win, {
      type: 'info',
      message: tr('Eine neue Version von Projection Studio ist verfügbar.'),
      detail: `${tr('Neu')}: ${info.version} · ${tr('Installiert')}: ${current}`
        + (info.notes ? `\n\n${info.notes}` : '')
        + `\n\n${tr('Das Update wird im Hintergrund geladen, man kann weiterarbeiten. Danach startet die App neu, das Projekt bleibt erhalten.')}`,
      buttons,
      defaultId: 0,
      cancelId: 1,
    });
    if (ask.response === 2) { await saveUpdateSettings({ skip: info.version }); return; }
    if (ask.response !== 0) return;

    loading = true;
    abort = new AbortController();
    const target = await fetchUpdate(info, file, feed, win, abort.signal);
    abort = null;
    log(`Geladen und geprüft: ${target}`);
    progress(win, { phase: 'done', version: info.version });
    const go = await box(win, {
      type: 'info',
      message: `${tr('Projection Studio')} ${info.version} ${tr('ist bereit.')}`,
      detail: tr('Zum Installieren startet die App neu. Ausgänge und Wiedergabe werden dabei kurz beendet.'),
      buttons: [tr('Installieren und neu starten'), tr('Später')],
      defaultId: 0,
      cancelId: 1,
    });
    if (go.response !== 0) return; // Datei bleibt im Zwischenspeicher, das nächste Mal geht es sofort.
    if (platform === 'mac') await installMac(target, win);
    else await installWin(target, win);
  } catch (e) {
    if (win && !win.isDestroyed()) win.setProgressBar(-1);
    if (abort?.signal.aborted) {
      log('Laden abgebrochen');
      progress(win, { phase: 'cancel' });
      return;
    }
    log(`Fehler: ${e.message || e}`);
    if (loading) progress(win, { phase: 'error' });
    // Nach „Update installieren“ wartet man auf das Ergebnis: Fehler dann immer melden, auch beim Start-Check.
    if (manual || loading) {
      const r = await box(win, {
        type: 'warning',
        message: tr('Update nicht möglich'),
        detail: String(e.message || e),
        buttons: [tr('OK'), tr('Download-Seite öffnen')],
        cancelId: 0,
      });
      if (r.response === 1) shell.openExternal(releasePageUrl(feed));
    } else {
      console.warn('Update-Prüfung:', e.message || e);
    }
  } finally {
    busy = false;
    loading = false;
    abort = null;
  }
}
