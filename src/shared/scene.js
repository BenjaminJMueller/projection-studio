// Gemeinsame 3D-Bausteine für Hauptfenster und Ausgabefenster.
import * as THREE from 'three';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { viewMatrixGL, projectionMatrixGL, cameraWorldMatrix } from '../core/export.js';

export const PROJECTOR_COLORS = ['#e5645c', '#e3a33f', '#5bb37b', '#4b9ddb', '#9a7ddc', '#d46a9d', '#3fae9f', '#aeb04b',
  '#c9784a', '#6f8fe0', '#58b8c9', '#c45fc4', '#8fb35a', '#d98f8f', '#7d9aa8', '#b58e5c'];

/** OBJ-Text -> Geometrien. Alle Meshes werden zu einer Geometrie zusammengeführt. */
export function buildModel(objText, featureAngle = 28) {
  const group = new OBJLoader().parse(objText);
  const geos = [];
  group.traverse((o) => {
    if (o.isMesh) {
      o.updateMatrixWorld(true);
      const g = o.geometry.clone();
      g.applyMatrix4(o.matrixWorld);
      if (!g.attributes.uv) {
        g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(g.attributes.position.count * 2), 2));
      }
      if (!g.attributes.normal) g.computeVertexNormals();
      geos.push(g);
    }
  });
  if (!geos.length) throw new Error('Keine Flächen im Modell gefunden.');
  let geometry = geos.length === 1 ? geos[0] : mergeGeos(geos);
  if (geometry.index) geometry = geometry.toNonIndexed();
  // Wände (senkrechte Flächen) ans Ende sortieren, damit sie sich als eigene Gruppe dunkel zeichnen lassen.
  // Die Lage der Dreiecke im Raum ändert sich nicht, Kalibrierungen bleiben gültig.
  const wallStart = sortWallsLast(geometry);
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  // Kanten für Linien-Darstellung (Grate, Ränder): ideal zum Wiedererkennen auf der Decke
  const posOnly = new THREE.BufferGeometry();
  posOnly.setAttribute('position', geometry.attributes.position);
  const welded = mergeVertices(posOnly, 1e-5);
  const edges = new THREE.EdgesGeometry(welded, featureAngle);
  // Snap-Kandidaten: Endpunkte der Merkmalskanten (Ecken, Grate) + alle Vertices als Rückfall
  const fv = dedupe(edges.attributes.position.array);
  return {
    geometry,
    edges,
    welded,
    featureVertices: fv,
    allVertices: welded.attributes.position.array,
    box: geometry.boundingBox.clone(),
    radius: geometry.boundingSphere.radius,
    center: geometry.boundingSphere.center.clone(),
    triangles: geometry.attributes.position.count / 3,
    // Wände: Vertices ab wallStart (Gruppe 1 der Geometrie)
    wallStart,
    wallTriangles: (geometry.attributes.position.count - wallStart) / 3,
  };
}

// Ab dieser Neigung gegenüber der Waagerechten gilt eine Fläche als Wand. Die Wände im Beispielmodell
// stehen fast alle steiler als 80°, die Gewölbeflächen sind deutlich flacher.
export const WALL_TILT = 78;

/**
 * Dreiecke als Wand einstufen (1) oder nicht (0). pos: Positionen ohne Index (9 Werte je Dreieck).
 * Zuerst nach der Flächennormale, dann gegen Rauschen geglättet: ein schräges Dreieck (ab 45°), das an
 * mindestens zwei Kanten an Wand grenzt, wird Wand; ein Wand-Dreieck ganz ohne Wand-Nachbarn nicht.
 * So bleiben keine hellen Flecken in der Wand und keine dunklen Flecken im Gewölbe. Flache Flächen
 * (Decke) und schmale Bogenseiten bleiben, wie sie sind.
 */
