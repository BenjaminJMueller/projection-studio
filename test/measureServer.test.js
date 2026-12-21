import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMeasureServer, stopMeasureServer, phoneRecord, lanAddresses } from '../src/main/measureServer.js';

const req = (url, method = 'GET', body = null, type = 'application/json') => new Promise((resolve, reject) => {
  const r = https.request(url, { method, rejectUnauthorized: false, headers: { 'Content-Type': type } }, (res) => {
    const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(c).toString() }));
  });
  r.on('error', reject);
  if (body) r.write(body);
  r.end();
});

test('Handy-Messserver: Seite, Verbindung, Aufnahme hochladen', { skip: !lanAddresses().length && 'kein Netzwerk' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-'));
  const events = [];
  const info = await startMeasureServer(dir, (e) => events.push(e));
  try {
    assert.match(info.url, /^https:\/\/[\d.]+:\d+\/m\//);
    assert.match(info.qr, /^data:image\/png;base64,/);
    const page = await req(info.url);
    assert.equal(page.status, 200);
    assert.match(page.body, /getUserMedia/);
    assert.equal((await req(info.url.replace(/\/m\/[^/]+/, '/m/falsch'))).status, 404);
    await req(`${info.url}/poll`, 'POST', JSON.stringify({ level: 0.01, fs: 48000, ready: true }));
    assert.ok(events.some((e) => e.type === 'phone'));
    let started = false;
    const p = phoneRecord(1, () => { started = true; });
    const poll = JSON.parse((await req(`${info.url}/poll`, 'POST', '{}')).body);
    assert.equal(poll.cmd.cmd, 'record');
    await req(`${info.url}/started?id=${poll.cmd.id}`, 'POST', '{}');
    const data = new Float32Array([0.1, -0.2, 0.3]);
    await req(`${info.url}/upload?id=${poll.cmd.id}&fs=44100`, 'POST', Buffer.from(data.buffer), 'application/octet-stream');
    const r = await p;
    assert.ok(started);
    assert.equal(r.fs, 44100);
    assert.deepEqual([...r.samples].map((v) => +v.toFixed(3)), [0.1, -0.2, 0.3]);
  } finally { stopMeasureServer(); }
});

test('Handy als Kamera: Angebot/Antwort, gemeinsamer Server, gleiche Adresse nach Neustart', { skip: !lanAddresses().length && 'kein Netzwerk' }, async () => {
  const { startPhoneCamera, phoneCameraAnswer } = await import('../src/main/measureServer.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-'));
  const events = [];
  const cam = await startPhoneCamera(dir, (e) => events.push(e));
  try {
    assert.match(cam.url, /^https:\/\/[\d.]+:\d+\/m\/[\w-]+\/cam$/);
    const page = await req(cam.url);
    assert.equal(page.status, 200);
    assert.match(page.body, /RTCPeerConnection/);
    assert.equal((await req(`${cam.url}/offer`, 'POST', '{"sdp":"kein sdp"}')).status, 400);
    const { id } = JSON.parse((await req(`${cam.url}/offer`, 'POST', JSON.stringify({ sdp: 'v=0\r\n' }))).body);
    assert.equal(events.at(-1).type, 'cam-offer');
    assert.equal(events.at(-1).id, id);
    assert.deepEqual(JSON.parse((await req(`${cam.url}/answer?id=${id}`)).body), { wait: true });
    assert.equal(phoneCameraAnswer('falsch', 'v=1'), false);
    assert.equal(phoneCameraAnswer(id, 'v=0\r\nantwort'), true);
    assert.equal(JSON.parse((await req(`${cam.url}/answer?id=${id}`)).body).sdp, 'v=0\r\nantwort');
    // Raum-EQ läuft parallel auf demselben Server; sein Ende stoppt die Kamera nicht
    const mic = await startMeasureServer(dir, () => {});
    assert.equal(mic.url, cam.url.replace(/\/cam$/, ''));
    stopMeasureServer('mic');
    assert.equal((await req(cam.url)).status, 200);
  } finally { stopMeasureServer('cam'); }
  await assert.rejects(req(cam.url)); // Server aus
  // Neustart: gleiche Kennung und gleicher Port, eine offene Handy-Seite findet ihn wieder
  const again = await startPhoneCamera(dir, () => {});
  try {
    assert.equal(again.url, cam.url);
    assert.equal((await req(`${again.url}/answer?id=alt`)).status, 410);
  } finally { stopMeasureServer('cam'); }
});
