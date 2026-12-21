// Überblendung auf der GPU, gemeinsam für Ausgabefenster, Vorschau, 3D-Ansicht und Export.
//  * Auto-Edge-Blending: In Überlappungen wird jedes Pixel nach Abstand zum Rand des sichtbaren
//    Bildes gewichtet (w / Σw), mit Sichtbarkeitstest (Tiefenbild je Projektor).
//  * Helligkeitsausgleich: Bestrahlungsstärke E ~ cos(Einfall) / (Abstand² · cos³(Achsenwinkel)).
//    Helle Bereiche werden auf ein gemeinsames Referenzniveau gedimmt (einstellbare Stärke).
//  * Gamma-Korrektur.
// Teuer ist nur, was sich selten ändert (Tiefenbilder, Referenzhelligkeit): das hängt nur an der
// Kalibrierung und wird zwischengespeichert. Die Regler wirken direkt auf Uniforms, also in Echtzeit.
import * as THREE from 'three';
import { applySolutionToCamera, viewProjMatrix, wallMaterial } from './scene.js';
import { lensFor, panelRect } from '../core/lenses.js';
import { renderMaskCanvas, maskActive } from './masks.js';
import { makeWarp, isIdentity } from './warp.js';

// Ein Tiefenbild je Projektor belegt eine Textureinheit; 16 haben alle üblichen GPUs.
export const MAX_BLEND = 16;

/** Projektoren, die an der Überblendung teilnehmen (kalibriert und eingeschaltet). */
export function blendProjectors(project) {
  return project.projectors.filter((p) => p.solution && p.enabled).slice(0, MAX_BLEND);
}

const solKey = (s) => [s.R, s.t, s.f, s.cx, s.cy, s.width, s.height, s.mirror ? 1 : 0];
/** Schlüssel für alles, was Tiefenbilder und Referenzhelligkeit bestimmt. */
export function geometryKey(project) {
  return JSON.stringify(blendProjectors(project).map((p) => [p.id, solKey(p.solution), lensFor(p, project).visible || [1, 1]]));
}
/** Schlüssel für die Regler (ändert sich beim Ziehen). */
export function paramKey(b, view = {}) {
  return JSON.stringify([b.auto, b.priority, b.width, b.gamma, b.brightness, b.brightnessStrength, b.tiltFilter, b.maxTilt, b.incFilter, b.maxIncidence, !!view?.hideWalls]);
}

// Schwarzwert-Ausgleich. Ein Projektor gibt auch bei Schwarz etwas Licht ab, über sein ganzes Bild.
// Wo sich Bilder überlappen, addiert sich dieses Restlicht: sichtbare Rechtecke im dunklen Bild.
// Jeder Projektor hebt deshalb sein Schwarz dort an, wo weniger Restlicht ankommt als nebenan:
//  * Übergang (blackSoft): Am Bildrand eines Nachbarn läuft dessen Restlicht rechnerisch weich aus
//    (über diesen Anteil seiner halben Bildbreite). Die harte Kante wird zum Verlauf, Schwarz wird nur
//    in der Nähe der Kanten heller.
//  * Angleichen (blackLevel): zusätzlich alles bis zu diesem Anteil des hellsten Restlichts anheben
//    (1 = überall dasselbe Grau, kostet am meisten Kontrast).
// blackValue ist das Restlicht eines Projektors als Anteil seines Weiß (linear), nach Augenmaß eingestellt.
export const BLACK_CAP = 4;
export const BLACK_DEFAULTS = { black: false, blackValue: 0.003, blackSoft: 0.3, blackLevel: 0 };
/** Wirkt der Schwarzwert-Ausgleich? */
export const blackOn = (b) => !!b?.black && (b.blackValue ?? BLACK_DEFAULTS.blackValue) > 0;
/** Schlüssel für die Regler des Schwarzwert-Ausgleichs (die Überblendmaske hängt nicht daran). */
export function blackKey(b = {}) {
  return blackOn(b) ? JSON.stringify([b.blackValue ?? BLACK_DEFAULTS.blackValue, b.blackSoft ?? BLACK_DEFAULTS.blackSoft, b.blackLevel ?? BLACK_DEFAULTS.blackLevel, b.blackPanel ?? null, b.auto, b.priority, b.width]) : '';
}
/** Anhebung (linear, 0..1) aus Restlicht-Anteil k und fehlendem Restlicht relativ zum eigenen: k / (1 − k) · Anteil. */
export const blackGain = (k) => { const v = Math.min(0.2, Math.max(0, k)); return v / (1 - v); };

/** Schlüssel für die eigenen Masken aller beteiligten Projektoren (gemalt oder Vieleck). */
export function masksKey(project) {
  return JSON.stringify(blendProjectors(project).map((p) => [p.id, p.resolution, (p.masks || []).filter(maskActive)]));
}

// Eigene Masken aller Projektoren liegen untereinander in einer Textur (eine Textureinheit für alle).
const TILE_W = 512, TILE_H = 288;

// Wände ausblenden: in der Maske schwarz, für die Referenzhelligkeit nur verdeckend, in der 3D-Ansicht dunkel
const WALL = {
  mask: new THREE.MeshBasicMaterial({ color: 0x000000, side: THREE.DoubleSide }),
  depth: new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, colorWrite: false }),
  viz: new THREE.MeshBasicMaterial({ color: 0x24272d, side: THREE.DoubleSide }),
};

