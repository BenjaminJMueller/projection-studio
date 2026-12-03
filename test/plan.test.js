import test from 'node:test';
import assert from 'node:assert/strict';
import { planRotation, planSolution, planFromSolution, rotatePlan, shownPose } from '../src/core/plan.js';
import { solveProjector, projectPoint } from '../src/core/solver.js';
import { getLensPreset } from '../src/core/lenses.js';
import { exportProjector } from '../src/core/export.js';
import { newProject, migrateProject } from '../src/shared/project.js';
import { loadObjVertices, rng } from './helpers.js';

const close = (a, b, eps, msg) => assert.ok(Math.abs(a - b) < eps, `${msg || ''} ${a} vs ${b}`);
const angDiff = (a, b) => Math.abs(((((a - b) % 360) + 540) % 360) - 180);

test('Planung: Rotation ist orthonormal, Achse zeigt in Richtung/Neigung', () => {
  for (const [y, p, r] of [[0, 0, 0], [90, 30, 0], [-135, 75, 12], [45, -20, -170], [10, 90, 0]]) {
    const R = planRotation(y, p, r);
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) close(R[i].reduce((s, v, k) => s + v * R[j][k], 0), i === j ? 1 : 0, 1e-12);
    const det = R[0][0] * (R[1][1] * R[2][2] - R[1][2] * R[2][1]) - R[0][1] * (R[1][0] * R[2][2] - R[1][2] * R[2][0]) + R[0][2] * (R[1][0] * R[2][1] - R[1][1] * R[2][0]);
    close(det, 1, 1e-12, 'det');
    close(R[2][1], Math.sin((p * Math.PI) / 180), 1e-12, 'Neigung');
  }
  // 0° = +Z, 90° = +X, Bild unten zeigt bei waagerechtem Blick nach unten
  const R0 = planRotation(0, 0, 0);
  assert.deepEqual(R0[2].map((v) => Math.round(v)), [0, 0, 1]);
  assert.deepEqual(R0[1].map((v) => Math.round(v)), [0, -1, 0]);
  assert.deepEqual(planRotation(90, 0, 0)[2].map((v) => Math.round(v)), [1, 0, 0]);
});

test('Planung: Lösung hat die Form einer Kalibrierung, Achse trifft (cx, cy)', () => {
  const p = { ...newProject().projectors[0], plan: { center: [1, -2, 0.5], yaw: 30, pitch: 50, roll: 5 } };
  const s = planSolution(p, newProject());
  const lens = getLensPreset('epson-eb535w-1080p');
  close(s.f, lens.throwNominal * 1920, 1e-9);
  close(s.cy, lens.cyFrac * 1080, 1e-9);
  assert.equal(s.planned, true);
  const X = s.center.map((c, i) => c + s.R[2][i] * 3);
  const pr = projectPoint(s, X);
  close(pr.u, s.cx, 1e-9); close(pr.v, s.cy, 1e-9);
  // Kurzdistanz: Bild liegt über der Achse, also oberhalb (v < cy)
  assert.ok(s.cy > 1080);
  // Montage „Achse über dem Bild“ und eigenes Wurfverhältnis
  const q = planSolution({ ...p, mountMode: 'flipped', plan: { ...p.plan, throw: 0.6 } }, newProject());
  close(q.cy, (1 - lens.cyFrac) * 1080, 1e-9);
  close(q.f, 0.6 * 1920, 1e-9);
  assert.equal(planSolution({ ...p, plan: null }), null);
  assert.equal(planSolution({ ...p, plan: { center: [1, 'x', 2] } }), null);
});

test('Planung: aus Lösung zurückrechnen ergibt dieselben Werte', () => {
  const r = rng(7);
  const proj = newProject().projectors[0];
  for (let k = 0; k < 40; k++) {
    const plan = { center: [r() * 4 - 2, r() * 3 - 3, r() * 4 - 2].map((v) => Math.round(v * 1000) / 1000), yaw: Math.round((r() * 360 - 180) * 10) / 10, pitch: Math.round((r() * 170 - 85) * 10) / 10, roll: Math.round((r() * 60 - 30) * 10) / 10, throw: 0.5 };
    const back = planFromSolution(planSolution({ ...proj, plan }, newProject()));
    assert.deepEqual(back.center, plan.center);
    close(angDiff(back.yaw, plan.yaw), 0, 0.051, 'yaw');
    close(back.pitch, plan.pitch, 0.051, 'pitch');
    close(angDiff(back.roll, plan.roll), 0, 0.051, 'roll');
    close(back.throw, 0.5, 1e-9);
    assert.equal(back.flipped, false);
  }
  // senkrecht nach oben: Richtung steckt in der Bildbreite
  const up = planFromSolution(planSolution({ ...proj, plan: { center: [0, 0, 0], yaw: 40, pitch: 90, roll: 0 } }, newProject()));
  close(up.pitch, 90, 1e-6); close(angDiff(up.yaw, 40), 0, 1e-6);
});

