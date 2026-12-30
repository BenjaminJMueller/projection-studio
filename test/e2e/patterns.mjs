// Generative Muster: hinzufügen, Regler, Rückgängig, eigener Shader, Bild und Schleife am Ausgang.
// Aufruf: xvfb-run -a -s "-screen 0 1920x1080x24" node test/e2e/patterns.mjs [ausgabeordner]
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { root, launchApp, skipOnboarding, calibrateDemo, openOutputA, finish } from './lib/app.mjs';
const outDir = process.argv[2] || path.join(root, 'test-output');
fs.mkdirSync(outDir, { recursive: true });
const { app, win, errors } = await launchApp();
const check = (ok, text) => { if (!ok) errors.push(`error: ${text}`); };
const ev = (fn, arg) => win.evaluate(fn, arg);
const shot = (n) => win.screenshot({ path: path.join(outDir, `muster-${n}.png`) });
const list = () => ev(() => window.__app.S.project.playback.items);
await skipOnboarding(win);
await calibrateDemo(win);
await ev(() => window.__app.goMode('output'));
await win.waitForTimeout(300);

// 1. Fenster mit Kacheln: jede zeigt ein Bild, Esc schließt
await win.click('#btnPattern');
await win.waitForFunction(() => {
  const cs = [...document.querySelectorAll('.pt-tile canvas')];
  return cs.length === 12 && cs.every((c) => { if (c.width !== 224) return false; const d = c.getContext('2d').getImageData(0, 0, 224, 224).data; const s = new Set(); for (let i = 0; i < d.length; i += 404) s.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]); return s.size > 1; });
}, null, { timeout: 60000 }).catch(() => errors.push('error: Kacheln bleiben leer'));
await shot('1-auswahl');
await win.keyboard.press('Escape');
check(await ev(() => document.getElementById('patternSheet').classList.contains('hidden')), 'Esc schließt das Fenster nicht');

// 2. Hinzufügen, Regler, Rückgängig
await win.click('#btnPattern');
await win.click('[data-pattern=waves]');
await win.waitForSelector('.pt-edit');
check((await list())[0]?.pattern === 'waves', 'Muster nicht in der Playlist');
await win.locator('.pt-edit input[type=range]').first().evaluate((e) => { e.value = '2'; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); });
await win.waitForTimeout(200);
check(Math.abs((await list())[0].params.scale - 2) < 0.02, 'Regler wirkt nicht');
await win.locator('[data-param=colorB]').evaluate((e) => { for (const v of ['#ff0000', '#00ff00']) { e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); } e.dispatchEvent(new Event('change', { bubbles: true })); });
await win.waitForTimeout(200);
check((await list())[0].params.colorB?.[1] === 1, 'Farbe wirkt nicht');
await shot('2-regler');
await ev(() => window.__app.undo());
check(!(await list())[0].params.colorB, 'Farbe nicht in einem Schritt rückgängig');
await ev(() => window.__app.undo());
check(!('scale' in (await list())[0].params), 'Regler nicht rückgängig');
await ev(() => { window.__app.redo(); window.__app.redo(); });
check((await list())[0].params.colorB?.[1] === 1, 'Wiederholen stellt die Farbe nicht her');

// 3. Ausgabe: Bild bewegt sich ohne Video, Pause hält an
const out = await openOutputA(app, win, errors);
await ev(() => { window.__app.S.project.playback.items[0].size = 1024; window.__app.setPlay('play'); });
/** Mittlere Farbe und Prüfsumme des Musterbilds im Ausgang. */
const frame = () => out.evaluate(() => {
  const { patterns } = window.__out, rt = patterns.targets[0]?.rt;
  if (!rt) return null;
  const b = new Uint8Array(64 * 64 * 4);
  patterns.renderer.readRenderTargetPixels(rt, 480, 480, 64, 64, b);
  let sum = 0; const m = [0, 0, 0];
  for (let i = 0; i < b.length; i++) { sum = (sum * 31 + b[i]) >>> 0; if (i % 4 < 3) m[i % 4] += b[i] / 4096; }
  return { sum, m };
});
/** Warten, bis die Bildmitte die Bedingung erfüllt (die Test-VM zeichnet nur wenige Bilder pro Sekunde). */
const until = async (ok) => { let f = await frame(); for (const t0 = Date.now(); !(f && ok(f)) && Date.now() - t0 < 15000; f = await frame()) await out.waitForTimeout(200); return f; };
await out.waitForFunction(() => window.__out.patterns.targets[0], null, { timeout: 15000 }).catch(() => errors.push('error: kein Muster am Ausgang'));
const a = await frame(), b = await until((f) => f.sum !== a.sum);
check(a && b && a.sum !== b.sum, 'Muster bewegt sich am Ausgang nicht');
await out.screenshot({ path: path.join(outDir, 'muster-3-ausgang.png') });
const lit = await out.evaluate(() => new Promise((res) => requestAnimationFrame(() => {
  const s = document.createElement('canvas'); s.width = 192; s.height = 108;
  window.__out.st.thumbs = false;
  const g = s.getContext('2d'); requestAnimationFrame(() => { g.drawImage(document.getElementById('gl'), 0, 0, 192, 108); const d = g.getImageData(0, 0, 192, 108).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] > 60) n++; res(n); });
}))).catch(() => -1);
console.log('Helle Bildpunkte am Ausgang (von 20736):', lit);
await win.waitForTimeout(2500);
console.log('Leistung:', await ev(() => document.getElementById('fpsBadge')?.textContent));
await ev(() => window.__app.setPlay('pause'));
// Pause ist am Ausgang angekommen und das stehende Bild gezeichnet
await out.waitForFunction(() => { const { st, patterns } = window.__out; return st.play && !st.play.playing && patterns.targets[0].local === st.play.pausedAt; }, null, { timeout: 15000 }).catch(() => errors.push('error: Pause kommt am Ausgang nicht an'));
const c = await frame(); await out.waitForTimeout(800); const d = await frame();
check(c.sum === d.sum, 'Muster läuft trotz Pause weiter');

