// Kamera-Steuerung ohne echte Kamera: hängende Treiber, angehaltenes Video, stehen gebliebene Kamera.
import test from 'node:test';
import assert from 'node:assert/strict';

// Minimales DOM: Video, das wie im Browser angehalten wird, wenn es aus dem Dokument genommen wird
class FakeVideo {
  constructor() { this.paused = true; this.currentTime = 0; this.readyState = 0; this.videoWidth = 0; this.videoHeight = 0; this.style = {}; this.frames = true; this.plays = 0; }
  async play() { this.plays++; this.paused = false; this.readyState = 4; if (FakeVideo.sizeLate) setTimeout(() => { this.videoWidth = 64; this.videoHeight = 36; }, FakeVideo.sizeLate); else { this.videoWidth = 64; this.videoHeight = 36; } }
  requestVideoFrameCallback(cb) {
    // nur ein laufendes Video liefert Bilder
    const id = setTimeout(() => { if (!this.paused && this.frames) { this.currentTime += 1 / 30; cb(); } }, 10);
    return id;
  }
  cancelVideoFrameCallback(id) { clearTimeout(id); }
  remove() { this.paused = true; }
}
const ctx = { drawImage() {}, getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }) };
globalThis.document = {
  body: { append() {} },
  createElement: (tag) => (tag === 'video' ? new FakeVideo()
    : tag === 'canvas' ? { getContext: () => ctx }
      : { style: {}, append() {}, remove() {} }),
};
const track = (opts = {}) => ({
  label: 'Testkamera', readyState: 'live',
  getSettings: () => ({ deviceId: 'cam1', exposureTime: 50 }),
  getCapabilities: () => ({ exposureMode: ['continuous', 'manual'], exposureTime: { min: 10, max: 100 } }),
  applyConstraints: opts.hang ? () => new Promise(() => {}) : async () => {},
  stop() {},
  listeners: {},
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
  fire(type) { (this.listeners[type] || []).forEach((fn) => fn()); },
});
let nextTrack = track();
Object.defineProperty(globalThis, 'navigator', { value: { mediaDevices: { getUserMedia: async () => ({ getVideoTracks: () => [nextTrack], getTracks: () => [nextTrack] }) } }, configurable: true });

const { Camera, findCamera } = await import('../src/renderer/camera.js');

test('Kamera antwortet nicht auf Belichtung: lock gibt nach Frist auf, statt zu hängen', async () => {
  nextTrack = track({ hang: true });
  const cam = await new Camera().open();
  cam.constraintMs = 100;
  const t0 = Date.now();
  const r = await cam.lock();
  assert.deepEqual(r, { exposure: false, focus: false, whiteBalance: false });
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(await cam.auto(), false);
  assert.equal(await cam.darker(), false);
  cam.close();
});

test('Belichtung lässt sich feststellen: lock meldet es', async () => {
  nextTrack = track();
  const cam = await new Camera().open();
  assert.equal((await cam.lock()).exposure, true);
  cam.close();
});

test('Video wurde angehalten (Vorschau aus dem Dokument genommen): Bilder kommen trotzdem', async () => {
  nextTrack = track();
  const cam = await new Camera().open();
  cam.video.remove(); // so verhält sich der Browser beim Wechsel zu „Misst …“
  assert.equal(cam.video.paused, true);
  const f = await cam.frame(true);
  assert.equal(f.w, 640);
  assert.equal((await cam.grab(2)).length, 64 * 36);
  assert.ok(cam.video.plays >= 2);
  cam.close();
});

test('Vorschau ist ein eigenes Video am selben Stream', async () => {
  nextTrack = track();
  const cam = await new Camera().open();
  const v = cam.preview();
  assert.notEqual(v, cam.video);
  assert.equal(v.srcObject, cam.stream);
  cam.close();
});

test('Kamera liefert keine Bilder mehr: frame wirft nach Frist, statt ewig zu warten', async () => {
  nextTrack = track();
  const cam = await new Camera().open();
  cam.stallMs = 400;
  cam.video.frames = false;
  const t0 = Date.now();
  await assert.rejects(cam.frame(), /keine Bilder/);
  assert.ok(Date.now() - t0 < 2000);
  cam.close();
});

