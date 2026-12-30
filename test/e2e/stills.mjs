// Standbilder: Auswahlfenster, Testbild auf dem Modell und im Projektorsignal, Bilder in der Playlist.
// Aufruf: xvfb-run -a -s "-screen 0 1920x1080x24" node test/e2e/stills.mjs [ausgabeordner]
import path from 'node:path';
import fs from 'node:fs';
import { root, launchApp, skipOnboarding, calibrateDemo, openOutputA, finish } from './lib/app.mjs';
const outDir = process.argv[2] || path.join(root, 'test-output');
fs.mkdirSync(outDir, { recursive: true });
const { app, win, errors } = await launchApp();
const check = (ok, text) => { if (!ok) errors.push(`error: ${text}`); };
const ev = (fn, arg) => win.evaluate(fn, arg);
const until = (w, fn, text, arg = null) => w.waitForFunction(fn, arg, { timeout: 15000 }).catch(() => errors.push(`error: ${text}`));
const items = () => ev(() => window.__app.S.project.playback.items.map(({ src, kind, duration, width, height }) => ({ src, kind, duration, width, height })));
await skipOnboarding(win);
await calibrateDemo(win);
await ev(() => { const { S, goMode, setMode } = window.__app; S.project.view.showMask = false; goMode('output'); });
const out = await openOutputA(app, win, errors);
await win.bringToFront();
/** Mittlere Farbe des Ausgangs und Anteil nicht schwarzer Pixel. */
const look = async (name) => {
  const png = await out.screenshot({ path: path.join(outDir, `stills-${name}.png`) });
  return ev(async (b64) => {
    const b = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))]));
    const c = new OffscreenCanvas(160, 90), g = c.getContext('2d'); g.drawImage(b, 0, 0, 160, 90);
    const d = g.getImageData(0, 0, 160, 90).data; let r = 0, gr = 0, bl = 0, lit = 0;
    for (let i = 0; i < d.length; i += 4) { r += d[i]; gr += d[i + 1]; bl += d[i + 2]; if (d[i] + d[i + 1] + d[i + 2] > 60) lit++; }
    const n = d.length / 4; return { r: r / n, g: gr / n, b: bl / n, lit: lit / n };
  }, png.toString('base64'));
};

