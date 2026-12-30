// Projektoren über das Netzwerk schalten: PJLink Klasse 1 (TCP 4352), z. B. Epson EB-535W.
// Je Abfrage eine kurze Verbindung. Projektoren lassen nur eine zugleich zu, daher eine Warteschlange je Gerät.
import net from 'node:net';
import crypto from 'node:crypto';

export const PJLINK_PORT = 4352;
const POWER = ['off', 'on', 'cooling', 'warming'];
const PARTS = ['fan', 'lamp', 'temperature', 'cover', 'filter', 'other'];

/** „192.168.0.21“ oder „name:4352“ -> { host, port }, sonst null. */
export function parseAddress(text) {
  const m = String(text || '').trim().match(/^([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(?::(\d{1,5}))?$/);
  if (!m) return null;
  const port = m[2] ? Number(m[2]) : PJLINK_PORT;
  return port > 0 && port < 65536 ? { host: m[1], port } : null;
}

/** Fehler mit kurzem Code: 'unreachable', 'password', 'protocol'. */
const fail = (code) => Object.assign(new Error(code), { code });

/** Vorspann der ersten Anweisung aus der Begrüßung des Projektors (leer = ohne Passwort). */
export function authPrefix(greeting, password) {
  if (/^PJLINK 0$/i.test(greeting)) return '';
  const m = greeting.match(/^PJLINK 1 (\S+)$/i);
  if (!m) throw fail(/^PJLINK ERRA$/i.test(greeting) ? 'password' : 'protocol');
  if (!password) throw fail('password');
  return crypto.createHash('md5').update(m[1] + password).digest('hex');
}

/** ERST-Antwort, z. B. „000020“ -> [{ part: 'filter', level: 2 }] (1 Warnung, 2 Fehler). */
export const parseErrors = (s) => (/^[0-2]{6}$/.test(s || '') ? PARTS.map((part, i) => ({ part, level: Number(s[i]) })).filter((x) => x.level) : []);

/** LAMP-Antwort „1234 1 …“ -> Stunden der ersten Lampe oder null. */
export const parseLamp = (s) => { const m = /^(\d{1,5}) [01]/.exec(s || ''); return m ? Number(m[1]) : null; };

/** Verbindung öffnen, anmelden, fn(ask) ausführen, schließen. ask('POWR', '?') -> Antworttext wie „1“, „OK“, „ERR3“. */
async function session({ host, port }, password, fn, { connectMs = 5000, replyMs = 8000 } = {}) {
  const sock = net.connect({ host, port });
  sock.setNoDelay(true);
  let buf = '', closed = false, wake = null;
  const lines = [];
  const poke = () => { wake?.(); wake = null; };
  sock.on('data', (d) => {
    buf += d.toString('latin1');
    if (buf.length > 4096) { sock.destroy(); return; } // kein PJLink-Gerät
    const parts = buf.split(/[\r\n]+/);
    buf = parts.pop();
    for (const l of parts) if (l.trim()) lines.push(l.trim());
    poke();
  });
  sock.on('error', () => { closed = true; poke(); });
  sock.on('close', () => { closed = true; poke(); });
  const line = async (ms) => {
    const end = Date.now() + ms;
    while (!lines.length) {
      const left = end - Date.now();
      if (closed || left <= 0) throw fail('unreachable');
      await new Promise((resolve) => { const t = setTimeout(resolve, left); wake = () => { clearTimeout(t); resolve(); }; });
    }
    return lines.shift();
  };
  try {
    let prefix = authPrefix(await line(connectMs), password);
    return await fn(async (cmd, arg) => {
      sock.write(`${prefix}%1${cmd} ${arg}\r`);
      prefix = ''; // die Anmeldung gilt für die ganze Verbindung
      for (;;) {
        const l = await line(replyMs);
        if (/^PJLINK ERRA$/i.test(l)) throw fail('password');
        const m = /^%\d(\w{4})=(.*)$/.exec(l);
        if (m && m[1].toUpperCase() === cmd) return m[2].trim().toUpperCase();
      }
    });
  } finally {
    // erst weiter, wenn die Verbindung wirklich zu ist: die nächste würde der Projektor sonst abweisen
    if (!closed) await new Promise((resolve) => { sock.once('close', resolve); sock.end(); setTimeout(() => sock.destroy(), 500).unref(); });
  }
}

const queues = new Map(); // Adresse -> letzte laufende Abfrage
/**
 * Optional schalten (cmd.power, cmd.mute), dann den Zustand lesen.
 * Rückgabe: { power, mute, errors, lamp, sent } oder { error }.
 * power: 'on' | 'off' | 'warming' | 'cooling' | 'busy', sent: Antwort auf die Schaltanweisung („OK“, „ERR3“ …).
 */
export function pjlinkRun(address, cmd = {}, password = '', opts = {}) {
  const to = parseAddress(address);
  if (!to) return Promise.resolve({ error: 'address' });
  const key = `${to.host}:${to.port}`;
  const job = (queues.get(key) || Promise.resolve()).then(() => session(to, password, async (ask) => {
    const out = { power: 'busy', mute: false, errors: [], lamp: null };
    if (typeof cmd.power === 'boolean') out.sent = await ask('POWR', cmd.power ? '1' : '0');
    // 31/30 = Bild und Ton zusammen: Epson nimmt nur diese beiden an, nicht „nur Bild“ (11)
    if (typeof cmd.mute === 'boolean') out.sent = await ask('AVMT', cmd.mute ? '31' : '30');
    const pw = await ask('POWR', '?');
    if (pw === 'ERR4') out.power = 'failure';
    else if (POWER[pw]) out.power = POWER[pw];
    if (out.power === 'on') out.mute = /^[13]1$/.test(await ask('AVMT', '?'));
    out.errors = parseErrors(await ask('ERST', '?'));
    out.lamp = parseLamp(await ask('LAMP', '?'));
    return out;
  }, opts)).catch((e) => ({ error: e.code === 'password' || e.code === 'protocol' ? e.code : 'unreachable' }));
  queues.set(key, job);
  job.then(() => { if (queues.get(key) === job) queues.delete(key); });
  return job;
}
