// Erkennt Bildschirme, die sich ständig neu anmelden (z. B. 4K mit 60 Hz über einen Videowand-Controller,
// dessen Signal nicht stabil ist). macOS meldet dann im Sekundentakt display-added/-removed/-metrics-changed.
// Würde die App auf jedes Ereignis die Vollbild-Ausgabe neu setzen, blendet macOS Dock und Menüleiste
// dauernd ein und aus und die App ist nicht mehr bedienbar. Ohne Electron, damit es testbar bleibt.

/** Nur echte Änderungen zählen. Reine workArea-Änderungen entstehen, wenn Dock oder Menüleiste ein- oder ausgeblendet werden, auch durch das eigene Vollbild. */
export function relevantMetrics(changed) {
  if (!Array.isArray(changed) || !changed.length) return true;
  return changed.some((m) => m !== 'workArea');
}

/** Liegt das Fenster schon genau auf dem Bildschirm? */
export function sameRect(a, b) {
  return !!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/**
 * Zählt ein Bildschirm-Ereignis für die Überwachung? Nur solange Ausgänge offen sind (oder gerade erst geschlossen wurden,
 * weil der Bildschirm sich abgemeldet hat): ohne Vollbild-Ausgabe gibt es keine Flackerschleife, eine Warnung wäre überflüssig.
 * macOS meldet auch ohne Projektor oft Änderungen am eingebauten Bildschirm. Größenänderungen ('metrics') zählen deshalb
 * nur für Bildschirme, auf denen gerade ein Ausgang liegt.
 */
export function countsEvent({ kind, id, outputIds = [], lastOutputAt = 0, now = Date.now(), window = 10000 }) {
  const ids = [...outputIds];
  if (kind === 'metrics') return ids.includes(id);
  return ids.length > 0 || now - lastOutputAt < window;
}

/**
 * window: Zeitfenster in ms, limit: so viele Ereignisse darin gelten als instabil,
 * quiet: so lange ohne Ereignis, bis der Bildschirm wieder als stabil gilt.
 * Schlüssel '*' zählt alle Bildschirme zusammen (Kennungen können beim Neuanmelden wechseln), mit doppeltem Limit.
 */
export function createDisplayGuard({ window = 10000, limit = 15, quiet = 6000 } = {}) {
  const events = new Map();
  const unstableSince = new Map();
  const lastEvent = new Map();
  const lim = (key) => (key === '*' ? limit * 2 : limit);

  function stillUnstable(key, now) {
    if (!unstableSince.has(key)) return false;
    if (now - lastEvent.get(key) >= quiet) { unstableSince.delete(key); events.delete(key); return false; }
    return true;
  }

  return {
    /** Ereignis für einen Bildschirm vermerken. Ergebnis: 'ok', 'unstable' (gerade instabil geworden) oder 'still' (weiter instabil). */
    note(id, now = Date.now()) {
      let result = 'ok';
      for (const key of [String(id), '*']) {
        const was = stillUnstable(key, now);
        const list = (events.get(key) || []).filter((t) => now - t < window);
        list.push(now);
        events.set(key, list);
        lastEvent.set(key, now);
        if (was) { if (result === 'ok') result = 'still'; continue; }
        if (list.length >= lim(key)) { unstableSince.set(key, now); result = 'unstable'; }
      }
      return result;
    },
    /** Gilt der Bildschirm (oder alle zusammen) gerade als instabil? */
    isUnstable(id, now = Date.now()) {
      const all = stillUnstable('*', now);
      return stillUnstable(String(id), now) || all;
    },
    /** Zeitpunkt, ab dem alles wieder ruhig ist (null, wenn nichts instabil ist). */
    calmAt(now = Date.now()) {
      let at = null;
      for (const key of [...unstableSince.keys()]) {
        if (!stillUnstable(key, now)) continue;
        const t = lastEvent.get(key) + quiet;
        at = at == null ? t : Math.max(at, t);
      }
      return at;
    },
  };
}
