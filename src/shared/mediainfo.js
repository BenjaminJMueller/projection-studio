// Videodateien untersuchen: Container und Codec aus dem Dateikopf lesen, ohne das Video zu dekodieren.
// MP4/MOV (ISO-BMFF) und WebM/MKV (Matroska). Liefert auch den Codec-String (z. B. „avc1.640033“),
// mit dem sich über navigator.mediaCapabilities fragen lässt, ob das System in Hardware dekodiert.
// read(offset, length) → Promise<Uint8Array> (am Dateiende kürzer), size = Dateigröße in Bytes.

const MAX_BOX = 64 * 1024 * 1024; // moov / Tracks größer als das: nicht lesen

const hex2 = (n) => n.toString(16).padStart(2, '0').toUpperCase();
const pad2 = (n) => String(n).padStart(2, '0');
const str = (b, o, n) => String.fromCharCode(...b.subarray(o, o + n));
const dv = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);

// ---------------- Codecs
const PRORES = { apco: 'Proxy', apcs: 'LT', apcn: '422', apch: '422 HQ', ap4h: '4444', ap4x: '4444 XQ' };
const H264_PROFILES = { 66: 'Baseline', 77: 'Main', 88: 'Extended', 100: 'High', 110: 'High 10', 122: 'High 4:2:2', 244: 'High 4:4:4' };
const HEVC_PROFILES = { 1: 'Main', 2: 'Main 10', 3: 'Main Still', 4: 'RExt' };
const CHROMA = { 0: '4:0:0', 1: '4:2:0', 2: '4:2:2', 3: '4:4:4' };

/** Codec aus dem Vierzeichen-Code (MP4/MOV). */
function videoCodecOf(fourcc) {
  if (fourcc === 'avc1' || fourcc === 'avc3') return { codec: 'h264', name: 'H.264' };
  if (fourcc === 'hvc1' || fourcc === 'hev1') return { codec: 'hevc', name: 'HEVC' };
  if (fourcc === 'dvh1' || fourcc === 'dvhe') return { codec: 'hevc', name: 'HEVC (Dolby Vision)' };
  if (fourcc === 'av01') return { codec: 'av1', name: 'AV1' };
  if (fourcc === 'vp09') return { codec: 'vp9', name: 'VP9' };
  if (fourcc === 'vp08') return { codec: 'vp8', name: 'VP8' };
  if (PRORES[fourcc]) return { codec: 'prores', name: `ProRes ${PRORES[fourcc]}`, playable: false };
  if (/^Hap/i.test(fourcc)) return { codec: 'hap', name: 'HAP', playable: false };
  if (fourcc === 'DXDI' || fourcc === 'DXD3') return { codec: 'dxv', name: 'DXV', playable: false };
  if (fourcc === 'mp4v') return { codec: 'mpeg4', name: 'MPEG-4 Part 2', playable: false };
  if (fourcc === 'jpeg' || fourcc === 'mjpa' || fourcc === 'mjpb') return { codec: 'mjpeg', name: 'Motion JPEG', playable: false };
  return { codec: 'other', name: fourcc.trim() || '?', playable: false };
}
function audioName(fourcc) {
  return { mp4a: 'AAC', 'ac-3': 'AC-3', 'ec-3': 'E-AC-3', Opus: 'Opus', opus: 'Opus', fLaC: 'FLAC', alac: 'ALAC', lpcm: 'PCM', sowt: 'PCM', twos: 'PCM', in24: 'PCM', in32: 'PCM', fl32: 'PCM', '.mp3': 'MP3' }[fourcc] || fourcc.trim();
}

