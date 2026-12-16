// Projektdatei per Doppelklick: Start mit .psproj im Argument, zweiter Start reicht seine Datei
// (auch eine alte .json) an die laufende App weiter. Aufruf: xvfb-run -a node test/e2e/open-file.mjs
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const root = new URL('../..', import.meta.url).pathname.replace(/\/$/, '');
const require = createRequire(root + '/package.json');
const { _electron: electron } = require('playwright');
const exe = require(root + '/node_modules/electron');
const dir = fs.mkdtempSync('/tmp/ps-open-');
const userData = path.join(dir, 'data');

// 1. Projekt erzeugen (Demo mit verändertem Projektornamen), als .psproj und als altes .kalib.json ablegen
let app = await electron.launch({ executablePath: exe, args: [root, '--no-sandbox', `--user-data-dir=${userData}`], cwd: root });
let win = await app.firstWindow();
await win.waitForFunction(() => window.__app?.ready, null, { timeout: 30000 });
await win.evaluate(() => window.__app.closeOnboarding(false));
await win.waitForFunction(() => window.__app.S.model, null, { timeout: 30000 });
const project = await win.evaluate(() => JSON.parse(JSON.stringify(window.__app.S.project)));
await app.close();
const neu = path.join(dir, 'Gewölbe.psproj'), alt = path.join(dir, 'Alt.kalib.json');
fs.writeFileSync(neu, JSON.stringify({ app: 'projection-studio', ...project, projectors: project.projectors.map((p, i) => (i ? p : { ...p, name: 'Neu' })) }));
fs.writeFileSync(alt, JSON.stringify({ app: 'projection-studio', ...project, projectors: project.projectors.map((p, i) => (i ? p : { ...p, name: 'Alt' })) }));

// 2. Start mit der Datei im Argument (so startet Windows die App bei Doppelklick)
app = await electron.launch({ executablePath: exe, args: [root, '--no-sandbox', `--user-data-dir=${userData}`, neu], cwd: root });
win = await app.firstWindow();
await win.waitForFunction(() => window.__app?.ready, null, { timeout: 30000 });
const first = await win.evaluate(() => ({ path: window.__app.S.projectPath, name: window.__app.S.project.projectors[0].name, dirty: window.__app.S.dirty }));
if (first.path !== neu || first.name !== 'Neu') throw new Error(`Start mit Datei: ${JSON.stringify(first)}`);

// 3. Zweiter Start mit alter .json: beendet sich sofort, die laufende App öffnet die Datei
await win.evaluate(() => { window.__app.S.dirty = false; });
const t0 = Date.now();
const second = spawnSync(exe, [root, '--no-sandbox', `--user-data-dir=${userData}`, alt], { timeout: 20000 });
if (second.status !== 0) throw new Error(`Zweite Instanz lief weiter oder brach ab (Status ${second.status}, ${second.signal})`);
await win.waitForFunction((f) => window.__app.S.projectPath === f, alt, { timeout: 10000 });
const name = await win.evaluate(() => window.__app.S.project.projectors[0].name);
if (name !== 'Alt') throw new Error(`Alte .json nicht übernommen: ${name}`);
console.log(`ok: .psproj beim Start geöffnet, alte .json über zweiten Start (${Date.now() - t0} ms)`);
await app.close();
