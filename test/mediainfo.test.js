import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { probeMedia, parseHvcC, decodeVerdict, fmtBitrate, fmtFps, codecLabel } from '../src/shared/mediainfo.js';

const dir = new URL('./fixtures/media/', import.meta.url);
async function probe(name) {
  const b = new Uint8Array(await fs.readFile(new URL(name, dir)));
  return probeMedia(async (o, n) => b.subarray(o, o + n), b.length);
}

test('MP4 mit H.264 und AAC (moov am Dateiende)', async () => {
  const m = await probe('h264.mp4');
  assert.equal(m.container, 'MP4');
  assert.equal(m.video.codec, 'h264');
  assert.equal(m.video.codecString, 'avc1.64000A');
  assert.equal(m.video.profile, 'High');
  assert.deepEqual([m.video.width, m.video.height, m.video.fps, m.video.bitDepth, m.video.chroma], [64, 48, 30, 8, '4:2:0']);
  assert.equal(m.video.mime, 'video/mp4');
  assert.equal(m.audio.name, 'AAC');
  assert.ok(Math.abs(m.duration - 0.5) < 0.05);
  assert.ok(m.video.bitrate > 0 && m.bitrate > m.video.bitrate);
});

test('MOV mit HEVC Main 10', async () => {
  const m = await probe('hevc10.mov');
  assert.equal(m.container, 'MOV');
  assert.equal(m.video.codec, 'hevc');
  assert.match(m.video.codecString, /^hvc1\.2\.4\.L\d+/);
  assert.equal(m.video.profile, 'Main 10');
  assert.equal(m.video.bitDepth, 10);
  assert.equal(codecLabel(m.video), 'HEVC Main 10');
});

test('WebM mit VP9 und Opus, MKV mit AV1 und H.264', async () => {
  const w = await probe('vp9.webm');
  assert.equal(w.container, 'WebM');
  assert.equal(w.video.codec, 'vp9');
  assert.equal(w.video.mime, 'video/webm');
  assert.equal(w.video.fps, 30);
  assert.equal(w.audio.name, 'Opus');
  const a = await probe('av1.mkv');
  assert.equal(a.container, 'MKV');
  assert.equal(a.video.codec, 'av1');
  assert.match(a.video.codecString, /^av01\.0\.\d\dM\.08$/);
  const h = await probe('h264.mkv');
  assert.equal(h.video.codecString, 'avc1.64000A');
  assert.equal(h.video.mime, 'video/mp4');
});

test('ProRes wird erkannt und als nicht abspielbar markiert', async () => {
  const m = await probe('prores.mov');
  assert.equal(m.video.codec, 'prores');
  assert.equal(m.video.name, 'ProRes 422 HQ');
  assert.equal(decodeVerdict(m, null).kind, 'no');
});

test('Unbekannte Datei wirft nicht', async () => {
  const b = new TextEncoder().encode('kein Video, nur Text');
  assert.deepEqual(await probeMedia(async (o, n) => b.subarray(o, o + n), b.length), { container: null, size: b.length });
  assert.deepEqual(await probeMedia(async () => { throw new Error('weg'); }, 100), { container: null, size: 100 });
});

test('HEVC-Codec-String nach ISO 14496-15 (Beispiel Main, Level 4)', () => {
  // general_profile_idc 1, Kompatibilität 0x60000000, Constraint 0x90, Level 120
  const b = new Uint8Array([1, 0x01, 0x60, 0, 0, 0, 0x90, 0, 0, 0, 0, 0, 120, 0xf0, 0, 0xfc, 0xfd, 0xf8, 0xf8]);
  assert.equal(parseHvcC(b).codecString, 'hvc1.1.6.L120.90');
});

test('Urteil und Formatierung', () => {
  const info = { video: { codec: 'h264' } };
  assert.equal(decodeVerdict(info, { supported: true, powerEfficient: true }).kind, 'hw');
  assert.equal(decodeVerdict(info, { supported: true, powerEfficient: false }).kind, 'sw');
  assert.equal(decodeVerdict(info, { supported: false }).kind, 'no');
  assert.equal(decodeVerdict(info, null).kind, '');
  assert.equal(fmtBitrate(42.4e6), '42.4 Mbit/s');
  assert.equal(fmtFps(29.97), '29.97 fps');
  assert.equal(fmtFps(30), '30 fps');
});
