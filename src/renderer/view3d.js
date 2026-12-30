// 3D-Arbeitsansicht: Modell, Projektionen aller Projektoren auf dem Modell, Frustums, Punkte.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { makeCoverageMaterial, frustumLines, viewProjMatrix, applySolutionToCamera, wallMaterial } from '../shared/scene.js';
import { lensFor } from '../core/lenses.js';
import { planSolution, shownPose } from '../core/plan.js';
import { BlendGPU } from '../shared/blendgpu.js';
import { nearestPoint } from '../shared/pointmarks.js';

export class View3D {
  constructor(canvas, handlers) {
    this.canvas = canvas;
    this.h = handlers; // { onPick(world, snapped), onHover(info) }
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#101217');
    this.camera = new THREE.PerspectiveCamera(50, 1, 0.01, 500);
    this.camera.position.set(6, -6, 10);
    this.projCam = new THREE.PerspectiveCamera();
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.addEventListener('change', () => this.requestRender());
    this.viewMode = 'orbit';
    this.snap = true;
    this.showCoverage = true;
    this.showFrustums = true;
    this.material = makeCoverageMaterial(8);
    this.wallMat = new THREE.MeshBasicMaterial({ color: 0x24272d, side: THREE.DoubleSide }); // ausgeblendete Wände
    this.groups = {
      frustums: new THREE.Group(),
      points: new THREE.Group(),
      hover: new THREE.Group(),
    };
    Object.values(this.groups).forEach((g) => this.scene.add(g));
    this.scene.add(new THREE.AxesHelper(0.5));
    this.raycaster = new THREE.Raycaster();
    this.labelCache = new Map();
    this._needs = true;
    this._bindEvents();
    new ResizeObserver(() => this._resize()).observe(canvas.parentElement);
    this._resize();
    const loop = () => {
      requestAnimationFrame(loop);
      const moving = this.controls.update();
      if (this._needs || moving) {
        this._needs = false;
        this._render();
      }
    };
    loop();
  }

  requestRender() { this._needs = true; }

  _resize() {
    const r = this.canvas.parentElement.getBoundingClientRect();
    this.renderer.setSize(r.width, r.height, false);
    this.camera.aspect = r.width / Math.max(1, r.height);
    this.camera.updateProjectionMatrix();
    if (this.project && this.model) this._buildPoints();
    this.requestRender();
  }

  setModel(model) {
    if (this.mesh) {
      this.scene.remove(this.mesh, this.edges);
    }
    if (this.vertices) { this.scene.remove(this.vertices); this.vertices.geometry.dispose(); }
    this.model = model;
    this.mesh = new THREE.Mesh(model.geometry, this.material);
    this.edges = new THREE.LineSegments(model.edges, new THREE.LineBasicMaterial({ color: 0x1b1e25, transparent: true, opacity: 0.85 }));
    this.scene.add(this.mesh, this.edges);
    this.featurePts = model.featureVertices;
    this._buildVertices();
    this.markerSize = model.radius * 0.012;
    this.focus();
  }

