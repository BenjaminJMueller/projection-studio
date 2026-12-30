// Vollbild-Ausgabe auf einem Bildschirm (z. B. 4K-HDMI mit 4 Projektor-Quadranten).
// Zeichnet nur bei Änderungen neu (spart GPU, wenn TD parallel läuft).
import * as THREE from 'three';
import { buildModel, applySolutionToCamera, makeUvGridTexture, wallMaterial, makeOverlapCheckMaterial } from '../shared/scene.js';
import { quadrantRect, cellName, cellCount } from '../shared/project.js';
import { renderMaskCanvas, maskActive } from '../shared/masks.js';
import { blackLevel, clockAt, fadeOf, playlistOf } from '../shared/playback.js';
import { isPattern } from '../shared/patterns.js';
import { PatternGPU } from '../shared/patterngpu.js';
import { PlaylistPlayer } from '../shared/playlistPlayer.js';
import { StillCache } from '../shared/stillcache.js';
import { STILL_PREFIX, stillById, isBeamerStill } from '../shared/stills.js';
import { isIdentity, makeWarp } from '../shared/warp.js';
import { drawWarpOverlay } from '../shared/warpdraw.js';
import { tr, setLang } from '../shared/i18n.js';
import { stripeRuns, focusValue } from '../shared/graycode.js';
import { pointState, overlayVisible, drawPointMarker } from '../shared/pointmarks.js';
import { BlendGPU, paramKey, blackKey } from '../shared/blendgpu.js';
import { lensFor } from '../core/lenses.js';
import { thumbInterval, ema } from '../shared/thumbpace.js';

// Rohe Farbwerte durchreichen: Video, Masken und Testbilder werden 1:1 ausgegeben.
THREE.ColorManagement.enabled = false;

const api = window.api;
const params = new URLSearchParams(location.search);
let outputId = params.get('name') || 'A';

const glCanvas = document.getElementById('gl');
const maskCanvas = document.getElementById('mask');
const ovCanvas = document.getElementById('overlay');
const renderer = new THREE.WebGLRenderer({ canvas: glCanvas, antialias: true });
renderer.autoClear = false;
renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
maskCanvas.style.display = 'none';
const ov = ovCanvas.getContext('2d');

const st = { thumbs: false, thumbsBig: false, pattern: null, project: null, dark: new Set(), black: null, activeId: null, activePointId: null, modelPath: null, model: null, mouse: null, play: null, warpEdit: false, markers: true, activeHandle: null, activePin: null };

// ---------------- GPU-Zusammensetzung pro Projektor: 3D-Bild -> Feinkorrektur -> Maske
const rts = new Map(); // projectorId -> WebGLRenderTarget
const maskTex = new Map(); // projectorId -> { canvas, tex, key }  eigene Masken
const blendRT = new Map(); // projectorId -> { rt, key }  Überblendung, direkt auf der GPU
const blackRT = new Map(); // projectorId -> { rt, key }  Schwarzwert-Ausgleich
const blendGPU = new BlendGPU(renderer);
const compCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
const compMat = new THREE.ShaderMaterial({
  glslVersion: THREE.GLSL3,
  uniforms: {
    tScene: { value: null }, tMask: { value: null }, uMaskOn: { value: 0 }, tBlend: { value: null }, uBlendOn: { value: 0 },
    tWarp: { value: null }, uWarpOn: { value: 0 },
    tBlack: { value: null }, uBlackOn: { value: 0 }, uGamma: { value: 2.2 }, uLevel: { value: 1 },
  },
  vertexShader: 'out vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
  fragmentShader: `precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D tScene;
uniform sampler2D tMask;
uniform int uMaskOn;
uniform sampler2D tBlend;
uniform int uBlendOn;
uniform sampler2D tWarp; // Verschiebung Quelle - Ziel, aus inverseMap()
uniform int uWarpOn;
uniform sampler2D tBlack; // Schwarzwert-Ausgleich: Anhebung als Anteil von Weiß (linear)
uniform int uBlackOn;
uniform float uGamma;
uniform float uLevel; // Gesamthelligkeit und Schwarz
void main() {
  vec2 q = vec2(vUv.x, 1.0 - vUv.y);
  vec2 p = uWarpOn == 1 ? q + texture(tWarp, q).rg : q;
  if (any(lessThan(p, vec2(0.0))) || any(greaterThan(p, vec2(1.0)))) { outColor = vec4(0.0, 0.0, 0.0, 1.0); return; }
  vec2 s = vec2(p.x, 1.0 - p.y);
  vec4 c = texture(tScene, s);
  float m = 1.0;
  if (uMaskOn == 1) m *= texture(tMask, s).r;
  if (uBlendOn == 1) m *= texture(tBlend, s).r;
  c.rgb *= m * uLevel;
  float lift = uBlackOn == 1 ? texture(tBlack, s).r : 0.0;
  // Schwarz anheben, Weiß bleibt Weiß. Gerechnet in Licht (linear), nicht in Signalwerten.
  if (lift > 0.0) c.rgb = pow(lift + (1.0 - lift) * pow(max(c.rgb, 0.0), vec3(uGamma)), vec3(1.0 / uGamma));
  // Dithering gegen Stufen in weichen Verläufen (nur wo die Maske oder die Anhebung wirkt)
  if (m < 0.999 || lift > 0.0) c.rgb += (fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) / 255.0;
  outColor = vec4(c.rgb, 1.0);
}`,
  depthTest: false, depthWrite: false,
});
const compScene = new THREE.Scene();
compScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), compMat));

function rtFor(id, w, h) {
  let rt = rts.get(id);
  w = Math.max(1, Math.round(w)); h = Math.max(1, Math.round(h));
  if (!rt) { rt = new THREE.WebGLRenderTarget(w, h, { samples: 4 }); rts.set(id, rt); }
  else if (rt.width !== w || rt.height !== h) rt.setSize(w, h);
  return rt;
}

