// App starten, Konsole prüfen, Demo-Kalibrierung einspielen, Screenshots machen.
// Aufruf: xvfb-run -a node test/e2e/smoke.mjs [ausgabeordner]
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { _electron: electron } = require('playwright');
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const outDir = process.argv[2] || path.join(root, 'test-output');
fs.mkdirSync(outDir, { recursive: true });

const userData = fs.mkdtempSync('/tmp/kalib-');
const app = await electron.launch({
  // APP_EXEC = fertig gebaute App testen, sonst aus dem Quellcode starten
  executablePath: process.env.APP_EXEC || require(path.join(root, 'node_modules/electron')),
  args: [...(process.env.APP_EXEC ? [] : [root]), '--no-sandbox', `--user-data-dir=${userData}`],
  cwd: root,
});
const errors = [];
const win = await app.firstWindow();
win.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(`${m.type()}: ${m.text()}`); });
win.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
await win.setViewportSize({ width: 1600, height: 960 }).catch(() => {});
if (process.env.THEME) await win.emulateMedia({ colorScheme: process.env.THEME });
await win.waitForFunction(() => window.__app?.ready, null, { timeout: 30000 }).catch((e) => { console.error(errors); throw e; });
// Einführung beim ersten Start
await win.waitForSelector('#onboarding:not(.hidden) .sheet', { timeout: 10000 });
await win.waitForTimeout(400);
await win.screenshot({ path: path.join(outDir, '00-einfuehrung-1.png') });
await win.click('#obNext');
await win.waitForTimeout(300);
if (!(await win.isDisabled('#obNext'))) errors.push('error: Weiter ohne Modell möglich');
await win.click('#obDemo');
await win.waitForFunction(() => window.__app.S.model && !document.querySelector('#obNext').disabled, null, { timeout: 30000 });
await win.waitForTimeout(300);
await win.screenshot({ path: path.join(outDir, '00-einfuehrung-2.png') });
await win.click('#obNext');
await win.waitForTimeout(300);
await win.screenshot({ path: path.join(outDir, '00-einfuehrung-3.png') });
// Direkt angeschlossen: je Ausgang ein Projektor, höchstens 4 HDMI-Ausgänge
await win.click('#onboarding .seg-conn [data-conn=direct]');
await win.waitForTimeout(300);
{
  const c = await win.evaluate(() => ({ outs: window.__app.S.project.outputs.filter((o) => !o.solo).map((o) => o.layout), first: window.__app.S.project.projectors.slice(0, 5).map((p) => p.output) }));
  if (c.outs.join() !== '1x1,1x1,1x1,1x1' || c.first.join() !== 'A,B,C,D,') errors.push('error: Anschluss direkt ' + JSON.stringify(c));
}
await win.screenshot({ path: path.join(outDir, '00-einfuehrung-3b-direkt.png') });
await win.click('#onboarding .seg-conn [data-conn=controller]');
await win.waitForTimeout(300);
await win.click('#obNext');
await win.waitForTimeout(300);
await win.screenshot({ path: path.join(outDir, '00-einfuehrung-4.png') });
await win.click('#obNext');
await win.waitForTimeout(300);
await win.screenshot({ path: path.join(outDir, '01-start.png') });

// Demo: synthetische Kalibrierung für P1 und P2 (aus bekannten Kameras erzeugt)
const result = await win.evaluate(async () => {
  const { S, scheduleSolve, refresh } = window.__app;
  const { projectPoint } = await import('../core/solver.js');
  const V = S.model.featureVertices;
  const mk = (C, target, up) => {
    const sub = (a, b) => a.map((x, i) => x - b[i]);
    const nrm = (a) => { const l = Math.hypot(...a); return a.map((x) => x / l); };
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const z = nrm(sub(target, C)), x = nrm(cross(z, up)), y = cross(z, x);
    const R = [x, y, z];
    const t = R.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2]));
    return { R, t, f: 0.5 * 1920, cx: 965, cy: 1.186 * 1080, mirror: false };
  };
  // Innenring wie im echten Aufbau: jeder Beamer steht an der Säule und schaut frontal auf eine Wand
  // (nicht in eine Ecke) und trifft unten fast die ganze Wandbreite.
  const col = [2.0, 0, -1.8];
  const inner = (dir, off, h, ty) => mk([col[0] + dir[0] * off, h, col[2] + dir[2] * off], [col[0] + dir[0] * 4, ty, col[2] + dir[2] * 4], dir.map((x) => -x));
  const cams = {
    // Bildunterkante liegt auf der oberen Kante der gegenüberliegenden Wand (Ecke Wand/Decke, im Modell y ≈ 1,3),
    // darüber nur Wölbung. Die Wände selbst werden nicht bespielt.
    P1: inner([0, 0, -1], 1.0, -2.0, 0.65),
    P2: inner([1, 0, 0], 1.0, -1.6, 0.4),
    P3: inner([-1, 0, 0], 1.0, -1.6, 0.4),
    P4: inner([0, 0, 1], 1.0, -2.0, 0.65),
  };
  const out = {};
  for (const [id, cam] of Object.entries(cams)) {
    const p = S.project.projectors.find((x) => x.id === id);
    const vis = [];
    for (let i = 0; i < V.length; i += 3) {
      const X = [V[i], V[i + 1], V[i + 2]];
      const q = projectPoint(cam, X);
      if (q.z > 0 && q.u > 60 && q.u < 1860 && q.v > 60 && q.v < 1020) vis.push({ X, q });
    }
    // 7 gut verteilte Punkte: nächstgelegene zu einem 3x3-Raster
    const targets = [[0.12, 0.15], [0.5, 0.12], [0.88, 0.15], [0.15, 0.5], [0.85, 0.55], [0.2, 0.88], [0.8, 0.85]];
    p.points = targets.map(([a, b], k) => {
      let best = vis[0], bd = 1e9;
      for (const v of vis) { const d = Math.hypot(v.q.u - a * 1920, v.q.v - b * 1080); if (d < bd) { bd = d; best = v; } }
      return { id: k + 1, world: best.X, image: [best.q.u + (Math.random() - 0.5) * 2, best.q.v + (Math.random() - 0.5) * 2], enabled: true, snapped: true };
    });
    p.nextPointId = 8;
    out[id] = { visible: vis.length };
    scheduleSolve(p);
  }
  S.activePointId = 3;
  refresh();
  return out;
});
await win.waitForFunction(() => window.__app.S.project.projectors.slice(0, 4).every((p) => p.solution), null, { timeout: 30000 });
await win.waitForTimeout(800);
await win.screenshot({ path: path.join(outDir, '02-kalibriert.png') });

// Nur 4 Punkte aktiv: Anleitung und Vorschläge für den nächsten Punkt erscheinen
await win.evaluate(() => { const { S, scheduleSolve, refresh } = window.__app; const p = S.project.projectors[0]; p.points.forEach((x, i) => { x.enabled = i < 4; }); scheduleSolve(p); refresh(); });
await win.waitForTimeout(1500);
await win.screenshot({ path: path.join(outDir, '02b-vorschlaege.png') });
await win.evaluate(() => { const { S, scheduleSolve, refresh } = window.__app; const p = S.project.projectors[0]; p.points.forEach((x) => { x.enabled = true; }); scheduleSolve(p); refresh(); });
await win.waitForTimeout(1000);

// Legende: ein falsch gesetzter Punkt wird rot markiert und erklärt
{
  const orig = await win.evaluate(() => { const { S, scheduleSolve, refresh } = window.__app; const p = S.project.projectors[0]; const pt = p.points[1]; const o = [...pt.image]; pt.image = [o[0] + 40, o[1] - 30]; scheduleSolve(p); refresh(); return o; });
  await win.waitForTimeout(1500);
  const leg = await win.locator('#legend3d').innerText();
  if (!/passt nicht/.test(leg)) errors.push(`error: Legende erklärt rote Markierung nicht (${leg})`);
  await win.screenshot({ path: path.join(outDir, '02c-legende.png') });
  await win.evaluate((o) => { const { S, scheduleSolve, refresh } = window.__app; const p = S.project.projectors[0]; p.points[1].image = o; scheduleSolve(p); refresh(); }, orig);
  await win.waitForTimeout(1000);
}

// Gruppen: neue Gruppe anlegen, benennen, Projektor hineinziehen
{
  await win.click('#btnAddGroup');
  await win.fill('.side-label-edit', 'Empore');
  await win.press('.side-label-edit', 'Enter');
  await win.locator('.proj-group[data-group="außen"] .proj-row').last().dragTo(win.locator('.proj-group[data-group="Empore"]'));
  await win.waitForTimeout(300);
  const ring = await win.evaluate(() => window.__app.S.project.projectors.filter((p) => p.ring === 'Empore').length);
  if (ring !== 1) errors.push(`error: Projektor nicht in neue Gruppe verschoben (${ring})`);
  await win.locator('.proj-row').first().hover();
  await win.screenshot({ path: path.join(outDir, '02d-gruppen.png') });
  await win.evaluate(() => { const { S, refresh } = window.__app; S.project.projectors.forEach((p) => { if (p.ring === 'Empore') p.ring = 'außen'; }); S.project.groups = S.project.groups.filter((g) => g !== 'Empore'); refresh(); });
}

// Projektor-Sicht
await win.click('#viewMode button[data-view=projector]');
await win.waitForTimeout(400);
await win.screenshot({ path: path.join(outDir, '03-projektorsicht.png') });
await win.click('#viewMode button[data-view=orbit]');

// Einrichten
await win.click('#modes button[data-mode=setup]');
await win.waitForTimeout(300);
await win.screenshot({ path: path.join(outDir, '03b-einrichten.png') });

