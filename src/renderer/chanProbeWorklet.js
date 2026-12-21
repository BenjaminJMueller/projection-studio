// Meldet die Kanalzahl des laufenden Tons (Medienelemente), nur wenn sie sich ändert.
// channelCountMode 'max': der Eingang hat so viele Kanäle wie die Quelle, ohne Mischung.
class ChanProbe extends AudioWorkletProcessor {
  constructor() { super(); this.n = 0; }
  process(inputs) {
    const c = inputs[0]?.length || 0;
    if (c && c !== this.n) { this.n = c; this.port.postMessage(c); }
    return true;
  }
}
registerProcessor('chan-probe', ChanProbe);