/** Eigene Masken eines Projektors als Textur, nur bei Änderung neu. null ohne aktive Masken. */
function maskFor(p) {
  if (!p.masks?.some(maskActive)) return null;
  const key = `${p.resolution}|${keyOf(p.masks)}`;
  let m = maskTex.get(p.id);
  if (m && m.key === key) return m.tex;
  if (!m) {
    const canvas = document.createElement('canvas');
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.NoColorSpace;
    m = { canvas, tex, key: '' };
    maskTex.set(p.id, m);
  }
  const W = Math.round(p.resolution[0] / 2), H = Math.round(p.resolution[1] / 2);
  m.canvas.width = W; m.canvas.height = H;
  const g = m.canvas.getContext('2d');
  g.drawImage(renderMaskCanvas(p.masks, p.resolution[0], p.resolution[1], 0.25), 0, 0, W, H);
  m.key = key;
  m.tex.needsUpdate = true;
  return m.tex;
}
/**
 * Überblendmaske eines Projektors (halbe Auflösung, Half Float), live aus den Reglern.
 * Neu gezeichnet wird nur, wenn sich Kalibrierung oder Regler ändern; das kostet einen Zeichenaufruf.
 */
function blendFor(p) {
  if (!st.model || !st.blendKey) return null;
  const key = st.blendKey;
  let b = blendRT.get(p.id);
  const W = Math.max(1, Math.round(p.resolution[0] / 2)), H = Math.max(1, Math.round(p.resolution[1] / 2));
  if (!b) {
    b = { rt: new THREE.WebGLRenderTarget(W, H, { type: THREE.HalfFloatType, depthBuffer: true }), key: '' };
    b.rt.texture.colorSpace = THREE.NoColorSpace;
    blendRT.set(p.id, b);
  } else if (b.rt.width !== W || b.rt.height !== H) { b.rt.setSize(W, H); b.key = ''; }
  if (b.key !== key) {
    if (!blendGPU.renderMask(p.id, b.rt)) return null;
    b.key = key;
  }
  return b.rt.texture;
}

/** Schwarzwert-Anhebung eines Projektors (halbe Auflösung, Half Float), neu nur bei Änderung. null = aus. */
function blackFor(p) {
  if (!st.model || !st.blackKey) return null;
  const key = st.blackKey;
  let b = blackRT.get(p.id);
  const W = Math.max(1, Math.round(p.resolution[0] / 2)), H = Math.max(1, Math.round(p.resolution[1] / 2));
  if (!b) {
    b = { rt: new THREE.WebGLRenderTarget(W, H, { type: THREE.HalfFloatType, depthBuffer: true, samples: 4 }), key: '' };
    b.rt.texture.colorSpace = THREE.NoColorSpace;
    blackRT.set(p.id, b);
  } else if (b.rt.width !== W || b.rt.height !== H) { b.rt.setSize(W, H); b.key = ''; }
  if (b.key !== key) {
    if (!blendGPU.renderBlack(p.id, b.rt)) return null;
    b.key = key;
  }
  return b.rt.texture;
}

