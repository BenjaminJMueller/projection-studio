// Fenster „Standbilder“: mitgelieferte Bilder als Kacheln. Klick zeigt das Bild auf den Projektoren,
// „In die Playlist“ hängt es an. Die Kacheln zeichnet der Hintergrund-Thread einmal klein und behält sie.
import { STILLS, STILL_GROUPS, STILL_PREFIX, stillById } from '../shared/stills.js';
import { loadStill } from '../shared/stillcache.js';

const TIPS = {
  align: 'Liegt auf dem Modell wie ein Video. Zeigt, ob Kalibrierung und Überlappungen stimmen.',
  tone: 'Farben und Helligkeit auf dem Modell vergleichen, zum Beispiel für Überblendung und Schwarzwert.',
  beamer: 'Direkt im Signal jedes Projektors, ohne Modell und Masken. Für Schärfe, Geometrie und Farbe, auch vor dem Kalibrieren.',
  design: 'Motive für die Wiedergabe. Liegen auf dem Modell wie ein Video.',
};

/** h: { el, tr, icon, infoBtn, S, show(id), add(id) } */
export function createStills(h) {
  const { el, tr, icon, infoBtn, S } = h;
  const root = () => document.getElementById('stillsSheet');
  const W = { open: false, group: 'align', sel: null, back: null };
  const thumbs = new Map(); // id -> canvas

  function thumb(id) {
    let c = thumbs.get(id);
    if (c) return c;
    c = el('canvas', { class: 'st-img', 'aria-hidden': 'true', width: 1, height: 1 });
    thumbs.set(id, c);
    loadStill(STILL_PREFIX + id, { max: 320 }).then(({ image }) => {
      c.width = image.width; c.height = image.height;
      c.getContext('2d').drawImage(image, 0, 0);
      image.close();
    }, () => thumbs.delete(id));
    return c;
  }
  const shown = () => (S.project.view.outputMode === 'still' ? S.project.view.still : null);

  function open() {
    W.open = true;
    W.back = document.activeElement;
    W.sel = shown();
    if (W.sel) W.group = stillById(W.sel)?.group || W.group;
    root().classList.remove('hidden');
    render();
    root().querySelector('.st-tile.on, .st-tile')?.focus();
  }
  function close() {
    W.open = false;
    root().classList.add('hidden');
    root().replaceChildren();
    if (W.back?.isConnected) W.back.focus();
  }
  function choose(id) { W.sel = id; h.show(id); update(); }
  const canAdd = () => !!W.sel && stillById(W.sel)?.group === W.group && W.group !== 'beamer';
  function update() {
    for (const t of root().querySelectorAll('.st-tile')) { const on = t.dataset.still === W.sel; t.classList.toggle('on', on); t.setAttribute('aria-pressed', String(on)); }
    const b = root().querySelector('#stAdd');
    if (b) b.disabled = !canAdd();
  }
  function setGroup(k) { W.group = k; render(); root().querySelector(`[data-group="${k}"]`)?.focus(); }
  // Pfeiltasten wandern durch die Kacheln
  function arrows(e) {
    const d = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: 'up', ArrowDown: 'down' }[e.key];
    if (!d) return;
    e.preventDefault(); e.stopPropagation();
    const list = [...e.currentTarget.children], i = list.indexOf(document.activeElement);
    const cols = list.filter((t) => t.offsetTop === list[0].offsetTop).length;
    list[Math.max(0, Math.min(list.length - 1, i + (d === 'up' ? -cols : d === 'down' ? cols : d)))]?.focus();
  }
  function render() {
    if (!W.open) return;
    root().replaceChildren(el('div', { class: 'sheet stills' },
      el('button', { class: 'sheet-close', 'aria-label': 'Schließen', onclick: close, html: icon('close', 14) }),
      el('div', { class: 'st-head' },
        el('h1', {}, 'Standbilder'),
        el('div', { class: 'st-bar' },
          el('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Standbilder' },
            ...STILL_GROUPS.map(([k, l]) => el('button', { class: W.group === k ? 'on' : '', 'data-group': k, onclick: () => setGroup(k) }, l))),
          infoBtn(TIPS[W.group]))),
      el('div', { class: `st-grid ${W.group === 'beamer' ? 'wide' : ''}`, onkeydown: arrows },
        ...STILLS.filter((s) => s.group === W.group).map((s) => el('button', { class: 'st-tile', 'data-still': s.id, onclick: () => choose(s.id) }, thumb(s.id), el('span', {}, s.name)))),
      el('div', { class: 'foot' },
        el('button', { class: 'btn', id: 'stAdd', style: 'margin-right:auto', onclick: () => h.add(W.sel) }, 'In die Playlist'),
        el('button', { class: 'btn primary', onclick: close }, 'Fertig'))));
    update();
  }
  return { open, close, render, get isOpen() { return W.open; }, name: (id) => tr(stillById(id)?.name || '') };
}
