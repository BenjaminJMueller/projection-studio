// Nachgebauter PJLink-Projektor (Klasse 1) für die Tests. Verhält sich wie ein Epson:
// beim Aufwärmen und Abkühlen ERR3, „nur Bild dunkel“ (AVMT 11) nicht unterstützt, eine Verbindung zugleich.
import net from 'node:net';
import crypto from 'node:crypto';

export async function fakeProjector({ password = '', lamp = 100, errors = '000000', delay = 0, silent = false, warmMs = 0, coolMs = 0 } = {}) {
  const state = { power: 0, mute: 30, lamp, errors };
  const log = [];
  let open = 0, most = 0;
  const timers = new Set();
  const later = (ms, fn) => { if (ms) { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); } };
  const answer = (cmd, arg) => {
    if (cmd === 'POWR') {
      if (arg === '?') return String(state.power);
      if (state.power > 1) return 'ERR3';
      if (arg === '1' && state.power === 0) { state.power = 3; state.mute = 30; later(warmMs, () => { state.power = 1; }); }
      if (arg === '0' && state.power === 1) { state.power = 2; later(coolMs, () => { state.power = 0; }); }
      return 'OK';
    }
    if (cmd === 'AVMT') {
      if (state.power !== 1) return 'ERR3';
      if (arg === '?') return String(state.mute);
      if (arg !== '30' && arg !== '31') return 'ERR2';
      state.mute = Number(arg);
      return 'OK';
    }
    if (cmd === 'ERST') return state.errors;
    if (cmd === 'LAMP') return `${state.lamp} ${state.power === 1 ? 1 : 0}`;
    return 'ERR1';
  };
  const sockets = new Set();
  const server = net.createServer((s) => {
    sockets.add(s);
    most = Math.max(most, ++open);
    s.on('close', () => { open--; sockets.delete(s); });
    s.on('error', () => {});
    if (silent) return;
    const salt = crypto.randomBytes(4).toString('hex');
    let authed = !password;
    s.write(password ? `PJLINK 1 ${salt}\r` : 'PJLINK 0\r');
    let buf = '';
    s.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\r')) >= 0;) {
        let l = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!authed) {
          const h = crypto.createHash('md5').update(salt + password).digest('hex');
          if (!l.startsWith(h)) { s.end('PJLINK ERRA\r'); return; }
          l = l.slice(32);
          authed = true;
        }
        const m = /^%1(\w{4}) (.*)$/.exec(l);
        if (!m) continue;
        log.push(`${m[1]} ${m[2]}`);
        const a = `%1${m[1]}=${answer(m[1], m[2])}\r`;
        setTimeout(() => { if (!s.destroyed) s.write(a); }, delay);
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    address: `127.0.0.1:${server.address().port}`, state, log, maxOpen: () => most,
    close: () => { for (const t of timers) clearTimeout(t); for (const s of sockets) s.destroy(); server.close(); },
  };
}
