// Generative Muster im Hauptfenster: Fenster mit Kacheln, Regler je Eintrag, eigene Shader laden.
// Was ein Muster ist und wie es gerechnet wird, steht in shared/patterns.js und shared/patterngpu.js.
import { PATTERNS, PATTERN_SIZES, isPattern, makePattern, makeCustom, codeOf, parseShader, paramOf, firstError, colorToHex, hexToColor } from '../shared/patterns.js';
import { PatternCanvas } from '../shared/patterngpu.js';

export const SHADER_EXT = ['fs', 'frag', 'glsl', 'isf'];
const MAX_CODE = 200000;
const PREVIEW = 224;
const PREVIEW_TIME = 4;

export function createPatterns(h) {
  const { el, ic, tr, api, r, select, input, rangeCtl, switchCtl, infoBtn, toast, nf, pushUndo, markDirty, refresh, broadcast, addItems, editPlaylist, localTime } = h;
  const root = () => document.getElementById('patternSheet');
  const ui = { edit: null, back: null };
  let small = null; // ein kleines WebGL-Canvas für Kacheln und Vorschau, erst bei Bedarf
  const canvas = () => (small ||= new PatternCanvas(PREVIEW));

  function paint(cv, it, t = PREVIEW_TIME) {
    cv.width = cv.height = PREVIEW;
    cv.getContext('2d').drawImage(canvas().render(it, t), 0, 0);
  }

  // ------------------------------------------------------------ Auswahl
  let tilesTimer = 0;
  function open() {
    ui.back = document.activeElement;
    const tiles = PATTERNS.map((p) => {
      const cv = el('canvas', { 'aria-hidden': 'true' });
      return { p, cv, b: el('button', { class: 'pt-tile', type: 'button', 'data-pattern': p.id, onclick: () => { close(); add([makePattern(p.id)]); } }, cv, el('span', {}, p.name)) };
    });
    root().replaceChildren(el('div', { class: 'sheet pt-sheet' },
      el('button', { class: 'sheet-close', type: 'button', 'aria-label': 'Schließen', onclick: close, html: h.icon('close', 14) }),
      el('h1', {}, 'Muster hinzufügen'),
      el('div', { class: 'pt-grid' }, ...tiles.map((t) => t.b)),
      el('div', { class: 'foot' },
        el('button', { class: 'btn', type: 'button', id: 'btnShader', onclick: choose }, ic('file', 14), 'Eigener Shader …'),
        infoBtn('ISF-Dateien (.fs) und Shadertoy-Code mit mainImage, als Textdatei gespeichert. Bilder und Ton als Eingang sowie mehrere Durchgänge gehen nicht.'))));
    root().classList.remove('hidden');
    tiles[0].b.focus();
    // eine Kachel je Bild: das Übersetzen der Shader hält die Oberfläche nicht auf
    let i = 0;
    const next = () => { if (i >= tiles.length || root().classList.contains('hidden')) return; paint(tiles[i].cv, makePattern(tiles[i].p.id)); i++; tilesTimer = requestAnimationFrame(next); };
    cancelAnimationFrame(tilesTimer);
    tilesTimer = requestAnimationFrame(next);
  }
  function close() {
    cancelAnimationFrame(tilesTimer);
    root().classList.add('hidden');
    root().replaceChildren();
    ui.back?.isConnected && ui.back.focus();
  }
  document.addEventListener('pointerdown', (e) => { if (e.target === root()) close(); });

  function add(list) {
    ui.edit = list[list.length - 1];
    addItems(list);
  }

  // ------------------------------------------------------------ Eigene Shader
  /** Datei lesen und zur Probe übersetzen. Rückgabe: Quelltext oder null (Meldung ist dann gezeigt). */
  async function load(file) {
    const name = file.split(/[\\/]/).pop();
    let code;
    try { code = await api.readFile(file, 'utf8'); } catch { toast(`${name} · ${tr('Datei nicht gefunden')}`); return null; }
    if (code.length > MAX_CODE) { toast(`${name} · ${tr('Datei zu groß')}`); return null; }
    const { error } = parseShader(code);
    if (error) { toast(`${name} · ${tr(error)}`); return null; }
    const log = canvas().check(code);
    if (log) {
      const e = firstError(log);
      toast(`${name} · ${e.line ? `${tr('Zeile')} ${e.line}: ` : ''}${e.text}`);
      return null;
    }
    return code;
  }
  async function addShaders(files) {
    const list = [];
    for (const f of files) { const code = await load(f); if (code) list.push(makeCustom(code, f)); }
    if (list.length) add(list);
    return list.length;
  }
  async function choose() {
    const files = await api.openDialog({ title: 'Eigener Shader', filters: [{ name: 'Shader', extensions: [...SHADER_EXT, 'txt'] }], properties: ['openFile', 'multiSelections'] });
    if (files?.length && (await addShaders(files))) close();
  }
  async function reload(it) {
    const code = await load(it.file);
    if (!code) return;
    if (code !== it.code) { pushUndo(); it.code = code; markDirty(); refresh(); }
    toast('Shader neu geladen');
  }

  // ------------------------------------------------------------ Regler
  let sendTimer = 0;
  /** Beim Ziehen gedrosselt an die Ausgänge (der ganze Zustand geht mit). */
  function live() { if (!sendTimer) sendTimer = setTimeout(() => { sendTimer = 0; broadcast(); }, 60); }

  function editor(it) {
    const cv = el('canvas', { class: 'pt-prev', 'aria-hidden': 'true' });
    const show = () => paint(cv, it, localTime(it) ?? PREVIEW_TIME);
    const done = () => { markDirty(); refresh(); };
    const set = (name, v) => { (it.params ||= {})[name] = v; };
    const slider = (label, value, min, max, def, apply, digits = max - min > 20 ? 0 : 2) => r(label,
      rangeCtl(value, min, max, digits ? (max - min) / 200 : 1, (v) => nf(v, digits), (v) => { apply(v); show(); live(); }, (v) => { apply(v); done(); }, 0, { def, before: pushUndo }));
    const rows = [];
    for (const i of parseShader(codeOf(it) || '').inputs) {
      const v = paramOf(it, i);
      if (i.type === 'float') rows.push(slider(i.label, v, i.min, i.max, i.def, (x) => set(i.name, x)));
      else if (i.type === 'bool') rows.push(r(i.label, switchCtl(!!v, (x) => { pushUndo(); set(i.name, x); done(); })));
      else if (i.type === 'long') rows.push(r(i.label, select(i.values.map((x, k) => [x, i.labels[k]]), v, (x) => { pushUndo(); set(i.name, Number(x)); done(); })));
      else if (i.type === 'point2D') ['X', 'Y'].forEach((ax, k) => rows.push(slider(`${tr(i.label)} ${ax}`, v[k], i.min[k], i.max[k], i.def[k], (x) => { const c = [...paramOf(it, i)]; c[k] = x; set(i.name, c); })));
      else {
        let moving = false; // ein Rückgängig-Schritt je Farbwahl
        const apply = (e) => { if (!moving) { moving = true; pushUndo(); } set(i.name, hexToColor(e.target.value, paramOf(it, i)[3])); };
        rows.push(r(i.label, el('input', { type: 'color', class: 'pt-color', value: colorToHex(v), 'aria-label': i.label, 'data-param': i.name,
          oninput: (e) => { apply(e); show(); live(); }, onchange: (e) => { apply(e); moving = false; done(); } })));
      }
    }
    show();
    return el('div', { class: 'group pt-edit' },
      el('div', { class: 'pt-top' }, cv,
        it.pattern === 'custom' && it.file ? el('button', { class: 'btn', type: 'button', 'data-tip': it.file, onclick: () => reload(it) }, ic('refresh', 14), 'Neu laden') : null),
      ...rows,
      slider('Geschwindigkeit', it.speed ?? 1, 0, 3, 1, (x) => { it.speed = x; }),
      r('Dauer (s)', input(it.duration, (v) => { pushUndo(); editPlaylist(() => { it.duration = Math.max(2, Math.min(86400, Number(v) || 60)); }); }, 'number', { min: 2, max: 86400, step: 10, class: 'pt-dur' }),
        { tip: 'So lange läuft das Muster in der Playlist. In einer Schleife geht das Ende weich in den Anfang über.' }),
      r('Auflösung', select(PATTERN_SIZES.map((s) => [s, `${s} × ${s}`]), it.size || 2048, (v) => { pushUndo(); it.size = Number(v); done(); }),
        { tip: 'Größe des berechneten Bilds. Kleiner entlastet die Grafikkarte.' }));
  }
  /** Knopf in der Playlist-Zeile: Regler auf- und zuklappen. */
  function editBtn(it) {
    const on = ui.edit === it, tip = on ? 'Regler schließen' : 'Muster einstellen';
    return el('button', { class: `icon-btn pt-btn ${on ? 'on' : ''}`, type: 'button', 'data-tip': tip, 'aria-label': tip, 'aria-expanded': String(on), onclick: () => { ui.edit = on ? null : it; refresh(); }, html: h.icon('edit', 14) });
  }
  const editing = (it) => isPattern(it) && ui.edit === it;
  return { open, close, addShaders, editor, editBtn, editing };
}
