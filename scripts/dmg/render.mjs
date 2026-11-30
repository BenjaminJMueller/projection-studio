// Hintergrundbild für das DMG-Fenster rendern (1× und 2×) nach build/.
//   node scripts/dmg/render.mjs             -> Grundbild aus background.html neu erzeugen
//   node scripts/dmg/render.mjs 1.0.45      -> Versionsnummer in das vorhandene Grundbild schreiben (im Build)
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const version = process.argv[2];
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});

// Grundbild (2×) einmal lesen, bevor es überschrieben wird
const base = version && `data:image/png;base64,${fs.readFileSync(path.join(root, 'build', 'background@2x.png')).toString('base64')}`;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
for (const [scale, name] of [[1, 'background.png'], [2, 'background@2x.png']]) {
  const page = await browser.newPage({ viewport: { width: 640, height: 520 }, deviceScaleFactor: scale });
  if (version) {
    await page.setContent(`<!doctype html><meta charset="utf-8"><style>
      html,body{margin:0;width:640px;height:520px;overflow:hidden;background:url(${base}) 0 0/640px 520px no-repeat}
      .v{position:absolute;left:0;right:0;top:78px;text-align:center;font:500 12px/1 -apple-system,"SF Pro Text","Helvetica Neue",Arial,sans-serif;color:#6e6e73;letter-spacing:.01em}
    </style><div class="v">Version ${esc(version)}</div>`);
  } else {
    await page.goto('file://' + path.join(root, 'scripts/dmg/background.html'));
  }
  await page.screenshot({ path: path.join(root, 'build', name) });
  await page.close();
}
await browser.close();
