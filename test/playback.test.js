import test from 'node:test';
import assert from 'node:assert/strict';
import { fileUrl, targetTime, syncCorrection, playState } from '../src/shared/playback.js';

test('fileUrl: macOS, Windows, Sonderzeichen', () => {
  assert.equal(fileUrl('/Users/benny/Videos/Decke 1.mp4'), 'file:///Users/benny/Videos/Decke%201.mp4');
  assert.equal(fileUrl('C:\\Videos\\Gewölbe#2.mp4'), 'file:///C:/Videos/Gew%C3%B6lbe%232.mp4');
  assert.equal(fileUrl('file:///x.mp4'), 'file:///x.mp4');
});

test('targetTime: Schleife, Ende, Pause', () => {
  const play = { playing: true, startedAt: 0, loop: true };
  assert.equal(targetTime(play, 10, 25000), 5);
  assert.equal(targetTime({ ...play, loop: false }, 10, 25000), 10);
  assert.equal(targetTime({ playing: false, pausedAt: 3.5, loop: true }, 10, 99999), 3.5);
});

test('syncCorrection: springt bei großem Versatz, regelt kleinen über die Rate', () => {
  assert.deepEqual(syncCorrection(1, 5, 10, true), { seek: 5, rate: 1 });
  const c = syncCorrection(5, 5.05, 10, true);
  assert.equal(c.seek, null);
  assert.ok(c.rate > 1 && c.rate <= 1.05);
  // Schleifengrenze: 9.95 -> 0.02 ist nur 0.07 s Versatz, kein Sprung
  assert.equal(syncCorrection(9.95, 0.02, 10, true).seek, null);
  assert.equal(syncCorrection(5, 5.001, 10, true).rate, 1);
});

test('playState: Pause hält Position, Play setzt dort fort', () => {
  let s = playState({ loop: true }, 'play', 10, 1000);
  assert.equal(targetTime(s, 10, 3000), 2);
  s = playState(s, 'pause', 10, 3000);
  assert.equal(targetTime(s, 10, 50000), 2);
  s = playState(s, 'play', 10, 50000);
  assert.equal(targetTime(s, 10, 51000), 3);
  s = playState(s, 'restart', 10, 52000);
  assert.equal(targetTime(s, 10, 52500), 0.5);
});

test('Playlist: Position auf Einträge abbilden, alte Projekte lesen', async () => {
  const { playlistOf, totalDuration, locate, startOf } = await import('../src/shared/playback.js');
  assert.deepEqual(playlistOf({ src: '/v/a.mp4' }), [{ src: '/v/a.mp4', name: 'a.mp4' }]);
  const items = [{ src: 'a', duration: 10 }, { src: 'x', error: true }, { src: 'b', duration: 5 }, { src: 'c' }];
  assert.equal(totalDuration(items), 15);
  assert.deepEqual(locate(items, 3), { index: 0, local: 3, start: 0 });
  assert.deepEqual(locate(items, 12), { index: 2, local: 2, start: 10 });
  assert.deepEqual(locate(items, 15), { index: 2, local: 5, start: 10 });
  assert.equal(startOf(items, 2), 10);
});

import { newProject, migrateProject } from '../src/shared/project.js';
test('Abbildung: neue Projekte Modell-UV, bestehende behalten ihre Wahl und Kalibrierung', () => {
  assert.equal(newProject().playback.mapping, 'uv');
  assert.equal(migrateProject(JSON.parse(JSON.stringify(newProject()))).playback.mapping, 'uv');
  // gespeichertes Projekt mit Draufsicht bleibt bei Draufsicht
  const saved = newProject();
  saved.playback.mapping = 'top';
  saved.projectors[0].solution = { pos: [1, 2, 3], rot: [0, 0, 0], fov: 50 };
  saved.projectors[0].points = [{ id: 1, world: [0, 1, 2], image: [10, 20] }];
  const m = migrateProject(JSON.parse(JSON.stringify(saved)));
  assert.equal(m.playback.mapping, 'top');
  assert.deepEqual(m.projectors[0].solution, saved.projectors[0].solution);
  assert.deepEqual(m.projectors[0].points, saved.projectors[0].points);
  // ganz alte Projekte ohne Abbildung liefen mit Draufsicht
  const old = newProject();
  delete old.playback.mapping;
  assert.equal(migrateProject(old).playback.mapping, 'top');
  assert.equal(migrateProject({ ...newProject(), playback: undefined }).playback.mapping, 'top');
});