// 4. Eigene Shader: Shadertoy, ISF mit Fehler, Neu laden
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'muster-'));
const toy = path.join(tmp, 'Rot.glsl'), bad = path.join(tmp, 'Kaputt.fs');
fs.writeFileSync(toy, 'void mainImage(out vec4 c, in vec2 p) { c = vec4(1.0, 0.0, 0.0, 0.0); }');
fs.writeFileSync(bad, '/*{"INPUTS":[]}*/\nvoid main() {\n  gl_FragColor = vec4(nix, 1.0);\n}');
await ev((f) => window.__app.dropFiles([f]), bad);
check((await list()).length === 1 && /Kaputt\.fs · Zeile 3/.test(await win.textContent('#toast')), `Fehler im Shader nicht gemeldet: ${await win.textContent('#toast')}`);
await ev((f) => window.__app.dropFiles([f]), toy);
check((await list())[1]?.name === 'Rot', 'Eigener Shader nicht hinzugefügt');
await ev(() => window.__app.jumpTo(1));
await out.waitForFunction(() => window.__out.currentEntry()?.item.name === 'Rot', null, { timeout: 10000 }).catch(() => errors.push('error: Wechsel zum eigenen Shader fehlt'));
const red = await until((f) => f.m[0] > 250 && f.m[1] < 5);
check(red.m[0] > 250 && red.m[1] < 5, `Eigener Shader zeigt falsche Farbe: ${red.m}`);
// DMX-Licht folgt dem Muster (ohne Video)
await ev(() => { const l = window.__app.S.project.lights; l.host = '127.0.0.1'; l.enabled = true; l.fixtures = [{ id: 'L1', name: 'Spot', type: 'apelabs-7', address: 1, dim: 1, enabled: true, rect: { x: 0.4, y: 0.4, w: 0.2, h: 0.2 } }]; });
await win.waitForFunction(() => { const c = window.__app.lights.colors().L1?.[0]; return c && c[0] > 0.5 && c[1] < 0.1; }, null, { timeout: 10000 })
  .catch(async () => errors.push(`error: Licht folgt dem Muster nicht: ${JSON.stringify(await ev(() => window.__app.lights.colors()))}`));
await ev(() => { window.__app.S.project.lights.enabled = false; });
fs.writeFileSync(toy, 'void mainImage(out vec4 c, in vec2 p) { c = vec4(0.0, 1.0, 0.0, 1.0); }');
await win.click('.pt-edit button:has-text("Neu laden")');
const green = await until((f) => f.m[1] > 250 && f.m[0] < 5);
check(green.m[1] > 250 && green.m[0] < 5, `Neu laden wirkt nicht: ${green.m}`);
await shot('4-eigener');

// 5. Gemischte Liste: Muster → Video → Muster
await ev((f) => window.__app.addVideos([f]), path.join(root, 'test/fixtures/testvideo2.mp4'));
await win.waitForFunction(() => window.__app.S.project.playback.items.every((it) => it.duration > 0), null, { timeout: 15000 });
await ev(() => window.__app.jumpTo(2));
await out.waitForFunction(() => /testvideo2/.test(window.__out.video.currentSrc) && !window.__out.video.paused && window.__out.video.currentTime > 0.2, null, { timeout: 15000 }).catch(() => errors.push('error: Video nach Muster läuft nicht'));
await out.waitForFunction(() => window.__out.currentEntry()?.index === 0 && window.__out.video.paused, null, { timeout: 20000 }).catch(() => errors.push('error: nach dem Video folgt das Muster nicht'));

// 6. Löschen und zurückholen
await win.locator('#playlist .pl-row').nth(1).locator('[aria-label="Aus der Liste entfernen"]').click();
check((await list()).length === 2, 'Muster nicht entfernt');
await win.click('#toast button');
check((await list())[1]?.name === 'Rot', 'Muster kommt nicht zurück');
fs.rmSync(tmp, { recursive: true, force: true });
await finish(app, errors);
