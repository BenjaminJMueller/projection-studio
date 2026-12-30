// Bedienung: Schutz vor Fehlbedienung, Rückgängig, Tastenkürzel, abgeschnittene Texte.
// Aufruf: xvfb-run -a -s "-screen 0 1920x1080x24" node test/e2e/ui.mjs [ausgabeordner]
import path from 'node:path';
import fs from 'node:fs';
import { fakeProjector } from '../lib/fake-pjlink.mjs';
import { root, launchApp, skipOnboarding, calibrateDemo, openOutputA, finish } from './lib/app.mjs';
const outDir = process.argv[2] || path.join(root, 'test-output');
fs.mkdirSync(outDir, { recursive: true });
const { app, win, errors } = await launchApp();
const check = (ok, text) => { if (!ok) errors.push(`error: ${text}`); };
const ev = (fn, arg) => win.evaluate(fn, arg);
const shot = (n) => win.screenshot({ path: path.join(outDir, `ui-${n}.png`) });
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
await skipOnboarding(win);
await calibrateDemo(win);
const blurAll = () => ev(() => document.activeElement?.blur());
const points = () => ev(() => JSON.stringify(window.__app.S.project.projectors.map((p) => p.points)));
const n = (k) => ev((x) => ({ projectors: window.__app.S.project.projectors.length, items: window.__app.S.project.playback.items.length, width: window.__app.S.project.blend.width })[x], k);

// 1. Außerhalb von „Kalibrieren“ verändern Pfeile, Entf und Klicks im großen Projektorbild keine Punkte
{
  await ev(() => window.__app.selectPoint(3));
  const before = await points();
  for (const m of ['setup', 'blend', 'output']) {
    await ev((x) => window.__app.goMode(x), m);
    await blurAll();
    for (const k of ['ArrowLeft', 'ArrowUp', 'Delete', 'Backspace']) await win.keyboard.press(k);
    await win.click('#btnPreviewBig');
    await win.waitForTimeout(150);
    await win.locator('#preview2d').click({ position: { x: 200, y: 150 } });
    await win.click('#btnPreviewBig');
  }
  check((await points()) === before, 'Kalibrierpunkte außerhalb von „Kalibrieren“ verändert');
  await ev(() => window.__app.goMode('calibrate'));
  await blurAll();
  await win.keyboard.press('ArrowLeft');
  check((await points()) !== before, 'Pfeiltaste verschiebt beim Kalibrieren den Punkt nicht');
  await win.keyboard.press(`${mod}+z`);
  check((await points()) === before, 'Pfeiltaste nicht rückgängig');
}

// 2. Projektor entfernen: Rückgängig holt ihn samt Lösung zurück
{
  const sol = await ev(() => JSON.stringify(window.__app.S.project.projectors[1].solution));
  await ev(() => { const { S, removeProjector } = window.__app; removeProjector(S.project.projectors[1]); });
  check((await n('projectors')) === 7, 'Projektor nicht entfernt');
  await win.waitForTimeout(300);
  await shot('entfernt');
  await win.click('#toast button');
  await win.waitForTimeout(300);
  check((await ev(() => window.__app.S.project.projectors[1].id)) === 'P2', 'Projektor kommt nicht an seine Stelle zurück');
  check((await ev(() => JSON.stringify(window.__app.S.project.projectors[1].solution))) === sol, 'Lösung nach Rückgängig verändert');
  await ev(() => window.__app.redo());
  check((await n('projectors')) === 7, 'Wiederholen entfernt den Projektor nicht');
  await ev(() => window.__app.undo());
}