// Feinkorrektur aller Projektoren als Verschiebungsfeld in einer Textur (RG, je Projektor eine Kachel).
// Der Schwarzwert-Ausgleich braucht die Bildränder der Nachbarn dort, wo sie wirklich liegen: Das Panel
// endet am letzten Pixel, und welches Pixel eine Stelle am Gewölbe trifft, bestimmt erst die Feinkorrektur.
export const WARP_TILE = [96, 54];
/** Verschiebung Bildpunkt → Pixel (forward − Identität) als Kachel, Zeile 0 = oberer Bildrand. */
export function warpTile(warp, [tw, th] = WARP_TILE) {
  const out = new Float32Array(tw * th * 2);
  if (!warp || isIdentity(warp)) return out;
  const w = makeWarp(warp);
  for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
    const u = (x + 0.5) / tw, v = (y + 0.5) / th;
    const [fu, fv] = w.forward(u, v);
    out[(y * tw + x) * 2] = fu - u; out[(y * tw + x) * 2 + 1] = fv - v;
  }
  return out;
}

function buildShader(n, atlas, warps = false) {
  let decl = atlas ? 'uniform sampler2D uMaskAtlas; uniform float uMaskOn;\n' : '';
  if (warps) decl += 'uniform sampler2D uWarpAtlas; uniform float uWarpOn;\n';
  let body = '';
  for (let i = 0; i < n; i++) {
    decl += `uniform mat4 uVP${i}; uniform sampler2D uDepth${i}; uniform vec3 uC${i}; uniform vec3 uAx${i}; uniform vec2 uVis${i}; uniform vec4 uPan${i}; uniform vec3 uCol${i};\n`;
    body += `
    {
      vec4 c = uVP${i} * vec4(vWorld, 1.0);
      float wq = 0.0; float eq = 0.0; float dq = 0.0; float cm = 1.0;
      if (c.w > 0.0) {
        vec3 ndc = c.xyz / c.w;
        // Schwarzwert-Ausgleich: Bildränder in Pixeln des Projektors, also nach seiner Feinkorrektur
        vec2 nd = ndc.xy;
        ${warps ? `if (uMode >= 3 && uWarpOn > 0.5) {
          vec2 st = clamp(vec2(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5), 0.0, 1.0);
          vec2 dw = texture2D(uWarpAtlas, vec2(st.x, (${i}.0 + clamp(st.y, ${(0.5 / WARP_TILE[1]).toFixed(5)}, ${(1 - 0.5 / WARP_TILE[1]).toFixed(5)})) / ${n}.0)).rg;
          nd += vec2(2.0 * dw.x, -2.0 * dw.y);
        }` : ''}
        vec2 r = abs(nd) / uVis${i}; // 1 = Rand des sichtbaren Bildes (Bildmodus mit Beschnitt)
        // Schwarzwert-Ausgleich: Restlicht kommt vom ganzen Panel, auch aus Balken neben dem Signal (Bildmodus
        // Normal). Knapp außerhalb des Panels läuft es rechnerisch weich aus.
        float rm = max(abs(nd.x - uPan${i}.z) / uPan${i}.x, abs(nd.y - uPan${i}.w) / uPan${i}.y);
        if (uMode >= 3 && !(r.x < 1.0 && r.y < 1.0) && rm < 1.0 + uSoft) {
          bool seen = true;
          if (max(abs(ndc.x), abs(ndc.y)) < 1.0) seen = linZ(ndc.z * 0.5 + 0.5) <= linZ(texture2D(uDepth${i}, ndc.xy * 0.5 + 0.5).r) * 1.01 + uBias;
          if (seen) {
            vec3 toP = uC${i} - vWorld; float dist = length(toP); vec3 dir = toP / dist;
            float eb = max(abs(dot(n, dir)), 0.05) / (dist * dist * pow(max(dot(uAx${i}, -dir), 0.05), 3.0));
            float t = 1.0 - (rm - 1.0) / max(uSoft, 1e-4);
            if (rm < 1.0) bSum += eb; else bHalo += eb * t * t * (3.0 - 2.0 * t);
          }
        }
        if (r.x < 1.0 && r.y < 1.0) {
          float d = texture2D(uDepth${i}, ndc.xy * 0.5 + 0.5).r;
          float zf = linZ(ndc.z * 0.5 + 0.5), zd = linZ(d);
          // Beim Zeichnen aus Sicht des eigenen Projektors ist jedes Fragment per Tiefentest schon das
          // vorderste. Der Vergleich mit dem (halb aufgelösten) Tiefenbild würde an Graten und Kanten
          // fälschlich „verdeckt“ melden: helle oder dunkle Strichel in der Maske.
          bool own = uMode != 2 && ${i} == uSelf;
          if (own) selfIn = 1.0;
          if (own || zf <= zd * 1.01 + uBias) {
            // Abstand zum Bildrand als Anteil der halben sichtbaren Breite bzw. Höhe
            float e = 1.0 - max(r.x, r.y);
            vec3 toP = uC${i} - vWorld; float dist = length(toP); vec3 dir = toP / dist;
            float cosRaw = abs(dot(n, dir));
            // Streiflicht: zu flach getroffene Flächen nicht bespielen
            float inc = uIncOn > 0.5 ? smoothstep(uIncCos - 0.06, uIncCos + 0.06, cosRaw) : 1.0;
            wq = (smoothstep(0.0, uWidth, e) + 1e-6) * inc * faceOk;
            fMax = max(fMax, inc * faceOk);
            ${atlas ? `if (uMaskOn > 0.5) cm = texture2D(uMaskAtlas, vec2(ndc.x * 0.5 + 0.5, (${n - 1 - i}.0 + clamp(ndc.y * 0.5 + 0.5, 0.002, 0.998)) / ${n}.0)).r;` : ''}
            dq = dist;
            float cosT = max(cosRaw, 0.05);
            float cosA = max(dot(uAx${i}, -dir), 0.05);
            eq = cosT / (dist * dist * cosA * cosA * cosA);
          }
        }
      }
      // Eigene Masken: wo ein Projektor ausgeblendet ist, übernehmen die anderen (Gewicht × Maske)
      if (wq > 0.0) { cMax = max(cMax, cm); wRaw += wq; if (dMin < 0.0 || dq < dMin) dMin = dq; }
      if (${i} == uSelf) { wSelfRaw = wq; cSelf = cm; eSelf = eq; }
      W[${i}] = wq * cm; D[${i}] = dq; E[${i}] = eq; bSum += eq;
    }`;
  }
  // Darstellung in der 3D-Ansicht: Projektorfarben nach Anteil gemischt, Überblendzonen schraffiert
  let viz = '';
  for (let i = 0; i < n; i++) {
    viz += `
      { float a = wSum > 0.0 ? W[${i}] / wSum : 0.0; if (uAuto < 0.5) a = W[${i}] > 1e-5 ? 1.0 : 0.0;
        mixc += uCol${i} * a; asum += a; if (a > 0.02 && a < 0.98) zone += 1.0; if (W[${i}] > 1e-5) cnt += 1.0;
        seam = max(seam, 1.0 - smoothstep(0.0, 1.5 * fwidth(a), abs(a - 0.5))); }`;
  }
  return {
    vertexShader: /* glsl */ `
      varying vec3 vWorld; varying vec3 vNormal;
      void main(){ vec4 w = modelMatrix * vec4(position,1.0); vWorld = w.xyz; vNormal = mat3(modelMatrix) * normal;
        gl_Position = projectionMatrix * viewMatrix * w; }`,
    fragmentShader: /* glsl */ `
      varying vec3 vWorld; varying vec3 vNormal;
      uniform int uSelf; uniform float uWidth; uniform float uBias; uniform float uNear; uniform float uFar;
      uniform float uAuto; uniform float uBright; uniform float uStrength; uniform float uEref; uniform float uGamma;
      uniform int uMode; // 0 = Maske, 1 = log(E) kodiert, 2 = Darstellung in der 3D-Ansicht, 3 = Schwarzwert-Anhebung, 4 = log(Restlicht) kodiert
      uniform float uSoft; uniform float uBlackRef; uniform float uBlackGain;
      uniform float uDither; uniform vec3 uLightDir;
      uniform float uTiltOn; uniform float uTiltCos; uniform float uIncOn; uniform float uIncCos;
      uniform float uNearOn; uniform float uNearTau;
      ${decl}
      float linZ(float z){ float zn = z * 2.0 - 1.0; return 2.0 * uNear * uFar / (uFar + uNear - zn * (uFar - uNear)); }
      float hash(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
      void main(){
        vec3 n = normalize(vNormal);
        // Flächenfilter: steile Flächen (z. B. Seiten der Bögen) für alle Projektoren ausblenden
        float faceOk = uTiltOn > 0.5 ? smoothstep(uTiltCos - 0.05, uTiltCos + 0.05, abs(n.y)) : 1.0;
        float wSelf = 0.0, eSelf = 0.0, wSum = 0.0;
        float selfIn = 0.0; // 1 = im sichtbaren Teil des eigenen Bildes (Bildmodus Zoom/Nativ schneidet ab)
        float W[${n}]; float E[${n}]; float D[${n}];
        float wSelfRaw = 0.0, wRaw = 0.0, cMax = 0.0, cSelf = 1.0, dMin = -1.0;
        float fMax = 0.0; // stärkster Filterfaktor aller Projektoren, die die Stelle sehen (1 = kein Filter)
        float bSum = 0.0, bHalo = 0.0; // Restlicht aller Projektoren an dieser Stelle (in Einheiten von E), auslaufender Rand
        ${body}
        // Näherer Projektor zuerst: Gewicht fällt mit dem Mehrabstand gegenüber dem nächsten Projektor.
        // Gleich weit: weich gemischt; ein paar Prozent weiter: praktisch aus.
        ${Array.from({ length: n }, (_, i) => `if (uNearOn > 0.5 && W[${i}] > 0.0 && dMin > 0.0) W[${i}] *= exp(-min((D[${i}] / dMin - 1.0) / uNearTau, 40.0));
        wSum += W[${i}]; if (${i} == uSelf) wSelf = W[${i}];`).join('\n        ')}
        if (uMode == 2) {
          float shade = 0.35 + 0.5 * abs(dot(n, uLightDir));
          vec3 col = vec3(0.62) * shade;
          vec3 mixc = vec3(0.0); float asum = 0.0, zone = 0.0, cnt = 0.0, seam = 0.0;
          ${viz}
          if (asum > 0.0) col = mix(col, mixc / asum * (0.55 + 0.45 * shade), 0.6);
          if (zone >= 2.0) {
            // Überblendzone: feine Schraffur in Bildschirmpixeln, Mittellinie (je 50 %) hell
            float h = step(0.5, fract((gl_FragCoord.x + gl_FragCoord.y) / 9.0));
            col = mix(col, vec3(1.0), 0.16 * h + 0.06);
            col = mix(col, vec3(1.0), 0.7 * seam);
          }
          // Projektor sieht die Stelle, aber Filter blenden sie aus: abgedunkelt
          if (cnt == 0.0) { float seen = 0.0; ${Array.from({ length: n }, (_, i) => `seen = max(seen, E[${i}]);`).join(' ')} if (seen > 0.0) col *= 0.45; }
          gl_FragColor = vec4(col, 1.0); return;
        }
        if (uMode == 3) {
          // Fehlendes Restlicht gegenüber dem Ziel, verteilt wie das Bild (Anteile der Überblendung).
          // Wo die Filter kein Bild zulassen, teilen sich die Projektoren nach ihrer Helligkeit.
          float share = wRaw > 1e-5 ? (wSum > 0.0 ? wSelf / wSum * cMax : 0.0) : (bSum > 0.0 ? eSelf / bSum : 0.0);
          float lack = max(max(bSum + bHalo, uBlackRef) - bSum, 0.0);
          // Höchstens das ${BLACK_CAP}-Fache des eigenen Restlichts: Ein weit entfernter, dunkler Projektor soll
          // nicht versuchen, das Restlicht eines nahen, hellen ganz nachzubilden.
          float v = selfIn > 0.5 && eSelf > 0.0 ? uBlackGain * min(share * lack / eSelf, ${BLACK_CAP}.0) : 0.0;
          gl_FragColor = vec4(v, v, v, 1.0); return;
        }
        if (uMode == 1 || uMode == 4) {
          if (uMode == 4) eSelf = eSelf > 0.0 ? bSum : 0.0;
          float v = clamp((log(max(eSelf, 1e-12)) + 12.0) / 24.0, 0.0, 1.0);
          if (eSelf <= 0.0) { gl_FragColor = vec4(0.0); return; }
          float hi = floor(v * 255.0) / 255.0; float lo = fract(v * 255.0);
          gl_FragColor = vec4(hi, lo, 0.0, 1.0); return;
        }
        float a = 1.0;
        // cMax: wo alle Projektoren eine weiche Maskenkante haben, wird es entsprechend dunkler
        if (uAuto > 0.5) a = wSum > 0.0 ? wSelf / wSum * cMax : (wRaw > 1e-5 ? 0.0 : cSelf);
        if (wSelfRaw <= 0.0 && eSelf <= 0.0) a = cSelf; // verdeckter oder abgeschnittener Teil: nur eigene Maske
        if (uAuto < 0.5) a = (wSelfRaw > 0.0 ? 1.0 : (eSelf > 0.0 ? 0.0 : 1.0)) * cSelf;
        if (eSelf > 0.0 && wSelfRaw <= 1e-5) a = 0.0; // vom Filter ausgeschlossen
        // Weich zum Filterrand hin auslaufen. Die Anteile w / Σw allein bleiben bis zuletzt voll, dann
        // fiele die Maske pro Pixel hart auf null: sichtbare Treppen an Bogenseiten und Wänden.
        if (eSelf > 0.0) a *= fMax;
        float g = 1.0;
        if (uBright > 0.5 && eSelf > 0.0) g = mix(1.0, min(1.0, uEref / eSelf), uStrength);
        // Außerhalb des sichtbaren Teils zeigt der Projektor nichts: schwarz statt unverändert,
        // damit Vorschau und Export dort nichts vortäuschen.
        if (selfIn < 0.5) { gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0); return; }
        // Kein Projektor darf die Stelle bespielen (Flächenfilter): markieren (B = 1). Ist sie nur ein
        // schmaler Streifen, etwa eine steile Fläche an einem Grat, die der Projektor fast von der Kante
        // sieht, füllt FILL_SHADER sie aus der Umgebung. Sonst bliebe dort eine schwarze Strichellinie.
        if (eSelf > 0.0 && wRaw <= 1e-5) { gl_FragColor = vec4(0.0, 0.0, 1.0, 1.0); return; }
        float o = pow(clamp(a * g, 0.0, 1.0), 1.0 / uGamma);
        o += uDither * (hash(gl_FragCoord.xy) - 0.5) / 255.0;
        gl_FragColor = vec4(o, 1.0, 0.0, 1.0); // G = 1: gültiger Wert
        // Das Zwischenbild ist mehrfach abgetastet (MSAA): an Kanten stehen in G und B die Anteile.
      }`,
  };
}

