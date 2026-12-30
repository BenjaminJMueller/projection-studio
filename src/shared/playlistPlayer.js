// Spielt eine Playlist synchron zur gemeinsamen Uhr ab (Bild in den Ausgabefenstern, Ton im Hauptfenster).
// Zwei Medienelemente: eines spielt, das andere hält den nächsten Eintrag bereit (geladen, auf 0).
// Beim Wechsel wird nur getauscht, dadurch fast ohne Lücke. Bei einem Übergang laufen kurz beide.
// Standbilder kommen aus einem StillCache, die Medienelemente ruhen dann.
import { fileUrl, targetTime, syncCorrection, playlistOf, clockAt, fadeOf, fadeWeights, isVideo } from './playback.js';

export class PlaylistPlayer {
  /**
   * make(): neues HTMLMediaElement. onSwap(element, index): gezeigter Inhalt hat gewechselt (Element oder Standbild).
   * stills: StillCache (Ton: keiner).
   */
  constructor(make, onSwap = () => {}, stills = null) {
    this.stills = stills;
    this.still = null; // Standbild des aktuellen Eintrags (aus dem StillCache), bei Video und Muster null
    this.players = [0, 1].map(() => ({ el: make(), url: '' }));
    this.cur = 0;
    this.onSwap = onSwap;
  }
  get el() { return this.players[this.cur].el; }

  setSrc(pl, url) {
    if (pl.url === url) return;
    pl.url = url;
    if (!url) { pl.el.removeAttribute('src'); pl.el.load(); return; }
    pl.el.src = url;
    pl.el.load();
  }
  activate(i, keep = false) {
    if (this.cur === i) return;
    if (!keep) this.players[this.cur].el.pause(); // im Übergang läuft das alte Video weiter
    this.cur = i;
    this.onSwap(this.players[i].el, i);
  }
  setStill(still) {
    if (this.still === still) return;
    this.still = still;
    this.onSwap(this.el, this.cur);
  }
  /** Fertiges Standbild eines Eintrags oder null; lädt es sonst im Hintergrund. */
  stillOf(it) { return it?.kind === 'image' ? this.stills?.get(it.src) || null : null; }
  stop() { clearTimeout(this.due); this.tr = null; this.setStill(null); for (const pl of this.players) { if (!pl.el.paused) pl.el.pause(); this.setSrc(pl, ''); } }

  /**
   * Was gerade zu sehen ist: [{ item, local, looping, el, still, w }], im Übergang der alte und der neue Eintrag mit
   * ihren Anteilen, sonst einer mit w = 1. el ist das Videoelement, null bei Einträgen ohne Video,
   * still das Standbild. Ist das neue Video oder Bild noch nicht geladen, bleibt das alte stehen, bis es so weit ist, und blendet dann
   * in der restlichen Zeit über. Wird je gezeichnetem Bild aufgerufen, rechnet nur auf der Uhr.
   */
  layers(pb, play, delayMs = 0) {
    const items = playlistOf(pb);
    if (!items.length || !play) { this.tr = null; return [{ item: null, local: 0, looping: false, el: this.el, w: 1 }]; }
    const loc = clockAt(items, play, Date.now() - delayMs, fadeOf(pb));
    const elOf = (it) => { const u = fileUrl(it.src); return this.players.find((pl) => pl.url === u)?.el; };
    const layer = (x, el, still, w) => ({ item: items[x.index], local: x.local, looping: x.looping ?? !!items[x.index].loop, el, still, w });
    const to = items[loc.index], video = isVideo(to), image = to.kind === 'image', still = this.stillOf(to);
    const from = loc.from && items[loc.from.index], a = from && (isVideo(from) ? elOf(from) : null), fromStill = this.stillOf(from);
    if (!from || a === undefined || (from.kind === 'image' && !fromStill)) {
      this.tr = null;
      // Standbild noch nicht geladen: bis dahin bleibt stehen, was vorher zu sehen war
      const shown = still || (image ? this.still : null);
      return [layer(loc, video || (image && !shown) ? this.el : null, shown, 1)];
    }
    const b = video ? elOf(to) : null, ready = video ? !!b && b.readyState >= 2 : !image || !!still;
    const key = `${loc.from.index}>${loc.index}`;
    if (this.tr?.key !== key) this.tr = { key, m0: 0 };
    let m = loc.mix;
    if (!ready) { this.tr.m0 = m; m = 0; } else if (play.playing) m = Math.max(0, (m - this.tr.m0) / (1 - this.tr.m0));
    const [wa, wb] = fadeWeights(pb.transition, m);
    return ready ? [layer(loc.from, a, fromStill, wa), layer(loc, b, still, wb)] : [layer(loc.from, a, fromStill, wa)];
  }
  /** Läuft im zuletzt mit layers() abgefragten Bild ein Übergang? */
  get mixing() { return !!this.tr; }

