// Projektoren über das Netzwerk schalten (PJLink, siehe main/pjlink.js): Ein, Aus, Bild dunkel, Zustand.
// Abgefragt wird nur, solange der Bereich zu sehen ist oder ein Schaltvorgang läuft.
const POLL_MS = 15000; // Zustand auffrischen
const BUSY_MS = 3000; // während Aufwärmen, Abkühlen und Schalten
const RESEND_MS = 8000; // Anweisung wiederholen, solange der Projektor sie nicht annimmt (z. B. beim Abkühlen)
const GIVE_UP_MS = 180000;
const OFF_DELAY_MS = 7000; // so lange lässt sich das Ausschalten abbrechen (wie die Meldung mit dem Knopf)

const TEXT = { on: 'An', off: 'Aus', warming: 'Wärmt auf', cooling: 'Kühlt ab', busy: 'Beschäftigt', failure: 'Gerätefehler' };
const ERROR = { unreachable: 'Nicht erreichbar', password: 'Passwort fehlt oder ist falsch', protocol: 'Kein PJLink-Gerät', address: 'Adresse ungültig' };
const PART = { fan: 'Lüfter', lamp: 'Lampe', temperature: 'Temperatur', cover: 'Abdeckung', filter: 'Luftfilter', other: 'Projektor' };

/** Schaltwunsch erfüllt? Aufwärmen zählt als an, Abkühlen als aus. */
export const reached = (on, st) => (on ? ['on', 'warming'] : ['off', 'cooling']).includes(st?.power);

