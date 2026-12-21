// Smartphone als Messmikrofon: kleiner HTTPS-Server im lokalen Netz.
// Das Handy öffnet per QR-Code eine Seite, gibt das Mikrofon frei und nimmt auf Anweisung auf.
// HTTPS ist Pflicht, weil Browser das Mikrofon nur in sicheren Verbindungen freigeben. Das Zertifikat
// ist selbst erstellt, deshalb fragt das Handy beim ersten Öffnen einmal nach.
import https from 'node:https';
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { PHONE_PAGE } from './phonePage.js';
import { CAM_PAGE } from './phoneCamPage.js';

const require = createRequire(import.meta.url);

let server = null;
let state = null; // { token, url, phone: { seen, ua, level }, cmd, waiters, cam }
// Wer den Server gerade braucht ('mic' = Raum-EQ, 'cam' = Kamerakalibrierung). Er läuft, solange einer ihn braucht.
const users = new Set();

/** IPv4-Adressen im lokalen Netz, private Bereiche zuerst. */
export function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push({ name, address: a.address });
  }
  const rank = (ip) => (/^192\.168\./.test(ip) ? 0 : /^10\./.test(ip) ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3);
  return out.sort((a, b) => rank(a.address) - rank(b.address));
}

async function certificate(dir, ips) {
  const file = path.join(dir, 'measure-cert.json');
  try {
    const c = JSON.parse(await fs.readFile(file, 'utf8'));
    if (ips.every((ip) => c.ips.includes(ip))) return c;
  } catch { /* neu erzeugen */ }
  const selfsigned = require('selfsigned');
  const pems = selfsigned.generate([{ name: 'commonName', value: 'Projection Studio' }], {
    days: 3650, keySize: 2048, algorithm: 'sha256',
    extensions: [{ name: 'subjectAltName', altNames: ips.map((ip) => ({ type: 7, ip })) }],
  });
  const c = { key: pems.private, cert: pems.cert, ips };
  await fs.writeFile(file, JSON.stringify(c)).catch(() => {});
  return c;
}

/**
 * Server starten (oder laufenden zurückgeben). notify(event) meldet Zustandsänderungen an das Hauptfenster.
 * Rückgabe: { url, qr (Data-URL), addresses }
 */
export async function startMeasureServer(userData, notify, address, who = 'mic') {
  const addrs = lanAddresses();
  if (!addrs.length) throw new Error('Kein lokales Netzwerk gefunden. Rechner und Handy müssen im selben WLAN sein.');
  const ip = address && addrs.some((a) => a.address === address) ? address : server ? state.ip : addrs[0].address;
  users.add(who);
  if (server && state.ip === ip) return info();
  closeServer();
  const { key, cert } = await certificate(userData, addrs.map((a) => a.address));
  // Adresse (Kennung und Port) bleibt über Neustarts gleich: eine auf dem Handy offene Seite verbindet sich
  // dann selbst wieder, ohne neuen QR-Code und ohne neue Zertifikatswarnung.
  const keep = path.join(userData, 'measure-server.json');
  let last = {};
  try { last = JSON.parse(await fs.readFile(keep, 'utf8')); } catch { /* erster Start */ }
  const token = typeof last.token === 'string' && /^[\w-]{12,}$/.test(last.token) ? last.token : randomBytes(9).toString('base64url');
  state = { token, ip, phone: null, cmd: null, waiters: new Map(), notify, cam: null };
  server = https.createServer({ key, cert }, handle);
  const listen = (port) => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '0.0.0.0', resolve); });
  try { await listen(Number(last.port) || 0); } catch { server.removeAllListeners('error'); await listen(0); }
  if (last.token !== token || last.port !== server.address().port) await fs.writeFile(keep, JSON.stringify({ token, port: server.address().port })).catch(() => {});
  state.url = `https://${ip}:${server.address().port}/m/${state.token}`;
  const QR = require('qrcode');
  state.qr = await QR.toDataURL(state.url, { margin: 1, width: 360, errorCorrectionLevel: 'M' });
  return info();
}

function info() {
  return { url: state.url, qr: state.qr, addresses: lanAddresses(), ip: state.ip, phone: state.phone };
}

/** Adresse der Kameraseite und ihr QR-Code (Kamerakalibrierung mit dem Handy). */
export async function startPhoneCamera(userData, notify, address) {
  await startMeasureServer(userData, notify, address, 'cam');
  if (!state.camQr) {
    state.camUrl = `${state.url}/cam`;
    state.camQr = await require('qrcode').toDataURL(state.camUrl, { margin: 1, width: 360, errorCorrectionLevel: 'M' });
  }
  return { url: state.camUrl, qr: state.camQr, addresses: lanAddresses(), ip: state.ip };
}

/** Antwort des Rechners auf das Verbindungsangebot des Handys (WebRTC, nur im lokalen Netz). */
export function phoneCameraAnswer(id, sdp) {
  if (!state?.cam || state.cam.id !== id) return false;
  state.cam.answer = sdp;
  return true;
}

export function stopMeasureServer(who = 'mic') {
  users.delete(who);
  if (who === 'cam' && state) state.cam = null;
  if (!users.size) closeServer();
}

