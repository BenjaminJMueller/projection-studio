// Standbilder laden und die zuletzt gebrauchten bereithalten (Ausgabefenster, Licht, Kacheln im Hauptfenster).
import { stillIdOf } from './stills.js';

let worker = null, seq = 0;
const waiting = new Map();
/** Standbild laden: src = Dateipfad oder 'still:<id>'. Rückgabe: { image: ImageBitmap, width, height (Original) }. */
export async function loadStill(src, { max = 4096, flip = false, readFile = (p) => window.api.readFile(p) } = {}) {
  const bytes = stillIdOf(src) ? null : await readFile(src);
  if (!worker) {
    worker = new Worker(new URL('./stillWorker.js', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }) => { const w = waiting.get(data.id); waiting.delete(data.id); if (data.error) w?.reject(new Error(data.error)); else w?.resolve(data); };
  }
  return new Promise((resolve, reject) => { const id = ++seq; waiting.set(id, { resolve, reject }); worker.postMessage({ id, src, bytes, max, flip }); });
}

export class StillCache {
  /**
   * onReady(entry): fertig geladen. onDrop(entry): fliegt raus (Textur freigeben). keep: so viele bleiben im
   * Speicher (gezeigtes, nächstes, voriges). load: nur für Tests.
   */
  constructor({ max = 4096, flip = false, keep = 3, onReady = () => {}, onDrop = () => {}, load = loadStill } = {}) {
    Object.assign(this, { max, flip, keep, onReady, onDrop, load });
    this.map = new Map(); // src -> { src, image, width, height, failed }, zuletzt gebrauchte am Ende
  }
  /** Fertiges Bild oder null; fehlt es, wird es im Hintergrund geladen. */
  get(src) {
    let e = this.map.get(src);
    if (e?.failed && Date.now() - e.failed > 3000) { this.map.delete(src); e = null; } // z. B. Datei wird noch kopiert
    if (e) { this.map.delete(src); this.map.set(src, e); return e.image ? e : null; }
    e = { src, image: null, width: 0, height: 0, failed: 0 };
    this.map.set(src, e);
    this.trim();
    this.load(src, { max: this.max, flip: this.flip }).then(({ image, width, height }) => {
      if (this.map.get(src) !== e) { image.close?.(); return; } // inzwischen verdrängt
      Object.assign(e, { image, width, height });
      this.onReady(e);
    }, () => { e.failed = Date.now(); });
    return null;
  }
  trim() {
    for (const [src, e] of this.map) {
      if (this.map.size <= this.keep) return;
      this.map.delete(src);
      if (e.image) { this.onDrop(e); e.image.close?.(); }
    }
  }
}
