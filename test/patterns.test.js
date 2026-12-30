import test from 'node:test';
import assert from 'node:assert/strict';
import { PATTERNS, parseShader, buildFragment, patternTimes, makePattern, makeCustom, codeOf, paramOf, firstError, colorToHex, hexToColor } from '../src/shared/patterns.js';
import { clockAt, totalDuration, isVideo } from '../src/shared/playback.js';
import { migrateProject, newProject } from '../src/shared/project.js';
import { referencedFiles } from '../src/main/cluster.js';
import { PlaylistPlayer } from '../src/shared/playlistPlayer.js';
import { tr, setLang } from '../src/shared/i18n.js';

test('Mitgelieferte Muster: Kopf lesbar, Regler gültig, englische Namen', () => {
  assert.equal(new Set(PATTERNS.map((p) => p.id)).size, PATTERNS.length);
  setLang('en');
  const same = new Set(['Drift']); // in beiden Sprachen gleich
  for (const p of PATTERNS) {
    const s = parseShader(p.code);
    assert.equal(s.error, '', p.id);
    assert.ok(s.inputs.length >= 3, p.id);
    for (const t of [p.name, ...s.inputs.map((i) => i.label)]) assert.ok(tr(t) !== t || same.has(t), `${p.id}: ${t}`);
    for (const i of s.inputs) if (i.type === 'float') assert.ok(i.def >= i.min && i.def <= i.max, `${p.id}.${i.name}`);
  }
  setLang('de');
});

test('ISF: Regler, fehlende Angaben, nicht unterstützte Eingänge', () => {
  const isf = (h) => parseShader(`/*${JSON.stringify(h)}*/\nvoid main() { gl_FragColor = vec4(1.0); }`);
  const s = isf({ INPUTS: [{ NAME: 'a', TYPE: 'float' }, { NAME: 'm', TYPE: 'long', VALUES: [0, 2], LABELS: ['x', 'y'], DEFAULT: 2 }, { NAME: 'p', TYPE: 'point2D' }, { NAME: 'e', TYPE: 'event' }, { NAME: 'c', TYPE: 'color', DEFAULT: [1, 0, 0, 1] }] });
  assert.equal(s.error, '');
  assert.deepEqual(s.inputs.map((i) => i.def), [0, 2, [0.5, 0.5], false, [1, 0, 0, 1]]);
  assert.match(isf({ INPUTS: [{ NAME: 'inputImage', TYPE: 'image' }] }).error, /Bilder oder Ton/);
  assert.match(isf({ PASSES: [{ TARGET: 'b', PERSISTENT: true }, {}] }).error, /mehreren Durchgängen/);
  assert.match(isf({ INPUTS: [{ NAME: 'x; discard', TYPE: 'float' }] }).error, /JSON/);
  assert.match(parseShader('/*{ kaputt }*/ void main() {}').error, /JSON/);
  assert.match(parseShader('hallo').error, /Kein Shader/);
});

test('Shadertoy: erkannt, iChannel abgelehnt (nicht in Kommentaren)', () => {
  const ok = parseShader('// iChannel0 nicht nötig\nvoid mainImage( out vec4 c, in vec2 p ) { c = vec4(p / iResolution.xy, sin(iTime), 1.0); }');
  assert.deepEqual([ok.format, ok.error], ['shadertoy', '']);
  assert.match(parseShader('void mainImage(out vec4 c, in vec2 p) { c = texture(iChannel0, p); }').error, /iChannel/);
});

test('Quelltext: Zeilennummern bleiben, #version fliegt raus', () => {
  const code = '#version 330\nvoid main() {\n  gl_FragColor = x;\n}';
  const f = buildFragment(code);
  assert.ok(!f.includes('#version'));
  assert.equal(f.split('#line 1\n')[1].split('\n')[2], '  gl_FragColor = x;');
  assert.deepEqual(firstError("ERROR: 0:3: 'x' : undeclared identifier\nERROR: 0:9: mehr"), { line: 3, text: "'x' : undeclared identifier" });
});

test('Schleife: Ende geht ohne Sprung in den Anfang über', () => {
  const it = { duration: 10, speed: 1.5 };
  assert.equal(patternTimes(it, 5, true).mix, 0);
  assert.equal(patternTimes(it, 9.9, false).mix, 0);
  const end = patternTimes(it, 10, true), start = patternTimes(it, 0, true);
  assert.equal(end.mix, 1);
  assert.ok(Math.abs(end.time2 - start.time) < 1e-9);
  assert.equal(start.mix, 0);
  const short = patternTimes({ duration: 2 }, 1.4, true); // kurze Dauer: Übergang höchstens ein Viertel
  assert.equal(short.mix, 0);
});

test('Playlist mit Video und Muster: Uhr, Projektdatei, Dateikopie', () => {
  const pat = makePattern('waves');
  const own = makeCustom('void main() { gl_FragColor = vec4(1.0); }', '/s/Mein Shader.fs');
  assert.equal(own.name, 'Mein Shader');
  const items = [{ src: '/v/a.mp4', name: 'a', duration: 10 }, pat, own];
  assert.deepEqual(items.map(isVideo), [true, false, false]);
  assert.equal(totalDuration(items), 130);
  assert.equal(clockAt(items, { playing: true, startedAt: 0, pausedAt: 0 }, 15000).index, 1);
  const p = newProject();
  p.playback.items = items;
  const back = migrateProject(JSON.parse(JSON.stringify(p)));
  assert.deepEqual(back.playback.items, items);
  assert.deepEqual(referencedFiles({ project: back }), ['/v/a.mp4']);
  assert.equal(codeOf({ kind: 'pattern', pattern: 'gibt-es-nicht' }), null);
  assert.equal(paramOf({ params: { count: 3 } }, { name: 'count', def: 10 }), 3);
  assert.equal(paramOf({}, { name: 'count', def: 10 }), 10);
});

test('Player: beim Muster steht das Video, das nächste ist schon geladen', () => {
  const made = [];
  const player = new PlaylistPlayer(() => {
    const m = { paused: true, src: '', currentTime: 0, duration: 10, readyState: 4, load() {}, removeAttribute() { this.src = ''; }, pause() { this.paused = true; }, play() { this.paused = false; return Promise.resolve(); } };
    made.push(m);
    return m;
  });
  const pb = { items: [{ src: '/a.mp4', duration: 10 }, makePattern('fog'), { src: '/b.mp4', duration: 10 }] };
  const at = (s) => player.sync(pb, { playing: true, startedAt: Date.now() - s * 1000, pausedAt: 0 });
  at(1);
  assert.equal(player.el.paused, false);
  at(20);
  assert.ok(made.every((m) => m.paused));
  assert.ok(made.some((m) => m.src === 'file:///b.mp4'));
  at(71);
  assert.equal(player.el.src, 'file:///b.mp4');
  assert.equal(player.el.paused, false);
});

test('Farben: hin und zurück', () => { assert.equal(colorToHex(hexToColor('#12ab7f')), '#12ab7f'); });
