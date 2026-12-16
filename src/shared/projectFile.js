// Projektdateien: eigene Endung .psproj (Inhalt JSON). Ältere Projekte (.kalib.json / .json) lassen sich weiter öffnen.
// Bewusst ohne Abhängigkeiten, damit auch der Hauptprozess die Regeln nutzen kann.

/** Eigene Dateiendung für Projekte. Der Inhalt bleibt JSON, nur die Endung ist neu. */
export const PROJECT_EXT = 'psproj';
/** Endungen im Öffnen-Dialog: die eigene und die bisherigen JSON-Dateien. */
export const OPEN_EXTS = [PROJECT_EXT, 'json'];

const OLD_EXT = /\.kalib\.json$|\.json$/i;
const ANY_EXT = new RegExp(`\\.${PROJECT_EXT}$|${OLD_EXT.source}`, 'i');

/** Projektname aus dem Dateipfad (ohne Ordner und Endung). */
export const projectNameOf = (file) => file.split(/[\\/]/).pop().replace(ANY_EXT, '');
/** Ältere Projektdatei (.json). „Speichern“ legt daneben eine .psproj an, die alte Datei bleibt unverändert. */
export const isLegacyProjectFile = (file) => OLD_EXT.test(file);
/** Derselbe Pfad mit der eigenen Endung. */
export const withProjectExt = (file) => file.replace(ANY_EXT, '') + `.${PROJECT_EXT}`;
/** Datei, die die App als Projekt öffnen soll (Doppelklick, „Öffnen mit“, Kommandozeile). */
export const isProjectFile = (file) => typeof file === 'string' && ANY_EXT.test(file);
/** Projektdatei aus den Startargumenten (Windows/Linux: Doppelklick startet die App mit dem Pfad). */
export const projectFileFromArgs = (argv) => argv.slice(1).find((a) => !a.startsWith('-') && isProjectFile(a)) || null;
