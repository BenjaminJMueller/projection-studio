// Generative Muster: Playlist-Einträge, deren Bild die Grafikkarte rechnet (ohne Videodatei).
// Eintrag: { kind: 'pattern', pattern: id | 'custom', name, duration, speed, size, params, code?, file? }.
// Alle Muster sind ISF-Shader (https://isf.video): ein JSON-Kopf beschreibt die Regler, der Rest ist GLSL.
// Eigene Shader dürfen ISF oder Shadertoy (mainImage) sein. Ohne DOM und ohne three, daher testbar.
//
// Ein Muster hängt nur von der Zeit ab, nie vom vorigen Bild. Alle Ausgänge und Rechner zeigen darum über die
// gemeinsame Uhr ohne Abgleich dasselbe, und jede Stelle lässt sich direkt anspringen.

export const PATTERN_SIZES = [1024, 2048, 4096];
const NOISE = `
float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
vec2 hash2(vec2 p) { float n = hash(p); return vec2(n, hash(p + n + 17.17)); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}
float fbm(vec2 p) { float s = 0.0, a = 0.5; for (int i = 0; i < 5; i++) { s += a * noise(p); p = mat2(1.6, 1.2, -1.2, 1.6) * p + 3.1; a *= 0.5; } return s; }
`;
const RAMP = 'vec3 ramp(float t) { t = clamp(t, 0.0, 1.0) * 2.0; return t < 1.0 ? mix(colorA.rgb, colorB.rgb, t) : mix(colorB.rgb, colorC.rgb, t - 1.0); }\n';
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).concat(1);
const col = (NAME, LABEL, h) => ({ NAME, LABEL, TYPE: 'color', DEFAULT: hex(h) });
const num = (NAME, LABEL, MIN, MAX, DEFAULT) => ({ NAME, LABEL, TYPE: 'float', MIN, MAX, DEFAULT });
const three = (a, b, c) => [col('colorA', 'Farbe 1', a), col('colorB', 'Farbe 2', b), col('colorC', 'Farbe 3', c)];
const two = (a, b) => [col('colorA', 'Farbe 1', a), col('colorB', 'Farbe 2', b)];
const isf = (INPUTS, body) => `/*${JSON.stringify({ ISFVSN: '2', INPUTS })}*/\n${body}`;