const scene = new THREE.Scene();
const cam = new THREE.PerspectiveCamera();
let mesh, lines, gridTex, planarGeom;
const mats = {
  black: new THREE.MeshBasicMaterial({ color: 0x000000, side: THREE.DoubleSide }),
  white: new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide }),
  grid: null,
  overlap: makeOverlapCheckMaterial(), // Prüfbild Überlappung: Raster in Projektorfarbe, ohne Überblendung
  video: new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide }),
  still: new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide }), // Standbild als Testbild
  // Übergang: zwei Bilder mit ihren Anteilen. Nur während des Übergangs in Gebrauch.
  mix: new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3, side: THREE.DoubleSide,
    uniforms: { tA: { value: null }, tB: { value: null }, uA: { value: new THREE.Matrix3() }, uB: { value: new THREE.Matrix3() }, uW: { value: new THREE.Vector2(1, 0) } },
    vertexShader: `uniform mat3 uA; uniform mat3 uB; out vec2 vA; out vec2 vB;
void main() { vA = (uA * vec3(uv, 1.0)).xy; vB = (uB * vec3(uv, 1.0)).xy; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: `precision highp float;
in vec2 vA; in vec2 vB; out vec4 outColor;
uniform sampler2D tA; uniform sampler2D tB; uniform vec2 uW;
void main() { outColor = vec4(texture(tA, vA).rgb * uW.x + texture(tB, vB).rgb * uW.y, 1.0); }`,
  }),
};

// ---------------- Standbilder: im Hintergrund gezeichnet bzw. dekodiert, dann einmal auf die GPU geladen (schon
// beim Vorladen, nicht erst beim Wechsel). Danach kosten sie nichts mehr.
const stills = new StillCache({
  max: Math.min(4096, renderer.capabilities.maxTextureSize), flip: true,
  onReady(e) {
    const t = new THREE.Texture(e.image);
    t.flipY = false; // kommt schon gespiegelt an, bei ImageBitmap wirkt flipY nicht
    t.colorSpace = THREE.NoColorSpace;
    t.anisotropy = 8;
    t.needsUpdate = true;
    renderer.initTexture(t);
    e.tex = t;
    syncVideo();
    draw();
  },
  onDrop(e) { e.tex?.dispose(); },
});

// ---------------- Video (Playlist, siehe shared/playlistPlayer.js)
const textures = new Map();
const player = new PlaylistPlayer(() => {
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  v.preload = 'auto';
  v.crossOrigin = 'anonymous';
  const tex = new THREE.VideoTexture(v);
  tex.colorSpace = THREE.NoColorSpace;
  textures.set(v, tex);
  v.addEventListener('loadedmetadata', () => { syncVideo(); draw(); });
  v.addEventListener('seeked', () => { tex.needsUpdate = true; if (v === video || mixing) draw(false); });
  v.addEventListener('loadeddata', () => { tex.needsUpdate = true; if (mixing) draw(false); });
  v.requestVideoFrameCallback(function cb(now, meta) {
    if (v === video && !player.still) {
      const pb = st.project?.playback;
      if (pb?.precise) player.frameSync(v, meta, pb, st.play, outputDelay());
      onFrame(now);
    }
    v.requestVideoFrameCallback(cb);
  });
  return v;
}, () => { video = player.el; draw(false); }, stills);
let video = player.el;
mats.video.map = textures.get(video);

// ---------------- Generative Muster (shared/patterns.js): die Grafikkarte rechnet das Bild aus der gemeinsamen Uhr
const patterns = new PatternGPU(renderer);
/** Aktueller Eintrag der Playlist mit Position, null ohne Wiedergabe. */
function currentEntry() {
  if (st.project?.view.outputMode !== 'video' || !st.play) return null;
  const items = playlistOf(st.project.playback);
  if (!items.length) return null;
  const c = clockAt(items, st.play, Date.now() - outputDelay(), fadeOf(st.project.playback));
  return { ...c, item: items[c.index] };
}
/** Bild eines Eintrags als Textur: gerechnetes Muster, Standbild oder Video. slot: 0 oder 1, im Übergang sind zwei zu sehen. */
function textureOf({ item, local, looping, el, still }, slot = 0) {
  return isPattern(item) ? patterns.texture(item, local, looping, slot) : still?.tex || textures.get(el || video);
}
// Muster haben keine Videobilder als Takt: solange eines läuft, zeichnet diese Schleife (höchstens 60 Bilder/s)
let patternRaf = 0, lastPatternDraw = 0;
const patternRunning = () => !!st.play?.playing && !st.pattern && hasPattern(currentEntry());
/** Ist gerade ein Muster zu sehen, auch als ausgehender Teil eines Übergangs? */
const hasPattern = (e) => !!e && (isPattern(e.item) || (!!e.from && isPattern(playlistOf(st.project.playback)[e.from.index])));
function patternLoop(now) {
  patternRaf = 0;
  if (!patternRunning()) return syncVideo(); // gleich weiter mit dem nächsten Eintrag
  const cap = st.project.playback.fps || 60;
  if (now - lastPatternDraw >= 1000 / cap - 4) { lastPatternDraw = now; draw(false); }
  patternRaf = requestAnimationFrame(patternLoop);
}

/** Auf die gemeinsame Uhr abgleichen. Läuft alle 250 ms und bei jeder Zustandsänderung. */
function syncVideo() {
  if (st.project?.view.outputMode !== 'video') return player.stop();
  player.sync(st.project.playback, st.play, 0, outputDelay());
}
player.onMix = (loc) => {
  if (loc.from && !mixing) draw(false);
  if (!patternRaf && patternRunning()) { patternRaf = requestAnimationFrame(patternLoop); draw(false); }
};
/** Verzögerung dieses Ausgangs in ms (Präzise Synchronisierung). */
function outputDelay() {
  const pb = st.project?.playback;
  if (!pb?.precise) return 0;
  return Number(st.project.outputs.find((o) => o.id === outputId)?.delayMs) || 0;
}
setInterval(syncVideo, 250);
// Bildrate begrenzen (Wiedergabe → Bildrate): Videobilder, die zu früh kommen, werden ausgelassen.
let lastVideoDraw = 0;
function onFrame(now) {
  const cap = st.project?.playback?.fps || 0;
  if (!cap || now - lastVideoDraw >= 1000 / cap - 4) { lastVideoDraw = now; draw(false); }
  // Ende des Eintrags: sofort weiter, nicht erst beim nächsten Abgleich
  if (video.duration > 0 && video.currentTime >= video.duration - 0.06 && !video.loop) syncVideo();
}

/** Planare Abbildung von oben (Draufsicht): Norden (−z) oben, Grundriss füllt das Video. */
function planarGeometry() {
  if (planarGeom) return planarGeom;
  const g = st.model.geometry.clone();
  g.computeBoundingBox();
  const b = g.boundingBox, P = g.attributes.position;
  const sx = b.max.x - b.min.x || 1, sz = b.max.z - b.min.z || 1;
  const uv = new Float32Array(P.count * 2);
  for (let i = 0; i < P.count; i++) {
    uv[i * 2] = (P.getX(i) - b.min.x) / sx;
    uv[i * 2 + 1] = 1 - (P.getZ(i) - b.min.z) / sz;
  }
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return (planarGeom = g);
}
/** Video drehen (Wiedergabe → Drehen, im Uhrzeigersinn): nur die Texturmatrix, kostet nichts. */
function rotateVideo(t) {
  const r = -(((Number(st.project.playback?.rotate) || 0) % 360) * Math.PI) / 180;
  if (t && t.rotation !== r) { t.center.set(0.5, 0.5); t.rotation = r; }
}
let mixing = false; // läuft gerade ein Übergang?
/** Material für den Videoinhalt: ein Bild, im Übergang zwei Texturen mit ihren Anteilen. */
function videoMaterial() {
  const layers = player.layers(st.project.playback, st.play, outputDelay());
  mixing = player.mixing;
  const tex = layers.map(textureOf);
  tex.forEach(rotateVideo);
  if (!mixing) {
    if (mats.video.map !== tex[0]) { mats.video.map = tex[0]; mats.video.needsUpdate = true; }
    return mats.video;
  }
  const u = mats.mix.uniforms, b = layers.length > 1 ? 1 : 0;
  for (const t of tex) t.updateMatrix();
  u.tA.value = tex[0]; u.uA.value.copy(tex[0].matrix);
  u.tB.value = tex[b]; u.uB.value.copy(tex[b].matrix);
  u.uW.value.set(layers[0].w, b ? layers[1].w : 0);
  return mats.mix;
}
// Während Übergang und Abblende auch zwischen den Videobildern zeichnen (höchstens 30 × je Sekunde), sonst nur bei Änderungen.
let fadeRaf = 0;
const blackMoving = () => !!st.black && Date.now() - st.black.at < st.black.dur * 1000 && Date.now() >= st.black.at - 1000;
const fading = () => blackMoving() || (mixing && !!st.play?.playing && st.project?.view.outputMode === 'video');
function fadeLoop() {
  fadeRaf = 0;
  if (!fading()) return draw(false); // Endzustand
  const gap = Math.max(33, 1000 / (st.project?.playback?.fps || 60), 2 * (thumb.frameMs || 0)) - 4; // schwacher Rechner: seltener
  if (performance.now() - thumb.prevDraw >= gap) draw(false);
  fadeRaf = requestAnimationFrame(fadeLoop);
}
function keepFading() { if (!fadeRaf && fading()) fadeRaf = requestAnimationFrame(fadeLoop); }
const lineMat = new THREE.LineBasicMaterial({ color: 0xffffff });

function resize() {
  const dpr = window.devicePixelRatio || 1;
  const w = window.innerWidth, h = window.innerHeight;
  renderer.setPixelRatio(dpr);
  renderer.setSize(w, h, false);
  for (const c of [maskCanvas, ovCanvas]) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
  draw();
}
window.addEventListener('resize', resize);

async function ensureModel(path) {
  if (!path || path === st.modelPath) return;
  st.modelPath = path;
  const text = await api.readFile(path, 'utf8');
  st.model = buildModel(text);
  planarGeom = null;
  scene.clear();
  mesh = new THREE.Mesh(st.model.geometry, mats.black);
  lines = new THREE.LineSegments(st.model.edges, lineMat);
  scene.add(mesh, lines);
}

function myProjectors() {
  if (!st.project) return [];
  const out = st.project.outputs.find((o) => o.id === outputId);
  // Testausgang: nur der gewählte Projektor, im ganzen Bild
  // „Bild aus“ (Seitenleiste oder Taste B): dieser Projektor bleibt schwarz, auch im Testausgang
  if (out?.solo) return st.project.projectors.filter((p) => p.id === st.activeId && !st.dark.has(p.id)).map((p) => ({ p, rect: { x: 0, y: 0, w: 1, h: 1 } }));
  return st.project.projectors
    .filter((p) => p.output === outputId && p.enabled && !st.dark.has(p.id))
    .map((p) => ({ p, rect: quadrantRect(out, p.quadrant) }));
}

let queued = false, needFull = true;
/** full = false: nur 3D-Ebene (Videobilder). Masken und Overlay werden nur bei Änderungen neu gezeichnet. */
function draw(full = true) {
  needFull ||= full;
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => { queued = false; const f = needFull; needFull = false; drawNow(f); });
}

// Leistung: Bilder pro Sekunde und Zeichenzeit, alle 2 s an das Hauptfenster
const perf = { frames: 0, ms: 0, since: performance.now(), dropped0: 0 };
const warpTex = new Map(); // projectorId -> { key, tex, on, fine }
// Vergleichsschlüssel je Objekt nur einmal bilden: Projektdaten kommen pro Nachricht als neue Objekte,
// zwischen zwei Nachrichten (z. B. bei jedem Videobild) bleibt es bei einem Nachschlagen.
const keyCache = new WeakMap();
function keyOf(obj) {
  if (!obj) return '';
  let k = keyCache.get(obj);
  if (k === undefined) { k = JSON.stringify(obj); keyCache.set(obj, k); }
  return k;
}
const WMAP_COARSE = [160, 90], WMAP_FINE = [480, 270];
const warpWorker = new Worker(new URL('./warpWorker.js', import.meta.url), { type: 'module' });
const warpBusy = new Map(); // projectorId -> { key, size } gerade in Arbeit
const warpNext = new Map(); // projectorId -> nächster Auftrag, falls noch einer läuft
const warpTimers = new Map();
/**
 * Umkehrtabelle der Feinkorrektur als Textur (RG, Half Float, linear gefiltert), nur bei Änderung neu
 * und im Hintergrund-Thread. Während des Ziehens grob (schnell), kurz danach fein (Fehler unter 0,2 px).
 * Bis die neue Tabelle da ist, bleibt die vorige sichtbar.
 */
function warpTextureFor(p) {
  const wp = p.warp;
  const key = keyOf(wp);
  let c = warpTex.get(p.id);
  if (c && c.key === key) return c;
  if (c?.pending !== key) {
    const on = !isIdentity(wp);
    c = { ...(c || {}), pending: key, key: on ? c?.key : key, on: on ? !!c?.on : false };
    warpTex.set(p.id, c);
    if (on) {
      requestWarp(p.id, key, wp, WMAP_COARSE);
      clearTimeout(warpTimers.get(p.id));
      warpTimers.set(p.id, setTimeout(() => { if (warpTex.get(p.id)?.pending === key) requestWarp(p.id, key, wp, WMAP_FINE); }, 300));
    }
  }
  return c;
}
function requestWarp(id, key, warp, [mw, mh]) {
  const job = { id, key, warp, mw, mh };
  if (warpBusy.get(id)) { warpNext.set(id, job); return; } // nur der neueste wartende Auftrag zählt
  warpBusy.set(id, true);
  warpWorker.postMessage(job);
}
warpWorker.onmessage = (e) => {
  const { id, key, mw, mh, half } = e.data;
  warpBusy.set(id, false);
  const next = warpNext.get(id);
  if (next) { warpNext.delete(id); requestWarp(next.id, next.key, next.warp, [next.mw, next.mh]); }
  const c = warpTex.get(id);
  if (!c || c.pending !== key) return; // veraltet
  let tex = c.tex;
  if (tex && (tex.image.width !== mw || tex.image.height !== mh)) { tex.dispose(); tex = null; }
  if (!tex) {
    tex = new THREE.DataTexture(half, mw, mh, THREE.RGFormat, THREE.HalfFloatType);
    tex.magFilter = tex.minFilter = THREE.LinearFilter;
    tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.colorSpace = THREE.NoColorSpace;
  } else tex.image.data = half;
  tex.needsUpdate = true;
  warpTex.set(id, { ...c, key, tex, on: true });
  draw(false);
};

function reportPerf() {
  const now = performance.now(), dt = (now - perf.since) / 1000;
  if (dt < 2) return;
  const q = video?.getVideoPlaybackQuality?.();
  const dropped = q ? q.droppedVideoFrames - perf.dropped0 : 0;
  const playing = st.project?.view.outputMode === 'video' && !!st.play?.playing && !player.still;
  api.sendOutputEvent({ type: 'stats', outputId, playing, fps: perf.frames / dt, ms: perf.frames ? perf.ms / perf.frames : 0, dropped: playing ? Math.max(0, dropped) : 0 });
  if (playing && dropped > 0) thumb.calmUntil = now + 4000; // Video verliert Bilder: Vorschau eine Weile drosseln
  perf.frames = 0; perf.ms = 0; perf.since = now; perf.dropped0 = q ? q.droppedVideoFrames : 0;
}

function drawNow(full = true) {
  const t0 = performance.now();
  drawFrame(full);
  const t1 = performance.now();
  perf.frames++; perf.ms += t1 - t0;
  // für den Vorschau-Takt: Zeichenzeit und (bei laufendem Zeichnen) Bildabstand mitteln
  thumb.frameMs = ema(thumb.frameMs, t1 - t0, 0.1);
  const gap = t0 - thumb.prevDraw;
  if (gap > 4 && gap < 70) thumb.budgetMs = ema(thumb.budgetMs, gap, 0.05);
  thumb.prevDraw = t0;
  reportPerf();
  thumbAfterDraw();
  keepFading();
}

// ---------------- Kleine Vorschau fürs Hauptfenster („Ausgänge live“)
// Nur wenn sich etwas geändert hat, und so oft, wie es die Ausgabe hergibt: 10 Bilder/s ohne Last, bis
// hinunter auf 2 Bilder/s, wenn das Zeichnen knapp wird oder das Video Bilder verliert (thumbpace.js). Das Bild wird auf der
// GPU aus den fertigen Projektorbildern verkleinert zusammengesetzt (640 px) und ohne Warten
// zurückgelesen (Pixel-Buffer mit Fence): kein Kopieren des ganzen 4K-Bilds, kein Anhalten der Ausgabe.
// Das Overlay (Punkte, Rahmen, Testbilder) wird nur dazugenommen, wenn darauf etwas zu sehen ist.
const THUMB_GPU_W = 640;
const thumb = { canvas: document.createElement('canvas'), big: document.createElement('canvas'), ovSmall: document.createElement('canvas'), last: -1e9, timer: 0, pending: false, reading: false, rt: null,
  cost: null, frameMs: null, budgetMs: 1000 / 30, prevDraw: -1e9, calmUntil: 0, lastDraw: 0 };
/** Breite des JPEG: klein für die Seitenleiste, größer, wenn die Vorschau groß angezeigt wird (Retina). */
const thumbWidth = () => (st.thumbsBig ? 640 : 384);
function thumbGap() {
  return thumbInterval({ cost: thumb.cost ?? 0, frameMs: thumb.frameMs ?? 0, budgetMs: thumb.budgetMs, dropping: performance.now() < thumb.calmUntil });
}
const comps = []; // zuletzt gezeichnete Projektorbilder: { tex, mask, blend, warp, rect }
let ovInk = false; // steht gerade etwas im Overlay?
function thumbAfterDraw() {
  if (!st.thumbs) return;
  const wait = thumbGap() - (performance.now() - thumb.last);
  if (wait <= 0 && !thumb.reading) return sendThumb();
  // zu früh: merken. Kommt bis kurz nach der Pause kein Bild mehr (Standbild), einmal nachzeichnen.
  // Bei laufendem Video übernimmt das nächste Bild.
  thumb.pending = true;
  thumb.lastDraw = performance.now();
  if (!thumb.timer) thumb.timer = setTimeout(thumbCheck, Math.max(0, wait) + 20);
}
function thumbCheck() {
  thumb.timer = 0;
  if (!st.thumbs || !thumb.pending) return;
  if (performance.now() - thumb.lastDraw > 80) draw(false); // Standbild: einmal nachzeichnen
  else thumb.timer = setTimeout(thumbCheck, 100); // es wird gerade gezeichnet, das nächste Bild nimmt es mit
}
/** Direkt nach drawFrame() im selben Bild aufrufen: setzt die Projektorbilder klein in ein eigenes Render-Target. */
function sendThumb() {
  const t0 = performance.now();
  thumb.last = t0;
  thumb.pending = false;
  const Wc = glCanvas.width, Hc = glCanvas.height;
  if (!Wc || !Hc) return;
  const TW = THUMB_GPU_W, TH = Math.max(1, Math.round((TW * Hc) / Wc));
  if (!thumb.rt) { thumb.rt = new THREE.WebGLRenderTarget(TW, TH, { depthBuffer: false }); thumb.rt.texture.colorSpace = THREE.NoColorSpace; }
  else if (thumb.rt.width !== TW || thumb.rt.height !== TH) thumb.rt.setSize(TW, TH);
  const rt = thumb.rt;
  const u = compMat.uniforms;
  rt.viewport.set(0, 0, TW, TH);
  renderer.setRenderTarget(rt);
  renderer.setClearColor(0x000000, 1);
  renderer.clear();
  for (const c of comps) {
    u.tScene.value = c.tex;
    u.uLevel.value = c.level;
    u.uMaskOn.value = c.mask ? 1 : 0; if (c.mask) u.tMask.value = c.mask;
    u.uBlendOn.value = c.blend ? 1 : 0; if (c.blend) u.tBlend.value = c.blend;
    u.uWarpOn.value = c.warp ? 1 : 0; if (c.warp) u.tWarp.value = c.warp;
    u.uBlackOn.value = c.black ? 1 : 0; if (c.black) u.tBlack.value = c.black;
    const { x, y, w, h } = c.rect;
    rt.viewport.set(Math.round(x * TW), Math.round((1 - y - h) * TH), Math.max(1, Math.round(w * TW)), Math.max(1, Math.round(h * TH)));
    renderer.setRenderTarget(rt); // übernimmt den Viewport des Render-Targets
    renderer.render(compScene, compCam);
  }
  rt.viewport.set(0, 0, TW, TH);
  renderer.setRenderTarget(null);
  // Overlay auf der GPU verkleinern (großes 2D-Canvas -> 640 px, ebenfalls GPU), gelesen wird später nur das kleine
  const withOverlay = ovInk;
  if (withOverlay) {
    const o = thumb.ovSmall;
    if (o.width !== TW || o.height !== TH) { o.width = TW; o.height = TH; }
    const og = o.getContext('2d');
    og.clearRect(0, 0, TW, TH);
    og.globalAlpha = Number(ovCanvas.style.opacity || 1);
    og.drawImage(ovCanvas, 0, 0, TW, TH);
    og.globalAlpha = 1;
  }
  const buf = new Uint8Array(TW * TH * 4);
  thumb.reading = true;
  const gl = renderer.getContext();
  const done = renderer.readRenderTargetPixelsAsync(rt, 0, 0, TW, TH, buf);
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null); // sonst schlagen andere readPixels-Aufrufe fehl, bis das Lesen fertig ist
  const syncMs = performance.now() - t0;
  done.then(() => {
    const t1 = performance.now();
    thumb.reading = false;
    if (!st.thumbs) return;
    // GL-Ursprung unten links: Zeilen umdrehen
    const img = new ImageData(TW, TH), row = TW * 4;
    for (let yy = 0; yy < TH; yy++) img.data.set(buf.subarray((TH - 1 - yy) * row, (TH - yy) * row), yy * row);
    const big = thumb.big;
    if (big.width !== TW || big.height !== TH) { big.width = TW; big.height = TH; }
    big.getContext('2d', { willReadFrequently: true }).putImageData(img, 0, 0);
    const w = Math.min(TW, thumbWidth()), h = Math.max(1, Math.round((w * Hc) / Wc)), c = thumb.canvas;
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    const g = c.getContext('2d', { willReadFrequently: true });
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'medium';
    g.drawImage(big, 0, 0, w, h);
    if (withOverlay) g.drawImage(thumb.ovSmall, 0, 0, w, h);
    api.sendOutputEvent({ type: 'thumb', outputId, url: c.toDataURL('image/jpeg', 0.72), w: Wc, h: Hc });
    thumb.cost = ema(thumb.cost, syncMs + performance.now() - t1);
  }, () => { thumb.reading = false; });
}

function drawFrame(full = true) {
  const Wc = glCanvas.width, Hc = glCanvas.height;
  renderer.setScissorTest(false);
  renderer.setClearColor(0x000000, 1);
  renderer.clear();
  comps.length = 0;
  if (full) {
    ov.setTransform(1, 0, 0, 1, 0, 0);
    ov.clearRect(0, 0, ovCanvas.width, ovCanvas.height);
    ovInk = false;
  }
  if (!st.project) return;
  // „Schwarz“ dunkelt alles ab, auch Testbilder und Markierungen; nur die Messmuster der Kamera nicht
  const dim = st.pattern ? 1 : blackLevel(st.black);
  if (ovCanvas.style.opacity !== String(dim)) ovCanvas.style.opacity = String(dim);
  if (st.pattern) { if (full) drawPattern(Wc, Hc); return; }
  const mode = st.project.view.outputMode;
  const showMask = st.project.view.showMask;
  // Standbild als Testbild: auf dem Modell oder („Projektorbild“) direkt im Signal
  const beamer = mode === 'still' && isBeamerStill(st.project.view.still);
  let still = null;
  if (mode === 'still' && !beamer && stillById(st.project.view.still)) {
    still = stills.get(STILL_PREFIX + st.project.view.still);
    if (still && mats.still.map !== still.tex) { mats.still.map = still.tex; mats.still.needsUpdate = true; }
  }
  const level = dim * (mode === 'video' ? Math.min(1, Math.max(0, st.project.playback?.master ?? 1)) : 1);
  const videoMat = mode === 'video' ? videoMaterial() : null;
  if (mode !== 'video') mixing = false;
  const dpr = renderer.getPixelRatio();
  for (const { p, rect } of myProjectors()) {
    const x = rect.x * Wc, y = rect.y * Hc, w = rect.w * Wc, h = rect.h * Hc;
    const active = p.id === st.activeId;
    // 3D-Inhalt durch die kalibrierte Kamera
    // Schwarzwert-Ausgleich: nur wo Schwarz zum Bild gehört (Wiedergabe und Schwarzbild), nicht in Testbildern
    const black = showMask && (mode === 'video' || mode === 'black') && p.solution && st.model ? blackFor(p) : null;
    if (p.solution && st.model && (mode !== 'black' || black) && mode !== 'ident' && !beamer) {
      applySolutionToCamera(cam, p.solution, st.model.radius / 200, st.model.radius * 20);
      const rt = rtFor(p.id, w, h);
      mesh.geometry = (mode === 'video' || mode === 'still') && st.project.playback?.mapping !== 'uv' ? planarGeometry() : st.model.geometry;
      if (still) rotateVideo(still.tex);
      const content = mode === 'video' ? videoMat : still ? mats.still : mode === 'white' ? mats.white : mode === 'grid' ? (mats.grid ||= new THREE.MeshBasicMaterial({ map: (gridTex ||= makeUvGridTexture()), side: THREE.DoubleSide })) : mode === 'overlap' ? mats.overlap : mats.black;
      if (mode === 'overlap') { mats.overlap.uniforms.uColor.value.set(p.color || '#ffffff'); mats.overlap.uniforms.uSpacing.value = st.model.radius / 40; }
      // Wände ausblenden: senkrechte Flächen schwarz zeichnen (sie verdecken weiter, was dahinter liegt)
      mesh.material = wallMaterial(content, mats.black, st.model, st.project.view.hideWalls);
      lines.visible = mode === 'edges';
      lineMat.color.set(active ? '#ffffff' : '#bbbbbb');
      // 1) 3D-Bild in eigenes Bild rendern
      renderer.setRenderTarget(rt);
      renderer.setClearColor(0x000000, 1);
      renderer.clear();
      renderer.render(scene, cam);
      renderer.setRenderTarget(null);
      // 2) Feinkorrektur und Maske auf der GPU, in den Quadranten (GL: Ursprung unten links, CSS-Pixel)
      const u = compMat.uniforms;
      u.tScene.value = rt.texture;
      u.uLevel.value = level;
      // Prüfbild Überlappung: beide Bilder voll, sonst wäre der Versatz in der Überblendung kaum zu sehen
      const masks = showMask && mode !== 'overlap';
      const bt = masks ? blendFor(p) : null;
      u.uBlendOn.value = bt ? 1 : 0;
      if (bt) u.tBlend.value = bt;
      // Eigene Masken stecken meist schon in der Überblendung (dort übernehmen andere Projektoren)
      const custom = masks && !(bt && blendGPU.masksInside) ? maskFor(p) : null;
      u.uMaskOn.value = custom ? 1 : 0;
      if (custom) u.tMask.value = custom;
      u.uBlackOn.value = black ? 1 : 0;
      if (black) { u.tBlack.value = black; u.uGamma.value = st.project.blend?.gamma || 2.2; }
      const wt = warpTextureFor(p);
      u.uWarpOn.value = wt.on ? 1 : 0;
      if (wt.on && wt.tex) u.tWarp.value = wt.tex; else u.uWarpOn.value = 0;
      renderer.setViewport(x / dpr, (Hc - y - h) / dpr, w / dpr, h / dpr);
      renderer.setScissor(x / dpr, (Hc - y - h) / dpr, w / dpr, h / dpr);
      renderer.setScissorTest(true);
      renderer.render(compScene, compCam);
      renderer.setScissorTest(false);
      comps.push({ tex: rt.texture, mask: custom, blend: bt, warp: u.uWarpOn.value ? u.tWarp.value : null, black, level, rect });
    }
    if (!full) continue;
    // Overlay: Rahmen, Kennung, Punkte. Bei der Videowiedergabe nur beim Kalibrieren und in der Feinkorrektur.
    // Schwarzbild: nichts außer Schwarz (und dem Schwarzwert-Ausgleich), sonst ließe es sich nicht beurteilen
    const named = mode === 'still' && !beamer && !p.solution; // nicht kalibriert: Name statt Bild, wie bei den Testbildern
    if (mode === 'black' || !(beamer || named || overlayVisible(mode, st.markers, st.warpEdit))) continue;
    ov.save();
    ovInk = true;
    ov.translate(x, y);
    ov.beginPath(); ov.rect(0, 0, w, h); ov.clip();
    const lw = Math.max(2, 3 * dpr);
    if (beamer) ov.drawImage(beamerImage(st.project.view.still, Math.round(w), Math.round(h)), Math.round(x) - x, Math.round(y) - y);
    if ((mode !== 'black' && mode !== 'video' && !beamer) || (active && !beamer)) {
      ov.strokeStyle = p.color;
      ov.lineWidth = active ? lw * 2 : lw;
      // Bildmodus Zoom/Nativ: der Projektor zeigt nur die Mitte des Signals, der Rahmen gehört an deren Rand
      const vis = lensFor(p, st.project).visible || [1, 1];
      const fx = (w * (1 - vis[0])) / 2, fy = (h * (1 - vis[1])) / 2;
      ov.strokeRect(fx + ov.lineWidth / 2, fy + ov.lineWidth / 2, w - 2 * fx - ov.lineWidth, h - 2 * fy - ov.lineWidth);
    }
    if (mode === 'ident') {
      // Zuordnung: ganze Fläche in der Projektorfarbe, Name groß, darunter Ausgang und Viertel
      drawIdent(p, w, h, dpr);
    } else if (!p.solution && mode !== 'video' && !beamer) {
      ov.fillStyle = p.color;
      ov.font = `bold ${h * 0.28}px -apple-system, Segoe UI, sans-serif`;
      ov.textAlign = 'center'; ov.textBaseline = 'middle';
      ov.fillText(p.name, w / 2, h / 2);
      ov.font = `${h * 0.04}px -apple-system, Segoe UI, sans-serif`;
      ov.fillText(`${outputId} · ${tr(p.ring)}`, w / 2, h * 0.7);
      ov.textAlign = 'left'; ov.textBaseline = 'alphabetic';
    }
    if (active && st.warpEdit && p.warp) {
      drawWarpGrid(p.warp, w, h, dpr);
    } else if (st.markers && p.points?.length) {
      // Alle gesetzten Punkte; die des gewählten Projektors voll, die anderen gedämpft.
      // Der gerade bearbeitete Punkt ist blau wie im 3D-Modell und wird zuletzt (obenauf) gezeichnet.
      const wev = makeWarp(p.warp);
      const errs = new Map((p.solution?.errors || []).map((e) => [e.id, e.error]));
      const at = (pt) => { const [fu, fv] = wev.forward(pt.image[0] / p.resolution[0], pt.image[1] / p.resolution[1]); return [fu * w, fv * h]; };
      let act = null;
      for (const pt of p.points) {
        if (!pt.image) continue;
        if (active && pt.id === st.activePointId) { act = pt; continue; }
        const [u, v] = at(pt);
        drawPointMarker(ov, u, v, { id: pt.id, state: pointState(pt, errs.get(pt.id), false), px: dpr, dim: !active });
      }
      if (act) { const [u, v] = at(act); drawPointMarker(ov, u, v, { id: act.id, state: pointState(act, null, true), px: dpr, w, h }); }
    }
    ov.restore();
  }
  // lokales Maus-Fadenkreuz
  if (st.mouse && full && st.project?.view.outputMode !== 'black' && overlayVisible(st.project?.view.outputMode, st.markers, st.warpEdit)) {
    const { cx, cy } = st.mouse;
    ovInk = true;
    ov.strokeStyle = '#ffff00';
    ov.lineWidth = 2 * dpr;
    const r = 30 * dpr;
    ov.beginPath(); ov.moveTo(cx - r, cy); ov.lineTo(cx + r, cy); ov.moveTo(cx, cy - r); ov.lineTo(cx, cy + r); ov.stroke();
  }
}

// ---------------- Testmuster für die Kamera-Kalibrierung
// Pixelgenau im Eingangssignal des Projektors, ohne Feinkorrektur und Maske. Alle anderen Projektoren
// bleiben schwarz, damit nur dieser Projektor Licht gibt.
const focusCache = new Map();
function focusImage(W, H, shift) {
  const k = `${W}x${H}/${shift}`;
  let c = focusCache.get(k);
  if (c) return c;
  c = document.createElement('canvas');
  c.width = W; c.height = H;
  const g = c.getContext('2d'), img = g.createImageData(W, H);
  for (let v = 0; v < H; v++) for (let u = 0; u < W; u++) {
    const i = (v * W + u) * 4, val = focusValue(u, v, shift) * 255;
    img.data[i] = img.data[i + 1] = img.data[i + 2] = val; img.data[i + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  focusCache.clear();
  focusCache.set(k, c);
  return c;
}
function drawPattern(Wc, Hc) {
  const pt = st.pattern;
  ovInk = true;
  ov.setTransform(1, 0, 0, 1, 0, 0);
  ov.fillStyle = '#000';
  ov.fillRect(0, 0, Wc, Hc);
  const mine = myProjectors().filter(({ p }) => pt.projectors.includes(p.id));
  for (const { p, rect } of mine) {
    const x = rect.x * Wc, y = rect.y * Hc, w = rect.w * Wc, h = rect.h * Hc;
    const [W, H] = p.resolution, sx = w / W, sy = h / H;
    const f = pt.frame, lv = Math.round(pt.level ?? 255);
    ov.fillStyle = `rgb(${lv},${lv},${lv})`;
    if (f.kind === 'focus') {
      ov.imageSmoothingEnabled = false;
      ov.drawImage(focusImage(W, H, pt.shift), x, y, w, h);
    } else if (f.kind !== 'black') {
      for (const [a, b] of stripeRuns(f, f.axis === 'y' ? H : W, pt.shift)) {
        if (f.axis === 'y') { const y0 = Math.round(y + a * sy), y1 = Math.round(y + b * sy); ov.fillRect(Math.round(x), y0, Math.round(w), y1 - y0); }
        else { const x0 = Math.round(x + a * sx), x1 = Math.round(x + b * sx); ov.fillRect(x0, Math.round(y), x1 - x0, Math.round(h)); }
      }
    }
  }
  // Rückmeldung, sobald das Bild auf dem Schirm ist (nächster Bildwechsel)
  requestAnimationFrame(() => api.sendOutputEvent({ type: 'patternShown', seq: pt.seq, outputId, mine: mine.map(({ p }) => p.id) }));
}

/** Standbild im Signal des Projektors (Pixel für Pixel), nur bei neuem Bild oder neuer Größe gezeichnet. */
const beamerCache = { id: '', map: new Map() };
function beamerImage(id, w, h) {
  if (beamerCache.id !== id) { beamerCache.id = id; beamerCache.map.clear(); }
  const k = `${w}x${h}`;
  let c = beamerCache.map.get(k);
  if (!c) { c = new OffscreenCanvas(w, h); stillById(id).draw(c.getContext('2d', { alpha: false }), w, h); beamerCache.map.set(k, c); }
  return c;
}

/** Testbild „Nummer“: vollflächige Farbe und Nummer, damit man sieht, welcher Beamer welcher ist. */
function drawIdent(p, w, h, dpr) {
  ov.fillStyle = p.color;
  ov.fillRect(0, 0, w, h);
  const out = st.project.outputs.find((o) => o.id === outputId);
  const where = out && !out.solo && cellCount(out) > 1 ? `${out.name || outputId} · ${tr(cellName(out, p.quadrant % cellCount(out)))}` : out?.name || outputId;
  ov.textAlign = 'center'; ov.textBaseline = 'middle';
  ov.lineJoin = 'round';
  const big = Math.min(h * 0.42, w * 0.32);
  ov.font = `700 ${big}px -apple-system, Segoe UI, sans-serif`;
  ov.lineWidth = Math.max(4 * dpr, big * 0.06);
  ov.strokeStyle = 'rgba(0,0,0,.55)';
  ov.strokeText(p.name, w / 2, h * 0.44);
  ov.fillStyle = '#ffffff';
  ov.fillText(p.name, w / 2, h * 0.44);
  const small = Math.max(14 * dpr, h * 0.06);
  ov.font = `600 ${small}px -apple-system, Segoe UI, sans-serif`;
  ov.lineWidth = Math.max(3 * dpr, small * 0.12);
  ov.strokeText(where, w / 2, h * 0.76);
  ov.fillText(where, w / 2, h * 0.76);
  ov.textAlign = 'left'; ov.textBaseline = 'alphabetic';
}

/** Feinkorrektur: verzerrte Linien, Gitterpunkte und freie Punkte. */
function drawWarpGrid(wp, w, h, dpr) {
  drawWarpOverlay(ov, wp, w, h, 1.6 * dpr, { handle: st.activeHandle, pin: st.activePin });
}

// ---------------- Eingaben auf dem Projektor
function hitTest(e) {
  const dpr = window.devicePixelRatio || 1;
  const cx = e.clientX * dpr, cy = e.clientY * dpr;
  const Wc = glCanvas.width, Hc = glCanvas.height;
  for (const { p, rect } of myProjectors()) {
    const x = rect.x * Wc, y = rect.y * Hc, w = rect.w * Wc, h = rect.h * Hc;
    if (cx >= x && cx < x + w && cy >= y && cy < y + h) {
      return { projectorId: p.id, u: ((cx - x) / w) * p.resolution[0], v: ((cy - y) / h) * p.resolution[1], cx, cy };
    }
  }
  return { cx, cy };
}
let dragging = false;
window.addEventListener('pointermove', (e) => {
  const h = hitTest(e);
  st.mouse = h;
  if (dragging && h.projectorId) api.sendOutputEvent({ type: 'pointer', phase: 'move', ...h });
  draw();
});
window.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  const h = hitTest(e);
  if (!h.projectorId) return;
  dragging = true;
  api.sendOutputEvent({ type: 'pointer', phase: 'down', ...h });
});
window.addEventListener('pointerup', (e) => {
  if (!dragging) return;
  dragging = false;
  const h = hitTest(e);
  if (h.projectorId) api.sendOutputEvent({ type: 'pointer', phase: 'up', ...h });
});
window.addEventListener('pointerleave', () => { st.mouse = null; draw(); });
// „Maus springt mit“: der Zeiger wurde hierher gesetzt. Ohne Mausbewegung kommt kein pointermove,
// und der Systemzeiger ist hier ausgeblendet, also das Fadenkreuz gleich zeichnen.
api.onCursor?.(({ x, y }) => { st.mouse = hitTest({ clientX: x, clientY: y }); draw(); });
window.addEventListener('keydown', (e) => {
  e.preventDefault();
  api.sendOutputEvent({ type: 'key', key: e.key, shiftKey: e.shiftKey, altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, repeat: e.repeat });
});

api.onOutputConfig((cfg) => { if (cfg.outputName) outputId = cfg.outputName; draw(); });
api.onStateUpdate(async (msg) => {
  if (msg.type === 'state') {
    if (msg.lang) setLang(msg.lang);
    st.project = msg.project;
    st.activeId = msg.activeId;
    st.dark = new Set(msg.dark || []);
    st.activePointId = msg.activePointId;
    st.play = msg.play || null;
    st.black = msg.black || null;
    st.warpEdit = !!msg.warpEdit;
    st.markers = msg.markers ?? true;
    st.activeHandle = msg.activeHandle ?? null;
    st.activePin = msg.activePin ?? null;
    st.thumbs = !!msg.thumbs;
    st.thumbsBig = !!msg.thumbsBig;
    await ensureModel(msg.modelPath);
    // Überblendung: Tiefenbilder nur bei neuer Kalibrierung, Regler wirken sofort
    if (st.model && st.project.view.showMask) {
      blendGPU.update(st.model, st.project);
      st.blendKey = `${blendGPU.gKey}|${paramKey(st.project.blend || {}, st.project.view)}|${blendGPU.eref}|${blendGPU.mKey}`;
      const bk = blackKey(st.project.blend);
      // Die Anteile der Überblendung (Filter, Wände) verteilen die Anhebung: ihr Schlüssel gehört dazu
      st.blackKey = bk && `${blendGPU.gKey}|${bk}|${paramKey(st.project.blend || {}, st.project.view)}|${blendGPU.bref}|${blendGPU.mKey}|${blendGPU.wRev || 0}`;
    } else st.blackKey = '';
    patterns.prepare(playlistOf(st.project.playback).filter(isPattern));
    syncVideo();
    draw();
  } else if (msg.type === 'pattern') {
    st.pattern = msg.pattern;
    draw(true);
  }
});

window.__out = { get video() { return video; }, player, stills, patterns, currentEntry, st, thumb, thumbGap, comps, get mixing() { return mixing; } };
resize();
api.sendOutputEvent({ type: 'ready', outputId });