// Überblenden: ohne Knopf, Vorschau und 3D-Ansicht folgen den Reglern sofort
await win.evaluate(() => { window.__app.S.project.view.showMask = false; });
await win.click('#modes button[data-mode=blend]');
await win.waitForTimeout(600);
{
  // Praxistest: Überblendung war nur in der Vorschau zu sehen, am Ausgang erst nach „Masken anwenden“
  if (!(await win.evaluate(() => window.__app.S.project.view.showMask))) errors.push('error: Überblenden schaltet die Masken am Ausgang nicht ein');
  if (!(await win.isChecked('#chkBlendShowMask').catch(() => false))) errors.push('error: Schalter „Auf den Projektoren“ fehlt oder ist aus');
  // 3D-Ansicht zeigt die Überblendzonen (eigenes Material statt der Abdeckung)
  const viz = await win.evaluate(() => window.__app.view.mesh.material === window.__app.view.blendGPU?.mat);
  if (!viz) errors.push('error: 3D-Ansicht zeigt beim Überblenden keine Überblendzonen');
  const legend = await win.locator('#legend3d').innerText();
  if (!/Überblendzone/.test(legend)) errors.push(`error: Legende Überblendzone fehlt (${legend})`);
  // Regler live: Breite ziehen ändert die Vorschau-Maske ohne „Masken berechnen“
  const sum = () => win.evaluate(() => { const c = window.__app.preview.extras.blendImg; const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let s = 0; for (let i = 0; i < d.length; i += 4) s += d[i]; return s; });
  const a = await sum();
  const slider = win.locator('#paneBlend input[type=range]').first();
  await slider.evaluate((e) => { e.value = '0.8'; e.dispatchEvent(new Event('input', { bubbles: true })); });
  await win.waitForTimeout(300);
  const b = await sum();
  if (!(Math.abs(a - b) > 1000)) errors.push(`error: Breite wirkt nicht live auf die Maske (${a} → ${b})`);
  await slider.evaluate((e) => { e.value = '0.3'; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); });
  await win.waitForTimeout(300);
}
await win.waitForTimeout(300);
await win.screenshot({ path: path.join(outDir, '04-blending.png') });
// Überlappung: näherer Projektor (Standard) gegenüber Mischen; Maske malen, Nachbar übernimmt
{
  const sums = () => win.evaluate(() => {
    const out = {};
    for (const [id, { canvas: c }] of Object.entries(window.__app.computeBlend())) {
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let s = 0; for (let i = 0; i < d.length; i += 16) s += d[i];
      const cx = Math.round(c.width / 2), cy = Math.round(c.height / 2);
      out[id] = { s, center: d[(cy * c.width + cx) * 4] };
    }
    return out;
  });
  if ((await win.evaluate(() => window.__app.S.project.blend.priority)) !== 'near') errors.push('error: Überlappung steht nicht auf „Näherer Projektor“');
  const near = await sums();
  await win.click('#segPriority [data-k=mix]');
  await win.waitForTimeout(200);
  const mix = await sums();
  if (Math.abs(near.P1.s - mix.P1.s) < 1000 && Math.abs(near.P2.s - mix.P2.s) < 1000) errors.push(`error: Näherer Projektor ändert die Masken nicht (${near.P1.s}/${mix.P1.s})`);
  await win.click('#segPriority [data-k=near]');
  await win.waitForTimeout(200);
  // Malen: Werkzeug wählen öffnet das große Projektorbild, Strich quer durch die Mitte von P1
  await win.evaluate(() => window.__app.selectProjector?.('P1'));
  // kleine Vorschau: Knopf „Maske malen“ öffnet das große Projektorbild mit Pinsel
  await win.click('#btnPaintSmall');
  await win.waitForTimeout(300);
  if (!(await win.evaluate(() => document.body.classList.contains('preview-big')))) errors.push('error: Malen öffnet das große Projektorbild nicht');
  if (!(await win.locator('#paintBar [data-k=paint].on').count())) errors.push('error: Werkzeugleiste zeigt den Pinsel nicht als gewählt');
  if ((await win.locator('#paintBar input[type=range]').count()) !== 2) errors.push('error: Werkzeugleiste ohne Größe und Deckkraft');
  const box = await win.locator('#preview2d').boundingBox();
  await win.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.5);
  await win.mouse.down();
  for (let k = 1; k <= 12; k++) await win.mouse.move(box.x + box.width * (0.2 + k * 0.05), box.y + box.height * 0.5, { steps: 2 });
  await win.mouse.up();
  await win.waitForTimeout(300);
  await win.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.3);
  await win.waitForTimeout(150);
  await win.screenshot({ path: path.join(outDir, '04d-maske-malen.png') });
  const painted = await sums();
  const strokes = await win.evaluate(() => window.__app.S.project.projectors[0].masks.find((m) => m.kind === 'paint')?.strokes.length || 0);
  if (!strokes) errors.push('error: Malen im Projektorbild setzt keinen Pinselstrich');
  if (painted.P1.center > 3) errors.push(`error: gemalte Stelle von P1 nicht dunkel (${painted.P1.center})`);
  if (!(painted.P2.s > near.P2.s + 1000)) errors.push(`error: P2 übernimmt die bei P1 ausgeblendete Stelle nicht (${near.P2.s} → ${painted.P2.s})`);
  // Deckkraft unter 100 %: gemalte Stelle nur abgedunkelt
  await win.evaluate(() => { const { S, refresh } = window.__app; S.project.projectors[0].masks.find((m) => m.kind === 'paint').strokes.forEach((s) => { s.a = 0.5; }); refresh(); });
  await win.waitForTimeout(200);
  const half = await sums();
  if (!(half.P1.center > painted.P1.center + 20)) errors.push(`error: Deckkraft des Pinsels wirkt nicht (${painted.P1.center} → ${half.P1.center})`);
  await win.evaluate(() => { const { S, refresh } = window.__app; S.project.projectors[0].masks.find((m) => m.kind === 'paint').strokes.forEach((s) => { delete s.a; }); refresh(); });
  await win.click('#paintBar .pb-done');
  await win.keyboard.press('Escape');
  await win.waitForTimeout(200);
  await win.screenshot({ path: path.join(outDir, '04e-maske-3d.png') });
  await win.click('#btnClearPaint');
  // Gemalt wird nur im großen Bild; „Fertig“ schließt es und beendet das Malen
  if (await win.evaluate(() => window.__app.S.paintTool || document.body.classList.contains('preview-big'))) errors.push('error: „Fertig“ beendet das Malen nicht');
  await win.waitForTimeout(200);
  const cleared = await sums();
  if (Math.abs(cleared.P2.s - near.P2.s) > 1000) errors.push(`error: Maske löschen stellt P2 nicht wieder her (${near.P2.s} → ${cleared.P2.s})`);
}
await win.click('#modes button[data-mode=output]');
await win.waitForTimeout(300);
await win.screenshot({ path: path.join(outDir, '04b-ausgabe.png') });
await win.click('#modes button[data-mode=calibrate]');
await win.click('#btnHelp');
await win.waitForTimeout(250);
await win.screenshot({ path: path.join(outDir, '04c-hilfe.png') });
await win.click('#btnHelp');
const blendUrl = await win.evaluate(() => window.__app.computeBlend().P1.canvas.toDataURL('image/png'));
// Bildmodus Nativ: außerhalb des sichtbaren Teils (1280 × 800 in der Mitte) ist die Maske schwarz,
// innen wirkt sie wie gewohnt, ohne helle Strichel an Graten (eigener Projektor ohne Tiefenvergleich).
{
  const r = await win.evaluate(() => {
    const { S, computeBlend } = window.__app;
    const p = S.project.projectors[0], prev = { mode: p.imageMode, lens: p.lens };
    p.imageMode = 'native'; p.lens = 'db:epson-eb-535w';
    const c = computeBlend().P1.canvas;
    p.imageMode = prev.mode; p.lens = prev.lens;
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let outside = 0, inside = 0, n = 0;
    for (let y = 0; y < c.height; y += 4) for (let x = 0; x < c.width; x += 4) {
      const v = d[(y * c.width + x) * 4], inX = Math.abs(x - c.width / 2) < 620, inY = Math.abs(y - c.height / 2) < 380;
      if (inX && inY) { inside += v; n++; } else if (Math.abs(x - c.width / 2) > 660 || Math.abs(y - c.height / 2) > 420) outside = Math.max(outside, v);
    }
    return { outside, inside: inside / n };
  });
  if (r.outside > 2 || r.inside < 40) errors.push(`error: Maske im Bildmodus Nativ falsch (außen max ${r.outside}, innen Ø ${r.inside.toFixed(0)})`);
}
fs.writeFileSync(path.join(outDir, '05-maske-P1.png'), Buffer.from(blendUrl.split(',')[1], 'base64'));
// Praxistest: schwarze Strichel entlang der Modellkanten (schmale steile Flächen, die der Flächenfilter
// ausblendet und die ein Projektor fast von der Kante sieht). Dunkle Pixel mitten in hellen zählen.
{
  const dash = await win.evaluate(() => {
    const m = window.__app.computeBlend();
    let worst = 0;
    for (const { canvas: c } of Object.values(m)) {
      const W = c.width, H = c.height, d = c.getContext('2d').getImageData(0, 0, W, H).data;
      let n = 0;
      for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
        if (d[(y * W + x) * 4] > 60) continue;
        let hi = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if ((dx || dy) && d[((y + dy) * W + x + dx) * 4] > 150) hi++;
        if (hi >= 5) n++;
      }
      worst = Math.max(worst, n);
    }
    return worst;
  });
  console.log('Überblendmaske, schwarze Strichel (Pixel, schlechtester Projektor):', dash);
  if (dash > 80) errors.push(`error: Überblendmaske hat schwarze Strichel an Modellkanten (${dash} Pixel)`);
}

// Ausgabefenster (HDMI A) auf dem einzigen Bildschirm öffnen
await win.evaluate(async () => {
  const { S, toggleOutputs } = window.__app;
  S.project.outputs[0].displayId = S.displays[0].id;
  await toggleOutputs(true);
});
const outWin = await app.waitForEvent('window', { timeout: 20000 });
outWin.on('pageerror', (e) => errors.push(`pageerror(output): ${e.message}`));
outWin.on('console', (m) => { if (m.type() === 'error') errors.push(`error(output): ${m.text()}`); });
await outWin.waitForTimeout(2500);
await outWin.screenshot({ path: path.join(outDir, '06-ausgang-A.png') });
await win.evaluate(() => { window.__app.S.project.view.outputMode = 'grid'; window.__app.refresh(); });
await outWin.waitForTimeout(1500);
await outWin.screenshot({ path: path.join(outDir, '07-ausgang-A-raster.png') });

