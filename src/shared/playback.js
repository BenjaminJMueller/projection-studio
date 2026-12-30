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

/** Dauer des Übergangs zwischen zwei Einträgen in Sekunden, 0 = harter Schnitt. */
export function fadeOf(pb) {
  return pb?.transition === 'fade' || pb?.transition === 'black' ? Math.max(0, Number(pb.fadeS) || 0) : 0;
}
const usable = (it) => !!it && it.duration > 0 && !it.error;
/** Übergangsdauer von a nach b: höchstens die halbe Länge, damit sich zwei Übergänge nie überschneiden. */
function fadeLen(a, b, fade) {
  if (!(fade > 0) || a === b || (a.src && a.src === b.src)) return 0;
  return Math.min(fade, a.duration / 2, b.duration / 2);
}
/**
 * Lage der Einträge auf der gemeinsamen Uhr. Bei einem Übergang überlappen sich zwei Einträge: der nächste
 * beginnt um die Übergangsdauer früher, beide Videos laufen dabei weiter. Mit loop überlappen sich auch
 * das letzte und das erste. Einträge in Endlosschleife enden nie von selbst und überlappen nicht.
 * fadeIn[i] = Dauer des Übergangs in Eintrag i hinein, prev[i] = Eintrag davor.
 */
function layout(items, fade = 0, loop = false) {
  const starts = [], fadeIn = [], prev = [];
  let t = 0, last = -1, first = -1;
  for (let i = 0; i < items.length; i++) {
    fadeIn[i] = 0;
    prev[i] = last;
    if (usable(items[i])) {
      if (last >= 0 && !items[last].loop) fadeIn[i] = fadeLen(items[last], items[i], fade);
      t -= fadeIn[i];
      starts[i] = t;
      t += items[i].duration;
      if (first < 0) first = i;
      last = i;
    } else starts[i] = t;
  }
  if (loop && last > first && !items[last].loop) {
    prev[first] = last;
    fadeIn[first] = fadeLen(items[last], items[first], fade);
    t -= fadeIn[first];
  }
  return { starts, fadeIn, prev, last, total: t };
}
function find(items, lay, t) {
  for (let i = lay.last; i >= 0; i--) {
    if (usable(items[i]) && (t >= lay.starts[i] || lay.prev[i] < 0 || lay.prev[i] >= i)) {
      return { index: i, local: Math.min(items[i].duration, Math.max(0, t - lay.starts[i])), start: lay.starts[i] };
    }
  }
  return { index: 0, local: 0, start: 0 };
}

/** Gesamtlänge in Sekunden (nur Einträge mit bekannter Länge). fade/loop: siehe layout(). */
export function totalDuration(items, fade = 0, loop = false) { return layout(items, fade, loop).total; }

/** Position t auf der Gesamtuhr → { index, local, start }. Einträge ohne Länge werden übersprungen. */
export function locate(items, t, fade = 0) { return find(items, layout(items, fade), t); }

/** Beginn von Eintrag i auf der Gesamtuhr. */
export function startOf(items, i, fade = 0) {
  const l = layout(items, fade);
  return i < items.length ? l.starts[i] : l.total;
}

/** Wiedergabe an Position t (Sekunden) setzen, Zustand play/pause bleibt. */
export function seekState(prev, t, now = Date.now()) {
  const { from, ...rest } = prev || {}; // ein laufender Übergang von Hand gehört zur alten Position
  return { ...rest, startedAt: now - t * 1000, pausedAt: t };
}

/** Wie seekState, blendet aber vom gerade laufenden Eintrag (loc aus clockAt) dorthin über. */
export function fadeTo(prev, loc, t, now = Date.now()) {
  const s = seekState(prev, t, now);
  // Mitten in einem Übergang: von dem Eintrag aus weiter, der gerade stärker zu sehen ist
  const src = loc.from && loc.mix < 0.5 ? loc.from : loc;
  s.from = { index: src.index, local: src.local, t0: t };
  return s;
}
/** Laufenden Übergang über Pause und Weiter hinweg behalten. */
export function keepFade(state, loc) {
  return loc.from ? { ...state, from: { index: loc.from.index, local: loc.from.local - loc.local, t0: loc.start } } : state;
}

/**
 * Abblende „Schwarz“: b = { on, at (Beginn, ms), v0 (Helligkeit bei Beginn), dur (Sekunden) }.
 * Rückgabe 0 (schwarz) bis 1.
 */
