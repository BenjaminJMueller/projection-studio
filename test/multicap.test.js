import test from 'node:test';
import assert from 'node:assert/strict';
import { patternPlan, patternValue, GrayDecoder, filterCells } from '../src/shared/graycode.js';
import { lightCells, touches, patternGroups, GroupDecoder } from '../src/shared/multicap.js';

// Drei Projektoren im Kamerabild (Homographie Projektor → Kamera): A und B überschneiden sich,
// C liegt daneben und hat eine andere Auflösung. Dazu Fremdlicht, Streulicht der anderen und Rauschen.
const w = 400, h = 240, SHIFT = 3;
const PROJ = {
  A: { W: 1280, H: 800, M: [0.14, 0.01, 10, -0.01, 0.15, 20, 0, 0, 1] },
  B: { W: 1280, H: 800, M: [0.14, -0.01, 150, 0.01, 0.15, 60, 0, 0, 1] },
  C: { W: 1024, H: 768, M: [0.07, 0, 350, 0, 0.12, 130, 0, 0, 1] },
};
const inv = ([a, b, c, d, e, f]) => { const det = a * e - b * d; return [e / det, -b / det, (b * f - c * e) / det, -d / det, a / det, (c * d - a * f) / det]; };
for (const p of Object.values(PROJ)) p.I = inv(p.M);
let seed = 11;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5);
/** Kamerabild, wenn die Projektoren in `ids` das Muster f zeigen (alle anderen Schwarz). */
function shot(ids, f) {
  const out = new Uint8Array(w * h), direct = new Float32Array(w * h);
  let total = 0;
  for (const id of ids) {
    const { W, H, I } = PROJ[id];
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let s = 0;
      for (let k = 0; k < 4; k++) {
        const X = x + 0.25 + 0.5 * (k & 1), Y = y + 0.25 + 0.5 * (k >> 1);
        const u = I[0] * X + I[1] * Y + I[2], v = I[3] * X + I[4] * Y + I[5];
        if (u >= 0 && v >= 0 && u < W && v < H) s += patternValue(f, Math.floor(u), Math.floor(v), SHIFT);
      }
      direct[y * w + x] += s / 4; total += s / 4;
    }
  }
  const stray = (0.06 * total) / (w * h); // Rückstrahlung der Fläche: überall ein wenig
  for (let i = 0; i < out.length; i++) out[i] = Math.max(0, Math.min(255, Math.round(15 + 170 * (direct[i] + stray) + 2 * rnd())));
  return out;
}
const maps = () => {
  const black = shot([], { kind: 'black' });
  return Object.fromEntries(Object.keys(PROJ).map((id) => [id, lightCells(shot([id], { kind: 'white' }), black, w, h)]));
};
const single = (id) => {
  const plan = patternPlan(PROJ[id].W, PROJ[id].H, SHIFT), dec = new GrayDecoder(w, h, plan);
  for (const f of plan.frames) dec.add(f, shot([id], f));
  return dec;
};
const rmsTo = (id, cells) => {
  const M = PROJ[id].M;
  return Math.sqrt(cells.reduce((s, c) => s + (M[0] * c.u + M[1] * c.v + M[2] - c.x) ** 2 + (M[3] * c.u + M[4] * c.v + M[5] - c.y) ** 2, 0) / cells.length);
};

test('Kennung: Flächen im Kamerabild, Streulicht zählt nicht, Durchgänge ohne Berührung', () => {
  const m = maps();
  assert.ok(m.A.fraction > 0.1 && m.C.fraction > 0.03 && m.C.fraction < 0.2, JSON.stringify({ A: m.A.fraction, C: m.C.fraction }));
  assert.ok(touches(m.A, m.B) && !touches(m.A, m.C) && !touches(m.B, m.C));
  assert.deepEqual(patternGroups(['A', 'B', 'C'], m), [['A', 'C'], ['B']]);
  // getrennte Projektoren: Bereiche (own) überschneiden sich nicht
  assert.ok(!m.A.own.some((v, i) => v && m.C.own[i]));
  // drei, die sich paarweise berühren, brauchen drei Durchgänge; ein nicht sichtbarer steht allein
  const t = { lit: [1], reach: [1], own: [1], n: 1 };
  assert.equal(patternGroups(['x', 'y', 'z'], { x: t, y: t, z: t }).length, 3);
});