// Zweiter Schritt der Maske. Das Zwischenbild ist mehrfach abgetastet, damit Kanten zu Wänden und
// ausgefilterten Flächen weich verlaufen statt als Treppe (R = Wert × Anteil gültig, G = Anteil gültig,
// B = Anteil ausgefiltert). Ausgefilterte Stellen, die als schmaler Streifen zwischen gültigen Werten
// liegen, bekommen den Wert der Nachbarn (linear über die schmalste Richtung). Ein Streifen wird ganz oder
// gar nicht gefüllt (Kriterium ist seine Breite, nicht der Abstand zum Rand). Breitere ausgefilterte
// Flächen (z. B. Seiten der Bögen) und der Hintergrund bleiben schwarz.
// Höchstens FILL_MAX Pixel bei 1920 Pixel Bildbreite, bei kleineren Masken entsprechend weniger.
export const FILL_MAX = 6;
export const fillSpan = (width) => Math.max(2, Math.round((FILL_MAX * width) / 1920)) + 1;
export const MASK_SAMPLES = 4;
const FILL_SHADER = {
  vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
  fragmentShader: /* glsl */ `
    varying vec2 vUv;
    uniform sampler2D tRaw; uniform vec2 uPx; uniform float uSpan;
    // gültiger Wert eines Nachbarn (überwiegend gültig), sonst -1
    float val(vec2 p){ vec4 q = texture2D(tRaw, p); return q.g > 0.5 ? q.r / q.g : -1.0; }
    void main(){
      vec4 c = texture2D(tRaw, vUv);
      float o = c.r, lit = c.g;
      if (c.b > 0.0) {
        float f = 0.0, best = 1e9;
        for (int k = 0; k < 4; k++) {
          vec2 d = k == 0 ? vec2(1.0, 0.0) : k == 1 ? vec2(0.0, 1.0) : k == 2 ? vec2(1.0, 1.0) : vec2(1.0, -1.0);
          float a = 0.0, b = 0.0, va = 0.0, vb = 0.0;
          for (int s = 1; s < ${FILL_MAX + 1}; s++) {
            if (float(s) >= uSpan) break;
            if (a == 0.0) { float v = val(vUv - d * uPx * float(s)); if (v >= 0.0) { a = float(s); va = v; } }
            if (b == 0.0) { float v = val(vUv + d * uPx * float(s)); if (v >= 0.0) { b = float(s); vb = v; } }
          }
          if (a > 0.0 && b > 0.0 && a + b <= uSpan && a + b < best) { best = a + b; f = (va * b + vb * a) / (a + b); }
        }
        // einzelne Reste (z. B. an Spitzen der Streifen): Mittel der gültigen direkten Nachbarn
        if (best > 1e8) {
          float sum = 0.0, cnt = 0.0;
          for (int k = 0; k < 9; k++) {
            float v = val(vUv + vec2(float(k - 3 * (k / 3)) - 1.0, float(k / 3) - 1.0) * uPx);
            if (v >= 0.0) { sum += v; cnt += 1.0; }
          }
          if (cnt >= 5.0) f = sum / cnt;
        }
        o += f * c.b;
        lit = max(lit, f > 0.0 ? c.b : 0.0);
      }
      // G: Stelle gilt als bespielt (gültig oder gefüllt). Daraus findet EDGE_SHADER die Ränder.
      gl_FragColor = vec4(o, lit > 0.5 ? 1.0 : 0.0, 0.0, 1.0);
    }`,
};

