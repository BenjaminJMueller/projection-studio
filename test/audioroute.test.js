import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultRoute, resolveRoute, speakerAt, SOURCE_CHANNELS, defaultAudio } from '../src/renderer/audio.js';
import { migrateProject, newProject } from '../src/shared/project.js';

test('Auto-Zuordnung: Kanal k auf Lautsprecher k, bei weniger Kanälen reihum', () => {
  // 13-Kanal-Video (Testvideo): 1:1
  assert.deepEqual(Array.from({ length: 13 }, (_, k) => resolveRoute('auto', k, 13)), [...Array(13).keys()]);
  // Stereo: abwechselnd L/R wie bisher
  assert.deepEqual(Array.from({ length: 6 }, (_, k) => defaultRoute(k, 2)), [0, 1, 0, 1, 0, 1]);
  // 6 Kanäle auf 8 Lautsprecher
  assert.deepEqual(Array.from({ length: 8 }, (_, k) => defaultRoute(k, 6)), [0, 1, 2, 3, 4, 5, 0, 1]);
  assert.equal(resolveRoute('off', 3, 13), 'off');
  assert.equal(resolveRoute('sum', 3, 13), 'sum');
  assert.equal(resolveRoute(12, 0, 2), 12);
  assert.equal(resolveRoute(99, 0, 2), SOURCE_CHANNELS - 1);
  assert.ok(SOURCE_CHANNELS >= 16);
  assert.equal(speakerAt(defaultAudio(), 5).route, 'auto');
});

test('Alte Projekte: gespeicherte L/R-Standardzuordnung wird zu Auto, eigene Wahl bleibt', () => {
  const p = newProject();
  p.audio.speakers = 13;
  p.audio.channels = [
    { route: 0, gain: 0, mute: false }, { route: 1, gain: -3, mute: false },
    { route: 0, gain: 0, mute: false }, { route: 5, gain: 0, mute: true }, { route: 'sum', gain: 0, mute: false }, { route: 'off', gain: 0, mute: false },
  ];
  const m = migrateProject(JSON.parse(JSON.stringify(p)));
  assert.deepEqual(m.audio.channels.map((c) => c.route), ['auto', 'auto', 'auto', 5, 'sum', 'off']);
  assert.equal(m.audio.channels[1].gain, -3);
  assert.equal(m.audio.channels[3].mute, true);
  // zweimal migrieren ändert nichts mehr
  assert.deepEqual(migrateProject(JSON.parse(JSON.stringify(m))).audio.channels, m.audio.channels);
  // ohne Ton-Einträge bleibt es leer
  const q = newProject(); delete q.audio;
  assert.deepEqual(migrateProject(q).audio.channels, []);
});