export function classifyWalls(pos, { minTilt = WALL_TILT, up = 1, passes = 3 } = {}) {
  const nt = Math.floor(pos.length / 9);
  const wall = new Uint8Array(nt);
  const steep = new Uint8Array(nt); // steiler als 45°: darf zur Wand werden
  const sinMax = Math.cos((minTilt * Math.PI) / 180); // |n_up| darunter = steiler als minTilt
  for (let t = 0; t < nt; t++) {
    const o = t * 9;
    const ux = pos[o + 3] - pos[o], uy = pos[o + 4] - pos[o + 1], uz = pos[o + 5] - pos[o + 2];
    const vx = pos[o + 6] - pos[o], vy = pos[o + 7] - pos[o + 1], vz = pos[o + 8] - pos[o + 2];
    const n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    const len = Math.hypot(n[0], n[1], n[2]);
    if (len > 0) { const c = Math.abs(n[up]) / len; wall[t] = c < sinMax ? 1 : 0; steep[t] = c < Math.SQRT1_2 ? 1 : 0; }
  }
  if (!passes || nt < 2) return wall;
  // Nachbarschaft über gemeinsame Kanten (Ecken auf 1e-5 gerundet verschweißt)
  const ids = new Map();
  const vid = new Uint32Array(nt * 3);
  for (let i = 0; i < nt * 3; i++) {
    const k = `${Math.round(pos[i * 3] * 1e5)},${Math.round(pos[i * 3 + 1] * 1e5)},${Math.round(pos[i * 3 + 2] * 1e5)}`;
    let id = ids.get(k);
    if (id === undefined) { id = ids.size; ids.set(k, id); }
    vid[i] = id;
  }
  const nv = ids.size;
  const edgeTri = new Map(); // Kante -> erstes Dreieck
  const nb = new Int32Array(nt * 3).fill(-1);
  const link = (a, b) => { for (let j = 0; j < 3; j++) if (nb[a * 3 + j] < 0) { nb[a * 3 + j] = b; return; } };
  for (let t = 0; t < nt; t++) {
    for (let j = 0; j < 3; j++) {
      const a = vid[t * 3 + j], b = vid[t * 3 + ((j + 1) % 3)];
      if (a === b) continue;
      const k = a < b ? a * nv + b : b * nv + a;
      const o = edgeTri.get(k);
      if (o === undefined) edgeTri.set(k, t);
      else if (o >= 0) { link(t, o); link(o, t); edgeTri.set(k, -1); } // nicht-mannigfaltige Kanten ignorieren
    }
  }
  for (let pass = 0; pass < passes; pass++) {
    let changed = 0;
    const next = wall.slice();
    for (let t = 0; t < nt; t++) {
      let walls = 0, others = 0;
      for (let j = 0; j < 3; j++) { const q = nb[t * 3 + j]; if (q < 0) continue; if (wall[q]) walls++; else others++; }
      if (!wall[t] && steep[t] && walls >= 2) { next[t] = 1; changed++; }
      else if (wall[t] && !walls && others >= 2) { next[t] = 0; changed++; }
    }
    wall.set(next);
    if (!changed) break;
  }
  return wall;
}

/** Wand-Dreiecke stabil ans Ende sortieren und als Gruppen 0 (Fläche) und 1 (Wand) eintragen. Rückgabe: erster Wand-Vertex. */
function sortWallsLast(g) {
  const P = g.attributes.position;
  const nt = P.count / 3;
  const wall = classifyWalls(P.array);
  let walls = 0;
  for (let t = 0; t < nt; t++) walls += wall[t];
  const start = (nt - walls) * 3;
  if (walls && walls < nt) {
    const order = new Uint32Array(nt);
    let a = 0, b = nt - walls;
    for (let t = 0; t < nt; t++) order[wall[t] ? b++ : a++] = t;
    for (const name of Object.keys(g.attributes)) {
      const attr = g.attributes[name], k = attr.itemSize * 3, src = attr.array;
      const dst = new src.constructor(src.length);
      for (let i = 0; i < nt; i++) dst.set(src.subarray(order[i] * k, order[i] * k + k), i * k);
      g.setAttribute(name, new THREE.BufferAttribute(dst, attr.itemSize, attr.normalized));
    }
  }
  g.clearGroups();
  g.addGroup(0, start, 0);
  g.addGroup(start, P.count - start, 1);
  return start;
}

/**
 * Material für das Modell, wahlweise mit dunklen Wänden: bei hideWalls ein Paar [Fläche, Wand]
 * für die Gruppen aus buildModel. Das Paar wird je Material nur einmal angelegt.
 */
const wallPairs = new WeakMap();
export function wallMaterial(mat, wallMat, model, hideWalls) {
  if (!hideWalls || !model?.wallTriangles) return mat;
  let m = wallPairs.get(mat);
  if (!m) { m = new WeakMap(); wallPairs.set(mat, m); }
  let pair = m.get(wallMat);
  if (!pair) { pair = [mat, wallMat]; m.set(wallMat, pair); }
  return pair;
}

function mergeGeos(geos) {
  let n = 0;
  for (const g of geos) n += g.attributes.position.count;
  const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), uv = new Float32Array(n * 2);
  let o = 0;
  for (const g of geos) {
    const gg = g.index ? g.toNonIndexed() : g;
    pos.set(gg.attributes.position.array, o * 3);
    nor.set(gg.attributes.normal.array, o * 3);
    uv.set(gg.attributes.uv.array, o * 2);
    o += gg.attributes.position.count;
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return out;
}

