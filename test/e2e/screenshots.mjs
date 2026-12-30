// Bildschirmfotos für README.md und README.en.md erneuern (docs/screenshots, docs/screenshots/en).
// Aufruf: xvfb-run -a -s "-screen 0 3840x2400x24" node test/e2e/screenshots.mjs [ordner]
import path from 'node:path';
import fs from 'node:fs';
import { root, launchApp, skipOnboarding, calibrateDemo } from './lib/app.mjs';
const base = process.argv[2] || path.join(root, 'docs/screenshots');
const { app, win } = await launchApp();
await skipOnboarding(win);
await calibrateDemo(win);
const ev = (fn, arg) => win.evaluate(fn, arg);
// 1440 × 864 Punkte in doppelter Auflösung. Ab hier nur noch Klicks im Dokument, Mauspositionen stimmen mit Zoom nicht.
const click = (sel) => ev((q) => document.querySelector(q).click(), sel);
await win.setViewportSize({ width: 2880, height: 1728 });
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(2));
await win.waitForTimeout(500);
await ev((f) => window.__app.setVideo(f), path.join(root, 'test/fixtures/testvideo.mp4'));
await win.waitForFunction(() => window.__app.S.videoInfo?.duration > 0, null, { timeout: 15000 });
for (const lang of ['de', 'en']) {
  const dir = lang === 'de' ? base : path.join(base, lang);
  fs.mkdirSync(dir, { recursive: true });
  await ev((l) => window.api.setLang(l), lang);
  const shot = async (name) => {
    await ev(() => { document.activeElement?.blur(); document.querySelector('#toast').classList.remove('show'); });
    await win.waitForTimeout(900);
    const png = (await win.screenshot()).toString('base64');
    const webp = await ev(async (b64) => { // WebP: scharf, farbtreu und klein genug fürs Repo
      const bmp = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))]));
      const cv = Object.assign(document.createElement('canvas'), { width: bmp.width, height: bmp.height });
      cv.getContext('2d').drawImage(bmp, 0, 0);
      return cv.toDataURL('image/webp', 0.88).split(',')[1];
    }, png);
    fs.writeFileSync(path.join(dir, `${name}.webp`), Buffer.from(webp, 'base64'));
  };
  await ev(() => { window.__app.goMode('calibrate'); window.__app.selectPoint(3); });
  await shot('02-kalibriert');
  await click('[data-cal=warp]');
  await ev(() => { // ein Beispiel für ein verzogenes Gitter
    const { S, refresh } = window.__app, w = S.project.projectors[0].warp;
    w.offsets[12] = [0.04, -0.05]; w.offsets[6] = [-0.02, 0.02];
    S.activeHandle = 12;
    refresh();
  });
  await shot('09-feinkorrektur');
  await ev(() => { const { S } = window.__app; S.activeHandle = null; for (const i of [12, 6]) S.project.projectors[0].warp.offsets[i] = [0, 0]; });
  await click('[data-cal=points]');
  await ev(() => window.__app.goMode('blend'));
  await shot('04-blending');
  await ev(() => window.__app.goMode('output'));
  await shot('08b-wiedergabe');
}
await ev(() => { window.__app.S.dirty = false; });
await app.close().catch(() => {});
