// Spielt im Test das Handy: ein Fenster mit Testkamera, das die Kameraseite von Projection Studio öffnet.
// Das selbst erstellte Zertifikat wird wie auf dem Handy nach einmaligem Bestätigen angenommen.
const { app, BrowserWindow } = require('electron');
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
app.commandLine.appendSwitch('ignore-certificate-errors');
app.commandLine.appendSwitch('no-proxy-server'); // Handy und Rechner sprechen direkt im lokalen Netz
app.whenReady().then(() => {
  const w = new BrowserWindow({ width: 390, height: 844, webPreferences: { backgroundThrottling: false } });
  w.webContents.session.setPermissionRequestHandler((_wc, _p, cb) => cb(true));
  w.webContents.on('did-fail-load', (_e, code, desc) => console.error('Handy-Seite lädt nicht', code, desc));
  w.loadURL(process.env.PHONE_URL);
});