export function createPower({ el, ic, icon, api, S, displayName, markDirty, refresh, toast, r, group, gtitle, infoBtn, switchCtl, input, more, pushUndo }) {
  const state = new Map(); // Adresse -> { ...Zustand, at }
  const want = new Map(); // Adresse -> { on, until, sentAt }
  const running = new Set();
  let offTimer = null, offHosts = [];
  let box = null, drawn = '', timer = null, hasPassword = false;
  api.pjlinkHasPassword().then((v) => { hasPassword = v; if (v) refresh(); });

  const targets = () => S.project.projectors.filter((p) => p.enabled && p.address);
  const hosts = () => [...new Set(targets().map((p) => p.address))];
  const visible = () => !!box?.isConnected && box.offsetParent !== null && !document.hidden;

  async function run(host) {
    if (running.has(host)) return;
    running.add(host);
    const w = want.get(host), now = Date.now();
    const cmd = {};
    if (w && now - w.sentAt >= RESEND_MS) { cmd.power = w.on; w.sentAt = now; }
    const st = await api.pjlink(host, cmd);
    running.delete(host);
    state.set(host, { ...st, at: Date.now() });
    if (w && want.get(host) === w) {
      const names = targets().filter((p) => p.address === host).map(displayName).join(', ');
      if (reached(w.on, st)) want.delete(host);
      else if (st.error && st.error !== 'unreachable') want.delete(host); // steht in der Zeile
      else if (Date.now() > w.until) { want.delete(host); toast(`${names} · ${w.on ? 'Lässt sich nicht einschalten' : 'Lässt sich nicht ausschalten'}`); }
    }
    draw();
    schedule();
  }

  const busy = (h) => want.has(h) || ['warming', 'cooling', 'busy'].includes(state.get(h)?.power);
  const dueIn = (h, now) => (running.has(h) ? Infinity : (state.get(h)?.at ?? 0) + (busy(h) ? BUSY_MS : POLL_MS) - now);
  function schedule() {
    clearTimeout(timer);
    timer = null;
    const list = hosts().filter((h) => want.has(h) || visible());
    if (!list.length) return;
    const now = Date.now();
    const next = Math.min(...list.map((h) => dueIn(h, now)));
    if (next !== Infinity) timer = setTimeout(tick, Math.max(50, next));
  }
  function tick() {
    const now = Date.now();
    for (const h of hosts()) if ((want.has(h) || visible()) && dueIn(h, now) <= 0) run(h);
    schedule();
  }
  document.addEventListener('visibilitychange', schedule);

  function send(list, on) {
    for (const h of list) {
      want.set(h, { on, until: Date.now() + GIVE_UP_MS, sentAt: 0 });
      const st = state.get(h);
      if (st) st.at = 0; // sofort dran
    }
    draw();
    tick();
  }
  function cancelOff() { clearTimeout(offTimer); offTimer = null; offHosts = []; draw(); }
  /** Einschalten sofort, Ausschalten mit kurzer Frist: nach dem Abkühlen dauert es Minuten, bis wieder Bild da ist. */
  function setPower(list, on) {
    if (!list.length) return;
    if (on) { cancelOff(); send(list, true); return; }
    clearTimeout(offTimer);
    offHosts = [...new Set([...offHosts, ...list])];
    offTimer = setTimeout(() => { const l = offHosts; cancelOff(); send(l, false); }, OFF_DELAY_MS);
    const ps = targets().filter((p) => offHosts.includes(p.address));
    toast(`${ps.length === 1 ? displayName(ps[0]) : `${ps.length} Projektoren`} · Wird gleich ausgeschaltet`, { label: 'Abbrechen', onclick: cancelOff });
    draw();
  }
  async function setMute(on) {
    const list = hosts().filter((h) => state.get(h)?.power === 'on');
    const res = await Promise.all(list.map(async (h) => { const st = await api.pjlink(h, { mute: on }); state.set(h, { ...st, at: Date.now() }); return st; }));
    if (res.some((x) => x.error || x.mute !== on)) toast('Nicht alle Projektoren haben umgeschaltet.');
    draw(true);
    schedule();
  }

  function statusText(p) {
    const h = p.address, st = state.get(h), w = want.get(h);
    if (offHosts.includes(h)) return 'Wird gleich ausgeschaltet';
    if (st?.error) return ERROR[st.error];
    if (w) return w.on ? 'Wird eingeschaltet' : 'Wird ausgeschaltet';
    if (!st) return 'Wird abgefragt';
    return [TEXT[st.power], st.mute ? 'Dunkel' : '', ...(st.errors || []).map((e) => `${PART[e.part]} ${e.level > 1 ? 'defekt' : 'prüfen'}`), st.lamp != null ? `Lampe ${st.lamp} h` : ''].filter(Boolean).join(' · ');
  }
  const isBad = (st) => !!st?.error || st?.power === 'failure' || (st?.errors || []).length > 0;
  /** Soll der Knopf ausschalten? (an oder auf dem Weg dahin) */
  const isOn = (h) => (want.has(h) ? want.get(h).on : reached(true, state.get(h)));

  function rows() {
    const ps = targets(), hs = hosts();
    const on = hs.filter((h) => state.get(h)?.power === 'on');
    return [
      r('Alle Projektoren', el('div', { class: 'pw-all' },
        el('button', { class: 'btn', id: 'btnPowerOn', disabled: !hs.length, onclick: () => setPower(hs, true) }, 'Einschalten'),
        offTimer
          ? el('button', { class: 'btn', id: 'btnPowerOff', onclick: cancelOff }, 'Abbrechen')
          : el('button', { class: 'btn', id: 'btnPowerOff', disabled: !hs.length, onclick: () => setPower(hs, false) }, 'Ausschalten')),
        { sub: hs.length ? null : 'Keine Adressen eingetragen' }),
      hs.length ? r('Bild dunkel', switchCtl(on.length > 0 && on.every((h) => state.get(h).mute), setMute, { id: 'swPowerMute', disabled: !on.length }),
        { tip: 'Schwarzes Bild direkt im Projektor (A/V Stumm), die Lampe bleibt an. Epson schaltet sich dabei je nach Menü nach 30 Minuten ab.' }) : null,
      ...ps.map((p) => {
        const st = state.get(p.address), lit = isOn(p.address);
        return el('div', { class: 'r sw pw-row', 'data-power': p.id },
          el('div', { class: 'lbl' }, el('span', {}, displayName(p), el('span', { class: 'sub', style: isBad(st) ? 'color:var(--warn)' : null }, statusText(p)))),
          el('div', { class: 'ctl' }, el('button', { class: `icon-btn ${lit ? 'on' : ''}`, id: `btnPower-${p.id}`, 'data-tip': lit ? 'Ausschalten' : 'Einschalten', 'aria-label': `${displayName(p)} · ${lit ? 'Ausschalten' : 'Einschalten'}`,
            html: icon('power'), onclick: () => setPower([p.address], !lit) })));
      }),
    ].filter(Boolean);
  }
  /** Nur diesen Bereich neu aufbauen, und nur wenn sich etwas Sichtbares geändert hat. */
  function draw(force = false) {
    if (!box?.isConnected) return;
    const sig = signature();
    if (!force && sig === drawn) return;
    drawn = sig;
    const focus = box.contains(document.activeElement) ? document.activeElement.id : '';
    box.replaceChildren(...rows());
    if (focus) document.getElementById(focus)?.focus({ preventScroll: true });
  }
  const signature = () => JSON.stringify([!!offTimer, targets().map((p) => [p.id, p.name, statusText(p), isOn(p.address), state.get(p.address)?.power])]);

  function setAddress(p, v) {
    const a = v.trim();
    if (a && !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/i.test(a)) { toast('Adresse ungültig'); refresh(); return; }
    pushUndo();
    p.address = a;
    markDirty(); refresh();
  }
  async function setPassword(v) {
    const res = await api.pjlinkSetPassword(v);
    hasPassword = !!v;
    for (const st of state.values()) st.at = 0;
    if (v && !res.saved) toast('Passwort gilt nur bis zum Beenden der App.');
    refresh();
  }

  function pane() {
    drawn = signature();
    box = el('div', { class: 'group', id: 'powerGroup' }, ...rows());
    clearTimeout(timer);
    timer = setTimeout(schedule, 50); // erst wenn der Bereich im Fenster hängt
    return [
      gtitle('Projektoren über Netzwerk', infoBtn('Schaltet Projektoren per PJLink, jeder braucht ein Netzwerkkabel. Einschalten geht nur, wenn im Projektormenü der Standby-Modus auf „Kommunikation ein“ steht.')),
      box,
      more('powerNet', 'Adressen',
        group(
          ...S.project.projectors.filter((p) => p.enabled).map((p) => r(displayName(p), input(p.address || '', (v) => setAddress(p, v), 'text', { id: `inpPower-${p.id}`, placeholder: '192.168.0.21', spellcheck: 'false', 'aria-label': `${displayName(p)} · IP-Adresse` }))),
          r('Passwort', hasPassword
            ? el('button', { class: 'btn', id: 'btnPowerPwClear', onclick: () => setPassword('') }, 'Entfernen')
            : input('', (v) => { if (v) setPassword(v); }, 'password', { id: 'inpPowerPw', autocomplete: 'off', 'aria-label': 'PJLink-Passwort' }),
          { tip: 'Nur nötig, wenn im Projektormenü ein PJLink-Passwort gesetzt ist, gilt für alle. Es bleibt auf diesem Rechner und steht nicht in der Projektdatei.' }),
        )),
    ];
  }

  return { pane, state, want, setPower, cancelOff };
}
