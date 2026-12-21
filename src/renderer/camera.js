// Kamera für die automatische Kalibrierung: Bilder als Helligkeitswerte, Belichtung/Fokus/Weißabgleich
// feststellen, soweit die Kamera das erlaubt (Chrome: UVC-Steuerung unter Windows und Linux, unter macOS
// je nach Kamera nur teilweise). Was nicht geht, wird erkannt und im Assistenten erklärt.

const luma = (d, out) => {
  for (let i = 0, j = 0; j < out.length; i += 4, j++) out[j] = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
  return out;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** p, aber höchstens ms warten; danach fallback (Kamera-Treiber antworten nicht immer, v. a. unter macOS). */
export const within = (p, ms, fallback) => Promise.race([Promise.resolve(p), wait(ms).then(() => fallback)]);

export const CONSTRAINT_MS = 3000; // applyConstraints: länger wartet niemand
export const STALL_MS = 4000; // so lange ohne neues Kamerabild gilt die Kamera als stehen geblieben

export async function listCameras() {
  try { return (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput'); } catch { return []; }
}

/**
 * Gewählte Kamera in einer neuen Geräteliste wiederfinden (z. B. nach Ab- und Anstecken): erst über die
 * Geräte-ID, dann über den Namen (die ID kann sich an einem anderen USB-Anschluss ändern), sonst nichts.
 * Gleichnamige Kameras: die mit derselben Nummer in der Reihenfolge der Liste.
 */
export function findCamera(list, { id = '', label = '', index = 0 } = {}) {
  const cams = (list || []).filter((d) => !d.kind || d.kind === 'videoinput');
  if (id) { const hit = cams.find((d) => d.deviceId === id); if (hit) return hit; }
  if (label) { const same = cams.filter((d) => d.label === label); if (same.length) return same[Math.min(index, same.length - 1)]; }
  return null;
}

export class Camera {
  constructor() { this.remote = null; this.stream = null; this.track = null; this.video = null; this.host = null; this.width = 0; this.height = 0; this.caps = {}; this.stallMs = STALL_MS; this.constraintMs = CONSTRAINT_MS; }

  async open(deviceId = '') {
    this.close();
    const video = { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } };
    if (deviceId) video.deviceId = { exact: deviceId };
    const stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
    return this.#attach(stream, deviceId);
  }

  /**
   * Fremdes Kamerabild, z. B. vom Handy per WLAN (phoneCamera.js). remote: { label, caps, alive(),
   * settings() → Promise, apply(adv) → Promise<bool> } stellt Belichtung usw. auf dem Gerät ein.
   */
  async openStream(stream, remote, id = 'remote') {
    this.close();
    this.remote = remote;
    return this.#attach(stream, id);
  }

  /** Läuft die Kamera noch? */
  alive() { return this.remote ? !!this.remote.alive() : this.track?.readyState === 'live'; }

  async #attach(stream, deviceId) {
    this.stream = stream;
    this.track = this.stream.getVideoTracks()[0];
    this.label = this.remote?.label || this.track.label;
    // Abgesteckt: der Assistent verbindet sie wieder, sobald sie zurück ist
    this.track.addEventListener?.('ended', () => this.onended?.());
    this.deviceId = this.remote ? deviceId : this.track.getSettings?.().deviceId || deviceId;
    this.video = Object.assign(document.createElement('video'), { muted: true, playsInline: true, srcObject: this.stream });
    // Das Aufnahme-Video bleibt immer im Dokument: ein Video, das aus dem Dokument genommen wird, hält der
    // Browser an, dann kommen keine Bilder mehr und die Messung bliebe stehen. Die Vorschau ist ein eigenes
    // Video am selben Stream (preview()).
    this.host = Object.assign(document.createElement('div'), { className: 'cam-capture' });
    this.host.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;overflow:hidden;opacity:0.01;pointer-events:none;z-index:-1';
    this.video.style.cssText = 'width:2px;height:2px';
    this.host.append(this.video);
    document.body.append(this.host);
    await within(this.video.play().catch(() => {}), CONSTRAINT_MS);
    // Manche Kameras (macOS) melden ihre Bildgröße erst nach einer Weile; ohne Größe wären die
    // Zeichenflächen 0 Pixel hoch („source height is 0“). Bis zu 5 s warten, sonst beim ersten Bild.
    for (let i = 0; i < 250 && !this.video.videoWidth; i++) await wait(20);
    this.width = 0; this.height = 0;
    this.#size();
    this.caps = (this.remote ? this.remote.caps : this.track.getCapabilities?.()) || {};
    return this;
  }

  /** Was sich an dieser Kamera einstellen lässt. */
  controls() {
    const c = this.caps;
    return {
      exposure: !!c.exposureMode?.includes('manual'),
      focus: !!c.focusMode?.includes('manual'),
      autofocus: !!(c.focusMode?.includes('continuous') || c.focusMode?.includes('single-shot')),
      whiteBalance: !!c.whiteBalanceMode?.includes('manual'),
      exposureTime: c.exposureTime || null,
    };
  }

  /** Eigenes Vorschau-Video am selben Stream, darf beliebig ein- und ausgehängt werden. */
  preview() {
    const v = Object.assign(document.createElement('video'), { muted: true, playsInline: true, autoplay: true, srcObject: this.stream });
    v.play?.().catch(() => {});
    return v;
  }

  async #settings() {
    if (this.remote) return within(this.remote.settings(), this.constraintMs, {});
    return this.track?.getSettings?.() || {};
  }

  async #apply(adv) {
    if (!this.track || !Object.keys(adv).length) return false;
    if (this.remote) return within(this.remote.apply(adv), this.constraintMs, false);
    // Manche Kameras (macOS) beantworten applyConstraints nie: nach CONSTRAINT_MS gilt es als nicht möglich
    try { return await within(this.track.applyConstraints({ advanced: [adv] }).then(() => true), this.constraintMs, false); } catch { return false; }
  }

  /** Alles wieder automatisch (Vorschau, Ausrichten). */
  async auto() {
    const c = this.caps, adv = {};
    if (c.exposureMode?.includes('continuous')) adv.exposureMode = 'continuous';
    if (c.focusMode?.includes('continuous')) adv.focusMode = 'continuous';
    if (c.whiteBalanceMode?.includes('continuous')) adv.whiteBalanceMode = 'continuous';
    return this.#apply(adv);
  }

  /** Aktuelle automatische Werte übernehmen und festhalten. Rückgabe: was festgestellt wurde. */
  async lock({ exposure = true, focus = true, whiteBalance = true } = {}) {
    const ctl = this.controls(), s = await this.#settings(), adv = {};
    if (exposure && ctl.exposure) { adv.exposureMode = 'manual'; if (s.exposureTime) adv.exposureTime = s.exposureTime; }
    if (focus && ctl.focus) { adv.focusMode = 'manual'; if (s.focusDistance != null) adv.focusDistance = s.focusDistance; }
    if (whiteBalance && ctl.whiteBalance) { adv.whiteBalanceMode = 'manual'; if (s.colorTemperature) adv.colorTemperature = s.colorTemperature; }
    if (!(await this.#apply(adv))) return { exposure: false, focus: false, whiteBalance: false };
    return { exposure: !!adv.exposureMode, focus: !!adv.focusMode, whiteBalance: !!adv.whiteBalanceMode };
  }

  /** Belichtung verkürzen (Faktor < 1), falls Weiß übersteuert. */
  async darker(factor = 0.6) {
    const ctl = this.controls(), s = await this.#settings();
    if (!ctl.exposure || !s.exposureTime) return false;
    const min = ctl.exposureTime?.min ?? 0;
    const t = Math.max(min, s.exposureTime * factor);
    if (t >= s.exposureTime) return false;
    return this.#apply({ exposureMode: 'manual', exposureTime: t });
  }

  /** Autofokus kurz arbeiten lassen und dann festhalten. onFrame(luma, w, h) läuft währenddessen. */
  async autofocus(ms = 1800) {
    const c = this.caps;
    const mode = c.focusMode?.includes('continuous') ? 'continuous' : c.focusMode?.includes('single-shot') ? 'single-shot' : null;
    if (!mode) return false;
    await this.#apply({ focusMode: mode });
    await wait(ms);
    if (this.controls().focus) await this.lock({ exposure: false, whiteBalance: false, focus: true });
    return true;
  }

  /** Nächstes neues Kamerabild abwarten; gibt seine Ankunftszeit zurück (performance.now()).
   * Wirft, wenn die Kamera STALL_MS lang nichts liefert. */
  async #next() {
    const v = this.video;
    if (!v) throw new Error('Die Kamera ist nicht mehr verbunden.');
    if (v.paused) v.play().catch(() => {}); // z. B. nach Ruhezustand
    const t0 = performance.now(), last = v.currentTime;
    for (;;) {
      let fresh;
      if (v.requestVideoFrameCallback) {
        let h = 0;
        fresh = await within(new Promise((r) => { h = v.requestVideoFrameCallback((now) => r(typeof now === 'number' ? now : performance.now())); }), 250, false);
        if (!fresh) v.cancelVideoFrameCallback?.(h);
      } else { await wait(40); fresh = v.currentTime !== last && performance.now(); }
      if (fresh) return fresh;
      if (v.readyState >= 2 && v.currentTime !== last) return performance.now();
      if (this.track?.readyState === 'ended') throw new Error('Die Kamera ist nicht mehr verbunden.');
      if (performance.now() - t0 > this.stallMs) throw new Error('Die Kamera liefert keine Bilder mehr. Kabel prüfen oder Kamera neu wählen.');
      if (v.paused) v.play().catch(() => {});
    }
  }

  /** Ein Bild als Helligkeit. small: auf 640 px Breite verkleinert (Vorschau, Schärfe). */
  /** Zeichenflächen auf die Bildgröße der Kamera einstellen, sobald sie bekannt ist. */
  #size() {
    const w = this.video?.videoWidth || 0, h = this.video?.videoHeight || 0;
    if (this.width || !w || !h) return !!this.width;
    this.width = w; this.height = h;
    this.canvas = Object.assign(document.createElement('canvas'), { width: w, height: h });
    this.g = this.canvas.getContext('2d', { willReadFrequently: true });
    this.small = Object.assign(document.createElement('canvas'), { width: 640, height: Math.max(1, Math.round((640 * h) / w)) });
    this.gs = this.small.getContext('2d', { willReadFrequently: true });
    return true;
  }

  async frame(small = false) {
    const t = await this.tick();
    return { ...this.read(small), t };
  }

  /** Auf das nächste Kamerabild warten, ohne es auszulesen (billig). Rückgabe: Ankunftszeit. */
  async tick() {
    let t = await this.#next();
    for (const t0 = performance.now(); !this.#size() && performance.now() - t0 < this.stallMs;) t = await this.#next();
    if (!this.#size()) throw new Error('Die Kamera liefert noch kein Bild. Kamera neu wählen oder Projection Studio neu starten.');
    return t;
  }

  /** Das gerade angekommene Bild als Helligkeit (direkt nach tick() aufrufen). */
  read(small = false) {
    const [cv, g] = small ? [this.small, this.gs] : [this.canvas, this.g];
    g.drawImage(this.video, 0, 0, cv.width, cv.height);
    const d = g.getImageData(0, 0, cv.width, cv.height).data;
    return { data: luma(d, new Uint8Array(cv.width * cv.height)), w: cv.width, h: cv.height };
  }

  /** n Bilder mitteln (weniger Rauschen). */
  async grab(n = 2) {
    // Handy: Messbild als Einzelbild in voller Qualität (der Videostrom ist komprimiert). Geht das nicht,
    // weiter mit dem Videostrom.
    if (this.remote?.still) {
      const bmp = await this.remote.still(n);
      if (bmp) {
        if (!this.#size()) await this.tick();
        this.g.drawImage(bmp, 0, 0, this.canvas.width, this.canvas.height);
        bmp.close?.();
        const d = this.g.getImageData(0, 0, this.canvas.width, this.canvas.height).data;
        return luma(d, new Uint8Array(this.width * this.height));
      }
    }
    if (n <= 1) return (await this.frame()).data;
    const acc = new Uint16Array(this.width * this.height);
    for (let k = 0; k < n; k++) { const f = await this.frame(); for (let i = 0; i < acc.length; i++) acc[i] += f.data[i]; }
    const out = new Uint8Array(acc.length);
    for (let i = 0; i < acc.length; i++) out[i] = Math.round(acc[i] / n);
    return out;
  }

  close() {
    if (!this.remote) this.stream?.getTracks().forEach((t) => t.stop()); // fremdes Bild gehört der Verbindung
    this.remote = null;
    this.stream = null; this.track = null;
    if (this.video) this.video.srcObject = null;
    this.host?.remove(); this.host = null;
  }
}
