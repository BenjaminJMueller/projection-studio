import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROFILES, footprint, writeFixture, buildUniverses, overlaps, nextAddress, processColor, integralImage, boxMean, samplesOf,
  sampleFixtures, artnetPacket, sacnPacket, sacnMulticast, wireUniverse, ringLines, edgeRects, smoothFactor, DEFAULT_LIGHTS,
} from '../src/core/dmx.js';
import { newProject, migrateProject } from '../src/shared/project.js';

test('Kanalzahlen der Ape-Labs-Typen', () => {
  assert.equal(footprint({ type: 'apelabs-7' }), 7);
  assert.equal(footprint({ type: 'apelabs-4' }), 4);
  assert.equal(footprint({ type: 'apelabs-8' }), 8);
  assert.equal(footprint({ type: 'tubepix-16' }), 64);
  assert.equal(footprint({ type: 'tubepix-32' }), 128);
  // 6 Tube PIX (16 Pixel) + 12 Maxi (7 Kanäle) passen in ein Universum
  assert.ok(6 * 64 + 12 * 7 <= 512);
});

test('Ape Labs 7 Kanäle: R G B WW Dimmer Strobe Musik, Weißanteil auf Warmweiß', () => {
  const dmx = new Uint8Array(512);
  writeFixture(dmx, { type: 'apelabs-7', address: 10 }, [[1, 0.5, 0.25]], 0.5);
  // Weiß = min(r,g,b) = 0.25 geht auf WW, der Rest bleibt farbig. Dimmer eigener Kanal, Farbe ungedimmt.
  assert.deepEqual([...dmx.subarray(9, 16)], [191, 64, 0, 64, 128, 0, 0]);
  assert.equal(dmx[8], 0);
  assert.equal(dmx[16], 0);
});

test('Ohne Dimmerkanal wird die Helligkeit in die Farbe gerechnet', () => {
  const dmx = new Uint8Array(512);
  writeFixture(dmx, { type: 'rgb', address: 1 }, [[1, 1, 0]], 0.5);
  assert.deepEqual([...dmx.subarray(0, 3)], [128, 128, 0]);
});

test('16 bit: Grob- und Feinkanal', () => {
  const dmx = new Uint8Array(512);
  writeFixture(dmx, { type: 'apelabs-8', address: 1 }, [[0.5, 0, 0]], 1);
  const v = Math.round(0.5 * 65535);
  assert.equal(dmx[0], v >> 8);
  assert.equal(dmx[1], v & 255);
});

test('Tube PIX: je Pixel RGBW der Reihe nach', () => {
  const dmx = new Uint8Array(512);
  const colors = Array.from({ length: 8 }, (_, i) => (i === 0 ? [1, 0, 0] : i === 7 ? [0, 0, 1] : [0, 0, 0]));
  writeFixture(dmx, { type: 'tubepix-8', address: 101 }, colors, 1);
  assert.deepEqual([...dmx.subarray(100, 104)], [255, 0, 0, 0]);
  assert.deepEqual([...dmx.subarray(128, 132)], [0, 0, 255, 0]);
  assert.equal(dmx[132], 0);
});

test('Nichts schreibt über Kanal 512 hinaus', () => {
  const dmx = new Uint8Array(512);
  writeFixture(dmx, { type: 'tubepix-16', address: 500 }, [[1, 1, 1]], 1);
  assert.equal(dmx.length, 512);
  assert.equal(dmx[499], 0); // Weißanteil: r g b = 0, ww = 1
  assert.equal(dmx[502], 255);
});