/** Mitgelieferte Muster (id, Name, Shader). ids stehen in Projektdateien und bleiben fest. */
export const PATTERNS = [
  { id: 'gradient', name: 'Farbverlauf', code: isf([...three('#0b1f5c', '#c2367a', '#ffb03a'), num('scale', 'Größe', 0.3, 3, 1), num('angle', 'Winkel', 0, 360, 30)], `${RAMP}
void main() {
  vec2 p = isf_FragNormCoord - 0.5; float a = radians(angle);
  float x = dot(p, vec2(cos(a), sin(a))) / scale + 0.12 * sin(dot(p, vec2(-sin(a), cos(a))) * 5.0 + TIME * 0.4);
  gl_FragColor = vec4(ramp(0.5 + 0.5 * sin(x * 4.0 + TIME * 0.35)), 1.0);
}`) },
  { id: 'fog', name: 'Farbnebel', code: isf([...three('#050a24', '#5a2ca8', '#3fd0d8'), num('scale', 'Größe', 0.3, 3, 1), num('contrast', 'Kontrast', 0.5, 3, 1.5)], `${NOISE}${RAMP}
void main() {
  vec2 p = (isf_FragNormCoord - 0.5) * 4.0 / scale; float t = TIME * 0.12;
  vec2 q = vec2(fbm(p + t), fbm(p + vec2(5.2, 1.3) - t));
  float v = fbm(p + 2.5 * q + vec2(t, -t * 0.7));
  gl_FragColor = vec4(ramp(0.5 + (v - 0.48) * 2.0 * contrast), 1.0);
}`) },
  { id: 'waves', name: 'Wellen', code: isf([...two('#04122e', '#58b6ff'), num('scale', 'Größe', 0.3, 3, 1), num('count', 'Dichte', 2, 24, 10), num('width', 'Linienbreite', 0.05, 0.9, 0.3)], `
void main() {
  vec2 p = (isf_FragNormCoord - 0.5) / scale;
  float y = p.y + 0.06 * sin(p.x * 7.0 + TIME * 0.7) + 0.04 * sin(p.x * 13.0 - TIME * 0.5) + 0.03 * sin(p.x * 3.0 + p.y * 9.0 + TIME * 0.3);
  float d = abs(fract(y * count + TIME * 0.1) - 0.5) * 2.0, w = fwidth(y * count) * 2.0;
  float l = 1.0 - smoothstep(width - w, width + w, d);
  gl_FragColor = vec4(mix(colorA.rgb, colorB.rgb, l * (0.55 + 0.45 * sin(floor(y * count + TIME * 0.1) * 1.7 + TIME))), 1.0);
}`) },
  { id: 'rings', name: 'Ringe', code: isf([...two('#0a0a12', '#ffd27a'), num('count', 'Dichte', 2, 30, 10), num('width', 'Linienbreite', 0.05, 0.9, 0.35), { NAME: 'center', LABEL: 'Mitte', TYPE: 'point2D', MIN: [0, 0], MAX: [1, 1], DEFAULT: [0.5, 0.5] }], `
void main() {
  float r = length(isf_FragNormCoord - center) * count, x = r - TIME * 0.5;
  float d = abs(fract(x) - 0.5) * 2.0, w = max(fwidth(r) * 2.0, 0.01);
  gl_FragColor = vec4(mix(colorA.rgb, colorB.rgb, 1.0 - smoothstep(width - w, width + w, d)), 1.0);
}`) },
  { id: 'stripes', name: 'Streifen', code: isf([...two('#000000', '#ffffff'), num('count', 'Dichte', 1, 40, 12), num('width', 'Linienbreite', 0.05, 0.95, 0.5), num('angle', 'Winkel', 0, 360, 45), num('soft', 'Weichheit', 0, 1, 0)], `
void main() {
  float a = radians(angle), x = dot(isf_FragNormCoord - 0.5, vec2(cos(a), sin(a))) * count;
  float d = abs(fract(x - TIME * 0.4) - 0.5) * 2.0, w = fwidth(x) * 2.0 + soft * 0.5;
  gl_FragColor = vec4(mix(colorA.rgb, colorB.rgb, 1.0 - smoothstep(width - w, width + w, d)), 1.0);
}`) },
  { id: 'cells', name: 'Zellen', code: isf([...three('#100720', '#7a1f5c', '#ffb46b'), num('scale', 'Größe', 0.3, 3, 1), num('edge', 'Kanten', 0, 1, 0.6)], `${NOISE}${RAMP}
void main() {
  vec2 p = isf_FragNormCoord * 8.0 / scale, i = floor(p), f = fract(p), id = vec2(0.0); float a = 9.0, b = 9.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec2 g = vec2(x, y), h = hash2(i + g), o = 0.5 + 0.42 * sin(TIME * 0.6 + 6.2831 * h);
    float d = length(g + o - f);
    if (d < a) { b = a; a = d; id = h; } else if (d < b) b = d;
  }
  float e = 1.0 - smoothstep(0.02, 0.12, b - a);
  gl_FragColor = vec4(mix(ramp(id.x * 0.7) * (1.1 - a * 0.7), colorC.rgb, e * edge), 1.0);
}`) },
  { id: 'stars', name: 'Sternenhimmel', code: isf([...two('#02040f', '#fff4dc'), num('density', 'Dichte', 0.05, 1, 0.5), num('sizeStar', 'Sterngröße', 0.3, 3, 1), num('twinkle', 'Funkeln', 0, 1, 0.6), num('drift', 'Drift', 0, 1, 0.2)], `${NOISE}
void main() {
  vec3 c = colorA.rgb;
  for (int k = 0; k < 3; k++) {
    float n = 14.0 + float(k) * 13.0;
    vec2 p = isf_FragNormCoord * n + float(k) * 37.0 + vec2(TIME * drift * 0.15, 0.0), i = floor(p), f = fract(p);
    vec2 h = hash2(i); float on = step(1.0 - density, hash(i + 7.7));
    float d = length(f - 0.2 - 0.6 * h), r = 0.05 * sizeStar * (0.5 + h.x);
    float s = exp(-d * d / (r * r)) * (1.0 - smoothstep(0.0, 0.2, d));
    float tw = 1.0 - twinkle * (0.5 + 0.5 * sin(TIME * (1.0 + 2.0 * h.y) + h.x * 40.0));
    c += colorB.rgb * s * on * tw;
  }
  gl_FragColor = vec4(c, 1.0);
}`) },
  { id: 'aurora', name: 'Nordlicht', code: isf([...three('#020814', '#1fd68a', '#8a4dff'), num('scale', 'Größe', 0.3, 3, 1), num('bright', 'Helligkeit', 0.2, 2, 1)], `${NOISE}
void main() {
  vec2 p = isf_FragNormCoord; vec3 c = colorA.rgb;
  for (int k = 0; k < 4; k++) {
    float z = float(k), t = TIME * 0.08;
    float y = 0.2 + z * 0.17 + 0.22 * (fbm(vec2(p.x * 2.0 / scale + z * 9.0 + t, t + z)) - 0.5);
    float d = p.y - y, rays = 0.45 + 0.75 * noise(vec2(p.x * 40.0 / scale + z * 20.0, TIME * 0.4 + z));
    float g = d > 0.0 ? exp(-d * 6.0) : exp(d * 45.0);
    c += mix(colorB.rgb, colorC.rgb, clamp(d * 4.0, 0.0, 1.0)) * g * rays * bright * 0.6;
  }
  gl_FragColor = vec4(c, 1.0);
}`) },
  { id: 'water', name: 'Wasserlicht', code: isf([...two('#03263d', '#c9fbff'), num('scale', 'Größe', 0.3, 3, 1), num('bright', 'Helligkeit', 0.2, 2, 1)], `
void main() {
  vec2 p = isf_FragNormCoord * 7.0 / scale, q = p; float c = 0.0, t = TIME * 0.5;
  for (int n = 1; n < 5; n++) {
    float k = t * (1.0 - 3.5 / float(n + 3));
    q = p + vec2(cos(k - q.x) + sin(k + q.y), sin(k - q.y) + cos(k + q.x));
    c += 1.0 / max(length(vec2(sin(q.x + k), cos(q.y + k))), 0.04);
  }
  c = pow(clamp(c / 16.0, 0.0, 1.0), 1.8) * bright;
  gl_FragColor = vec4(mix(colorA.rgb, colorB.rgb, clamp(c, 0.0, 1.0)), 1.0);
}`) },
  { id: 'ripples', name: 'Regentropfen', code: isf([...two('#061018', '#9fd8ff'), num('scale', 'Größe', 0.3, 3, 1), num('density', 'Dichte', 0.1, 1, 0.6)], `${NOISE}
void main() {
  float v = 0.0;
  for (int k = 0; k < 3; k++) {
    vec2 p = isf_FragNormCoord * 5.0 / scale + float(k) * vec2(3.37, 7.91), i = floor(p);
    for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
      vec2 g = i + vec2(x, y); float o = hash(g + float(k) * 11.0), t = TIME * 0.35 + o, n = floor(t), a = fract(t);
      vec2 h = hash2(g + n * 3.7); if (hash(g - n * 1.3) > density) continue;
      float d = length(p - g - h) - a * 0.95;
      v += (1.0 - a) * (1.0 - a) * exp(-abs(d) * 22.0) * smoothstep(0.0, 0.08, a);
    }
  }
  gl_FragColor = vec4(mix(colorA.rgb, colorB.rgb, clamp(v, 0.0, 1.0)), 1.0);
}`) },
  { id: 'kaleido', name: 'Kaleidoskop', code: isf([...three('#0d0630', '#e0457b', '#ffe08a'), num('scale', 'Größe', 0.3, 3, 1), num('segments', 'Segmente', 3, 24, 8)], `${NOISE}${RAMP}
void main() {
  vec2 p = isf_FragNormCoord - 0.5; float r = length(p), s = 6.28318 / floor(segments + 0.5), a = atan(p.y, p.x) + TIME * 0.05;
  a = abs(mod(a, s) - s * 0.5);
  vec2 q = r * vec2(cos(a), sin(a)) * 6.0 / scale;
  float v = 0.5 + 0.25 * sin(q.x * 3.0 - TIME * 0.6) + 0.25 * sin(q.y * 5.0 + 3.0 * noise(q + TIME * 0.2) + TIME * 0.4);
  gl_FragColor = vec4(ramp(v), 1.0);
}`) },
  { id: 'dots', name: 'Punktraster', code: isf([...two('#000000', '#6fe3c1'), num('count', 'Dichte', 4, 60, 24), num('sizeDot', 'Punktgröße', 0.1, 1, 0.7)], `
void main() {
  vec2 p = isf_FragNormCoord * floor(count), i = floor(p), f = fract(p) - 0.5, c = (i + 0.5) / floor(count) - 0.5;
  float v = 0.5 + 0.25 * sin(length(c) * 16.0 - TIME * 1.6) + 0.25 * sin(c.x * 9.0 + c.y * 5.0 + TIME);
  float r = 0.5 * sizeDot * v, w = fwidth(p.x);
  gl_FragColor = vec4(mix(colorA.rgb, colorB.rgb, 1.0 - smoothstep(r - w, r + w, length(f))), 1.0);
}`) },
];
const byId = new Map(PATTERNS.map((p) => [p.id, p]));

