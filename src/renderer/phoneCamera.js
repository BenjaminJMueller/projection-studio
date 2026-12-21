// Handy (z. B. iPhone) als Kamera für die Kamerakalibrierung. Das Handy öffnet per QR-Code eine Seite
// am lokalen HTTPS-Server (src/main/measureServer.js) und schickt sein Kamerabild per WebRTC hierher.
// Keine STUN/TURN-Server: Die Verbindung bleibt im lokalen Netz und braucht kein Internet.
// Für camera.js sieht das wie eine normale Kamera aus (Camera.openStream); Belichtung, Fokus und
// Weißabgleich werden über einen Datenkanal auf dem Handy eingestellt, soweit dessen Browser es erlaubt.

export const PHONE_ID = 'phone-wlan';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Gerätename aus der Kennung des Handy-Browsers, für Auswahlfeld und Meldungen. */
export function phoneName(ua = '') {
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Android/i.test(ua)) return 'Android';
  return '';
}

export class PhoneLink {
  constructor(api) {
    this.api = api;
    this.pc = null; this.dc = null; this.stream = null; this.info = null; this.server = null;
    this.ua = ''; this.seq = 0; this.waiting = new Map();
    this.onstream = null; // (stream) neues Bild vom Handy
    this.onlost = null; // Verbindung weg
    this.onchange = null; // Zustand für die Oberfläche
    api.onMeasureEvent?.((ev) => { if (ev.type === 'cam-offer' && this.server) this.#accept(ev); });
  }

  get available() { return !!this.api.phoneCamStart; }
  get connected() { return this.pc?.connectionState === 'connected' && !!this.stream && this.dc?.readyState === 'open'; }

  /** Server starten (oder laufenden nehmen); liefert { url, qr, addresses, ip } oder wirft. */
  async start(address) {
    const r = await this.api.phoneCamStart(address);
    if (!r?.ok) throw new Error(r?.error || 'Server startet nicht');
    this.server = r;
    this.onchange?.();
    return r;
  }

  stop() {
    this.server = null;
    this.#close();
    this.api.phoneCamStop?.();
  }

  #close() {
    for (const w of this.waiting.values()) w(null);
    this.waiting.clear();
    try { this.pc?.close(); } catch { /* schon zu */ }
    this.pc = null; this.dc = null; this.stream = null; this.info = null;
  }

  async #accept({ id, sdp, ua }) {
    this.#close();
    this.ua = ua || '';
    const pc = new RTCPeerConnection({ iceServers: [] });
    this.pc = pc;
    let stream = null, hello = false;
    const ready = () => { if (this.pc === pc && stream && hello) { this.stream = stream; this.onstream?.(stream); this.onchange?.(); } };
    pc.ontrack = (e) => { stream = e.streams[0] || new MediaStream([e.track]); ready(); };
    pc.ondatachannel = (e) => {
      const dc = e.channel;
      this.dc = dc;
      dc.onmessage = (m) => {
        let msg = {};
        try { msg = JSON.parse(m.data); } catch { return; }
        if (msg.type === 'hello') { this.info = msg; hello = true; ready(); }
        if (msg.type === 'reply') { if (msg.caps) this.info = { ...this.info, caps: msg.caps, settings: msg.settings }; this.waiting.get(msg.id)?.(msg); this.waiting.delete(msg.id); }
      };
      dc.onclose = () => { if (this.pc === pc) this.#lost(); };
    };
    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return;
      const s = pc.connectionState;
      if (s === 'failed' || s === 'closed') this.#lost();
      this.onchange?.();
    };
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      await gathered(pc, 3000);
      if (this.pc === pc) await this.api.phoneCamAnswer(id, pc.localDescription.sdp);
    } catch (e) { if (this.pc === pc) this.#lost(); }
  }

  #lost() {
    const had = !!this.stream;
    this.stream = null;
    this.onchange?.();
    if (had) this.onlost?.();
  }

  #ask(msg, ms = 3000) {
    if (this.dc?.readyState !== 'open') return Promise.resolve(null);
    const id = ++this.seq;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      try { this.dc.send(JSON.stringify({ ...msg, id })); } catch { this.waiting.delete(id); resolve(null); return; }
      wait(ms).then(() => { if (this.waiting.delete(id)) resolve(null); });
    });
  }

  /** Steuerung für camera.js: was das Handy kann und wie es gerade eingestellt ist. */
  remote() {
    const link = this, pc = this.pc;
    return {
      label: phoneName(this.ua) || 'Handy',
      get caps() { return link.info?.caps || {}; },
      alive: () => link.pc === pc && link.connected,
      settings: async () => (await link.#ask({ type: 'get' }))?.settings || link.info?.settings || {},
      apply: async (adv) => !!(await link.#ask({ type: 'apply', adv }))?.ok,
    };
  }
}

function gathered(pc, ms) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); r(); } });
  });
}