// 1. Auswahlfenster: alle Gruppen, Klick zeigt das Bild sofort
await win.click('#btnTestStill');
for (const g of ['align', 'tone', 'beamer', 'design']) {
  await win.click(`#stillsSheet [data-group=${g}]`);
  await until(win, () => [...document.querySelectorAll('.st-tile canvas')].every((c) => c.width > 1), `Vorschaubilder fehlen (${g})`);
  await win.screenshot({ path: path.join(outDir, `stills-fenster-${g}.png`) });
}
await win.click('[data-still=stars]');
check(await ev(() => window.__app.S.project.view.outputMode === 'still' && window.__app.S.project.view.still === 'stars'), 'Klick zeigt das Bild nicht');
await win.click('#stillsSheet [data-group=tone]');
await win.click('[data-still=red]');
await until(out, () => !!window.__out.stills.map.get('still:red')?.tex, 'Standbild kommt am Ausgang nicht an');
await out.waitForTimeout(600);
const red = await look('rot');
check(red.r > 60 && red.g < 12 && red.b < 12, `Rot auf dem Modell stimmt nicht (${JSON.stringify(red)})`);
// 2. Projektorbild: füllt das Signal, auch ohne Kalibrierung, gehört nicht in die Playlist
await win.click('#stillsSheet [data-group=beamer]');
await win.click('[data-still=p-green]');
check(await win.locator('#stAdd').isDisabled(), 'Projektorbild lässt sich in die Playlist legen');
await out.waitForTimeout(600);
const green = await look('signal-gruen');
check(green.lit > 0.98 && green.g > 230 && green.r < 25, `Projektorbild füllt das Signal nicht (${JSON.stringify(green)})`);
await win.click('[data-still=p-frame]');
await out.waitForTimeout(600);
await look('signal-rahmen');
// 3. In die Playlist, Fenster mit Esc zu
await win.click('#stillsSheet [data-group=tone]');
await win.click('[data-still=blue]');
await win.click('#stAdd');
await win.keyboard.press('Escape');
check(await ev(() => document.getElementById('stillsSheet').classList.contains('hidden')), 'Esc schließt das Fenster nicht');
const png = path.join(outDir, 'eigenes-bild.png');
fs.writeFileSync(png, Buffer.from(await ev(async () => { const c = new OffscreenCanvas(5000, 2500), g = c.getContext('2d'); g.fillStyle = '#f00'; g.fillRect(0, 0, 5000, 2500); return [...new Uint8Array(await (await c.convertToBlob()).arrayBuffer())]; })));
await ev((f) => window.__app.dropFiles(f), [png, path.join(root, 'test/fixtures/testvideo.mp4')]);
await until(win, () => window.__app.S.project.playback.items.length === 3 && window.__app.S.project.playback.items.every((it) => it.duration > 0), 'Bild oder Video nicht gelesen');
let list = await items();
check(list[0].src === 'still:blue' && list[0].kind === 'image' && list[0].duration === 10, 'Standbild falsch in der Playlist');
check(list[1].kind === 'image' && list[1].width === 5000 && list[1].duration === 10, `eigenes Bild falsch gelesen (${JSON.stringify(list[1])})`);
check(!list[2].kind && list[2].duration < 10, 'Video falsch gelesen');
// 4. Standzeit ändern, rückgängig
const secs = win.locator('#playlist .pl-row').first().locator('.pl-secs input');
await secs.fill('2'); await secs.press('Enter');
await until(win, () => window.__app.S.project.playback.items[0].duration === 2, 'Standzeit lässt sich nicht ändern');
await ev(() => window.__app.undo());
check((await items())[0].duration === 10, 'Standzeit nicht rückgängig');
await ev(() => window.__app.redo());
check((await items())[0].duration === 2, 'Standzeit nicht wiederholt');
await win.waitForTimeout(300);
await win.screenshot({ path: path.join(outDir, 'stills-playlist.png') });
// 5. Ablauf: Bild → eigenes Bild → Video → wieder Bild
await ev(() => { document.activeElement?.blur(); window.__app.S.project.playback.items[1].duration = 2; window.__app.jumpTo(0); });
await until(out, () => window.__out.player.still?.src === 'still:blue', 'Playlist zeigt das Standbild nicht');
await until(out, () => /eigenes-bild/.test(window.__out.player.still?.src || ''), 'Playlist wechselt nicht zum eigenen Bild');
const own = await look('eigenes-bild');
check(own.r > 60 && own.b < 12, `eigenes Bild falsch am Ausgang (${JSON.stringify(own)})`);
await until(out, () => !window.__out.player.still && window.__out.video.currentTime > 0.2 && !window.__out.video.paused, 'Nach dem Bild läuft das Video nicht');
await until(out, () => window.__out.player.still?.src === 'still:blue' && window.__out.video.paused, 'Nach dem Video kommt das Bild nicht wieder');
// 6. Texte passen, auch Englisch
await ev(() => window.api.setLang('en'));
await win.waitForTimeout(300);
await win.setViewportSize({ width: 1100, height: 700 });
await win.click('#btnStills');
for (const g of ['align', 'tone', 'beamer', 'design']) {
  await win.click(`#stillsSheet [data-group=${g}]`);
  const cut = await ev(() => [...document.querySelectorAll('#stillsSheet .seg button, #stillsSheet .btn, .st-tile > span')].filter((b) => b.scrollWidth > b.clientWidth + 1).map((b) => b.textContent));
  check(!cut.length, `abgeschnitten (${g}): ${cut.join(' | ')}`);
}
await win.screenshot({ path: path.join(outDir, 'stills-fenster-en.png') });
await finish(app, errors);
