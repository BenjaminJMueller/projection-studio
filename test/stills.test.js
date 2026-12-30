import test from 'node:test';
import assert from 'node:assert/strict';
import { STILLS, STILL_GROUPS, STILL_PREFIX, stillById, stillIdOf, isBeamerStill, isImageFile } from '../src/shared/stills.js';
import { StillCache } from '../src/shared/stillcache.js';
import { PlaylistPlayer } from '../src/shared/playlistPlayer.js';
import { isVideo, clockAt } from '../src/shared/playback.js';
import { tr, setLang } from '../src/shared/i18n.js';
import { referencedFiles } from '../src/main/cluster.js';
import { migrateProject } from '../src/shared/project.js';

test('Katalog: eindeutige Kennungen, bekannte Gruppen, alles übersetzt', () => {
  assert.equal(new Set(STILLS.map((s) => s.id)).size, STILLS.length);
  assert.ok(STILLS.length >= 60);
  setLang('en');
  const same = new Set(['Cyan', 'Magenta', 'Gamma']);
  for (const s of STILLS) {
    assert.ok(STILL_GROUPS.some(([k]) => k === s.group), s.id);
    if (!same.has(s.name)) assert.notEqual(tr(s.name), s.name, s.name);
  }
  for (const [, l] of STILL_GROUPS) assert.notEqual(tr(l), l, l);
  setLang('de');
});

test('Kennung, Projektorbild, Bilddateien', () => {
  assert.equal(stillIdOf('still:stars'), 'stars');
  assert.equal(stillIdOf('/a/b.png'), null);
  assert.equal(stillById('gibtsnicht'), null);
  assert.ok(isBeamerStill('p-focus') && !isBeamerStill('stars'));
  assert.ok(isImageFile('/a/B.JPG') && !isImageFile('/a/b.mp4'));
});

test('Verbund: Bilddateien werden kopiert, mitgelieferte Bilder nicht', () => {
  const items = [{ src: '/v.mp4' }, { src: '/b.png', kind: 'image' }, { src: 'still:stars', kind: 'image' }];
  assert.deepEqual(referencedFiles({ modelPath: '/m.obj', project: { playback: { items } } }), ['/m.obj', '/v.mp4', '/b.png']);
});

test('Projekte: Einträge ohne kind bleiben Videos, Bilder überleben das Laden', () => {
  const old = migrateProject({ playback: { items: [{ src: '/v.mp4', name: 'v', duration: 3 }] } });
  assert.ok(isVideo(old.playback.items[0]));
  assert.equal(old.view.still, null);
  const it = { src: 'still:stars', name: 'Sternenhimmel', kind: 'image', duration: 7 };
  assert.deepEqual(migrateProject(JSON.parse(JSON.stringify({ playback: { items: [it] } }))).playback.items[0], it);
});

const tick = () => new Promise((r) => setTimeout(r, 0));
test('StillCache: lädt einmal, behält die letzten, gibt verdrängte frei', async () => {
  let loads = 0; const dropped = [], ready = [];
  const c = new StillCache({ keep: 2, load: async (src) => { loads++; if (src === 'x') throw new Error('fehlt'); return { image: { src, close() {} }, width: 4, height: 2 }; }, onReady: (e) => ready.push(e.src), onDrop: (e) => dropped.push(e.src) });
  assert.equal(c.get('a'), null); c.get('a');
  await tick();
  assert.equal(c.get('a').width, 4);
  assert.equal(loads, 1);
  c.get('b'); await tick(); c.get('a'); c.get('c'); await tick();
  assert.deepEqual(dropped, ['b']);
  assert.deepEqual(ready, ['a', 'b', 'c']);
  c.get('x'); await tick();
  assert.equal(c.get('x'), null); // Fehler: nicht bei jedem Abgleich neu versuchen
  assert.equal(loads, 4);
});

/** Nachbau eines Medienelements, soweit PlaylistPlayer es benutzt. */
class FakeMedia {
  paused = true; currentTime = 0; playbackRate = 1; readyState = 4; duration = 4; loop = false;
  load() {} removeAttribute() { this.src = ''; }
  pause() { this.paused = true; }
  async play() { this.paused = false; }
}
test('Player: Video, Standbild, Video, ohne das Bild zu früh oder zu spät zu zeigen', async () => {
  const stills = new StillCache({ load: async (src) => ({ image: { src, close() {} }, width: 1, height: 1 }) });
  const p = new PlaylistPlayer(() => new FakeMedia(), () => {}, stills);
  const pb = { items: [{ src: '/a.mp4', duration: 4 }, { src: 'still:stars', kind: 'image', duration: 10 }, { src: '/b.mp4', duration: 4 }] };
  const at = (t) => p.sync(pb, { playing: true, startedAt: Date.now() - t * 1000, pausedAt: 0, loop: true });
  at(1);
  assert.equal(p.still, null);
  assert.ok(stills.map.has('still:stars'), 'Bild wird vorgeladen');
  assert.equal(p.el.paused, false);
  await tick();
  at(5);
  assert.equal(p.still.src, 'still:stars');
  assert.ok(p.players.every((x) => x.el.paused), 'Video steht hinter dem Bild');
  assert.ok(Math.abs(p.left - 9) < 0.1);
  assert.ok(p.players.some((x) => x.url === 'file:///b.mp4'), 'nächstes Video wird vorgeladen');
  at(15);
  assert.equal(p.still, null);
  assert.equal(p.players[p.cur].url, 'file:///b.mp4');
  assert.equal(p.left, null);
  // angehalten und stehen lassen: kein Weiterschalten
  p.sync(pb, { playing: false, startedAt: 0, pausedAt: 6, loop: true });
  assert.equal(p.still.src, 'still:stars'); assert.equal(p.left, null);
  pb.items[1].loop = true;
  assert.equal(clockAt(pb.items, { playing: true, startedAt: Date.now() - 60000, pausedAt: 0, loop: true }).index, 1);
  p.stop();
  assert.equal(p.still, null);
});

test('Ton: ohne StillCache schweigt der Player beim Standbild', () => {
  const p = new PlaylistPlayer(() => new FakeMedia());
  p.sync({ items: [{ src: 'still:stars', kind: 'image', duration: 10 }] }, { playing: true, startedAt: Date.now() - 1000, pausedAt: 0, loop: true });
  assert.ok(p.players.every((x) => x.el.paused && !x.url));
});
