# CatCursor Desktop (TypeScript + Electron)

A TypeScript + Electron port of CatCursor targeting **Windows 11 x64**, living alongside the native Swift macOS app in this repository. All procedural geometry, animation clips, IK solver, renderer, behavior state machine, Desktop pet mode, coat palettes (including **Dayu**), and sound routing are ported 1:1 from `Sources/CatCursorCore`.

## Features

- **Procedural renderer**: SDF metaball silhouette + Marching Squares contours, rim highlights, tabby stripes, facial decals, white sticker outline, and comic FX (hearts, Zzz, stars, purr arcs, paw impacts, MEOW! bubble).
- **6 coats**: Black, Orange, Tuxedo, Snow, Tabby, and Dayu (smoke-black coat, ghost stripes, golden eyes, small outward-tilted rounded folded ears, pitch `1.10`).
- **17 procedural animation clips** with exact Swift durations and frame counts.
- **3 follow modes**: On cursor, Companion, and **Desktop pet** (draw a roaming box on screen and the cat leisurely wanders, sits, stretches, meows, and naps inside it; toggle with `Ctrl+Alt+P`).
- **Tray settings popover**: coat swatches, size slider (0.6×–1.6×), follow modes, pet area draw/reset/outline toggle, pointer dot style, sound volume & toggles, behavior toggles, quick trick buttons, launch at login, pause/resume, and quit.
- **Global input reactions**: mouse click paw slaps, drag pickup, wheel scroll rolling, and system volume change meows via a bundled native C# helper (`tools/win-hook-helper/`) using `WH_MOUSE_LL` and CoreAudio `IAudioEndpointVolume`, emitting newline-delimited JSON to Electron main.
- **WebAudio sound engine**: decodes the 14 original MP3 recordings, uses the exact non-repeating meow pool, loop windows (`purr`, `roll`, `sleep`), coat pitch scaling, and fade envelopes.

## Architecture

```text
src/core/           Pure TypeScript, zero Electron/DOM deps (runs in Node tests)
  types.ts          CatClip / CatCoat / Rect / CatSoundCue types & constants
  pose.ts           Vec3, CatPose, clonePose (Swift value semantics), lerp, mirror
  palette.ts        6 palettes incl. Dayu ear fold parameters
  ctx2d.ts          Ctx2D (CGContext subset), CatPath, MemoryCtx2D, Canvas2DCtx2D
  skeleton.ts       CatRigSolver IK, SolvedCatRig, CatProjection
  animations.ts     All 17 CatAnimations clips (1:1 port)
  renderer.ts       drawCat (SDF metaball renderer, 1:1 port)
  stateMachine.ts   CatStateMachine incl. Desktop pet mode
src/main/           Electron main process (overlay window, tray, popover, picker, hooks, settings JSON)
src/preload/        contextBridge IPC API
src/renderer/       Canvas cat view, popover UI, fullscreen area picker, WebAudio SoundEngine
tools/win-hook-helper/  Self-contained C# win-x64 global mouse hook + volume poller
scripts/build.mjs   esbuild bundles main/preload/renderer and copies sounds/HTML/icons
scripts/make_icons.py Generates build/icon.png and build/icon.ico (stdlib only)
```

### Coordinate conventions

`CatStateMachine` expects Cocoa-like Y-up coordinates, while Electron screen APIs use top-left Y-down DIPs. Main converts pointer positions via `{ x, y: -y }` and converts stored top-left `petArea` rectangles into Y-up before passing them to `petArea`. `Canvas2DCtx2D` applies the outer Y-flip and device pixel ratio so `drawCat` can use the exact Swift CGContext coordinate math.

## Local development

```bash
npm ci
npm run typecheck     # tsc --noEmit (strict)
npm test              # vitest: unit tests + Swift reference parity fixtures
npm run bundle        # build JS/HTML/sounds into dist/
npm start             # launch Electron locally (downloads Electron binary via npm install on first run)
```

A real-Electron self-check can be run with `CAT_SMOKE_OUT=/tmp/cat_smoke` (writes cat/popover screenshots and `result.json`, then quits).

## Swift parity verification

`tests/fixtures/reference-parity.json` is exported directly from Swift `CatCursorCore` (`CatAnimations.evaluate` and `CatRigSolver.solve` across all 17 clips, 4 yaws, multiple progresses, plus special roll poses and `CatProjection` outputs). `tests/parity.test.ts` asserts TypeScript outputs match within `1e-8`. All other suites cover IK invariants, pose cloning/value semantics, all coat × clip render combinations, upright orientation and DPR transforms on `Canvas2DCtx2D`, and behavior/pet containment tests.

## Windows 11 build & release

Builds run on GitHub Actions (`windows-latest`) via `.github/workflows/windows-desktop.yml`:

- Runs automatically on PRs touching `desktop-ts/**` and on pushes of tags `desktop-win-v*`; also runnable manually from the **Actions → Windows Desktop Build → Run workflow** page.
- CI publishes the self-contained .NET 8 hook helper (`CatCursorHook.exe`), runs `tsc` and `vitest`, bundles with esbuild, and packages with `electron-builder` into NSIS installer + portable `.exe`.
- Artifacts are uploaded as `catcursor-windows-x64` on every run. Tag pushes (`git tag desktop-win-v0.1.0 && git push origin desktop-win-v0.1.0`) also publish the `.exe` files to a GitHub Release.

**Note on SmartScreen:** builds are unsigned. On first launch Windows 11 SmartScreen may show "Windows protected your PC" → click **More info → Run anyway**.

## Known platform limits

- Multi-monitor pet roaming box uses the display under the cursor for default placement.
- Non-Windows platforms run Electron without the global hook helper (cursor following works; global clicks/wheel/volume events require Windows).
