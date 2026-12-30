// Rechenteil der Kamera-Kalibrierung im Hintergrund: Strahlen aufs Modell, Projektor und Kamera gemeinsam,
// Gesamtausgleich, Überlappungen nachmessen, Tagesabgleich.
import { buildRaycaster, coverageReport, selfCalibrate, globalCalibrate, refineStart } from '../core/autocal.js';
import { overlapCorrection } from '../core/overlap.js';
import { makeDayRef, dayCorrection } from '../core/daily.js';

let intersect = null;

self.onmessage = (e) => {
  const { id, kind } = e.data;
  try {
    let result;
    if (kind === 'mesh') { intersect = buildRaycaster(e.data.positions, e.data.index); result = true; }
    else if (!intersect) throw new Error('Kein 3D-Modell geladen.');
    else if (kind === 'global') result = globalCalibrate(e.data.opts, intersect, (kind, i, n) => self.postMessage({ id, step: { kind, i, n } }));
    else if (kind === 'refine') result = refineStart(e.data.p, e.data.sessions, intersect);
    else if (kind === 'overlap') result = overlapCorrection(e.data.opts, intersect);
    else if (kind === 'dayRef') result = makeDayRef(e.data.opts, intersect);
    else if (kind === 'day') result = dayCorrection(e.data.opts, intersect);
    else if (kind === 'self') {
      const res = selfCalibrate(e.data.opts, intersect);
      result = res.ok ? { ...res, report: coverageReport(res.measured || res.points.map((p) => p.image), e.data.opts.width, e.data.opts.height) } : res;
    } else throw new Error(`Unbekannte Aufgabe: ${kind}`);
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message || err) });
  }
};