export const isPattern = (it) => it?.kind === 'pattern';
/** GLSL eines Eintrags; unbekannte ids (neuere App-Version) ergeben null und damit Schwarz. */
export const codeOf = (it) => (it.pattern === 'custom' ? it.code : byId.get(it.pattern)?.code) || null;

const NEUTRAL = { float: 0, bool: false, long: 0, color: [1, 1, 1, 1], point2D: [0, 0] };
const okName = /^[A-Za-z_]\w*$/;
const finite = (v, d) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : d);
const vec = (v, d) => d.map((x, i) => finite(Array.isArray(v) ? v[i] : undefined, x));

/**
 * Shader-Text lesen: { format: 'isf' | 'shadertoy', inputs: [{ name, label, type, min, max, def, values?, labels? }], body, error }.
 * error ist ein deutscher Text (Schlüssel für tr()) oder ''.
 */
const parsed = new Map();
export function parseShader(code) {
  let r = parsed.get(code);
  if (!r) { r = parse(String(code || '')); if (parsed.size > 64) parsed.clear(); parsed.set(code, r); }
  return r;
}
function parse(raw) {
  // #version und BOM stören die eigene Kopfzeile; die Zeilenzahl bleibt für Fehlermeldungen gleich
  const body = raw.replace(/^\uFEFF/, '').replace(/^[ \t]*#version.*$/m, '');
  const out = { format: 'isf', inputs: [], body, error: '' };
  const fail = (error) => ({ ...out, error });
  const bare = body.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  if (/\bvoid\s+mainImage\s*\(/.test(bare)) {
    out.format = 'shadertoy';
    if (/\biChannel\d|\biChannelResolution\b/.test(bare)) return fail('Der Shader braucht Bilder oder Ton als Eingang (iChannel). Das geht hier nicht.');
    return out;
  }
  if (!/\bvoid\s+main\s*\(/.test(bare)) return fail('Kein Shader erkannt. Geeignet sind ISF-Dateien und Shadertoy-Code mit mainImage.');
  const head = body.match(/^\s*\/\*([\s\S]*?)\*\//);
  if (!head || !head[1].trim().startsWith('{')) return out; // schlichtes GLSL ohne Regler
  let meta;
  try { meta = JSON.parse(head[1]); } catch { return fail('Der ISF-Kopf ist kein gültiges JSON.'); }
  const passes = Array.isArray(meta.PASSES) ? meta.PASSES : [];
  if (passes.length > 1 || passes.some((p) => p?.PERSISTENT || p?.TARGET) || meta.PERSISTENT_BUFFERS) return fail('Der Shader rechnet in mehreren Durchgängen. Das geht hier nicht.');
  if (meta.IMPORTED && Object.keys(meta.IMPORTED).length) return fail('Der Shader braucht Bilder oder Ton als Eingang. Das geht hier nicht.');
  for (const i of Array.isArray(meta.INPUTS) ? meta.INPUTS : []) {
    const type = i?.TYPE === 'event' ? 'bool' : i?.TYPE;
    if (!okName.test(i?.NAME || '')) return fail('Der ISF-Kopf ist kein gültiges JSON.');
    if (!(type in NEUTRAL)) return fail('Der Shader braucht Bilder oder Ton als Eingang. Das geht hier nicht.');
    const inp = { name: i.NAME, label: String(i.LABEL || i.NAME), type };
    if (type === 'float') {
      inp.min = finite(i.MIN, 0); inp.max = finite(i.MAX, 1);
      if (!(inp.max > inp.min)) inp.max = inp.min + 1;
      inp.def = Math.min(inp.max, Math.max(inp.min, finite(i.DEFAULT, inp.min)));
    } else if (type === 'bool') inp.def = !!i.DEFAULT && i.TYPE !== 'event';
    else if (type === 'color') inp.def = vec(i.DEFAULT, NEUTRAL.color);
    else if (type === 'point2D') { inp.min = vec(i.MIN, [0, 0]); inp.max = vec(i.MAX, [1, 1]).map((m, k) => (m > inp.min[k] ? m : inp.min[k] + 1)); inp.def = vec(i.DEFAULT, inp.min.map((m, k) => (m + inp.max[k]) / 2)); }
    else {
      const lo = finite(i.MIN, 0), hi = Math.min(finite(i.MAX, 1), lo + 63);
      inp.values = Array.isArray(i.VALUES) && i.VALUES.length ? i.VALUES.map((v) => Math.round(finite(v, 0))) : Array.from({ length: Math.max(1, Math.round(hi - lo) + 1) }, (_, k) => Math.round(lo) + k);
      inp.labels = inp.values.map((v, k) => String(i.LABELS?.[k] ?? v));
      inp.def = inp.values.includes(i.DEFAULT) ? i.DEFAULT : inp.values[0];
    }
    out.inputs.push(inp);
  }
  return out;
}

/** Reglerwert eines Eintrags, sonst Standardwert. */
export const paramOf = (it, input) => it.params?.[input.name] ?? input.def;

const GLSL = { float: 'float', bool: 'bool', long: 'int', color: 'vec4', point2D: 'vec2' };
/**
 * Fragment-Shader (GLSL ES 3.00, ohne #version). main() des Musters wird umbenannt, damit es für die weiche
 * Schleife zweimal laufen kann (psTime und psTime2, gemischt mit psMix). #line: Fehlerzeilen wie in der Datei.
 */
export function buildFragment(code) {
  const p = parseShader(code);
  const toy = p.format === 'shadertoy';
  return `precision highp float;
precision highp int;
in vec2 vUv;
out vec4 psOut;
uniform float psTime, psTime2, psMix;
uniform vec2 psRes;
float psT;
vec4 psColor;
#define TIME psT
#define TIMEDELTA (1.0 / 60.0)
#define FRAMEINDEX int(psT * 60.0)
#define PASSINDEX 0
#define DATE vec4(2026.0, 1.0, 1.0, psT)
#define RENDERSIZE psRes
#define isf_FragNormCoord vUv
#define gl_FragColor psColor
#define texture2D texture
${toy ? `#define iTime psT
#define iTimeDelta (1.0 / 60.0)
#define iFrameRate 60.0
#define iFrame int(psT * 60.0)
#define iResolution vec3(psRes, 1.0)
#define iMouse vec4(0.0)
#define iDate vec4(2026.0, 1.0, 1.0, psT)
` : ''}${p.inputs.map((i) => `uniform ${GLSL[i.type]} ${i.name};\n`).join('')}#define main psMain
#line 1
${p.body}
#undef main
vec4 psRun(float t) {
  psT = t; psColor = vec4(0.0);
  ${toy ? 'mainImage(psColor, vUv * psRes); psColor.a = 1.0;' : 'psMain();'}
  return clamp(vec4(psColor.rgb * clamp(psColor.a, 0.0, 1.0), 1.0), 0.0, 1.0);
}
void main() {
  vec4 c = psRun(psTime);
  if (psMix > 0.0) c = mix(c, psRun(psTime2), psMix);
  psOut = c;
}
`;
}
export const VERTEX = `precision highp float;
in vec3 position;
out vec2 vUv;
void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

const FADE = 2; // Sekunden, in denen eine Schleife in ihren Anfang übergeht
/**
 * Zeiten für den Shader an Position local. In einer Schleife geht das Ende weich in den Anfang über:
 * dort läuft zusätzlich schon der nächste Durchlauf, so gibt es beim Umlauf keinen Sprung.
 */
export function patternTimes(it, local, looping) {
  const d = it.duration, speed = it.speed ?? 1;
  const fade = Math.min(FADE, d / 4);
  const x = looping && d > 0 ? Math.min(1, Math.max(0, (local - (d - fade)) / fade)) : 0;
  return { time: (local + FADE) * speed, time2: (local - d + FADE) * speed, mix: x * x * (3 - 2 * x) };
}

export const DEFAULT_DURATION = 60;
/** Neuer Playlist-Eintrag. */
export function makePattern(id) {
  const p = byId.get(id);
  return p && { kind: 'pattern', pattern: id, name: p.name, duration: DEFAULT_DURATION, speed: 1, size: 2048, params: {} };
}
export function makeCustom(code, file) {
  return { kind: 'pattern', pattern: 'custom', name: file.split(/[\\/]/).pop().replace(/\.\w+$/, ''), duration: DEFAULT_DURATION, speed: 1, size: 2048, params: {}, code, file };
}

/** Erste Fehlerzeile aus dem Protokoll des GLSL-Compilers: { line, text }. */
export function firstError(log) {
  const m = String(log || '').match(/ERROR:\s*\d+:(\d+):\s*(.+)/);
  return m ? { line: Number(m[1]), text: m[2].trim() } : { line: 0, text: String(log || '').trim().split('\n')[0] };
}

export const colorToHex = (c) => `#${c.slice(0, 3).map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0')).join('')}`;
export const hexToColor = (h, a = 1) => [...hex(h).slice(0, 3), a];
