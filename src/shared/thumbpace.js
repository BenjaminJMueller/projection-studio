// Takt der kleinen Ausgangsvorschau („Ausgänge live“): so oft wie möglich, ohne die Ausgabe zu bremsen.
//
// Die Vorschau kostet im Ausgabefenster etwas Rechenzeit (Zusammensetzen, Zurücklesen, JPEG). Der Abstand
// zwischen zwei Vorschaubildern richtet sich deshalb nach zwei Messungen:
//  - Kosten eines Vorschaubilds: es darf höchstens SHARE der Zeit des Ausgabefensters belegen.
//  - Last der Ausgabe: braucht das Zeichnen eines Ausgabebilds schon viel vom Bildtakt, oder hat das
//    Video zuletzt Bilder verloren, wird die Vorschau stufenlos bis auf MAX_MS gedrosselt.
// Ohne Last: bis zu 10 Bilder/s. Unter Last: wie früher 2 Bilder/s.

export const THUMB_MIN_MS = 100;
export const THUMB_MAX_MS = 500;
const SHARE = 0.04; // höchstens 4 % der Zeit für die Vorschau
const LOAD_LOW = 0.45, LOAD_HIGH = 0.8; // Anteil des Bildtakts, ab dem bzw. bis zu dem gedrosselt wird

/**
 * @param {object} m
 * @param {number} m.cost     gemittelte Kosten eines Vorschaubilds im Ausgabefenster (ms)
 * @param {number} m.frameMs  gemittelte Zeichenzeit eines Ausgabebilds (ms)
 * @param {number} m.budgetMs Bildtakt der Ausgabe (ms, z. B. 33,3 bei 30 Hz)
 * @param {boolean} [m.dropping] hat das Video zuletzt Bilder verloren?
 * @returns {number} Abstand bis zum nächsten Vorschaubild (ms)
 */
export function thumbInterval({ cost = 0, frameMs = 0, budgetMs = 1000 / 30, dropping = false } = {}) {
  if (dropping) return THUMB_MAX_MS;
  let ms = Math.max(THUMB_MIN_MS, (cost > 0 ? cost : 0) / SHARE);
  const load = budgetMs > 0 ? frameMs / budgetMs : 0;
  if (load > LOAD_LOW) {
    const t = Math.min(1, (load - LOAD_LOW) / (LOAD_HIGH - LOAD_LOW));
    ms += (THUMB_MAX_MS - ms) * t;
  }
  return Math.round(Math.min(THUMB_MAX_MS, ms));
}

/** Gleitender Mittelwert (neue Werte zählen mit a). */
export function ema(prev, value, a = 0.25) {
  return prev == null || !Number.isFinite(prev) ? value : prev + (value - prev) * a;
}
