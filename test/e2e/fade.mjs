// Übergänge zwischen Videos, Helligkeit und „Schwarz“ am Ausgang (eigener App-Start).
// Aufruf: xvfb-run -a -s "-screen 0 1920x1080x24" node test/e2e/fade.mjs [ausgabeordner]
import path from 'node:path';
import fs from 'node:fs';
import { root, launchApp, skipOnboarding, calibrateDemo, openOutputA, finish } from './lib/app.mjs';
const outDir = process.argv[2] || path.join(root, 'test-output');
fs.mkdirSync(outDir, { recursive: true });
const { app, win, errors } = await launchApp();
const check = (ok, text) => { if (!ok) errors.push(`error: ${text}`); };
const ev = (fn, arg) => win.evaluate(fn, arg);
const until = (w, fn, text, arg = null) => w.waitForFunction(fn, arg, { timeout: 15000 }).catch(() => errors.push(`error: ${text}`));
await skipOnboarding(win);
await calibrateDemo(win);
const out = await openOutputA(app, win, errors);
await ev((f) => { window.__app.goMode('output'); window.__app.addVideos(f); }, ['testvideo.mp4', 'testvideo2.mp4'].map((f) => path.join(root, 'test/fixtures', f)));
await win.waitForFunction(() => window.__app.S.project.playback.items.every((it) => it.duration > 0), null, { timeout: 15000 });

/** Bild des Ausgangs als 96 × 54 Farbwerte. */
async function grab(name) {
  await out.waitForTimeout(700); // Sprung im Video und Zeichnen abwarten
  const png = await out.screenshot(name ? { path: path.join(outDir, `fade-${name}.png`) } : {});
  return out.evaluate(async (b64) => {
    const bmp = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0))]));
    const c = new OffscreenCanvas(96, 54), g = c.getContext('2d', { willReadFrequently: true });
    g.imageSmoothingQuality = 'high';
    g.drawImage(bmp, 0, 0, 96, 54);
    return [...g.getImageData(0, 0, 96, 54).data].filter((_, i) => i % 4 < 3);
  }, png.toString('base64'));
}
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const diff = (a, b) => mean(a.map((x, i) => Math.abs(x - b[i])));
/** Angehalten an einer Stelle zeigen. from = laufender Übergang. */
const still = (t, from) => ev(([tt, f]) => { const { S, refresh } = window.__app; S.play = { playing: false, startedAt: Date.now(), pausedAt: tt, loop: true, ...(f ? { from: f } : {}) }; refresh(); }, [t, from]);
const set = (o) => ev((x) => { Object.assign(window.__app.S.project.playback, x); window.__app.refresh(); }, o);

// 1. Mitte des Übergangs = Mittel aus beiden Bildern, gerechnet am fertigen Projektorbild
await set({ transition: 'fade', fadeS: 1 });
const t0 = await ev(() => window.__app.S.project.playback.items[0].duration - 1); // Beginn des zweiten Videos
await still(1.5); const A = await grab('a');
await still(t0 + 0.5); const B = await grab('b');
await still(t0 + 0.5, { index: 0, local: 1, t0 }); const M = await grab('mitte');
const want = A.map((x, i) => (x + B[i]) / 2);
console.log('Übergang:', { laengen: await ev(() => window.__app.S.project.playback.items.map((it) => it.duration)), a: mean(A).toFixed(1), b: mean(B).toFixed(1), unterschied: diff(A, B).toFixed(1), fehler: diff(M, want).toFixed(2) });
check(diff(A, B) > 5, 'Testbilder A und B unterscheiden sich nicht');
check(diff(M, want) < 1.5, 'Mitte des Übergangs ist nicht das Mittel beider Bilder');
await set({ transition: 'black' });
check(mean(await grab()) < 1, 'Übergang über Schwarz ist in der Mitte nicht schwarz');
await set({ transition: 'fade' });