test('Gleichzeitig gemessen ergibt dieselben Zellen wie einzeln (auch bei verschiedener Auflösung)', () => {
  const m = maps();
  const members = ['A', 'C'].map((id) => ({ id, W: PROJ[id].W, H: PROJ[id].H, map: m[id] }));
  const g = new GroupDecoder(w, h, members, SHIFT);
  assert.deepEqual(g.plan.bits, patternPlan(1280, 800, SHIFT).bits);
  for (const f of g.plan.frames) g.add(f, shot(['A', 'C'], f));
  const a = g.assess();
  assert.ok(a.sharp > 0.45 && a.parts.A && a.parts.C && ['A', 'C'].includes(a.worst), JSON.stringify({ sharp: a.sharp, worst: a.worst }));
  assert.ok(g.litFraction > 0.1 && g.black);
  for (const part of g.parts) {
    const one = single(part.id), drop = a.parts[part.id].drop;
    assert.equal(drop, one.assess().drop);
    const cg = filterCells(part.dec.cells(drop)), cs = filterCells(one.cells(drop));
    assert.ok(cg.length > 150 && cg.length >= 0.97 * cs.length, `${part.id}: ${cg.length} statt ${cs.length} Zellen`);
    const rg = rmsTo(part.id, cg), rs = rmsTo(part.id, cs);
    assert.ok(rg < 0.3 && rg < rs + 0.05, `${part.id}: ${rg} px gleichzeitig, ${rs} px einzeln`);
    // keine Zelle außerhalb des eigenen Bereichs (nichts vom anderen Projektor übernommen)
    const map = m[part.id];
    assert.ok(cg.every((c) => map.own[Math.floor(c.y / map.cell) * map.cw + Math.floor(c.x / map.cell)]));
  }
});

test('Gleichzeitig auch ohne Umkehrmuster („Kamera-Automatik aus“): dieselben Zellen mit weniger Mustern', () => {
  const m = maps();
  const members = ['A', 'C'].map((id) => ({ id, W: PROJ[id].W, H: PROJ[id].H, map: m[id] }));
  const full = new GroupDecoder(w, h, members, SHIFT), solo = new GroupDecoder(w, h, members, SHIFT, { single: true });
  for (const g of [full, solo]) for (const f of g.plan.frames) g.add(f, shot(['A', 'C'], f));
  assert.ok(solo.plan.frames.length < full.plan.frames.length && solo.plan.frames.some((f) => f.solo));
  const a = full.assess(), b = solo.assess();
  for (const [i, part] of solo.parts.entries()) {
    const cs = filterCells(part.dec.cells(b.parts[part.id].drop)), cf = filterCells(full.parts[i].dec.cells(a.parts[part.id].drop));
    assert.ok(cs.length >= 0.95 * cf.length && rmsTo(part.id, cs) < 0.3, `${part.id}: ${cs.length} statt ${cf.length} Zellen, ${rmsTo(part.id, cs)} px`);
  }
});

test('Zur Abgrenzung: sich überschneidende Projektoren gleichzeitig wären falsch, deshalb wechseln sie sich ab', () => {
  const m = maps();
  const g = new GroupDecoder(w, h, ['A', 'B'].map((id) => ({ id, W: PROJ[id].W, H: PROJ[id].H, map: m[id] })), SHIFT);
  for (const f of g.plan.frames) g.add(f, shot(['A', 'B'], f));
  const a = g.assess();
  const n = filterCells(g.parts[0].dec.cells(a.parts.A.drop)).length, ref = filterCells(single('A').cells(a.parts.A.drop)).length;
  assert.ok(n < 0.9 * ref, `${n} von ${ref}`);
});

// ---------------------------------------------------------------- Gewölbe, simulierte Kamera
// Innenring wie in test/globalcal.test.js, Kamera weiter weg und weitwinklig: sie sieht drei bis vier
// Projektoren auf einmal. Gleichzeitig gemessen müssen dieselben Zellen herauskommen wie nacheinander,
// mit weniger Mustern.
import fs from 'node:fs';
import { makeSimSource } from './e2e/simCamera.js';
import { thinCells } from '../src/shared/graycode.js';

