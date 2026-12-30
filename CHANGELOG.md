# Änderungen

Die Versionsnummer ist `1.0.<Nummer>`, jede Version steht mit Beschreibung unter [Releases](https://github.com/BenjaminJMueller/projection-studio/releases). Hier stehen die wichtigsten Änderungen, die neuesten oben.

## Dezember 2026

**Bedienung**

- *Ausgabe* in vier Reitern: *Bild*, *Ton*, *Licht*, *Verbindung*. Auch Leuchten und Tonkanäle sind rückgängig zu machen, Leuchten lassen sich mit den Pfeiltasten verschieben.
- Fast alles ist rückgängig zu machen, auch Kamera-Kalibrierung, Regler, Playlist und entfernte Projektoren.
- Kalibrierpunkte lassen sich nur noch im Schritt *Kalibrieren* verschieben und löschen. Esc schaltet die Projektoren nicht mehr aus.
- Neue Tastenkürzel für Arbeitsschritte (⌘1 bis ⌘4 bzw. Strg) und *Projektoren an/aus* (⇧⌘O bzw. Strg+⇧+O), Doppelklick auf einen Regler stellt den Standardwert ein.
- Projekt, 3D-Modell und Videos lassen sich in das Fenster ziehen. Fehlt die Datei des 3D-Modells, bleibt das Projekt erhalten und die App fragt danach.
- Besser lesbare Farben, Erklärungen in Info-Knöpfen, selten Gebrauchtes ausklappbar.
- Projekte als *.psproj*, Doppelklick öffnet sie. Ältere *.json*-Projekte öffnen weiterhin.

**Kalibrieren**

- Kamera: *Schnell messen*, *Kamera-Automatik aus*, Handy oder iPhone als Kamera im WLAN, Schrittliste beim Messen.
- Gesamtausgleich: mehrere Projektoren gleichzeitig messen, Überlappungen mitmessen.
- Verzeichnung von Kamera und Projektor-Objektiv wird mitgerechnet. *Kontrollfehler* zeigt, wie gut die Lösung im Raum passt.
- Überlappungen mit der Kamera nachmessen, Projektoren vorab planen.
- *Tagesabgleich*: gleicht mit der Kamera aus, was seit der Kalibrierung verrutscht ist. Einmal Referenz aufnehmen, danach täglich abgleichen.

**Überblenden**

- Näherer Projektor zuerst, Masken im Projektorbild malen, ein Nachbar übernimmt ausgeblendete Stellen.
- Überblendung live an den Projektoren, weiche Ränder an Wänden und Bogenseiten, Schwarzwert-Ausgleich.

**Ausgabe**

- Standbilder: über 60 mitgelieferte Prüfbilder, Farbflächen und Motive, eigene Bilder (PNG, JPG, WebP, AVIF, BMP) in der Playlist mit einstellbarer Standzeit.
- Übergänge zwischen Videos, Bildern und Mustern (ineinander oder über Schwarz, auch beim Ton), Gesamthelligkeit und *Schwarz* für alle Projektoren (Taste 0).
- Generative Muster in der Playlist: 12 mitgelieferte mit Farben und Reglern, dazu eigene Shader (ISF und Shadertoy).
- Zeitleiste, Endlosschleife je Video, Anzeige von Codec und Hardware-Dekodierung, Ton bis 32 Kanäle.
- Projektoren über Netzwerk ein-, aus- und dunkel schalten (PJLink), mit Zustand und Lampenstunden.
- Licht per DMX passend zum Bild (Art-Net, sACN).
- *Ausgänge live*, *Wände ausblenden*, einzelne Projektoren dunkel schalten, Schutz bei instabilem Bildschirmsignal.

## November 2026

- Kalibrieren mit Kamera, Gesamtausgleich über alle Projektoren, *Maus springt mit*.
- Raumeinmessung für den Ton, mehrere Rechner im Netz, Englisch.
- Update aus der App, Installationshilfe im DMG.

## 1.0.0 – 2026-11-17

Erste vollständige Version.

- **Kalibrieren**: Lochkamera-Solver mit 9 Parametern, Plausibilitätsannahmen und mehreren Startlagen, laufende Neuberechnung, Gütewert je Projektor, Vorschläge für die nächsten Punkte, Punkte direkt am Projektor setzen.
- **Feinkorrektur**: Verzerrungsgitter pro Projektor (3×3 bis 9×9, weich interpoliert), Bearbeitung in der Vorschau, am Projektor oder per Pfeiltasten.
- **Überblenden**: automatische weiche Masken auf der GPU mit Helligkeitsausgleich, Filter für steile Flächen (Wände, Bogenseiten), eigene weiche Masken.
- **Ausgabe**: Vollbildfenster je HDMI-Ausgang mit 2×2 Bildvierteln, Testbilder (Kanten, Raster, Weiß, Nummer), Masken und Feinkorrektur auf der GPU.
- **Videowiedergabe**: Video auf dem Modell (Draufsicht oder Modell-UV) über alle Projektoren, gemeinsame Uhr mit Gleichlaufregelung, Bildratenanzeige je Ausgang.
- **TouchDesigner**: Export (Kameras, Masken, Feinkorrektur-Shader), Skript zum Übernehmen inkl. automatischem Einfügen von Maske und GLSL TOP, Live-Verbindung per OSC.
- **Oberfläche**: vier Schritte, Einführung beim ersten Start, Hilfe mit Tastenkürzeln, helles und dunkles Erscheinungsbild, macOS und Windows.
- **Tests**: Unit-Tests und ein E2E-Klickpfad durch die ganze App.