// 2. Helligkeit dimmt die Wiedergabe, nicht die Testbilder
await still(1.5); await set({ master: 0.5 });
check(diff(await grab('halb'), A.map((x) => x / 2)) < 1.5, 'Helligkeit 50 % halbiert das Signal nicht');
await ev(() => { window.__app.S.project.view.outputMode = 'white'; window.__app.refresh(); });
const white = mean(await grab());
await set({ master: 1 });
check(Math.abs(mean(await grab()) - white) < 1, 'Helligkeit verändert Testbilder');

// 3. Taste 0: weich auf Schwarz, auch Testbilder, und zurück
await ev(() => document.activeElement?.blur());
await win.keyboard.press('0');
await out.waitForTimeout(900);
check(mean(await grab('schwarz')) < 0.5, 'Taste 0 schaltet den Ausgang nicht schwarz');
check((await win.getAttribute('#btnBlack', 'aria-pressed')) === 'true', 'Knopf „Schwarz“ zeigt den Zustand nicht');
await win.keyboard.press('0');
await out.waitForTimeout(900);
check(Math.abs(mean(await grab()) - white) < 1, 'Bild kommt nach „Schwarz“ nicht wieder');
await ev(() => { window.__app.S.project.view.outputMode = 'video'; window.__app.refresh(); });

await set({ loop: false, fadeS: 1.5 }); // sonst folgt gleich der nächste Übergang zum Listenanfang
// Nur ein Projektor: ohne Grafikkarte (CI) dauert ein Bild aller vier fast eine halbe Sekunde
await ev(() => { window.__app.S.dark = new Set(['P2', 'P3', 'P4']); window.__app.refresh(); });
// 4. Laufend: beide Videos laufen im Übergang, danach nur noch das neue. Von selbst und nach Klick.
const watch = () => out.evaluate(() => new Promise((res) => {
  const o = window.__out, seen = { mix: 0, both: 0, draws: 0 }, end = performance.now() + 4000;
  let last = o.thumb.prevDraw;
  const id = setInterval(() => {
    if (o.mixing) { seen.mix++; if (o.player.players.every((p) => !p.el.paused)) seen.both++; }
    if (o.thumb.prevDraw !== last) { last = o.thumb.prevDraw; if (o.mixing) seen.draws++; }
    if (performance.now() > end) { clearInterval(id); res({ ...seen, frameMs: o.thumb.frameMs, src: o.video.currentSrc.split('/').pop(), laufend: o.player.players.filter((p) => !p.el.paused).length, mixing: o.mixing }); }
  }, 20);
}));
// Beobachtung beginnt vor dem Start, damit ein langsamer Rechner den Übergang nicht verpasst
let run = watch();
await ev(() => { const { S, setPlay } = window.__app; S.play = { playing: false, startedAt: 0, pausedAt: S.project.playback.items[0].duration - 2, loop: false }; setPlay('play'); });
const auto = await run;
await ev(() => { const { S, setPlay } = window.__app; S.play = { playing: false, startedAt: 0, pausedAt: 0.2, loop: false }; setPlay('play'); });
await win.waitForTimeout(400);
run = watch();
await win.click('#playlist .pl-row:nth-child(2) .pl-name');
const hand = await run;
console.log('Laufend:', { auto, hand });
for (const [k, r] of Object.entries({ auto, hand })) {
  check(r.mix > 0 && r.both > 0 && r.draws > 0, `Übergang (${k}) läuft nicht`);
  check(r.src === 'testvideo2.mp4' && !r.mixing, `Nach dem Übergang (${k}) falsches Video`);
}

// 5. Ton: im Übergang beide Quellen anteilig, danach nur die neue
await ev(() => { const { S, setPlay, refresh } = window.__app; S.project.audio.enabled = true; S.play = { playing: false, startedAt: 0, pausedAt: S.project.playback.items[0].duration - 1.6, loop: false }; setPlay('play'); refresh(); });
const gains = await ev(() => new Promise((res) => {
  const { audio } = window.__app, seen = [], end = performance.now() + 3000;
  const id = setInterval(() => {
    if (audio.ctx) seen.push(audio.player.players.map((p) => audio.sources.get(p.el)?.fade.gain.value ?? 1));
    if (performance.now() > end) { clearInterval(id); res(seen); }
  }, 30);
}));
check(gains.some(([a, b]) => a > 0.15 && a < 0.95 && b > 0.15 && b < 0.95), 'Ton blendet nicht über');