  /**
   * Mögliche Kalibrierpunkte (Einrast-Ecken) als kleine Punkte: ein einziger Zeichenaufruf,
   * feste Größe in Bildschirmpixeln, verdeckte Ecken bleiben verdeckt.
   */
  _buildVertices() {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(this.featurePts, 3));
    if (!View3D.dotTex) {
      const c = document.createElement('canvas');
      c.width = c.height = 32;
      const g = c.getContext('2d');
      g.beginPath(); g.arc(16, 16, 13, 0, Math.PI * 2);
      g.fillStyle = 'rgba(0,0,0,.55)'; g.fill();
      g.beginPath(); g.arc(16, 16, 9, 0, Math.PI * 2);
      g.fillStyle = '#ffffff'; g.fill();
      View3D.dotTex = new THREE.CanvasTexture(c);
    }
    const mat = new THREE.PointsMaterial({ size: 5 * Math.min(window.devicePixelRatio, 2), sizeAttenuation: false, map: View3D.dotTex, transparent: true, opacity: 0.75, alphaTest: 0.2, depthWrite: false });
    // leicht zur Kamera ziehen, damit Punkte auf der Fläche nicht flackern
    mat.onBeforeCompile = (sh) => { sh.vertexShader = sh.vertexShader.replace('#include <project_vertex>', '#include <project_vertex>\n\tgl_Position.z -= 0.002 * gl_Position.w;'); };
    this.vertices = new THREE.Points(geom, mat);
    this.vertices.renderOrder = 5;
    this.vertices.visible = this.showVertices !== false && this.calibrating !== false;
    this.scene.add(this.vertices);
  }

  focus() {
    if (!this.model) return;
    const c = this.model.center, r = this.model.radius;
    this.controls.target.copy(c);
    // Blick von schräg unten (wie man im Raum zur Decke schaut)
    this.camera.position.set(c.x + r * 0.9, c.y - r * 1.3, c.z + r * 1.1);
    this.camera.near = r / 500;
    this.camera.far = r * 50;
    this.camera.updateProjectionMatrix();
    this.controls.update();
    this.requestRender();
  }

  /** Kein Modell (Datei fehlt): leere Ansicht statt des vorigen Modells. */
  clearModel() {
    if (this.mesh) this.scene.remove(this.mesh, this.edges);
    if (this.vertices) { this.scene.remove(this.vertices); this.vertices.geometry.dispose(); }
    this.model = this.mesh = this.edges = this.vertices = this.featurePts = null;
    this.requestRender();
  }
  /** Projektoren + aktive Auswahl übernehmen. */
  update(project, activeId, activePointId, pendingRepick, candidates = []) {
    this.candidates = candidates || [];
    this.project = project;
    this.activeId = activeId;
    this.activePointId = activePointId;
    this.pendingRepick = pendingRepick;
    this.showVertices = project.view?.showVertices !== false;
    if (this.vertices) this.vertices.visible = this.showVertices && this.calibrating !== false;
    const u = this.material.uniforms;
    let k = 0, activeIdx = -1;
    // Kalibrierte Projektoren, sonst die Planung (nur Anzeige, ändert keine Kalibrierung)
    this.poses = new Map();
    for (const p of project.projectors) {
      const s = shownPose(p, project);
      if (s) this.poses.set(p.id, s);
    }
    for (const p of project.projectors) {
      const s = this.poses.get(p.id);
      if (!s || !p.enabled) continue;
      if (k >= 8) break;
      u.uViewProj.value[k].copy(viewProjMatrix(s));
      u.uColor.value[k].set(p.color);
      u.uRes.value[k].set(s.width, s.height);
      const vis = lensFor(p, project).visible || [1, 1];
      u.uVis.value[k].set(vis[0], vis[1]);
      if (p.id === activeId) activeIdx = k;
      k++;
    }
    u.uCount.value = this.showCoverage ? k : 0;
    u.uActive.value = activeIdx;
    // Überblenden: Modell zeigt Anteile der Projektoren und schraffiert die Überblendzonen
    let mat = this.material;
    if (this.blendView && this.showCoverage && this.model) {
      this.blendGPU ||= new BlendGPU(this.renderer);
      this.blendGPU.update(this.model, project, { eref: false });
      mat = this.blendGPU.vizMaterial() || this.material;
    }
    if (!Array.isArray(mat)) mat = wallMaterial(mat, this.wallMat, this.model, project.view?.hideWalls);
    if (this.mesh && this.mesh.material !== mat) this.mesh.material = mat;
    this._buildFrustums();
    this._buildPoints();
    this.requestRender();
  }

  _buildFrustums() {
    const g = this.groups.frustums;
    g.clear();
    if (!this.model) return;
    // vorgegebener Standort des gewählten Projektors: Kugel mit Radius = Toleranz
    const ap = this.project.projectors.find((x) => x.id === this.activeId);
    if (ap?.positionPrior?.center) {
      const sph = new THREE.Mesh(new THREE.SphereGeometry(ap.positionPrior.sigma || 0.25, 24, 16), new THREE.MeshBasicMaterial({ color: ap.color, wireframe: true, transparent: true, opacity: 0.22, depthWrite: false }));
      sph.position.set(...ap.positionPrior.center);
      g.add(sph);
    }
    if (!this.showFrustums) return;
    this.project.projectors.forEach((p, idx) => {
      const s = this.poses?.get(p.id);
      if (!s) return;
      const active = p.id === this.activeId;
      // geplant (noch nicht kalibriert): gestrichelt, hohler Körper
      g.add(this._frustum(p, s, active ? 1 : 0.45, s.planned));
      const body = new THREE.Mesh(new THREE.SphereGeometry(this.model.radius * (active ? 0.025 : 0.018), 16, 12), new THREE.MeshBasicMaterial({ color: p.color, wireframe: !!s.planned }));
      body.position.set(...s.center);
      g.add(body);
      g.add(this._badge(String(idx + 1), p.color, s.center, active ? 1.15 : 0.85));
      // kalibriert und zusätzlich geplant: Planung zum Vergleich blass gestrichelt (nur gewählter Projektor)
      if (active && !s.planned && p.plan) {
        const ps = planSolution(p, this.project);
        if (ps) g.add(this._frustum(p, ps, 0.35, true));
      }
    });
  }

  _frustum(p, s, opacity, dashed) {
    const dist = Math.hypot(...s.center.map((c, i) => c - this.model.center.getComponent(i)));
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(frustumLines(s, dist * 1.05, lensFor(p, this.project).visible), 3));
    const r = this.model.radius;
    const mat = dashed
      ? new THREE.LineDashedMaterial({ color: p.color, transparent: true, opacity, dashSize: r * 0.03, gapSize: r * 0.02 })
      : new THREE.LineBasicMaterial({ color: p.color, transparent: true, opacity });
    const line = new THREE.LineSegments(geom, mat);
    if (dashed) line.computeLineDistances();
    return line;
  }

  /** Runde Plakette mit Projektornummer, gleiche Form wie in der Seitenleiste. */
  _badge(text, color, pos, scale = 1) {
    const key = `badge|${text}|${color}`;
    let tex = this.labelCache.get(key);
    if (!tex) {
      const c = document.createElement('canvas');
      c.width = c.height = 96;
      const g = c.getContext('2d');
      g.beginPath(); g.arc(48, 48, 40, 0, Math.PI * 2);
      g.fillStyle = color; g.fill();
      g.lineWidth = 5; g.strokeStyle = 'rgba(0,0,0,.45)'; g.stroke();
      g.font = '600 46px -apple-system, "Segoe UI", sans-serif';
      g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillStyle = '#fff'; g.fillText(text, 48, 51);
      tex = new THREE.CanvasTexture(c);
      tex.colorSpace = THREE.SRGBColorSpace;
      this.labelCache.set(key, tex);
    }
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
    const s = (this.model?.radius || 5) * 0.055 * scale;
    sp.scale.set(s, s, 1);
    sp.position.set(...pos);
    sp.renderOrder = 21;
    return sp;
  }

  _buildPoints() {
    const g = this.groups.points;
    g.clear();
    const p = this.project.projectors.find((x) => x.id === this.activeId);
    // Punkte gehören zum Kalibrieren, in den anderen Schritten verdecken sie nur das Bild
    if (!p || !this.model || this.calibrating === false) return;
    const r = this.markerSize;
    // vorgegebene Bildmitte
    if (p.centerHint?.world) {
      const ring = new THREE.Mesh(new THREE.RingGeometry(r * 3.5, r * 4.2, 40), new THREE.MeshBasicMaterial({ color: p.color, side: THREE.DoubleSide, depthTest: false, transparent: true, opacity: 0.9 }));
      ring.position.set(...p.centerHint.world);
      ring.lookAt(this.camera.position);
      ring.renderOrder = 8;
      g.add(ring);
    }
    // Vorschläge für den nächsten Punkt: hohler blauer Kreis mit Plus
    for (const c of this.candidates) g.add(this._marker('suggest', c, 34));
    const errs = new Map((p.solution?.errors || []).map((e) => [e.id, e.error]));
    for (const pt of p.points) {
      if (!pt.world) continue;
      const active = pt.id === this.activePointId;
      const e = errs.get(pt.id);
      const state = !pt.enabled ? 'off' : active ? 'active' : e != null && e >= 8 ? 'bad' : e != null && e >= 3 ? 'warn' : 'ok';
      g.add(this._marker(`pt|${pt.id}|${state}`, pt.world, active ? 32 : 28));
      // Strahl vom Projektor durch den gesetzten Bildpunkt (zeigt Abweichung im Raum)
      if (p.solution && pt.image) {
        const s = p.solution;
        const m2 = s.mirror ? -1 : 1;
        const dc = [(m2 * (pt.image[0] - s.cx)) / s.f, (pt.image[1] - s.cy) / s.f, 1];
        const R = s.R;
        const d = [0, 1, 2].map((i) => R[0][i] * dc[0] + R[1][i] * dc[1] + R[2][i] * dc[2]);
        const C = s.center;
        const depth = Math.hypot(...pt.world.map((v, i) => v - C[i])) / Math.hypot(...d);
        const geom = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(...C), new THREE.Vector3(C[0] + d[0] * depth, C[1] + d[1] * depth, C[2] + d[2] * depth)]);
        const ln = new THREE.Line(geom, new THREE.LineBasicMaterial({ color: p.color, transparent: true, opacity: active ? 0.9 : 0.25 }));
        g.add(ln);
      }
    }
  }

  /** Bildschirmfester Marker (Sprite, Größe in CSS-Pixeln). key: 'suggest' oder 'pt|<nr>|<zustand>'. */
  _marker(key, pos, sizePx) {
    let tex = this.labelCache.get(key);
    if (!tex) {
      const c = document.createElement('canvas');
      c.width = c.height = 96;
      const g = c.getContext('2d');
      const ACC = '#0a84ff';
      if (key === 'suggest') {
        g.setLineDash([9, 7]);
        g.lineWidth = 7; g.strokeStyle = 'rgba(0,0,0,.35)';
        g.beginPath(); g.arc(48, 48, 36, 0, Math.PI * 2); g.stroke();
        g.lineWidth = 5; g.strokeStyle = ACC;
        g.beginPath(); g.arc(48, 48, 36, 0, Math.PI * 2); g.stroke();
        g.setLineDash([]);
        g.lineWidth = 6; g.lineCap = 'round';
        g.beginPath(); g.moveTo(48, 34); g.lineTo(48, 62); g.moveTo(34, 48); g.lineTo(62, 48); g.stroke();
      } else {
        const [, num, state] = key.split('|');
        const fill = { active: ACC, off: 'rgba(60,60,64,.75)' }[state] || 'rgba(36,36,40,.92)';
        const ring = { active: '#ffffff', bad: '#ff5a52', warn: '#f0a531' }[state] || 'rgba(255,255,255,.9)';
        g.beginPath(); g.arc(48, 48, 40, 0, Math.PI * 2);
        g.fillStyle = fill; g.fill();
        g.lineWidth = state === 'bad' || state === 'warn' ? 8 : 5; g.strokeStyle = ring; g.stroke();
        g.font = `600 ${num.length > 1 ? 40 : 46}px -apple-system, "Segoe UI", sans-serif`;
        g.textAlign = 'center'; g.textBaseline = 'middle';
        g.fillStyle = state === 'off' ? 'rgba(255,255,255,.6)' : '#fff';
        g.fillText(num, 48, 51);
      }
      tex = new THREE.CanvasTexture(c);
      tex.colorSpace = THREE.SRGBColorSpace;
      this.labelCache.set(key, tex);
    }
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true, sizeAttenuation: false }));
    const cam = this._activeCamera();
    const h = this.canvas.clientHeight || 800;
    const s = (sizePx * 2 * Math.tan(THREE.MathUtils.degToRad(cam.fov || 50) / 2)) / h;
    sp.scale.set(s, s, 1);
    sp.position.set(...pos);
    sp.renderOrder = key === 'suggest' ? 9 : 12;
    return sp;
  }

  setViewMode(mode) {
    this.viewMode = mode;
    this.controls.enabled = mode === 'orbit';
    if (this.project) this._buildPoints(); // Markergröße hängt vom Kamerawinkel ab
    this.requestRender();
  }

  _activeCamera() {
    if (this.viewMode === 'projector') {
      const s = this.poses?.get(this.activeId);
      if (s && this.model) {
        applySolutionToCamera(this.projCam, s, this.model.radius / 200, this.model.radius * 20);
        return this.projCam;
      }
    }
    return this.camera;
  }

  _render() {
    const cam = this._activeCamera();
    if (cam === this.projCam) {
      // Seitenverhältnis des Projektors beibehalten (Letterbox)
      const r = this.canvas.parentElement.getBoundingClientRect();
      const s = this.poses.get(this.activeId);
      const ar = s.width / s.height;
      let w = r.width, h = r.width / ar;
      if (h > r.height) { h = r.height; w = h * ar; }
      this.renderer.setScissorTest(false);
      this.renderer.setViewport(0, 0, r.width, r.height);
      this.renderer.clear();
      this.renderer.setViewport((r.width - w) / 2, (r.height - h) / 2, w, h);
      this.renderer.render(this.scene, cam);
      this.renderer.setViewport(0, 0, r.width, r.height);
    } else {
      this.renderer.render(this.scene, cam);
    }
  }

  // ---------- Picking ----------
  _bindEvents() {
    let down = null;
    this.canvas.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY, t: performance.now() }; });
    this.canvas.addEventListener('pointerup', (e) => {
      if (!down) return;
      const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
      const dt = performance.now() - down.t;
      down = null;
      if (e.button !== 0 || moved > 5 || dt > 600) return;
      // Klick auf einen vorhandenen Punkt wählt ihn aus, statt dort einen neuen anzulegen
      const id = this.pointAt(e);
      if (id != null) return this.h.onSelectPoint?.(id);
      const hit = this.pick(e, !e.altKey && this.snap);
      if (hit) this.h.onPick(hit.point, hit.snapped);
    });
    let raf = 0;
    this.canvas.addEventListener('pointermove', (e) => {
      if (e.buttons) return;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => this._hover(e));
    });
    this.canvas.addEventListener('pointerleave', () => { this.groups.hover.clear(); this.requestRender(); this.h.onHover?.(null); });
  }

  _ndc(e) {
    const r = this.canvas.getBoundingClientRect();
    return new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  }

  /**
   * Nummer des Punkts (gewählter Projektor) unter der Maus, sonst null. Nicht beim Neu-Setzen,
   * nach „+“ und in der Projektor-Sicht. Radius wie der sichtbare Marker plus etwas Spielraum.
   */
  pointAt(e) {
    if (this.pendingRepick || this.addMode || this.calibrating === false || !this.project) return null;
    const cam = this._activeCamera();
    if (cam === this.projCam) return null;
    const p = this.project.projectors.find((x) => x.id === this.activeId);
    if (!p?.points?.length) return null;
    const r = this.canvas.getBoundingClientRect();
    const v = new THREE.Vector3(), pts = [];
    for (const pt of p.points) {
      if (!pt.world) continue;
      v.set(...pt.world).project(cam);
      if (v.z > 1) continue; // hinter der Kamera
      pts.push({ id: pt.id, x: ((v.x + 1) / 2) * r.width, y: ((1 - v.y) / 2) * r.height });
    }
    return nearestPoint(pts, e.clientX - r.left, e.clientY - r.top, 18);
  }

  pick(e, snap) {
    if (!this.mesh) return null;
    const cam = this._activeCamera();
    if (cam === this.projCam) return null; // in Projektor-Sicht nicht picken
    this.raycaster.setFromCamera(this._ndc(e), cam);
    const hits = this.raycaster.intersectObject(this.mesh, false);
    if (!hits.length) return null;
    const hp = hits[0].point;
    if (!snap) return { point: [hp.x, hp.y, hp.z], snapped: false };
    // nächste Merkmalsecke in Bildschirm-Nähe suchen (14 px)
    const r = this.canvas.getBoundingClientRect();
    const mouse = { x: e.clientX - r.left, y: e.clientY - r.top };
    const v = new THREE.Vector3();
    let best = null, bestD = 14;
    const fp = this.featurePts;
    const maxWorld = hits[0].distance * 0.08;
    for (let i = 0; i < fp.length; i += 3) {
      const dx = fp[i] - hp.x, dy = fp[i + 1] - hp.y, dz = fp[i + 2] - hp.z;
      if (Math.abs(dx) > maxWorld || Math.abs(dy) > maxWorld || Math.abs(dz) > maxWorld) continue;
      v.set(fp[i], fp[i + 1], fp[i + 2]).project(cam);
      const sx = ((v.x + 1) / 2) * r.width, sy = ((1 - v.y) / 2) * r.height;
      const d = Math.hypot(sx - mouse.x, sy - mouse.y);
      if (d < bestD) { bestD = d; best = [fp[i], fp[i + 1], fp[i + 2]]; }
    }
    if (best) return { point: best, snapped: true };
    return { point: [hp.x, hp.y, hp.z], snapped: false };
  }

  _hover(e) {
    const g = this.groups.hover;
    g.clear();
    // über einem vorhandenen Punkt: Hand statt Einrast-Kugel, Klick wählt ihn aus
    const over = this.pointAt(e) != null;
    this.canvas.style.cursor = over ? 'pointer' : '';
    if (over) { this.h.onHover?.(null); return this.requestRender(); }
    const hit = this.pick(e, !e.altKey && this.snap);
    if (hit) {
      const r = this.markerSize * (hit.snapped ? 1.3 : 0.8);
      const m = new THREE.Mesh(new THREE.SphereGeometry(r, 12, 8), new THREE.MeshBasicMaterial({ color: hit.snapped ? 0x4da3ff : 0xaaaaaa, depthTest: false, transparent: true, opacity: 0.85 }));
      m.position.set(...hit.point);
      m.renderOrder = 30;
      g.add(m);
      this.h.onHover?.(hit);
    } else this.h.onHover?.(null);
    this.requestRender();
  }
}
