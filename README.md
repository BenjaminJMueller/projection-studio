# Projection Studio

Deutsch · [English](README.en.md)

Projection Studio ist ein Werkzeug für 3D-Projection-Mapping auf macOS und Windows. Es bestimmt die Lage und die Optik jedes Projektors anhand weniger Punktkorrespondenzen zwischen einem 3D-Modell (OBJ) und dem realen Projektionsbild. Darauf aufbauend berechnet es Überblendmasken mit Helligkeitsausgleich, erlaubt eine Feinkorrektur über Gitter und frei gesetzte Punkte und gibt das Ergebnis entweder direkt aus oder übergibt es an TouchDesigner.

![Kalibrieren](docs/screenshots/02-kalibriert.png)

> Beta: Projection Studio ist [mit KI entwickelt](#mit-ki-entwickelt), an einem konkreten Aufbau entstanden und dort erprobt, auf anderen Systemen aber noch wenig. Fehler und Lücken sind wahrscheinlich, siehe [Funktionsumfang und Grenzen](#funktionsumfang-und-grenzen). Wenn es trotzdem jemandem bei einem eigenen Projekt weiterhilft, freue ich mich.

Herunterladen: [macOS (.dmg, auf der Seite der neuesten Version)](https://github.com/BenjaminJMueller/projection-studio/releases/latest) · [Windows, Installer (.exe)](https://github.com/BenjaminJMueller/projection-studio/releases/latest/download/Projection-Studio-Setup.exe) · [Windows, ohne Installation (.exe)](https://github.com/BenjaminJMueller/projection-studio/releases/latest/download/Projection-Studio-Portable.exe) · [Hinweise zur Installation](#installation)

## Hintergrund

Projection Studio ist im Rahmen der Lehre entstanden. Anlass war eine Installation auf einer Gewölbedecke, die mit TouchDesigner bespielt wird:

- 8 × Epson EB-535W (Kurzdistanz), Projektion über Bodenspiegel, Bild im Projektor gespiegelt
- großer vertikaler Lens Offset, 4 Projektoren im Innenring um eine Mittelsäule, 4 im Außenring
- Zuspielung von einem Rechner über 2 × 4K, jeder Ausgang über einen Video-Wall-Controller (LogiLink HD0054) auf 4 Projektoren verteilt
- Wiedergabe von Videos ab 2K über alle Projektoren

Für die Lehre standen nur diese Projektoren zur Verfügung. Für eine Gewölbedecke sind sie eher ungünstig: Kurzdistanzobjektive mit starker Verzeichnung an den Rändern, ein Lens Offset, durch den das Bild vollständig auf einer Seite der Objektivachse liegt, und der Umweg über Spiegel am Boden. Die Spiegel sind nötig, weil die Geräte nicht gekippt werden dürfen: Laut [Bedienungsanleitung](https://download.epson.com.sg/manuals/EB-535W_User%20Guide.pdf) (Abschnitt *Installing the Projector*) ist der Projektor waagerecht und parallel zur Projektionsfläche aufzustellen, nicht auf der Seite zu betreiben, und die Montage an Wand oder Decke erfordert eine eigene Halterung. Ein schräg nach oben auf die Decke gerichteter Projektor ist nicht vorgesehen. Deshalb stehen die Projektoren waagerecht, und ein Spiegel lenkt das Bild nach oben. Mit Projektoren mit Lens Shift und passender Brennweite wäre vieles einfacher gewesen. Es musste also eine Lösung gefunden werden, die mit dem vorhandenen Material zurechtkommt.

Die Software ist nicht auf diesen Aufbau beschränkt. Jede Geometrie, die als OBJ vorliegt, lässt sich verwenden. Das Gewölbe liegt als Demo bei.

## Bestehende Werkzeuge

Für Projection Mapping gibt es eine Reihe etablierter Werkzeuge, unter anderem:

- camSchnappr und Stoner als Komponenten für TouchDesigner (Kamerakalibrierung aus Punktpaaren bzw. 2D-Verzerrung)
- Kantan Mapper in TouchDesigner für flächiges Mapping
- MadMapper, Resolume Arena, HeavyM und Millumin für Mapping und Wiedergabe, überwiegend auf Flächen und einfacher Geometrie
- Medienserver wie disguise, Pixera und Watchout, die 3D-Kalibrierung, Überblendung und Wiedergabe für große Produktionen abdecken
- Kamerabasierte Autokalibrierung, etwa von VIOSO oder scalable display technologies

## Warum ein eigenes Werkzeug

Für den Aufbau oben passte keine dieser Lösungen gut. Mit camSchnappr war die Kalibrierung zeitaufwendig und schwer reproduzierbar. Die markanten Punkte im Gewölbe liegen eng beieinander, und ohne Annahmen über die Optik wurde die Lösung bei solchen Punkten instabil. Eine unabhängige Ansicht, an der sich das Ergebnis beurteilen lässt, gab es nicht. MadMapper kam mit Spiegel, Lens Offset und Gewölbe nicht zu einem brauchbaren Ergebnis. Medienserver und kamerabasierte Systeme können das, sind aber an eigene Hardware und Lizenzen gebunden und für eine Lehrinstallation mit TouchDesigner nicht angemessen.

Daraus ergaben sich die Anforderungen an dieses Werkzeug:

- eine Kalibrierung, die auch mit wenigen, ungünstig liegenden Punkten stabil bleibt, weil Objektiv, Lens Offset und ungefähre Position als Vorwissen einfließen
- direkte Rückmeldung in einer 3D-Ansicht und auf den Projektoren, damit nachvollziehbar ist, was die Lösung tut
- Überblendung, Feinkorrektur und Testbilder an einem Ort, ohne zusätzliche Komponenten
- eine Übergabe an TouchDesigner, die sich in bestehende Netzwerke einfügt
- eine eigene Wiedergabe, damit die Installation auch ohne TouchDesigner bespielt werden kann
- lauffähig auf einem normalen Rechner unter macOS und Windows, verständlich auch für Studierende ohne Vorerfahrung

## Technischer Ansatz

### Kalibrierung

Jeder Projektor wird als Lochkamera mit 9 Parametern modelliert (Rotation, Position, Brennweite, Bildhauptpunkt). Die Lösung ist eine MAP-Schätzung: Reprojektionsfehler in Pixeln plus gewichtete Abweichungen von den Objektiv- und Positionsannahmen, minimiert mit Levenberg-Marquardt aus mehreren Startlagen. Gespiegelte Projektion wird berücksichtigt. Der Solver läuft in einem Web Worker, die Oberfläche bleibt dabei bedienbar. Als Gütemaß dienen RMS-Fehler (Passung), die Unsicherheit der Position und die Verteilung der Punkte im Bild. Der RMS misst nur, wie gut die Lösung die Punkte trifft, an denen sie angepasst wurde, und bleibt mit wenigen Punkten oder mit Kamera-Punkten auch dann klein, wenn das Bild im Raum daneben liegt. Deshalb zeigt die App vorn den *Kontrollfehler*: für jeden Punkt von Hand die Abweichung, die die Lösung ohne diesen Punkt an seiner Stelle hätte (Leave-one-out über den Hebel, ohne neu zu lösen).

### Überblendung

Für jeden Projektor wird auf der GPU berechnet, welche anderen Projektoren dieselbe Oberfläche treffen. Der Anteil jedes Projektors folgt der Bestrahlungsstärke E ∝ cos(Einfallswinkel) / (Abstand² · cos³(Achsenwinkel)), weich ausgeblendet zu den Bildrändern und mit einstellbarem Gamma. Standardmäßig hat in einer Überlappung der nähere Projektor Vorrang: Das Gewicht der anderen fällt mit ihrem Mehrabstand exponentiell ab, gemischt wird nur, wo beide etwa gleich weit entfernt sind. Flächen jenseits eines Grenzwinkels können ausgeschlossen werden. Eigene Masken gehen als Gewicht in dieselbe Rechnung ein (alle Projektoren in einer gemeinsamen Textur), so übernehmen andere Projektoren ausgeblendete Stellen.

### Feinkorrektur

Bis zu drei Ebenen pro Projektor. Ein Gitter mit 2 × 2 bis 33 × 33 Stützpunkten, Spalten und Zeilen getrennt wählbar, bikubisch nach Hermite interpoliert. Ohne weitere Eingriffe entspricht das Catmull-Rom, optional lassen sich an jedem Gitterpunkt Bézier-Anfasser ziehen, die den Verlauf der Linien biegen. Dazu kommen frei gesetzte Punkte an beliebiger Stelle. Jeder wirkt mit einem Wendland-Kern begrenzter Reichweite, und die Gewichte werden so gelöst, dass jeder Punkt sein Ziel exakt trifft. Ein neu gesetzter Punkt hält das Bild an seiner Stelle fest, bis er gezogen wird. Faltet sich das Bild durch zu starke Korrekturen, weist die App darauf hin.

Dazu kommt als dritte Ebene die Korrektur der Überlappungen (*Feinkorrektur* → *Überlappungen* → *Nachmessen …*). Wo sich zwei Projektoren überlappen, fällt jeder Rest-Fehler doppelt auf. Die Kamera misst an jedem Standort alle Projektoren, die sie sieht. Ihre Lage folgt aus den vorhandenen Lösungen, und jeder Kamerapixel trifft das Modell an einer Stelle, die für alle Projektoren dieselbe ist. Der Unterschied zwischen dem Pixel, der diese Stelle wirklich trifft, und dem, an dem die Lösung den Inhalt zeigt, wird als glattes Versatzfeld angepasst (Stützstellen alle 40 Projektorpixel, bilinear), nur in den Überlappungen und über etwa 90 px weich auslaufend. Gitter und freie Punkte bleiben davon getrennt, die Korrektur lässt sich je Projektor aus- und einschalten oder entfernen, und eine spätere Messung ersetzt sie nur dort, wo die Kamera neu gemessen hat. Das Prüfbild *Überlappung zeigen* lässt jeden Projektor ein feines Raster in seiner Farbe zeigen, ohne Überblendung: Wo die Bilder passen, decken sich die Linien. In der Simulation (Innenring, vier Projektoren mit je bis zu 5 px Abweichung vom Lochkamera-Modell) sank der Versatz in den Überlappungen von 3,7 auf 1,1 px; Stellen, die die Kamera nicht sieht, bleiben unverändert.

Für die Ausgabe wird die Abbildung umgekehrt: zu jedem Ausgabepixel die Quellposition, per Newton-Verfahren. In der App geschieht das in einem Hintergrund-Thread als Tabelle (während des Ziehens grob, danach mit 480 × 270 Stützstellen, Fehler unter 0,2 px), die die GPU linear interpoliert. Der Aufwand pro Bild hängt damit nicht von der Zahl der Punkte ab. Für TouchDesigner entsteht ein GLSL-Shader mit denselben Werten als Konstanten, der die Umkehrung direkt rechnet. Er stimmt mit der App auf etwa 0,001 px überein.

### Ausgabe und Wiedergabe

Pro Ausgang ein Vollbildfenster. Jeder Projektor wird in ein eigenes Renderziel mit Multisampling gerendert und anschließend in einem Durchgang mit Feinkorrektur und Maske in sein Bildviertel gesetzt. Videos werden auf das Modell gelegt (Draufsicht oder Modell-UV) und lassen sich in 90°-Schritten drehen. Alle Fenster folgen einer gemeinsamen Uhr und gleichen kleine Abweichungen über die Abspielgeschwindigkeit aus, größere durch Springen.

## Ausgänge und Video-Wall-Controller

Die App unterstützt Video-Wall-Controller (auch Video-Wall-Prozessor genannt), die ein 4K-Signal in 2 × 2 Full-HD-Signale aufteilen. Im Gewölbe ist das ein LogiLink HD0054 je Ausgang. Vergleichbare Geräte gibt es unter anderem von Matrox (QuadHead2Go für 2 × 2 oder 4 nebeneinander, TripleHead2Go für 3 nebeneinander), Datapath, StarTech und Lindy.

Gründe für diesen Weg:

- Mehr Projektoren an einem Rechner: Übliche Grafikkarten haben vier Ausgänge, oft weniger. Mit zwei Controllern laufen acht Projektoren an zwei Ausgängen.
- Gleicher Bildzeitpunkt: Die vier Projektoren an einem Controller bekommen ihre Bilder aus einem gemeinsamen 4K-Bild.
- Einfache Software-Seite: Für das Betriebssystem ist jeder Controller ein einzelner 4K-Bildschirm. Die App öffnet darauf ein Vollbildfenster und setzt die vier Projektorbilder in die Viertel.

Unter *Einrichten* wird je Ausgang der Modus des Controllers gewählt: *2 × 2*, *2 nebeneinander*, *2 übereinander*, *3 nebeneinander*, *4 nebeneinander* oder *4 übereinander*, bzw. *1 Projektor*, wenn ein Projektor direkt angeschlossen ist. Die Schnellwahl *Direkt, je Ausgang einer* legt bis zu vier HDMI-Ausgänge mit je einem Projektor an, *Über Controller* je Ausgang vier. Die Projektoren des Ausgangs werden dann der Reihe nach auf die Felder verteilt. Passt die Auflösung des Bildschirms nicht zum Modus, steht ein Hinweis daneben. Am Controller selbst sollte der reine Modus ohne Rahmenausgleich (Bezel Correction) eingestellt sein. Überlappung und Überblendung übernimmt die App.

Die Bildschirme werden über eine Auswahl zugewiesen. Die Ausgänge öffnen sich randlos im Vollbild auf dem gewählten Bildschirm, unter macOS und Windows. Die Zuordnung bleibt auch nach Abstecken oder Auflösungswechsel erhalten. Meldet sich ein Bildschirm ständig neu an (am MacBook Pro mit M4 Pro bei 4K mit 60 Hz über den LogiLink HD0054 beobachtet), hält die App die Ausgabe auf ihm an und zeigt einen Hinweis, statt das Vollbild immer wieder neu zu setzen. Abhilfe: Bildwiederholrate des Bildschirms auf 30 Hz stellen (macOS: Systemeinstellungen → Bildschirme), dann *Erneut versuchen*.

Zum Kalibrieren gibt es zusätzlich einen optionalen Testausgang. Er zeigt immer den gerade gewählten Projektor im ganzen Bild, praktisch, wenn man reihum je einen Projektor zum Einrichten anschließt. Ein fest angeschlossener Projektor bekommt dagegen einen normalen HDMI-Ausgang mit *1 Projektor*. Mit *Maus springt mit* landet der Mauszeiger automatisch im richtigen Feld, siehe [Kalibrieren](#2-kalibrieren).

## Arbeitsablauf

Die App führt in vier Schritten durch die Arbeit, oben in der Mitte umschaltbar. Links steht die Liste der Projektoren, in der Mitte die 3D-Ansicht, rechts das Projektorbild und die Einstellungen des jeweiligen Schritts. Erklärungen zu einzelnen Einstellungen stehen hinter den Info-Symbolen (i).

### 1. Einrichten

3D-Modell laden (OBJ, Einheit Meter), dann für jeden Projektor Typ, Montage, Auflösung des Signals, Ausgang und Feld festlegen. Für Projektoren aus der eingebauten Liste sind Wurfverhältnis und Lage der Objektivachse aus dem Datenblatt hinterlegt, eigene Typen lassen sich aus den Datenblattwerten anlegen.

Unter *Bildschirme* bekommt jeder HDMI-Ausgang einen Bildschirm und eine Aufteilung, etwa *2 × 2* für einen Video-Wall-Controller. Die Felder jedes Ausgangs sind als kleines Raster dargestellt. Zum Zuordnen links einen Projektor wählen und auf sein Feld klicken. Liegt dort schon ein Projektor, tauschen die beiden den Platz, danach ist automatisch der nächste Projektor gewählt. Acht Projektoren sind so mit acht Klicks zugeordnet. Welcher Projektor welches Bild zeigt, lässt sich mit dem Testbild *Nummer* unter *Ausgabe* direkt an der Decke ablesen.

Um einen Projektor kurz dunkel zu schalten, etwa während ein anderer getestet oder kalibriert wird, links in der Liste auf das Bildschirm-Symbol neben dem Projektor klicken (oder Taste *B* für den gewählten). ⌥-Klick bzw. Alt-Klick (*⇧B*) zeigt nur diesen Projektor, ein zweiter schaltet alle wieder an. Das gilt nur bis zum Beenden und ändert weder Kalibrierung noch Überblendung.

Bekommt ein Projektor ein Signal, das nicht zu seinem Panel passt (z. B. 1920 × 1080 an einem Panel mit 1280 × 800), erscheint die Einstellung *Bildmodus*. Sie muss dem Menü des Projektors (Seitenverhältnis) entsprechen: *Normal / 16:9* zeigt das ganze Signal mit Rand, *Zoom* füllt das Panel und schneidet seitlich ab, *Nativ* zeigt die Pixel 1:1 und schneidet rundum ab. Kalibrierung, 3D-Ansicht, Vorschau und Überblendung rechnen mit dem tatsächlich sichtbaren Ausschnitt. Ein gestrecktes Bild (*Voll*) wird nicht unterstützt, weil die Pixel dann nicht mehr quadratisch sind.

Unter *Planung* lassen sich Position (X, Y, Z in Metern), Richtung, Neigung, Drehung und Wurfverhältnis eines Projektors von Hand vorgeben, bevor er aufgebaut oder kalibriert ist. Das 3D-Modell zeigt dann seine Bildfläche und die Überschneidungen mit den anderen Projektoren, der Umriss ist gestrichelt. *Übernehmen von* nimmt die Werte eines anderen Projektors als Start, *Um Modellmitte drehen* dreht sie um 90°, praktisch bei Projektoren rings um eine Säule. Die Planung steht getrennt von der Kalibrierung: Sobald ein Projektor kalibriert ist, gilt im Modell die Kalibrierung, die Planung bleibt nur als blasser Umriss zum Vergleich. Kalibrierung, Überblendung, Ausgänge und Export ändert sie nicht. *Als Standort vorgeben* übernimmt die geplante Position als ungefähren Standort für die Kalibrierung. Bei einem Spiegel zählt wie beim Standort das Spiegelbild des Objektivs.

### 2. Kalibrieren

Für jeden Projektor werden Punkte gesetzt, die im Modell und im Raum dieselbe Stelle zeigen. Die möglichen Punkte, also Ecken und Grate des Modells, an denen ein Klick einrastet, sind in der 3D-Ansicht als kleine weiße Punkte zu sehen. Mit gedrückter Alt-Taste lässt sich auch eine freie Stelle wählen.

Ablauf für einen Punkt: Im Modell auf eine Ecke klicken. Ist *Maus springt mit* eingeschaltet (Maus-Symbol oben rechts in der 3D-Ansicht oder Schalter rechts), springt der Mauszeiger danach auf die Stelle des neuen Punkts am richtigen Projektor, auch durch einen Video-Wall-Controller hindurch. Das gilt auch beim Klick auf einen vorhandenen Punkt in der 3D-Ansicht; ein Klick in der Punktliste rechts wählt den Punkt nur aus, die Maus bleibt stehen. Dort das Fadenkreuz auf dieselbe Ecke im Raum ziehen, fein mit den Pfeiltasten (1 px, mit ⇧ 10 px, mit Alt 0,25 px). Alternativ lässt sich der Punkt auch in der Vorschau rechts verschieben.

Ab vier Punkten gibt es eine erste Lösung, sechs gut über das Bild verteilte Punkte sind ideal. Die Projektion erscheint dann farbig auf dem Modell und am Projektor als Kantenbild, an dem sich das Ergebnis direkt prüfen lässt. Punkte, die nicht passen, sind rot oder orange markiert. Blau gestrichelte Kreise schlagen Stellen für weitere Punkte vor.

Unter *Standort* lässt sich vorgeben, wo der Projektor ungefähr steht, mit einer Toleranz von 10 cm bis 2 m. Lösungen weiter als die dreifache Toleranz davon entfernt werden verworfen, unsinnige Positionen tauchen dann nicht mehr auf. Am einfachsten nach einer guten Kalibrierung *Übernehmen* wählen und die Toleranz klein stellen. Bei einem Spiegel zählt das Spiegelbild des Objektivs, also die Stelle hinter dem Spiegel. Die 3D-Ansicht zeigt den Bereich als Kugel. Die Position lässt sich mit den Pfeilen rechts neben den Feldern oder mit ↑/↓ fein verstellen: 1 cm je Schritt, mit ⇧ 10 cm, mit Alt 1 mm.

Danach kann eine Webcam den Projektor mit Testmustern genau vermessen, ausgehend von 4 Punkten von Hand (siehe [Kalibrierung mit Kamera](#kalibrierung-mit-kamera)). Restfehler, etwa durch Verzeichnung des Objektivs, gleicht der Reiter *Feinkorrektur* mit einem Gitter und frei gesetzten Punkten aus.

### 3. Überblenden

Aus allen kalibrierten Projektoren entstehen Masken: weiche Übergänge, wo sich Bilder überlappen, gleichmäßige Helligkeit über die ganze Fläche und ausgeblendete Flächen, die zu steil stehen oder nur im Streiflicht getroffen werden. Breite der Übergänge, Gamma, Grenzwinkel und Stärke des Helligkeitsausgleichs sind einstellbar und wirken sofort, in der Vorschau wie an den Projektoren: Die Masken entstehen in jedem Ausgabefenster direkt auf der GPU, ein eigener Rechenschritt ist nicht nötig. Die 3D-Ansicht zeigt dabei, wie sich die Projektoren die Fläche teilen: Mischfarben nach Anteil, Überblendzonen schraffiert, die Mitte jeder Überblendung als helle Linie. Die Breite bezieht sich auf das sichtbare Bild, gilt also bei *Zoom* und *Nativ* genauso wie bei *Normal*. *Überlappung* legt fest, wer eine doppelt getroffene Fläche bespielt: *Näherer Projektor* (Standard, schärfer und heller, keine Doppelkanten) oder *Mischen* (beide teilen sich die ganze Überlappung). Masken werden im großen Projektorbild gemalt: *Ausblenden* ist der Pinsel, *Zurückholen* der Radierer (Alt kehrt um), dazu Pinselgröße, Stärke und weiche Kante. Was ein Projektor nicht zeigen soll, übernimmt ein anderer, der die Stelle erreicht, in voller Helligkeit. Für gerade Kanten gibt es weiterhin Vieleck-Masken.

**Schwarzwert-Ausgleich.** Ein Projektor gibt auch bei Schwarz etwas Licht ab. Wo sich Bilder überlappen, addiert sich dieses Restlicht, und in dunklen Bildern sieht man die Überlappungen als Rechtecke. *Schwarz ausgleichen* (Überblenden → Schwarzwert, Standard aus) hebt Schwarz neben den Überlappungen leicht an: Am Bildrand eines Nachbarn läuft dessen Restlicht rechnerisch weich aus, die harte Kante wird zum Verlauf (*Übergang*). *Angleichen* hebt zusätzlich alles bis zu einem Anteil der hellsten Überlappung an; bei 100 % ist Schwarz überall dasselbe Grau, auch Schatten von Bögen verschwinden (ein Projektor hebt höchstens um das Vierfache seines eigenen Restlichts an). Das kostet Kontrast im Dunkeln, helle Bilder bleiben gleich. *Schwarzwert* ist das Restlicht eines Projektors als Anteil seines Weiß und wird nach Augenmaß eingestellt: im abgedunkelten Raum das Testbild *Schwarz* ausgeben und den Regler erhöhen, bis die Kanten verschwinden. *Fläche* legt fest, wie weit das Restlicht über das Bild hinausreicht: *Auto* erkennt es aus der Kalibrierung (Balken im Bildmodus Normal, digitaler Zoom, bei dem das Bild kleiner ist als das leuchtende Panel), sonst von Hand als Breite relativ zum Bild. Der Ausgleich wirkt bei der Wiedergabe und im Testbild Schwarz, wird je Projektor einmal auf der GPU berechnet (nur bei Änderung) und kostet pro Bild eine Texturabfrage. Projektdateien ohne die Einstellung bleiben unverändert. Im Export für TouchDesigner ist er noch nicht enthalten.

### 4. Ausgabe

Die Ausgänge öffnen sich als randlose Vollbildfenster auf den zugewiesenen Bildschirmen. Testbilder (Kanten, Raster, Weiß, Nummer) helfen beim Prüfen. *Wände ausblenden* lässt alle senkrechten Flächen des Modells (Wände, Seiten der Bögen) schwarz, in jedem Testbild und im Video, auch ohne Masken. So bekommt nur die Decke Bild. Videos laufen als Playlist über alle Projektoren, wahlweise von oben auf den Grundriss gelegt (Draufsicht) oder über die Texturkoordinaten des Modells. Steht das Video falsch herum, lässt es sich unter *Drehen* in 90°-Schritten drehen. Der Ton geht auf bis zu 32 Lautsprecher, eine Raumeinmessung gleicht Laufzeit, Pegel und Klang an. Für TouchDesigner gibt es einen Export und eine Live-Verbindung (siehe [TouchDesigner](#touchdesigner)).

<p>
  <img src="docs/screenshots/04-blending.png" width="49%" alt="Überblenden">
  <img src="docs/screenshots/09-feinkorrektur.png" width="49%" alt="Feinkorrektur">
</p>

Projekte werden automatisch gesichert, alle Schritte lassen sich rückgängig machen. Eine Einführung erklärt beim ersten Start die Schritte und bietet an, mit der Demo zu beginnen. Sie lässt sich jederzeit über *Hilfe* (?) wieder öffnen und oben rechts schließen. Die Oberfläche ist auf Deutsch, Englisch lässt sich im Menü *Ansicht → Sprache* oder unter *Hilfe* umstellen.

## Mehrere Rechner

Reichen die Ausgänge eines Rechners nicht, übernehmen weitere Rechner im selben Netz einzelne Ausgänge.

1. Auf allen Rechnern die App starten. Unter *Einrichten → Mehrere Rechner* am Bedienplatz *Hauptrechner* wählen, an den anderen *Ausgaberechner*.
2. Ausgaberechner finden den Hauptrechner von selbst (bei genau einem im Netz). Sonst die Adresse von Hand eingeben. Die Wahl bleibt nach einem Neustart erhalten, ein Ausgaberechner verbindet sich dann wieder selbst.
3. Am Hauptrechner unter *Bildschirme* je Ausgang den Rechner und dessen Bildschirm wählen.

Projekt, Masken und jede Änderung gehen live an die Ausgaberechner. Modell und Videos werden einmal kopiert (Zwischenspeicher im Benutzerordner der App), bis dahin werden Videos über das Netz gestreamt. Die Wiedergabe läuft über eine gemeinsame Uhr: Jeder Ausgaberechner misst laufend den Versatz seiner Uhr zum Hauptrechner (wie NTP) und gleicht seine Videos darauf ab.

### Präzise Synchronisierung

Unter Ausgabe → Wiedergabe, standardmäßig aus. Jeder Ausgang misst bei jedem Videobild, wann es tatsächlich auf dem Bildschirm erscheint, und regelt danach nach, statt nur zu schätzen. Kostet ein paar Rechenschritte pro Bild. Ist sie an, lässt sich je HDMI-Ausgang eine Verzögerung in ms einstellen, um feste Unterschiede auszugleichen (z. B. ein Beamer mit längerer Bildverarbeitung). Einstellen: Kanten-Muster anzeigen, schnelle Bewegung abspielen und die Verzögerung ändern, bis die Kante ruhig steht. Gemessen in der Test-VM (`test/e2e/sync-measure.mjs`): der Versatz zur Uhr schwankt ohne zwischen etwa 7 und 24 ms, mit bleibt er auf etwa 2 ms gleich; auf echter Hardware noch nicht gemessen.

Grenzen: Ohne Hardware-Genlock liegen die Rechner bis zu etwa ein Bild auseinander, an Überblendkanten mit schneller Bewegung kann man das sehen. Ton kommt nur vom Hauptrechner. Kabel-LAN wird empfohlen. Die App nutzt TCP 47810, UDP 47811 und TCP 47812 und nimmt nur Verbindungen aus dem lokalen Netz an, ohne Passwort. Beim ersten Start fragt macOS auf jedem Rechner, ob die App Geräte im lokalen Netzwerk finden darf: *Erlauben* wählen (später unter Systemeinstellungen → Datenschutz & Sicherheit → Lokales Netzwerk). Ist die macOS-Firewall an, zeigt der Hauptrechner einen Knopf *Freigeben …*. Unter Windows fragt die Firewall beim ersten Start. Nach einem Update der App kann macOS erneut fragen, weil die App nicht von Apple beglaubigt ist. Getestet unter Linux und auf einem macOS-26-Rechner bei GitHub (zwei App-Instanzen über die LAN-Adresse, Firewall an), noch nicht mit zwei getrennten Rechnern.

## Licht per DMX

Unter *Ausgabe → Licht* steuert die App Leuchten passend zum Video. Jede Leuchte nimmt ihre Farbe aus einem Bereich des Bilds (so wie es auf dem Modell liegt, also mit Drehung und Draufsicht). Pixel-Leuchten wie die Ape Labs Tube PIX lesen eine Linie, entlang der ihre Pixel verteilt sind. Gesendet wird per Art-Net oder sACN.

Aufbau, z. B.: Rechner → Netzwerkkabel → ENTTEC ODE Mk3 → DMX-Kabel (5-polig auf 3-polig) → Ape Labs Connect → Funk → Leuchten. Ein grandMA3 und der dmxKey werden nicht gebraucht (der dmxKey gibt nur zusammen mit grandMA3 onPC DMX aus).

1. Im ODE (Weboberfläche) den Port auf Ausgang stellen, Protokoll Art-Net oder sACN und das Universum wählen. In der App unter *Licht → DMX-Netzwerk* dasselbe einstellen und als Ziel die IP-Adresse des ODE eintragen (leer = an alle Geräte im Netz).
2. Im Connect Gruppe, DMX-Modus und Startadresse so einstellen wie in der App. Die Typen in der App entsprechen den Modi von Ape Labs: *7 Kanäle* (Rot, Grün, Blau, Warmweiß, Dimmer, Strobe, Musik), *4 Kanäle*, *8 Kanäle (16 bit)* sowie Tube PIX mit 8, 16 oder 32 Pixeln (je Pixel Rot, Grün, Blau, Warmweiß). 6 Tube PIX mit 16 Pixeln und 12 Leuchten mit 7 Kanälen belegen 468 von 512 Kanälen, passen also in ein Universum.
3. *Einrichten …* öffnet das Videobild. Unten Typ, Anzahl, Anordnung (rund um die Mitte, am Rand entlang) und Gruppe wählen, *Hinzufügen*. Adressen werden fortlaufend vergeben. Dann Leuchte wählen und im Bild ziehen: Rechteck für einfache Leuchten, Linie für Tubes (der Punkt markiert Pixel 1).
4. *Licht ausgeben* einschalten. Mit den Testfarben (Weiß, Rot, Grün, Blau) lassen sich die Adressen prüfen. Gesamthelligkeit, je Gruppe und je Leuchte dimmbar.

Sättigung hebt die Farben an (Mittelwerte großer Bereiche wirken sonst grau), Trägheit glättet schnelle Wechsel, *Helligkeit aus dem Bild* aus nimmt nur den Farbton aus dem Video. Bei Typen mit Weißkanal geht der gemeinsame Anteil von Rot, Grün und Blau auf Weiß. Kosten: solange gesendet wird, spielt das Hauptfenster das Video zusätzlich unsichtbar ab und misst 30 × pro Sekunde ein 160 Pixel breites Bild. Gesendet wird nur bei Änderung, sonst einmal pro Sekunde. Bisher nur mit simuliertem Interface getestet, noch nicht mit ODE und Connect.

## Funktionsumfang und Grenzen

| | |
|---|---|
| Projektdatei | *.psproj* (Inhalt JSON), Doppelklick öffnet sie in der App (macOS und Windows-Installer). Ältere *.json*-Projekte lassen sich weiter öffnen und werden beim Speichern als *.psproj* daneben abgelegt. |
| Projektoren | bis zu 16 pro Projekt, einzeln abschaltbar, frei benennbare Gruppen (z. B. Innenring, Außenring) |
| Ausgänge | bis zu 4 HDMI-Ausgänge (A bis D), je mit einem direkt angeschlossenen Projektor oder einem Video-Wall-Controller, dazu 1 optionaler Testausgang. Ausgänge können auf weiteren Rechnern im Netz liegen. |
| Controller-Modi | *1 Projektor*, *2 × 2*, *2 nebeneinander*, *2 übereinander*, *3 nebeneinander*, *4 nebeneinander*, *4 übereinander*, *3 × 2*, *3 × 3*. Alle Felder eines Ausgangs sind gleich groß. |
| Auflösung je Projektor | 1920 × 1080, 1920 × 1200, 1280 × 800, 1280 × 720, 1024 × 768, 3840 × 2160 oder die native des Projektor-Typs (Auflösung des Signals) |
| 3D-Modell | nur OBJ, Materialien und Texturen werden ignoriert. Die Demo hat rund 16 000 Dreiecke, deutlich größere Modelle sind nicht erprobt. |
| Projektor-Typen | Datenbank mit geprüften Datenblattwerten (Epson EB-535W, BenQ MW632ST, Optoma GT1080HDR, Epson EB-L1050U, Panasonic PT-VMZ60), eigene Typen aus dem Datenblatt (native Auflösung, Wurfverhältnis, Zoom, fester Offset oder Lens Shift), dazu allgemeine Voreinstellungen. Keine Modellierung von Objektivverzeichnung, Reste gleicht die Feinkorrektur aus. |
| Kalibrierung | von Hand ab 4 Punktpaaren (6 gut verteilte sind ideal), danach auf Wunsch genauer mit Kamera und Testmustern, siehe unten. Mögliche Punkte (Ecken und Grate des Modells) werden im 3D-Modell angezeigt. Optional Standort des Projektors mit Toleranz vorgeben und Bildmodus des Projektors (Normal/16:9, Zoom, Nativ) einstellen. |
| Feinkorrektur | Gitter 2 bis 33 Stützpunkte je Richtung, optional Bézier-Anfasser, bis zu 200 freie Punkte je Projektor, Korrektur der Überlappungen mit der Kamera |
| Masken | automatische Überblendung mit Vorrang für den näheren Projektor, Masken malen oder als Vieleck, Nachbar übernimmt ausgeblendete Stellen |
| Video | Playlist, Start/Pause mit Leertaste, *Schleife* bzw. *Liste wiederholen*, einzelne Videos der Playlist in Endlosschleife (Wiederholen-Symbol in der Liste, läuft bis ein anderes Video gewählt wird), Bildrate einstellbar (frei, 24, 25, 30, 50, 60), Anzeige der aktuellen Bildrate. Formate, die Chromium abspielt: H.264 und AAC in MP4/MOV, VP8, VP9 und AV1 in WebM/MKV. H.265/HEVC nur, wenn das System es in Hardware dekodiert. ProRes, HAP, DXV und Bildsequenzen werden nicht unterstützt. Zwischen zwei Videos der Playlist kann ein Bild hängen bleiben. Die mögliche Auflösung hängt von Decoder und Grafikkarte ab. In der Playlist steht je Video der Codec und eine Marke *HW* (Grafik dekodiert) oder *CPU* (Prozessor, kann ruckeln), Details im Tooltip. *Medien-Infos einblenden* zeigt über der 3D-Ansicht Codec, Auflösung, Bildrate, Datenrate und Dekodierung sowie je Ausgang Bildrate und verworfene Bilder. Empfohlen: H.264 oder HEVC, 8 Bit, 4:2:0, konstante 30 fps. |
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

## Kalibrierung mit Kamera

Eine Webcam (z. B. Logitech StreamCam) übernimmt die Feinarbeit. Start sind immer die Punkte von Hand: Zuerst werden für den Projektor mindestens 4 Punkte gesetzt, die auch 20 bis 30 px daneben liegen dürfen. Dann zeigt der Assistent *Mit Kamera kalibrieren …* (Schritt *Kalibrieren*):

1. Ausrichten: Der Projektor zeigt ein Schachbrett. Die Kamera wird fest aufgestellt (Stativ), so dass sie möglichst viel vom Projektor sieht. Eine Schärfeanzeige mit Bestwert hilft beim Scharfstellen. Ohne 4 Punkte von Hand lässt sich nicht messen, der Assistent sagt dann warum.
2. Messen: Belichtung, Fokus und Weißabgleich werden festgestellt, soweit die Kamera das erlaubt. Dann zeigt der Projektor nacheinander Streifenmuster (Gray-Code mit Umkehrung). Mit *Schnell messen* (Standard an, gilt für den Rechner) laufen die Muster im Takt der Kamera durch, statt nach jedem Muster die ganze Verzögerung von Ausgang, Controller, Projektor und Kamera abzuwarten: Die Verzögerung wird einmal gemessen, jedes Kamerabild über seine Ankunftszeit einem Muster zugeordnet, Bilder im Übergang werden verworfen. Fehlen saubere Bilder oder sind sie unruhig oder ohne Licht, misst der Assistent diesen Projektor normal und versucht es beim nächsten wieder schnell; erst nach zwei Fehlschlägen in Folge bleibt es für diese Messung bei normal. Ist eine schnelle Aufnahme sauber, aber unscharf, wird nicht noch einmal langsam gemessen, sondern gleich beim Scharfstellen geholfen. Beim Ausgleich halten Projektoren, von denen die Kamera nur wenig sieht (unter 3 % ihres Bilds), die Messung nicht mit der Schärfeprüfung auf. Mit *Schnell messen: Immer* wird nie normal nachgemessen: Ein Projektor, bei dem die schnelle Messung zweimal nicht sicher war, wird beim Ausgleich an diesem Standort ausgelassen. Während gerechnet wird, zeigt der Assistent einen eigenen Schritt mit laufendem Balken und Sekunden. Beim Gesamtausgleich steht dabei, welcher der vier Rechenschritte läuft und der wievielte Projektor oder Standort gerade an der Reihe ist. Der erste Schritt (jeder Projektor für sich) wird auf die Prozessorkerne verteilt. Mit *Kamera-Automatik aus* (Standard aus, gilt für den Rechner) für eine Kamera mit fest eingestellter Belichtung, Fokus und Weißabgleich (z. B. Spiegelreflexkamera im manuellen Modus) geht es noch einmal etwa doppelt so schnell: Die App stellt nichts an der Kamera ein, misst die Verzögerung nur, bis das Bild steht, nimmt je Muster ein Kamerabild und zeigt die feinen Streifen ohne Umkehrung (Vergleich gegen die Mitte aus Weiß und Schwarz); die drei gröbsten Streifen je Richtung behalten die Umkehrung, weil dort das Streulicht im Raum stört. Regelt die Kamera doch nach (Weiß fällt nach dem Einschalten wieder ab oder ändert sich über die Messung um mehr als 4 %), wird automatisch wie ohne den Schalter gemessen.
3. Ergebnis: Fehler, Abdeckung des Projektorbilds (auch auf dem 3D-Modell) und eine Schärfekarte. Sieht die Kamera nicht alles, kommt ein weiterer Standort dazu. Die Kamera-Punkte lassen sich mit Punkten von Hand ergänzen.

Der Standort der Kamera muss nicht bekannt sein: Projektor und Kamera werden gemeinsam gelöst. Ein Projektorpixel trifft das Modell an genau einer Stelle, und die Kamera muss diese Stelle an dem Kamerapixel sehen, das die Streifenmuster ergeben. Auf dem gekrümmten Gewölbe mit der Kante zwischen Wand und Decke passt dazu nur eine Lage beider Geräte. Die Messkamera wird dabei mit radialer Verzeichnung (k1, k2) gerechnet: Webcams verzeichnen am Rand um einige Prozent, und ohne diese beiden Werte verteilt die Lösung den Fehler unbemerkt auf Kamera- und Projektorlage (in der Simulation gemeldet 1 bis 3 px, tatsächlich 9 bis 20 px; mit k1, k2 unter 1 px). Die Punkte von Hand dienen als Startwert und als Kontrolle am echten Raum: Das Ergebnis zeigt, wie weit die Kamera-Lösung an ihnen danebenliegt. Passen sie nicht zur Lösung, werden sie beim Übernehmen abgewählt (richtig bei grob gesetzten Punkten), die übrigen dienen nur noch als Kontrolle und verziehen die Lösung nicht. Genau gesetzte Punkte werden mit *Punkte von Hand behalten* beibehalten und zählen voll (etwa wenn das 3D-Modell vom Raum abweicht; die Kamera misst nur Licht auf der Fläche und kann das nicht erkennen). Punkte, die nach dem Übernehmen gesetzt oder verschoben werden, zählen immer voll. Ist in den Messungen eine Verzeichnung des Projektor-Objektivs zu erkennen, wird auch sie mitgerechnet (in der Simulation mit vier Projektoren, vier Standorten und 0,5 % Verzeichnung: vorher etwa 10 px Fehler im Raum, danach unter 2 px). Jeder weitere Kamera-Standort rechnet alle Standorte zusammen neu, und das macht den größten Unterschied. In der Simulation mit 4 groben Punkten (etwa 21 px Fehler): ein Standort 5 px, zwei Standorte 1,7 px, drei Standorte 0,6 px. Im nachgebauten Innenring (Projektor frontal auf eine Wand, darüber flache Wölbung) sind es mit drei Standorten etwa 2 px; dort hilft der Gesamtausgleich, weil die Überschneidungen mit den Nachbarn dazukommen.

Unschärfe wird an den Mustern selbst erkannt: Feine Streifen haben nur dann vollen Kontrast, wenn Kamera und Projektor scharf sind, gemessen bei einer Streifenbreite, die zum Kameraabstand passt. Ist das Bild unscharf, stellt die Kamera kurz neu scharf und misst noch einmal. Hilft das nicht, hält der Assistent an, zeigt das Schachbrett und leitet zum Fokusring am Projektor an, mit Live-Anzeige. Bewegt sich die Kamera oder ändert sich das Licht während der Messung, wird das erkannt und wiederholt.

### Alle Projektoren ausgleichen

Unter *Kamera* → *Gesamtausgleich* → *Alle ausgleichen …* werden alle kalibrierten Projektoren auf einmal verbessert. Grobe Lösungen von Hand reichen als Start. An jedem Kamera-Standort sucht der Assistent zuerst, welche Projektoren die Kamera sieht, und misst dann nur diese. Am besten steht die Kamera so, dass sie Teile mehrerer Projektoren und ihre Überschneidungen sieht. Danach werden alle Projektoren und alle Standorte gemeinsam gelöst. Überschneidungen passen dann genau zueinander, und Fehler wandern nicht mehr von einem Projektor zum nächsten. Das Ergebnis zeigt je Projektor den Fehler, wie weit sich das Bild verschoben hat und wie viel davon gemessen wurde. Punkte von Hand, die nicht zur Lösung passen, werden beim Übernehmen abgewählt. In der Simulation mit vier Projektoren, je 5 groben Punkten (15 bis 32 px Fehler) und vier Standorten lag der Fehler danach bei allen bei etwa 1 px.

Im Fenster lässt sich unter *Messung* wählen, ob die Projektoren *Nacheinander* oder *Gleichzeitig* messen. Bei *Gleichzeitig* kann die Kamera irgendwohin zeigen: Ein kurzer Durchgang (je Projektor einmal Weiß) ermittelt, welche Projektoren sie wo sieht. Projektoren, deren Bilder sich im Kamerabild nicht berühren, zeigen ihre Streifenmuster dann zusammen, sich überschneidende wechseln sich ab, und Projektoren, die die Kamera nicht sieht, bleiben dunkel. Jeder Kamerapixel wird nur dem Projektor zugerechnet, in dessen Bereich er liegt, die Messpunkte sind dieselben wie beim Nacheinander-Messen. In der Simulation mit vier Projektoren im Bild waren es 272 statt 408 Muster. *Überlappungen mitmessen* nutzt dieselben Aufnahmen, um nach dem Ausgleich auch die Überlappungen nachzumessen (siehe Feinkorrektur); das Ergebnis kommt beim Übernehmen in die Feinkorrektur. Beides gilt für den Rechner; ohne eigene Wahl wird wie bisher nacheinander und ohne Überlappungen gemessen. Wer *Gleichzeitig* wählt, bekommt *Überlappungen mitmessen* dazu, solange der Schalter nicht selbst umgestellt wurde.

Grenzen: Es braucht für jeden Projektor mindestens 4 Punkte von Hand, und auf einer ebenen Fläche (eine einzelne Wand) lässt sich der Projektor so nicht eindeutig bestimmen. Die Verzeichnung des Kameraobjektivs wird nicht modelliert. Wie weit sich Belichtung und Fokus feststellen lassen, hängt von Kamera und System ab (unter macOS oft eingeschränkt); dann den Raum abdunkeln.

### Handy als Kamera

Statt einer angesteckten Webcam kann ein Handy (z. B. iPhone) die Kamera sein. In der Kameraauswahl des Assistenten *Handy oder iPhone (WLAN)* wählen, den QR-Code mit dem Handy scannen, die Warnung zum Zertifikat einmal bestätigen und *Kamera freigeben* tippen. Das Bild geht per WebRTC direkt vom Handy an die App, ohne Server im Internet: Handy und Rechner müssen nur im selben WLAN sein, Internet ist nicht nötig. Das Zertifikat erstellt die App selbst; ein echtes Zertifikat für eine eigene Domain würde offline nicht helfen, weil das Handy den Namen ohne Internet nicht auflösen kann. Adresse und Port bleiben gleich, eine auf dem Handy offene Seite verbindet sich nach dem Schließen des Assistenten oder einem Neustart der App selbst wieder. Belichtung und Fokus stellt die App über die Verbindung fest, soweit der Browser des Handys das erlaubt; sonst gleicht sie die Belichtungsautomatik aus wie bei einer Webcam. Der Videostrom dient nur zum Ausrichten. Jedes Messbild holt die App als Einzelbild in hoher Qualität vom Handy, damit die Kompression des Videos die feinen Streifen nicht verwischt; *Schnell messen* entfällt deshalb mit dem Handy. Die Prüfung, ob sich die Kamera bewegt hat, vergleicht die Lage des Bilds (Verschiebung, Drehung, Maßstab ab 1 Pixel) nach Angleichen der Tonkurve, so dass die Belichtungs- und Kontrastautomatik des Handys nicht als Bewegung zählt. Handy fest aufstellen (Stativ), quer halten, Seite offen und Display an lassen. *Display abdunkeln* schaltet das Vorschaubild auf dem Handy aus, damit es den Raum nicht aufhellt. Unter macOS erscheint ein iPhone über die Integrationskamera (Continuity Camera) auch direkt als normale Kamera in der Auswahl.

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

## TouchDesigner

Unter *Ausgabe → TouchDesigner → Exportieren …* wählt man den Ordner der `.toe`-Datei. Dort entsteht ein Ordner `kalibrierung/`:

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

Für die Live-Verbindung braucht es in TouchDesigner einen OSC In DAT auf Port 7000 mit `osc_callbacks.py` als Callbacks DAT. Wie genau, steht oben in der Datei. In der App dann unter *Ausgabe* „Live senden“ einschalten. Ab da landet jede Änderung sofort auf den Kameras.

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

Auf Linux ohne Bildschirm läuft der E2E-Test mit `xvfb-run -a npm run test:e2e`. Er besteht aus zwei Teilen, `test/e2e/smoke.mjs` (Klickpfad) und `test/e2e/camera.mjs` (Kamera-Kalibrierung mit simulierter Kamera, Teile `einzeln` und `gesamt`), die sich auch einzeln starten lassen. In der CI laufen Unit-Tests und die E2E-Teile gleichzeitig auf getrennten Rechnern.

Die wichtigsten Ordner:

```
src/main/       Hauptprozess: Fenster, Bildschirme, Dateien, OSC, Updates
src/renderer/   Oberfläche, 3D-Ansicht, Vorschau, Überblendung, Solver im Worker
src/output/     Vollbildfenster je Ausgang (Szene, Feinkorrektur und Maske auf der GPU)
src/core/       Solver, Export, OSC
src/shared/     Projektformat, Masken, Wiedergabe, Verzerrungsgitter, Übersetzung
examples/       Demo-Gewölbe
td/             Skripte für TouchDesigner
test/           Tests und Testvideo
```

## Lizenz

[PolyForm Noncommercial 1.0.0](LICENSE): Nutzen, Verändern und Weitergeben ist für nicht-kommerzielle Zwecke erlaubt, z. B. in Lehre, Forschung, privat oder durch gemeinnützige Einrichtungen und Behörden. Kommerzielle Nutzung nur nach Absprache. three.js steht unter MIT-Lizenz.

© 2026 Prof. Dr.-Ing. Benjamin Müller