// Ausgänge live: kleine Vorschau im Hauptfenster zeigt das Bild von HDMI A, abschaltbar
{
  const thumb = () => win.evaluate(() => {
    const box = document.getElementById('outMonitor'), img = box.querySelector('figure[data-out="A"] img');
    return { shown: !box.hidden, w: img?.naturalWidth || 0, src: img?.src?.slice(0, 22) || '' };
  });
  await win.waitForTimeout(1200);
  let t = await thumb();
  if (!t.shown || t.w < 100 || !t.src.startsWith('data:image/jpeg')) errors.push(`error: Ausgänge-live-Vorschau fehlt (${JSON.stringify(t)})`);
  await win.screenshot({ path: path.join(outDir, '07a-ausgaenge-live.png') });
  // Inhalt: das Raster muss im Vorschaubild ankommen (GPU-Verkleinerung, nicht nur Schwarz)
  const lum = await win.evaluate(async () => {
    const img = document.querySelector('#outMonitor figure[data-out="A"] img');
    await img.decode().catch(() => {});
    const c = Object.assign(document.createElement('canvas'), { width: img.naturalWidth, height: img.naturalHeight });
    const g = c.getContext('2d'); g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data;
    let s = 0; for (let i = 0; i < d.length; i += 4) s += d[i] + d[i + 1] + d[i + 2];
    return s / (d.length / 4) / 3;
  });
  console.log('Ausgänge live, mittlere Helligkeit Raster:', lum.toFixed(1));
  if (!(lum > 3)) errors.push(`error: Ausgänge-live-Vorschau ist schwarz (${lum.toFixed(1)})`);
  // Takt passt sich an (10/s ohne Last, bis 2/s unter Last); groß angezeigt kommt ein schärferes Bild
  console.log('Ausgänge live, Takt:', await outWin.evaluate(() => {
    const { thumb: t, thumbGap } = window.__out;
    return { gapMs: thumbGap(), costMs: +(t.cost ?? 0).toFixed(2), frameMs: +(t.frameMs ?? 0).toFixed(2), budgetMs: +t.budgetMs.toFixed(1) };
  }));
  await win.click('#outMonitor figure[data-out="A"]');
  await win.waitForTimeout(1200);
  t = await thumb();
  if (t.w !== 640) errors.push(`error: große Ausgänge-live-Vorschau nicht in voller Größe (${t.w})`);
  await win.click('#outMonitor figure[data-out="A"]');
  await win.waitForTimeout(1200);
  t = await thumb();
  if (t.w !== 384) errors.push(`error: kleine Ausgänge-live-Vorschau hat falsche Größe (${t.w})`);
  await win.click('#tglMonitor');
  await win.waitForTimeout(300);
  t = await thumb();
  if (t.shown) errors.push('error: Ausgänge-live-Vorschau lässt sich nicht ausschalten');
  if (await outWin.evaluate(() => window.__out.st.thumbs)) errors.push('error: Ausgang schickt weiter Vorschaubilder, obwohl aus');
  await win.click('#tglMonitor');
  await win.waitForTimeout(1200);
  if (!(await thumb()).shown) errors.push('error: Ausgänge-live-Vorschau kommt nicht zurück');
  await win.evaluate(() => { window.__app.S.project.view.outputMode = 'white'; window.__app.refresh(); });
  await win.waitForTimeout(1200);
  if (!((await thumb()).w > 100)) errors.push('error: Ausgänge-live-Vorschau bleibt nach Aus/An leer');
  await win.evaluate(() => { window.__app.S.project.view.outputMode = 'grid'; window.__app.refresh(); });
}

// Bild aus per Klick: Knopf in der Projektorliste schaltet den Projektor am Ausgang schwarz, Alt-Klick zeigt nur diesen
{
  const IMG = '#outMonitor figure[data-out="A"] img';
  const srcA = () => win.evaluate((q) => document.querySelector(q)?.getAttribute('src') || '', IMG);
  const lumA = async (prev) => {
    // auf ein neues Vorschaubild warten (kommt nur bei Änderung, höchstens 2 pro Sekunde)
    await win.waitForFunction(([q, p]) => { const s = document.querySelector(q)?.getAttribute('src'); return s && s !== p; }, [IMG, prev], { timeout: 8000 }).catch(() => {});
    return lumNow();
  };
  const lumNow = () => win.evaluate(async () => {
    const img = document.querySelector('#outMonitor figure[data-out="A"] img');
    if (!img) return NaN;
    await img.decode().catch(() => {});
    const c = Object.assign(document.createElement('canvas'), { width: img.naturalWidth, height: img.naturalHeight });
    const g = c.getContext('2d'); g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data;
    let s = 0; for (let i = 0; i < d.length; i += 4) s += d[i] + d[i + 1] + d[i + 2];
    return s / (d.length / 4) / 3;
  });
  const onA = await win.evaluate(() => window.__app.S.project.projectors.filter((p) => p.output === 'A' && p.enabled).map((p) => p.id));
  const btn0 = win.locator('.proj-row .dark-btn').first();
  await win.locator('.proj-row').first().hover();
  await btn0.click();
  await win.waitForTimeout(400);
  await win.screenshot({ path: path.join(outDir, '07i-bild-aus.png'), clip: { x: 0, y: 0, width: 420, height: 520 } });
  const d1 = await outWin.evaluate(() => [...window.__out.st.dark]);
  const first = await win.evaluate(() => window.__app.S.project.projectors[0].id);
  if (d1.length !== 1 || d1[0] !== first) errors.push(`error: Bild aus kommt nicht am Ausgang an (${JSON.stringify(d1)})`);
  // alle Projektoren von A aus: Vorschau muss schwarz werden
  let prev = await srcA();
  await win.evaluate((ids) => { const { S, refresh } = window.__app; S.dark = new Set(ids); refresh(); }, onA);
  await win.waitForTimeout(1200);
  const dark = await lumA(prev);
  console.log('Bild aus, mittlere Helligkeit A:', dark.toFixed(1));
  if (!(dark < 2)) errors.push(`error: Ausgang A nicht schwarz, obwohl alle Projektoren aus (${dark.toFixed(1)})`);
  // Alt-Klick: nur dieser an, nochmal Alt-Klick: alle wieder an
  await win.locator('.proj-row').first().hover();
  await btn0.click({ modifiers: ['Alt'] });
  await win.waitForTimeout(300);
  const solo = await win.evaluate(() => { const { S } = window.__app; return S.project.projectors.filter((p) => !S.dark.has(p.id)).map((p) => p.id); });
  if (solo.length !== 1 || solo[0] !== first) errors.push(`error: Alt-Klick zeigt nicht nur diesen Projektor (${JSON.stringify(solo)})`);
  prev = await srcA();
  await btn0.click({ modifiers: ['Alt'] });
  await win.waitForTimeout(1200);
  if (await win.evaluate(() => window.__app.S.dark.size)) errors.push('error: zweiter Alt-Klick schaltet nicht alle wieder an');
  const back = await lumA(prev);
  if (!(back > 3)) errors.push(`error: Ausgang A bleibt nach „alle an“ schwarz (${back.toFixed(1)})`);
}

// Wände ausblenden: im Weißbild werden die senkrechten Flächen dunkel, es bleibt aber Bild auf dem Gewölbe
{
  const lit = async (file) => {
    const png = await outWin.screenshot({ path: path.join(outDir, file) });
    return outWin.evaluate(async (b64) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
      const g = c.getContext('2d'); g.drawImage(img, 0, 0);
      const d = g.getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] > 300) n++;
      return n;
    }, png.toString('base64'));
  };
  await win.evaluate(() => { const { S, refresh } = window.__app; S.project.view.outputMode = 'white'; S.project.view.showMask = false; refresh(); });
  await outWin.waitForTimeout(1200);
  const on0 = await lit('07g-ausgang-A-weiss.png');
  await win.evaluate(() => { const { S, refresh } = window.__app; S.project.view.hideWalls = true; refresh(); });
  await outWin.waitForTimeout(1200);
  const on1 = await lit('07h-ausgang-A-weiss-ohne-waende.png');
  await win.screenshot({ path: path.join(outDir, '07i-einrichten-ohne-waende.png') });
  console.log('Wände ausblenden (helle Pixel vorher/nachher):', on0, on1);
  if (!(on1 < on0 * 0.97 && on1 > on0 * 0.2)) errors.push(`error: Wände ausblenden wirkt nicht wie erwartet (${on0} -> ${on1})`);
  await win.evaluate(() => { const { S, refresh } = window.__app; S.project.view.hideWalls = false; S.project.view.showMask = true; S.project.view.outputMode = 'grid'; refresh(); });
  await outWin.waitForTimeout(800);
}

// Schwarzwert-Ausgleich: im Schwarzbild hebt jeder Projektor Schwarz neben den Überlappungen an, sonst bleibt alles schwarz
{
  const stat = async (file) => {
    const png = await outWin.screenshot({ path: path.join(outDir, file) });
    return outWin.evaluate(async (b64) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
      const g = c.getContext('2d'); g.drawImage(img, 0, 0);
      const d = g.getImageData(0, 0, c.width, c.height).data;
      let n = 0, max = 0, sum = 0;
      for (let i = 0; i < d.length; i += 4) { if (d[i] > 2) n++; if (d[i] > max) max = d[i]; sum += d[i]; }
      return { n, max, sum, share: n / (d.length / 4) };
    }, png.toString('base64'));
  };
  const setB = (o) => win.evaluate((o) => { const { S, refresh } = window.__app; Object.assign(S.project.blend, o.blend || {}); if (o.mode) S.project.view.outputMode = o.mode; refresh(); }, o);
  await setB({ mode: 'black' });
  await outWin.waitForTimeout(1000);
  const off = await stat('07j-ausgang-A-schwarz.png');
  await setB({ blend: { black: true, blackValue: 0.01, blackSoft: 0.3, blackLevel: 0 } });
  await outWin.waitForTimeout(1200);
  const soft = await stat('07k-ausgang-A-schwarzwert.png');
  await setB({ blend: { blackLevel: 1 } });
  await outWin.waitForTimeout(1200);
  const level = await stat('07l-ausgang-A-schwarzwert-angleichen.png');
  // Video ohne Datei ist schwarz: dort wirkt der Ausgleich genauso, in Testbildern nicht
  await setB({ mode: 'white' });
  await outWin.waitForTimeout(800);
  const white = await stat('07m-ausgang-A-weiss-schwarzwert.png');
  await setB({ mode: 'black', blend: { black: false } });
  await outWin.waitForTimeout(1000);
  const again = await stat('07n-ausgang-A-schwarz.png');
  console.log('Schwarzwert-Ausgleich (aus / Übergang / Angleichen / wieder aus):', JSON.stringify([off, soft, level, again]));
  if (off.max > 2 || again.max > 2) errors.push(`error: Schwarzbild ist ohne Schwarzwert-Ausgleich nicht schwarz (${off.max}, ${again.max})`);
  if (!(soft.share > 0.02 && soft.max < 140)) errors.push(`error: Schwarzwert-Ausgleich hebt nichts oder zu viel an (${JSON.stringify(soft)})`);
  if (!(level.sum > soft.sum * 1.3 && level.max < 160)) errors.push(`error: „Angleichen“ hebt Schwarz nicht weiter an (${soft.sum} -> ${level.sum})`);
  if (!(white.max > 250)) errors.push('error: Weißbild mit Schwarzwert-Ausgleich ist nicht mehr weiß');
  await setB({ mode: 'grid', blend: { blackLevel: 0 } });
  await outWin.waitForTimeout(800);
}

