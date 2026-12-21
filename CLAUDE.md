# Notes for AI coding assistants

Projection Studio: Electron 33 + three.js app (macOS + Windows) for calibrating projectors against an OBJ model, blending, warping, playback and TouchDesigner export. Maintainer: Prof. Dr.-Ing. Benjamin Müller. Write to the maintainer, PR titles/descriptions and commit messages in German. In public text the author is always "Prof. Dr.-Ing. Benjamin Müller".

## Layout
- `src/main/` Electron main process (updater, cluster, cursor, displayGuard, dmxOut, measureServer)
- `src/renderer/` main window (`app.js` UI, `view3d.js`, `camcal.js`, `blend.js`, `preview.js`, `lights.js`, workers)
- `src/output/` one window per HDMI output (`output.js`, `warpWorker.js`)
- `src/core/` DOM-free math (solver, autocal, overlap, lenses, plan, export, osc, dmx)
- `src/shared/` used by several processes (`project.js` with `migrateProject`, `blendgpu.js`, `warp.js`, `masks.js`, `i18n.js`, `projectFile.js`). `projectFile.js` has no imports so main can use it; main must not import `project.js` (it pulls in three).
- `td/` TouchDesigner Python, `test/` unit tests (`node --test`), `test/e2e/` Electron/Playwright tests.

## Commands
- `npm ci` (Node 22), `npm test` (syntax check + unit tests), `npm start`
- UI/E2E on Linux: `xvfb-run -a -s "-screen 0 1920x1080x24" npm run test:e2e` , `node test/e2e/open-file.mjs` and `node test/e2e/phone-camera.mjs` (second Electron plays the phone)

## Rules
- Never break existing calibrations or project files (`.psproj`, legacy `.json`). New fields go through `migrateProject` with defaults that leave old projects unchanged. Only calibration writes `p.solution`.
- Keep it resource-light: no synchronous GPU readbacks or JSON per frame; use workers/shaders and keyed caches.
- Every new UI string needs an English entry in `src/shared/i18n.js` (German strings are the keys).
- Keep `README.md` (de) and `README.en.md` in sync.
- UI follows Apple HIG; explanations go into info buttons/tooltips (`tip`), not `sub` text under rows (`sub` only for live status).
- `test/e2e/smoke.mjs` steps must restore UI state (mode, active projector, point), otherwise the later global-calibration check (< 3 px) gets flaky.

## CI and releases
- `.github/workflows/build.yml` ("Test & Build"): PRs run unit + E2E tests and a macOS job (cluster + update test). Pushes to `main` build DMG/EXE and replace the `latest` release; version is `1.0.<workflow run number>`. Tags `v*` create fixed releases. Jobs have per-ref concurrency groups: a newer push/PR update cancels older test/build/mac jobs; the `release` job is never cancelled and swaps a fully uploaded draft (`latest-build-<run>`) into `latest`.
- The app's update check reads `releases/latest/download/latest.json`.