function closeServer() {
  if (server) server.close();
  server = null;
  if (state) for (const w of state.waiters.values()) w.reject(new Error('Messung abgebrochen'));
  state = null;
}

/**
 * Aufnahme auf dem Handy auslösen. Löst `started` aus, sobald das Handy aufnimmt, und liefert am Ende
 * { samples: Float32Array, fs }.
 */
export function phoneRecord(seconds, onStarted) {
  if (!state?.phone) return Promise.reject(new Error('Kein Handy verbunden'));
  const id = randomBytes(6).toString('hex');
  state.cmd = { id, cmd: 'record', seconds };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { state?.waiters.delete(id); reject(new Error('Das Handy antwortet nicht. Ist die Seite noch geöffnet und das Display an?')); }, (seconds + 25) * 1000);
    state.waiters.set(id, {
      started: onStarted,
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
  });
}

export function phoneMessage(text) { if (state) state.message = text; }

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function handle(req, res) {
  const u = new URL(req.url, 'https://x');
  const parts = u.pathname.split('/').filter(Boolean); // ['m', token, ...]
  if (parts[0] !== 'm' || !state || parts[1] !== state.token) return send(res, 404, 'Nicht gefunden', 'text/plain; charset=utf-8');
  const action = parts[2] || '';
  if (!action) return send(res, 200, PHONE_PAGE, 'text/html; charset=utf-8');
  if (action === 'cam') return camera(req, res, parts[3] || '', u);
  if (action === 'poll' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', () => {
      let msg = {};
      try { msg = JSON.parse(body || '{}'); } catch { /* leer */ }
      const first = !state.phone;
      state.phone = { seen: Date.now(), ua: req.headers['user-agent'] || '', level: msg.level ?? null, fs: msg.fs ?? null, ready: !!msg.ready, settings: msg.settings || null };
      if (first || msg.ready) state.notify({ type: 'phone', phone: state.phone });
      else state.notify({ type: 'level', level: msg.level });
      send(res, 200, { cmd: state.cmd, message: state.message || '' });
    });
    return;
  }
  if (action === 'started' && req.method === 'POST') {
    const id = u.searchParams.get('id');
    const w = state.waiters.get(id);
    if (state.cmd?.id === id) state.cmd = null;
    w?.started?.();
    return send(res, 200, { ok: true });
  }
  if (action === 'upload' && req.method === 'POST') {
    const id = u.searchParams.get('id'), fsRate = Number(u.searchParams.get('fs')) || 48000;
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 64 * 1024 * 1024) req.destroy(); else chunks.push(c); });
    req.on('end', () => {
      const buf = Buffer.concat(chunks);
      const samples = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + (buf.length - (buf.length % 4))));
      const w = state.waiters.get(id);
      state.waiters.delete(id);
      w?.resolve({ samples, fs: fsRate });
      send(res, 200, { ok: true });
    });
    return;
  }
  if (action === 'error' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const id = u.searchParams.get('id');
      const w = state.waiters.get(id);
      state.waiters.delete(id);
      w?.reject(new Error(`Handy: ${body.slice(0, 300)}`));
      send(res, 200, { ok: true });
    });
    return;
  }
  send(res, 404, 'Nicht gefunden', 'text/plain; charset=utf-8');
}

// ------------------------------------------------------------ Handy als Kamera
// Das Handy schickt sein Kamerabild per WebRTC direkt an das Hauptfenster (ohne STUN/TURN, also nur im
// lokalen Netz und ohne Internet). Der Server vermittelt nur Angebot und Antwort; alles Weitere (Fähigkeiten,
// Belichtung festhalten) läuft über einen Datenkanal der Verbindung.
function readBody(req, max, done) {
  let body = '';
  req.on('data', (c) => { body += c; if (body.length > max) req.destroy(); });
  req.on('end', () => done(body));
}

function camera(req, res, action, u) {
  if (!users.has('cam')) return send(res, 404, 'Nicht gefunden', 'text/plain; charset=utf-8');
  if (!action) return send(res, 200, CAM_PAGE, 'text/html; charset=utf-8');
  if (action === 'offer' && req.method === 'POST') {
    return readBody(req, 64 * 1024, (body) => {
      let msg = {};
      try { msg = JSON.parse(body || '{}'); } catch { /* leer */ }
      if (typeof msg.sdp !== 'string' || !msg.sdp.startsWith('v=')) return send(res, 400, { error: 'sdp' });
      const id = randomBytes(6).toString('hex');
      state.cam = { id, offer: msg.sdp, answer: null, ua: req.headers['user-agent'] || '', seen: Date.now() };
      state.notify({ type: 'cam-offer', id, sdp: msg.sdp, ua: state.cam.ua });
      send(res, 200, { id });
    });
  }
  if (action === 'answer') {
    const id = u.searchParams.get('id');
    if (!state.cam || state.cam.id !== id) return send(res, 410, { error: 'gone' });
    state.cam.seen = Date.now();
    return send(res, 200, state.cam.answer ? { sdp: state.cam.answer } : { wait: true });
  }
  send(res, 404, 'Nicht gefunden', 'text/plain; charset=utf-8');
}
