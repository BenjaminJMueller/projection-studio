// Update auf echtem macOS (GitHub-macOS-Runner), mit der fertig gebauten App:
// Eine „neue Version“ (gleiche App mit Markierungsdatei, neu ad hoc signiert) liegt als ZIP + latest.json
// auf einem lokalen Server. Die alte App sucht beim Start nach Updates, lädt, prüft die Prüfsumme,
// beendet sich, wird ersetzt und startet neu.
// Aufruf: node test/e2e/mac-update.mjs <Pfad zu Projection Studio.app> [ausgabeordner]
// Schreibt ein Protokoll nach <ausgabeordner>/mac-update.md und endet mit 1, wenn etwas fehlt.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const source = path.resolve(process.argv[2]);
const outDir = process.argv[3] || path.join(root, 'test-output');
fs.mkdirSync(outDir, { recursive: true });

const log = [], fails = [];
const note = (s) => { console.log(s); log.push(`- ${s}`); };
const check = (ok, s) => { note(`${ok ? '✅' : '❌'} ${s}`); if (!ok) fails.push(s); };
const sh = (cmd, args) => { const r = spawnSync(cmd, args, { encoding: 'utf8' }); return `${r.stdout || ''}${r.stderr || ''}`.trim(); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

note(`macOS ${sh('sw_vers', ['-productVersion'])}, ${os.arch()}`);
const work = fs.mkdtempSync('/tmp/ps-update-');
const apps = path.join(work, 'Programme'), feedDir = path.join(work, 'feed'), fresh = path.join(work, 'neu');
for (const d of [apps, feedDir, fresh]) fs.mkdirSync(d);
const installed = path.join(apps, 'Projection Studio.app');
sh('ditto', [source, installed]);

// Neue Version: Markierung hinein, neu signieren, als ZIP packen (wie electron-builder: ditto -c -k --keepParent)
const newApp = path.join(fresh, 'Projection Studio.app');
sh('ditto', [source, newApp]);
const marker = 'Contents/Resources/update-marker.txt';
fs.writeFileSync(path.join(newApp, marker), 'neu\n');
sh('codesign', ['--force', '--deep', '--sign', '-', newApp]);
const zip = path.join(feedDir, 'Projection-Studio-mac.zip');
sh('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', newApp, zip]);
const sha = createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
fs.writeFileSync(path.join(feedDir, 'latest.json'), JSON.stringify({
  version: '99.0.0', notes: 'Test', files: { mac: { name: 'Projection-Studio-mac.zip', sha256: sha, size: fs.statSync(zip).size } },
}));
const probe = fs.mkdtempSync('/tmp/ps-unzip-');
const unz = spawnSync('/usr/bin/ditto', ['-x', '-k', zip, path.join(probe, 'neu')], { encoding: 'utf8' });
check(unz.status === 0, `ZIP lässt sich mit ditto entpacken${unz.status ? `: ${unz.stderr}` : ''}`);
note(`Neue Version: ${(fs.statSync(zip).size / 1e6).toFixed(0)} MB, sha256 ${sha.slice(0, 12)} …`);

let requests = [];
const server = http.createServer((req, res) => {
  requests.push(req.url);
  const f = path.join(feedDir, path.basename(req.url));
  if (!fs.existsSync(f)) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-length': fs.statSync(f).size });
  fs.createReadStream(f).pipe(res);
}).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const feed = `http://127.0.0.1:${server.address().port}/latest.json`;

// Über LaunchServices starten wie per Doppelklick; die Umgebung bestimmt Feed und automatische Antworten.
const userData = fs.mkdtempSync('/tmp/ps-update-data-');
const exeOf = (app) => path.join(app, 'Contents/MacOS', fs.readdirSync(path.join(app, 'Contents/MacOS'))[0]);
const running = () => sh('pgrep', ['-f', exeOf(installed)]).split('\n').filter(Boolean);
sh('open', ['-n', '-a', installed, '--env', `UPDATE_TEST_FEED=${feed}`, '--env', 'UPDATE_TEST_YES=1', '--args', `--user-data-dir=${userData}`]);
let firstPid = null;
for (let i = 0; i < 60 && !firstPid; i++) { firstPid = running()[0] || null; if (!firstPid) await wait(500); }
check(!!firstPid, 'Alte Version gestartet');

// Warten, bis die Markierung im installierten Bundle liegt und die App wieder läuft (Prüfung nach 8 s, Laden, Austausch)
let swapped = false, relaunched = false;
for (let i = 0; i < 240 && !(swapped && relaunched); i++) {
  await wait(500);
  swapped = fs.existsSync(path.join(installed, marker));
  relaunched = swapped && running().some((p) => p !== firstPid);
}
note(`Anfragen: ${[...new Set(requests)].join(', ')}`);
check(requests.includes('/latest.json'), 'Update-Information abgefragt');
check(requests.includes('/Projection-Studio-mac.zip'), 'Update geladen');
check(swapped, 'App im Ordner durch die neue Version ersetzt');
check(!fs.existsSync(`${installed}.alt`), 'Keine Sicherungskopie liegen geblieben');
check(relaunched, 'Neue Version wieder gestartet');
const sig = sh('codesign', ['--verify', '--deep', '--strict', installed]);
check(sig === '', `Signatur der ersetzten App gültig${sig ? `: ${sig}` : ''}`);
const settings = (() => { try { return JSON.parse(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8')); } catch { return {}; } })();
check(Number(settings.update?.lastCheck) > 0, 'Zeitpunkt der Prüfung gespeichert (nächste Prüfung frühestens in 24 h)');

for (const f of ['update.log']) {
  const t = fs.existsSync(path.join(userData, f)) ? fs.readFileSync(path.join(userData, f), 'utf8').trim() : '(fehlt)';
  note(`${f}:\n\n\`\`\`\n${t}\n\`\`\``);
}
note(`Ordner: ${fs.readdirSync(apps).join(', ')} · Prozesse: ${sh('pgrep', ['-fl', 'Projection Studio']).split('\n').join(' / ')}`);
sh('pkill', ['-f', exeOf(installed)]);
server.close();
fs.writeFileSync(path.join(outDir, 'mac-update.md'), `# Update auf macOS\n\n${log.join('\n')}\n`);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Update auf macOS\n\n${log.join('\n')}\n`);
process.exit(fails.length ? 1 : 0);