export function blackLevel(b, now = Date.now()) {
  if (!b) return 1;
  const to = b.on ? 0 : 1;
  const k = b.dur > 0 ? Math.min(1, Math.max(0, (now - b.at) / 1000 / b.dur)) : 1;
  return b.v0 + (to - b.v0) * k;
}
export function toggleBlack(b, dur, now = Date.now(), on = !b?.on) { return { on, at: now, v0: blackLevel(b, now), dur }; }

/** Anteile von altem und neuem Eintrag bei Fortschritt m (0..1). */
export function fadeWeights(transition, m) {
  return transition === 'black' ? [Math.max(0, 1 - 2 * m), Math.max(0, 2 * m - 1)] : [1 - m, m];
}

/**
 * Position auf der gemeinsamen Uhr unter Beachtung von Einträgen in Endlosschleife (it.loop).
 * play.pausedAt ist die Listenposition beim letzten Start/Sprung (Ursprung). Erreicht die Uhr ab dort
 * das Ende des ersten Schleifen-Eintrags, bleibt sie in diesem Eintrag und wiederholt ihn.
 * Ein einzelnes Video richtet sich nur nach play.loop (Schalter „Schleife“).
 * fade = Übergangsdauer (fadeOf). Während eines Übergangs ist index schon der neue Eintrag, from = { index, local }
 * der alte, mix der Fortschritt 0..1 und len die Dauer. Nach einem Sprung (Zeitleiste, Klick) blendet nichts ein,
 * außer play.from ist gesetzt (fadeTo).
 * Rückgabe: { t (Listenposition), index, local, start, looping (aktueller Eintrag wiederholt sich), from, mix, len,
 * left (Sekunden bis zum nächsten Eintrag) }.
 */
export function clockAt(items, play, now = Date.now(), fade = 0) {
  const lay = layout(items, fade, !!play?.loop), total = lay.total;
  const none = { from: null, mix: 1, len: 0, left: Infinity };
  if (!(total > 0) || !play) return { t: 0, index: 0, local: 0, start: 0, looping: false, ...none };
  const single = items.filter(usable).length === 1;
  const raw = play.playing ? (now - play.startedAt) / 1000 : play.pausedAt || 0;
  const origin = Math.min(Math.max(0, play.pausedAt || 0), total);
  if (!single && items.some((it) => it.loop && usable(it))) {
    const oi = find(items, lay, Math.min(origin, total - 1e-6)).index;
    let j = items.findIndex((it, k) => k >= oi && it.loop && usable(it)), wrap = 0;
    if (j < 0 && play.loop) { j = items.findIndex((it) => it.loop && usable(it)); wrap = total; }
    if (j >= 0) {
      const d = items[j].duration, start = lay.starts[j], end = wrap + start + d;
      if (raw >= end - 1e-9) {
        const local = (((raw - end) % d) + d) % d;
        return { t: start + local, index: j, local, start, looping: true, ...none };
      }
    }
  }
  const t = targetTime(play, total, now);
  const loc = find(items, lay, t), i = loc.index;
  const out = { t, ...loc, looping: single ? !!play.loop : !!items[i]?.loop, ...none };
  if (single) return out;
  if (!out.looping) {
    const next = items.findIndex((it, k) => k > i && usable(it));
    if (next >= 0) out.left = lay.starts[next] - t; else if (play.loop) out.left = total - t;
  }
  const m = play.from, a = items[m?.index];
  if (m && usable(a) && m.index !== i && fade > 0) {
    // von Hand gesprungen
    const e = raw - m.t0, len = Math.min(fade, items[i].duration / 2);
    if (e >= 0 && e < len) {
      const la = m.local + e;
      return { ...out, from: { index: m.index, local: a.loop ? la % a.duration : Math.min(la, a.duration) }, mix: e / len, len };
    }
  }
  // von selbst weitergelaufen: nur, wenn die Uhr seit dem letzten Start über den Beginn des Eintrags ging
  const len = lay.fadeIn[i];
  if (loc.local < len && raw - loc.local > origin + 1e-6) {
    const k = lay.prev[i];
    return { ...out, from: { index: k, local: items[k].duration - len + loc.local }, mix: loc.local / len, len };
  }
  return out;
}
