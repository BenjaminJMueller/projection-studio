// Schnelle Messung mit nachgebildeter Strecke: Ausgang → Projektor → Kamera mit Verzögerung, Übergang,
// Bildtakt und Rauschen. Die schnelle Messung muss dieselben Codes liefern wie ideale Bilder, und sie muss
// merken, wenn die Strecke nicht zum gemessenen Takt passt (dann misst camcal.js normal).
import test from 'node:test';
import assert from 'node:assert/strict';
import { stepEdge, fastTiming, captureFast, pairMismatch, stepSettled, stepDroop, exposureChange } from '../src/shared/fastcapture.js';
import { patternPlan, patternValue, GrayDecoder } from '../src/shared/graycode.js';

const PW = 1280, PH = 800, CW = 64, CH = 36, SHIFT = 3;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();

/** Ideales Kamerabild zu einem Muster: Kamerapixel (x, y) sieht Projektorpixel (20x + 7, 22y + 5). */
function ideal(f) {
  const out = new Uint8Array(CW * CH);
  for (let y = 0; y < CH; y++) for (let x = 0; x < CW; x++) {
    const on = f && patternValue(f, x * 20 + 7, y * 22 + 5, SHIFT);
    out[y * CW + x] = on ? 200 : 20;
  }
  return out;
}

/** Strecke: Muster wird latency ms nach show() sichtbar, Übergang rise ms lang, Bilder alle fi ms. */
function rig({ latency = 60, rise = 8, fi = 12, ack = 4, extra = () => 0, seed = 5 } = {}) {
  const hist = [[-1e9, null]];
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647 - 0.5);
  let next = now(), last = 0;
  const cache = new Map();
  const img = (f) => { if (!cache.has(f)) cache.set(f, ideal(f)); return cache.get(f); };
  const at = (t) => { let k = 0; for (let i = 0; i < hist.length; i++) if (hist[i][0] <= t) k = i; return k; };
  return {
    async show(f) { hist.push([now() + latency + extra(hist.length), f]); await wait(ack); },
    async tick() { next = Math.max(next + fi, now()); await wait(next - now()); last = now(); return last; },
    read() {
      const k = at(last), a = img(hist[k][1]);
      const mix = k > 0 ? Math.min(1, (last - hist[k][0]) / rise) : 1;
      const b = k > 0 ? img(hist[k - 1][1]) : a;
      const out = new Uint8Array(a.length);
      for (let i = 0; i < a.length; i++) out[i] = Math.max(0, Math.min(255, Math.round(mix * a[i] + (1 - mix) * b[i] + 3 * rnd())));
      return out;
    },
  };
}

/** Sprung messen wie camcal.js (prepare). */
async function measureEdge(r, f, before, ms = 400) {
  const b = before;
  await r.show(f);
  const t0 = now(), samples = [], times = [];
  const mean = (d) => d.reduce((a, x) => a + x, 0) / d.length;
  while (now() - t0 < ms) { const t = await r.tick(); samples.push([t - t0, mean(r.read())]); times.push(t); }
  return { edge: stepEdge(b, samples), times, after: samples.at(-1)[1] };
}

async function timingOf(r) {
  await r.show({ kind: 'black' }); await wait(200);
  const rise = await measureEdge(r, { kind: 'white' }, 20);
  const fall = await measureEdge(r, { kind: 'black' }, rise.after);
  return fastTiming([rise.edge, fall.edge], [...rise.times, ...fall.times]);
}

function decode(images, plan) {
  const dec = new GrayDecoder(CW, CH, plan);
  plan.frames.forEach((f, i) => dec.add(f, images[i]));
  return dec;
}