// 6. Oberfläche und Rückgängig
await ev(() => { window.__app.setPlay('pause'); window.__app.S.project.audio.enabled = false; window.__app.refresh(); });
await win.waitForSelector('#selTransition');
await win.selectOption('#selTransition', 'black');
await win.waitForTimeout(300);
await ev(() => { document.activeElement?.blur(); document.getElementById('timeline').closest('.group').scrollIntoView({ block: 'center' }); });
await win.waitForTimeout(200);
await win.screenshot({ path: path.join(outDir, 'fade-ui.png') });
check((await ev(() => window.__app.S.project.playback.transition)) === 'black', 'Übergang lässt sich nicht wählen');
await ev(() => window.__app.undo());
check((await ev(() => window.__app.S.project.playback.transition)) === 'fade', 'Übergang nicht rückgängig');

// 7. Video und generatives Muster: Mitte = Mittel beider Bilder, in beide Richtungen
await ev(async () => {
  const { S, refresh } = window.__app, { makePattern } = await import('../shared/patterns.js');
  S.dark = new Set();
  const m = { ...makePattern('waves'), size: 1024, duration: 4 };
  S.project.playback.items = [S.project.playback.items[0], m];
  Object.assign(S.project.playback, { loop: true, fadeS: 1, transition: 'fade' });
  refresh();
});
const mid = (a, b) => a.map((x, i) => (x + b[i]) / 2);
await still(1.5); const V = await grab();
await still(3.5); const P = await grab('muster');
await still(3.5, { index: 0, local: 1, t0: 3 }); const VP = await grab('video-muster');
await still(1.5, { index: 1, local: 0, t0: 1 }); const PV = await grab('muster-video');
await still(3); const P0 = await grab(); // Muster an Position 0; im Übergang oben steht es bei 0,5
await still(3.5); const P5 = await grab();
console.log('Muster:', { unterschied: diff(V, P).toFixed(1), videoMuster: diff(VP, mid(V, P)).toFixed(2), musterVideo: diff(PV, mid(V, P5)).toFixed(2), bewegt: diff(P0, P5).toFixed(2) });
check(diff(V, P) > 5 && diff(VP, mid(V, P)) < 1.5, 'Übergang Video zu Muster stimmt nicht');
check(diff(PV, mid(V, P5)) < 1.5, 'Übergang Muster zu Video stimmt nicht');

// 8. Standbilder: blenden wie Videos, untereinander und mit Video
await ev(() => {
  const { S, refresh } = window.__app, img = (id) => ({ src: `still:${id}`, name: id, kind: 'image', duration: 4, width: 4096, height: 4096 });
  S.project.playback.items = [S.project.playback.items[0], img('stars'), img('blue')];
  refresh();
});
const loaded = (id) => until(out, (x) => !!window.__out.stills.map.get(`still:${x}`)?.tex, `Standbild ${id} lädt nicht`, id);
await still(4); await loaded('stars'); await loaded('blue');
const S1 = await grab('bild');
await still(7.5); const S2 = await grab();
await still(4, { index: 0, local: 1, t0: 3.5 }); const VS = await grab('video-bild');
await still(1.5, { index: 1, local: 0, t0: 1 }); const SV = await grab();
await still(7.5, { index: 1, local: 0, t0: 7 }); const SS = await grab('bild-bild');
console.log('Standbilder:', { unterschied: diff(S1, S2).toFixed(1), videoBild: diff(VS, mid(V, S1)).toFixed(2), bildVideo: diff(SV, mid(V, S1)).toFixed(2), bildBild: diff(SS, mid(S1, S2)).toFixed(2) });
check(diff(S1, S2) > 5 && diff(SS, mid(S1, S2)) < 1.5, 'Übergang zwischen Standbildern stimmt nicht');
check(diff(VS, mid(V, S1)) < 1.5 && diff(SV, mid(V, S1)) < 1.5, 'Übergang zwischen Video und Standbild stimmt nicht');
await finish(app, errors);