// Kalibrierpunkte am Ausgang: auch wenn als Testbild noch „Video“ gewählt ist (Fehler aus dem Praxistest),
// alle Punkte sichtbar, der bearbeitete blau wie im 3D-Modell.
{
  const bluePixels = () => outWin.evaluate(() => {
    const c = document.getElementById('overlay'), d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] < 60 && d[i + 1] > 100 && d[i + 1] < 170 && d[i + 2] > 220) n++;
    return n;
  });
  // Zustand merken und danach wiederherstellen, damit die folgenden Schritte unverändert laufen
  const before = await win.evaluate(() => { const { S } = window.__app; return { mode: S.mode, activeId: S.activeId, activePointId: S.activePointId, outputMode: S.project.view.outputMode }; });
  await win.click('#modes button[data-mode=calibrate]');
  await win.evaluate(() => { const { S, refresh } = window.__app; S.activeId = 'P1'; S.activePointId = 3; S.project.view.outputMode = 'video'; refresh(); });
  await outWin.waitForTimeout(1200);
  await outWin.screenshot({ path: path.join(outDir, '07b-ausgang-A-punkte-video.png') });
  if ((await bluePixels()) < 50) errors.push('error: Kalibrierpunkte im Videomodus am Ausgang nicht sichtbar');
  await win.evaluate(() => { const { S, refresh } = window.__app; S.project.view.outputMode = 'edges'; refresh(); });
  await outWin.waitForTimeout(800);
  await outWin.screenshot({ path: path.join(outDir, '07c-ausgang-A-punkte.png') });
  // Einrichten → „Nummern zeigen“: vollflächige Farbe und Nummer je Projektor
  await win.click('#modes button[data-mode=setup]');
  await win.waitForTimeout(200);
  await win.click('#btnIdent');
  await outWin.waitForTimeout(800);
  await outWin.screenshot({ path: path.join(outDir, '07d-ausgang-A-nummern.png') });
  await win.screenshot({ path: path.join(outDir, '07e-einrichten-nummern.png') });
  if ((await win.evaluate(() => window.__app.S.project.view.outputMode)) !== 'ident') errors.push('error: Nummern zeigen schaltet Testbild nicht um');
  await win.click('#btnIdent');
  if ((await win.evaluate(() => window.__app.S.project.view.outputMode)) !== 'edges') errors.push('error: Nummern ausblenden stellt Testbild nicht wieder her');
  await win.click('#modes button[data-mode=calibrate]');
  await win.waitForTimeout(200);
  await win.click('#btnAddPoint');
  await win.waitForTimeout(200);
  await win.screenshot({ path: path.join(outDir, '07f-punkt-hinzufuegen.png') });
  await win.click('#btnAddPoint');
  if (await win.evaluate(() => window.__app.S.pendingAdd)) errors.push('error: Plus-Knopf schaltet nicht wieder aus');
  await win.click(`#modes button[data-mode=${before.mode}]`);
  await win.evaluate((b) => { const { S, refresh } = window.__app; S.activeId = b.activeId; S.activePointId = b.activePointId; S.project.view.outputMode = b.outputMode; refresh(); }, before);
  await win.waitForTimeout(300);
}

// Maus springt mit: Klick auf eine Modellecke setzt Punkt, Maus landet auf dessen Stelle am Ausgang
{
  await app.evaluate(({ ipcMain }) => { ipcMain.removeHandler('cursor:move'); globalThis.__cur = []; ipcMain.handle('cursor:move', (_e, p) => { globalThis.__cur.push(p); return true; }); });
  await win.click('#modes button[data-mode=calibrate]');
  const target = await win.evaluate(() => {
    const { S, view, refresh } = window.__app;
    S.activeId = 'P1'; S.activePointId = null; S.project.view.mouseFollow = true; S.project.view.showVertices = true;
    refresh();
    const V = S.model.featureVertices, r = view.canvas.getBoundingClientRect(), cam = view.camera;
    const used = new Set(S.project.projectors[0].points.map((p) => p.world.join()));
    // eine sichtbare, freie Ecke nahe der Bildmitte
    let best = null;
    for (let i = 0; i < V.length; i += 3) {
      const X = [V[i], V[i + 1], V[i + 2]];
      if (used.has(X.join())) continue;
      const v = new cam.position.constructor(...X).project(cam);
      if (Math.abs(v.x) > 0.5 || Math.abs(v.y) > 0.5 || v.z > 1) continue;
      const sx = r.left + ((v.x + 1) / 2) * r.width, sy = r.top + ((1 - v.y) / 2) * r.height;
      const hit = view.pick({ clientX: sx, clientY: sy }, true);
      if (hit?.snapped && hit.point.every((c, k) => Math.abs(c - X[k]) < 1e-6) && view.pointAt({ clientX: sx, clientY: sy }) == null) { best = { x: sx, y: sy }; break; }
    }
    return best;
  });
  if (!target) errors.push('error: keine anklickbare Modellecke gefunden');
  else {
    const n0 = await win.evaluate(() => window.__app.S.project.projectors[0].points.length);
    await win.mouse.click(target.x, target.y);
    // Die Maus springt 250 ms nach dem Klick; in der Test-VM (Software-Rendering) kann das deutlich länger dauern
    for (const t0 = Date.now(); Date.now() - t0 < 5000;) { if (await app.evaluate(() => globalThis.__cur.length)) break; await win.waitForTimeout(100); }
    await win.waitForTimeout(200);
    const r = await win.evaluate(() => { const { S } = window.__app; const p = S.project.projectors[0]; const pt = p.points.find((x) => x.id === S.activePointId); const d = S.displays.find((x) => x.id === S.project.outputs[0].displayId); return { n: p.points.length, image: pt?.image, bounds: d.bounds, q: p.quadrant }; });
    const cur = await app.evaluate(() => globalThis.__cur);
    const exp = { x: Math.round(r.bounds.x + (0.5 * (r.q % 2) + 0.5 * r.image[0] / 1920) * r.bounds.width), y: Math.round(r.bounds.y + (0.5 * Math.floor(r.q / 2) + 0.5 * r.image[1] / 1080) * r.bounds.height) };
    if (r.n !== n0 + 1) errors.push(`error: Klick ins Modell setzt keinen Punkt (${n0} -> ${r.n})`);
    else if (!cur.length || Math.abs(cur.at(-1).x - exp.x) > 1 || Math.abs(cur.at(-1).y - exp.y) > 1) errors.push(`error: Maus springt nicht zum Punkt ${JSON.stringify(cur)} erwartet ${JSON.stringify(exp)}`);
    await win.screenshot({ path: path.join(outDir, '02e-kalibrierpunkte.png') });
    await win.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  }
  // Projektor wählen lässt die Maus, wo sie ist (nur das Wählen eines Punkts springt)
  {
    const n0 = (await app.evaluate(() => globalThis.__cur.length));
    await win.evaluate(() => { const a = window.__app; a.selectProjector('P2'); a.selectProjector('P1'); });
    await win.waitForTimeout(500);
    const n1 = (await app.evaluate(() => globalThis.__cur.length));
    if (n1 !== n0) errors.push(`error: Maus springt beim Wählen eines Projektors (${n1 - n0}×)`);
  }
  // Klick auf einen vorhandenen Punkt im 3D-Modell wählt ihn aus, statt dort einen neuen anzulegen
  const existing = await win.evaluate(() => {
    const { S, view, refresh } = window.__app;
    S.activePointId = null; refresh();
    const r = view.canvas.getBoundingClientRect(), cam = view.camera;
    for (const pt of S.project.projectors[0].points) {
      const v = new cam.position.constructor(...pt.world).project(cam);
      if (Math.abs(v.x) > 0.7 || Math.abs(v.y) > 0.7 || v.z > 1) continue;
      const x = r.left + ((v.x + 1) / 2) * r.width + 6, y = r.top + ((1 - v.y) / 2) * r.height - 5;
      if (view.pointAt({ clientX: x, clientY: y }) === pt.id) return { id: pt.id, x, y, n: S.project.projectors[0].points.length };
    }
    return null;
  });
  if (!existing) errors.push('error: kein vorhandener Punkt im 3D-Modell anklickbar');
  else {
    await win.waitForTimeout(200);
    const c0 = await app.evaluate(() => globalThis.__cur.length);
    await win.mouse.click(existing.x, existing.y);
    for (const t0 = Date.now(); Date.now() - t0 < 5000;) { if (await app.evaluate((n) => globalThis.__cur.length > n, c0)) break; await win.waitForTimeout(100); }
    const r = await win.evaluate(() => ({ sel: window.__app.S.activePointId, n: window.__app.S.project.projectors[0].points.length }));
    if (r.sel !== existing.id || r.n !== existing.n) errors.push(`error: Klick auf Punkt ${existing.id} im Modell: gewählt ${r.sel}, Punkte ${existing.n} -> ${r.n}`);
    if (await app.evaluate(() => globalThis.__cur.length) === c0) errors.push('error: Maus springt beim Klick auf einen Punkt im 3D-Modell nicht mit');
    await win.screenshot({ path: path.join(outDir, '02f-punkt-im-modell-gewaehlt.png') });
    // Klick auf einen Punkt in der Liste rechts wählt ihn nur aus, die Maus bleibt stehen
    {
      await win.evaluate(() => { const { S, refresh } = window.__app; S.activePointId = null; refresh(); });
      const c1 = await app.evaluate(() => globalThis.__cur.length);
      await win.locator('.r:has(> .pid)').first().click();
      await win.waitForTimeout(800);
      const sel = await win.evaluate(() => window.__app.S.activePointId);
      const c2 = await app.evaluate(() => globalThis.__cur.length);
      if (sel == null) errors.push('error: Klick in der Punktliste wählt keinen Punkt');
      if (c2 !== c1) errors.push(`error: Maus springt beim Klick in der Punktliste (${c2 - c1}×)`);
    }
    await win.evaluate(() => { const { S, refresh } = window.__app; S.activePointId = null; refresh(); });
  }
}
// Standort vorgeben: übernimmt die gelöste Position, 3D zeigt die Toleranzkugel
{
  await win.evaluate(() => { const { S, refresh } = window.__app; S.activeId = 'P1'; refresh(); });
  await win.waitForTimeout(300);
  await win.click('#swPrior');
  await win.waitForTimeout(300);
  await win.click('#btnPriorTake');
  await win.waitForTimeout(1500);
  const r = await win.evaluate(() => { const p = window.__app.S.project.projectors[0]; return { prior: p.positionPrior, ok: !!p.solution, c: p.solution?.center }; });
  if (!r.prior || !r.ok || Math.hypot(...r.prior.center.map((v, i) => v - r.c[i])) > 0.1) errors.push('error: Standort vorgeben ' + JSON.stringify(r));
  // Pfeile am Positionsfeld: +1 cm, mit ⇧ +10 cm, ↓ im Feld −1 cm; Fokus bleibt im Feld; ein Rückgängig-Schritt
  {
    const x0 = r.prior.center[0];
    const getX = () => win.evaluate(() => window.__app.S.project.projectors[0].positionPrior.center[0]);
    const undo0 = await win.evaluate(() => window.__app.undoDepth());
    await win.click('#paneCalibrate .stepfield:has(input[aria-label^="X"]) .stepper .up');
    await win.waitForTimeout(150);
    await win.click('#paneCalibrate .stepfield:has(input[aria-label^="X"]) .stepper .up', { modifiers: ['Shift'] });
    await win.waitForTimeout(150);
    await win.focus('#paneCalibrate input[aria-label^="X"]');
    await win.keyboard.press('ArrowDown');
    await win.waitForTimeout(200);
    const x1 = await getX();
    const focused = await win.evaluate(() => document.activeElement?.getAttribute('aria-label') || '');
    const undo1 = await win.evaluate(() => window.__app.undoDepth());
    if (Math.abs(x1 - (x0 + 0.1)) > 1e-6) errors.push(`error: Pfeile am Positionsfeld ${x0} → ${x1}`);
    if (!/^X/.test(focused)) errors.push(`error: Fokus nach ↓ verloren (${focused})`);
    if (undo1 - undo0 !== 1) errors.push(`error: Pfeilschritte erzeugen ${undo1 - undo0} Rückgängig-Schritte`);
  }
  await win.waitForTimeout(800);
  await win.screenshot({ path: path.join(outDir, '02f-standort.png') });
  await win.click('#swPrior');
}
// Planung: P5 (nicht kalibriert) von P1 übernehmen, um 90° drehen. Kalibrierungen bleiben unverändert.
{
  await win.click('#modes button[data-mode=setup]');
  const before = await win.evaluate(() => JSON.stringify(window.__app.S.project.projectors.map((p) => p.solution)));
  await win.evaluate(() => { const { S, refresh } = window.__app; S.activeId = 'P5'; refresh(); });
  await win.waitForTimeout(300);
  await win.click('#swPlan');
  await win.waitForTimeout(300);
  await win.selectOption('#selPlanFrom', 'P1');
  await win.waitForTimeout(300);
  await win.click('#btnPlanRotR');
  await win.waitForTimeout(300);
  await win.click('#paneSetup .stepfield:has(input[aria-label^="Neigung"]) .stepper .up', { modifiers: ['Shift'] });
  await win.waitForTimeout(600);
  const r = await win.evaluate(() => {
    const { S } = window.__app;
    const [p1, p5] = [S.project.projectors[0], S.project.projectors[4]];
    return { after: JSON.stringify(S.project.projectors.map((p) => p.solution)), plan: p5.plan, sol5: p5.solution, prior5: p5.positionPrior || null, c1: p1.solution.center, legend: document.querySelector('#legend3d')?.textContent || '' };
  });
  if (r.after !== before) errors.push('error: Planung hat eine Kalibrierung verändert');
  if (!r.plan || r.sol5) errors.push('error: Planung P5 ' + JSON.stringify(r.plan));
  else if (Math.abs(Math.hypot(r.plan.center[0] - r.c1[0], r.plan.center[2] - r.c1[2])) < 0.3) errors.push('error: Planung nicht gedreht ' + JSON.stringify(r.plan));
  if (!/Gestrichelt|Dashed/.test(r.legend)) errors.push('error: Legende für Planung fehlt: ' + r.legend);
  await win.screenshot({ path: path.join(outDir, '03c-planung.png') });
  // Kalibrierter Projektor mit Planung: Kalibrierung gilt, Planung nur zum Vergleich
  await win.evaluate(() => { const { S, refresh } = window.__app; S.activeId = 'P1'; refresh(); });
  await win.waitForTimeout(300);
  await win.click('#swPlan');
  await win.waitForTimeout(300);
  await win.click('#paneSetup .stepfield:has(input[aria-label^="Richtung"]) .stepper .up', { modifiers: ['Shift'] });
  await win.waitForTimeout(600);
  const r2 = await win.evaluate(() => JSON.stringify(window.__app.S.project.projectors.map((p) => p.solution)));
  if (r2 !== before) errors.push('error: Planung bei kalibriertem Projektor hat die Kalibrierung verändert');
  await win.screenshot({ path: path.join(outDir, '03d-planung-kalibriert.png') });
  await win.click('#swPlan');
  await win.evaluate(() => { const { S, refresh } = window.__app; S.activeId = 'P5'; refresh(); });
  await win.waitForTimeout(200);
  await win.click('#swPlan');
  await win.waitForTimeout(200);
  if (await win.evaluate(() => window.__app.S.project.projectors.some((p) => p.plan))) errors.push('error: Planung lässt sich nicht ausschalten');
}
// Schnelle Zuordnung: P1 in HDMI B unten rechts, P8 tauscht, danach ist P2 gewählt
{
  await win.click('#modes button[data-mode=setup]');
  await win.evaluate(() => { const { S, refresh } = window.__app; S.activeId = 'P1'; refresh(); });
  await win.waitForTimeout(300);
  await win.locator('.quad.pick').nth(1).locator('button').nth(3).click();
  await win.waitForTimeout(300);
  const r = await win.evaluate(() => { const { S } = window.__app; return { p1: S.project.projectors[0].output + S.project.projectors[0].quadrant, p8: S.project.projectors[7].output + S.project.projectors[7].quadrant, active: S.activeId }; });
  if (r.p1 !== 'B3' || r.p8 !== 'A0' || r.active !== 'P2') errors.push('error: Schnelle Zuordnung ' + JSON.stringify(r));
  await win.screenshot({ path: path.join(outDir, '03c-zuordnung.png') });
  if (!(await win.locator('#selImageMode').count())) errors.push('error: Bildmodus fehlt beim EB-535W mit 1080p');
  await win.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  await win.waitForTimeout(200);
  const back = await win.evaluate(() => window.__app.S.project.projectors[0].output + window.__app.S.project.projectors[0].quadrant);
  if (back !== 'A0') errors.push('error: Zuordnung nicht rückgängig ' + back);
}