// Dritter Schritt: Ränder zu dunkel bleibenden Flächen (ausgefiltert, Wände, Modellrand) weich zeichnen.
// Die Maske hat nur halbe Auflösung; eine harte Kante wird am Projektor zur sichtbaren Treppe.
// Nur Pixel mit Rand in der Nähe werden gemittelt (Zelt 5 × 5), Überblendverläufe bleiben unberührt.
const EDGE_SHADER = {
  vertexShader: FILL_SHADER.vertexShader,
  fragmentShader: /* glsl */ `
    varying vec2 vUv;
    uniform sampler2D tMid; uniform vec2 uPx;
    void main(){
      vec4 c = texture2D(tMid, vUv);
      float sum = 0.0, wsum = 0.0, lo = 1.0, hi = 0.0;
      for (int k = 0; k < 25; k++) {
        float x = float(k - 5 * (k / 5)) - 2.0, y = float(k / 5) - 2.0;
        vec4 q = texture2D(tMid, vUv + vec2(x, y) * uPx);
        float w = (3.0 - abs(x)) * (3.0 - abs(y));
        sum += q.r * w; wsum += w; lo = min(lo, q.g); hi = max(hi, q.g);
      }
      float o = hi > lo ? sum / wsum : c.r;
      gl_FragColor = vec4(vec3(o), 1.0);
    }`,
};

