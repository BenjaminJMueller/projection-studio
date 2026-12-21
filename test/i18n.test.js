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
  assert.match(tr('Wie im Projektormenü unter Seitenverhältnis. Panel 1280 × 800, Signal 1920 × 1080. Zoom und Nativ schneiden einen Teil des Signals ab. „Voll“ (gestreckt) geht nicht.'), /^As in the projector menu.*Panel 1280 × 800, signal 1920 × 1080/);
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
  assert.match(tr('Kein Licht von Projektor 4 zu sehen. Zeigt er Streifen, die Kamera darauf richten. Sonst Zuordnung unter „Einrichten“ prüfen.'), /^No light from Projector 4 visible\. If/);
  setLang('de');
});

test('Neue Texte: Kamera startet immer mit den Punkten von Hand', () => {
  setLang('en');
  assert.equal(tr('5 Punkte von Hand'), '5 points by hand');
  assert.match(tr('4 grobe Punkte reichen, die Kamera übernimmt die Feinarbeit.'), /^4 rough points are enough/);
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

test('Schrittliste der Kamera-Messung', () => {
  setLang('en');
  for (const t of ['Kamera einstellen', 'Muster aufnehmen', 'Berechnen', 'Jeder Projektor einzeln', 'Kamera-Standorte', 'Alle gemeinsam', 'Ergebnis je Projektor',
    'Überlappungen', 'Aufstellen', 'An diesem Standort ausgelassen', 'Kamera nicht bewegen, Licht nicht verändern.', 'Aufnahmen fertig, die Kamera darf bewegt werden.']) assert.notEqual(tr(t), t, t);
  assert.equal(tr('3 von 8'), '3 of 8');
  assert.equal(tr('Standort 2'), 'Position 2');
  assert.equal(tr('Projektor 2, Projektor 4 an diesem Standort ausgelassen, schnell messen war nicht sicher genug.'), 'Projector 2, Projector 4 left out at this position, fast measurement was not reliable enough.');
  setLang('de');
});