test('Planung: um die Modellmitte drehen', () => {
  const plan = { center: [2, -1, 0], yaw: -90, pitch: 40, roll: 0 };
  const q = rotatePlan(plan, 90, [0, 0, 0]);
  assert.deepEqual(q.center, [0, -1, -2]);
  close(q.yaw, 0, 1e-9);
  // Blick zeigt weiterhin zur Mitte: Achse von q.center Richtung +Z
  let x = plan;
  for (let i = 0; i < 4; i++) x = rotatePlan(x, 90, [0.5, 0, 0.5]);
  assert.deepEqual(x.center, plan.center);
  close(angDiff(x.yaw, plan.yaw), 0, 1e-9);
});

// ---- Bestehende Kalibrierungen bleiben unberührt
const verts = loadObjVertices(new URL('../examples/Gewoelbedecke_mit_Wandstreifen_16k.obj', import.meta.url));

function calibratedProject() {
  // 4 Projektoren im Innenring, wie aufgebaut (über Bodenspiegel, Bild gespiegelt), echt gelöst
  const project = newProject();
  const xs = verts.map((v) => v[0]), zs = verts.map((v) => v[2]);
  const mid = [(Math.min(...xs) + Math.max(...xs)) / 2, 0, (Math.min(...zs) + Math.max(...zs)) / 2];
  const truth = { center: [mid[0], -1.2, mid[2] - 0.6], yaw: 180, pitch: 55, roll: 0, mirror: true };
  for (let i = 0; i < 4; i++) {
    const p = project.projectors[i];
    const gt = planSolution({ ...p, plan: rotatePlan(truth, 90 * i, mid) }, project);
    const pts = [];
    for (const X of verts) {
      const pr = projectPoint(gt, X);
      if (pr.z > 0 && pr.u > 40 && pr.u < 1880 && pr.v > 40 && pr.v < 1040) pts.push({ world: X, image: [pr.u, pr.v] });
    }
    assert.ok(pts.length > 12, `Projektor ${i + 1} sieht das Modell (${pts.length})`);
    const step = Math.max(1, Math.floor(pts.length / 10));
    const res = solveProjector({ points: pts.filter((_, k) => k % step === 0).slice(0, 10), width: 1920, height: 1080, lens: getLensPreset(p.lens), mountMode: p.mountMode });
    assert.ok(res.ok, `Projektor ${i + 1} gelöst`);
    p.solution = res.solution;
  }
  return { project, mid };
}

test('Projektdatei mit 4 kalibrierten Projektoren: Planung ändert keine Kalibrierung', () => {
  const { project, mid } = calibratedProject();
  // so wie es vor der Planung gespeichert wurde (kein plan-Feld)
  const saved = JSON.stringify(project);
  const loaded = migrateProject(JSON.parse(saved));
  for (let i = 0; i < 8; i++) {
    assert.equal(JSON.stringify(loaded.projectors[i].solution), JSON.stringify(project.projectors[i].solution));
    assert.equal(loaded.projectors[i].plan, undefined);
  }
  const before = loaded.projectors.map((p) => JSON.stringify(exportProjector(p)));
  // Planung für alle 8 eintragen, auch für die schon kalibrierten
  loaded.projectors.forEach((p, i) => { p.plan = rotatePlan({ center: [mid[0] + 1, -1, mid[2]], yaw: -90, pitch: 30, roll: 0 }, 45 * i, mid); });
  for (let i = 0; i < 8; i++) {
    const p = loaded.projectors[i];
    if (i < 4) {
      assert.strictEqual(shownPose(p, loaded), p.solution, 'Kalibrierung gilt');
      assert.equal(JSON.stringify(exportProjector(p)), before[i], 'Export unverändert');
    } else {
      assert.equal(shownPose(p, loaded).planned, true, 'unkalibriert: Planung');
      assert.equal(exportProjector(p), null, 'Planung wird nicht exportiert');
      assert.equal(p.solution, null);
    }
  }
  // Speichern und wieder laden: Planung bleibt erhalten, Kalibrierung identisch
  const again = migrateProject(JSON.parse(JSON.stringify(loaded)));
  for (let i = 0; i < 8; i++) {
    assert.deepEqual(again.projectors[i].plan, loaded.projectors[i].plan);
    assert.equal(JSON.stringify(again.projectors[i].solution), JSON.stringify(project.projectors[i].solution));
  }
});

test('Planung aus einer echten Kalibrierung übernehmen trifft dieselbe Stelle', () => {
  const { project } = calibratedProject();
  const p = project.projectors[0];
  const s = p.solution;
  const plan = planFromSolution(s);
  assert.equal(plan.mirror, true);
  const q = planSolution({ ...p, plan }, project);
  // Bildecken landen (bis auf Rundung) an derselben Stelle
  for (const X of verts.filter((_, k) => k % 997 === 0)) {
    const a = projectPoint(s, X), b = projectPoint(q, X);
    if (a.z <= 0 || a.u < 0 || a.u > 1920 || a.v < 0 || a.v > 1080) continue;
    assert.ok(Math.hypot(a.u - b.u, a.v - b.v) < 3, `${a.u},${a.v} vs ${b.u},${b.v}`);
  }
});
