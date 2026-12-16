import test from 'node:test';
import assert from 'node:assert/strict';
import { PROJECT_EXT, OPEN_EXTS, projectNameOf, isLegacyProjectFile, withProjectExt, isProjectFile, projectFileFromArgs } from '../src/shared/projectFile.js';

test('Eigene Endung .psproj, ältere .json-Projekte lassen sich weiter öffnen', () => {
  assert.equal(PROJECT_EXT, 'psproj');
  assert.deepEqual(OPEN_EXTS, ['psproj', 'json']);
  assert.equal(projectNameOf('/Users/b/Gewölbe.psproj'), 'Gewölbe');
  assert.equal(projectNameOf('C:\\Projekte\\Mapping.kalib.json'), 'Mapping');
  assert.equal(projectNameOf('/a/Raum.JSON'), 'Raum');
  assert.ok(isLegacyProjectFile('/a/Mapping.kalib.json'));
  assert.ok(!isLegacyProjectFile('/a/Mapping.psproj'));
  // „Speichern“ eines alten Projekts: neue Datei daneben, die alte bleibt
  assert.equal(withProjectExt('/a/Mapping.kalib.json'), '/a/Mapping.psproj');
  assert.equal(withProjectExt('C:\\a\\Raum.json'), 'C:\\a\\Raum.psproj');
  assert.ok(isProjectFile('/a/x.PSPROJ') && isProjectFile('/a/x.json'));
  assert.ok(!isProjectFile('/a/x.obj') && !isProjectFile(undefined));
});

test('Projektdatei aus den Startargumenten (Doppelklick unter Windows)', () => {
  assert.equal(projectFileFromArgs(['Projection Studio.exe', 'C:\\Users\\b\\Raum.psproj']), 'C:\\Users\\b\\Raum.psproj');
  assert.equal(projectFileFromArgs(['electron', '.', '--no-sandbox', '--user-data-dir=/tmp/x']), null);
  assert.equal(projectFileFromArgs(['Projection Studio.exe', '--updated']), null);
});
