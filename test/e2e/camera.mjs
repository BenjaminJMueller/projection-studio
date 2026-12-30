// Kamera-Kalibrierung mit simulierter Kamera: ein Projektor an mehreren Standorten (Teil „einzeln“),
// Gesamtausgleich P1–P4, Überlappungen nachmessen und „Gleichzeitig“ (Teil „gesamt“), Tagesabgleich (Teil „tag“). Eigenes Skript, damit
// es in der CI neben smoke.mjs auf eigenen Rechnern läuft; die Messungen brauchen den größten Teil der Zeit.
// Aufruf: xvfb-run -a node test/e2e/camera.mjs [ausgabeordner] [einzeln|gesamt|tag]  (ohne Teil: alle)
import path from 'node:path';
import fs from 'node:fs';
import { root, launchApp, skipOnboarding, calibrateDemo, openOutputA, finish } from './lib/app.mjs';
const outDir = process.argv[2] || path.join(root, 'test-output');
const part = process.argv[3] || 'alle';
if (!['alle', 'einzeln', 'gesamt', 'tag'].includes(part)) throw new Error('Teil unbekannt: ' + part);
fs.mkdirSync(outDir, { recursive: true });

const { app, win, errors } = await launchApp();
await skipOnboarding(win);
await calibrateDemo(win);
const outWin = await openOutputA(app, win, errors);
await win.evaluate(() => { window.__app.S.project.view.outputMode = 'grid'; window.__app.refresh(); });
// Nach „Übernehmen“ warten, bis der Solver die neuesten Lösungen geliefert hat, statt eine feste Zeit: unter Last
// (CI) war die feste Wartezeit manchmal zu kurz und der Fehler eines Projektors noch der einer Zwischenlösung.
const solverIdle = async () => {
  await win.waitForFunction(() => window.__app.solvesPending() === 0, null, { timeout: 60000 }).catch(() => errors.push('error: Solver wird nicht fertig'));
  await win.waitForTimeout(300);
};