// Kamera ab- und wieder angesteckt (neue Geräte-ID wie an einem anderen USB-Anschluss): wird ohne
// Umweg über eine andere Kamera automatisch neu verbunden. Kamera und Geräteliste sind nachgebildet.
await win.click('#modes button[data-mode=calibrate]');
await win.evaluate(() => {
  const md = navigator.mediaDevices;
  const devs = [{ deviceId: 'facetime', label: 'FaceTime HD-Kamera', kind: 'videoinput' }, { deviceId: 'cam-1', label: 'Logitech StreamCam', kind: 'videoinput' }];
  window.__plug = { devs, opened: [], orig: { gum: md.getUserMedia, enumerate: md.enumerateDevices } };
  md.enumerateDevices = async () => devs.map((d) => ({ ...d }));
  md.getUserMedia = async ({ video }) => {
    const id = video.deviceId?.exact || devs[0].deviceId, dev = devs.find((d) => d.deviceId === id);
    if (!dev) throw Object.assign(new Error('Requested device not found'), { name: 'NotFoundError' });
    const cv = Object.assign(document.createElement('canvas'), { width: 64, height: 36 });
    const g = cv.getContext('2d'), stream = cv.captureStream(30), real = stream.getVideoTracks()[0];
    const tick = setInterval(() => { g.fillStyle = `hsl(${Date.now() % 360} 50% 50%)`; g.fillRect(0, 0, 64, 36); }, 33);
    const t = Object.assign(new EventTarget(), { label: dev.label, readyState: 'live', getSettings: () => ({ deviceId: id }), applyConstraints: async () => {}, stop() { clearInterval(tick); real.stop(); t.readyState = 'ended'; } });
    stream.getVideoTracks = () => [t];
    stream.getTracks = () => [t];
    window.__plug.opened.push(id); window.__plug.track = t;
    return stream;
  };
});
await win.evaluate(() => window.__app.camcal.open('P2'));
await win.waitForFunction(() => window.__app.camcal.state.cameraId === 'cam-1' && window.__plug.track?.readyState === 'live', null, { timeout: 10000 });
// abstecken
await win.evaluate(() => {
  const p = window.__plug;
  p.devs.splice(p.devs.findIndex((d) => d.deviceId === 'cam-1'), 1);
  p.track.readyState = 'ended'; p.track.dispatchEvent(new Event('ended'));
  navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
});
await win.waitForTimeout(600);
const unplugged = await win.evaluate(() => ({ lost: window.__app.camcal.state.lost, msg: window.__app.camcal.state.message, opt: document.querySelector('#camSheet select')?.selectedOptions[0]?.textContent, measureOff: document.getElementById('btnCamMeasure')?.disabled, opened: window.__plug.opened.join() }));
await win.screenshot({ path: path.join(outDir, '14-kamera-getrennt.png') });
// wieder anstecken, mit neuer ID
await win.evaluate(() => {
  window.__plug.devs.push({ deviceId: 'cam-2', label: 'Logitech StreamCam', kind: 'videoinput' });
  navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
});
const replugged = await win.waitForFunction(() => window.__app.camcal.state.cameraId === 'cam-2' && !window.__app.camcal.state.lost, null, { timeout: 5000 }).then(() => true, () => false);
const replugState = await win.evaluate(() => ({ msg: window.__app.camcal.state.message, opened: window.__plug.opened.join(), live: window.__plug.track.readyState }));
if (!unplugged.lost || !unplugged.measureOff || !/getrennt|disconnected/i.test(unplugged.msg) || !/getrennt|disconnected/i.test(unplugged.opt || '') || unplugged.opened !== 'cam-1'
  || !replugged || replugState.msg || replugState.opened !== 'cam-1,cam-2' || replugState.live !== 'live') errors.push('error: Kamera neu angesteckt ' + JSON.stringify({ unplugged, replugged, replugState }));
await win.evaluate(() => {
  window.__app.camcal.close();
  Object.assign(navigator.mediaDevices, { getUserMedia: window.__plug.orig.gum, enumerateDevices: window.__plug.orig.enumerate });
});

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
const fastOn = await win.evaluate(() => document.getElementById('swCamFast')?.checked);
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
await win.waitForTimeout(1500);
const self3 = await errOf('solution');
const selfInfo = await win.evaluate(() => { const p = window.__app.S.project.projectors[2]; return { off: p.points.filter((x) => !x.enabled).length, points: p.autoPoints.length, mirror: !!p.solution.mirror, truthMirror: !!window.__truth3.mirror, joint: window.__app.camcal.state.result?.joint }; });
console.log(`Kamera-Kalibrierung: grob ${rough3.toFixed(1)} px → 1 Standort ${self1.toFixed(2)} px → 3 Standorte ${self2.toFixed(2)} px → übernommen ${self3.toFixed(2)} px, ${((Date.now() - tCam) / 1000).toFixed(1)} s`, JSON.stringify(selfInfo));
if (!(self2 < 3 && self3 < 3 && self2 < rough3 / 3 && selfInfo.points > 30 && selfInfo.mirror === selfInfo.truthMirror)) errors.push(`error: Kamera-Kalibrierung grob ${rough3} → ${self1} → ${self2} → ${self3} ` + JSON.stringify(selfInfo));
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
await win.waitForTimeout(2500);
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
  await win.waitForTimeout(2500);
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

