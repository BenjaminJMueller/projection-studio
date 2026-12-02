// Kleine 3D-Ansicht im Kamera-Ergebnis: Welcher Teil des Projektorbilds ist auf dem Modell schon gemessen?
// Gleiche Kacheln wie die Karte darüber (coverageReport, 8 × 5), dazu die Kamera-Standorte.
// Ein einziger WebGL-Kontext für die ganze Laufzeit, gezeichnet wird nur bei Änderungen.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { viewProjMatrix } from '../shared/scene.js';

const MAXP = 8;

/** Kachel (Spalte, Zeile) eines Projektorpixels, wie in coverageReport. */
export function tileOf(u, v, W, H, gx, gy) {
  return [Math.min(gx - 1, Math.max(0, Math.floor((u / W) * gx))), Math.min(gy - 1, Math.max(0, Math.floor((v / H) * gy)))];
}

/** Projektorpixel aus NDC der Projektor-Matrix (viewProjMatrix): u nach rechts, v nach unten. */
export const ndcToPixel = (x, y, W, H) => [((x + 1) / 2) * W, ((1 - y) / 2) * H];

/** Raster aller Einträge als eine Textur: Eintrag i belegt die Zeilen i·gy … i·gy+gy−1. */
export function packGrids(items, gx, gy) {
  const data = new Uint8Array(gx * gy * Math.max(1, items.length) * 4);
  items.forEach((it, i) => it.grid.forEach((on, k) => {
    const o = ((i * gy + Math.floor(k / gx)) * gx + (k % gx)) * 4;
    data[o] = on ? 255 : 0; data[o + 3] = 255;
  }));
  return data;
}