if (part === 'alle' || part === 'einzeln') {
  // Kamera-Kalibrierung mit simulierter Kamera
  await win.click('#modes button[data-mode=calibrate]');
  // Kamera, die beim Feststellen der Belichtung nicht mehr antwortet (so unter macOS gesehen):
  // „Abbrechen“ muss trotzdem sofort zurück zum Einrichten führen.
  await win.evaluate(() => {
    const { camcal } = window.__app;
    const never = () => new Promise(() => {});
    const black = { data: new Uint8Array(64 * 36), w: 64, h: 36 };
    camcal.useSource({ width: 64, height: 36, video: null, controls: () => ({}), auto: async () => true, lock: never, darker: never,
      frame: async () => { await new Promise((r) => setTimeout(r, 30)); return black; }, grab: never, autofocus: never });
  });
  await win.evaluate(() => window.__app.camcal.open('P2'));
  await win.waitForSelector('#camSheet:not(.hidden) #btnCamMeasure:not([disabled])', { timeout: 20000 });
  await win.click('#btnCamMeasure');
  await win.waitForSelector('#btnCamCancel', { timeout: 5000 });
  await win.waitForTimeout(800);
  const hang = await win.evaluate(() => document.getElementById('camProgText')?.textContent || '');
  await win.click('#btnCamCancel');
  const cancelled = await win.waitForSelector('#btnCamMeasure', { timeout: 3000 }).then(() => true, () => false);
  const hangState = await win.evaluate(() => ({ step: window.__app.camcal.state.step, busy: window.__app.camcal.state.busy }));
  if (!/Belichtung|exposure/i.test(hang) || !cancelled || hangState.step !== 'setup' || hangState.busy) errors.push('error: Abbrechen bei hängender Kamera ' + JSON.stringify({ hang, cancelled, ...hangState }));
  await win.evaluate(() => window.__app.camcal.close());
  // Ohne Lösung aus Punkten von Hand lässt sich nicht messen, der Assistent sagt warum. Andere Startarten gibt es nicht.
  {
    await win.evaluate(() => { const p = window.__app.S.project.projectors[1]; window.__keep = p.solution; p.solution = null; });
    await win.evaluate(() => window.__app.camcal.open('P2'));
    await win.waitForSelector('#camSheet:not(.hidden) #btnCamMeasure', { timeout: 20000 });
    const st = await win.evaluate(() => ({ disabled: document.getElementById('btnCamMeasure').disabled, note: document.querySelector('#camSheet .cam-notes')?.textContent || '', refSelect: !!document.getElementById('camRef') }));
    await win.evaluate(() => { window.__app.camcal.close(); window.__app.S.project.projectors[1].solution = window.__keep; });
    if (!st.disabled || !/4 grobe Punkte|4 rough points/.test(st.note) || st.refSelect) errors.push('error: Kamera ohne Punkte von Hand ' + JSON.stringify(st));
  }
  // Kamera-Kalibrierung: P3 nur mit 4 groben Punkten (±25 px), dann Kamera an 3 Standorten
  await win.evaluate(async (simUrl) => {
    const { makeSimSource } = await import(simUrl);
    const { S, camcal, refresh, scheduleSolve } = window.__app;
    const p = S.project.projectors[2];
    window.__truth3 = JSON.parse(JSON.stringify(p.solution));
    let r = 3;
    const rnd = () => ((r = (r * 16807) % 2147483647) / 2147483647 - 0.5);
    p.points = p.points.filter((_, i) => [0, 2, 5, 6].includes(i)).map((x) => ({ ...x, image: [x.image[0] + 50 * rnd(), x.image[1] + 50 * rnd()] }));
    p.solution = null;
    scheduleSolve(p);
    const src = makeSimSource(S.model, { [p.id]: { solution: window.__truth3, resolution: p.resolution } });
    window.__sim = src;
    src.aimAtImage(p.id, 0.3, 0.55);
    camcal.useSource(src);
    S.activeId = p.id;
    refresh();
  }, new URL('./simCamera.js', import.meta.url).href);
  await win.waitForFunction(() => window.__app.S.project.projectors[2].solution, null, { timeout: 30000 });
  const errOf = async (key) => win.evaluate(async (key) => {
    const { projectPoint } = await import('../core/solver.js');
    const p = window.__app.S.project.projectors[2], pos = window.__app.S.model.geometry.attributes.position.array;
    const sol = key === 'result' ? window.__app.camcal.state.result.solution : p.solution;
    let se = 0, n = 0;
    for (let i = 0; i < pos.length; i += 3 * 29) {
      const X = [pos[i], pos[i + 1], pos[i + 2]];
      const a = projectPoint(window.__truth3, X);
      if (a.z <= 0 || a.u < 0 || a.v < 0 || a.u >= p.resolution[0] || a.v >= p.resolution[1]) continue;
      const b = projectPoint(sol, X);
      se += (a.u - b.u) ** 2 + (a.v - b.v) ** 2; n++;
    }
    return Math.sqrt(se / n);
  }, key);
  const rough3 = await errOf('solution');
  await win.evaluate(() => window.__app.camcal.open('P3'));
  await win.waitForSelector('#camSheet:not(.hidden) #btnCamMeasure:not([disabled])', { timeout: 20000 });
  await win.waitForTimeout(300);
  await win.screenshot({ path: path.join(outDir, '14-kamera-erster-1.png') });
  await outWin.screenshot({ path: path.join(outDir, '14-kamera-fokusbild.png') });
  const tCam = Date.now();
  await win.click('#btnCamMeasure');
  await win.waitForTimeout(1500);
  await outWin.screenshot({ path: path.join(outDir, '14-kamera-muster.png') });
  await win.waitForSelector('#btnCamApply:not([disabled])', { timeout: 180000 });
  const self1 = await errOf('result');
  await win.screenshot({ path: path.join(outDir, '14-kamera-erster-2.png') });
  await win.evaluate(() => window.__sim.aimAtImage('P3', 0.72, 0.55));
  await win.click('#btnCamAnother');
  await win.waitForSelector('#btnCamMeasure:not([disabled])');
  await win.click('#btnCamMeasure');
  await win.waitForSelector('#btnCamApply:not([disabled])', { timeout: 180000 });
  // dritter Standort mit nachgebildeter Strecke (Verzögerung, Übergang, Bildtakt): „Schnell messen“
  await win.evaluate(async (simUrl) => {
    const { withLatency } = await import(simUrl);
    window.__app.camcal.useSource(withLatency(window.__sim));
    window.__sim.aimAtImage('P3', 0.5, 0.85);
  }, new URL('./simCamera.js', import.meta.url).href);
  await win.click('#btnCamAnother');
  await win.waitForSelector('#btnCamMeasure:not([disabled])');
  const fastOn = await win.evaluate(() => document.querySelector('#segCamFast button.on')?.dataset.fast === '1');
  const tFast = Date.now();
  await win.click('#btnCamMeasure');
  await win.waitForSelector('#btnCamApply:not([disabled])', { timeout: 180000 });
  const fastRun = await win.evaluate(() => ({ mode: window.__app.camcal.state.lastMode, timing: window.__app.camcal.state.timing }));
  console.log('Schnell messen (simulierte Strecke):', ((Date.now() - tFast) / 1000).toFixed(1), 's', JSON.stringify(fastRun));
  if (!fastOn || fastRun.mode !== 'fast') errors.push('error: Schnell messen nicht benutzt ' + JSON.stringify({ fastOn, ...fastRun }));
  // vierter Standort mit „Kamera-Automatik aus“ (feste Kamera): weniger Muster, gleiche Genauigkeit
  {
    const errFast = await errOf('result');
    await win.evaluate(() => { localStorage.setItem('kalib.steadyCamera', '1'); window.__sim.aimAtImage('P3', 0.3, 0.3); });
    await win.click('#btnCamAnother');
    await win.waitForSelector('#btnCamMeasure:not([disabled])');
    const steadyOn = await win.evaluate(() => document.getElementById('swCamSteady')?.checked);
    await win.screenshot({ path: path.join(outDir, '14-kamera-automatik-aus.png') });
    const t0 = Date.now();
    await win.click('#btnCamMeasure');
    await win.waitForSelector('#btnCamApply:not([disabled])', { timeout: 180000 });
    const mode = await win.evaluate(() => window.__app.camcal.state.lastMode);
    const errSteady = await errOf('result');
    console.log('Kamera-Automatik aus (simulierte Strecke):', ((Date.now() - t0) / 1000).toFixed(1), 's', mode, JSON.stringify({ errFast, errSteady }));
    if (!steadyOn || mode !== 'steady') errors.push('error: Kamera-Automatik aus nicht benutzt ' + JSON.stringify({ steadyOn, mode }));
    // Haken gesetzt, aber die Kamera regelt langsam nach (4 % je Sekunde dunkler): das fällt erst am Weiß am
    // Ende auf. Dann muss wie ohne Haken neu vorbereitet und gemessen werden, mit gültigem Ergebnis.
    const simUrl = new URL('./simCamera.js', import.meta.url).href;
    await win.evaluate(async (simUrl) => {
      const { withLatency } = await import(simUrl);
      const src = withLatency(window.__sim), read = src.read, t0 = performance.now();
      src.read = () => { const f = read(); const k = Math.max(0.6, 1 - 0.04 * (performance.now() - t0) / 1000); for (let i = 0; i < f.data.length; i++) f.data[i] = Math.round(f.data[i] * k); return f; };
      window.__app.camcal.useSource(src);
      window.__sim.aimAtImage('P3', 0.7, 0.3);
    }, simUrl);
    await win.click('#btnCamAnother');
    await win.waitForSelector('#btnCamMeasure:not([disabled])');
    await win.click('#btnCamMeasure');
    await win.waitForSelector('#btnCamApply:not([disabled])', { timeout: 180000 });
    const back = await win.evaluate(() => ({ mode: window.__app.camcal.state.lastMode, off: window.__app.camcal.state.steadyOff }));
    const errBack = await errOf('result');
    console.log('Kamera-Automatik aus, Kamera regelt nach:', JSON.stringify(back), errBack.toFixed(2), 'px');
    if (!back.off || back.mode === 'steady' || !(errBack < 3)) errors.push('error: Rückfall bei nachregelnder Kamera ' + JSON.stringify({ ...back, errBack }));
    await win.evaluate(async (simUrl) => {
      localStorage.removeItem('kalib.steadyCamera');
      const { withLatency } = await import(simUrl);
      window.__app.camcal.useSource(withLatency(window.__sim));
    }, simUrl);
  }
  await win.waitForTimeout(300);
  await win.screenshot({ path: path.join(outDir, '14-kamera-erster-3.png') });
  const self2 = await errOf('result');
  // darunter dieselben Kacheln auf dem 3D-Modell, mit Kamera-Standorten
  {
    const room = await win.evaluate(() => { const c = document.querySelector('#camSheet .cam-room'); return c ? { w: c.width, h: c.height } : null; });
    if (!(room?.w > 100 && room?.h > 100)) errors.push('error: 3D-Ansicht der gemessenen Fläche fehlt ' + JSON.stringify(room));
    await win.locator('#camSheet .cam-maps').screenshot({ path: path.join(outDir, '14-kamera-ergebnis-3d.png') });
  }
  await win.click('#camSheet .cam-maps .seg button:nth-child(2)');
  await win.waitForTimeout(300);
  await win.screenshot({ path: path.join(outDir, '14-kamera-ergebnis-schaerfe.png') });
  await win.click('#btnCamApply');
  await win.waitForFunction(() => window.__app.S.project.projectors[2].autoPoints.length, null, { timeout: 30000 });
  await solverIdle();
  const self3 = await errOf('solution');
  const selfInfo = await win.evaluate(() => { const p = window.__app.S.project.projectors[2]; return { off: p.points.filter((x) => !x.enabled).length, points: p.autoPoints.length, mirror: !!p.solution.mirror, truthMirror: !!window.__truth3.mirror, joint: window.__app.camcal.state.result?.joint }; });
  console.log(`Kamera-Kalibrierung: grob ${rough3.toFixed(1)} px → 1 Standort ${self1.toFixed(2)} px → 3 Standorte ${self2.toFixed(2)} px → übernommen ${self3.toFixed(2)} px, ${((Date.now() - tCam) / 1000).toFixed(1)} s`, JSON.stringify(selfInfo));
  if (!(self2 < 3 && self3 < 3 && self2 < rough3 / 3 && selfInfo.points > 30 && selfInfo.mirror === selfInfo.truthMirror)) errors.push(`error: Kamera-Kalibrierung grob ${rough3} → ${self1} → ${self2} → ${self3} ` + JSON.stringify(selfInfo));
}