// Videowiedergabe: Testvideo auf dem Modell, Zeit muss laufen
await win.evaluate((f) => { window.__app.setVideo(f); }, path.join(root, 'test/fixtures/testvideo.mp4'));
await win.waitForFunction(() => window.__app.S.videoInfo?.duration > 0, null, { timeout: 15000 });
await win.evaluate(() => window.__app.setPlay('play'));
await outWin.waitForFunction(() => window.__out.video.currentTime > 0.5, null, { timeout: 15000 });
const t1 = await outWin.evaluate(() => window.__out.video.currentTime);
await outWin.waitForTimeout(1000);
const t2 = await outWin.evaluate(() => window.__out.video.currentTime);
await outWin.screenshot({ path: path.join(outDir, '08-ausgang-A-video.png') });
await win.click('#modes button[data-mode=output]');
await win.waitForTimeout(300);
await win.waitForFunction(() => Object.keys(window.__app.S.outStats).length > 0, null, { timeout: 10000 });
await win.waitForTimeout(300);
await win.screenshot({ path: path.join(outDir, '08b-wiedergabe.png') });
console.log('Leistung (Werkzeugleiste):', await win.evaluate(() => document.getElementById('fpsBadge')?.textContent));
console.log('Video läuft:', { t1: +t1.toFixed(2), t2: +t2.toFixed(2) });
// Medien-Infos: Codec in der Playlist, Einblendung über der 3D-Ansicht mit Bildrate je Ausgang
{
  const ok = await win.waitForFunction(() => /H\.264 · 1280 × 720/.test(document.querySelector('#playlist .pl-row .sub')?.textContent || ''), null, { timeout: 10000 }).then(() => true, () => false);
  if (!ok) errors.push('error: Codec fehlt in der Playlist');
  await win.click('#swMediaHud');
  await win.waitForFunction(() => { const h = document.getElementById('mediaHud'); return !h.hidden && /H\.264 High/.test(h.textContent) && /Ausgang A: \d+ fps/.test(h.textContent); }, null, { timeout: 8000 })
    .catch(async () => errors.push(`error: Medien-Infos fehlen: ${await win.evaluate(() => document.getElementById('mediaHud').textContent)}`));
  await win.screenshot({ path: path.join(outDir, '08e-medien-infos.png') });
  await win.click('#swMediaHud');
  if (!(await win.evaluate(() => document.getElementById('mediaHud').hidden))) errors.push('error: Medien-Infos gehen nicht aus');
}
// Präzise Synchronisierung: Abweichung zur gemeinsamen Uhr messen, dann 100 ms Verzögerung für HDMI A
{
  const drift = () => outWin.evaluate(async () => {
    const { st, video } = window.__out;
    const errs = [];
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => video.requestVideoFrameCallback((now, m) => {
        const d = video.duration, t = ((Date.now() - performance.now() + m.expectedDisplayTime - st.play.startedAt) / 1000) % d;
        let e = m.mediaTime - t; if (e > d / 2) e -= d; if (e < -d / 2) e += d;
        errs.push(e); r();
      }));
    }
    errs.sort((a, b) => a - b);
    return errs[10];
  });
  const active = () => outWin.evaluate(() => performance.now() - (window.__out.player.precise || 0) < 500);
  const eOld = await drift();
  await win.click('#swPrecise');
  await win.waitForFunction(() => window.__app.S.project.playback.precise === true);
  await outWin.waitForTimeout(3000);
  const e0 = await drift();
  // läuft der Abgleich? In der Test-VM (~6 Bilder/s) kann ein einzelnes Bild länger als 500 ms dauern: bis zu 5 s nachsehen
  let on0 = false;
  for (const t0 = Date.now(); !on0 && Date.now() - t0 < 5000;) { on0 = await active(); if (!on0) await outWin.waitForTimeout(100); }
  await win.evaluate(() => { const { S, refresh } = window.__app; S.project.outputs.find((o) => o.id === 'A').delayMs = 100; refresh(); });
  await outWin.waitForTimeout(5000);
  const e1 = await drift();
  const delayArrived = await outWin.evaluate(() => window.__out.st.project.outputs.find((o) => o.id === 'A').delayMs === 100);
  console.log('Präzise Synchronisierung:', { ohne_ms: Math.round(eOld * 1000), abweichung_ms: Math.round(e0 * 1000), mit_100ms_verzoegerung_ms: Math.round(e1 * 1000) });
  // Die Genauigkeit selbst ist hier nicht messbar: die Test-VM rendert in Software mit ~6 fps, die Werte
  // streuen um ±100 ms. Gemessen wird sie mit leichter Last getrennt (test/e2e/sync-measure.mjs); hier nur, dass der
  // bildgenaue Abgleich läuft und die Verzögerung beim Ausgang ankommt. Rechnung: test/precise.test.js.
  if (!on0) errors.push('error: präzise Synchronisierung läuft im Ausgang nicht');
  if (!delayArrived) errors.push('error: Verzögerung kommt beim Ausgang nicht an');
  await win.locator('#swPrecise').scrollIntoViewIfNeeded();
  await win.screenshot({ path: path.join(outDir, '08e-praezise-sync.png') });
  await win.evaluate(() => { const { S, refresh } = window.__app; S.project.outputs.find((o) => o.id === 'A').delayMs = 0; S.project.playback.precise = false; refresh(); });
}
if (!(t2 > t1 + 0.5 || t2 < t1)) errors.push('error: Video läuft im Ausgabefenster nicht');

// Playlist: zweites Video anhängen, Ausgabe muss nach dem ersten wechseln
await win.evaluate((f) => window.__app.addVideos([f]), path.join(root, 'test/fixtures/testvideo2.mp4'));
await win.waitForFunction(() => window.__app.S.project.playback.items.every((it) => it.duration > 0), null, { timeout: 15000 });
await win.evaluate(() => { const { S, jumpTo } = window.__app; jumpTo(0); S.play = { ...S.play, startedAt: Date.now() - 3200 }; window.__app.refresh(); });
await outWin.waitForFunction(() => /testvideo2/.test(window.__out.video.currentSrc) && window.__out.video.currentTime > 0.3, null, { timeout: 15000 })
  .catch(() => errors.push('error: Playlist wechselt nicht zum zweiten Video'));
await win.waitForTimeout(400);
await win.screenshot({ path: path.join(outDir, '08c-playlist.png') });
// Zeitleiste: zurück an den Anfang des ersten Videos ziehen, Ausgabe muss mitspringen
await win.evaluate(() => {
  const rg = document.getElementById('timeline');
  rg.value = '0.5';
  rg.dispatchEvent(new Event('input', { bubbles: true }));
  rg.dispatchEvent(new Event('change', { bubbles: true }));
});
const tlPos = await win.evaluate(() => { const p = window.__app.S.play; return p.playing ? (Date.now() - p.startedAt) / 1000 : p.pausedAt; });
if (!(tlPos >= 0.4 && tlPos < 2)) errors.push(`error: Zeitleiste setzt die Position nicht (${tlPos})`);
await outWin.waitForFunction(() => /testvideo\.mp4/.test(window.__out.video.currentSrc) && window.__out.video.currentTime < 2.5, null, { timeout: 10000 })
  .catch(() => errors.push('error: Ausgabe springt nicht mit der Zeitleiste'));
