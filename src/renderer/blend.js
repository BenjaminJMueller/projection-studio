// Masken im Hauptfenster: kleine Vorschau (live beim Ziehen der Regler) und volle Auflösung für den Export.
// Die Berechnung selbst steht in shared/blendgpu.js und läuft genauso in den Ausgabefenstern.
import * as THREE from 'three';
import { BlendGPU, readMask } from '../shared/blendgpu.js';
import { renderMaskCanvas } from '../shared/masks.js';

let gpu = null;
function getGPU() {
  if (!gpu) {
    const r = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
    r.setPixelRatio(1);
    gpu = new BlendGPU(r);
  }
  return gpu;
}

/** Eigene Masken eines Projektors auf eine Maske multiplizieren. */
function applyCustom(c, p) {
  if (!p.masks?.length || gpu?.masksInside) return c;
  const g = c.getContext('2d');
  g.globalCompositeOperation = 'multiply';
  g.drawImage(renderMaskCanvas(p.masks, p.resolution[0], p.resolution[1], c.width / p.resolution[0]), 0, 0, c.width, c.height);
  g.globalCompositeOperation = 'source-over';
  return c;
}

/** Kleine Vorschau der Maske eines Projektors (inkl. eigener Masken), oder null. Dauert wenige ms. */
export function blendPreview(model, project, p, width = 480) {
  const G = getGPU();
  G.update(model, project);
  const W = width, H = Math.round((width * p.resolution[1]) / p.resolution[0]);
  const c = readMask(G, p.id, W, H, { dither: false });
  return c ? applyCustom(c, p) : null;
}

/** Masken in voller Auflösung (für den Export nach TouchDesigner). */
export function computeBlendMasks(model, project) {
  const G = getGPU();
  const projs = G.update(model, project);
  const out = {};
  for (const { id } of projs) {
    const p = project.projectors.find((x) => x.id === id);
    const c = readMask(G, id, p.solution.width, p.solution.height, { dither: true });
    if (c) out[id] = { canvas: applyCustom(c, p) };
  }
  return out;
}