if (part === 'alle' || part === 'gesamt') {
  await win.click('#modes button[data-mode=calibrate]');
  // Gesamtausgleich: P1–P4 nur grob (4 Punkte ±25 px, keine Kamera-Punkte), Kamera an 4 Standorten
  await win.evaluate(async (simUrl) => {
    const { makeSimSource } = await import(simUrl);
    const { S, camcal, refresh, scheduleSolve } = window.__app;
    const ps = S.project.projectors.slice(0, 4);
    window.__truthAll = Object.fromEntries(ps.map((p) => [p.id, JSON.parse(JSON.stringify(p.solution))]));
    let r = 5;
    const rnd = () => ((r = (r * 16807) % 2147483647) / 2147483647 - 0.5);
    const { projectPoint } = await import('../core/solver.js');
    for (const p of ps) {
      // 5 Punkte an Modellecken, die der (wahre) Projektor trifft, grob daneben geklickt
      const t = window.__truthAll[p.id], V = S.model.featureVertices, vis = [];
      for (let i = 0; i < V.length; i += 3) { const X = [V[i], V[i + 1], V[i + 2]], q = projectPoint(t, X); if (q.z > 0 && q.u > 60 && q.u < 1860 && q.v > 60 && q.v < 1020) vis.push({ X, q }); }
      p.points = [[0.12, 0.15], [0.88, 0.15], [0.5, 0.5], [0.2, 0.88], [0.8, 0.85]].map(([a, b], k) => {
        const best = vis.reduce((m, v) => { const d = Math.hypot(v.q.u - a * 1920, v.q.v - b * 1080); return d < m.d ? { d, v } : m; }, { d: Infinity }).v;
        return { id: k + 1, world: best.X, image: [best.q.u + 50 * rnd(), best.q.v + 50 * rnd()], enabled: true };
      });
      p.autoPoints = []; p.autoCal = null; p.solution = null;
      scheduleSolve(p);
    }
    const src = makeSimSource(S.model, Object.fromEntries(ps.map((p) => [p.id, { solution: window.__truthAll[p.id], resolution: p.resolution }])));
    window.__sim = src;
    src.aimAt('P1', 'P2');
    camcal.useSource(src);
    refresh();
  }, new URL('./simCamera.js', import.meta.url).href);
  await win.waitForFunction(() => window.__app.S.project.projectors.slice(0, 4).every((p) => p.solution), null, { timeout: 30000 });
  const errAll = () => win.evaluate(async () => {
    const { projectPoint } = await import('../core/solver.js');
    const { S } = window.__app, pos = S.model.geometry.attributes.position.array, out = {};
    for (const p of S.project.projectors.slice(0, 4)) {
      let se = 0, n = 0;
      for (let i = 0; i < pos.length; i += 3 * 29) {
        const X = [pos[i], pos[i + 1], pos[i + 2]], a = projectPoint(window.__truthAll[p.id], X);
        if (a.z <= 0 || a.u < 0 || a.v < 0 || a.u >= p.resolution[0] || a.v >= p.resolution[1]) continue;
        const b = projectPoint(p.solution, X);
        se += (a.u - b.u) ** 2 + (a.v - b.v) ** 2; n++;
      }
      out[p.id] = +Math.sqrt(se / n).toFixed(2);
    }
    return out;
  });
  const roughAll = await errAll();
  await win.click('#btnCamGlobal');
  await win.waitForSelector('#camSheet:not(.hidden) #btnCamMeasure:not([disabled])', { timeout: 20000 });
  await win.waitForTimeout(300);
  await win.screenshot({ path: path.join(outDir, '15-gesamtausgleich-1.png') });
  const tAll = Date.now();
  for (const [k, pair] of [['P1', 'P2'], ['P2', 'P4'], ['P3', 'P1'], ['P4', 'P3']].entries()) {
    if (k) { await win.evaluate((pr) => window.__sim.aimAt(...pr), pair); await win.click('#btnCamAnother'); await win.waitForSelector('#btnCamMeasure:not([disabled])'); }
    await win.click('#btnCamMeasure');
    await win.waitForSelector('#btnCamApply:not([disabled])', { timeout: 300000 });
  }
  await win.waitForTimeout(300);
  await win.screenshot({ path: path.join(outDir, '15-gesamtausgleich-2.png') });
  await win.click('#camSheet .cam-maps .seg button:nth-child(1)');
  await win.waitForTimeout(300);
  await win.screenshot({ path: path.join(outDir, '15-gesamtausgleich-3d.png') });
  const globalInfo = await win.evaluate(() => {
    const W = window.__app.camcal.state;
    return { sessions: W.sessions.map((x) => x.views.map((v) => `${v.id}:${v.cells.length}`).join(' ')), results: Object.fromEntries(Object.entries(W.result?.results || {}).map(([id, r]) => [id, r.ok ? `${r.used} Punkte, ${r.solution.rms.toFixed(2)} px` : r.message])) };
  });
  console.log('Gesamtausgleich Messungen:', JSON.stringify(globalInfo));
  await win.click('#btnCamApply');
  await win.waitForFunction(() => window.__app.S.project.projectors.slice(0, 4).every((p) => p.autoPoints.length), null, { timeout: 30000 }).catch(() => errors.push('error: Gesamtausgleich hat nicht alle Projektoren übernommen ' + JSON.stringify(globalInfo)));
  await solverIdle();
  const afterAll = await errAll();
  console.log('Gesamtausgleich: grob', JSON.stringify(roughAll), '→', JSON.stringify(afterAll), `${((Date.now() - tAll) / 1000).toFixed(1)} s`);
  if (!Object.keys(afterAll).every((id) => afterAll[id] < 3 && afterAll[id] < roughAll[id])) errors.push('error: Gesamtausgleich ' + JSON.stringify({ roughAll, afterAll }));
  await win.evaluate(() => { const a = window.__app; a.S.activeId = 'P1'; a.S.project.view.outputMode = 'grid'; a.refresh(); });
  // Überlappungen nachmessen: die Projektoren weichen vom Lochkamera-Modell ab (wie Linse oder Spiegel),
  // das kann keine Kalibrierung abbilden. Die Kamera misst die Überlappungen, das Ergebnis landet in der Feinkorrektur.
  await win.evaluate(async (simUrl) => {
    const { makeSimSource } = await import(simUrl);
    const { S, camcal, refresh } = window.__app;
    const ps = S.project.projectors.slice(0, 4);
    const dist = (k) => (u, v) => [4 * Math.sin((u / 1920) * 4.1 + k) * Math.cos((v / 1080) * 2.3 - k), 3.5 * Math.cos((u / 1920) * 3.3 - 0.7 * k) * Math.sin((v / 1080) * 3.1 + k)];
    const src = makeSimSource(S.model, Object.fromEntries(ps.map((p, k) => [p.id, { solution: window.__truthAll[p.id], resolution: p.resolution, distort: dist(k + 1) }])));
    window.__simOv = src;
    src.aimAt('P1', 'P2');
    camcal.useSource(src);
    S.activeId = 'P1';
    refresh();
  }, new URL('./simCamera.js', import.meta.url).href);
  await win.click('#modes button[data-mode=calibrate]');
  await win.click('[data-cal=warp]');
  await win.waitForSelector('#btnOverlapMeasure:not([disabled])', { timeout: 10000 });
  await win.click('#btnOverlapMeasure');
  await win.waitForSelector('#camSheet:not(.hidden) #btnCamMeasure:not([disabled])', { timeout: 20000 });
  await win.waitForTimeout(300);
  await win.screenshot({ path: path.join(outDir, '17-ueberlappung-1.png') });
  {
    const tOv = Date.now();
    for (const [k, pair] of [['P1', 'P2'], ['P2', 'P4'], ['P3', 'P1']].entries()) {
      if (k) { await win.evaluate((pr) => window.__simOv.aimAt(...pr), pair); await win.click('#btnCamAnother'); await win.waitForSelector('#btnCamMeasure:not([disabled])'); }
      await win.click('#btnCamMeasure');
      await win.waitForSelector('#btnCamApply:not([disabled])', { timeout: 300000 });
    }
    await win.waitForTimeout(300);
    await win.screenshot({ path: path.join(outDir, '17-ueberlappung-2-ergebnis.png') });
    const ov = await win.evaluate(() => Object.fromEntries(Object.entries(window.__app.camcal.state.result?.results || {}).map(([id, r]) => [id, r.ok ? `${r.before.rms.toFixed(2)}→${r.after.rms.toFixed(2)} px, ${Math.round(r.measured * 100)} %` : r.message])));
    console.log('Überlappungen nachmessen:', JSON.stringify(ov), `${((Date.now() - tOv) / 1000).toFixed(1)} s`);
    await win.click('#btnCamApply');
    await win.waitForTimeout(500);
    const fixed = await win.evaluate(() => window.__app.S.project.projectors.slice(0, 4).filter((p) => p.warp?.fix).map((p) => p.id));
    if (fixed.length < 2) errors.push('error: Überlappungen nicht übernommen ' + JSON.stringify({ ov, fixed }));
    await win.screenshot({ path: path.join(outDir, '17-ueberlappung-3-feinkorrektur.png') });
    await win.click('#btnOverlapCheck');
    await outWin.waitForTimeout(1200);
    if ((await win.evaluate(() => window.__app.S.project.view.outputMode)) !== 'overlap') errors.push('error: Prüfbild Überlappung nicht an');
    await outWin.screenshot({ path: path.join(outDir, '17-ueberlappung-4-ausgang.png') });
    await win.evaluate(() => { const w = window.__app.S.project.projectors[0].warp; w.fix.off = true; window.__app.refresh(); });
    await outWin.waitForTimeout(1200);
    await outWin.screenshot({ path: path.join(outDir, '17-ueberlappung-5-ausgang-ohne.png') });
    await win.evaluate(() => { const w = window.__app.S.project.projectors[0].warp; w.fix.off = false; window.__app.refresh(); });
    await win.click('#btnOverlapCheck');
    if ((await win.evaluate(() => window.__app.S.project.view.outputMode)) === 'overlap') errors.push('error: Prüfbild Überlappung geht nicht wieder aus');
  }

  // Gesamtausgleich „Gleichzeitig“ mit Überlappungen: die Kamera sieht mehrere Projektoren, die sich im Kamerabild
  // nicht berühren, messen zusammen; dieselben Aufnahmen ergeben Ausgleich und Feinkorrektur der Überlappungen.
  {
    await win.evaluate(async (simUrl) => {
      const { makeSimSource, withLatency } = await import(simUrl);
      const { S, camcal, refresh } = window.__app;
      const ps = S.project.projectors.slice(0, 4);
      // zurück auf den groben Stand: nur die Punkte von Hand, keine Kamera-Punkte, keine Überlappungs-Korrektur
      for (const p of ps) { p.points.forEach((x) => { x.enabled = true; }); p.autoPoints = []; p.autoCal = null; p.solution = null; if (p.warp) delete p.warp.fix; window.__app.scheduleSolve(p); }
      const dist = (k) => (u, v) => [4 * Math.sin((u / 1920) * 4.1 + k) * Math.cos((v / 1080) * 2.3 - k), 3.5 * Math.cos((u / 1920) * 3.3 - 0.7 * k) * Math.sin((v / 1080) * 3.1 + k)];
      // weiter weg und weitwinkliger: so sieht die Kamera drei bis vier Projektoren auf einmal
      const src = makeSimSource(S.model, Object.fromEntries(ps.map((p, k) => [p.id, { solution: window.__truthAll[p.id], resolution: p.resolution, distort: dist(k + 1) }])), { hfov: 95, below: 3.2 });
      window.__simAll = src;
      window.__simAllFast = withLatency(src);
      src.aimAt('P1', 'P2');
      camcal.useSource(src);
      S.activeId = 'P1';
      refresh();
    }, new URL('./simCamera.js', import.meta.url).href);
    await win.waitForFunction(() => window.__app.S.project.projectors.slice(0, 4).every((p) => p.solution), null, { timeout: 30000 });
    await win.click('[data-cal=points]');
    const roughSim = await errAll();
    await win.evaluate(() => window.__app.camcal.openGlobal());
    await win.waitForSelector('#camSheet:not(.hidden) #btnCamMeasure:not([disabled])', { timeout: 20000 });
    const before = await win.evaluate(() => ({ all: document.querySelector('#segCamAll button.on')?.textContent, ov: document.getElementById('swCamOverlap').checked }));
    if (!/Nacheinander|One by one/.test(before.all) || before.ov) errors.push('error: Gesamtausgleich muss ohne eigene Wahl wie bisher messen ' + JSON.stringify(before));
    await win.click('#segCamAll button:nth-child(2)');
    await win.waitForTimeout(200);
    if (!(await win.evaluate(() => document.getElementById('swCamOverlap').checked))) errors.push('error: „Gleichzeitig“ schaltet „Überlappungen mitmessen“ nicht ein');
    await win.screenshot({ path: path.join(outDir, '18-gleichzeitig-1.png') });
    const tSim = Date.now(), rounds = [];
    for (const [k, pair] of [['P1', 'P2'], ['P3', 'P1']].entries()) {
      if (k) { await win.evaluate((pr) => window.__simAll.aimAt(...pr), pair); await win.click('#btnCamAnother'); await win.waitForSelector('#btnCamMeasure:not([disabled])'); }
      // ein Standort mit echter Strecke: „Schnell messen“ muss auch mit mehreren Projektoren zugleich laufen
      if (k === 1) await win.evaluate(() => window.__app.camcal.useSource(window.__simAllFast));
      await win.click('#btnCamMeasure');
      if (!k) { await win.waitForFunction(() => window.__app.camcal.state.groups, null, { timeout: 60000 }); await win.screenshot({ path: path.join(outDir, '18-gleichzeitig-2-misst.png') }); }
      await win.waitForSelector('#btnCamApply:not([disabled])', { timeout: 300000 });
      rounds.push(await win.evaluate(() => ({ g: window.__app.camcal.state.groups.map((r) => r.join('+')).join(' | '), mode: window.__app.camcal.state.lastMode })));
    }
    await win.waitForTimeout(300);
    await win.screenshot({ path: path.join(outDir, '18-gleichzeitig-3-ergebnis.png') });
    const simInfo = await win.evaluate(() => {
      const res = window.__app.camcal.state.result;
      return { ok: res?.ok, overlap: res?.overlap?.ok ? Object.fromEntries(Object.entries(res.overlap.results).map(([id, r]) => [id, r.ok ? [+r.before.rms.toFixed(2), +r.after.rms.toFixed(2)] : r.message])) : res?.overlap?.message };
    });
    await win.click('#btnCamApply');
    await win.waitForFunction(() => document.getElementById('camSheet').classList.contains('hidden'), null, { timeout: 60000 }).catch(() => errors.push('error: „Gleichzeitig“ wurde nicht übernommen'));
    await solverIdle();
    const afterSim = await errAll();
    const fixes = await win.evaluate(() => Object.fromEntries(window.__app.S.project.projectors.slice(0, 4).filter((p) => p.warp?.fix).map((p) => [p.id, [p.warp.fix.before, p.warp.fix.after]])));
    console.log('Gleichzeitig:', JSON.stringify(rounds), 'Fehler', JSON.stringify(roughSim), '→', JSON.stringify(afterSim), 'Überlappungen', JSON.stringify(simInfo.overlap), '→ übernommen', JSON.stringify(fixes), `${((Date.now() - tSim) / 1000).toFixed(1)} s`);
    if (!rounds.some((r) => /\+/.test(r.g))) errors.push('error: „Gleichzeitig“ hat nie zwei Projektoren zusammen gemessen ' + JSON.stringify(rounds));
    if (rounds[1].mode !== 'fast') errors.push('error: „Gleichzeitig“ mit Schnell messen lief nicht schnell ' + JSON.stringify(rounds));
    // Geprüft wird der Ablauf, nicht die Genauigkeit des Ausgleichs: die Messpunkte sind dieselben wie beim
    // Nacheinander-Messen (test/multicap.test.js). Mit nur zwei Standorten, weit entfernter Kamera und
    // Projektoren, die vom Lochkamera-Modell abweichen, schwankt ein kaum gesehener Projektor um seinen groben Fehler.
    const taken = await win.evaluate(() => window.__app.S.project.projectors.slice(0, 4).map((p) => p.autoPoints.length));
    if (!simInfo.ok || !taken.every((n) => n > 30)) errors.push('error: „Gleichzeitig“ Ausgleich ' + JSON.stringify({ taken, roughSim, afterSim }));
    const fx = Object.values(fixes);
    if (fx.length < 3 || !fx.every(([b, a]) => a < b)) errors.push('error: „Gleichzeitig“ Überlappungen ' + JSON.stringify({ simInfo, fixes }));
    await win.evaluate(() => { localStorage.removeItem('kalib.allAtOnce'); localStorage.removeItem('kalib.withOverlap'); const a = window.__app; a.S.activeId = 'P1'; a.refresh(); });
  }

  // Schnell messen beim Ausgleich: Ist die schnelle Messung bei einem Projektor nicht sicher (hier P2: seine
  // Bilder im Kameratakt sind gestört), wird nur dieser normal gemessen und danach wieder schnell. Mit „Immer“
  // wird er an diesem Standort ausgelassen. Beim Rechnen zeigt der Assistent, dass er arbeitet.
  {
    await win.evaluate(async (simUrl) => {
      const { withLatency } = await import(simUrl);
      const src = withLatency(window.__simAll), clean = src.read;
      let n = 0;
      src.read = () => {
        const f = clean();
        // Jedes Bild anders gestört (wechselndes Drittel, abwechselnd hell und dunkel): so fällt die Störung auf,
        // egal welche Bilder der Kameratakt einem Muster zuordnet (nur jedes zweite Bild zu stören hing vom Takt ab)
        if (src.pattern?.projectors?.length === 1 && src.pattern.projectors[0] === 'P2') {
          const k = n++, third = Math.floor(f.data.length / 3);
          f.data.fill(k % 2 ? 255 : 0, (k % 3) * third, ((k % 3) + 1) * third);
        }
        return f;
      };
      // normale Messung und Vorbereitung sehen ungestörte Bilder
      src.frame = async () => { const t = await src.tick(); return { ...clean(), t }; };
      src.grab = async () => (await src.frame()).data;
      window.__simAll.aimAt('P1', 'P2');
      window.__app.camcal.useSource(src);
    }, new URL('./simCamera.js', import.meta.url).href);
    await win.evaluate(() => window.__app.camcal.openGlobal());
    await win.waitForSelector('#camSheet:not(.hidden) #btnCamMeasure:not([disabled])', { timeout: 20000 });
    await win.screenshot({ path: path.join(outDir, '19-schnell-1.png') });
    await win.click('#btnCamMeasure');
    await win.waitForFunction(() => document.querySelectorAll('#camSteps .cs-chip.done').length === 1, null, { timeout: 120000 }).catch(() => errors.push('error: Schrittliste zeigt fertige Projektoren nicht'));
    await win.screenshot({ path: path.join(outDir, '19-schnell-1b-misst.png') });
    await win.waitForFunction(() => window.__app.camcal.state.computing, null, { timeout: 300000 });
    await win.waitForTimeout(1200);
    const busy = await win.evaluate(() => ({ bar: !!document.querySelector('#camProg.busy'), title: document.querySelector('#camSheet h1')?.textContent, text: document.getElementById('camProgText')?.textContent, msg: window.__app.camcal.state.message }));
    await win.screenshot({ path: path.join(outDir, '19-schnell-2-rechnet.png') });
    // Schrittliste: Kamera einstellen und Muster aufnehmen fertig, Berechnen läuft und zeigt seine Teile
    const steps = await win.evaluate(() => ({ rows: [...document.querySelectorAll('#camSteps > .cs')].map((x) => x.classList[1]).join(), parts: document.querySelectorAll('#camSteps .cs-parts li').length, chips: [...document.querySelectorAll('#camSteps .cs-chip')].map((x) => x.className).join() }));
    if (steps.rows !== 'done,done,active' || steps.parts < 4 || !/done/.test(steps.chips)) errors.push('error: Schrittliste beim Rechnen ' + JSON.stringify(steps));
    if (!busy.bar || !/Rechnet|Computing/.test(busy.title) || busy.msg) errors.push('error: Anzeige beim Rechnen ' + JSON.stringify(busy));
    await win.waitForSelector('#btnCamApply:not([disabled])', { timeout: 300000 });
    const one = await win.evaluate(() => { const W = window.__app.camcal.state; return { mode: W.lastMode, off: W.fastOff, fails: W.fastFails, views: W.sessions.at(-1).views.map((v) => v.id).join(), ok: W.result?.ok, cores: W.cores, cpu: navigator.hardwareConcurrency }; });
    // Schritt 1 des Ausgleichs läuft auf mehreren Kernen, sobald der Rechner mehr als zwei hat
    if (one.cpu > 2 && one.cores !== 'multi') errors.push('error: Ausgleich nicht auf mehrere Kerne verteilt ' + JSON.stringify(one));
    if (one.mode !== 'fallback' || one.off || !/P2/.test(one.views) || one.views.split(',').length < 2 || !one.ok) errors.push('error: Rückfall nur für einen Projektor ' + JSON.stringify(one));
    await win.click('#btnCamAnother');
    await win.waitForSelector('#btnCamMeasure:not([disabled])');
    await win.click('#segCamFast [data-fast="2"]');
    await win.click('#btnCamMeasure');
    await win.waitForSelector('#btnCamApply:not([disabled])', { timeout: 300000 });
    const always = await win.evaluate(() => { const W = window.__app.camcal.state, s = W.sessions.at(-1); return { skipped: s.skipped, views: s.views.map((v) => v.id).join(), ok: W.result?.ok, tip: document.querySelector('#camSheet .cam-notes')?.textContent || '' }; });
    await win.screenshot({ path: path.join(outDir, '19-schnell-3-immer.png') });
    console.log('Schnell messen beim Ausgleich:', JSON.stringify({ busy, one, always }));
    if (always.skipped?.length !== 1 || /P2/.test(always.views) || !always.views || !always.ok || !/ausgelassen|left out/.test(always.tip)) errors.push('error: Schnell messen „Immer“ ' + JSON.stringify(always));
    await win.evaluate(() => { window.__app.camcal.close(); localStorage.removeItem('kalib.fastMeasure'); });
  }
}