test('Gewölbe: gleichzeitig gemessen ergibt dieselben Zellen wie nacheinander, mit weniger Mustern', { timeout: 300000 }, () => {
  const v = [], f = [];
  for (const l of fs.readFileSync(new URL('../examples/Gewoelbedecke_mit_Wandstreifen_16k.obj', import.meta.url), 'utf8').split('\n')) {
    if (l.startsWith('v ')) v.push(l.trim().split(/\s+/).slice(1, 4).map(Number));
    else if (l.startsWith('f ')) { const ix = l.trim().split(/\s+/).slice(1).map((s) => Number(s.split('/')[0]) - 1); for (let k = 1; k + 1 < ix.length; k++) f.push(ix[0], ix[k], ix[k + 1]); }
  }
  const model = { geometry: { attributes: { position: { array: Float32Array.from(v.flat()), count: v.length } }, index: { array: Uint32Array.from(f) } } };
  const W = 1920, H = 1080;
  const mk = (C, target, up) => {
    const sub = (a, b) => a.map((x, i) => x - b[i]), nrm = (a) => { const l = Math.hypot(...a); return a.map((x) => x / l); };
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const z = nrm(sub(target, C)), x = nrm(cross(z, up)), y = cross(z, x), R = [x, y, z];
    return { R, t: R.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2])), f: 0.5 * W, cx: 965, cy: 1.186 * H, mirror: false };
  };
  const col = [2.0, 0, -1.8];
  const inner = (dir, off, h, ty) => mk([col[0] + dir[0] * off, h, col[2] + dir[2] * off], [col[0] + dir[0] * 4, ty, col[2] + dir[2] * 4], dir.map((x) => -x));
  const truth = { P1: inner([0, 0, -1], 1.0, -2.0, 0.65), P2: inner([1, 0, 0], 1.0, -1.6, 0.4), P3: inner([-1, 0, 0], 1.0, -1.6, 0.4), P4: inner([0, 0, 1], 1.0, -2.0, 0.65) };
  const ids = Object.keys(truth);
  const src = makeSimSource(model, Object.fromEntries(ids.map((id) => [id, { solution: truth[id], resolution: [W, H] }])), { hfov: 95, below: 3.2 });
  const shoot = (pids, fr) => { src.pattern = { projectors: pids, frame: fr, shift: SHIFT, level: 255 }; return src.render(); };
  let single = 0, together = 0, grouped = 0;
  for (const pair of [['P1', 'P2'], ['P3', 'P1']]) {
    src.aimAt(...pair);
    const black = shoot([], { kind: 'black' });
    const m = Object.fromEntries(ids.map((id) => [id, lightCells(shoot([id], { kind: 'white' }), black, src.width, src.height)]));
    const seen = ids.filter((id) => m[id].fraction > 0.005);
    const one = {};
    for (const id of seen) {
      const plan = patternPlan(W, H, SHIFT), dec = new GrayDecoder(src.width, src.height, plan);
      for (const fr of plan.frames) { dec.add(fr, shoot([id], fr)); single++; }
      one[id] = thinCells(filterCells(dec.cells(dec.assess().drop)), W, H, 300);
    }
    const rounds = patternGroups(seen, m);
    assert.ok(seen.length >= 3 && rounds.length < seen.length, `Standort ${pair}: ${rounds.map((r) => r.join('+')).join(' | ')}`);
    for (const round of rounds) {
      const g = new GroupDecoder(src.width, src.height, round.map((id) => ({ id, W, H, map: m[id] })), SHIFT);
      for (const fr of g.plan.frames) { g.add(fr, shoot(round, fr)); together++; }
      const a = g.assess();
      if (round.length > 1) grouped++;
      for (const p of g.parts) {
        const cells = thinCells(filterCells(p.dec.cells(a.parts[p.id].drop)), W, H, 300), ref = one[p.id];
        assert.ok(cells.length >= 30 && Math.abs(cells.length - ref.length) <= 0.03 * ref.length, `${p.id}: ${cells.length} statt ${ref.length} Zellen`);
        // gleiche Zellen liegen an derselben Stelle im Kamerabild
        const at = new Map(ref.map((c) => [`${c.u},${c.v}`, c]));
        const d = cells.map((c) => { const o = at.get(`${c.u},${c.v}`); return o ? Math.hypot(o.x - c.x, o.y - c.y) : null; }).filter((x) => x !== null);
        assert.ok(d.length >= 0.9 * cells.length && Math.max(...d) < 0.25, `${p.id}: ${d.length} gemeinsame Zellen, größte Abweichung ${Math.max(...d)} px`);
      }
    }
  }
  assert.ok(grouped >= 2 && together <= 0.75 * single, `${together} statt ${single} Muster`);
});
