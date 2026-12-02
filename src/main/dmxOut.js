// DMX über das Netzwerk senden (Art-Net oder sACN), z. B. an einen ENTTEC ODE Mk3.
// Das Fenster schickt nur die 512 Kanalwerte je Universum, die Pakete entstehen hier.
import dgram from 'node:dgram';
import crypto from 'node:crypto';
import { artnetPacket, sacnPacket, sacnMulticast, wireUniverse } from '../core/dmx.js';

const ARTNET_PORT = 6454;
const SACN_PORT = 5568;

let sock = null;
let lastError = '';
const seq = new Map(); // "protocol:universe" -> Sequenznummer
const cid = crypto.randomBytes(16); // Quelle für sACN, je Programmstart

function socket() {
  if (sock) return sock;
  sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  sock.on('error', (e) => { lastError = e.message; });
  sock.bind(0, () => {
    try { sock.setBroadcast(true); sock.setMulticastTTL(4); } catch (e) { lastError = e.message; }
  });
  return sock;
}

/**
 * frame: { protocol: 'artnet' | 'sacn', host, universes: [[universe, Uint8Array(512)], …] }
 * Rückgabe: Fehlertext oder ''.
 */
export function sendDmx(frame) {
  const s = socket();
  const protocol = frame.protocol === 'sacn' ? 'sacn' : 'artnet';
  const host = String(frame.host || '').trim();
  for (const [u0, data0] of frame.universes || []) {
    const u = wireUniverse(protocol, u0);
    const data = data0 instanceof Uint8Array ? data0 : new Uint8Array(data0);
    const key = `${protocol}:${u}`;
    // Art-Net: 0 = ohne Reihenfolge; daher 1..255. sACN: 0..255.
    const n = ((seq.get(key) ?? 0) + 1) & 255;
    seq.set(key, protocol === 'artnet' && n === 0 ? 1 : n);
    const pkt = protocol === 'sacn'
      ? sacnPacket(u, data, seq.get(key), cid)
      : artnetPacket(u, data, seq.get(key));
    const to = host || (protocol === 'sacn' ? sacnMulticast(u) : '255.255.255.255');
    s.send(pkt, protocol === 'sacn' ? SACN_PORT : ARTNET_PORT, to, (err) => { lastError = err ? err.message : ''; });
  }
  return lastError;
}

export function closeDmx() {
  try { sock?.close(); } catch { /* schon zu */ }
  sock = null;
}