/** avcC: Profil, Stufe, Farbunterabtastung, Bittiefe. */
export function parseAvcC(b) {
  if (b.length < 7) return {};
  const profile = b[1], compat = b[2], level = b[3];
  const out = { codecString: `avc1.${hex2(profile)}${hex2(compat)}${hex2(level)}`, profile: H264_PROFILES[profile] || `Profil ${profile}`, level: (level / 10).toFixed(1), chroma: '4:2:0', bitDepth: 8 };
  // High-Profile: nach SPS/PPS folgen Farbformat und Bittiefe
  if ([100, 110, 122, 144, 244].includes(profile)) {
    let o = 6;
    for (let n = b[5] & 31; n > 0 && o + 2 <= b.length; n--) o += 2 + ((b[o] << 8) | b[o + 1]);
    if (o < b.length) for (let n = b[o++]; n > 0 && o + 2 <= b.length; n--) o += 2 + ((b[o] << 8) | b[o + 1]);
    if (o + 2 <= b.length) { out.chroma = CHROMA[b[o] & 3]; out.bitDepth = (b[o + 1] & 7) + 8; }
    else if (profile >= 110) out.bitDepth = 10;
  }
  return out;
}
/** hvcC: Codec-String nach ISO/IEC 14496-15 Anhang E. */
export function parseHvcC(b, fourcc = 'hvc1') {
  if (b.length < 19) return {};
  const space = b[1] >> 6, tier = (b[1] >> 5) & 1, profile = b[1] & 31;
  let compat = ((b[2] << 24) | (b[3] << 16) | (b[4] << 8) | b[5]) >>> 0, rev = 0;
  for (let i = 0; i < 32; i++) { rev = ((rev << 1) | (compat & 1)) >>> 0; compat >>>= 1; }
  const cons = [...b.subarray(6, 12)];
  while (cons.length && cons[cons.length - 1] === 0) cons.pop();
  const prefix = fourcc === 'hev1' ? 'hev1' : 'hvc1';
  const codecString = [prefix, `${['', 'A', 'B', 'C'][space]}${profile}`, rev.toString(16).toUpperCase(), `${tier ? 'H' : 'L'}${b[12]}`, ...cons.map((c) => c.toString(16).toUpperCase())].join('.');
  return { codecString, profile: HEVC_PROFILES[profile] || `Profil ${profile}`, level: String(Math.round((b[12] / 30) * 10) / 10), chroma: CHROMA[b[16] & 3], bitDepth: (b[17] & 7) + 8 };
}
/** av1C */
export function parseAv1C(b) {
  if (b.length < 4) return {};
  const profile = b[1] >> 5, level = b[1] & 31, tier = b[2] >> 7, high = (b[2] >> 6) & 1, twelve = (b[2] >> 5) & 1, mono = (b[2] >> 4) & 1;
  const bitDepth = high ? (twelve ? 12 : 10) : 8;
  const sx = (b[2] >> 3) & 1, sy = (b[2] >> 2) & 1;
  return { codecString: `av01.${profile}.${pad2(level)}${tier ? 'H' : 'M'}.${pad2(bitDepth)}`, profile: ['Main', 'High', 'Professional'][profile] || String(profile), bitDepth, chroma: mono ? '4:0:0' : sx && sy ? '4:2:0' : sx ? '4:2:2' : '4:4:4' };
}
/** vpcC (Version 1) */
export function parseVpcC(b) {
  if (b.length < 8) return {};
  const profile = b[4], level = b[5], bitDepth = b[6] >> 4, cs = (b[6] >> 1) & 7;
  return { codecString: `vp09.${pad2(profile)}.${pad2(level || 10)}.${pad2(bitDepth || 8)}`, profile: String(profile), bitDepth: bitDepth || 8, chroma: cs >= 3 ? '4:4:4' : cs === 2 ? '4:2:2' : '4:2:0' };
}

// ---------------- MP4 / MOV
function* boxes(b, start = 0, end = b.length) {
  let o = start;
  while (o + 8 <= end) {
    const d = dv(b);
    let size = d.getUint32(o), head = 8;
    const type = str(b, o + 4, 4);
    if (size === 1) { if (o + 16 > end) return; size = Number(d.getBigUint64(o + 8)); head = 16; }
    else if (size === 0) size = end - o;
    if (size < head || o + size > end) return;
    yield { type, start: o + head, end: o + size };
    o += size;
  }
}
const child = (b, box, type) => { for (const c of boxes(b, box.start, box.end)) if (c.type === type) return c; return null; };
const path = (b, box, ...types) => types.reduce((x, t) => (x ? child(b, x, t) : null), box);

async function topLevel(read, size) {
  const found = {};
  let o = 0;
  for (let n = 0; n < 10000 && o + 8 <= size; n++) {
    const h = await read(o, 16);
    if (h.length < 8) break;
    const d = dv(h);
    let len = d.getUint32(0);
    const type = str(h, 4, 4);
    if (len === 1 && h.length >= 16) len = Number(d.getBigUint64(8));
    else if (len === 0) len = size - o;
    if (len < 8 || !/^[\x20-\x7e]{4}$/.test(type)) break;
    if (!found[type]) found[type] = { offset: o, size: len };
    if (type === 'moov') break;
    o += len;
  }
  return found;
}