test('clockAt: einzelnes Video der Liste in Endlosschleife', async () => {
  const { clockAt, playState, seekState } = await import('../src/shared/playback.js');
  const items = [{ src: 'a', duration: 10 }, { src: 'b', duration: 5, loop: true }, { src: 'c', duration: 20 }];
  // von vorn gestartet: a läuft, dann b, b wiederholt sich statt c zu spielen
  const play = { playing: true, startedAt: 0, pausedAt: 0, loop: true };
  assert.partialDeepStrictEqual(clockAt(items, play, 3000), { t: 3, index: 0, local: 3, start: 0, looping: false, from: null, mix: 1 });
  assert.equal(clockAt(items, play, 12000).index, 1);
  assert.equal(clockAt(items, play, 12000).looping, true);
  let c = clockAt(items, play, 17000);
  assert.equal(c.index, 1); assert.ok(Math.abs(c.local - 2) < 1e-9); assert.ok(Math.abs(c.t - 12) < 1e-9);
  c = clockAt(items, play, 1000000);
  assert.equal(c.index, 1);
  // Pause mitten in der Schleife hält die Position, Play setzt dort fort
  let s = playState(play, 'pause', 35, 17000, clockAt(items, play, 17000).t);
  assert.ok(Math.abs(clockAt(items, s, 99999).local - 2) < 1e-9);
  s = playState(s, 'play', 35, 50000, clockAt(items, s, 50000).t);
  assert.equal(clockAt(items, s, 54000).index, 1);
  assert.ok(Math.abs(clockAt(items, s, 54000).local - 1) < 1e-9);
  // „Nächstes Video“ (Sprung auf c) beendet die Schleife; danach Liste wiederholen bis zurück zu b
  s = seekState(s, 15, 60000);
  assert.equal(clockAt(items, s, 65000).index, 2);
  assert.equal(clockAt(items, s, 82000).index, 0); // 15 + 22 = 37 -> nach c wieder a
  assert.equal(clockAt(items, s, 92000).index, 1);
  assert.equal(clockAt(items, s, 200000).index, 1); // bleibt in b
  // ohne Liste wiederholen: nach c Schluss, b nicht mehr erreicht
  const noLoop = { ...s, loop: false };
  assert.deepEqual([clockAt(items, noLoop, 200000).index, clockAt(items, noLoop, 200000).local], [2, 20]);
  // ohne Schleifen-Eintrag unverändert wie bisher
  const plain = items.map(({ loop, ...it }) => it);
  assert.equal(clockAt(plain, play, 17000).index, 2);
  // einzelnes Video: nur der Schalter „Schleife“ zählt
  assert.equal(clockAt([{ src: 'a', duration: 10, loop: true }], { ...play, loop: false }, 25000).t, 10);
  assert.equal(clockAt([{ src: 'a', duration: 10 }], play, 25000).t, 5);
});