function dedupe(arr) {
  const seen = new Set();
  const out = [];
  for (let i = 0; i < arr.length; i += 3) {
    const k = `${arr[i].toFixed(4)},${arr[i + 1].toFixed(4)},${arr[i + 2].toFixed(4)}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(arr[i], arr[i + 1], arr[i + 2]);
  }
  return new Float32Array(out);
}

const toM4 = (rows) => new THREE.Matrix4().set(...rows.flat());

/** Setzt eine three.js-Kamera exakt auf die kalibrierte Projektor-Kamera. */
export function applySolutionToCamera(cam, sol, near = 0.05, far = 200) {
  cam.matrixAutoUpdate = false;
  cam.matrixWorldAutoUpdate = false;
  cam.matrixWorld.copy(toM4(cameraWorldMatrix(sol)));
  cam.matrixWorldInverse.copy(toM4(viewMatrixGL(sol)));
  cam.projectionMatrix.copy(toM4(projectionMatrixGL(sol, near, far)));
  cam.projectionMatrixInverse.copy(cam.projectionMatrix).invert();
  cam.matrix.copy(cam.matrixWorld);
  cam.userData.calibrated = true;
  return cam;
}

/** Test-/Rasterbild über die UV-Koordinaten des Modells. */
export function makeUvGridTexture(size = 2048, label = '') {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  g.fillStyle = '#0b0b0b';
  g.fillRect(0, 0, size, size);
  const n = 16;
  for (let i = 0; i <= n; i++) {
    const p = (i / n) * size;
    g.strokeStyle = i % 4 === 0 ? '#ffffff' : '#7a7a7a';
    g.lineWidth = i % 4 === 0 ? 6 : 2;
    g.beginPath(); g.moveTo(p, 0); g.lineTo(p, size); g.stroke();
    g.beginPath(); g.moveTo(0, p); g.lineTo(size, p); g.stroke();
  }
  g.fillStyle = '#ffffff';
  g.font = `${size / 40}px sans-serif`;
  for (let i = 0; i < n; i += 2)
    for (let j = 0; j < n; j += 2) g.fillText(`${String.fromCharCode(65 + i)}${j + 1}`, (i / n) * size + 10, (j / n) * size + size / 32);
  if (label) {
    g.font = `bold ${size / 10}px sans-serif`;
    g.fillText(label, size * 0.4, size * 0.55);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

/**
 * Prüfbild „Überlappung“: feines Raster im Raum (gleicher Abstand auf jeder Fläche, Linien ~1,5 px breit)
 * in der Farbe des Projektors, sonst fast schwarz. Wo zwei Projektoren genau übereinander liegen, decken
 * sich ihre Linien; ein Versatz zeigt sich als doppelte, verschiedenfarbige Linien.
 */
export function makeOverlapCheckMaterial() {
  return new THREE.ShaderMaterial({
    uniforms: { uColor: { value: new THREE.Color(1, 1, 1) }, uSpacing: { value: 0.1 } },
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      varying vec3 vWorld;
      void main(){ vec4 w = modelMatrix * vec4(position, 1.0); vWorld = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor; uniform float uSpacing;
      varying vec3 vWorld;
      void main(){
        vec3 c = vWorld / uSpacing, fw = fwidth(c);
        float line = 0.0;
        for (int a = 0; a < 3; a++) {
          if (fw[a] < 1e-4 || fw[a] > 0.35) continue; // Fläche parallel zur Ebene oder Raster zu fein
          float d = abs(fract(c[a] - 0.5) - 0.5) / fw[a];
          line = max(line, 1.0 - smoothstep(0.4, 1.4, d));
        }
        gl_FragColor = vec4(uColor * (0.07 + 0.93 * line), 1.0);
      }`,
  });
}

/**
 * Shader-Material für die Arbeitsansicht: Modell grau schattiert, darüber die
 * Abdeckung aller kalibrierten Projektoren (farbig) und das Pixelraster des aktiven.
 * So sieht man sofort, wie das Bild gerade auf dem Modell liegt und wo es sich überlappt.
 */