test('Gesamt-, Gruppen- und Einzeldimmer multiplizieren sich, Testfarbe ersetzt das Bild', () => {
  const lt = { ...DEFAULT_LIGHTS(), master: 0.5, groupDim: { Säule: 0.5 }, fixtures: [{ id: 'a', type: 'apelabs-7', address: 1, group: 'Säule', dim: 0.8 }] };
  const u = buildUniverses(lt, { a: [[1, 0, 0]] }).get(0);
  assert.equal(u[0], 255);
  assert.equal(u[4], Math.round(0.5 * 0.5 * 0.8 * 255));
  lt.test = 'blue';
  assert.equal(buildUniverses(lt, { a: [[1, 0, 0]] }).get(0)[2], 255);
  lt.test = 'off';
  assert.equal(buildUniverses(lt, { a: [[1, 0, 0]] }).get(0)[0], 0);
});

test('Überschneidungen und nächste freie Adresse', () => {
  const lt = { ...DEFAULT_LIGHTS(), fixtures: [{ id: 'a', type: 'apelabs-7', address: 1 }, { id: 'b', type: 'apelabs-7', address: 7 }, { id: 'c', type: 'tubepix-16', address: 500 }] };
  assert.deepEqual([...overlaps(lt)].sort(), ['a', 'b', 'c']);
  lt.fixtures[1].address = 8;
  lt.fixtures.pop();
  assert.equal(overlaps(lt).size, 0);
  assert.equal(nextAddress(lt), 15);
});

test('Farbe: Sättigung, Gamma, nur Farbton', () => {
  const [r, g, b] = processColor([0.5, 0.5, 0.5], { saturation: 2, gamma: 1 });
  assert.ok(Math.abs(r - 0.5) < 1e-9 && Math.abs(g - 0.5) < 1e-9 && Math.abs(b - 0.5) < 1e-9); // Grau bleibt Grau
  const c = processColor([0.4, 0.2, 0.2], { saturation: 1, gamma: 1, brightnessFromImage: false });
  assert.deepEqual(c, [1, 0.5, 0.5]);
  assert.equal(processColor([0.5, 0, 0], { gamma: 2 })[0], 0.25);
});

test('Bildbereiche: Mittelwert aus der Summentabelle', () => {
  // 4 × 2 Bild: linke Hälfte rot, rechte Hälfte blau
  const w = 4, h = 2, d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; d[i] = x < 2 ? 255 : 0; d[i + 2] = x < 2 ? 0 : 255; d[i + 3] = 255; }
  const s = integralImage(d, w, h);
  assert.deepEqual(boxMean(s, w, h, 0, 0, 0.5, 1), [1, 0, 0]);
  assert.deepEqual(boxMean(s, w, h, 0.5, 0, 0.5, 1), [0, 0, 1]);
  assert.deepEqual(boxMean(s, w, h, 0, 0, 1, 1), [0.5, 0, 0.5]);
  // Pixel einer Tube von links nach rechts: erste Hälfte rot, zweite blau, umgekehrt gespiegelt
  const fx = { id: 't', type: 'tubepix-8', line: { x1: 0, y1: 0.5, x2: 1, y2: 0.5 }, width: 0.1 };
  const cols = sampleFixtures(s, w, h, [fx]).t;
  assert.equal(cols.length, 8);
  assert.deepEqual(cols[0], [1, 0, 0]);
  assert.deepEqual(cols[7], [0, 0, 1]);
  const rev = sampleFixtures(s, w, h, [{ ...fx, reverse: true }]).t;
  assert.deepEqual(rev[0], [0, 0, 1]);
  assert.equal(samplesOf({ type: 'rgb', rect: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 } }).length, 1);
});

test('Vorlagen: Linien um die Mitte, Rechtecke am Rand', () => {
  const ls = ringLines(6);
  assert.equal(ls.length, 6);
  for (const l of ls) assert.ok(Math.hypot(l.x2 - 0.5, l.y2 - 0.5) > Math.hypot(l.x1 - 0.5, l.y1 - 0.5));
  const rs = edgeRects(12, 0.1);
  assert.equal(rs.length, 12);
  for (const r of rs) assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.w <= 1 + 1e-9 && r.y + r.h <= 1 + 1e-9);
});

