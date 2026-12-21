// Versionsvergleich und Auswahl der Update-Datei (ohne Electron, damit testbar).

/** "1.0.12" -> [1, 0, 12]; Zusätze wie "-beta" werden ignoriert. */
export function parseVersion(v) {
  return String(v || '').replace(/^v/, '').split(/[.+-]/).slice(0, 3).map((x) => parseInt(x, 10) || 0);
}

/** Ist a neuer als b? */
export function isNewer(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  }
  return false;
}

/** Update-Datei für 'mac' oder 'win' aus latest.json: { name, sha256, size }. */
export function pickFile(info, platform) {
  const f = info?.files?.[platform];
  if (!f || !/^[\w.-]+$/.test(f.name || '') || !/^[0-9a-f]{64}$/.test(f.sha256 || '')) return null;
  return f;
}

/** Automatische Prüfung beim Start höchstens einmal pro Intervall (Standard 24 h). */
export const AUTO_CHECK_MS = 24 * 3600 * 1000;
export function autoCheckDue(lastCheck, now = Date.now(), interval = AUTO_CHECK_MS) {
  const t = Number(lastCheck) || 0;
  return !(t > 0 && t <= now && now - t < interval);
}

/**
 * Kann die laufende Mac-App an ihrem Ort ersetzt werden?
 * Liefert null oder den Grund: 'translocated' (direkt aus „Downloads“ o. ä. gestartet, macOS hat sie
 * in einen schreibgeschützten Ort verschoben), 'volume' (läuft aus dem DMG), 'readonly' (kein Schreibrecht),
 * 'nobundle' (kein .app-Bundle gefunden).
 */
export function macInstallBlocker(bundlePath, writable) {
  if (!bundlePath) return 'nobundle';
  if (bundlePath.includes('/AppTranslocation/')) return 'translocated';
  if (bundlePath.startsWith('/Volumes/')) return 'volume';
  if (!writable) return 'readonly';
  return null;
}

/** Datei zum Herunterladen von Hand (gleicher Ordner wie latest.json). */
// Das DMG trägt die Versionsnummer im Namen, dafür gibt es keinen festen Link: macOS bekommt die Release-Seite.
export function manualDownloadUrl(feed, platform, portable = false) {
  if (platform === 'mac') return releasePageUrl(feed);
  const name = portable ? 'Projection-Studio-Portable.exe' : 'Projection-Studio-Setup.exe';
  return new URL(name, feed).href;
}

/** Release-Seite zur Update-Information (…/releases/latest/download/latest.json -> …/releases/latest). */
export function releasePageUrl(feed) {
  return String(feed).replace(/\/download\/[^/]+$/, '');
}

// ---- Fortschritt beim Laden eines Updates

/** Geglättete Geschwindigkeit in Bytes/s (gleitender Mittelwert über etwa 3 s). bytes in ms seit der letzten Messung. */
export function rateStep(rate, bytes, ms) {
  if (!(ms > 0)) return rate || 0;
  const now = (bytes * 1000) / ms;
  if (!(rate > 0)) return now;
  return rate + (1 - Math.exp(-ms / 3000)) * (now - rate);
}

/** Verbleibende Sekunden oder null, solange Größe oder Geschwindigkeit fehlen. */
export function etaSeconds(done, total, rate) {
  if (!(total > 0) || !(rate > 0)) return null;
  return Math.max(0, (total - done) / rate);
}

const MB = 1e6;
const mb = (b) => String(Math.max(0, Math.round(b / MB)));
/** „noch 25 s“ in ruhigen Schritten (5 s bzw. ganze Minuten), damit die Zahl nicht flackert. */
export function etaText(sec) {
  if (sec == null) return '';
  if (sec < 60) return `noch ${Math.max(5, Math.ceil(sec / 5) * 5)} s`;
  if (sec < 3600) return `noch ${Math.ceil(sec / 60)} min`;
  return 'noch über 1 h';
}
/** „12 MB/s“ bzw. „480 KB/s“. */
export function rateText(rate) {
  if (!(rate > 0)) return '';
  return rate >= MB ? `${Math.round(rate / MB)} MB/s` : `${Math.max(1, Math.round(rate / 1e3))} KB/s`;
}
/**
 * Zeile unter dem Balken: „84 von 210 MB · 12 MB/s · noch 20 s“. Nur ganze Zahlen, damit tr()
 * die Vorlagen findet. Ohne Gesamtgröße nur „84 MB“.
 */
export function progressDetail({ done = 0, total = 0, rate = 0 } = {}) {
  const parts = [total > 0 ? `${mb(done)} von ${mb(total)} MB` : `${mb(done)} MB`];
  const r = rateText(rate);
  if (r) parts.push(r);
  const eta = etaText(etaSeconds(done, total, rate));
  if (eta) parts.push(eta);
  return parts.join(' · ');
}