export function makeCoverageMaterial(maxProjectors = 8) {
  const uniforms = {
    uCount: { value: 0 },
    uActive: { value: -1 },
    uViewProj: { value: Array.from({ length: maxProjectors }, () => new THREE.Matrix4()) },
    uColor: { value: Array.from({ length: maxProjectors }, () => new THREE.Color()) },
    uRes: { value: Array.from({ length: maxProjectors }, () => new THREE.Vector2(1920, 1080)) },
    // sichtbarer Anteil des Signals je Projektor (Bildmodus mit Beschnitt), 1 = alles
    uVis: { value: Array.from({ length: maxProjectors }, () => new THREE.Vector2(1, 1)) },
    uOpacity: { value: 0.35 },
    uLightDir: { value: new THREE.Vector3(0.3, -1, 0.2).normalize() },
  };
  const mat = new THREE.ShaderMaterial({
    uniforms,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      varying vec3 vWorld; varying vec3 vNormal;
      void main(){
        vec4 w = modelMatrix * vec4(position,1.0);
        vWorld = w.xyz; vNormal = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: /* glsl */ `
      #define MAXP ${maxProjectors}
      uniform int uCount; uniform int uActive;
      uniform mat4 uViewProj[MAXP]; uniform vec3 uColor[MAXP]; uniform vec2 uRes[MAXP]; uniform vec2 uVis[MAXP];
      uniform float uOpacity; uniform vec3 uLightDir;
      varying vec3 vWorld; varying vec3 vNormal;
      void main(){
        vec3 n = normalize(vNormal);
        float shade = 0.35 + 0.5 * abs(dot(n, uLightDir));
        vec3 col = vec3(0.62) * shade;
        vec3 cover = vec3(0.0); float k = 0.0;
        for (int i = 0; i < MAXP; i++) {
          if (i >= uCount) break;
          vec4 c = uViewProj[i] * vec4(vWorld, 1.0);
          if (c.w <= 0.0) continue;
          vec2 ndc = c.xy / c.w;
          if (abs(ndc.x) > uVis[i].x || abs(ndc.y) > uVis[i].y) continue;
          float a = (i == uActive) ? 1.0 : 0.6;
          cover += uColor[i] * a; k += 1.0;
          if (i == uActive) {
            vec2 px = (ndc * 0.5 + 0.5) * uRes[i];
            vec2 g = abs(fract(px / 120.0 - 0.5) - 0.5) * 120.0;
            vec2 fw = fwidth(px) * 1.2;
            float line = 1.0 - min(min(g.x / fw.x, g.y / fw.y), 1.0);
            float border = step(0.985, max(abs(ndc.x) / uVis[i].x, abs(ndc.y) / uVis[i].y));
            cover += uColor[i] * (line * 1.5 + border * 2.0);
          }
        }
        if (k > 0.0) col = mix(col, cover / max(k, 1.0) + col * 0.3, uOpacity + (k > 1.0 ? 0.15 : 0.0));
        if (k > 1.0) col += vec3(0.08);
        gl_FragColor = vec4(col, 1.0);
      }`,
  });
  return mat;
}

/** Linien eines Projektor-Frustums (Pyramide bis zur Tiefe depth) in Weltkoordinaten. */
export function frustumLines(sol, depth, visible = [1, 1]) {
  const { width: W, height: H } = sol;
  // sichtbarer, zentrierter Ausschnitt des Signals (Bildmodus mit Beschnitt)
  const x0 = (W * (1 - visible[0])) / 2, y0 = (H * (1 - visible[1])) / 2;
  const corners = [[x0, y0], [W - x0, y0], [W - x0, H - y0], [x0, H - y0]];
  const m = sol.mirror ? -1 : 1;
  const Rt = [
    [sol.R[0][0], sol.R[1][0], sol.R[2][0]],
    [sol.R[0][1], sol.R[1][1], sol.R[2][1]],
    [sol.R[0][2], sol.R[1][2], sol.R[2][2]],
  ];
  const C = sol.center;
  const pts = corners.map(([u, v]) => {
    const dc = [(m * (u - sol.cx)) / sol.f, (v - sol.cy) / sol.f, 1];
    const d = [
      Rt[0][0] * dc[0] + Rt[0][1] * dc[1] + Rt[0][2] * dc[2],
      Rt[1][0] * dc[0] + Rt[1][1] * dc[1] + Rt[1][2] * dc[2],
      Rt[2][0] * dc[0] + Rt[2][1] * dc[1] + Rt[2][2] * dc[2],
    ];
    return [C[0] + d[0] * depth, C[1] + d[1] * depth, C[2] + d[2] * depth];
  });
  const seg = [];
  for (let i = 0; i < 4; i++) {
    seg.push(...C, ...pts[i]);
    seg.push(...pts[i], ...pts[(i + 1) % 4]);
  }
  // optische Achse
  const ax = [Rt[0][2], Rt[1][2], Rt[2][2]];
  seg.push(...C, C[0] + ax[0] * depth * 0.5, C[1] + ax[1] * depth * 0.5, C[2] + ax[2] * depth * 0.5);
  return new Float32Array(seg);
}

export function viewProjMatrix(sol, near = 0.05, far = 200) {
  const V = toM4(viewMatrixGL(sol));
  const P = toM4(projectionMatrixGL(sol, near, far));
  return P.multiply(V);
}
