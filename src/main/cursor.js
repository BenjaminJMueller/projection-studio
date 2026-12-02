// Mauszeiger setzen ohne native Erweiterung: Skripte für die Betriebssystem-Werkzeuge.

/**
 * macOS: JavaScript for Automation mit CoreGraphics. x, y in globalen Bildschirmpunkten
 * (Ursprung oben links am Hauptbildschirm, wie Electrons screen). Gibt die Zeigerposition danach
 * als „x,y“ aus, damit die App prüfen kann, ob der Zeiger angekommen ist (siehe warpLanded).
 */
export function macWarpScript(x, y) {
  const X = Number(x), Y = Number(y);
  if (!Number.isFinite(X) || !Number.isFinite(Y)) throw new Error('invalid position');
  return [
    "ObjC.import('CoreGraphics');",
    // Struktur als Objekt; falls die Brücke das nicht annimmt, über CGPointMake
    `try { $.CGWarpMouseCursorPosition({ x: ${X}, y: ${Y} }); } catch (e) { $.CGWarpMouseCursorPosition($.CGPointMake(${X}, ${Y})); }`,
    '$.CGAssociateMouseAndMouseCursorPosition(true);',
    'var p = $.CGEventGetLocation($.CGEventCreate(null));',
    "Math.round(p.x) + ',' + Math.round(p.y);",
  ].join(' ');
}

/**
 * Ausgabe von macWarpScript auswerten. Unlesbare Ausgabe gilt als angekommen (nur die Prüfung fehlt),
 * eine deutlich andere Position als Fehler mit dieser Position.
 */
export function warpLanded(stdout, x, y, tolerance = 2) {
  const m = /^\s*(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\s*$/.exec(String(stdout || ''));
  if (!m) return { ok: true };
  const px = Number(m[1]), py = Number(m[2]);
  if (Math.abs(px - x) <= tolerance && Math.abs(py - y) <= tolerance) return { ok: true };
  return { ok: false, error: `cursor at ${px},${py}` };
}
