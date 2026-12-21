// Handy als Kamera: Projection Studio zeigt den QR-Code, ein zweiter Browser (Chromium mit Testkamera)
// spielt das Handy, öffnet die Seite und schickt sein Bild per WebRTC. Geprüft wird, dass die Kamera-
// kalibrierung das Bild bekommt, Einstellungen über den Datenkanal gehen und das Handy sich nach dem
// Schließen und erneuten Öffnen des Assistenten selbst wieder verbindet (gleiche Adresse).
// Aufruf: xvfb-run -a node test/e2e/phone-camera.mjs [ausgabeordner]
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { _electron: electron } = require('playwright');
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const outDir = process.argv[2] || path.join(root, 'test-output');
fs.mkdirSync(outDir, { recursive: true });

const errors = [];
const userData = fs.mkdtempSync('/tmp/kalib-phone-');
const app = await electron.launch({
  executablePath: process.env.APP_EXEC || require(path.join(root, 'node_modules/electron')),
  args: [...(process.env.APP_EXEC ? [] : [root]), '--no-sandbox', `--user-data-dir=${userData}`],
  cwd: root,
});
const win = await app.firstWindow();
win.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
await win.setViewportSize({ width: 1600, height: 960 }).catch(() => {});
await win.waitForFunction(() => window.__app?.ready, null, { timeout: 30000 });
await win.evaluate(() => document.getElementById('onboarding')?.classList.add('hidden'));

async function choosePhone() {
  await win.evaluate(() => window.__app.camcal.open('P1'));
  await win.waitForSelector('#camSheet select');
  await win.evaluate(() => {
    const sel = document.querySelector('#camSheet select');
    sel.value = 'phone-wlan';
    sel.dispatchEvent(new Event('change'));
  });
}

let phone = null;
try {
  await choosePhone();
  await win.waitForSelector('#camSheet .tune-qr code', { timeout: 15000 });
  const url = await win.textContent('#camSheet .tune-qr code');
  if (!/^https:\/\/[\d.]+:\d+\/m\/[\w-]+\/cam$/.test(url)) errors.push(`error: Adresse ${url}`);
  await win.screenshot({ path: path.join(outDir, 'phone-01-qr.png') });

  // das „Handy“ ist ein zweites Electron mit Testkamera (gleiches Chromium wie die App, kein Download nötig)
  const browser = await electron.launch({
    executablePath: require(path.join(root, 'node_modules/electron')),
    args: [path.join(root, 'test/e2e/fake-phone/main.cjs'), '--no-sandbox', `--user-data-dir=${fs.mkdtempSync('/tmp/kalib-handy-')}`],
    env: { ...process.env, PHONE_URL: url },
  });
  phone = await browser.firstWindow();
  phone.on('pageerror', (e) => errors.push(`phone: ${e.message}`));
  await phone.waitForSelector('#go', { timeout: 8000 }).catch(async (e) => { console.error(phone.url(), (await phone.content()).slice(0, 400)); throw e; });
  await phone.click('#go');
  await win.waitForFunction(() => window.__app.camcal.state.cam?.remote && window.__app.camcal.state.cam.width > 0, null, { timeout: 20000 })
    .catch(() => errors.push('error: kein Bild vom Handy'));
  const got = await win.evaluate(async () => {
    const { cam } = window.__app.camcal.state;
    if (!cam) return null;
    const f = await cam.frame(true);
    const settings = await cam.lock(); // geht über den Datenkanal, darf nicht hängen
    // Messbilder kommen als Einzelbild in voller Qualität vom Handy, nicht aus dem Videostrom
    let stills = 0;
    const orig = cam.remote.still;
    cam.remote.still = (n) => { stills++; return orig(n); };
    const t0 = performance.now();
    const img = await cam.grab(2);
    const grabMs = Math.round(performance.now() - t0);
    let gsum = 0; for (let i = 0; i < img.length; i += 97) gsum += img[i];
    let sum = 0; for (let i = 0; i < f.data.length; i += 97) sum += f.data[i];
    return { w: cam.width, h: cam.height, small: [f.w, f.h], bright: sum, label: cam.label, alive: cam.alive(), settings, stills, grabLen: img.length, grabBright: gsum, grabMs };
  });
  if (!got || !got.w || !got.alive || !got.bright || got.stills !== 1 || got.grabLen !== got.w * got.h || !got.grabBright) errors.push(`error: Handybild ${JSON.stringify(got)}`);
  await phone.waitForSelector('.top.ok', { timeout: 5000 }).catch(() => errors.push('error: Handy zeigt nicht „Verbunden“'));
  await win.waitForTimeout(500);
  await win.screenshot({ path: path.join(outDir, 'phone-02-verbunden.png') });
  await phone.screenshot({ path: path.join(outDir, 'phone-03-handy.png') });

  // Assistent schließen: Handy wartet; wieder öffnen: verbindet sich selbst (gleiche Adresse)
  await win.evaluate(() => window.__app.camcal.close());
  await phone.waitForSelector('.top.wait', { timeout: 10000 }).catch(() => errors.push('error: Handy merkt das Schließen nicht'));
  await choosePhone();
  const again = await win.waitForFunction(() => window.__app.camcal.state.cam?.alive(), null, { timeout: 20000 }).then(() => true, () => false);
  if (!again) errors.push('error: Handy verbindet sich nicht selbst neu');
  const url2 = await win.evaluate(() => document.querySelector('#camSheet .tune-qr code')?.textContent || '');
  if (url2 && url2 !== url) errors.push(`error: Adresse hat sich geändert ${url2}`);
  // Zurück zur angesteckten Kamera: Handy-Verbindung endet
  await win.evaluate(() => window.__app.camcal.close());
  await browser.close();
  console.log(JSON.stringify({ url, got, again }));
} finally {
  await app.close();
}
if (errors.length) { console.error(errors.join('\n')); process.exit(1); }
console.log('Handy als Kamera: ok');