test('stepEdge/fastTiming: Verzögerung und Takt aus einem Sprung', () => {
  const s = [[10, 20], [22, 20], [34, 21], [46, 120], [58, 199], [70, 200], [82, 200], [94, 198]];
  assert.deepEqual(stepEdge(20, s), { lo: 34, hi: 58 });
  assert.equal(stepEdge(20, [[10, 120], [22, 200], [34, 200], [46, 200], [58, 200], [70, 200]]), null); // keine Verzögerung messbar
  assert.equal(stepEdge(20, s.map(([t]) => [t, 22])), null); // kein Sprung
  const t = fastTiming([{ lo: 34, hi: 58 }, { lo: 40, hi: 70 }], [0, 12, 24, 36, 48, 60, 72]);
  assert.equal(t.fi, 12);
  assert.equal(t.lo, 34); assert.equal(t.hi, 70);
  assert.equal(t.gap, 70 - 34 + 2 * t.margin + 3 * 12);
  assert.equal(fastTiming([{ lo: 34, hi: 58 }, null], [0, 12, 24, 36, 48, 60]), null);
});

test('pairMismatch: Muster + Umkehrung = Weiß + Schwarz', () => {
  const plan = patternPlan(PW, PH, SHIFT);
  const W = ideal({ kind: 'white' }), B = ideal({ kind: 'black' });
  const mask = [...W.keys()];
  const p = plan.frames[2], n = plan.frames[3], q = plan.frames[5];
  assert.ok(pairMismatch(ideal(p), ideal(n), W, B, mask) < 0.01);
  assert.ok(pairMismatch(ideal(p), ideal(q), W, B, mask) > 0.3); // falsches Bild
});

test('schnelle Messung: gleiche Codes wie ideale Bilder, deutlich schneller als Warten je Muster', async () => {
  const r = rig();
  const timing = await timingOf(r);
  assert.ok(timing, 'Takt messbar');
  const plan = patternPlan(PW, PH, SHIFT);
  const frames = [...plan.frames, { kind: 'white' }];
  const images = [];
  const t0 = now();
  const res = await captureFast(frames, timing, { ...r, now, wait, onImage: (i, img) => { images[i] = img; } });
  const ms = now() - t0;
  assert.ok(res.ok, JSON.stringify(res));
  assert.ok(res.counts.every((c) => c >= 2));
  const fast = decode(images, plan), ref = decode(plan.frames.map(ideal), plan);
  assert.deepEqual([...fast.code[0]], [...ref.code[0]]);
  assert.deepEqual([...fast.code[1]], [...ref.code[1]]);
  assert.deepEqual([...fast.depth[0]], [...ref.depth[0]]);
  // normale Messung: je Muster Verzögerung + 120 ms Reserve + 2 Bilder
  const normal = frames.length * (timing.hi + 120 + 2 * timing.fi);
  assert.ok(ms < normal * 0.6, `schnell ${Math.round(ms)} ms, normal ≈ ${Math.round(normal)} ms`);
});

test('schnelle Messung merkt, wenn die Verzögerung sich unterwegs ändert (Rückfall)', async () => {
  const r0 = rig();
  const timing = await timingOf(r0);
  // gleiche Strecke, aber ab Muster 12 kommt das Bild 70 ms später an (z. B. Kamera puffert)
  const r = rig({ extra: (k) => (k >= 12 ? 70 : 0) });
  const plan = patternPlan(PW, PH, SHIFT);
  const frames = [...plan.frames, { kind: 'white' }];
  const res = await captureFast(frames, timing, { ...r, now, wait, onImage: () => {} });
  assert.equal(res.ok, false);
});

test('schnelle Messung: zu wenige Kamerabilder je Muster → Rückfall', async () => {
  const r0 = rig();
  const timing = await timingOf(r0);
  const r = rig({ fi: 45 }); // Kamera liefert plötzlich viel seltener Bilder
  const plan = patternPlan(PW, PH, SHIFT);
  const res = await captureFast([...plan.frames, { kind: 'white' }], timing, { ...r, now, wait, onImage: () => {} });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'frames');
});