  /**
   * Bildgenauer Abgleich (Schalter „Präzise Synchronisierung“), aufgerufen je gezeigtem Videobild aus
   * requestVideoFrameCallback. Misst, welches Bild zu welchem Zeitpunkt wirklich auf dem Bildschirm
   * erscheint, statt currentTime zu schätzen, und regelt die Abspielgeschwindigkeit sanft nach.
   * delayMs: dieser Ausgang zeigt um so viel später (unterschiedliche Projektor-Latenzen ausgleichen).
   * Kosten: ein paar Rechenschritte pro Videobild.
   */
  frameSync(el, meta, pb, play, delayMs = 0) {
    if (el !== this.el || this.still || !play?.playing || !meta) return;
    const dur = el.duration;
    if (!(dur > 0)) return;
    // Bilddauer aus aufeinanderfolgenden Bildern schätzen
    const f = this.fm;
    if (f && meta.presentedFrames > f.n && meta.mediaTime > f.t) {
      const d = (meta.mediaTime - f.t) / (meta.presentedFrames - f.n);
      if (d > 0.004 && d < 0.2) this.frameDur = this.frameDur ? this.frameDur * 0.9 + d * 0.1 : d;
    }
    this.fm = { n: meta.presentedFrames, t: meta.mediaTime };
    const items = playlistOf(pb);
    const single = items.length === 1;
    const wall = Date.now() - performance.now() + meta.expectedDisplayTime - delayMs;
    let target, lp = single && !!play.loop;
    if (single) target = targetTime(play, dur, wall);
    else {
      const loc = clockAt(items, play, wall, fadeOf(pb));
      if (fileUrl(items[loc.index].src) !== this.players[this.cur].url) return; // Wechsel macht sync()
      target = loc.local;
      lp = loc.looping;
    }
    // Bildmitte gegen Sollzeit: >0 = Bild zu früh. Nahe der Schleifengrenze nicht messen (Sprung).
    const fd = this.frameDur || 1 / 30;
    if (lp && (meta.mediaTime < 0.15 || meta.mediaTime > dur - 0.15)) return;
    let err = meta.mediaTime + fd / 2 - target;
    if (lp) { if (err > dur / 2) err -= dur; if (err < -dur / 2) err += dur; }
    this.precise = performance.now();
    if (Math.abs(err) > 0.3) { this.errs = []; el.currentTime = Math.min(target, dur); return; }
    // Median der letzten 7 Bilder (robust gegen einzelne verspätete Bilder), nur alle 4 Bilder nachregeln
    const errs = (this.errs ||= []);
    errs.push(err);
    if (errs.length > 7) errs.shift();
    if (errs.length < 3 || meta.presentedFrames % 4) return;
    const e = [...errs].sort((a, b) => a - b)[errs.length >> 1];
    // Weit daneben (z. B. Decoder kommt bei +5 % nicht hinterher): einmal springen, höchstens alle 2 s.
    // Sprungziel = Sollzeit jetzt plus die bisher beobachtete Nachlaufzeit des Sprungs.
    const t = performance.now();
    if (Math.abs(e) > 0.08 && t - (this.lastJump || 0) > 2000) {
      this.jumpLag = this.lastJump && t - this.lastJump < 6000 ? Math.min(0.5, (this.jumpLag || 0) - e) : Math.max(0, -e);
      this.lastJump = t;
      this.errs = [];
      const now = single ? targetTime(play, dur, Date.now() - delayMs) : target + (Date.now() - wall - delayMs) / 1000;
      const to = now + this.jumpLag;
      el.currentTime = lp ? to % dur : Math.min(Math.max(0, to), dur);
      return;
    }
    // wie syncCorrection, aber mit gemessener statt geschätzter Zeit; Schritte von 0,25 %
    const rate = Math.abs(e) < 0.004 ? 1 : 1 - Math.max(-0.05, Math.min(0.05, Math.round(e * 0.5 * 400) / 400));
    if (rate !== el.playbackRate) el.playbackRate = rate;
  }

  /** Der laufende Eintrag ist kein Video: beide Elemente anhalten, ein folgendes Video schon laden. */
  idle(next) {
    for (const pl of this.players) if (!pl.el.paused) pl.el.pause();
    const nu = isVideo(next) ? fileUrl(next.src) : '';
    if (!nu) return;
    let pl = this.players.find((x) => x.url === nu);
    if (!pl) this.setSrc(pl = this.players[1 - this.cur], nu);
    else if (pl.el.currentTime > 0 && pl.el.readyState >= 1 && !pl.el.seeking) pl.el.currentTime = 0;
  }