/**
 * Überblendung für einen WebGL-Renderer. update(model, project) vor jedem Zeichnen aufrufen:
 * baut nur neu, was sich geändert hat.
 */
export class BlendGPU {
  constructor(renderer) {
    this.r = renderer;
    this.model = null;
    this.gKey = null;
    this.n = 0;
    this.projs = [];
    this.depth = [];
    this.mat = null;
    this.mesh = null;
    this.scene = new THREE.Scene();
    this.cam = new THREE.PerspectiveCamera();
    this.eref = null; // Referenzhelligkeit, null = noch nicht bestimmt
    this.axisY = []; // Lage der optischen Achse je Projektor (normierte Bildkoordinate y)
    this.bref = null; // hellstes Restlicht (Schwarzwert-Ausgleich), null = noch nicht bestimmt
    this.hideWalls = false;
    this.atlas = null; // { canvas, tex } eigene Masken aller Projektoren
    this.mKey = '';
    // true: eigene Masken stecken schon in renderMask() (andere Projektoren übernehmen ausgeblendete Stellen).
    // Dann darf der Aufrufer sie nicht noch einmal aufmultiplizieren.
    this.masksInside = false;
    this.raw = null; // Zwischenbilder der Maske (mehrfach abgetastet, gefüllt) vor dem Weichzeichnen der Ränder
    this.mid = null;
    this.pass = null;
  }

  _wall(kind) { if (this.mesh) this.mesh.material = wallMaterial(this.mat, WALL[kind], this.model, this.hideWalls); }

  /** Gibt die Liste der beteiligten Projektoren zurück. */
  update(model, project, { eref = true } = {}) {
    const b = project.blend || {};
    const gk = model ? geometryKey(project) : '';
    if (model !== this.model || gk !== this.gKey) {
      this.model = model;
      this.gKey = gk;
      this._rebuild(project);
    }
    const hide = !!project.view?.hideWalls;
    if (hide !== this.hideWalls) { this.hideWalls = hide; this.eref = null; }
    if (this.mat) {
      const u = this.mat.uniforms;
      u.uWidth.value = Math.max(0.01, b.width ?? 0.3);
      u.uAuto.value = b.auto ? 1 : 0;
      u.uBright.value = b.brightness ? 1 : 0;
      u.uStrength.value = b.brightnessStrength ?? 0.6;
      u.uGamma.value = b.gamma || 2.2;
      u.uTiltOn.value = b.tiltFilter ? 1 : 0;
      u.uTiltCos.value = Math.cos(((b.maxTilt ?? 65) * Math.PI) / 180);
      u.uIncOn.value = b.incFilter ? 1 : 0;
      u.uIncCos.value = Math.cos(((b.maxIncidence ?? 80) * Math.PI) / 180);
      u.uNearOn.value = (b.priority ?? 'near') === 'near' ? 1 : 0;
      // Übergang zwischen gleich weit entfernten Projektoren, folgt der Breite der Überblendung
      u.uNearTau.value = 0.015 + 0.1 * Math.max(0.01, b.width ?? 0.3);
      this._updateMasks(project);
      this._updateWarps(project, blackOn(b));
      this.projs.forEach((p, i) => {
        const q = project.projectors.find((x) => x.id === p.id);
        if (q) u[`uCol${i}`].value.set(q.color);
      });
      if (eref && b.brightness && this.eref == null) this._computeEref();
      u.uEref.value = this.eref ?? 1;
      const level = Math.min(1, Math.max(0, b.blackLevel ?? BLACK_DEFAULTS.blackLevel));
      if (eref && blackOn(b) && level > 0 && this.bref == null) this.bref = this._percentile(4, 0.98, 'mask');
      u.uSoft.value = Math.min(1, Math.max(0, b.blackSoft ?? BLACK_DEFAULTS.blackSoft));
      u.uBlackRef.value = level * (this.bref ?? 0);
      u.uBlackGain.value = blackGain(b.blackValue ?? BLACK_DEFAULTS.blackValue);
      // Fläche, von der das Restlicht kommt: erkannt oder von Hand (wirkt sofort, ohne neue Tiefenbilder)
      this.projs.forEach((p, i) => {
        const q = project.projectors.find((x) => x.id === p.id);
        if (!q) return;
        const pan = panelRect(q, project, this.axisY[i], b.blackPanel);
        u[`uPan${i}`].value.set(pan.half[0], pan.half[1], pan.center[0], pan.center[1]);
      });
    }
    return this.projs;
  }

