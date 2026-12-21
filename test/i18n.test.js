import test from 'node:test';
import assert from 'node:assert/strict';
import { tr, setLang } from '../src/shared/i18n.js';

test('Deutsch bleibt unverändert, Englisch wird nachgeschlagen', () => {
  setLang('de');
  assert.equal(tr('Kalibrieren'), 'Kalibrieren');
  setLang('en');
  assert.equal(tr('Kalibrieren'), 'Calibrate');
  assert.equal(tr('5 von 8 kalibriert'), '5 of 8 calibrated');
  assert.equal(tr('HDMI A · oben links'), 'HDMI A · top left');
  assert.equal(tr('Bildschirm für HDMI B'), 'Display for HDMI B');
  assert.equal(tr('Unbekannter Text bleibt'), 'Unbekannter Text bleibt');
  setLang('de');
});

import { newProject, setConnection, connectionOf } from '../src/shared/project.js';
test('Anschluss direkt: je Ausgang ein Projektor, höchstens 4 Ausgänge', () => {
  const p = newProject();
  assert.equal(connectionOf(p), 'controller');
  const without = setConnection(p, 'direct');
  assert.equal(without, 4);
  assert.equal(connectionOf(p), 'direct');
  assert.deepEqual(p.outputs.filter((o) => !o.solo).map((o) => o.id), ['A', 'B', 'C', 'D']);
  assert.deepEqual(p.projectors.map((x) => x.output), ['A', 'B', 'C', 'D', '', '', '', '']);
  p.projectors.forEach((x, i) => { x.enabled = i < 3; });
  setConnection(p, 'direct');
  assert.equal(p.outputs.filter((o) => !o.solo).length, 3);
  p.projectors.forEach((x) => { x.enabled = true; });
  assert.equal(setConnection(p, 'controller'), 0);
  assert.deepEqual(p.projectors.map((x) => `${x.output}${x.quadrant}`), ['A0', 'A1', 'A2', 'A3', 'B0', 'B1', 'B2', 'B3']);
  assert.ok(p.outputs.some((o) => o.solo));
});

test('Neue Texte: Zuordnung, Drehen, Maus', () => {
  setLang('en');
  assert.equal(tr('P3 → HDMI A · oben rechts'), 'P3 → HDMI A · top right');
  assert.equal(tr('P3 → HDMI A · oben rechts · P2 tauscht den Platz'), 'P3 → HDMI A · top right · P2 swaps places');
  assert.equal(tr('HDMI B · unten links: frei'), 'HDMI B · bottom left: free');
  assert.equal(tr('90° rechts'), '90° clockwise');
  assert.equal(tr('90° links'), '90° counterclockwise');
  assert.equal(tr('Drehen'), 'Rotate');
  setLang('de');
});

test('Bildmodus-Hinweis mit Zahlen', () => {
  setLang('en');
  assert.match(tr('So wie im Menü des Projektors unter Seitenverhältnis eingestellt. Panel 1280 × 800, Signal 1920 × 1080. Bei Zoom und Nativ schneidet der Projektor einen Teil des Signals ab, das berücksichtigen Kalibrierung und Überblendung. „Voll“ (gestreckt) wird nicht unterstützt.'), /^As set in the projector menu.*Panel 1280 × 800, signal 1920 × 1080/);
  assert.equal(tr('± 25 cm'), '± 25 cm');
  setLang('de');
});

test('Neue Texte: Kamera mit groben Punkten', () => {
  setLang('en');
  assert.equal(tr('4 grobe Punkte abgewählt'), '4 rough points deselected');
  assert.equal(tr('Kamera und Projektor passen nicht gut zusammen (1,8 px). Stand die Kamera fest? Sonst die groben Punkte prüfen.'), 'Camera and projector do not fit together well (1,8 px). Was the camera fixed? Otherwise check the rough points.');
  setLang('de');
});

test('Neue Texte: Gesamtausgleich', () => {
  setLang('en');
  assert.equal(tr('um 12,3 px verschoben · 63 % abgedeckt'), 'moved by 12,3 px · 63 % covered');
  assert.equal(tr('Gesamtausgleich: 4 Projektoren übernommen'), 'Global adjustment: 4 projectors applied');
  assert.equal(tr('2 Kamera-Standort(e) · Kamera 0,32 px'), '2 camera position(s) · camera 0,32 px');
  setLang('de');
});

test('Update-Texte sind übersetzt', () => {
  setLang('en');
  for (const t of ['Nach Updates suchen …', 'Eine neue Version von Projection Studio ist verfügbar.', 'Update installieren', 'Diese Version überspringen',
    'Installieren und neu starten', 'Projection Studio ist auf dem neuesten Stand.', 'Über Projection Studio', 'Projection Studio beenden']) {
    assert.notEqual(tr(t), t, t);
  }
  assert.equal(tr('Update wird geladen … 42 %'), 'Downloading update … 42 %');
  assert.equal(tr('84 von 210 MB · 12 MB/s · noch 15 s'), '84 of 210 MB · 12 MB/s · 15 s left');
  assert.equal(tr('3 von 210 MB · 480 KB/s · noch 7 min'), '3 of 210 MB · 480 KB/s · 7 min left');
  for (const t of ['Update wird geladen', 'Update wird geprüft', 'Verbindung wird aufgebaut …', 'Prüfsumme wird kontrolliert …', 'Laden abbrechen', 'noch über 1 h']) assert.notEqual(tr(t), t, t);
  setLang('de');
});

test('Neue Texte: Kamera sieht kein Licht', () => {
  setLang('en');
  assert.match(tr('Die Kamera sieht kein Licht von Projektor 4. Zeigt die Fläche dieses Projektors gerade Streifen? Wenn nicht: Zuordnung unter „Einrichten“ prüfen. Wenn ja: Kamera so drehen, dass sie mehr von dieser Fläche sieht.'), /^The camera sees no light from Projector 4\. Does/);
  setLang('de');
});

test('Neue Texte: Kamera startet immer mit den Punkten von Hand', () => {
  setLang('en');
  assert.equal(tr('5 Punkte von Hand'), '5 points by hand');
  assert.match(tr('Start sind die Punkte von Hand dieses Projektors. 4 reichen, auch wenn sie ungenau sind. Projektor und Kamera werden dann gemeinsam gelöst, jeder weitere Kamera-Standort macht das Ergebnis genauer.'), /^The start is the points set by hand/);
  assert.equal(tr('Die Kamera sieht zu wenig vom Projektorbild auf dem Modell. Grobe Punkte prüfen.'), 'The camera sees too little of the projector image on the model. Check the rough points.');
  setLang('de');
});

test('Neue Texte: Ergebnisseite Kamera', () => {
  setLang('en');
  assert.equal(tr('82 % des Bilds gemessen · 3 Kamera-Standort(e)'), '82 % of the image measured · 3 camera position(s)');
  assert.match(tr('Die Bildgröße passt eher zum Bildmodus „Nativ“. Im Projektormenü prüfen und den Bildmodus gleich einstellen.'), /^The image size fits the image mode “Native”/);
  assert.equal(tr('noch nicht gemessen'), 'not measured yet');
  setLang('de');
});