  /** Abgleich: pb = project.playback, play = gemeinsame Uhr. lead = Sekunden Vorlauf (Ausgabelatenz des Tons). */
  sync(pb, play, lead = 0, delayMs = 0) {
    const now = Date.now() + lead * 1000 - delayMs;
    const items = playlistOf(pb);
    if (!items.length || !play) return this.stop();
    const fade = fadeOf(pb);
    const loc = clockAt(items, play, now, fade), { index, local, looping } = loc;
    // Übergang und Ende eines Bilds oder Musters pünktlich, nicht erst beim nächsten Abgleich (Videos melden ihr Ende)
    clearTimeout(this.due);
    if ((fade > 0 || !isVideo(items[index])) && play.playing && loc.left < 0.3) this.due = setTimeout(() => this.sync(pb, play, lead, delayMs), loc.left * 1000 + 2);
    const to = items[index], from = loc.from && items[loc.from.index];
    const fromVideo = !!from && isVideo(from);
    this.stillOf(items[(index + 1) % items.length]); // Nächstes schon laden
    const still = this.stillOf(to);
    if (!isVideo(to)) {
      if (still || to.kind !== 'image') this.setStill(still);
      if (fromVideo) this.keepOnly(from, loc.from.local, play);
      else this.idle(items[(index + 1) % items.length]);
      this.onMix?.(loc, pb, play);
      return;
    }
    const url = fileUrl(to.src);
    if (fromVideo) this.syncFrom(from, loc.from.local, url, play);
    else {
      const found = this.players.findIndex((pl) => pl.url === url);
      if (found >= 0) this.activate(found); else this.setSrc(this.players[this.cur], url);
      const spare = this.players[1 - this.cur];
      const nextIdx = items.length > 1 ? (index + 1) % items.length : -1;
      if (nextIdx >= 0 && nextIdx !== index) {
        const nu = isVideo(items[nextIdx]) ? fileUrl(items[nextIdx].src) : '';
        if (nu === url) { /* gleiche Datei: nichts vorzuladen */ } else if (spare.url !== nu) this.setSrc(spare, nu);
        else if (spare.el.paused && spare.el.currentTime > 0 && spare.el.readyState >= 1) spare.el.currentTime = 0;
      } else if (spare.url && spare.url !== url) this.setSrc(spare, '');
      if (!spare.el.paused) spare.el.pause();
    }
    this.setStill(null);
    this.onMix?.(loc, pb, play);
    const single = items.length === 1;
    const lp = single ? !!play.loop : looping;
    const m = this.el, dur = m.duration;
    if (!(dur > 0)) return;
    // bei präziser Synchronisierung regelt frameSync() die Geschwindigkeit
    this.drive(m, single ? targetTime(play, dur, now) : local, lp, play, !!pb.precise && performance.now() - (this.precise || 0) < 500);
  }

  /** Übergang zu einem Eintrag ohne Video: nur das alte Video läuft weiter. */
  keepOnly(from, local, play) {
    const fu = fileUrl(from.src);
    let a = this.players.findIndex((pl) => pl.url === fu);
    if (a < 0) this.setSrc(this.players[a = this.cur], fu);
    const other = this.players[1 - a].el;
    if (!other.paused) other.pause();
    this.drive(this.players[a].el, local, !!from.loop, play);
  }

  /** Übergang: das alte Video (from) läuft im zweiten Element weiter, das neue (url) wird das aktive. */
  syncFrom(from, local, url, play) {
    const fu = fileUrl(from.src);
    let a = this.players.findIndex((pl) => pl.url === fu), b = this.players.findIndex((pl) => pl.url === url);
    if (b < 0) { b = a >= 0 ? 1 - a : 1 - this.cur; this.setSrc(this.players[b], url); }
    if (a < 0) { a = 1 - b; this.setSrc(this.players[a], fu); }
    this.activate(b, true);
    this.drive(this.players[a].el, local, !!from.loop, play);
  }

  /** Ein Element auf seine Sollposition bringen. keepRate: Geschwindigkeit nicht anfassen. */
  drive(m, pos, lp, play, keepRate = false) {
    const dur = m.duration;
    if (!(dur > 0)) return;
    m.loop = lp;
    const target = Math.min(pos, dur);
    if (!play.playing) {
      if (!m.paused) m.pause();
      if (Math.abs(m.currentTime - target) > 0.04) m.currentTime = target;
      return;
    }
    const c = syncCorrection(m.currentTime, target, dur, lp);
    if (c.seek != null) m.currentTime = c.seek;
    if (!keepRate) m.playbackRate = c.rate;
    if (m.paused && (lp || target < dur - 0.02)) m.play().catch(() => {});
  }
}