function parseTrak(b, trak) {
  const mdia = child(b, trak, 'mdia');
  if (!mdia) return null;
  const hdlr = child(b, mdia, 'hdlr'), mdhd = child(b, mdia, 'mdhd');
  const handler = hdlr ? str(b, hdlr.start + 8, 4) : '';
  const d = dv(b);
  let timescale = 0, duration = 0;
  if (mdhd) {
    const v = b[mdhd.start];
    timescale = d.getUint32(mdhd.start + (v === 1 ? 20 : 12));
    duration = v === 1 ? Number(d.getBigUint64(mdhd.start + 24)) : d.getUint32(mdhd.start + 16);
  }
  const stbl = path(b, mdia, 'minf', 'stbl');
  const stsd = stbl && child(b, stbl, 'stsd');
  if (!stsd || stsd.end - stsd.start < 16) return null;
  const e = stsd.start + 8; // erster Eintrag
  const fourcc = str(b, e + 4, 4), eEnd = Math.min(stsd.end, e + d.getUint32(e));
  const secs = timescale ? duration / timescale : 0;
  // Datenmenge aus stsz: Summe der Bildgrößen
  let bytes = 0, samples = 0;
  const stsz = child(b, stbl, 'stsz');
  if (stsz) {
    const fixed = d.getUint32(stsz.start + 4);
    samples = d.getUint32(stsz.start + 8);
    if (fixed) bytes = fixed * samples;
    else for (let i = 0, o = stsz.start + 12; i < samples && o + 4 <= stsz.end; i++, o += 4) bytes += d.getUint32(o);
  }
  if (handler === 'vide') {
    const v = { fourcc, ...videoCodecOf(fourcc), width: d.getUint16(e + 32), height: d.getUint16(e + 34) };
    for (const c of boxes(b, e + 86, eEnd)) {
      const body = b.subarray(c.start, c.end);
      if (c.type === 'avcC') Object.assign(v, parseAvcC(body));
      else if (c.type === 'hvcC') Object.assign(v, parseHvcC(body, fourcc));
      else if (c.type === 'av1C') Object.assign(v, parseAv1C(body));
      else if (c.type === 'vpcC') Object.assign(v, parseVpcC(body));
    }
    if (v.codec === 'vp8') v.codecString = 'vp8';
    // Bildrate: aus stts (ein Eintrag = konstant), sonst Bilder / Dauer
    const stts = child(b, stbl, 'stts');
    if (stts && d.getUint32(stts.start + 4) === 1 && timescale) v.fps = timescale / d.getUint32(stts.start + 12);
    else if (samples && secs) v.fps = samples / secs;
    if (v.fps) v.fps = Math.round(v.fps * 1000) / 1000;
    if (bytes && secs) v.bitrate = (bytes * 8) / secs;
    v.duration = secs;
    return { kind: 'video', ...v };
  }
  if (handler === 'soun') return { kind: 'audio', name: audioName(fourcc), channels: d.getUint16(e + 24), sampleRate: d.getUint32(e + 32) >>> 16 };
  return null;
}

async function probeMp4(read, size) {
  const top = await topLevel(read, size);
  const out = { container: top.ftyp && str(await read(top.ftyp.offset + 8, 4), 0, 4) === 'qt  ' ? 'MOV' : 'MP4', video: null, audio: null };
  if (!top.moov || top.moov.size > MAX_BOX) return out;
  const b = await read(top.moov.offset, top.moov.size);
  const moov = { start: 8, end: b.length };
  const mvhd = child(b, moov, 'mvhd');
  if (mvhd) {
    const d = dv(b), v = b[mvhd.start];
    const ts = d.getUint32(mvhd.start + (v === 1 ? 20 : 12));
    const du = v === 1 ? Number(d.getBigUint64(mvhd.start + 24)) : d.getUint32(mvhd.start + 16);
    if (ts) out.duration = du / ts;
  }
  for (const c of boxes(b, moov.start, moov.end)) {
    if (c.type !== 'trak') continue;
    const t = parseTrak(b, c);
    if (t?.kind === 'video' && !out.video) { delete t.kind; out.video = t; }
    if (t?.kind === 'audio' && !out.audio) { delete t.kind; out.audio = t; }
  }
  return out;
}