  /** Feinkorrekturen in die gemeinsame Textur schreiben, nur wenn der Schwarzwert-Ausgleich läuft und sich etwas geändert hat. */
  _updateWarps(project, on) {
    const u = this.mat?.uniforms;
    if (!u?.uWarpAtlas) { this.wKey = ''; return; }
    if (!on) { u.uWarpOn.value = 0; this.wKey = ''; return; }
    const ps = this.projs.map((x) => project.projectors.find((q) => q.id === x.id));
    const key = JSON.stringify(ps.map((p) => (p?.warp && !isIdentity(p.warp) ? p.warp : 0)));
    if (key === this.wKey) return;
    this.wKey = key;
    this.wRev = (this.wRev || 0) + 1; // für den Schlüssel der Aufrufer (kurz statt der ganzen Feinkorrektur)
    if (!ps.some((p) => p?.warp && !isIdentity(p.warp))) { u.uWarpOn.value = 0; return; }
    const [tw, th] = WARP_TILE;
    const data = new Uint16Array(tw * th * this.n * 2);
    ps.forEach((p, i) => {
      const t = warpTile(p?.warp);
      for (let k = 0; k < t.length; k++) data[i * tw * th * 2 + k] = THREE.DataUtils.toHalfFloat(t[k]);
    });
    this.warpTex?.dispose();
    const tex = (this.warpTex = new THREE.DataTexture(data, tw, th * this.n, THREE.RGFormat, THREE.HalfFloatType));
    tex.minFilter = tex.magFilter = THREE.LinearFilter;
    tex.colorSpace = THREE.NoColorSpace;
    tex.needsUpdate = true;
    u.uWarpAtlas.value = tex;
    u.uWarpOn.value = 1;
  }

  /** Eigene Masken in die gemeinsame Textur zeichnen, nur wenn sie sich geändert haben. */
  _updateMasks(project) {
    if (!this.mat?.uniforms.uMaskAtlas) { this.masksInside = false; return; }
    const key = masksKey(project);
    this.masksInside = true;
    if (key === this.mKey) return;
    this.mKey = key;
    const u = this.mat.uniforms;
    const ps = this.projs.map((x) => project.projectors.find((q) => q.id === x.id));
    if (!ps.some((p) => p?.masks?.some(maskActive))) { u.uMaskOn.value = 0; return; }
    if (typeof document === 'undefined') { u.uMaskOn.value = 0; this.masksInside = false; this.mKey = ''; return; }
    if (!this.atlas) {
      const canvas = document.createElement('canvas');
      const tex = new THREE.CanvasTexture(canvas);
      tex.colorSpace = THREE.NoColorSpace;
      tex.minFilter = THREE.LinearFilter;
      tex.generateMipmaps = false;
      this.atlas = { canvas, tex };
    }
    const { canvas, tex } = this.atlas;
    if (canvas.width !== TILE_W || canvas.height !== TILE_H * this.n) {
      canvas.width = TILE_W; canvas.height = TILE_H * this.n;
      // neue Größe: Textur neu anlegen lassen
      tex.dispose();
    }
    const g = canvas.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    ps.forEach((p, i) => {
      if (!p?.masks?.some(maskActive)) return;
      const [W, H] = p.resolution;
      g.drawImage(renderMaskCanvas(p.masks, W, H, TILE_W / W), 0, i * TILE_H, TILE_W, TILE_H);
    });
    tex.needsUpdate = true;
    u.uMaskAtlas.value = tex;
    u.uMaskOn.value = 1;
  }

  _dispose() {
    this.mKey = '';
    this.depth.forEach((rt) => { rt.depthTexture.dispose(); rt.dispose(); });
    this.depth = [];
    this.mat?.dispose();
    this.mat = null;
    if (this.mesh) this.scene.remove(this.mesh);
    this.mesh = null;
  }