await win.waitForTimeout(300);
await win.evaluate(() => document.getElementById('timeline')?.closest('.group')?.scrollIntoView({ block: 'center' }));
await win.locator('#timeline').locator('xpath=ancestor::div[contains(@class,"group")][1]').screenshot({ path: path.join(outDir, '08d-zeitleiste.png') }).catch(() => {});
// Endlosschleife für ein Video der Liste: erstes Video wiederholt sich statt zum zweiten zu wechseln
await win.click('#playlist .pl-row:first-child .pl-loop');
// die Oberfläche baut sich nach refresh() verzögert neu auf: auf den gedrückten Knopf warten
const loopSet = await win.waitForFunction(() => window.__app.S.project.playback.items[0].loop === true && document.querySelector('#playlist .pl-row:first-child .pl-loop')?.getAttribute('aria-pressed') === 'true', null, { timeout: 5000 }).then(() => true, () => false);
if (!loopSet) errors.push('error: Endlosschleife lässt sich nicht einschalten');
const d0 = await win.evaluate(() => { const { S, jumpTo, refresh } = window.__app; jumpTo(0); S.play = { ...S.play, startedAt: Date.now() - (S.project.playback.items[0].duration - 0.8) * 1000 }; refresh(); return S.project.playback.items[0].duration; });
await win.waitForTimeout(2500);
const loopState = await outWin.evaluate(() => ({ src: window.__out.video.currentSrc, t: window.__out.video.currentTime }));
console.log('Endlosschleife:', { dauer: d0, ...loopState });
if (!/testvideo\.mp4/.test(loopState.src) || !(loopState.t < 2.5)) errors.push(`error: Video in Endlosschleife läuft nicht von vorn (${loopState.src} ${loopState.t})`);
await win.click('#playlist .pl-row:first-child .pl-loop[aria-pressed="true"]');
if (!(await win.waitForFunction(() => !('loop' in window.__app.S.project.playback.items[0]), null, { timeout: 5000 }).then(() => true, () => false))) errors.push('error: Endlosschleife lässt sich nicht ausschalten');
// Bildrate begrenzen
await win.evaluate(() => { window.__app.S.project.playback.fps = 12; window.__app.refresh(); });
await win.waitForTimeout(4500);
const capped = await win.evaluate(() => Math.max(...Object.values(window.__app.S.outStats).filter((x) => x.playing).map((x) => x.fps)));
console.log('Bildrate bei 12 fps Grenze:', capped.toFixed(1));
if (!(capped <= 13.5)) errors.push(`error: Bildratengrenze greift nicht (${capped})`);
await win.evaluate(() => { window.__app.S.project.playback.fps = 0; window.__app.refresh(); });
// Ton: einschalten, Pegel muss ankommen (Testvideo 2 hat Stereo-Ton)
await win.evaluate(() => { const { S } = window.__app; S.project.audio.enabled = true; S.project.audio.speakers = 2; S.ui = { ...(S.ui || {}), audioMix: true, audioSetup: true }; window.__app.refresh(); });
await win.waitForTimeout(1500);
const audioInfo = await win.evaluate(() => ({ info: window.__app.audio.info(), levels: window.__app.audio.levels() }));
console.log('Ton:', JSON.stringify(audioInfo));
// Kanal-Fühler erkennt Stereo, „Auto“ verteilt dann L/R
const srcCount = await win.evaluate(() => window.__app.audio.srcCount);
if (srcCount !== 2) errors.push(`error: Kanalzahl des Videos falsch erkannt (${srcCount} statt 2)`);
await win.evaluate(() => document.getElementById('mixer')?.scrollIntoView());
await win.waitForTimeout(300);
await win.screenshot({ path: path.join(outDir, '08d-ton.png') });
// Raumeinmessung im Kreis: Ausgang des Audiographen mit künstlicher Laufzeit (Lautsprecher 2: +3 ms, −6 dB)
// als „Mikrofon“ zurückführen. Prüft Ablauf, Auswertung und Übernahme ohne echte Hardware.
await win.evaluate(() => { window.__app.setPlay('pause'); });
await win.evaluate(() => {
  const { audio } = window.__app;
  audio.recordInput = async () => {
    const ctx = audio.ctx;
    await ctx.audioWorklet.addModule(new URL('./recorderWorklet.js', location.href));
    const split = ctx.createChannelSplitter(2);
    const sum = ctx.createGain();
    const d = ctx.createDelay(0.1); d.delayTime.value = Math.round(0.003 * ctx.sampleRate) / ctx.sampleRate; // ganze Samples, sonst filtert die Interpolation
    const g2 = ctx.createGain(); g2.gain.value = 0.5;
    audio.nodes.merger.connect(split);
    split.connect(sum, 0); split.connect(d, 1); d.connect(g2); g2.connect(sum);
    const node = new AudioWorkletNode(ctx, 'recorder', { numberOfInputs: 1, numberOfOutputs: 0 });
    const chunks = [];
    node.port.onmessage = (e) => chunks.push(e.data);
    sum.connect(node);
    return { fs: ctx.sampleRate, level: () => 0, stop: async () => {
      split.disconnect(); sum.disconnect(); node.disconnect();
      const n = chunks.reduce((a, c) => a + c.length, 0), samples = new Float32Array(n);
      let o = 0; for (const c of chunks) { samples.set(c, o); o += c.length; }
      return { samples, fs: ctx.sampleRate };
    } };
  };
  audio.inputDevices = async () => [];
});
await win.evaluate(() => window.__app.tuning.open());
await win.waitForSelector('#tuneSheet:not(.hidden) .sheet');
await win.click('#tuneSheet .choice:nth-child(2)');
await win.waitForTimeout(300);
await win.selectOption('#tuneSheet select >> nth=1', '2');
await win.screenshot({ path: path.join(outDir, '13-einmessen-1.png') });
await win.click('#tuneSheet .btn.primary');
for (let i = 0; i < 2; i++) {
  await win.click('#btnMeasure');
  await win.waitForSelector('#tuneSheet .status', { timeout: 60000 });
  if (i === 0) await win.screenshot({ path: path.join(outDir, '13-einmessen-2.png') });
  await win.click('#tuneSheet .btn.primary');
}
await win.waitForSelector('#btnTuneApply', { timeout: 30000 });
await win.waitForTimeout(300);
await win.screenshot({ path: path.join(outDir, '13-einmessen-3.png') });
await win.click('#btnTuneApply');
const tune = await win.evaluate(() => window.__app.S.project.audio.tuning);
console.log('Einmessung:', JSON.stringify(tune.speakers.map((x) => ({ d: x.delay, g: x.gain, f: x.filters.length }))));
if (tune.speakers.some((x) => x.filters.length)) errors.push('error: Einmessung setzt EQ-Filter bei flachem Weg');
if (!(Math.abs(tune.speakers[0].delay - 3) < 0.05 && Math.abs(tune.speakers[1].delay) < 0.2 && Math.abs(tune.speakers[0].gain + 6) < 1)) errors.push('error: Einmessung ' + JSON.stringify(tune.speakers));
await win.evaluate(() => { window.__app.S.project.audio.enabled = false; window.__app.refresh(); });
// Leertaste: Pause
await win.click('#modes button[data-mode=output]');
const playBefore = await win.evaluate(() => window.__app.S.play.playing);
await win.keyboard.press('Space');
await win.waitForTimeout(200);
if ((await win.evaluate(() => window.__app.S.play.playing)) === playBefore) errors.push('error: Leertaste schaltet Wiedergabe nicht um');
await win.keyboard.press('Space');
await win.waitForTimeout(200);
if ((await win.evaluate(() => window.__app.S.play.playing)) !== playBefore) errors.push('error: Leertaste schaltet nicht zurück');
// Feinkorrektur: Gitter verbiegen, Ausgabe muss sich ändern
await win.evaluate(() => { window.__app.S.project.view.outputMode = 'grid'; window.__app.refresh(); });
await outWin.waitForTimeout(800);
const before = await outWin.screenshot();
await win.click('#modes button[data-mode=calibrate]');
await win.click('[data-cal=warp]');
await win.evaluate(() => {
  const { S, refresh } = window.__app;
  const w = S.project.projectors[0].warp;
  w.offsets[12] = [0.04, -0.05]; // Mitte
  w.offsets[6] = [-0.02, 0.02];
  S.activeHandle = 12;
  refresh();
});
await win.waitForTimeout(800);
await win.screenshot({ path: path.join(outDir, '09-feinkorrektur.png') });
// Freier Punkt per Klick in die Vorschau setzen und ziehen, dann Bézier-Anfasser
{
  // kleine Vorschau ist nur zum Ansehen: ein Klick setzt nichts, sondern vergrößert sie
  const small = await win.locator('#preview2d').boundingBox();
  await win.mouse.click(small.x + small.width * 0.72, small.y + small.height * 0.35);
  await win.waitForTimeout(500);
  const st0 = await win.evaluate(() => ({ pins: window.__app.S.project.projectors[0].warp.pins?.length || 0, big: document.body.classList.contains('preview-big') }));
  if (st0.pins !== 0) errors.push(`error: Klick in die kleine Vorschau ändert die Feinkorrektur (${st0.pins} freie Punkte)`);
  if (!st0.big) errors.push('error: Klick in die kleine Vorschau vergrößert sie nicht');
  const box = await win.locator('#preview2d').boundingBox();
  if (box.width < small.width * 1.5) errors.push(`error: Vorschau wird nicht groß (${box.width} px)`);
  const x = box.x + box.width * 0.72, y = box.y + box.height * 0.35;
  await win.mouse.move(x, y); await win.mouse.down();
  await win.mouse.move(x + 14, y + 6, { steps: 4 }); await win.mouse.up();
  const pins = await win.evaluate(() => window.__app.S.project.projectors[0].warp.pins.length);
  if (pins !== 1) errors.push(`error: freier Punkt nicht gesetzt (${pins})`);
  await win.evaluate(() => { const { S, refresh } = window.__app; const w = S.project.projectors[0].warp; w.bezier = true; S.activePin = null; S.activeHandle = 12; refresh(); });
  await win.waitForTimeout(500);
  await win.screenshot({ path: path.join(outDir, '09a-feinkorrektur-punkte.png') });
  await win.evaluate(() => { const w = window.__app.S.project.projectors[0].warp; w.bezier = false; });
  // zweiter freier Punkt, Liste zeigt beide; Rechtsklick entfernt ihn wieder
  const x2 = box.x + box.width * 0.3, y2 = box.y + box.height * 0.7;
  await win.mouse.click(x2, y2);
  await win.waitForTimeout(300);
  const rows = await win.locator('.pin-row').count();
  if (rows !== 2) errors.push(`error: Liste der freien Punkte zeigt ${rows} statt 2`);
  await win.screenshot({ path: path.join(outDir, '09d-freie-punkte-liste.png') });
  await win.mouse.click(x2, y2, { button: 'right' });
  await win.waitForTimeout(300);
  const left = await win.evaluate(() => window.__app.S.project.projectors[0].warp.pins.length);
  if (left !== 1) errors.push(`error: Rechtsklick hat den freien Punkt nicht entfernt (${left})`);
  await win.screenshot({ path: path.join(outDir, '09e-feinkorrektur-gross.png') });
  await win.evaluate(() => { const { S, refresh } = window.__app; S.activeHandle = null; S.activePin = null; refresh(); });
  await win.keyboard.press('Escape');
  await win.waitForTimeout(300);
  if (await win.evaluate(() => document.body.classList.contains('preview-big'))) errors.push('error: Esc schließt die große Vorschau nicht');
  // Knopf schaltet ebenfalls um
  await win.click('#btnPreviewBig');
  await win.waitForTimeout(300);
  if (!(await win.evaluate(() => document.body.classList.contains('preview-big')))) errors.push('error: Knopf „Vergrößern“ wirkt nicht');
  await win.click('#btnPreviewBig');
  await win.waitForTimeout(300);
}
await outWin.screenshot({ path: path.join(outDir, '09b-ausgang-A-feinkorrektur.png') });
await win.click('#modes button[data-mode=output]');
await outWin.waitForTimeout(800);
const after = await outWin.screenshot({ path: path.join(outDir, '09c-ausgang-A-verzerrt.png') });
if (Buffer.compare(before, after) === 0) errors.push('error: Feinkorrektur wirkt nicht auf die Ausgabe');
// Testausgang auf denselben Bildschirm wie HDMI A legen: die beiden tauschen
{
  const r = await win.evaluate(async () => {
    const { S } = window.__app;
    const d = S.project.outputs[0].displayId;
    await window.__app.assignDisplay(S.project.outputs.find((o) => o.solo), d);
    return S.project.outputs.map((o) => [o.id, o.displayId]);
  });
  if (!(r.find((x) => x[0] === 'T')[1] != null && r.find((x) => x[0] === 'A')[1] == null)) errors.push('error: Bildschirmtausch ' + JSON.stringify(r));
  await win.waitForTimeout(1500);
  const solo = app.windows().find((w) => w !== win && !w.isClosed());
  if (solo) await solo.screenshot({ path: path.join(outDir, '10-testausgang.png') });
}
await win.evaluate(() => window.__app.toggleOutputs(false));

