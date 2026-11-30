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
