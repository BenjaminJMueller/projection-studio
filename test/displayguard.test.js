import test from 'node:test';
import assert from 'node:assert/strict';
import { countsEvent, createDisplayGuard, relevantMetrics, sameRect } from '../src/main/displayGuard.js';
import { tr, setLang } from '../src/shared/i18n.js';

test('Dock oder Menüleiste ein-/ausblenden (nur workArea) zählt nicht als Bildschirmänderung', () => {
  assert.equal(relevantMetrics(['workArea']), false);
  assert.equal(relevantMetrics(['bounds', 'workArea']), true);
  assert.equal(relevantMetrics(['scaleFactor']), true);
  assert.equal(relevantMetrics([]), true);
  assert.equal(relevantMetrics(undefined), true);
});

test('Fenster passt schon: kein erneutes Vollbild', () => {
  assert.equal(sameRect({ x: 0, y: 0, width: 3840, height: 2160 }, { x: 0, y: 0, width: 3840, height: 2160 }), true);
  assert.equal(sameRect({ x: 0, y: 0, width: 1920, height: 1080 }, { x: 0, y: 0, width: 3840, height: 2160 }), false);
  assert.equal(sameRect(null, { x: 0, y: 0, width: 1, height: 1 }), false);
});

test('Normales Anstecken und Auflösung ändern bleibt stabil', () => {
  const g = createDisplayGuard();
  let t = 1000;
  for (const id of [1, 2]) for (let i = 0; i < 4; i++) assert.equal(g.note(id, (t += 50)), 'ok');
  assert.equal(g.isUnstable(1, t), false);
  assert.equal(g.isUnstable(2, t), false);
  assert.equal(g.calmAt(t), null);
});

test('Bildschirm, der sich ständig neu anmeldet, gilt als instabil, bis Ruhe ist', () => {
  const g = createDisplayGuard({ window: 10000, limit: 10, quiet: 6000 });
  let t = 0;
  const seen = [];
  for (let i = 0; i < 15; i++) seen.push(g.note(7, (t += 200)));
  assert.equal(seen.filter((r) => r === 'unstable').length, 1, 'nur einmal melden');
  assert.equal(seen.indexOf('unstable'), 9);
  assert.ok(seen.slice(10).every((r) => r === 'still'));
  assert.equal(g.isUnstable(7, t), true);
  assert.equal(g.isUnstable(8, t), false, 'anderer Bildschirm nicht betroffen');
  assert.equal(g.calmAt(t), t + 6000);
  assert.equal(g.isUnstable(7, t + 5999), true);
  assert.equal(g.isUnstable(7, t + 6000), false);
  // danach zählt es von vorn: ein einzelnes Ereignis macht ihn nicht gleich wieder instabil
  assert.equal(g.note(7, t + 7000), 'ok');
});

test('Wechselnde Kennungen beim Neuanmelden: alle zusammen gezählt', () => {
  const g = createDisplayGuard({ window: 10000, limit: 10, quiet: 6000 });
  let t = 0, hit = false;
  for (let i = 0; i < 20; i++) hit = g.note(100 + i, (t += 100)) === 'unstable' || hit;
  assert.ok(hit);
  assert.equal(g.isUnstable(999, t), true);
  assert.equal(g.isUnstable(999, t + 6000), false);
});

test('Ereignisse außerhalb des Zeitfensters zählen nicht', () => {
  const g = createDisplayGuard({ window: 10000, limit: 10, quiet: 6000 });
  for (let i = 0; i < 30; i++) assert.equal(g.note(3, i * 2000), 'ok');
});

test('Hinweistexte sind kurz und übersetzt', () => {
  setLang('en');
  assert.equal(tr('Signal instabil, Ausgabe angehalten'), 'Signal unstable, output paused');
  assert.equal(tr('Auf 30 Hz stellen, dann erneut versuchen.'), 'Set to 30 Hz, then try again.');
  assert.equal(tr('Kabel und Controller prüfen, dann erneut versuchen.'), 'Check cable and controller, then try again.');
  assert.equal(tr('Erneut versuchen'), 'Try again');
  assert.equal(tr('Signal instabil. Auf 30 Hz stellen und gleich erneut versuchen.'), 'Signal unstable. Set to 30 Hz and try again in a moment.');
  setLang('de');
});

test('Ohne offenen Ausgang zählt nichts (macOS meldet auch ohne Projektor oft Änderungen)', () => {
  const now = 100000;
  for (const kind of ['added', 'removed', 'metrics']) assert.equal(countsEvent({ kind, id: 1, outputIds: [], lastOutputAt: 0, now }), false);
  // Änderungen am Hauptbildschirm zählen nicht, wenn der Ausgang auf einem anderen Bildschirm liegt
  assert.equal(countsEvent({ kind: 'metrics', id: 1, outputIds: [2], now }), false);
  assert.equal(countsEvent({ kind: 'metrics', id: 2, outputIds: [2], now }), true);
  // An- und Abmelden zählt, solange ein Ausgang offen ist oder gerade erst geschlossen wurde
  assert.equal(countsEvent({ kind: 'added', id: 3, outputIds: [2], now }), true);
  assert.equal(countsEvent({ kind: 'added', id: 3, outputIds: [], lastOutputAt: now - 2000, now }), true);
  assert.equal(countsEvent({ kind: 'added', id: 3, outputIds: [], lastOutputAt: now - 20000, now }), false);
});

test('Gelegentliche Neuanmeldungen (z. B. bei 30 Hz) lösen keine Warnung aus', () => {
  const g = createDisplayGuard();
  let t = 0;
  for (let i = 0; i < 12; i++) assert.equal(g.note(5, (t += 800)), 'ok');
});

test('Warnung „Signal instabil“ abschaltbar: Texte auf Englisch vorhanden', () => {
  setLang('en');
  assert.equal(tr('Signal überwachen'), 'Monitor signal');
  assert.equal(tr('Nicht mehr warnen'), 'Don’t warn again');
  setLang('de');
});