const sol = await win.evaluate(() => window.__app.S.project.projectors.slice(0, 4).map((p) => ({ id: p.id, rms: p.solution.rms, center: p.solution.center, quality: window.__app.S.results[p.id]?.quality })));
console.log(JSON.stringify({ result, sol }, null, 1));
// Mehr Projektoren: neunten anlegen, Ausgang C, Typ aus der Datenbank, eigener Typ
await win.click('#modes button[data-mode=setup]');
await win.click('#btnAddOutput');
await win.click('#btnAddProj');
await win.waitForTimeout(300);
const added = await win.evaluate(() => { const { S } = window.__app; const p = S.project.projectors[8]; return { n: S.project.projectors.length, id: p.id, output: p.output, q: p.quadrant, outputs: S.project.outputs.map((o) => o.id) }; });
console.log('Neuer Projektor:', JSON.stringify(added));
if (!(added.n === 9 && added.output === 'C')) errors.push('error: Projektor hinzufügen ' + JSON.stringify(added));
await win.evaluate(() => { const { S, refresh } = window.__app; const p = S.project.projectors[8]; p.ring = 'Wand Nord'; p.lens = 'db:benq-mw632st'; p.resolution = [1280, 800]; refresh(); });
await win.waitForTimeout(400);
await win.screenshot({ path: path.join(outDir, '11-neunter-projektor.png') });
await win.selectOption('#paneSetup select[aria-label="Projektor-Typ"]', '__new');
await win.waitForTimeout(400);
await win.screenshot({ path: path.join(outDir, '12-eigener-typ.png') });
const custom = await win.evaluate(() => window.__app.S.project.projectors[8].lens);
if (!custom.startsWith('custom:')) errors.push('error: eigener Typ ' + custom);

// ---------------- Mehrere Rechner: dieser Rechner als Hauptrechner, ein Ausgaberechner per Node über Loopback
{
  const { startClient, startMaster } = await import(path.join(root, 'src/main/cluster.js'));
  await win.click('#modes button[data-mode=setup]');
  await win.click('#paneSetup .seg-role [data-role=master]');
  await win.waitForFunction(() => window.__app.S.cluster.role === 'master');
  const opened = [], toOut = [];
  const cacheDir = fs.mkdtempSync('/tmp/kalib-cache-');
  const client = startClient({
    id: 'e2e', name: 'Rechner 2', cacheDir, target: '127.0.0.1', discover: false,
    displays: () => [{ id: 77, label: 'Beamer-Ausgang', pixelSize: { width: 3840, height: 2160 } }],
    openOutputs: (w) => opened.push(w), toOutputs: (m) => toOut.push(m),
  });
  await win.waitForFunction(() => window.__app.S.cluster.clients.length === 1, null, { timeout: 10000 });
  await win.selectOption('#paneSetup select[aria-label="Rechner für HDMI B"]', 'e2e');
  await win.waitForTimeout(300);
  await win.evaluate(() => window.__app.toggleOutputs(true));
  const t0 = Date.now();
  while (Date.now() - t0 < 15000 && !(opened.at(-1)?.some((w) => w.outputId === 'B' && w.displayId === 77) && client.status().files.total && client.status().files.done === client.status().files.total && client.status().offset != null)) await new Promise((r) => setTimeout(r, 100));
  if (!opened.at(-1)?.some((w) => w.outputId === 'B' && w.displayId === 77)) errors.push('error: Ausgaberechner öffnet HDMI B nicht ' + JSON.stringify(opened.at(-1)));
  const st = client.status();
  if (!(st.files.total >= 1 && st.files.done === st.files.total)) errors.push('error: Dateien nicht übertragen ' + JSON.stringify(st.files));
  const lastState = toOut.filter((m) => m.type === 'state').at(-1);
  if (!lastState?.modelPath?.startsWith(cacheDir)) errors.push('error: Modell zeigt nicht auf die Kopie ' + lastState?.modelPath);
  if (!(st.offset != null && Math.abs(st.offset) < 50)) errors.push('error: Uhrabgleich ' + st.offset);
  client.fromOutput({ type: 'stats', outputId: 'B', playing: false, fps: 0, ms: 1, dropped: 0 });
  await win.waitForFunction(() => window.__app.S.outStats.B?.host === 'e2e', null, { timeout: 5000 }).catch(() => errors.push('error: Meldung vom Ausgaberechner kommt nicht an'));
  await win.waitForTimeout(2500);
  await win.locator('#paneSetup select[aria-label="Rechner für HDMI B"]').scrollIntoViewIfNeeded();
  await win.screenshot({ path: path.join(outDir, '15-verbund-hauptrechner.png') });
  console.log('Verbund:', JSON.stringify({ offset: st.offset, error: st.error, files: st.files, outputs: opened.at(-1) }));
  await win.evaluate(() => window.__app.toggleOutputs(false));
  await win.selectOption('#paneSetup select[aria-label="Rechner für HDMI B"]', '');
  client.stop();

  // dieser Rechner als Ausgaberechner, ein Hauptrechner per Node
  const clientId = await win.evaluate(() => window.__app.S.cluster.id);
  await win.click('#paneSetup .seg-role [data-role=client]');
  await win.waitForSelector('#clusterSheet:not(.hidden)');
  const proj = await win.evaluate(() => { const { S } = window.__app; const p = JSON.parse(JSON.stringify(S.project)); const o = p.outputs.find((x) => x.id === 'A'); o.host = S.cluster.id; o.hostDisplay = S.displays[0].id; return { project: p, modelPath: p.model.path }; });
  // noch kein Hauptrechner: Hinweis „Verbindung abgelehnt“
  await win.evaluate(() => window.api.clusterConnect('127.0.0.1'));
  await win.waitForSelector('#clusterSheet .cl-hint[data-hint=refused]', { timeout: 10000 }).catch(() => errors.push('error: kein Hinweis bei abgelehnter Verbindung'));
  await win.screenshot({ path: path.join(outDir, '15-verbund-hinweis.png') });
  const master = startMaster({ name: 'Regiepult', host: '127.0.0.1' });
  master.broadcast({ type: 'state', project: proj.project, modelPath: proj.modelPath, play: { playing: false, startedAt: Date.now(), pausedAt: 0, loop: true }, activeId: 'P1', lang: 'de', markers: false });
  master.setOutputs(true);
  await win.evaluate(() => window.api.clusterConnect('127.0.0.1'));
  const n0 = app.windows().length;
  await win.waitForFunction(() => window.__app.S.cluster.status?.connected && window.__app.S.cluster.status?.outputs?.length === 1, null, { timeout: 15000 }).catch(() => errors.push('error: Ausgaberechner verbindet nicht oder öffnet keinen Ausgang'));
  await win.waitForTimeout(2500);
  if (app.windows().length < n0) errors.push('error: kein Ausgabefenster auf dem Ausgaberechner');
  await win.screenshot({ path: path.join(outDir, '15-verbund-ausgaberechner.png') });
  if (!master.clients().some((c) => c.id === clientId)) errors.push('error: Hauptrechner kennt den Ausgaberechner nicht');
  await win.click('#clLeave');
  await win.waitForFunction(() => window.__app.S.cluster.role === 'solo');
  master.stop();
  fs.rmSync(cacheDir, { recursive: true, force: true });
}

// Bildschirm meldet sich ständig neu an (z. B. 4K mit 60 Hz über den Videowand-Controller):
// Ausgabe anhalten und Hinweis zeigen statt Vollbild in Schleife neu setzen
{
  await win.evaluate(() => window.__app.toggleOutputs(true));
  await win.waitForTimeout(1000);
  const opened = await win.evaluate(() => window.__app.S.openOutputs.size);
  // reine workArea-Änderungen (Dock oder Menüleiste ein-/ausgeblendet) dürfen nichts auslösen
  await app.evaluate(({ screen }) => { const d = screen.getPrimaryDisplay(); for (let i = 0; i < 40; i++) screen.emit('display-metrics-changed', {}, d, ['workArea']); });
  await win.waitForTimeout(800);
  if (!(await win.isHidden('#displayAlert'))) errors.push('error: Hinweis schon bei reiner workArea-Änderung');
  await app.evaluate(({ screen }) => { const d = screen.getPrimaryDisplay(); for (let i = 0; i < 30; i++) screen.emit('display-metrics-changed', {}, d, ['bounds']); });
  await win.waitForSelector('#displayAlert:not(.hidden)', { timeout: 5000 }).catch(() => errors.push('error: kein Hinweis bei instabilem Bildschirm'));
  await win.waitForTimeout(1000);
  await win.screenshot({ path: path.join(outDir, '16-bildschirm-instabil.png') });
  const left = await win.evaluate(() => window.__app.S.openOutputs.size);
  if (opened && left) errors.push('error: Ausgabe auf instabilem Bildschirm nicht angehalten');
  // App bleibt bedienbar, Hinweis lässt sich schließen
  await win.click('#btnDisplayAlertClose');
  if (!(await win.isHidden('#displayAlert'))) errors.push('error: Hinweis lässt sich nicht schließen');
  console.log('Instabiler Bildschirm:', JSON.stringify({ opened, left }));
  await win.evaluate(() => window.__app.toggleOutputs(false));
  // Überwachung abschaltbar: dann keine Warnung, Ausgänge bleiben offen
  await win.waitForTimeout(6500); // Ruhephase, damit der Bildschirm wieder als stabil gilt
  await win.evaluate(() => window.__app.setDisplayGuard(false));
  await win.evaluate(() => window.__app.toggleOutputs(true));
  await win.waitForTimeout(1000);
  const opened2 = await win.evaluate(() => window.__app.S.openOutputs.size);
  await app.evaluate(({ screen }) => { const d = screen.getPrimaryDisplay(); for (let i = 0; i < 30; i++) screen.emit('display-metrics-changed', {}, d, ['bounds']); });
  await win.waitForTimeout(1500);
  if (!(await win.isHidden('#displayAlert'))) errors.push('error: Warnung trotz abgeschalteter Überwachung');
  const left2 = await win.evaluate(() => window.__app.S.openOutputs.size);
  if (opened2 !== left2) errors.push('error: Ausgabe trotz abgeschalteter Überwachung angehalten');
  console.log('Überwachung aus:', JSON.stringify({ opened2, left2 }));
  await win.evaluate(() => window.__app.toggleOutputs(false));
  await win.evaluate(() => window.__app.setDisplayGuard(true));
  // ohne offenen Ausgang keine Warnung (macOS meldet auch ohne Projektor oft Änderungen)
  await win.waitForTimeout(500);
  await app.evaluate(({ screen }) => { const d = screen.getPrimaryDisplay(); for (let i = 0; i < 40; i++) screen.emit('display-metrics-changed', {}, d, ['bounds']); });
  await win.waitForTimeout(1500);
  if (!(await win.isHidden('#displayAlert'))) errors.push('error: Warnung ohne offenen Ausgang');
}

console.log('Konsolen-Fehler/Warnungen:', errors.length ? errors : 'keine');
await app.close();
if (errors.some((e) => e.startsWith('pageerror') || e.startsWith('error'))) process.exit(1);
