import test from 'node:test';
import assert from 'node:assert/strict';
import { isNewer, pickFile, autoCheckDue, AUTO_CHECK_MS, macInstallBlocker, manualDownloadUrl, releasePageUrl } from '../src/shared/version.js';

test('Versionsvergleich', () => {
  assert.ok(isNewer('1.0.12', '1.0.9'));
  assert.ok(isNewer('v1.1.0', '1.0.99'));
  assert.ok(!isNewer('1.0.9', '1.0.9'));
  assert.ok(!isNewer('1.0.8', '1.0.9'));
  assert.ok(isNewer('2.0.0', '1.9.9-beta'));
});

test('Update-Datei wird nur mit gültigem Namen und Prüfsumme angenommen', () => {
  const sha = 'a'.repeat(64);
  assert.deepEqual(pickFile({ files: { mac: { name: 'Projection-Studio-mac.zip', sha256: sha } } }, 'mac'), { name: 'Projection-Studio-mac.zip', sha256: sha });
  assert.equal(pickFile({ files: { mac: { name: '../evil.zip', sha256: sha } } }, 'mac'), null);
  assert.equal(pickFile({ files: { mac: { name: 'x.zip', sha256: 'kurz' } } }, 'mac'), null);
  assert.equal(pickFile({ files: {} }, 'win'), null);
});

test('Automatische Prüfung höchstens einmal pro Tag', () => {
  const now = Date.UTC(2026, 10, 30, 12);
  assert.ok(autoCheckDue(undefined, now), 'noch nie geprüft');
  assert.ok(!autoCheckDue(now - 3600e3, now), 'vor einer Stunde');
  assert.ok(autoCheckDue(now - AUTO_CHECK_MS - 1, now), 'vor mehr als 24 h');
  assert.ok(autoCheckDue(now + 3600e3, now), 'Uhr zurückgestellt: Zeitpunkt in der Zukunft zählt nicht');
});

test('Mac-App nur an beschreibbarem, festem Ort ersetzen', () => {
  assert.equal(macInstallBlocker('/Applications/Projection Studio.app', true), null);
  assert.equal(macInstallBlocker('/private/var/folders/x/T/AppTranslocation/ABC/d/Projection Studio.app', true), 'translocated');
  assert.equal(macInstallBlocker('/Volumes/Projection Studio 1.0.45/Projection Studio.app', false), 'volume');
  assert.equal(macInstallBlocker('/Applications/Projection Studio.app', false), 'readonly');
  assert.equal(macInstallBlocker(null, true), 'nobundle');
});

test('Download-Adressen aus der Update-Adresse', () => {
  const feed = 'https://github.com/BenjaminJMueller/projection-studio/releases/latest/download/latest.json';
  assert.equal(manualDownloadUrl(feed, 'mac'), 'https://github.com/BenjaminJMueller/projection-studio/releases/latest');
  assert.equal(manualDownloadUrl(feed, 'win'), 'https://github.com/BenjaminJMueller/projection-studio/releases/latest/download/Projection-Studio-Setup.exe');
  assert.equal(manualDownloadUrl(feed, 'win', true), 'https://github.com/BenjaminJMueller/projection-studio/releases/latest/download/Projection-Studio-Portable.exe');
  assert.equal(releasePageUrl(feed), 'https://github.com/BenjaminJMueller/projection-studio/releases/latest');
});

import fs from 'node:fs';
test('Update-Adresse und Release liefern dieselben Dateinamen', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.match(pkg.updateFeed, /^https:\/\/github\.com\/.+\/releases\/latest\/download\/latest\.json$/);
  assert.equal(pkg.build.mac.artifactName.replace('${ext}', 'zip'), 'Projection-Studio-mac.zip');
  assert.ok(pkg.build.mac.target.some((t) => t.target === 'zip'), 'macOS-ZIP wird gebaut (Update-Datei)');
  assert.equal(pkg.build.nsis.artifactName.replace('${ext}', 'exe'), 'Projection-Studio-Setup.exe');
  assert.match(pkg.build.dmg.title, /\$\{version\}/, 'Versionsnummer im DMG-Volume');
  assert.match(pkg.build.dmg.artifactName, /\$\{version\}/, 'Versionsnummer im DMG-Dateinamen');
  const wf = fs.readFileSync(new URL('../.github/workflows/build.yml', import.meta.url), 'utf8');
  assert.match(wf, /mac: f\("Projection-Studio-mac\.zip"\)/);
  assert.match(wf, /win: f\("Projection-Studio-Setup\.exe"\)/);
});

test('Update-Fortschritt: Geschwindigkeit, Restzeit und Text', async () => {
  const { rateStep, etaSeconds, etaText, rateText, progressDetail } = await import('../src/shared/version.js');
  assert.equal(rateStep(0, 5e6, 500), 10e6, 'erste Messung zählt voll');
  const r = rateStep(10e6, 0, 500);
  assert.ok(r > 8e6 && r < 10e6, 'kurzer Aussetzer drückt die Geschwindigkeit nur wenig');
  assert.equal(rateStep(4e6, 1, 0), 4e6, 'keine Zeit vergangen: unverändert');
  assert.equal(etaSeconds(50e6, 200e6, 10e6), 15);
  assert.equal(etaSeconds(50e6, 0, 10e6), null, 'ohne Gesamtgröße keine Restzeit');
  assert.equal(etaSeconds(50e6, 200e6, 0), null, 'ohne Geschwindigkeit keine Restzeit');
  assert.equal(etaText(1), 'noch 5 s');
  assert.equal(etaText(12), 'noch 15 s');
  assert.equal(etaText(61), 'noch 2 min');
  assert.equal(etaText(4000), 'noch über 1 h');
  assert.equal(rateText(12.4e6), '12 MB/s');
  assert.equal(rateText(480e3), '480 KB/s');
  assert.equal(rateText(0), '');
  assert.equal(progressDetail({ done: 84e6, total: 210e6, rate: 12e6 }), '84 von 210 MB · 12 MB/s · noch 15 s');
  assert.equal(progressDetail({ done: 84e6, total: 210e6 }), '84 von 210 MB');
  assert.equal(progressDetail({ done: 3e6 }), '3 MB');
});