// 3. Regler: ein Schritt je Zug, Doppelklick stellt den Standardwert ein
{
  await win.keyboard.press(`${mod}+z`).catch(() => {}); // darf nichts Auffälliges tun
  await win.keyboard.press(`${mod}+Shift+z`).catch(() => {});
  await ev(() => window.__app.goMode('blend'));
  await win.waitForTimeout(300);
  const start = await n('width');
  const d0 = await ev(() => window.__app.undoDepth());
  await win.locator('#paneBlend input[type=range]').first().evaluate((e) => {
    for (const v of ['0.5', '0.6', '0.7']) { e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); }
    e.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await win.waitForTimeout(200);
  check((await n('width')) === 0.7, 'Regler wirkt nicht');
  check((await ev(() => window.__app.undoDepth())) - d0 === 1, 'Reglerzug ist nicht genau ein Rückgängig-Schritt');
  await win.locator('#paneBlend input[type=range]').first().evaluate((e) => e.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
  await win.waitForTimeout(200);
  check((await n('width')) === start, 'Doppelklick stellt den Standardwert nicht ein');
  await ev(() => { window.__app.undo(); window.__app.undo(); });
  await win.waitForTimeout(200);
  check((await n('width')) === start, 'Reglerzug nicht rückgängig');
}

// 4. Playlist: Entfernen rückgängig
{
  const f = ['testvideo.mp4', 'testvideo2.mp4'].map((n) => path.join(root, 'test/fixtures', n));
  await ev((x) => window.__app.dropFiles(x), f);
  check((await n('items')) === 2 && (await ev(() => window.__app.S.mode)) === 'output', 'Videos per Ziehen nicht hinzugefügt');
  await win.waitForTimeout(300);
  await win.locator('#playlist .pl-row').first().locator('[aria-label="Aus der Liste entfernen"]').click();
  check((await n('items')) === 1, 'Video nicht entfernt');
  await win.click('#toast button');
  check((await n('items')) === 2, 'Video kommt nicht zurück');
  await ev(() => window.__app.undo());
  check((await n('items')) === 0, 'Hinzufügen der Videos nicht rückgängig');
}

// 4b. Leuchten und Ton: rückgängig, Pfeile und Entf im Leuchten-Fenster
{
  const L = () => ev(() => { const l = window.__app.S.project.lights; return { n: l.fixtures.length, x: l.fixtures[0]?.line?.x1, master: window.__app.S.project.audio.master }; });
  await ev(() => window.__app.goMode('output'));
  await win.click('[data-out=light]');
  await win.click('#btnLights');
  await win.click('#btnLxAdd');
  await win.click('#lxList .lx-row >> nth=0');
  const a = await L();
  check(a.n === 6, `Leuchten nicht hinzugefügt (${a.n})`);
  await win.keyboard.press('ArrowRight');
  await win.keyboard.press('Shift+ArrowRight');
  check((await L()).x > a.x, 'Pfeile verschieben die Leuchte nicht');
  await win.keyboard.press(`${mod}+z`);
  check(Math.abs((await L()).x - a.x) < 1e-9, 'Verschieben der Leuchte nicht mit einem Schritt rückgängig');
  await win.keyboard.press('Delete');
  check((await L()).n === 5, 'Entf löscht die Leuchte nicht');
  await win.click('#toast button');
  check((await L()).n === 6 && (await win.locator('#lxList .lx-row').count()) === 6, 'Leuchte kommt nicht zurück');
  await shot('leuchten');
  await win.setViewportSize({ width: 1100, height: 700 });
  await win.waitForTimeout(300);
  await shot('leuchten-1100');
  await win.setViewportSize({ width: 1600, height: 960 });
  await win.keyboard.press('Escape');
  await ev(() => window.__app.undo());
  check((await L()).n === 0, 'Hinzufügen der Leuchten nicht rückgängig');
  await win.click('[data-out=sound]');
  await win.locator('#paneOutput input[type=range][min="-60"]').first().evaluate((e) => { e.value = '-20'; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); });
  check((await L()).master === -20, 'Gesamtpegel wirkt nicht');
  await ev(() => window.__app.undo());
  check((await L()).master === 0, 'Gesamtpegel nicht rückgängig');
  await win.click('[data-out=image]');
}

// 5. Esc schaltet nie die Projektoren aus, Klick am Projektor verschiebt nur beim Kalibrieren
{
  const out = await openOutputA(app, win, errors);
  await ev(() => { window.__app.goMode('output'); window.__app.selectPoint(3); });
  await win.waitForTimeout(300);
  const before = await points();
  await out.mouse.click(300, 200);
  await win.waitForTimeout(300);
  check((await points()) === before, 'Klick am Projektor verschiebt im Schritt Ausgabe einen Punkt');
  await win.bringToFront();
  await win.click('#btnPreviewBig');
  await win.keyboard.press('Escape');
  await win.keyboard.press('Escape');
  await win.waitForTimeout(400);
  check(await ev(() => window.__app.S.openOutputs.size === 1), 'Esc schaltet die Projektoren aus');
  check(await app.evaluate(({ Menu }) => { const all = (m) => m.items.flatMap((i) => [i, ...(i.submenu ? all(i.submenu) : [])]); return !all(Menu.getApplicationMenu()).some((i) => i.accelerator === 'Escape'); }), 'Esc ist noch ein Menükürzel');
  await shot('ausgabe-an');
  await ev(() => window.__app.toggleOutputs(false));
}

// 5b. Projektoren über Netzwerk schalten (nachgebaute PJLink-Projektoren)
{
  const a = await fakeProjector({ lamp: 812, warmMs: 1500, coolMs: 1500 });
  const b = await fakeProjector({ password: 'geheim', errors: '000010', warmMs: 1500, coolMs: 1500 });
  await ev(() => window.__app.goMode('output'));
  await win.locator('#paneOutput [data-out=link]').click();
  const row = (id) => win.locator(`[data-power=${id}]`);
  const status = async (id, re, ms = 12000) => {
    const ok = await win.waitForFunction(([i, s]) => new RegExp(s).test(document.querySelector(`[data-power=${i}] .sub`)?.textContent || ''), [id, re], { timeout: ms }).then(() => true, () => false);
    check(ok, `Projektor ${id}: Zustand „${re}“ erwartet, ist „${await row(id).locator('.sub').innerText().catch(() => 'nicht da')}“`);
  };
  check(await win.isDisabled('#btnPowerOn'), 'Einschalten ohne Adressen möglich');
  await win.click('#paneOutput summary:has-text("Adressen")');
  await win.fill('#inpPower-P1', a.address);
  await win.press('#inpPower-P1', 'Enter');
  await win.fill('#inpPower-P3', b.address);
  await win.press('#inpPower-P3', 'Enter');
  await status('P1', '^Aus · Lampe 812 h$');
  await status('P3', 'Passwort fehlt');
  await win.fill('#inpPowerPw', 'geheim');
  await win.press('#inpPowerPw', 'Enter');
  await status('P3', '^Aus · Luftfilter prüfen');
  check(!(await ev(() => JSON.stringify(window.__app.S.project))).includes('geheim'), 'Passwort steht im Projekt');
  await win.click('#btnPowerOn');
  await status('P1', '^An · Lampe');
  await status('P3', '^An · ');
  await win.locator('#powerGroup').scrollIntoViewIfNeeded();
  await shot('netzwerk');
  await win.click('#swPowerMute');
  await status('P1', '^An · Dunkel');
  check(a.state.mute === 31 && b.state.mute === 31, 'Bild dunkel kommt nicht an');
  await win.click('#swPowerMute');
  await status('P1', '^An · Lampe');
  // Ausschalten lässt sich abbrechen, sonst gehen sie nach der Frist aus
  await win.click('#btnPowerOff');
  await status('P1', 'gleich ausgeschaltet');
  await win.click('#toast button');
  await status('P1', '^An · ');
  await win.waitForTimeout(500);
  check(a.state.power === 1, 'Abbrechen hält das Ausschalten nicht auf');
  await win.click('#btnPower-P1');
  await status('P1', '^Aus · ', 20000);
  check(b.state.power === 1, 'Einzeln ausschalten trifft auch andere');
  // außerhalb der Ansicht keine Abfragen
  await ev(() => window.__app.goMode('blend'));
  await win.waitForTimeout(300);
  const q = b.log.length;
  await win.waitForTimeout(3500);
  check(b.log.length === q, 'Fragt Projektoren ab, obwohl der Bereich nicht zu sehen ist');
  await ev(() => { window.__app.undo(); window.__app.undo(); });
  check(await ev(() => window.__app.S.project.projectors.every((p) => !p.address)), 'Adressen nicht rückgängig');
  await ev(() => window.api.pjlinkSetPassword(''));
  a.close(); b.close();
}

// 6. Nichts abgeschnitten: Umschalter und Werkzeugleiste, beide Sprachen, auch im kleinsten Fenster
for (const lang of ['de', 'en']) {
  await ev((l) => window.api.setLang(l), lang);
  check((await win.locator('#btnPreviewBig').innerText()) === (lang === 'en' ? 'Enlarge' : 'Vergrößern'), `Knopf „Vergrößern“ nicht übersetzt (${lang})`);
  for (const [w, h] of [[1600, 960], [1100, 700]]) {
    await win.setViewportSize({ width: w, height: h });
    for (const m of ['setup', 'calibrate', 'blend', 'output', 'output-sound', 'output-light', 'output-link']) {
      await ev((x) => window.__app.goMode(x), m.split('-')[0]);
      if (m.startsWith('output')) await win.click(`#paneOutput [data-out=${m.split('-')[1] || 'image'}]`);
      await win.waitForTimeout(350);
      const cut = await ev(() => {
        const bad = [];
        const vis = (e) => e.offsetParent && getComputedStyle(e).visibility !== 'hidden';
        for (const b of document.querySelectorAll('.seg button, .btn, .modes button, .tb.label')) if (vis(b) && b.scrollWidth > b.clientWidth + 1) bad.push(b.textContent);
        for (const g of document.querySelectorAll('.panes .seg')) if (vis(g) && g.getBoundingClientRect().right > g.closest('.group, .panes').getBoundingClientRect().right + 1) bad.push(`Umschalter: ${g.textContent}`);
        const L = document.querySelector('.tb-left').getBoundingClientRect(), M = document.querySelector('.modes').getBoundingClientRect(), R = document.querySelector('#btnUndo').getBoundingClientRect();
        if (M.right > R.left || L.right > M.left + 1) bad.push('Werkzeugleiste überlappt');
        const P = document.querySelector('.panes'); if (P.scrollWidth > P.clientWidth + 1) bad.push('Inspektor breiter als Fenster');
        return bad;
      });
      check(!cut.length, `${lang} ${w} px ${m}: abgeschnitten: ${cut.join(' | ')}`);
      await shot(`${lang}-${w}-${m}`);
    }
  }
}
await ev(() => window.api.setLang('de'));

// 7. Fehlt die Modelldatei, bleibt das Projekt und die App sagt es
{
  await win.setViewportSize({ width: 1600, height: 960 });
  const f = path.join(outDir, 'ohne-modell.psproj');
  const json = await ev(() => { const p = structuredClone(window.__app.S.project); p.model = { path: '/gibt/es/nicht.obj', name: 'nicht.obj' }; return JSON.stringify(p); });
  fs.writeFileSync(f, json);
  await ev(() => { window.__app.S.dirty = false; });
  await ev((x) => window.__app.dropFiles([x]), f);
  await win.waitForTimeout(800);
  await ev(() => window.__app.goMode('setup'));
  await win.waitForTimeout(300);
  check(await ev(() => window.__app.S.model === null && window.__app.S.project.model.name === 'nicht.obj'), 'fehlendes Modell nicht erkannt');
  check(/Datei nicht gefunden/.test(await win.locator('#paneSetup').innerText()), 'Hinweis auf fehlende Modelldatei fehlt');
  await win.click('#viewMode button[data-view=projector]');
  await win.click('#viewMode button[data-view=orbit]');
  await shot('modell-fehlt');
}
await finish(app, errors);