// ---------------- WebM / MKV (EBML)
function vint(b, o, keepMarker) {
  const first = b[o];
  if (first === undefined) return null;
  let len = 1;
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
  if (len > 8 || o + len > b.length) return null;
  let v = keepMarker ? first : first & (0xff >> len), allOnes = (first & (0xff >> len)) === (0xff >> len);
  for (let i = 1; i < len; i++) { v = v * 256 + b[o + i]; if (b[o + i] !== 0xff) allOnes = false; }
  return { value: v, len, unknown: !keepMarker && allOnes };
}
function* elements(b, start, end) {
  let o = start;
  while (o < end) {
    const id = vint(b, o, true); if (!id) return;
    const sz = vint(b, o + id.len, false); if (!sz) return;
    const s = o + id.len + sz.len, e = sz.unknown ? end : Math.min(end, s + sz.value);
    yield { id: id.value, start: s, end: e };
    if (sz.unknown) return;
    o = e;
  }
}
const uint = (b, el) => { let v = 0; for (let i = el.start; i < el.end; i++) v = v * 256 + b[i]; return v; };
const float = (b, el) => { const d = dv(b); return el.end - el.start === 4 ? d.getFloat32(el.start) : d.getFloat64(el.start); };
const ebmlStr = (b, el) => str(b, el.start, el.end - el.start).replace(/\0+$/, '');

const MKV_VIDEO = {
  V_MPEG4_ISO_AVC: { codec: 'h264', name: 'H.264' }, V_MPEGH_ISO_HEVC: { codec: 'hevc', name: 'HEVC' },
  V_AV1: { codec: 'av1', name: 'AV1' }, V_VP9: { codec: 'vp9', name: 'VP9' }, V_VP8: { codec: 'vp8', name: 'VP8' },
  V_PRORES: { codec: 'prores', name: 'ProRes', playable: false }, V_MJPEG: { codec: 'mjpeg', name: 'Motion JPEG', playable: false },
};
const MKV_AUDIO = { A_OPUS: 'Opus', A_VORBIS: 'Vorbis', A_AAC: 'AAC', A_AC3: 'AC-3', A_EAC3: 'E-AC-3', A_FLAC: 'FLAC', A_MPEG_L3: 'MP3', A_PCM_INT_LIT: 'PCM' };

function parseTrackEntry(b, te) {
  const t = {};
  for (const e of elements(b, te.start, te.end)) {
    if (e.id === 0x83) t.type = uint(b, e);
    else if (e.id === 0x86) t.codecId = ebmlStr(b, e);
    else if (e.id === 0x63a2) t.priv = b.subarray(e.start, e.end);
    else if (e.id === 0x23e383) t.defaultDuration = uint(b, e);
    else if (e.id === 0xe0) for (const v of elements(b, e.start, e.end)) { if (v.id === 0xb0) t.width = uint(b, v); else if (v.id === 0xba) t.height = uint(b, v); }
    else if (e.id === 0xe1) for (const a of elements(b, e.start, e.end)) { if (a.id === 0xb5) t.sampleRate = float(b, a); else if (a.id === 0x9f) t.channels = uint(b, a); }
  }
  return t;
}

