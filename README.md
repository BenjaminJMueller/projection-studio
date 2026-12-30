# Projection Studio

Deutsch · [English](README.en.md)

Projection Studio ist ein Werkzeug für 3D-Projection-Mapping auf macOS und Windows. Es bestimmt die Lage und die Optik jedes Projektors anhand weniger Punktkorrespondenzen zwischen einem 3D-Modell (OBJ) und dem realen Projektionsbild. Darauf aufbauend berechnet es Überblendmasken mit Helligkeitsausgleich, erlaubt eine Feinkorrektur über Gitter und frei gesetzte Punkte und gibt das Ergebnis entweder direkt aus oder übergibt es an TouchDesigner.

![Kalibrieren](docs/screenshots/02-kalibriert.webp)

> Beta: Projection Studio ist [mit KI entwickelt](#mit-ki-entwickelt), an einem konkreten Aufbau entstanden und dort erprobt, auf anderen Systemen aber noch wenig. Fehler und Lücken sind wahrscheinlich, siehe [Funktionsumfang und Grenzen](#funktionsumfang-und-grenzen). Wenn es trotzdem jemandem bei einem eigenen Projekt weiterhilft, freue ich mich.

Herunterladen: [macOS (.dmg, auf der Seite der neuesten Version)](https://github.com/BenjaminJMueller/projection-studio/releases/latest) · [Windows, Installer (.exe)](https://github.com/BenjaminJMueller/projection-studio/releases/latest/download/Projection-Studio-Setup.exe) · [Windows, ohne Installation (.exe)](https://github.com/BenjaminJMueller/projection-studio/releases/latest/download/Projection-Studio-Portable.exe)

Inhalt: [Installation](#installation) · [Arbeitsablauf](#arbeitsablauf) · [Kalibrierung mit Kamera](#kalibrierung-mit-kamera) · [Ausgänge und Video-Wall-Controller](#ausgänge-und-video-wall-controller) · [Mehrere Rechner](#mehrere-rechner) · [Projektoren schalten](#projektoren-über-netzwerk-schalten) · [Licht per DMX](#licht-per-dmx) · [TouchDesigner](#touchdesigner) · [Funktionsumfang und Grenzen](#funktionsumfang-und-grenzen) · [Hintergrund](#hintergrund) · [Entwickeln](#entwickeln) · [Technik](docs/technik.md)

## Installation

Ältere Stände liegen unter [Releases](https://github.com/BenjaminJMueller/projection-studio/releases). Die Versionsnummer steht im Menü *Hilfe*.

Die Mac-App ist nicht bei Apple beglaubigt, macOS blockiert sie deshalb beim ersten Start. Ab macOS 15 die App einmal öffnen, die Meldung schließen und dann unter *Systemeinstellungen → Datenschutz & Sicherheit* ganz unten *Dennoch öffnen* klicken. Bis macOS 14 genügt Rechtsklick auf die App → *Öffnen*. Dieselbe Anleitung liegt als Bild und als *Bitte lesen* im DMG. Alternativ im Terminal einmal das hier ausführen:

```sh
xattr -dr com.apple.quarantine "/Applications/Projection Studio.app"
```

Unter Windows meldet sich eventuell SmartScreen. Dann auf *Weitere Informationen* und *Trotzdem ausführen* klicken.

### Updates

macOS: *Projection Studio → Nach Updates suchen …*, Windows: *Hilfe → Nach Updates suchen …*. Zusätzlich schaut die App beim Start nach, höchstens einmal am Tag, sonst gibt es keine Abfragen im Hintergrund. Gibt es eine neue Version, lädt die App sie auf Wunsch im Hintergrund, prüft die Prüfsumme und startet danach neu. Unten rechts zeigt eine Karte den Fortschritt mit Größe, Geschwindigkeit und Restzeit; dort lässt sich das Laden auch abbrechen. Ein abgebrochener oder unterbrochener Download geht beim nächsten Mal an derselben Stelle weiter. Das Projekt bleibt erhalten. Unter macOS ist der Umweg über *Dennoch öffnen* dabei nicht noch einmal nötig. Die App muss dafür im Ordner *Programme* liegen und von dort gestartet werden. Die Versionsnummer steht im DMG-Fenster und im Dateinamen des DMG.

Nach einem Update kann macOS noch einmal nach Kamera, Mikrofon und lokalem Netzwerk fragen, weil die App nicht von Apple signiert ist. Versionen bis 1.0.44 haben die Update-Suche noch nicht, dort einmal von Hand aktualisieren.

## Arbeitsablauf

Die App führt in vier Schritten durch die Arbeit, oben in der Mitte umschaltbar. Links steht die Liste der Projektoren, in der Mitte die 3D-Ansicht, rechts das Projektorbild und die Einstellungen des jeweiligen Schritts. Erklärungen zu einzelnen Einstellungen stehen hinter den Info-Symbolen (i). 3D-Modell, Projektdatei und Videos lassen sich auch einfach in das Fenster ziehen.

### 1. Einrichten

3D-Modell laden (OBJ, Einheit Meter), dann für jeden Projektor Typ, Montage, Auflösung des Signals, Ausgang und Feld festlegen. Für Projektoren aus der eingebauten Liste sind Wurfverhältnis und Lage der Objektivachse aus dem Datenblatt hinterlegt, eigene Typen lassen sich aus den Datenblattwerten anlegen.

Unter *Bildschirme* bekommt jeder HDMI-Ausgang einen Bildschirm und eine Aufteilung, etwa *2 × 2* für einen Video-Wall-Controller. Die Felder jedes Ausgangs sind als kleines Raster dargestellt. Zum Zuordnen links einen Projektor wählen und auf sein Feld klicken. Liegt dort schon ein Projektor, tauschen die beiden den Platz, danach ist automatisch der nächste Projektor gewählt. Acht Projektoren sind so mit acht Klicks zugeordnet. Welcher Projektor welches Bild zeigt, lässt sich danach mit *Nummern zeigen* direkt an der Decke ablesen.

Um einen Projektor kurz dunkel zu schalten, etwa während ein anderer getestet oder kalibriert wird, links in der Liste auf das Bildschirm-Symbol neben dem Projektor klicken (oder Taste *B* für den gewählten). ⌥-Klick bzw. Alt-Klick (*⇧B*) zeigt nur diesen Projektor, ein zweiter schaltet alle wieder an. Das gilt nur bis zum Beenden und ändert weder Kalibrierung noch Überblendung.

Bekommt ein Projektor ein Signal, das nicht zu seinem Panel passt (z. B. 1920 × 1080 an einem Panel mit 1280 × 800), erscheint die Einstellung *Bildmodus*. Sie muss dem Menü des Projektors (Seitenverhältnis) entsprechen: *Normal / 16:9* zeigt das ganze Signal mit Rand, *Zoom* füllt das Panel und schneidet seitlich ab, *Nativ* zeigt die Pixel 1:1 und schneidet rundum ab. Kalibrierung, 3D-Ansicht, Vorschau und Überblendung rechnen mit dem tatsächlich sichtbaren Ausschnitt. Ein gestrecktes Bild (*Voll*) wird nicht unterstützt, weil die Pixel dann nicht mehr quadratisch sind.

Unter *Planung* lassen sich Position (X, Y, Z in Metern), Richtung, Neigung, Drehung und Wurfverhältnis eines Projektors von Hand vorgeben, bevor er aufgebaut oder kalibriert ist. Das 3D-Modell zeigt dann seine Bildfläche und die Überschneidungen mit den anderen Projektoren, der Umriss ist gestrichelt. *Übernehmen von* nimmt die Werte eines anderen Projektors als Start, *Um Mitte drehen* dreht sie um 90°, praktisch bei Projektoren rings um eine Säule. Die Planung steht getrennt von der Kalibrierung: Sobald ein Projektor kalibriert ist, gilt im Modell die Kalibrierung, die Planung bleibt nur als blasser Umriss zum Vergleich. Kalibrierung, Überblendung, Ausgänge und Export ändert sie nicht. *Als Standort vorgeben* übernimmt die geplante Position als ungefähren Standort für die Kalibrierung. Bei einem Spiegel zählt wie beim Standort das Spiegelbild des Objektivs.

### 2. Kalibrieren

Für jeden Projektor werden Punkte gesetzt, die im Modell und im Raum dieselbe Stelle zeigen. Die möglichen Punkte, also Ecken und Grate des Modells, an denen ein Klick einrastet, sind in der 3D-Ansicht als kleine weiße Punkte zu sehen. Mit gedrückter Alt-Taste lässt sich auch eine freie Stelle wählen.

Ablauf für einen Punkt: Im Modell auf eine Ecke klicken. Ist *Maus springt mit* eingeschaltet (Maus-Symbol oben rechts in der 3D-Ansicht oder Schalter unter der Punktliste), springt der Mauszeiger danach auf die Stelle des neuen Punkts am richtigen Projektor, auch durch einen Video-Wall-Controller hindurch. Das gilt auch beim Klick auf einen vorhandenen Punkt in der 3D-Ansicht; ein Klick in der Punktliste rechts wählt den Punkt nur aus, die Maus bleibt stehen. Dort das Fadenkreuz auf dieselbe Ecke im Raum ziehen, fein mit den Pfeiltasten (1 px, mit ⇧ 10 px, mit Alt 0,25 px). Alternativ lässt sich der Punkt auch im Projektorbild rechts verschieben, wenn es mit *Vergrößern* groß gezeigt wird. Verschieben und löschen lassen sich Punkte nur in diesem Schritt, ein versehentlicher Klick oder Tastendruck beim Überblenden oder in der Ausgabe ändert die Kalibrierung nicht.

Ab vier Punkten gibt es eine erste Lösung, sechs gut über das Bild verteilte Punkte sind ideal. Die Projektion erscheint dann farbig auf dem Modell und am Projektor als Kantenbild, an dem sich das Ergebnis direkt prüfen lässt. Punkte, die nicht passen, sind rot oder orange markiert. Blau gestrichelte Kreise schlagen Stellen für weitere Punkte vor.

Unter *Standort* lässt sich vorgeben, wo der Projektor ungefähr steht, mit einer Toleranz von 10 cm bis 2 m. Lösungen weiter als die dreifache Toleranz davon entfernt werden verworfen, unsinnige Positionen tauchen dann nicht mehr auf. Am einfachsten nach einer guten Kalibrierung *Übernehmen* wählen und die Toleranz klein stellen. Bei einem Spiegel zählt das Spiegelbild des Objektivs, also die Stelle hinter dem Spiegel. Die 3D-Ansicht zeigt den Bereich als Kugel. Die Position lässt sich mit den Pfeilen rechts neben den Feldern oder mit ↑/↓ fein verstellen: 1 cm je Schritt, mit ⇧ 10 cm, mit Alt 1 mm.

Danach kann eine Webcam den Projektor mit Testmustern genau vermessen, ausgehend von 4 Punkten von Hand (siehe [Kalibrierung mit Kamera](#kalibrierung-mit-kamera)). Restfehler, etwa durch Verzeichnung des Objektivs, gleicht der Reiter *Feinkorrektur* mit einem Gitter und frei gesetzten Punkten aus.

### 3. Überblenden

Aus allen kalibrierten Projektoren entstehen Masken: weiche Übergänge, wo sich Bilder überlappen, gleichmäßige Helligkeit über die ganze Fläche und ausgeblendete Flächen, die zu steil stehen oder nur im Streiflicht getroffen werden. Alle Regler wirken sofort, in der Vorschau wie an den Projektoren; ein Doppelklick auf einen Regler stellt den Standardwert wieder ein. Die 3D-Ansicht zeigt dabei, wie sich die Projektoren die Fläche teilen: Überblendzonen schraffiert, die Mitte jeder Überblendung als helle Linie.

*Überlappung* legt fest, wer eine doppelt getroffene Fläche bespielt: *Näherer Projektor* (Standard, schärfer und heller, keine Doppelkanten) oder *Mischen* (beide teilen sich die ganze Überlappung).

Mit *Maske malen* werden Stellen im großen Projektorbild ausgeblendet: *Pinsel* blendet aus, *Radierer* holt zurück (Alt kehrt um), dazu Größe, weiche Kante und Deckkraft. Was ein Projektor nicht zeigen soll, übernimmt ein anderer, der die Stelle erreicht, in voller Helligkeit. Für gerade Kanten gibt es Vieleck-Masken.

In dunklen Bildern sieht man Überlappungen als hellere Rechtecke, weil Projektoren auch bei Schwarz etwas Licht abgeben. *Schwarz ausgleichen* (Standard aus) macht diese Kanten weich. Eingestellt wird nach Augenmaß: im abgedunkelten Raum das Testbild *Schwarz* ausgeben und *Schwarzwert* erhöhen, bis die Kanten verschwinden. Einzelheiten stehen unter [Schwarzwert-Ausgleich](docs/technik.md#schwarzwert-ausgleich).

### 4. Ausgabe

Der Schritt hat vier Reiter: *Bild* (Projektoren und Wiedergabe), *Ton*, *Licht* und *Verbindung* (Projektoren schalten, TouchDesigner). Ein grüner Punkt zeigt, dass Ton, Licht oder die Live-Verbindung gerade an ist.

![Ausgabe](docs/screenshots/08b-wiedergabe.webp)

Mit *Projektoren an/aus* (oben rechts, ⇧⌘O bzw. Strg+⇧+O) öffnen sich die Ausgänge als randlose Vollbildfenster auf den zugewiesenen Bildschirmen. Esc schaltet sie nicht aus, damit im laufenden Betrieb nichts versehentlich dunkel wird. Testbilder (Kanten, Raster, Weiß, Schwarz, Nummer) helfen beim Prüfen, unter *Standbild* gibt es viele weitere (siehe unten). *Wände ausblenden* lässt alle senkrechten Flächen des Modells (Wände, Seiten der Bögen) schwarz, in jedem Testbild und im Video, auch ohne Masken. So bekommt nur die Decke Bild. Videos laufen als Playlist über alle Projektoren, wahlweise von oben auf den Grundriss gelegt (Draufsicht) oder über die Texturkoordinaten des Modells. Mit *Muster …* kommen bewegte Muster dazu, die die Grafikkarte selbst rechnet: Farben und Regler öffnet das Stift-Symbol in der Playlist. Eigene Shader (ISF oder Shadertoy) lassen sich dort laden oder ins Fenster ziehen und nach einer Änderung an der Datei mit *Neu laden* auffrischen. Steht das Video falsch herum, lässt es sich unter *Drehen* in 90°-Schritten drehen. Der Ton geht auf bis zu 32 Lautsprecher, eine Raumeinmessung gleicht Laufzeit, Pegel und Klang an. Für TouchDesigner gibt es einen Export und eine Live-Verbindung (siehe [TouchDesigner](#touchdesigner)).

<p>
  <img src="docs/screenshots/04-blending.webp" width="49%" alt="Überblenden">
  <img src="docs/screenshots/09-feinkorrektur.webp" width="49%" alt="Feinkorrektur">
</p>

#### Standbilder

*Standbild → Auswählen …* bzw. *Bilder …* unter der Playlist öffnet das Fenster mit den mitgelieferten Bildern. Ein Klick zeigt das Bild sofort auf den Projektoren, *In die Playlist* hängt es an.

- **Ausrichten**: Testkarte, Raster, Schachbrett, Linien, Passkreuze, Kreise, Ringe und Strahlen. Liegen auf dem Modell und zeigen, ob Kalibrierung und Überlappungen stimmen.
- **Helligkeit und Farbe**: Weiß, Graustufen, Farbflächen, Verläufe, Schwarz- und Weißstufen, ebenfalls auf dem Modell.
- **Projektorbild**: Schärfe, Rahmen und Mitte, Pixelraster, Farbdeckung, Gamma. Gehen direkt in das Signal jedes Projektors, ohne Modell, Feinkorrektur und Masken, also auch vor dem Kalibrieren. Nicht für die Playlist.
- **Motive**: Sternenhimmel, Polarlicht, Wolken, Mosaik, Buntglas, Rosette, Kassettendecke und andere für die Wiedergabe.

Eigene Bilder (PNG, JPG, WebP, AVIF, BMP) kommen wie Videos über *Dateien …* oder per Ziehen in die Playlist. Jedes Bild steht 10 Sekunden, die Zahl in der Liste ändert das, *Standzeit aller Bilder* für alle zusammen. Das Wiederholen-Symbol lässt ein Bild stehen, bis ein anderer Eintrag gewählt wird.

Projekte werden automatisch gesichert. Eine Einführung erklärt beim ersten Start die Schritte und bietet an, mit der Demo zu beginnen. Sie lässt sich jederzeit über *Hilfe* (?) wieder öffnen und oben rechts schließen. Die Oberfläche ist auf Deutsch, Englisch lässt sich im Menü *Ansicht → Sprache* oder unter *Hilfe* umstellen.

### Bedienung und Tastatur

Fast alles lässt sich rückgängig machen: Punkte, Kalibrierung mit Kamera, Feinkorrektur, Masken, Regler der Überblendung, Playlist, Tonkanäle, Leuchten sowie Hinzufügen und Entfernen von Projektoren. Ein Reglerzug ist dabei ein Schritt.

| Taste | Wirkung |
|---|---|
| ⌘1 bis ⌘4 bzw. Strg+1 bis Strg+4 | Arbeitsschritt wechseln |
| 1 bis 9 | Projektor wählen |
| ⇧⌘O bzw. Strg+⇧+O | Projektoren an/aus |
| B, ⇧B | Bild des Projektors aus/an, nur diesen Projektor zeigen |
| 0 | alle Projektoren weich auf Schwarz und zurück |
| Leertaste | Video abspielen oder anhalten |
| ⌘Z, ⇧⌘Z bzw. Strg+Z, Strg+⇧+Z | Rückgängig, Wiederholen |
| Pfeiltasten (nur *Kalibrieren*) | Punkt um 1 px verschieben, mit ⇧ 10 px, mit Alt 0,25 px |
| Tab, Entf, Esc (nur *Kalibrieren*) | Nächster Punkt, Punkt löschen, Auswahl aufheben |
| Doppelklick auf einen Regler | Standardwert |

Dieselbe Übersicht steht in der App unter *Hilfe* (?).

## Kalibrierung mit Kamera

Eine Webcam (z. B. Logitech StreamCam) übernimmt die Feinarbeit. Start sind immer die Punkte von Hand: Zuerst werden für den Projektor mindestens 4 Punkte gesetzt, die auch 20 bis 30 px daneben liegen dürfen. Dann zeigt der Assistent *Mit Kamera kalibrieren …* (Schritt *Kalibrieren*):

1. Ausrichten: Der Projektor zeigt ein Schachbrett. Die Kamera wird fest aufgestellt (Stativ), so dass sie möglichst viel vom Projektor sieht. Eine Schärfeanzeige mit Bestwert hilft beim Scharfstellen. Ohne 4 Punkte von Hand lässt sich nicht messen, der Assistent sagt dann warum.
2. Messen: Der Projektor zeigt nacheinander Streifenmuster, die Kamera nimmt sie auf. Belichtung, Fokus und Weißabgleich hält die App fest, soweit die Kamera das erlaubt, sonst gleicht sie Schwankungen aus. Eine Schrittliste zeigt, was fertig ist und was noch kommt. Ist das Bild unscharf, hilft der Assistent beim Scharfstellen. Bewegt sich die Kamera oder ändert sich das Licht, wird die Messung wiederholt.
3. Ergebnis: Fehler, Abdeckung des Projektorbilds (auch auf dem 3D-Modell) und eine Schärfekarte. Sieht die Kamera nicht alles, kommt ein weiterer Standort dazu. Die Kamera-Punkte lassen sich mit Punkten von Hand ergänzen.

Der Standort der Kamera muss nicht bekannt sein, Projektor und Kamera werden gemeinsam gelöst. Jeder weitere Kamera-Standort verbessert das Ergebnis deutlich, drei sind ein gutes Maß. Punkte von Hand, die nicht zur Lösung passen, werden beim Übernehmen abgewählt. Sind sie genau gesetzt, lassen sie sich mit *Punkte von Hand behalten* beibehalten.

- *Schnell messen* (Standard an) lässt die Muster im Takt der Kamera laufen und misst bei Problemen automatisch normal nach.
- *Kamera-Automatik aus* ist für Kameras mit fest eingestellter Belichtung, Fokus und Weißabgleich und misst noch einmal etwa doppelt so schnell.

Wie die Messung und die Rechnung funktionieren, steht unter [Kalibrierung mit Kamera](docs/technik.md#kalibrierung-mit-kamera).

### Alle Projektoren ausgleichen

Unter *Kamera → Gesamtausgleich → Alle ausgleichen …* werden alle kalibrierten Projektoren auf einmal verbessert. Grobe Lösungen von Hand reichen als Start. Am besten steht die Kamera so, dass sie Teile mehrerer Projektoren und ihre Überschneidungen sieht. Alle Projektoren und Standorte werden gemeinsam gelöst, so passen die Überschneidungen zueinander und Fehler wandern nicht von einem Projektor zum nächsten.

Mit *Gleichzeitig* zeigen Projektoren, deren Bilder sich nicht berühren, ihre Muster zusammen, das spart Zeit. *Überlappungen mitmessen* nutzt dieselben Aufnahmen für die Feinkorrektur der Überlappungen.

Grenzen: Es braucht für jeden Projektor mindestens 4 Punkte von Hand, und auf einer ebenen Fläche (eine einzelne Wand) lässt sich der Projektor so nicht eindeutig bestimmen. Wie weit sich Belichtung und Fokus feststellen lassen, hängt von Kamera und System ab (unter macOS oft eingeschränkt); dann den Raum abdunkeln.

### Täglich abgleichen

Über Nacht verrutschen Projektoren oder Spiegel leicht um einige Pixel. Der *Tagesabgleich* (*Kalibrieren* → *Kamera*) holt das vor der Öffnung zurück, ohne neu zu kalibrieren:

1. Einmal, wenn nach Kalibrierung und Feinkorrektur alles sitzt: *Referenz aufnehmen …*. Die Kamera sollte möglichst viele Projektoren sehen (mindestens zwei). Für die übrigen weitere Standorte aufnehmen.
2. An jedem Tag: *Abgleichen …*. Das Referenzbild liegt halb durchsichtig über dem Kamerabild, so steht die Kamera schnell wieder ungefähr richtig. Messen, Ergebnis ansehen, *Übernehmen*.

Die Korrektur kommt als eigene Ebene dazu. Kalibrierung und Feinkorrektur bleiben unverändert, sie lässt sich ausschalten und entfernen, und jeder Abgleich bezieht sich wieder auf die Referenz. Wird ein Projektor mit der Kamera neu kalibriert, danach die Referenz neu aufnehmen. Haben sich alle Projektoren gemeinsam verschoben, kann die Kamera das nicht erkennen.

### Handy als Kamera

Statt einer Webcam kann ein Handy (z. B. iPhone) die Kamera sein. In der Kameraauswahl des Assistenten *Handy oder iPhone (WLAN)* wählen, den QR-Code scannen, die Warnung zum Zertifikat einmal bestätigen und *Kamera freigeben* tippen. Handy und Rechner müssen im selben WLAN sein, Internet ist nicht nötig. Das Handy fest aufstellen (Stativ), quer halten, die Seite offen und das Display an lassen. *Display abdunkeln* schaltet das Vorschaubild auf dem Handy aus, damit es den Raum nicht aufhellt. Unter macOS erscheint ein iPhone über die Integrationskamera (Continuity Camera) auch direkt als normale Kamera in der Auswahl.

## Ausgänge und Video-Wall-Controller

Die App unterstützt Video-Wall-Controller (auch Video-Wall-Prozessor genannt), die ein 4K-Signal in 2 × 2 Full-HD-Signale aufteilen. Im Gewölbe ist das ein LogiLink HD0054 je Ausgang. Vergleichbare Geräte gibt es unter anderem von Matrox (QuadHead2Go für 2 × 2 oder 4 nebeneinander, TripleHead2Go für 3 nebeneinander), Datapath, StarTech und Lindy.

Gründe für diesen Weg:

- Mehr Projektoren an einem Rechner: Übliche Grafikkarten haben vier Ausgänge, oft weniger. Mit zwei Controllern laufen acht Projektoren an zwei Ausgängen.
- Gleicher Bildzeitpunkt: Die vier Projektoren an einem Controller bekommen ihre Bilder aus einem gemeinsamen 4K-Bild.
- Einfache Software-Seite: Für das Betriebssystem ist jeder Controller ein einzelner 4K-Bildschirm. Die App öffnet darauf ein Vollbildfenster und setzt die vier Projektorbilder in die Viertel.

Unter *Einrichten* wird je Ausgang der Modus des Controllers gewählt: *2 × 2*, *2 nebeneinander*, *2 übereinander*, *3 nebeneinander*, *4 nebeneinander* oder *4 übereinander*, bzw. *1 Projektor*, wenn ein Projektor direkt angeschlossen ist. Die Schnellwahl *Direkt, je Ausgang einer* legt bis zu vier HDMI-Ausgänge mit je einem Projektor an, *Über Controller* je Ausgang vier. Die Projektoren des Ausgangs werden dann der Reihe nach auf die Felder verteilt. Passt die Auflösung des Bildschirms nicht zum Modus, steht ein Hinweis daneben. Am Controller selbst sollte der reine Modus ohne Rahmenausgleich (Bezel Correction) eingestellt sein. Überlappung und Überblendung übernimmt die App.

Die Bildschirme werden über eine Auswahl zugewiesen. Die Ausgänge öffnen sich randlos im Vollbild auf dem gewählten Bildschirm, unter macOS und Windows. Die Zuordnung bleibt auch nach Abstecken oder Auflösungswechsel erhalten. Meldet sich ein Bildschirm ständig neu an (am MacBook Pro mit M4 Pro bei 4K mit 60 Hz über den LogiLink HD0054 beobachtet), hält die App die Ausgabe auf ihm an und zeigt einen Hinweis, statt das Vollbild immer wieder neu zu setzen. Abhilfe: Bildwiederholrate des Bildschirms auf 30 Hz stellen (macOS: Systemeinstellungen → Bildschirme), dann *Erneut versuchen*.

Zum Kalibrieren gibt es zusätzlich einen optionalen Testausgang. Er zeigt immer den gerade gewählten Projektor im ganzen Bild, praktisch, wenn man reihum je einen Projektor zum Einrichten anschließt. Ein fest angeschlossener Projektor bekommt dagegen einen normalen HDMI-Ausgang mit *1 Projektor*. Mit *Maus springt mit* landet der Mauszeiger automatisch im richtigen Feld, siehe [Kalibrieren](#2-kalibrieren).

## Mehrere Rechner

Reichen die Ausgänge eines Rechners nicht, übernehmen weitere Rechner im selben Netz einzelne Ausgänge.

1. Auf allen Rechnern die App starten. Unter *Einrichten → Mehrere Rechner* am Bedienplatz *Hauptrechner* wählen, an den anderen *Ausgaberechner*.
2. Ausgaberechner finden den Hauptrechner von selbst (bei genau einem im Netz). Sonst die Adresse von Hand eingeben. Die Wahl bleibt nach einem Neustart erhalten, ein Ausgaberechner verbindet sich dann wieder selbst.
3. Am Hauptrechner unter *Bildschirme* je Ausgang den Rechner und dessen Bildschirm wählen.

Projekt, Masken und jede Änderung gehen live an die Ausgaberechner. Modell und Videos werden einmal kopiert (Zwischenspeicher im Benutzerordner der App), bis dahin werden Videos über das Netz gestreamt. Die Wiedergabe läuft über eine gemeinsame Uhr: Jeder Ausgaberechner misst laufend den Versatz seiner Uhr zum Hauptrechner (wie NTP) und gleicht seine Videos darauf ab.

### Präzise Synchronisierung

Unter *Ausgabe → Bild → Bildrate und Synchronisierung*, standardmäßig aus. Jeder Ausgang misst bei jedem Videobild, wann es tatsächlich auf dem Bildschirm erscheint, und regelt danach nach, statt nur zu schätzen. Kostet ein paar Rechenschritte pro Bild. Ist sie an, lässt sich je HDMI-Ausgang eine Verzögerung in ms einstellen, um feste Unterschiede auszugleichen (z. B. ein Beamer mit längerer Bildverarbeitung). Einstellen: Kanten-Muster anzeigen, schnelle Bewegung abspielen und die Verzögerung ändern, bis die Kante ruhig steht.

### Netzwerk und Grenzen

Ohne Hardware-Genlock liegen die Rechner bis zu etwa ein Bild auseinander, an Überblendkanten mit schneller Bewegung kann man das sehen. Ton kommt nur vom Hauptrechner. Kabel-LAN wird empfohlen. Die App nutzt TCP 47810, UDP 47811 und TCP 47812 und nimmt nur Verbindungen aus dem lokalen Netz an, ohne Passwort. Beim ersten Start fragt macOS auf jedem Rechner, ob die App Geräte im lokalen Netzwerk finden darf: *Erlauben* wählen (später unter Systemeinstellungen → Datenschutz & Sicherheit → Lokales Netzwerk). Ist die macOS-Firewall an, zeigt der Hauptrechner einen Knopf *Freigeben …*. Unter Windows fragt die Firewall beim ersten Start. Nach einem Update der App kann macOS erneut fragen, weil die App nicht von Apple beglaubigt ist. Getestet unter Linux und auf einem macOS-26-Rechner bei GitHub (zwei App-Instanzen über die LAN-Adresse, Firewall an), noch nicht mit zwei getrennten Rechnern.

## Projektoren über Netzwerk schalten

Unter *Ausgabe → Verbindung → Projektoren über Netzwerk* lassen sich Projektoren einschalten, ausschalten und dunkel schalten, alle zusammen oder einzeln (dunkel nur zusammen). Das geht mit jedem Projektor, der PJLink kann. Je Projektor stehen dort Zustand, Lampenstunden und Hinweise wie *Luftfilter prüfen*.

1. Jeden Projektor per Netzwerkkabel mit dem Netz des Rechners verbinden und im Projektormenü eine feste IP-Adresse vergeben.
2. Im Projektormenü den *Standby-Modus* auf *Kommunikation ein* stellen (Epson: Menü *ECO*). Sonst ist der ausgeschaltete Projektor im Netz nicht erreichbar und lässt sich nicht einschalten.
3. In der App unter *Adressen* die IP-Adressen eintragen. Ist im Projektor ein PJLink-Passwort gesetzt, kommt es darunter hinein.

Ausschalten beginnt erst nach 7 Sekunden und lässt sich so lange abbrechen, denn nach dem Abkühlen dauert es, bis wieder Bild da ist. Nimmt ein Projektor eine Anweisung gerade nicht an, etwa beim Abkühlen, wiederholt die App sie bis zu 3 Minuten lang. *Bild dunkel* schaltet Bild und Ton im Projektor stumm, die Lampe bleibt an. Bei Epson kann der *A/V-Stumm-Timer* den Projektor dabei nach 30 Minuten ausschalten, für längere Pausen im Projektormenü abstellen.

Die Adressen stehen in der Projektdatei, das Passwort nicht: Es liegt verschlüsselt auf dem Rechner. Die App verbindet sich über TCP 4352 und fragt den Zustand nur ab, solange der Bereich zu sehen ist oder ein Schaltvorgang läuft. Bleibt ein Projektor unter macOS *Nicht erreichbar*, unter Systemeinstellungen → Datenschutz & Sicherheit → Lokales Netzwerk die App erlauben. Bisher nur mit nachgebauten Projektoren getestet, noch nicht mit echten.

## Licht per DMX

Unter *Ausgabe → Licht* steuert die App Leuchten passend zum Video. Jede Leuchte nimmt ihre Farbe aus einem Bereich des Bilds (so wie es auf dem Modell liegt, also mit Drehung und Draufsicht). Pixel-Leuchten wie die Ape Labs Tube PIX lesen eine Linie, entlang der ihre Pixel verteilt sind. Gesendet wird per Art-Net oder sACN.

Aufbau, z. B.: Rechner → Netzwerkkabel → ENTTEC ODE Mk3 → DMX-Kabel (5-polig auf 3-polig) → Ape Labs Connect → Funk → Leuchten. Ein grandMA3 und der dmxKey werden nicht gebraucht (der dmxKey gibt nur zusammen mit grandMA3 onPC DMX aus).

1. Im ODE (Weboberfläche) den Port auf Ausgang stellen, Protokoll Art-Net oder sACN und das Universum wählen. In der App unter *Licht → DMX-Netzwerk* dasselbe einstellen und als Ziel die IP-Adresse des ODE eintragen (leer = an alle Geräte im Netz).
2. Im Connect Gruppe, DMX-Modus und Startadresse so einstellen wie in der App. Die Typen in der App entsprechen den Modi von Ape Labs: *7 Kanäle* (Rot, Grün, Blau, Warmweiß, Dimmer, Strobe, Musik), *4 Kanäle*, *8 Kanäle (16 bit)* sowie Tube PIX mit 8, 16 oder 32 Pixeln (je Pixel Rot, Grün, Blau, Warmweiß). 6 Tube PIX mit 16 Pixeln und 12 Leuchten mit 7 Kanälen belegen 468 von 512 Kanälen, passen also in ein Universum.
3. *Einrichten …* öffnet das Videobild. Unten Typ, Anzahl, Anordnung (rund um die Mitte, am Rand entlang) und Gruppe wählen, *Hinzufügen*. Adressen werden fortlaufend vergeben. Dann Leuchte wählen und im Bild ziehen: Rechteck für einfache Leuchten, Linie für Tubes (der Punkt markiert Pixel 1).
4. *Licht ausgeben* einschalten. Mit den Testfarben (Weiß, Rot, Grün, Blau) lassen sich die Adressen prüfen. Gesamthelligkeit, je Gruppe und je Leuchte dimmbar.

Sättigung hebt die Farben an (Mittelwerte großer Bereiche wirken sonst grau), Trägheit glättet schnelle Wechsel, *Helligkeit aus dem Bild* aus nimmt nur den Farbton aus dem Video. Bei Typen mit Weißkanal geht der gemeinsame Anteil von Rot, Grün und Blau auf Weiß. Kosten: solange gesendet wird, spielt das Hauptfenster das Video zusätzlich unsichtbar ab und misst 30 × pro Sekunde ein 160 Pixel breites Bild. Gesendet wird nur bei Änderung, sonst einmal pro Sekunde. Bisher nur mit simuliertem Interface getestet, noch nicht mit ODE und Connect.

## TouchDesigner

Unter *Ausgabe → Verbindung → Exportieren …* wählt man den Ordner der `.toe`-Datei. Dort entsteht ein Ordner `kalibrierung/`:

```
kalibrierung/
  kalibrierung.json        Kameras aller Projektoren (Position, Rotation, FOV, Lens Shift)
  masken/Px.png            Überblendung und eigene Masken
  feinkorrektur/Px.frag    Shader für einen GLSL TOP, falls eine Feinkorrektur gesetzt ist
  apply_calibration.py     Skript zum Übernehmen
  osc_callbacks.py         Gegenstück für die Live-Verbindung
```

`apply_calibration.py` kommt in einen Text DAT im selben Netzwerk wie die Kameras, dann *Run Script*. Das Skript stellt jede Kamera ein (der Name steht pro Projektor unter *Einrichten*, Standard ist `Kamera_Px`) und prüft danach selbst, ob die Projektion stimmt. Steht oben im Skript `SETUP_MASKS = True`, baut es hinter jedem Render TOP noch Maske und Feinkorrektur ein:

```
Projektion_Px → Blend_Px (× Maske_Px) → Fein_Px (GLSL TOP) → …
```

Läuft das Skript ein zweites Mal, aktualisiert es nur, was schon da ist.

Für die Live-Verbindung braucht es in TouchDesigner einen OSC In DAT auf Port 7000 mit `osc_callbacks.py` als Callbacks DAT. Wie genau, steht oben in der Datei. In der App dann unter *Ausgabe → Verbindung* „Live senden“ einschalten. Ab da landet jede Änderung sofort auf den Kameras.

## Funktionsumfang und Grenzen

| | |
|---|---|
| Projektdatei | *.psproj* (Inhalt JSON), Doppelklick öffnet sie in der App (macOS und Windows-Installer). Ältere *.json*-Projekte lassen sich weiter öffnen und werden beim Speichern als *.psproj* daneben abgelegt. |
| Projektoren | bis zu 16 pro Projekt, einzeln abschaltbar, frei benennbare Gruppen (z. B. Innenring, Außenring) |
| Ausgänge | bis zu 4 HDMI-Ausgänge (A bis D), je mit einem direkt angeschlossenen Projektor oder einem Video-Wall-Controller, dazu 1 optionaler Testausgang. Ausgänge können auf weiteren Rechnern im Netz liegen. |
| Controller-Modi | *1 Projektor*, *2 × 2*, *2 nebeneinander*, *2 übereinander*, *3 nebeneinander*, *4 nebeneinander*, *4 übereinander*, *3 × 2*, *3 × 3*. Alle Felder eines Ausgangs sind gleich groß. |
| Auflösung je Projektor | 1920 × 1080, 1920 × 1200, 1280 × 800, 1280 × 720, 1024 × 768, 3840 × 2160 oder die native des Projektor-Typs (Auflösung des Signals) |
| 3D-Modell | nur OBJ, Materialien und Texturen werden ignoriert. Die Demo hat rund 16 000 Dreiecke, deutlich größere Modelle sind nicht erprobt. |
| Projektor-Typen | Datenbank mit geprüften Datenblattwerten (Epson EB-535W, BenQ MW632ST, Optoma GT1080HDR, Epson EB-L1050U, Panasonic PT-VMZ60), eigene Typen aus dem Datenblatt (native Auflösung, Wurfverhältnis, Zoom, fester Offset oder Lens Shift), dazu allgemeine Voreinstellungen. Verzeichnung des Objektivs wird bei der Kalibrierung mit Kamera mitgerechnet, Reste gleicht die Feinkorrektur aus. |
| Kalibrierung | von Hand ab 4 Punktpaaren (6 gut verteilte sind ideal), danach auf Wunsch genauer mit Kamera und Testmustern, siehe unten. Mögliche Punkte (Ecken und Grate des Modells) werden im 3D-Modell angezeigt. Optional Standort des Projektors mit Toleranz vorgeben und Bildmodus des Projektors (Normal/16:9, Zoom, Nativ) einstellen. |
| Feinkorrektur | Gitter 2 bis 33 Stützpunkte je Richtung, optional Bézier-Anfasser, bis zu 200 freie Punkte je Projektor, Korrektur der Überlappungen und Tagesabgleich mit der Kamera |
| Masken | automatische Überblendung mit Vorrang für den näheren Projektor, Masken malen oder als Vieleck, Nachbar übernimmt ausgeblendete Stellen |
| Video | Playlist, Start/Pause mit Leertaste, *Schleife* bzw. *Liste wiederholen*, einzelne Videos der Playlist in Endlosschleife (Wiederholen-Symbol in der Liste, läuft bis ein anderes Video gewählt wird), Übergang zwischen Videos, Bildern und Mustern als Schnitt, ineinander oder über Schwarz mit wählbarer Blendzeit (auch beim Anklicken und beim Ton), Gesamthelligkeit, *Schwarz* für alle Projektoren (Mond-Symbol oben oder Taste 0, der Ton läuft weiter), Bildrate einstellbar (frei, 24, 25, 30, 50, 60), Anzeige der aktuellen Bildrate. Formate, die Chromium abspielt: H.264 und AAC in MP4/MOV, VP8, VP9 und AV1 in WebM/MKV. H.265/HEVC nur, wenn das System es in Hardware dekodiert. ProRes, HAP, DXV und Bildsequenzen werden nicht unterstützt. Beim *Schnitt* zwischen zwei Videos der Playlist kann ein Bild hängen bleiben. Während eines Übergangs werden zwei Videos zugleich dekodiert. Die mögliche Auflösung hängt von Decoder und Grafikkarte ab. In der Playlist steht je Video der Codec und eine Marke *HW* (Grafik dekodiert) oder *CPU* (Prozessor, kann ruckeln), Details im Tooltip. *Medien-Infos einblenden* zeigt über der 3D-Ansicht Codec, Auflösung, Bildrate, Datenrate und Dekodierung sowie je Ausgang Bildrate und verworfene Bilder. Empfohlen: H.264 oder HEVC, 8 Bit, 4:2:0, konstante 30 fps. |
| Standbilder | über 60 mitgelieferte Bilder, eigene als PNG, JPG, WebP, AVIF oder BMP, auf dem Modell mit höchstens 4096 Pixeln je Kante (größere werden verkleinert). Durchsichtige Stellen werden schwarz, animierte Bilder stehen still. |
| Muster | 12 generative Muster als Einträge der Playlist, mit Farben, Reglern, Dauer und Auflösung (1024, 2048 oder 4096 Pixel im Quadrat). Eigene Shader als ISF-Datei (.fs) oder Shadertoy-Code mit `mainImage`; Bilder und Ton als Eingang sowie mehrere Durchgänge werden nicht unterstützt. |
| Ton | Tonspur des Videos auf bis zu 32 Lautsprecher, bis zu 32 Kanäle je Video, automatische Zuordnung (Kanal 1 auf Lautsprecher 1 usw., Stereo abwechselnd L/R) oder frei wählbar, Gesamt- und Einzelpegel mit Pegelanzeige, Audiogerät, Sample-Rate und Puffergröße wählbar. Kein ASIO: unter Windows über WASAPI, unter macOS über Core Audio. |
| Raumeinmessung | Sweep über alle Lautsprecher an mehreren Messstellen, gleicht Laufzeit, Pegel und Klang (bis 8 Filter je Lautsprecher) für die ganze Liegefläche an, ein- und ausschaltbar. Mikrofon: Smartphone per QR-Code im selben WLAN oder Messmikrofon an einem Audio-Interface. |
| TouchDesigner | Export (JSON, Masken als PNG, GLSL-Shader, Python-Skript) und Live-Verbindung per OSC |
| Sprachen | Deutsch (Standard), Englisch |
| Systeme | macOS 11 oder neuer (Apple Silicon und Intel), Windows 10/11 64 Bit; Grafikkarte mit WebGL 2 |

Getestet in der echten Installation (November 2026): MacBook Pro mit M4 Pro, 8 × Epson EB-535W, zwei HDMI-Splitter bzw. Video-Wall-Controller LogiLink HD0054 (je 2 × 2). Kalibrieren und Abspielen haben dort funktioniert.

Bekannte Grenzen:

- Die Mac-App ist nicht von Apple signiert und beglaubigt, beim ersten Start ist ein Umweg nötig (siehe unten).
- Updates: unter Windows mit dem Installer noch nicht auf einem echten Rechner erprobt (macOS: automatischer Test bei GitHub). Die portable Windows-Version lädt Updates nur von Hand.
- Die Leistung mit 8 Projektoren an 2 × 4K (und erst recht mit 16) ist auf dem Zielrechner noch nicht gemessen. Die App zeigt die Bildrate je Ausgang an.
- *Maus springt mit* und der Wechsel zwischen Bildschirmen sind auf echter Hardware unter macOS und Windows noch nicht erprobt.
- Das Zusammenspiel mit TouchDesigner ist mit einem Nachbau der TD-Schnittstelle getestet, an einer echten Installation nur teilweise.
- Kamera-Kalibrierung und Raumeinmessung sind mit simulierten Kamerabildern bzw. Aufnahmen getestet, an der echten Installation noch nicht.
- Raumeinmessung mit dem Smartphone: Handy-Mikrofone sind unter etwa 100 Hz und über 10 kHz ungenau, korrigiert wird deshalb nur dazwischen. Das Handy fragt beim ersten Öffnen einmal nach dem selbst erstellten Zertifikat.
- Auch für flache Leinwände braucht es ein (einfaches) OBJ-Modell.
- Mehrere Rechner: ohne Genlock bis zu etwa ein Bild Versatz zwischen den Rechnern, Ton nur vom Hauptrechner. Mit zwei getrennten Rechnern im Netz noch nicht erprobt.

## Hintergrund

Projection Studio ist im Rahmen der Lehre entstanden. Anlass war eine Installation auf einer Gewölbedecke, die mit TouchDesigner bespielt wird:

- 8 × Epson EB-535W (Kurzdistanz), Projektion über Bodenspiegel, Bild im Projektor gespiegelt
- großer vertikaler Lens Offset, 4 Projektoren im Innenring um eine Mittelsäule, 4 im Außenring
- Zuspielung von einem Rechner über 2 × 4K, jeder Ausgang über einen Video-Wall-Controller (LogiLink HD0054) auf 4 Projektoren verteilt
- Wiedergabe von Videos ab 2K über alle Projektoren

Für die Lehre standen nur diese Projektoren zur Verfügung. Für eine Gewölbedecke sind sie eher ungünstig: Kurzdistanzobjektive mit starker Verzeichnung an den Rändern, ein Lens Offset, durch den das Bild vollständig auf einer Seite der Objektivachse liegt, und der Umweg über Spiegel am Boden. Die Spiegel sind nötig, weil die Geräte nicht gekippt werden dürfen: Laut [Bedienungsanleitung](https://download.epson.com.sg/manuals/EB-535W_User%20Guide.pdf) (Abschnitt *Installing the Projector*) ist der Projektor waagerecht und parallel zur Projektionsfläche aufzustellen, nicht auf der Seite zu betreiben, und die Montage an Wand oder Decke erfordert eine eigene Halterung. Ein schräg nach oben auf die Decke gerichteter Projektor ist nicht vorgesehen. Deshalb stehen die Projektoren waagerecht, und ein Spiegel lenkt das Bild nach oben. Mit Projektoren mit Lens Shift und passender Brennweite wäre vieles einfacher gewesen. Es musste also eine Lösung gefunden werden, die mit dem vorhandenen Material zurechtkommt.

Die Software ist nicht auf diesen Aufbau beschränkt. Jede Geometrie, die als OBJ vorliegt, lässt sich verwenden. Das Gewölbe liegt als Demo bei.

### Bestehende Werkzeuge

Für Projection Mapping gibt es eine Reihe etablierter Werkzeuge, unter anderem:

- camSchnappr und Stoner als Komponenten für TouchDesigner (Kamerakalibrierung aus Punktpaaren bzw. 2D-Verzerrung)
- Kantan Mapper in TouchDesigner für flächiges Mapping
- MadMapper, Resolume Arena, HeavyM und Millumin für Mapping und Wiedergabe, überwiegend auf Flächen und einfacher Geometrie
- Medienserver wie disguise, Pixera und Watchout, die 3D-Kalibrierung, Überblendung und Wiedergabe für große Produktionen abdecken
- Kamerabasierte Autokalibrierung, etwa von VIOSO oder scalable display technologies

### Warum ein eigenes Werkzeug

Für den Aufbau oben passte keine dieser Lösungen gut. Mit camSchnappr war die Kalibrierung zeitaufwendig und schwer reproduzierbar. Die markanten Punkte im Gewölbe liegen eng beieinander, und ohne Annahmen über die Optik wurde die Lösung bei solchen Punkten instabil. Eine unabhängige Ansicht, an der sich das Ergebnis beurteilen lässt, gab es nicht. MadMapper kam mit Spiegel, Lens Offset und Gewölbe nicht zu einem brauchbaren Ergebnis. Medienserver und kamerabasierte Systeme können das, sind aber an eigene Hardware und Lizenzen gebunden und für eine Lehrinstallation mit TouchDesigner nicht angemessen.

Daraus ergaben sich die Anforderungen an dieses Werkzeug:

- eine Kalibrierung, die auch mit wenigen, ungünstig liegenden Punkten stabil bleibt, weil Objektiv, Lens Offset und ungefähre Position als Vorwissen einfließen
- direkte Rückmeldung in einer 3D-Ansicht und auf den Projektoren, damit nachvollziehbar ist, was die Lösung tut
- Überblendung, Feinkorrektur und Testbilder an einem Ort, ohne zusätzliche Komponenten
- eine Übergabe an TouchDesigner, die sich in bestehende Netzwerke einfügt
- eine eigene Wiedergabe, damit die Installation auch ohne TouchDesigner bespielt werden kann
- lauffähig auf einem normalen Rechner unter macOS und Windows, verständlich auch für Studierende ohne Vorerfahrung

## Mit KI entwickelt

Projection Studio ist mit künstlicher Intelligenz entstanden. Programmcode, Tests und Dokumentation hat [Claude Code](https://claude.com/claude-code) geschrieben, ein KI-Programmierwerkzeug von Anthropic. Von mir kommen die Idee, die Anforderungen aus der Lehre, die Vorgaben zur technischen Umsetzung und die Gestaltung der Bedienung. Ich habe beschrieben, was das Werkzeug können soll und wie es umgesetzt werden soll, Zwischenstände ausprobiert, Projektoren am realen Aufbau damit kalibriert und Änderungen angefordert.

Jede Änderung läuft durch dieselben automatischen Tests (siehe [Entwickeln](#entwickeln)), auf macOS, Windows und Linux, und neue Stände werden am echten Aufbau unter einer gewölbten Decke ausprobiert. Änderungen der KI sind in der Versionsgeschichte als Co-Autor gekennzeichnet. Wer einen Fehler findet, schreibt am besten ein [Issue](https://github.com/BenjaminJMueller/projection-studio/issues).

## Entwickeln

Mit Node.js 22:

```sh
npm install
npm start          # App starten
npm test           # Unit-Tests: Solver, Export, TD-Skript, OSC, Wiedergabe, Feinkorrektur
npm run test:e2e   # einmal komplett durch die App klicken, Screenshots landen in test-output/
npm run dist       # Installer für das eigene System bauen
```

Auf Linux ohne Bildschirm läuft der E2E-Test mit `xvfb-run -a npm run test:e2e`. Er besteht aus `test/e2e/smoke.mjs` (Klickpfad) und `test/e2e/camera.mjs` (Kamera-Kalibrierung mit simulierter Kamera, Teile `einzeln`, `gesamt` und `tag`), die sich auch einzeln starten lassen. `node test/e2e/ui.mjs` prüft die Bedienung: Schutz vor Fehlbedienung, Rückgängig, Tastatur und abgeschnittene Texte in beiden Sprachen, `node test/e2e/fade.mjs` Übergänge, Helligkeit und *Schwarz* am Ausgang. In der CI laufen Unit-Tests und die E2E-Teile gleichzeitig auf getrennten Rechnern.

Die wichtigsten Ordner:

```
src/main/       Hauptprozess: Fenster, Bildschirme, Dateien, OSC, Updates
src/renderer/   Oberfläche, 3D-Ansicht, Vorschau, Überblendung, Solver im Worker
src/output/     Vollbildfenster je Ausgang (Szene, Feinkorrektur und Maske auf der GPU)
src/core/       Solver, Export, OSC
src/shared/     Projektformat, Masken, Wiedergabe, Verzerrungsgitter, Übersetzung
examples/       Demo-Gewölbe
docs/           Technik im Detail, Bildschirmfotos
td/             Skripte für TouchDesigner
test/           Tests und Testvideo
```

## Lizenz

[PolyForm Noncommercial 1.0.0](LICENSE): Nutzen, Verändern und Weitergeben ist für nicht-kommerzielle Zwecke erlaubt, z. B. in Lehre, Forschung, privat oder durch gemeinnützige Einrichtungen und Behörden. Kommerzielle Nutzung nur nach Absprache. three.js steht unter MIT-Lizenz.

© 2026 Prof. Dr.-Ing. Benjamin Müller
