// Planung: Position und Winkel eines Projektors von Hand vorgeben, bevor er kalibriert ist.
//
// Die Planung steht getrennt unter p.plan und verändert p.solution nie. Sobald ein Projektor
// kalibriert ist, gilt überall die Kalibrierung; die Planung wird dann nur noch als Umriss gezeigt.
// Überblendung, Ausgänge und TouchDesigner-Export verwenden ausschließlich p.solution.
//
// p.plan = { center: [x, y, z], yaw, pitch, roll, throw?, flipped?, mirror? }
//   center: Objektiv in Modelleinheiten (Meter). Bei einem Spiegel das Spiegelbild des Objektivs.
//   yaw:    Richtung der Objektivachse um die senkrechte Achse, Grad. 0 = Blick nach +Z, 90 = nach +X.
//   pitch:  Neigung, Grad. 0 = waagerecht, 90 = senkrecht nach oben.
//   roll:   Drehung um die Objektivachse, Grad.
//   throw:  Wurfverhältnis (Abstand / Bildbreite). Fehlt es, gilt der Nennwert des Projektor-Typs.
//   flipped: Achse über dem Bild (sonst wie „Montage“ im Projektor).
import { lensFor } from './lenses.js';

const D = Math.PI / 180;
const round = (v, k) => Math.round(v * k) / k;

/** Rotationsmatrix Welt -> Projektor (Zeilen: rechts, unten, vorwärts) aus Richtung, Neigung, Drehung. */
export function planRotation(yaw, pitch, roll) {
  const cy = Math.cos(yaw * D), sy = Math.sin(yaw * D), cp = Math.cos(pitch * D), sp = Math.sin(pitch * D);
  const cr = Math.cos(roll * D), sr = Math.sin(roll * D);
  const fwd = [cp * sy, sp, cp * cy];
  const right0 = [-cy, 0, sy];
  const down0 = cross(fwd, right0);
  const right = right0.map((v, i) => cr * v + sr * down0[i]);
  const down = down0.map((v, i) => cr * v - sr * right0[i]);
  return [right, down, fwd];
}

/** Pseudo-Lösung (gleiche Form wie eine Kalibrierung) aus der Planung, oder null. */
export function planSolution(p, project) {
  const pl = p?.plan;
  if (!pl || !Array.isArray(pl.center) || pl.center.length !== 3 || !pl.center.every(Number.isFinite)) return null;
  const [W, H] = p.resolution || [1920, 1080];
  const lens = lensFor(p, project);
  const throwRatio = pl.throw > 0 ? pl.throw : lens.throwNominal;
  const flipped = pl.flipped ?? p.mountMode === 'flipped';
  const R = planRotation(pl.yaw || 0, pl.pitch || 0, pl.roll || 0);
  const C = pl.center;
  const t = R.map((row) => -(row[0] * C[0] + row[1] * C[1] + row[2] * C[2]));
  return {
    R, t, f: throwRatio * W, cx: lens.cxFrac * W, cy: (flipped ? 1 - lens.cyFrac : lens.cyFrac) * H,
    mirror: !!pl.mirror, width: W, height: H, center: [...C], throwRatio, planned: true,
  };
}

/** Planung aus einer Kalibrierung ableiten (z. B. als Vorlage für einen baugleichen Projektor). */
export function planFromSolution(s) {
  const [right, , fwd] = s.R;
  const pitch = Math.asin(Math.max(-1, Math.min(1, fwd[1]))) / D;
  let yaw, roll;
  if (Math.hypot(fwd[0], fwd[2]) < 1e-6) {
    // senkrecht: Richtung aus der Bildbreite, keine Drehung
    yaw = Math.atan2(right[2], -right[0]) / D;
    roll = 0;
  } else {
    yaw = Math.atan2(fwd[0], fwd[2]) / D;
    const right0 = [-Math.cos(yaw * D), 0, Math.sin(yaw * D)];
    const down0 = cross(fwd, right0);
    roll = Math.atan2(dot(right, down0), dot(right, right0)) / D;
  }
  return {
    center: s.center.map((c) => round(c, 1000)),
    yaw: round(yaw, 10), pitch: round(pitch, 10), roll: round(roll, 10),
    throw: round(s.f / s.width, 1000),
    flipped: s.cy < s.height / 2,
    mirror: !!s.mirror,
  };
}

/** Planung um die senkrechte Achse durch pivot drehen (Grad), z. B. vom Projektor gegenüber übernehmen. */
export function rotatePlan(plan, deg, pivot) {
  const c = Math.cos(deg * D), s = Math.sin(deg * D);
  const dx = plan.center[0] - pivot[0], dz = plan.center[2] - pivot[2];
  // Drehung um +Y: x' = x cos + z sin, z' = -x sin + z cos; passt zu yaw (0 = +Z, 90 = +X)
  const center = [pivot[0] + dx * c + dz * s, plan.center[1], pivot[2] - dx * s + dz * c].map((v) => round(v, 1000));
  let yaw = (plan.yaw || 0) + deg;
  yaw = ((((yaw + 180) % 360) + 360) % 360) - 180;
  return { ...plan, center, yaw: round(yaw, 10) };
}

/** Was im Modell gezeigt wird: die Kalibrierung, sonst die Planung. */
export function shownPose(p, project) {
  return p.solution || planSolution(p, project);
}

function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