import { clockAt, fadeOf, totalDuration, startOf, locate, seekState, fadeTo, keepFade, blackLevel, toggleBlack, fadeWeights } from '../src/shared/playback.js';
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} != ${b}`);
const abc = () => [{ src: 'a', duration: 10 }, { src: 'x', error: true }, { src: 'b', duration: 6 }, { src: 'c', duration: 8 }];

test('Übergang: alte Projekte schneiden hart, Dauer begrenzt', () => {
  const old = newProject();
  for (const k of ['transition', 'fadeS', 'master']) delete old.playback[k];
  const pb = migrateProject(JSON.parse(JSON.stringify(old))).playback;
  assert.equal(pb.transition, 'cut'); assert.equal(fadeOf(pb), 0); assert.equal(pb.master, 1);
  assert.equal(fadeOf({ transition: 'fade', fadeS: 2 }), 2);
  // höchstens die halbe Länge; gleiche Datei und Endlosschleife ohne Übergang
  assert.equal(totalDuration([{ src: 'a', duration: 10 }, { src: 'b', duration: 2 }], 5), 11);
  assert.equal(totalDuration([{ src: 'a', duration: 10 }, { src: 'a', duration: 10 }], 2), 20);
  assert.equal(totalDuration([{ src: 'a', duration: 10, loop: true }, { src: 'b', duration: 10 }], 2), 20);
});

test('Übergang: Einträge überlappen sich, beide laufen weiter', () => {
  const items = abc();
  assert.equal(totalDuration(items, 2), 20);
  assert.equal(totalDuration(items, 2, true), 18);
  assert.equal(startOf(items, 2, 2), 8);
  assert.deepEqual(locate(items, 7.9, 2), { index: 0, local: 7.9, start: 0 });
  assert.deepEqual(locate(items, 9, 2), { index: 2, local: 1, start: 8 });
  const play = { playing: true, startedAt: 0, pausedAt: 0, loop: true };
  let c = clockAt(items, play, 7500, 2);
  assert.equal(c.from, null); near(c.left, 0.5);
  c = clockAt(items, play, 9000, 2);
  assert.equal(c.index, 2); near(c.mix, 0.5); assert.equal(c.from.index, 0); near(c.from.local, 9);
  assert.equal(clockAt(items, play, 10100, 2).from, null);
  // Listenanfang: beim Start keiner, nach dem Umlauf vom letzten Video
  assert.equal(clockAt(items, play, 500, 2).from, null);
  c = clockAt(items, play, 18500, 2);
  assert.equal(c.index, 0); near(c.mix, 0.25); assert.equal(c.from.index, 3); near(c.from.local, 6.5);
  // ohne Wiederholen bleibt das letzte Bild stehen
  c = clockAt(items, { ...play, loop: false }, 99000, 2);
  assert.equal(c.index, 3); assert.equal(c.local, 8); assert.equal(c.from, null);
});

test('Übergang von Hand: Sprung blendet, Pause hält ihn an, Zeitleiste schneidet', () => {
  const items = abc();
  const play = { playing: true, startedAt: 0, pausedAt: 0, loop: true };
  // Sprung auf den Anfang von c ohne fadeTo: kein Rest vom Ende von b
  assert.equal(clockAt(items, seekState(play, startOf(items, 3, 2), 3000), 3100, 2).from, null);
  let s = fadeTo(play, clockAt(items, play, 3000, 2), startOf(items, 3, 2), 3000);
  let c = clockAt(items, s, 4000, 2);
  assert.equal(c.index, 3); near(c.mix, 0.5); near(c.local, 1); assert.equal(c.from.index, 0); near(c.from.local, 4);
  s = keepFade(playState(s, 'pause', 20, 4000, c.t), c);
  c = clockAt(items, s, 90000, 2);
  near(c.mix, 0.5); near(c.from.local, 4);
  s = keepFade(playState(s, 'play', 20, 90000, c.t), c);
  c = clockAt(items, s, 90500, 2);
  near(c.mix, 0.75); near(c.from.local, 4.5);
  assert.equal(clockAt(items, s, 91100, 2).from, null);
  assert.equal(seekState(s, 5).from, undefined);
});

test('Übergang nach dem Listenende lässt sich anhalten', () => {
  const items = abc();
  const play = { playing: true, startedAt: 0, pausedAt: 0, loop: true };
  let c = clockAt(items, play, 18500, 2);
  const s = keepFade(playState(play, 'pause', 18, 18500, c.t), c);
  c = clockAt(items, s, 50000, 2);
  near(c.mix, 0.25); assert.equal(c.from.index, 3); near(c.from.local, 6.5);
});

test('Schwarz: weich ab und auf, Umkehr mitten in der Blende ohne Sprung', () => {
  assert.equal(blackLevel(null), 1);
  let b = toggleBlack(null, 2, 1000);
  near(blackLevel(b, 1000), 1); near(blackLevel(b, 2000), 0.5); assert.equal(blackLevel(b, 9000), 0);
  b = toggleBlack(b, 2, 2000);
  assert.equal(b.on, false); near(blackLevel(b, 2000), 0.5); near(blackLevel(b, 3000), 0.75); assert.equal(blackLevel(b, 5000), 1);
  assert.equal(blackLevel(toggleBlack(null, 0, 1000), 1000), 0);
  assert.deepEqual(fadeWeights('black', 0.5), [0, 0]); assert.deepEqual(fadeWeights('fade', 0.25), [0.75, 0.25]);
});