function material() {
  return new THREE.ShaderMaterial({
    side: THREE.DoubleSide,
    uniforms: {
      uCount: { value: 0 },
      uViewProj: { value: Array.from({ length: MAXP }, () => new THREE.Matrix4()) },
      uColor: { value: Array.from({ length: MAXP }, () => new THREE.Color()) },
      uVis: { value: Array.from({ length: MAXP }, () => new THREE.Vector2(1, 1)) },
      uGrid: { value: new THREE.Vector2(8, 5) },
      uTex: { value: null },
      uLightDir: { value: new THREE.Vector3(0.3, -1, 0.2).normalize() },
    },
    vertexShader: /* glsl */ `
      varying vec3 vWorld; varying vec3 vNormal;
      void main(){
        vec4 w = modelMatrix * vec4(position, 1.0);
        vWorld = w.xyz; vNormal = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: /* glsl */ `
      #define MAXP ${MAXP}
      uniform int uCount; uniform mat4 uViewProj[MAXP]; uniform vec3 uColor[MAXP]; uniform vec2 uVis[MAXP];
      uniform vec2 uGrid; uniform sampler2D uTex; uniform vec3 uLightDir;
      varying vec3 vWorld; varying vec3 vNormal;
      void main(){
        float shade = 0.45 + 0.55 * abs(dot(normalize(vNormal), uLightDir));
        vec3 col = vec3(0.30) * shade;
        // Überschneidungen: gemessen, sobald ein Projektor dort gemessen hat
        float inside = 0.0, on = 0.0, line = 0.0, border = 0.0; vec3 bcol = vec3(0.0);
        for (int i = 0; i < MAXP; i++) {
          if (i >= uCount) break;
          vec4 c = uViewProj[i] * vec4(vWorld, 1.0);
          if (c.w <= 0.0) continue;
          vec2 ndc = c.xy / c.w;
          if (abs(ndc.x) > uVis[i].x || abs(ndc.y) > uVis[i].y) continue;
          inside = 1.0;
          // Projektorpixel (v nach unten) -> Kachel wie in coverageReport
          vec2 tp = vec2(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5) * uGrid;
          vec2 t = clamp(floor(tp), vec2(0.0), uGrid - 1.0);
          on = max(on, texture2D(uTex, vec2((t.x + 0.5) / uGrid.x, (float(i) * uGrid.y + t.y + 0.5) / (uGrid.y * float(uCount)))).r);
          vec2 g = abs(fract(tp - 0.5) - 0.5);
          vec2 fw = max(fwidth(tp), vec2(1e-5));
          line = max(line, 1.0 - min(min(g.x / fw.x, g.y / fw.y), 1.0));
          vec2 e = abs(ndc) / uVis[i];
          vec2 fe = fwidth(e) * 1.6;
          float b = max(smoothstep(1.0 - fe.x, 1.0, e.x), smoothstep(1.0 - fe.y, 1.0, e.y));
          if (b > border) { border = b; bcol = uColor[i]; }
        }
        if (inside > 0.0) {
          // gemessen: grün wie die Kacheln; noch nicht gemessen: helles Grau mit feiner Schraffur
          vec2 sp = gl_FragCoord.xy / 6.0;
          float hatch = step(0.5, fract(sp.x + sp.y));
          vec3 miss = vec3(0.62) * shade * (0.82 + 0.18 * hatch);
          col = mix(miss, vec3(0.19, 0.63, 0.31) * (0.55 + 0.45 * shade), on);
          col = mix(col, col * 0.55, line * 0.8);
          col = mix(col, bcol, border);
        }
        gl_FragColor = vec4(col, 1.0);
      }`,
  });
}

/** Runde Marke mit Zahl (Kamera-Standort), feste Größe in Bildschirmpixeln. */
function badge(text) {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  g.beginPath(); g.arc(32, 32, 27, 0, Math.PI * 2);
  g.fillStyle = '#ffffff'; g.fill();
  g.lineWidth = 4; g.strokeStyle = 'rgba(0,0,0,.5)'; g.stroke();
  g.font = '600 32px -apple-system, "Segoe UI", sans-serif';
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillStyle = '#1d1d1f'; g.fillText(text, 32, 34);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true, sizeAttenuation: false }));
}

export class Coverage3D {
  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'cam-room';
    this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#101217');
    this.camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.01, 500);
    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.addEventListener('change', () => this.draw());
    this.mat = material();
    this.marks = new THREE.Group();
    this.scene.add(this.marks);
    this.canvas.addEventListener('dblclick', () => this.resetView());
    this.model = null;
    this.tex = null;
  }

  /**
   * model: S.model; items: [{ sol, color, vis, grid, gx, gy }]; cams: Mittelpunkte der Kamera-Standorte;
   * pose: { position, target } der Hauptansicht (gleicher Blick, man findet sich sofort zurecht).
   */
  show(model, items, cams = [], pose = null) {
    if (model !== this.model) {
      if (this.mesh) this.scene.remove(this.mesh, this.edges);
      this.model = model;
      this.mesh = new THREE.Mesh(model.geometry, this.mat);
      this.edges = new THREE.LineSegments(model.edges, new THREE.LineBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.35 }));
      this.scene.add(this.mesh, this.edges);
      this.camera.near = model.radius / 500;
      this.camera.far = model.radius * 50;
      this.camera.updateProjectionMatrix();
      this.posed = false;
    }
    items = items.slice(0, MAXP);
    const u = this.mat.uniforms, gx = items[0]?.gx || 8, gy = items[0]?.gy || 5;
    items.forEach((it, i) => {
      u.uViewProj.value[i].copy(viewProjMatrix(it.sol));
      u.uColor.value[i].set(it.color);
      u.uVis.value[i].set(...(it.vis || [1, 1]));
    });
    u.uCount.value = items.length;
    u.uGrid.value.set(gx, gy);
    this.tex?.dispose();
    this.tex = new THREE.DataTexture(packGrids(items, gx, gy), gx, gy * Math.max(1, items.length), THREE.RGBAFormat);
    this.tex.magFilter = this.tex.minFilter = THREE.NearestFilter;
    this.tex.needsUpdate = true;
    u.uTex.value = this.tex;

    this.marks.children.forEach((s) => { s.material.map?.dispose(); s.material.dispose(); });
    this.marks.clear();
    cams.forEach((c, k) => {
      if (!c) return;
      const s = badge(String(k + 1));
      s.position.set(...c);
      s.renderOrder = 10;
      this.marks.add(s);
    });
    this.pose = pose;
    this.focusOn = this._bounds(items.map((it) => viewProjMatrix(it.sol)), items.map((it) => it.vis || [1, 1]), cams);
    if (!this.posed) this.resetView();
    this.draw();
  }

  /** Kugel um die beleuchtete Fläche (Stichprobe der Modellpunkte) und die Kamera-Standorte. */
  _bounds(mats, vis, cams) {
    const pos = this.model.geometry.attributes.position.array, v = new THREE.Vector4(), pts = [];
    const step = 3 * Math.max(1, Math.floor(pos.length / 3 / 6000));
    for (let i = 0; i < pos.length; i += step) {
      for (let k = 0; k < mats.length; k++) {
        v.set(pos[i], pos[i + 1], pos[i + 2], 1).applyMatrix4(mats[k]);
        if (v.w > 0 && Math.abs(v.x / v.w) <= vis[k][0] && Math.abs(v.y / v.w) <= vis[k][1]) { pts.push(new THREE.Vector3(pos[i], pos[i + 1], pos[i + 2])); break; }
      }
    }
    for (const c of cams) if (c) pts.push(new THREE.Vector3(...c));
    if (pts.length < 3) return null;
    const box = new THREE.Box3().setFromPoints(pts), center = box.getCenter(new THREE.Vector3());
    return { center, radius: Math.max(box.getSize(new THREE.Vector3()).length() / 2, this.model.radius * 0.15) };
  }

  /** Blickrichtung wie in der Hauptansicht, aber auf die gemessene Fläche und die Kamera-Standorte gerichtet. */
  resetView() {
    if (!this.model) return;
    const f = this.focusOn || { center: this.model.center.clone(), radius: this.model.radius };
    const dir = this.pose ? this.pose.position.clone().sub(this.pose.target) : new THREE.Vector3(0.9, -1.3, 1.1);
    if (dir.lengthSq() < 1e-9) dir.set(0.9, -1.3, 1.1);
    const fov = THREE.MathUtils.degToRad(this.camera.fov) / 2;
    const dist = (f.radius / Math.tan(Math.min(fov, Math.atan(Math.tan(fov) * this.camera.aspect)))) * 1.0;
    this.controls.target.copy(f.center);
    this.camera.position.copy(f.center).add(dir.normalize().multiplyScalar(dist));
    this.posed = true;
    this.controls.update();
    this.draw();
  }

  /** Nach dem Einhängen ins Sheet: Größe übernehmen und zeichnen. */
  attach() {
    requestAnimationFrame(() => {
      const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
      if (!w || !h) return;
      this.renderer.setSize(w, h, false);
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      this.draw();
    });
    return this.canvas;
  }

  draw() {
    if (!this.model) return;
    // Kamera-Marken: 22 px, egal wie weit weg
    const h = this.canvas.clientHeight || 260;
    const s = (22 * 2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2)) / h;
    this.marks.children.forEach((m) => m.scale.set(s, s, 1));
    this.renderer.render(this.scene, this.camera);
  }
}
