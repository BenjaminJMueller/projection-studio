// Standbilder im Hintergrund zeichnen (mitgelieferte) oder dekodieren (PNG, JPG …), damit die Ausgabe nicht ruckelt.
// Ergebnis: undurchsichtiges ImageBitmap, höchstens max Pixel je Kante, auf Wunsch gespiegelt (GL: unten zuerst).
import { stillById, stillIdOf } from './stills.js';

self.onmessage = async (e) => {
  const { id, src, bytes, max, flip } = e.data;
  try {
    const own = stillById(stillIdOf(src));
    let bmp = null, W, H;
    if (own) { W = Math.min(max, own.size || 4096); H = own.group === 'beamer' ? Math.round((W * 9) / 16) : W; }
    else {
      if (!bytes) throw new Error(`Unbekanntes Standbild: ${src}`);
      bmp = await createImageBitmap(new Blob([bytes])); // dreht nach der EXIF-Angabe der Kamera
      W = bmp.width; H = bmp.height;
    }
    const k = Math.min(1, max / Math.max(W, H));
    const w = Math.max(1, Math.round(W * k)), h = Math.max(1, Math.round(H * k));
    const c = new OffscreenCanvas(w, h), g = c.getContext('2d', { alpha: false });
    if (flip) { g.translate(0, h); g.scale(1, -1); }
    if (own) own.draw(g, w, h);
    else { g.imageSmoothingQuality = 'high'; g.drawImage(bmp, 0, 0, w, h); bmp.close(); }
    const image = c.transferToImageBitmap();
    self.postMessage({ id, image, width: W, height: H }, [image]);
  } catch (err) {
    self.postMessage({ id, error: err.message });
  }
};