if (part === 'alle' || part === 'tag') {
  // Tagesabgleich: Referenz aufnehmen, P2 verrutscht über Nacht, die Kamera steht nicht genau am alten Platz.
  // Danach muss der Inhalt von P2 wieder an seiner Stelle liegen, Lösungen und Feinkorrektur bleiben unverändert.
  await win.click('#modes button[data-mode=calibrate]');
  const place = (shift, offset, fast) => win.evaluate(async ([simUrl, shift, offset, fast]) => {
    const { makeSimSource, withLatency } = await import(simUrl);
    const { rodrigues, matMul } = await import('../core/linalg.js');
    const { S, camcal } = window.__app;
    const ps = S.project.projectors.slice(0, 4);
    window.__dayTruth ||= Object.fromEntries(ps.map((p) => [p.id, JSON.parse(JSON.stringify(p.solution))]));
    const now = { ...window.__dayTruth };
    if (shift) { const t = now.P2, D = rodrigues([0.005, -0.004, 0.003]); now.P2 = { ...t, R: matMul(D, t.R), t: D.map((r) => r[0] * t.t[0] + r[1] * t.t[1] + r[2] * t.t[2]) }; }
    window.__dayNow = now;
    const src = makeSimSource(S.model, Object.fromEntries(ps.map((p) => [p.id, { solution: now[p.id], resolution: p.resolution }])), { w: 560, h: 315, hfov: 95, offset });
    src.aimAtPoint([2, 1.8, -1.8]);
    camcal.useSource(fast ? withLatency(src) : src);
  }, [new URL('./simCamera.js', import.meta.url).href, shift, offset, fast]);
  /** Abstand zwischen heutigem Pixel und dem, auf das die Tageskorrektur den alten Inhalt legt (px). */
  const dayError = (id) => win.evaluate(async (id) => {
    const { projectPoint } = await import('../core/solver.js');
    const { makeWarp } = await import('../shared/warp.js');
    const p = window.__app.S.project.projectors.find((x) => x.id === id), pos = window.__app.S.model.geometry.attributes.position.array, w = makeWarp(p.warp);
    let se = 0, n = 0;
    for (let i = 0; i < pos.length; i += 3 * 29) {
      const X = [pos[i], pos[i + 1], pos[i + 2]], a = projectPoint(window.__dayTruth[id], X), b = projectPoint(window.__dayNow[id], X);
      if (a.z <= 0 || a.u < 60 || a.v < 60 || a.u > 1860 || a.v > 1020) continue;
      const [u, v] = w.forward(a.u / 1920, a.v / 1080);
      se += (u * 1920 - b.u) ** 2 + (v * 1080 - b.v) ** 2; n++;
    }
    return Math.sqrt(se / n);
  }, id);
  const run = async (button) => {
    await win.click(button);
    await win.waitForSelector('#camSheet:not(.hidden) #btnCamMeasure:not([disabled])', { timeout: 20000 });
    await win.waitForTimeout(400);
    await win.screenshot({ path: path.join(outDir, `20-tag-${button.slice(4)}-1.png`) });
    await win.click('#btnCamMeasure');
    await win.waitForSelector('#btnCamApply:not([disabled])', { timeout: 300000 });
    await win.waitForTimeout(300);
    await win.screenshot({ path: path.join(outDir, `20-tag-${button.slice(4)}-2.png`) });
  };
  const take = async () => { await win.click('#btnCamApply'); await win.waitForSelector('#camSheet.hidden', { state: 'attached' }); };
  const solutions = () => win.evaluate(() => JSON.stringify(window.__app.S.project.projectors.map((p) => p.solution)));
  const before = await solutions();
  await place(false, [0.3, 4, 0.2]);
  await run('#btnDayRef');
  await take();
  const ref = await win.evaluate(() => { const r = window.__app.S.project.dayRef; return { views: r?.sites[0].views.map((v) => v.id).sort().join(), image: r?.sites[0].image?.length, size: JSON.stringify(r).length }; });
  if (ref.views !== 'P1,P2,P3,P4' || !(ref.image > 1000) || ref.size > 200000) errors.push('error: Referenz ' + JSON.stringify(ref));
  await place(true, [0.36, 3.97, 0.23], true);
  const was = await dayError('P2');
  await run('#btnDay');
  const ghost = await win.evaluate(() => window.__app.camcal.state.lastMode);
  await take();
  const err = Object.fromEntries(await Promise.all(['P1', 'P2', 'P3', 'P4'].map(async (id) => [id, +(await dayError(id)).toFixed(2)])));
  console.log('Tagesabgleich:', JSON.stringify(ref), `P2 ${was.toFixed(1)} px →`, JSON.stringify(err), ghost);
  if (!(was > 5) || !Object.values(err).every((e) => e < 1.5)) errors.push('error: Tagesabgleich ' + JSON.stringify({ was, err }));
  if ((await solutions()) !== before) errors.push('error: Tagesabgleich hat eine Lösung verändert');
  await win.locator('#swDay').scrollIntoViewIfNeeded();
  await win.screenshot({ path: path.join(outDir, '20-tag-danach.png') });
  await outWin.waitForTimeout(800);
  await outWin.screenshot({ path: path.join(outDir, '20-tag-ausgang.png') });
  // Ausschalten, Entfernen, Rückgängig
  const days = () => win.evaluate(() => window.__app.S.project.projectors.filter((p) => p.warp?.day && !p.warp.day.off).length);
  await win.click('#swDay');
  if (await days()) errors.push('error: Tageskorrektur lässt sich nicht ausschalten');
  await win.click('#swDay');
  await win.click('#btnDayClear');
  if (await win.evaluate(() => window.__app.S.project.projectors.some((p) => p.warp?.day))) errors.push('error: Tageskorrektur nicht entfernt');
  await win.keyboard.press('ControlOrMeta+z');
  await win.waitForTimeout(200);
  if ((await days()) !== 4) errors.push('error: Entfernen der Tageskorrektur nicht rückgängig: ' + (await days()));
  await solverIdle();
}

await finish(app, errors);
