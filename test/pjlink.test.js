import test from 'node:test';
import assert from 'node:assert/strict';
import { pjlinkRun, parseAddress, parseErrors, parseLamp, authPrefix } from '../src/main/pjlink.js';
import { reached } from '../src/renderer/power.js';
import { migrateProject, newProject } from '../src/shared/project.js';
import { fakeProjector } from './lib/fake-pjlink.mjs';

test('Adresse, Fehler und Lampe lesen', () => {
  assert.deepEqual(parseAddress(' 192.168.0.21 '), { host: '192.168.0.21', port: 4352 });
  assert.deepEqual(parseAddress('beamer-1.local:5000'), { host: 'beamer-1.local', port: 5000 });
  for (const bad of ['', 'a b', '1.2.3.4:99999', 'http://x', null]) assert.equal(parseAddress(bad), null);
  assert.deepEqual(parseErrors('000120'), [{ part: 'cover', level: 1 }, { part: 'filter', level: 2 }]);
  assert.deepEqual(parseErrors('ERR3'), []);
  assert.equal(parseLamp('1234 1'), 1234);
  assert.equal(parseLamp('ERR1'), null);
});

test('Anmeldung nach PJLink: MD5 aus Zufallszahl und Passwort', () => {
  // Beispiel aus der PJLink-Spezifikation
  assert.equal(authPrefix('PJLINK 1 498e4a67', 'JBMIAProjectorLink'), '5d8409bc1c3fa39749434aa3a5c38682');
  assert.equal(authPrefix('PJLINK 0', 'egal'), '');
  assert.throws(() => authPrefix('PJLINK 1 498e4a67', ''), { code: 'password' });
  assert.throws(() => authPrefix('SSH-2.0', ''), { code: 'protocol' });
});

test('Zustand lesen, einschalten, dunkel schalten, ausschalten', async () => {
  const p = await fakeProjector({ lamp: 812, errors: '000010' });
  try {
    assert.deepEqual(await pjlinkRun(p.address), { power: 'off', mute: false, errors: [{ part: 'filter', level: 1 }], lamp: 812 });
    const on = await pjlinkRun(p.address, { power: true });
    assert.equal(on.sent, 'OK');
    assert.equal(on.power, 'warming');
    p.state.power = 1;
    assert.equal((await pjlinkRun(p.address, { mute: true })).mute, true);
    assert.ok(p.log.includes('AVMT 31'));
    assert.equal((await pjlinkRun(p.address, { mute: false })).mute, false);
    assert.equal((await pjlinkRun(p.address, { power: false })).power, 'cooling');
    // beim Abkühlen nimmt der Projektor nichts an
    assert.equal((await pjlinkRun(p.address, { power: true })).sent, 'ERR3');
  } finally { p.close(); }
});

test('Passwort richtig, falsch, fehlend', async () => {
  const p = await fakeProjector({ password: 'geheim' });
  try {
    assert.equal((await pjlinkRun(p.address, {}, 'geheim')).power, 'off');
    assert.deepEqual(await pjlinkRun(p.address, {}, 'falsch'), { error: 'password' });
    assert.deepEqual(await pjlinkRun(p.address, {}, ''), { error: 'password' });
  } finally { p.close(); }
});

test('Nie zwei Verbindungen zugleich zum selben Projektor', async () => {
  const p = await fakeProjector({ delay: 5 });
  try {
    await Promise.all([1, 2, 3, 4].map(() => pjlinkRun(p.address)));
    assert.equal(p.maxOpen(), 1);
  } finally { p.close(); }
});

test('Nicht erreichbar, stumm oder ungültig: Fehler statt Hängen', async () => {
  const p = await fakeProjector();
  p.close();
  assert.deepEqual(await pjlinkRun(p.address), { error: 'unreachable' });
  const mute = await fakeProjector({ silent: true });
  assert.deepEqual(await pjlinkRun(mute.address, {}, '', { connectMs: 100 }), { error: 'unreachable' });
  mute.close();
  assert.deepEqual(await pjlinkRun('kein gerät'), { error: 'address' });
});

test('Schaltwunsch: Aufwärmen zählt als an, Abkühlen als aus', () => {
  assert.ok(reached(true, { power: 'warming' }) && reached(false, { power: 'cooling' }));
  assert.ok(!reached(true, { power: 'cooling' }) && !reached(false, { power: 'busy' }) && !reached(true, undefined));
});

test('Alte Projekte bekommen eine leere Adresse, sonst ändert sich nichts', () => {
  const old = newProject();
  for (const p of old.projectors) delete p.address;
  const m = migrateProject(structuredClone(old));
  assert.ok(m.projectors.every((p) => p.address === ''));
  assert.deepEqual(m.projectors.map(({ address, ...x }) => x), old.projectors);
});