async function probeMkv(read, size) {
  const head = await read(0, 16);
  const hid = vint(head, 0, true), hsz = hid && vint(head, hid.len, false);
  if (!hsz || hsz.unknown || hsz.value > 4096) return { container: 'MKV', video: null, audio: null };
  const hs = hid.len + hsz.len, hb = await read(hs, hsz.value);
  let docType = 'matroska';
  for (const e of elements(hb, 0, hb.length)) if (e.id === 0x4282) docType = ebmlStr(hb, e);
  const out = { container: docType === 'webm' ? 'WebM' : 'MKV', video: null, audio: null };
  // Segment-Kopf
  let o = hs + hsz.value;
  const sh = await read(o, 16);
  const sid = vint(sh, 0, true), ssz = sid && vint(sh, sid.len, false);
  if (!sid || sid.value !== 0x18538067 || !ssz) return out;
  o += sid.len + ssz.len;
  const segEnd = ssz.unknown ? size : Math.min(size, o + ssz.value);
  let tracks = null, timecodeScale = 1e6, rawDuration = 0;
  for (let n = 0; n < 4096 && o < segEnd && !(tracks && rawDuration); n++) {
    const h = await read(o, 16);
    const id = vint(h, 0, true), sz = id && vint(h, id.len, false);
    if (!id || !sz) break;
    const s = o + id.len + sz.len, len = sz.unknown ? segEnd - s : sz.value;
    if (id.value === 0x1549a966 || id.value === 0x1654ae6b) { // Info, Tracks
      if (len > MAX_BOX) break;
      const b = await read(s, len);
      if (id.value === 0x1654ae6b) tracks = b;
      else for (const e of elements(b, 0, b.length)) { if (e.id === 0x2ad7b1) timecodeScale = uint(b, e); else if (e.id === 0x4489) rawDuration = float(b, e); }
    }
    if (sz.unknown) break;
    o = s + len;
  }
  if (rawDuration) out.duration = (rawDuration * timecodeScale) / 1e9;
  if (!tracks) return out;
  for (const te of elements(tracks, 0, tracks.length)) {
    if (te.id !== 0xae) continue;
    const t = parseTrackEntry(tracks, te);
    if (t.type === 1 && !out.video) {
      const id = (t.codecId || '').replace(/\//g, '_');
      const v = { fourcc: t.codecId, ...(MKV_VIDEO[id] || { codec: 'other', name: t.codecId || '?', playable: false }), width: t.width, height: t.height };
      if (t.priv) {
        if (v.codec === 'h264') Object.assign(v, parseAvcC(t.priv));
        else if (v.codec === 'hevc') Object.assign(v, parseHvcC(t.priv));
        else if (v.codec === 'av1') Object.assign(v, parseAv1C(t.priv));
      }
      if (v.codec === 'vp9' && !v.codecString) Object.assign(v, { codecString: 'vp09.00.50.08', bitDepth: 8, chroma: '4:2:0' });
      if (v.codec === 'vp8') v.codecString = 'vp8';
      if (v.codec === 'av1' && !v.codecString) v.codecString = 'av01.0.08M.08';
      if (t.defaultDuration) v.fps = Math.round((1e9 / t.defaultDuration) * 1000) / 1000;
      out.video = v;
    } else if (t.type === 2 && !out.audio) {
      out.audio = { name: MKV_AUDIO[t.codecId] || t.codecId, channels: t.channels, sampleRate: t.sampleRate };
    }
  }
  return out;
}

/** Datei untersuchen. Wirft nicht: bei unbekanntem Format { container: null }. */
export async function probeMedia(read, size) {
  try {
    const h = await read(0, 12);
    let info;
    if (h.length >= 4 && h[0] === 0x1a && h[1] === 0x45 && h[2] === 0xdf && h[3] === 0xa3) info = await probeMkv(read, size);
    else if (h.length >= 8 && ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot'].includes(str(h, 4, 4))) info = await probeMp4(read, size);
    else return { container: null, size };
    info.size = size;
    const dur = info.duration || info.video?.duration;
    if (dur > 0) { info.duration = dur; info.bitrate = (size * 8) / dur; }
    if (info.video) {
      delete info.video.duration;
      if (!info.video.bitrate && info.bitrate) info.video.bitrate = info.bitrate;
      info.video.mime = ['vp8', 'vp9', 'av1'].includes(info.video.codec) && info.container !== 'MP4' && info.container !== 'MOV' ? 'video/webm' : 'video/mp4';
    }
    return info;
  } catch {
    return { container: null, size };
  }
}

// ---------------- Anzeige
// num(x, Nachkommastellen): Zahlformat der Oberfläche (Komma im Deutschen)
const plain = (x, d) => (Math.round(x * 10 ** d) / 10 ** d).toString();
export function fmtBitrate(bps, num = plain) {
  if (!(bps > 0)) return '';
  return bps >= 1e6 ? `${num(bps / 1e6, 1)} Mbit/s` : `${num(bps / 1e3, 0)} kbit/s`;
}
export function fmtFps(f, num = plain) {
  if (!(f > 0)) return '';
  const r = Math.round(f * 100) / 100;
  return `${Number.isInteger(r) ? r : num(r, 2)} fps`;
}
/** Kurzname des Codecs inkl. Profil, z. B. „HEVC Main 10“. */
export function codecLabel(v) {
  if (!v) return '';
  if (v.codec === 'h264' || v.codec === 'hevc') return [v.name, v.profile].filter(Boolean).join(' ');
  return v.name;
}

/**
 * Dekodierung beurteilen. cap = Ergebnis von mediaCapabilities.decodingInfo (oder null).
 * kind: 'hw' (Hardware), 'sw' (Prozessor), 'no' (nicht abspielbar), '' (unbekannt).
 */
export function decodeVerdict(info, cap) {
  const v = info?.video;
  if (v?.playable === false) return { kind: 'no', label: 'Nicht abspielbar' };
  if (!cap) return { kind: '', label: '' };
  if (!cap.supported) return { kind: 'no', label: 'Nicht abspielbar' };
  return cap.powerEfficient ? { kind: 'hw', label: 'Hardware' } : { kind: 'sw', label: 'Software (Prozessor)' };
}
