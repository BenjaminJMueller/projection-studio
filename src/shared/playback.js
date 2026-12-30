// Videowiedergabe: gemeinsame Zeitbasis für alle Ausgabefenster.
// Der Hauptprozess legt fest, wann Position 0 war (startedAt, Date.now()-Millisekunden).
// Jedes Fenster spielt sein eigenes <video> und gleicht laufend auf diese Uhr ab.

/** Lokaler Dateipfad -> file://-URL (Windows-Laufwerksbuchstaben und Sonderzeichen). */
export function fileUrl(p) {
  if (!p) return '';
  if (/^(file|https?|blob|data):/i.test(p)) return p;
  let s = p.replace(/\\/g, '/');
  if (/^[a-zA-Z]:\//.test(s)) s = `/${s}`;
  return `file://${s.split('/').map((seg) => (/^[a-zA-Z]:$/.test(seg) ? seg : encodeURIComponent(seg))).join('/')}`;
}

/**
 * Sollposition in Sekunden.
 * play: { playing, startedAt, pausedAt, loop }
 */
export function targetTime(play, duration, now = Date.now()) {
  if (!play) return 0;
  let t = play.playing ? (now - play.startedAt) / 1000 : play.pausedAt || 0;
  if (!(duration > 0)) return Math.max(0, t);
  if (play.loop) t = ((t % duration) + duration) % duration;
  else t = Math.min(Math.max(0, t), duration);
  return t;
}

/**
 * Korrektur für ein laufendes Video.
 * Großer Versatz -> springen, kleiner Versatz -> Abspielgeschwindigkeit leicht anpassen.
 * Rückgabe: { seek: Sekunden | null, rate }
 */
export function syncCorrection(current, target, duration, loop) {
  let d = target - current;
  // über die Schleifengrenze hinweg den kürzeren Weg nehmen
  if (loop && duration > 0) {
    if (d > duration / 2) d -= duration;
    if (d < -duration / 2) d += duration;
  }
  if (Math.abs(d) > 0.3) return { seek: target, rate: 1 };
  const rate = 1 + Math.max(-0.05, Math.min(0.05, d * 0.5));
  return { seek: null, rate: Math.abs(d) < 0.008 ? 1 : rate };
}

/** Neuer Wiedergabezustand nach Play/Pause/Neustart. */
export function playState(prev, action, duration, now = Date.now(), pos = targetTime(prev, duration, now)) {
  const loop = prev?.loop ?? true;
  if (action === 'play') return { playing: true, startedAt: now - pos * 1000, pausedAt: pos, loop };
  if (action === 'pause') return { playing: false, startedAt: prev?.startedAt ?? now, pausedAt: pos, loop };
  if (action === 'restart') return { playing: prev?.playing ?? false, startedAt: now, pausedAt: 0, loop };
  return prev;
}

// ---------------------------------------------------------------- Playlist
// playback.items = [{ src, name, kind?, duration?, width?, height?, error? }]. kind fehlt = Video,
// 'image' = Standbild (src = Dateipfad oder 'still:<id>', duration = eingestellte Standzeit). Die gemeinsame Uhr läuft über
// die ganze Liste; „Schleife“ wiederholt die Liste. Ein einzelnes Video verhält sich wie bisher.
// Einträge mit loop: true laufen in Endlosschleife, sobald die Wiedergabe ihr Ende erreicht, bis der
// Bediener ein anderes Video wählt (siehe clockAt).

/** Einträge der Playlist; ältere Projekte mit nur playback.src werden als Liste mit einem Eintrag gelesen. */
export function playlistOf(pb) {
  if (Array.isArray(pb?.items)) return pb.items;
  return pb?.src ? [{ src: pb.src, name: pb.name || pb.src.split(/[\\/]/).pop() }] : [];
}

/** Eintrag mit Videodatei? kind: 'image' = Standbild (stills.js), 'pattern' = generatives Muster (patterns.js), ohne kind = Video. */
export const isVideo = (it) => !it?.kind;

/** Gesamtlänge in Sekunden (nur Einträge mit bekannter Länge). */
export function totalDuration(items) {
  let t = 0;
  for (const it of items) if (it.duration > 0 && !it.error) t += it.duration;
  return t;
}

/** Position t auf der Gesamtuhr → { index, local, start }. Einträge ohne Länge werden übersprungen. */
export function locate(items, t) {
  let start = 0, last = -1;
  for (let i = 0; i < items.length; i++) {
    const d = items[i].duration;
    if (!(d > 0) || items[i].error) continue;
    last = i;
    if (t < start + d) return { index: i, local: Math.max(0, t - start), start };
    start += d;
  }
  if (last < 0) return { index: 0, local: 0, start: 0 };
  const d = items[last].duration;
  return { index: last, local: d, start: start - d };
}

/** Beginn von Eintrag i auf der Gesamtuhr. */
export function startOf(items, i) {
  let s = 0;
  for (let k = 0; k < i && k < items.length; k++) if (items[k].duration > 0 && !items[k].error) s += items[k].duration;
  return s;
}

/** Wiedergabe an Position t (Sekunden) setzen, Zustand play/pause bleibt. */
export function seekState(prev, t, now = Date.now()) {
  return { ...prev, startedAt: now - t * 1000, pausedAt: t };
}

/**
 * Position auf der gemeinsamen Uhr unter Beachtung von Einträgen in Endlosschleife (it.loop).
 * play.pausedAt ist die Listenposition beim letzten Start/Sprung (Ursprung). Erreicht die Uhr ab dort
 * das Ende des ersten Schleifen-Eintrags, bleibt sie in diesem Eintrag und wiederholt ihn.
 * Ein einzelnes Video richtet sich nur nach play.loop (Schalter „Schleife“).
 * Rückgabe: { t (Listenposition), index, local, start, looping (aktueller Eintrag wiederholt sich) }.
 */
export function clockAt(items, play, now = Date.now()) {
  const total = totalDuration(items);
  if (!(total > 0) || !play) return { t: 0, index: 0, local: 0, start: 0, looping: false };
  const ok = (it) => it.duration > 0 && !it.error;
  const single = items.filter(ok).length === 1;
  if (!single && items.some((it) => it.loop && ok(it))) {
    const raw = play.playing ? (now - play.startedAt) / 1000 : play.pausedAt || 0;
    const o = Math.min(Math.max(0, play.pausedAt || 0), total);
    const oi = locate(items, Math.min(o, total - 1e-6)).index;
    let j = items.findIndex((it, k) => k >= oi && it.loop && ok(it)), wrap = 0;
    if (j < 0 && play.loop) { j = items.findIndex((it) => it.loop && ok(it)); wrap = total; }
    if (j >= 0) {
      const d = items[j].duration, start = startOf(items, j), end = wrap + start + d;
      if (raw >= end - 1e-9) {
        const local = (((raw - end) % d) + d) % d;
        return { t: start + local, index: j, local, start, looping: true };
      }
    }
  }
  const t = targetTime(play, total, now);
  const loc = locate(items, t);
  return { t, ...loc, looping: single ? !!play.loop : !!items[loc.index]?.loop };
}