test('Trägheit: 0 sofort, mehr Trägheit langsamer', () => {
  assert.equal(smoothFactor(0, 1 / 30), 1);
  assert.ok(smoothFactor(0.4, 1 / 30) > smoothFactor(0.8, 1 / 30));
  assert.ok(smoothFactor(1, 1 / 30) > 0);
});

test('Art-Net ArtDmx: Kopf, Universum, Daten', () => {
  const data = new Uint8Array(512); data[0] = 7; data[511] = 9;
  const p = artnetPacket(0x123, data, 5);
  assert.equal(p.length, 530);
  assert.equal(String.fromCharCode(...p.subarray(0, 7)), 'Art-Net');
  assert.equal(p[7], 0);
  assert.equal(p[8] | (p[9] << 8), 0x5000);
  assert.equal(p[11], 14);
  assert.equal(p[12], 5);
  assert.equal(p[14], 0x23); assert.equal(p[15], 0x01);
  assert.equal((p[16] << 8) | p[17], 512);
  assert.equal(p[18], 7); assert.equal(p[529], 9);
});

test('sACN E1.31: Längen, Universum, Daten, Multicast', () => {
  const data = new Uint8Array(512); data[0] = 200;
  const cid = new Uint8Array(16).fill(0xab);
  const p = sacnPacket(3, data, 17, cid, 'Projection Studio');
  const dv = new DataView(p.buffer);
  assert.equal(p.length, 638);
  assert.equal(dv.getUint16(0), 0x0010);
  assert.equal(String.fromCharCode(...p.subarray(4, 13)), 'ASC-E1.17');
  assert.equal(dv.getUint16(16) & 0x0fff, 622);
  assert.equal(dv.getUint32(18), 4);
  assert.equal(p[22], 0xab);
  assert.equal(dv.getUint16(38) & 0x0fff, 600);
  assert.equal(dv.getUint32(40), 2);
  assert.equal(p[108], 100);
  assert.equal(p[111], 17);
  assert.equal(dv.getUint16(113), 3);
  assert.equal(dv.getUint16(115) & 0x0fff, 523);
  assert.equal(p[117], 2); assert.equal(p[118], 0xa1);
  assert.equal(dv.getUint16(123), 513);
  assert.equal(p[125], 0); assert.equal(p[126], 200);
  assert.equal(sacnMulticast(1), '239.255.0.1');
  assert.equal(sacnMulticast(300), '239.255.1.44');
  assert.equal(wireUniverse('sacn', 0), 1);
  assert.equal(wireUniverse('artnet', 0), 0);
});

test('Ältere Projekte bekommen Licht-Standardwerte, Leuchten bleiben erhalten', () => {
  const old = newProject();
  delete old.lights;
  const m = migrateProject(old);
  assert.equal(m.lights.enabled, false);
  assert.deepEqual(m.lights.fixtures, []);
  const withFx = migrateProject({ ...newProject(), lights: { enabled: true, fixtures: [{ id: 'L1', type: 'apelabs-7', address: 1 }] } });
  assert.equal(withFx.lights.fixtures.length, 1);
  assert.equal(withFx.lights.protocol, 'artnet');
  assert.ok(PROFILES['tubepix-16']);
});

import { tr, setLang } from '../src/shared/i18n.js';
test('Licht-Texte sind übersetzt', () => {
  setLang('en');
  assert.equal(tr('18 Leuchten · Art-Net an 192.168.0.10'), '18 lights · Art-Net to 192.168.0.10');
  assert.equal(tr('Ape Labs Tube PIX · 16 Pixel (64 K.)'), 'Ape Labs Tube PIX · 16 pixels (64 ch.)');
  assert.equal(tr('Ape Labs · 7 Kanäle'), 'Ape Labs · 7 channels');
  assert.equal(tr('6 Leuchten · sACN an Multicast · kein Videobild'), '6 lights · sACN to multicast · no video image');
  assert.equal(tr('Licht ausgeben'), 'Output lights');
  assert.equal(tr('DMX-Netzwerk'), 'DMX network');
  setLang('de');
});
