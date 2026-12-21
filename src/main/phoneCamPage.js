// Seite für das Handy als Kamera (Kamerakalibrierung). Eine einzige Datei ohne Abhängigkeiten.
// Das Kamerabild geht per WebRTC direkt an Projection Studio, ohne STUN/TURN-Server: Es funktioniert nur
// im selben lokalen Netz und braucht kein Internet. Der Rechner kann über den Datenkanal Belichtung,
// Fokus und Weißabgleich festhalten lassen, soweit der Browser des Handys das erlaubt.
export const CAM_PAGE = `<!doctype html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes"><meta name="theme-color" content="#000">
<title>Projection Studio · Kamera</title>
<style>
:root{color-scheme:dark;--text:#f5f5f7;--sub:#98989d;--accent:#0a84ff;--ok:#30d158;--bad:#ff453a;--warn:#ffd60a}
*{box-sizing:border-box}html,body{height:100%}
body{margin:0;font:17px/1.4 -apple-system,system-ui,Segoe UI,sans-serif;background:#000;color:var(--text);overflow:hidden}
video{position:fixed;inset:0;width:100%;height:100%;object-fit:contain;background:#000}
body.dim video{opacity:0}
.top{position:fixed;left:0;right:0;top:0;padding:max(14px,env(safe-area-inset-top)) 16px 10px;display:flex;align-items:center;gap:10px;background:linear-gradient(#000c,#0000)}
.dot{width:10px;height:10px;border-radius:50%;background:var(--sub);flex:none}.ok .dot{background:var(--ok)}.wait .dot{background:var(--warn)}.bad .dot{background:var(--bad)}
.title{font-weight:600}.sub{color:var(--sub);font-size:15px}
.panel{position:fixed;left:16px;right:16px;bottom:max(20px,env(safe-area-inset-bottom));display:flex;flex-direction:column;gap:10px}
.card{background:#1c1c1ee6;border-radius:14px;padding:14px 16px;-webkit-backdrop-filter:blur(20px);backdrop-filter:blur(20px)}
button{font:inherit;font-weight:600;border:0;border-radius:12px;padding:14px;width:100%;background:var(--accent);color:#fff}
button.plain{background:#2c2c2e;color:var(--text)}
</style></head><body>
<video id="v" muted playsinline autoplay></video>
<div class="top" id="state"><span class="dot"></span><div><div class="title" id="title"></div><div class="sub" id="detail"></div></div></div>
<div class="panel"><div class="card" id="text"></div><button id="go"></button><button id="dim" class="plain" hidden></button></div>
<script>
const en = !/^de/i.test(navigator.language || '');
const T = en ? {
  start:'Allow camera', idle:'Camera access', idleText:'This phone is used as the camera for calibrating the projectors. Mount it firmly (tripod) and keep this page open with the screen on.',
  wait:'Waiting for Projection Studio', waitText:'On the computer, open "Calibrate with camera" and choose this phone as the camera.',
  connecting:'Connecting …', connected:'Connected', connectedText:'Do not move the phone. Measuring is controlled on the computer.',
  lost:'Connection lost', lostText:'Reconnecting … Phone and computer must be on the same Wi-Fi.',
  denied:'Camera access was denied. Allow it in Settings › Safari › Camera and reload the page.', err:'Error',
  dim:'Turn screen dark', undim:'Show image', https:'Camera access needs a secure page. Open the link from the QR code again.'
} : {
  start:'Kamera freigeben', idle:'Kamera-Zugriff', idleText:'Dieses Handy dient als Kamera zum Kalibrieren der Projektoren. Fest aufstellen (Stativ), Seite geöffnet und Display an lassen.',
  wait:'Wartet auf Projection Studio', waitText:'Am Rechner „Mit Kamera kalibrieren“ öffnen und dieses Handy als Kamera wählen.',
  connecting:'Verbindet …', connected:'Verbunden', connectedText:'Handy nicht bewegen. Die Messung wird am Rechner gesteuert.',
  lost:'Verbindung unterbrochen', lostText:'Verbindet neu … Handy und Rechner müssen im selben WLAN sein.',
  denied:'Der Kamera-Zugriff wurde abgelehnt. In Einstellungen › Safari › Kamera erlauben und die Seite neu laden.', err:'Fehler',
  dim:'Display abdunkeln', undim:'Bild zeigen', https:'Die Kamera geht nur über eine sichere Seite. Den Link aus dem QR-Code neu öffnen.'
};
const $ = (id) => document.getElementById(id);
const base = location.pathname.replace(/\\/$/, '');
let stream = null, track = null, pc = null, dc = null, sender = null, gen = 0, lock = null, retry = 0;
function ui(kind, title, text, detail) { $('state').className = 'top ' + kind; $('title').textContent = title; $('text').textContent = text || ''; $('text').hidden = !text; $('detail').textContent = detail || ''; }
ui('', T.idle, T.idleText); $('go').textContent = T.start; $('dim').textContent = T.dim;
$('dim').onclick = () => { const d = document.body.classList.toggle('dim'); $('dim').textContent = d ? T.undim : T.dim; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function camera() {
  stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } } });
  track = stream.getVideoTracks()[0];
  try { track.contentHint = 'detail'; } catch {}
  $('v').srcObject = stream;
  if (sender) { try { await sender.replaceTrack(track); } catch {} }
}
async function wake() { try { if (!lock || lock.released) lock = await navigator.wakeLock?.request('screen'); } catch {} }
$('go').onclick = async () => {
  if (!navigator.mediaDevices?.getUserMedia) { ui('bad', T.err, T.https); return; }
  try { await camera(); } catch (e) { ui('bad', T.err, T.denied); return; }
  await wake();
  $('go').hidden = true; $('dim').hidden = false;
  connect();
};
function info() {
  const s = track.getSettings ? track.getSettings() : {};
  return { caps: track.getCapabilities ? track.getCapabilities() : {}, settings: s, label: track.label || '' };
}
function size() { const s = track?.getSettings?.() || {}; return s.width ? s.width + ' × ' + s.height : ''; }
function reply(m) { try { if (dc && dc.readyState === 'open') dc.send(JSON.stringify(m)); } catch {} }
async function onCtl(e) {
  let m = {}; try { m = JSON.parse(e.data); } catch { return; }
  if (m.type === 'apply') {
    let ok = false;
    try { await track.applyConstraints({ advanced: [m.adv || {}] }); ok = true; } catch {}
    reply({ type: 'reply', id: m.id, ok, ...info() });
  } else if (m.type === 'get') reply({ type: 'reply', id: m.id, ok: true, ...info() });
  else if (m.type === 'still') still(m).catch((err) => reply({ type: 'still-error', id: m.id, error: String(err && err.message || err) }));
}
// Messbild: n neue Kamerabilder direkt vom Sensor (nicht aus dem komprimierten Videostrom), als Helligkeit
// gemittelt und als JPEG hoher Qualität in Stücken über den Datenkanal geschickt.
let cv = null, g = null;
function nextFrame(v) {
  return new Promise((r) => {
    let done = false; const fin = () => { if (!done) { done = true; r(); } };
    if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(fin);
    setTimeout(fin, 120);
  });
}
async function still(m) {
  const v = $('v'), w = v.videoWidth, h = v.videoHeight, n = Math.max(1, Math.min(4, m.n || 1));
  if (!w || !h) throw new Error('kein Bild');
  if (!cv || cv.width !== w || cv.height !== h) { cv = document.createElement('canvas'); cv.width = w; cv.height = h; g = cv.getContext('2d', { willReadFrequently: true }); }
  const acc = n > 1 ? new Uint16Array(w * h) : null;
  let img = null;
  for (let k = 0; k < n; k++) {
    await nextFrame(v);
    g.drawImage(v, 0, 0, w, h);
    img = g.getImageData(0, 0, w, h);
    if (acc) { const d = img.data; for (let i = 0, j = 0; j < acc.length; i += 4, j++) acc[j] += (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8; }
  }
  if (acc) { const d = img.data; for (let i = 0, j = 0; j < acc.length; i += 4, j++) { const y = Math.round(acc[j] / n); d[i] = d[i + 1] = d[i + 2] = y; } g.putImageData(img, 0, 0); }
  const blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', m.q || 0.95));
  const buf = new Uint8Array(await blob.arrayBuffer());
  reply({ type: 'still-begin', id: m.id, size: buf.length, w, h });
  const CH = 16384;
  for (let o = 0; o < buf.length; o += CH) {
    while (dc.bufferedAmount > 1 << 20) await wait(5);
    dc.send(buf.subarray(o, o + CH));
  }
  reply({ type: 'still-end', id: m.id });
}
async function post(path, body) {
  const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return r.ok ? r.json() : null;
}
function gathered(p, ms) {
  if (p.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((r) => { const t = setTimeout(r, ms); p.addEventListener('icegatheringstatechange', () => { if (p.iceGatheringState === 'complete') { clearTimeout(t); r(); } }); });
}
function again(ms) { const my = gen; clearTimeout(retry); retry = setTimeout(() => { if (my === gen) connect(); }, ms); }
async function connect() {
  const my = ++gen;
  clearTimeout(retry);
  try { pc?.close(); } catch {}
  ui('wait', T.connecting, '', size());
  pc = new RTCPeerConnection({ iceServers: [] });
  const p = pc;
  const tr = p.addTransceiver(track, { direction: 'sendonly', streams: [stream], sendEncodings: [{ maxBitrate: 12000000, maxFramerate: 30 }] });
  sender = tr.sender;
  // H.264 zuerst: Hardware-Kodierung im Handy und Hardware-Dekodierung im Rechner
  try {
    const all = RTCRtpSender.getCapabilities('video').codecs, h264 = all.filter((c) => /h264/i.test(c.mimeType));
    if (h264.length && tr.setCodecPreferences) tr.setCodecPreferences([...h264, ...all.filter((c) => !/h264/i.test(c.mimeType))]);
  } catch {}
  dc = p.createDataChannel('ctl');
  dc.onopen = () => reply({ type: 'hello', ...info(), ua: navigator.userAgent });
  dc.onmessage = onCtl;
  p.onconnectionstatechange = () => {
    if (my !== gen) return;
    const s = p.connectionState;
    if (s === 'connected') {
      ui('ok', T.connected, T.connectedText, size());
      // Auflösung halten (Muster brauchen Schärfe), lieber Bilder auslassen
      try { const prm = sender.getParameters(); prm.degradationPreference = 'maintain-resolution'; sender.setParameters(prm).catch(() => {}); } catch {}
    } else if (s === 'failed' || s === 'closed') { ui('bad', T.lost, T.lostText); again(1500); }
    else if (s === 'disconnected') { ui('wait', T.lost, T.lostText); again(4000); }
  };
  try {
    await p.setLocalDescription(await p.createOffer());
    await gathered(p, 3000);
    if (my !== gen) return;
    const r = await post('/offer', { sdp: p.localDescription.sdp });
    if (!r?.id) { ui('wait', T.wait, T.waitText); return again(2000); }
    for (let i = 0; i < 150 && my === gen; i++) {
      const a = await fetch(base + '/answer?id=' + r.id, { cache: 'no-store' }).then((x) => (x.ok ? x.json() : null)).catch(() => null);
      if (!a) break;
      if (a.sdp) { await p.setRemoteDescription({ type: 'answer', sdp: a.sdp }); return; }
      await wait(300);
    }
    if (my === gen) { ui('wait', T.wait, T.waitText); again(2000); }
  } catch (e) { if (my === gen) { ui('wait', T.wait, T.waitText); again(2000); } }
}
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible' || !stream) return;
  await wake();
  // iOS hält die Kamera im Hintergrund an: neu holen und ohne neue Verbindung austauschen
  if (track?.readyState === 'ended') { try { await camera(); } catch {} }
  if (!pc || pc.connectionState !== 'connected') connect();
});
</script></body></html>`;