test('schnelle Messung: Abbrechen wirkt sofort', async () => {
  const r = rig();
  const timing = await timingOf(r);
  const plan = patternPlan(PW, PH, SHIFT);
  let k = 0;
  await assert.rejects(captureFast(plan.frames, timing, { ...r, now, wait, onImage: () => {}, aborted: () => ++k > 20 }), /abort/);
});

// ---------------------------------------------------------------- Kamera-Automatik aus (feste Kamera)
test('feste Kamera: Sprung steht (stepSettled), Nachregeln fällt auf (stepDroop, exposureChange)', () => {
  const flat = (n, v, t0 = 0) => Array.from({ length: n }, (_, i) => [t0 + 12 * (i + 1), v]);
  const s = [...flat(4, 20), [60, 120], ...flat(8, 200, 60)];
  assert.equal(stepSettled(20, s), true);
  assert.equal(stepSettled(20, s.slice(0, 11)), false); // noch zu kurz
  assert.equal(stepSettled(20, flat(14, 200)), false); // kein Bild vor dem Sprung: Verzögerung nicht messbar
  assert.equal(stepSettled(20, flat(14, 21)), false); // kein Sprung
  assert.ok(stepDroop(20, s) < 0.01);
  // Belichtungsautomatik: Weiß fällt nach dem Sprung wieder ab und steht deshalb auch nicht
  const ae = [...flat(4, 20), ...Array.from({ length: 12 }, (_, i) => [60 + 12 * i, 200 - 8 * i])];
  assert.equal(stepSettled(20, ae), false);
  assert.ok(stepDroop(20, ae) > 0.3);
  const W = ideal({ kind: 'white' }), B = ideal({ kind: 'black' });
  assert.equal(exposureChange(W, W, B), 0);
  assert.ok(exposureChange(W, W.map((v) => Math.round(v * 0.9)), B) > 0.08);
});

test('feste Kamera: weniger Muster, gleiche Codes, schneller als die schnelle Messung mit Umkehrungen', async () => {
  const r = rig();
  const timing = await timingOf(r);
  assert.ok(timing);
  const full = patternPlan(PW, PH, SHIFT), plan = patternPlan(PW, PH, SHIFT, { single: true });
  assert.equal(plan.frames.length, 2 + 2 * 3 * 2 + (full.bits[0] - 3) + (full.bits[1] - 3));
  assert.ok(plan.frames.filter((f) => f.kind === 'gray' && !f.solo).every((f) => f.bit >= full.bits[f.axis === 'x' ? 0 : 1] - 3));
  const run = async (pl, tm, minFrames) => {
    const frames = [...pl.frames, { kind: 'white' }], images = [];
    const t0 = now();
    const res = await captureFast(frames, tm, { ...r, now, wait, onImage: (i, img) => { images[i] = img; } }, { minFrames });
    return { res, images, ms: now() - t0 };
  };
  const a = await run(full, timing, 2);
  const b = await run(plan, { ...timing, frames: 2, gap: timing.gap - Math.round(timing.fi) }, 1);
  assert.ok(a.res.ok && b.res.ok, JSON.stringify([a.res, b.res]));
  const steady = decode(b.images, plan), ref = decode(full.frames.map(ideal), full);
  assert.deepEqual([...steady.code[0]], [...ref.code[0]]);
  assert.deepEqual([...steady.code[1]], [...ref.code[1]]);
  assert.deepEqual([...steady.depth[0]], [...ref.depth[0]]);
  assert.deepEqual([...steady.depth[1]], [...ref.depth[1]]);
  // Kontrast (Schärfemaß) hat ohne Umkehrung dieselbe Bedeutung
  for (let k = 0; k < full.bits[0]; k++) assert.ok(Math.abs(steady.contrast[0][k] - ref.contrast[0][k]) < 0.05);
  assert.ok(b.ms < a.ms * 0.75, `fest ${Math.round(b.ms)} ms, schnell ${Math.round(a.ms)} ms`);
});