test('Kamera abgezogen: frame meldet es', async () => {
  nextTrack = track();
  const cam = await new Camera().open();
  cam.video.frames = false;
  nextTrack.readyState = 'ended';
  await assert.rejects(cam.frame(), /nicht mehr verbunden/);
  cam.close();
});

test('Neue Texte: Kamera hängt', async () => {
  const { tr, setLang } = await import('../src/shared/i18n.js');
  setLang('en');
  assert.equal(tr('Helligkeit wird geprüft …'), 'Checking brightness …');
  assert.match(tr('Die Kamera liefert keine Bilder mehr. Kabel prüfen oder Kamera neu wählen.'), /stopped delivering/);
  assert.match(tr('Belichtung bleibt automatisch (diese Kamera lässt sie nicht feststellen). Raum möglichst dunkel halten.'), /^Exposure stays automatic/);
  setLang('de');
});

test('Kamera meldet ihre Bildgröße erst später: keine Zeichenfläche mit Höhe 0', async () => {
  nextTrack = track();
  FakeVideo.sizeLate = 300;
  try {
    const cam = await new Camera().open();
    assert.equal(cam.width, 64);
    const f = await cam.frame(true);
    assert.equal(f.w, 640);
    assert.ok(f.h > 0);
    cam.close();
  } finally { FakeVideo.sizeLate = 0; }
});

test('Kamera abgesteckt: open meldet es über onended', async () => {
  nextTrack = track();
  const cam = await new Camera().open();
  let ended = 0;
  cam.onended = () => ended++;
  nextTrack.readyState = 'ended';
  nextTrack.fire('ended');
  assert.equal(ended, 1);
  cam.close();
});

test('Kamera nach dem Neuanstecken wiederfinden: ID, sonst Name, sonst keine', () => {
  const cam = (deviceId, label, kind = 'videoinput') => ({ deviceId, label, kind });
  const list = [cam('mic', 'Logitech StreamCam', 'audioinput'), cam('a', 'FaceTime HD-Kamera'), cam('b', 'Logitech StreamCam')];
  assert.equal(findCamera(list, { id: 'b', label: 'Logitech StreamCam' }).deviceId, 'b');
  // neue ID (anderer USB-Anschluss): über den Namen, nicht das Mikrofon gleichen Namens
  assert.equal(findCamera(list, { id: 'alt', label: 'Logitech StreamCam' }).deviceId, 'b');
  // noch nicht wieder angesteckt: keine andere Kamera nehmen
  assert.equal(findCamera(list.slice(0, 2), { id: 'b', label: 'Logitech StreamCam' }), null);
  // zwei gleiche Kameras: dieselbe Nummer wie vorher
  const two = [cam('x', 'Logitech StreamCam'), cam('y', 'Logitech StreamCam')];
  assert.equal(findCamera(two, { id: 'gone', label: 'Logitech StreamCam', index: 1 }).deviceId, 'y');
  assert.equal(findCamera([], { id: 'b' }), null);
  assert.equal(findCamera(list, {}), null);
});

test('Neue Texte: Kamera getrennt', async () => {
  const { tr, setLang } = await import('../src/shared/i18n.js');
  setLang('en');
  assert.match(tr('Kamera getrennt. Sobald sie wieder angesteckt ist, wird sie automatisch verbunden.'), /reconnect automatically/);
  assert.equal(tr('Kamera wieder verbunden.'), 'Camera reconnected.');
  setLang('de');
});

import { withBitrate } from '../src/renderer/phoneCamera.js';
test('Handy-Kamera: Antwort hebt die Bitrate für Video an, Audio/Datenkanal bleiben', () => {
  const sdp = ['v=0', 'm=video 9 UDP/TLS/RTP/SAVPF 96 102', 'a=rtpmap:96 VP8/90000', 'a=rtpmap:102 H264/90000', 'a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', ''].join('\r\n');
  const out = withBitrate(sdp);
  assert.match(out, /a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;x-google-min-bitrate=3000;x-google-start-bitrate=8000;x-google-max-bitrate=20000/);
  assert.match(out, /a=rtpmap:96 VP8\/90000\r\na=fmtp:96 x-google-min-bitrate/);
  assert.equal(withBitrate(out), out); // zweimal anwenden ändert nichts mehr an fmtp-Zeilen mit x-google
  assert.ok(out.endsWith('\r\n'));
});