  _rebuild(project) {
    this._dispose();
    this.eref = null;
    this.bref = null;
    this.axisY = [];
    const model = this.model;
    const projs = model ? blendProjectors(project) : [];
    this.projs = projs.map((p) => ({ id: p.id, solution: p.solution }));
    this.n = projs.length;
    if (!this.n) return;
    const r = this.r;
    const near = (this.near = model.radius / 200), far = (this.far = model.radius * 20);
    const prevRT = r.getRenderTarget();
    const prevClear = r.getClearColor(new THREE.Color()), prevAlpha = r.getClearAlpha();
    // 1) Tiefenbilder je Projektor (halbe Auflösung reicht)
    const depthScene = new THREE.Scene();
    const depthMat = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, colorWrite: false });
    depthScene.add(new THREE.Mesh(model.geometry, depthMat));
    this.depth = projs.map((p) => {
      const w = Math.max(1, Math.round(p.solution.width / 2)), h = Math.max(1, Math.round(p.solution.height / 2));
      const rt = new THREE.WebGLRenderTarget(w, h, { depthTexture: new THREE.DepthTexture(w, h, THREE.UnsignedIntType) });
      rt.depthTexture.minFilter = rt.depthTexture.magFilter = THREE.NearestFilter;
      applySolutionToCamera(this.cam, p.solution, near, far);
      r.setRenderTarget(rt);
      r.setClearColor(0x000000, 1);
      r.clear();
      r.render(depthScene, this.cam);
      return rt;
    });
    depthMat.dispose();
    r.setRenderTarget(prevRT);
    r.setClearColor(prevClear, prevAlpha);
    // 2) Shader
    const uniforms = {
      uSelf: { value: 0 }, uWidth: { value: 0.3 }, uBias: { value: model.radius * 0.01 },
      uNear: { value: near }, uFar: { value: far },
      uAuto: { value: 1 }, uBright: { value: 0 }, uStrength: { value: 0.6 },
      uEref: { value: 1 }, uGamma: { value: 2.2 }, uMode: { value: 0 }, uDither: { value: 0 },
      uLightDir: { value: new THREE.Vector3(0.3, -1, 0.2).normalize() },
      uTiltOn: { value: 0 }, uTiltCos: { value: 0 }, uIncOn: { value: 0 }, uIncCos: { value: 0 },
      uNearOn: { value: 1 }, uNearTau: { value: 0.05 },
      uSoft: { value: 0 }, uBlackRef: { value: 0 }, uBlackGain: { value: 0 },
    };
    // Eigene Masken als zusätzliche Textur, falls neben den Tiefenbildern noch eine Einheit frei ist
    const atlas = this.n + 1 <= (r.capabilities?.maxTextures ?? 16);
    if (atlas) Object.assign(uniforms, { uMaskAtlas: { value: null }, uMaskOn: { value: 0 } });
    // Feinkorrekturen als weitere Textur, falls noch eine Einheit frei ist
    const warps = this.n + 2 <= (r.capabilities?.maxTextures ?? 16);
    if (warps) Object.assign(uniforms, { uWarpAtlas: { value: null }, uWarpOn: { value: 0 } });
    else console.warn('Schwarzwert-Ausgleich: keine Textureinheit für die Feinkorrektur frei, Bildränder ohne Feinkorrektur');
    this.wKey = '';
    projs.forEach((p, i) => {
      const s = p.solution;
      uniforms[`uVP${i}`] = { value: viewProjMatrix(s, near, far) };
      uniforms[`uDepth${i}`] = { value: this.depth[i].depthTexture };
      uniforms[`uC${i}`] = { value: new THREE.Vector3(...s.center) };
      // Bildmodus mit Beschnitt: nur der sichtbare Teil des Signals zählt als bespielt
      const vis = lensFor(p, project).visible || [1, 1];
      uniforms[`uVis${i}`] = { value: new THREE.Vector2(vis[0], vis[1]) };
      // Panel (Restlicht bei Schwarz): halbe Größe und Mitte, siehe panelRect
      const ax = new THREE.Vector3(s.R[2][0], s.R[2][1], s.R[2][2]).normalize().add(new THREE.Vector3(...s.center)).applyMatrix4(uniforms[`uVP${i}`].value);
      this.axisY[i] = ax.y;
      uniforms[`uPan${i}`] = { value: new THREE.Vector4(1, 1, 0, 0) };
      // optische Achse in Welt = 3. Zeile von R
      uniforms[`uAx${i}`] = { value: new THREE.Vector3(s.R[2][0], s.R[2][1], s.R[2][2]).normalize() };
      uniforms[`uCol${i}`] = { value: new THREE.Color(p.color || '#ffffff') };
    });
    this.mat = new THREE.ShaderMaterial({ ...buildShader(this.n, atlas, warps), uniforms, side: THREE.DoubleSide });
    this.mesh = new THREE.Mesh(model.geometry, this.mat);
    this.scene.add(this.mesh);
  }

  /** Referenzhelligkeit: 5 %-Perzentil der Bestrahlungsstärke über alle Projektoren. */
  _computeEref() { this.eref = this._percentile(1, 0.05, 'depth'); }

  /** Perzentil der kodierten Größe (uMode 1: eigene Bestrahlungsstärke, 4: Restlicht aller) über alle Projektorbilder. */
  _percentile(mode, q, wall) {
    const r = this.r, u = this.mat.uniforms;
    const prevRT = r.getRenderTarget();
    const prevClear = r.getClearColor(new THREE.Color()), prevAlpha = r.getClearAlpha();
    u.uMode.value = mode;
    if (wall === 'depth') this._wall('depth'); else this.mesh.material = this.mat;
    const vals = [];
    this.projs.forEach((p, i) => {
      u.uSelf.value = i;
      const w = 240, h = Math.max(1, Math.round((240 * p.solution.height) / p.solution.width));
      const rt = new THREE.WebGLRenderTarget(w, h);
      applySolutionToCamera(this.cam, p.solution, this.near, this.far);
      r.setRenderTarget(rt);
      r.setClearColor(0x000000, 0);
      r.clear();
      r.render(this.scene, this.cam);
      const buf = new Uint8Array(w * h * 4);
      r.readRenderTargetPixels(rt, 0, 0, w, h, buf);
      for (let k = 0; k < buf.length; k += 4) {
        if (buf[k + 3] === 0) continue;
        vals.push((buf[k] / 255 + buf[k + 1] / 255 / 255) * 24 - 12);
      }
      rt.dispose();
    });
    vals.sort((a, c) => a - c);
    u.uMode.value = 0;
    r.setRenderTarget(prevRT);
    r.setClearColor(prevClear, prevAlpha);
    return vals.length ? Math.exp(vals[Math.min(vals.length - 1, Math.floor(vals.length * q))]) : 1;
  }

  /**
   * Schwarzwert-Anhebung eines Projektors in ein Render-Target zeichnen (linear: Anteil von Weiß, der zum
   * Bild addiert wird). Das Ziel sollte mehrfach abgetastet sein (weiche Kanten). false, wenn er nicht teilnimmt.
   */
  renderBlack(id, target) {
    const i = this.projs.findIndex((p) => p.id === id);
    if (i < 0 || !this.mat) return false;
    const r = this.r, u = this.mat.uniforms;
    u.uMode.value = 3;
    // Wände bekommen das Restlicht genauso ab, also auch dort ausgleichen
    this.mesh.material = this.mat;
    u.uSelf.value = i;
    applySolutionToCamera(this.cam, this.projs[i].solution, this.near, this.far);
    const prevRT = r.getRenderTarget();
    const prevClear = r.getClearColor(new THREE.Color()), prevAlpha = r.getClearAlpha();
    r.setRenderTarget(target);
    r.setClearColor(0x000000, 1);
    r.clear();
    r.render(this.scene, this.cam);
    u.uMode.value = 0;
    r.setRenderTarget(prevRT);
    r.setClearColor(prevClear, prevAlpha);
    return true;
  }

  /** Maske eines Projektors in ein Render-Target zeichnen (weiß = volle Helligkeit). false, wenn er nicht teilnimmt. */
  renderMask(id, target, { dither = false } = {}) {
    const i = this.projs.findIndex((p) => p.id === id);
    if (i < 0 || !this.mat) return false;
    const r = this.r, u = this.mat.uniforms;
    u.uMode.value = 0;
    this._wall('mask');
    u.uSelf.value = i;
    u.uDither.value = dither ? 1 : 0;
    applySolutionToCamera(this.cam, this.projs[i].solution, this.near, this.far);
    const prevRT = r.getRenderTarget();
    const prevClear = r.getClearColor(new THREE.Color()), prevAlpha = r.getClearAlpha();
    const W = target.width, H = target.height;
    const rt = (key, samples) => {
      let t = this[key];
      if (!t) {
        t = this[key] = new THREE.WebGLRenderTarget(W, H, { type: target.texture.type, samples, depthBuffer: !!samples, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
        t.texture.colorSpace = THREE.NoColorSpace;
      } else if (t.width !== W || t.height !== H) t.setSize(W, H);
      return t;
    };
    const raw = rt('raw', MASK_SAMPLES), mid = rt('mid', 0);
    if (!this.pass) {
      const fill = new THREE.ShaderMaterial({ ...FILL_SHADER, uniforms: { tRaw: { value: null }, uPx: { value: new THREE.Vector2() }, uSpan: { value: 3 } }, depthTest: false, depthWrite: false });
      const edge = new THREE.ShaderMaterial({ ...EDGE_SHADER, uniforms: { tMid: { value: null }, uPx: { value: new THREE.Vector2() } }, depthTest: false, depthWrite: false });
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), fill);
      const sc = new THREE.Scene();
      sc.add(mesh);
      this.pass = { fill, edge, mesh, scene: sc, cam: new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1) };
    }
    const P = this.pass;
    r.setRenderTarget(raw);
    // außerhalb des Modells: kein Licht (schwarz)
    r.setClearColor(0x000000, 1);
    r.clear();
    r.render(this.scene, this.cam);
    // schmale ausgefilterte Streifen füllen
    P.fill.uniforms.tRaw.value = raw.texture;
    P.fill.uniforms.uPx.value.set(1 / W, 1 / H);
    P.fill.uniforms.uSpan.value = fillSpan(W);
    P.mesh.material = P.fill;
    r.setRenderTarget(mid);
    r.clear();
    r.render(P.scene, P.cam);
    // Ränder weich, Ergebnis als Graustufen ins Ziel
    P.edge.uniforms.tMid.value = mid.texture;
    P.edge.uniforms.uPx.value.set(1 / W, 1 / H);
    P.mesh.material = P.edge;
    r.setRenderTarget(target);
    r.clear();
    r.render(P.scene, P.cam);
    r.setRenderTarget(prevRT);
    r.setClearColor(prevClear, prevAlpha);
    return true;
  }

  /** Material für die 3D-Ansicht (Überblendzonen sichtbar), oder null ohne kalibrierte Projektoren. */
  vizMaterial() {
    if (!this.mat) return null;
    this.mat.uniforms.uMode.value = 2;
    return wallMaterial(this.mat, WALL.viz, this.model, this.hideWalls);
  }

  dispose() {
    this._dispose();
    this.atlas?.tex.dispose(); this.atlas = null;
    this.warpTex?.dispose(); this.warpTex = null;
    this.raw?.dispose(); this.raw = null;
    this.mid?.dispose(); this.mid = null;
    if (this.pass) { this.pass.fill.dispose(); this.pass.edge.dispose(); this.pass.mesh.geometry.dispose(); this.pass = null; }
  }
}

/** Maske als Graustufen-Canvas auslesen (für Vorschau und Export). */
export function readMask(gpu, id, W, H, { dither = true } = {}) {
  const rt = new THREE.WebGLRenderTarget(W, H);
  if (!gpu.renderMask(id, rt, { dither })) { rt.dispose(); return null; }
  const buf = new Uint8Array(W * H * 4);
  gpu.r.readRenderTargetPixels(rt, 0, 0, W, H, buf);
  rt.dispose();
  // vertikal spiegeln (GL-Ursprung unten links)
  const img = new ImageData(W, H);
  const row = W * 4;
  for (let y = 0; y < H; y++) img.data.set(buf.subarray((H - 1 - y) * row, (H - y) * row), y * row);
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  c.getContext('2d').putImageData(img, 0, 0);
  return c;
}
