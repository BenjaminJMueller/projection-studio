// Generative Muster auf der Grafikkarte: ein Zeichenaufruf je Bild in eine Textur, die wie ein Videobild auf
// das Modell kommt. Shader werden je Quelltext einmal übersetzt, gleiche Bilder nicht neu gerechnet.
import * as THREE from 'three';
import { buildFragment, codeOf, paramOf, parseShader, patternTimes, PATTERN_SIZES, VERTEX } from './patterns.js';

const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

export class PatternGPU {
  constructor(renderer) {
    this.renderer = renderer;
    this.mats = new Map(); // Quelltext -> Material
    this.targets = []; // je Platz { rt, item, local, looping }; zwei Plätze reichen für einen Übergang
    this.scene = new THREE.Scene();
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
    this.mesh.frustumCulled = false;
    this.scene.add(this.mesh);
    // Ein fehlerhafter Shader (z. B. auf anderer Grafikkarte) bleibt schwarz und meldet sich nur einmal
    renderer.debug.onShaderError = (gl, program, vs, fs) => {
      if (this.current) this.current.userData.bad = true;
      console.warn('Shader:', gl.getProgramInfoLog(program), gl.getShaderInfoLog(vs), gl.getShaderInfoLog(fs));
    };
  }
  material(code) {
    let m = this.mats.get(code);
    if (m) return m;
    const { inputs, error } = parseShader(code);
    const uniforms = { psTime: { value: 0 }, psTime2: { value: 0 }, psMix: { value: 0 }, psRes: { value: new THREE.Vector2() } };
    for (const i of inputs) uniforms[i.name] = { value: i.type === 'color' ? new THREE.Vector4() : i.type === 'point2D' ? new THREE.Vector2() : i.def };
    m = new THREE.RawShaderMaterial({ glslVersion: THREE.GLSL3, uniforms, vertexShader: VERTEX, fragmentShader: buildFragment(code), depthTest: false, depthWrite: false });
    m.userData.bad = !!error;
    this.mats.set(code, m);
    return m;
  }
  /** Shader der Liste vorab übersetzen (ohne zu warten), nicht mehr gebrauchte freigeben. */
  prepare(items) {
    const codes = new Set(items.map(codeOf).filter(Boolean));
    for (const [code, m] of this.mats) if (!codes.has(code)) { m.dispose(); this.mats.delete(code); }
    if (!codes.size) { for (const t of this.targets) t?.rt.dispose(); this.targets.length = 0; }
    for (const code of codes) {
      if (this.mats.has(code)) continue;
      this.mesh.material = this.material(code);
      if (!this.mesh.material.userData.bad) this.renderer.compile(this.scene, camera);
    }
  }
  /** Muster in das gerade gesetzte Ziel zeichnen. */
  draw(it, local, looping, w, h) {
    const code = codeOf(it), r = this.renderer;
    const m = code && this.material(code);
    r.setClearColor(0x000000, 1);
    r.clear();
    if (!m || m.userData.bad) return;
    const u = m.uniforms, t = patternTimes(it, local, looping);
    u.psTime.value = t.time; u.psTime2.value = t.time2; u.psMix.value = t.mix;
    u.psRes.value.set(w, h);
    for (const i of parseShader(code).inputs) {
      const v = paramOf(it, i);
      if (Array.isArray(v)) u[i.name].value.fromArray(v); else u[i.name].value = v;
    }
    this.current = m;
    this.mesh.material = m;
    r.render(this.scene, camera);
    this.current = null;
    if (m.userData.bad) r.clear();
  }
  /** Textur eines Eintrags an Position local. slot: 0 oder 1, damit zwei Muster zugleich sichtbar sein können. */
  texture(it, local, looping, slot = 0) {
    const size = PATTERN_SIZES.includes(it.size) ? it.size : 2048, r = this.renderer;
    let t = this.targets[slot];
    if (!t) {
      t = this.targets[slot] = { rt: new THREE.WebGLRenderTarget(size, size, { depthBuffer: false }) };
      t.rt.texture.colorSpace = THREE.NoColorSpace;
    } else if (t.rt.width !== size) { t.rt.setSize(size, size); t.item = null; }
    if (t.item !== it || t.local !== local || t.looping !== looping) {
      r.setRenderTarget(t.rt);
      this.draw(it, local, looping, size, size);
      r.setRenderTarget(null);
      Object.assign(t, { item: it, local, looping });
    }
    return t.rt.texture;
  }
}

/** Muster in ein kleines eigenes Canvas (Hauptfenster: Kacheln, DMX-Licht). */
export class PatternCanvas {
  constructor(size) {
    this.canvas = document.createElement('canvas');
    this.size = size;
    this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: false, depth: false });
    this.renderer.autoClear = false;
    this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    this.renderer.setSize(size, size, false);
    this.gpu = new PatternGPU(this.renderer);
  }
  /** Zeichnet und gibt das Canvas zurück; gleich danach auslesen (kein preserveDrawingBuffer). */
  render(it, local, looping = false) { this.gpu.draw(it, local, looping, this.size, this.size); return this.canvas; }
  /** Übersetzt einen Shader zur Probe. Rückgabe: Protokoll des Compilers, '' = in Ordnung. */
  check(code) {
    const gl = this.renderer.getContext(), sh = gl.createShader(gl.FRAGMENT_SHADER);
    gl.shaderSource(sh, `#version 300 es\n${buildFragment(code)}`);
    gl.compileShader(sh);
    const log = gl.getShaderParameter(sh, gl.COMPILE_STATUS) ? '' : gl.getShaderInfoLog(sh) || 'Fehler';
    gl.deleteShader(sh);
    return log;
  }
}
