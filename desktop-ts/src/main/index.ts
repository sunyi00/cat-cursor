import { app, BrowserWindow, ipcMain, Menu, nativeImage, screen, Tray, globalShortcut } from 'electron';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CatStateMachine, CatBehaviorConfig } from '../core/stateMachine';
import { CatClip, Point, Rect } from '../core/types';
import { CatPose } from '../core/pose';
import { AppSettingsData } from '../shared/settings';
import { defaultPetAreaScreenDIP } from '../shared/settings';
import { SettingsStore } from './settingsStore';
import { WinHookManager } from './winHook';
import type { FramePayload } from '../preload/index';

const BASE_PPU = 46.0;
const PANEL_BASE = 260.0;

let isQuitting = false;
let settingsStore: SettingsStore;
let stateMachine: CatStateMachine;
let hookManager: WinHookManager;
let tray: Tray | null = null;

let catWindow: BrowserWindow | null = null;
let borderWindow: BrowserWindow | null = null;
let popoverWindow: BrowserWindow | null = null;
let pickerWindow: BrowserWindow | null = null;
let isPickingArea = false;
let leftMouseDown = false;

function toYUp(p: Point): Point { return { x: p.x, y: -p.y }; }
function toDip(yUp: Point): Point { return { x: yUp.x, y: -yUp.y }; }

/** Converts stored top-left DIP petArea into the Y-up Cocoa-like coordinate space of CatStateMachine. */
function petAreaToState(r: Rect | null): Rect | null {
  if (!r) return null;
  return { x: r.x, y: -(r.y + r.height), width: r.width, height: r.height };
}

function panelSizeFor(s: AppSettingsData): number {
  return Math.ceil(PANEL_BASE * Math.max(0.75, s.sizeScale));
}

function createCatWindow(s: AppSettingsData): BrowserWindow {
  const size = panelSizeFor(s);
  const w = new BrowserWindow({
    width: size,
    height: size,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    closable: false,
    skipTaskbar: true,
    focusable: false,
    alwaysOnTop: true,
    hasShadow: false,
    thickFrame: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  w.setAlwaysOnTop(true, 'screen-saver');
  w.setIgnoreMouseEvents(true, { forward: true });
  w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  w.setMenu(null);
  void w.loadFile(path.join(__dirname, '../renderer/cat.html'));
  w.on('close', (e) => { if (!isQuitting) e.preventDefault(); });
  w.once('ready-to-show', () => { w.showInactive(); });
  return w;
}

function ensureBorderWindow(): BrowserWindow {
  if (borderWindow && !borderWindow.isDestroyed()) return borderWindow;
  const b = new BrowserWindow({
    width: 300, height: 220,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    focusable: false,
    alwaysOnTop: true,
    hasShadow: false,
    thickFrame: false,
  });
  b.setAlwaysOnTop(true, 'screen-saver');
  b.setIgnoreMouseEvents(true, { forward: true });
  b.setMenu(null);
  void b.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
    `<!doctype html><html><head><style>
      html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent}
      .box{position:fixed;inset:2px;border:2px dashed rgba(239,190,74,0.72);border-radius:12px}
      .tag{position:fixed;top:6px;left:10px;font:600 11px "Segoe UI",sans-serif;color:rgba(239,190,74,0.85)}
    </style></head><body><div class="box"></div><div class="tag">Desktop pet area</div></body></html>`,
  ));
  return b;
}

function syncBorderWindow(s: AppSettingsData): void {
  const show = s.isEnabled && s.followMode === 'pet' && s.showPetAreaBorder && s.petArea !== null && !isPickingArea;
  if (!show || !s.petArea) {
    if (borderWindow && !borderWindow.isDestroyed()) borderWindow.hide();
    return;
  }
  const b = ensureBorderWindow();
  const r = s.petArea;
  const bounds = { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
  const cur = b.getBounds();
  if (cur.x !== bounds.x || cur.y !== bounds.y || cur.width !== bounds.width || cur.height !== bounds.height) {
    b.setBounds(bounds, false);
  }
  if (!b.isVisible()) b.showInactive();
}

function togglePopover(): void {
  if (!popoverWindow || popoverWindow.isDestroyed()) return;
  if (popoverWindow.isVisible()) {
    popoverWindow.hide();
    return;
  }
  positionPopover();
  popoverWindow.show();
  popoverWindow.focus();
}

function positionPopover(): void {
  if (!popoverWindow || !tray) return;
  const tb = tray.getBounds();
  const size = popoverWindow.getSize();
  const pw = size[0], ph = size[1];
  const display = screen.getDisplayNearestPoint({ x: tb.x + tb.width / 2, y: tb.y + tb.height / 2 });
  const wa = display.workArea;
  let x = Math.round(tb.x + tb.width / 2 - pw / 2);
  x = Math.max(wa.x + 8, Math.min(wa.x + wa.width - pw - 8, x));
  const below = tb.y < wa.y + wa.height / 2;
  const y = below ? Math.round(tb.y + tb.height + 6) : Math.round(tb.y - ph - 6);
  popoverWindow.setPosition(x, y, false);
}

function createPopoverWindow(): BrowserWindow {
  const w = new BrowserWindow({
    width: 340,
    height: 668,
    show: false,
    frame: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: true,
    backgroundColor: '#1b1b20',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  w.setMenu(null);
  void w.loadFile(path.join(__dirname, '../renderer/popover.html'));
  w.on('blur', () => {
    if (!isPickingArea && !isQuitting) w.hide();
  });
  w.on('close', (e) => { if (!isQuitting) e.preventDefault(); });
  return w;
}

function broadcastSettings(): void {
  const s = settingsStore.get();
  if (popoverWindow && !popoverWindow.isDestroyed()) popoverWindow.webContents.send('settings:changed', s);
}

function applySettings(prev: AppSettingsData, next: AppSettingsData): void {
  // Launch-at-login (Windows registry Run entry).
  if (process.platform === 'win32' && prev.launchAtLogin !== next.launchAtLogin) {
    try { app.setLoginItemSettings({ openAtLogin: next.launchAtLogin }); } catch { /* ignore */ }
  }
  // Pet mode defaults & containment box.
  if (next.followMode === 'pet') {
    if (!next.petArea) {
      const cursor = screen.getCursorScreenPoint();
      const disp = screen.getDisplayNearestPoint(cursor);
      next.petArea = defaultPetAreaScreenDIP({ ...disp.workArea });
      settingsStore.update({ petArea: next.petArea });
      broadcastSettings();
    }
  }
  stateMachine.config = new CatBehaviorConfig({
    reactToVolume: next.reactToVolume,
    reactToShake: next.reactToShake,
    reactToScroll: next.reactToScroll,
    idleSleepEnabled: next.idleSleepEnabled,
  });
  stateMachine.petArea = next.followMode === 'pet' ? petAreaToState(next.petArea) : null;
  stateMachine.followMode = next.followMode;

  if (catWindow && !catWindow.isDestroyed()) {
    const size = panelSizeFor(next);
    const b = catWindow.getBounds();
    if (b.width !== size) catWindow.setBounds({ x: b.x, y: b.y, width: size, height: size }, false);
    if (!next.isEnabled && catWindow.isVisible()) catWindow.hide();
    else if (next.isEnabled && !catWindow.isVisible()) catWindow.showInactive();
  }
  syncBorderWindow(next);
}

function openAreaPicker(): void {
  if (pickerWindow && !pickerWindow.isDestroyed()) return;
  isPickingArea = true;
  if (popoverWindow) popoverWindow.hide();
  if (borderWindow && borderWindow.isVisible()) borderWindow.hide();

  const cursor = screen.getCursorScreenPoint();
  const disp = screen.getDisplayNearestPoint(cursor);
  const b = disp.bounds;
  const w = new BrowserWindow({
    x: b.x, y: b.y, width: b.width, height: b.height,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    thickFrame: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  pickerWindow = w;
  w.setAlwaysOnTop(true, 'screen-saver');
  w.setMenu(null);
  void w.loadFile(path.join(__dirname, '../renderer/picker.html'), {
    query: { bx: String(b.x), by: String(b.y) },
  });
  w.on('closed', () => {
    isPickingArea = false;
    if (pickerWindow === w) pickerWindow = null;
    syncBorderWindow(settingsStore.get());
  });
}

function resolveIcon(name: string): Electron.NativeImage {
  const p = path.join(__dirname, '..', 'icon.png');
  if (fs.existsSync(p)) return nativeImage.createFromPath(p);
  // Fallback tiny 16x16 amber square PNG (base64) if icon missing.
  const b64 = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAHUlEQVR4nGP4z8DAwMDAxMDEwMCAAcYgAUhCACAwAAACAwEBAAYBAAAAAElFTkSuQmCC';
  void name;
  return nativeImage.createFromBuffer(Buffer.from(b64, 'base64'));
}

function createTray(): void {
  const icon = resolveIcon('tray');
  tray = new Tray(icon);
  tray.setToolTip('CatCursor');
  const menu = Menu.buildFromTemplate([
    { label: 'Show settings', click: () => togglePopover() },
    { type: 'separator' },
    {
      label: 'Desktop pet mode',
      type: 'checkbox',
      checked: settingsStore.get().followMode === 'pet',
      click: () => {
        const cur = settingsStore.get();
        const nextMode = cur.followMode === 'pet' ? 'onPointer' : 'pet';
        applySettingsUpdate({ followMode: nextMode });
      },
    },
    { label: 'Pause / Resume (Ctrl+Alt+P pet mode)', click: () => togglePause() },
    { type: 'separator' },
    { label: 'Quit CatCursor', click: () => quitApp() },
  ]);
  tray.setContextMenu(menu);
  tray.on('click', () => togglePopover());
}

function applySettingsUpdate(patch: Partial<AppSettingsData>): AppSettingsData {
  const prev = settingsStore.get();
  const next = settingsStore.update(patch);
  applySettings(prev, next);
  broadcastSettings();
  return next;
}

function togglePause(): void {
  applySettingsUpdate({ isEnabled: !settingsStore.get().isEnabled });
}

function quitApp(): void {
  isQuitting = true;
  globalShortcut.unregisterAll();
  hookManager?.stop();
  // Explicitly destroy overlay windows so non-closable panels never block app.quit().
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.destroy();
  }
  app.quit();
}

function registerIpc(): void {
  ipcMain.handle('settings:get', () => settingsStore.get());
  ipcMain.handle('settings:patch', (_e, patch: Partial<AppSettingsData>) => applySettingsUpdate(patch));
  ipcMain.handle('sounds:load', () => {
    const dir = path.join(__dirname, '..', 'sounds');
    const out: Record<string, Uint8Array> = {};
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir)) {
        if (f.endsWith('.mp3')) out[path.basename(f, '.mp3')] = new Uint8Array(fs.readFileSync(path.join(dir, f)));
      }
    }
    return out;
  });
  ipcMain.on('clip:trigger', (_e, clip: CatClip) => {
    stateMachine.triggerManualClip(clip);
    if (!settingsStore.get().isEnabled) applySettingsUpdate({ isEnabled: true });
  });
  ipcMain.on('app:togglePause', () => togglePause());
  ipcMain.on('app:quit', () => quitApp());
  ipcMain.on('popover:close', () => { if (popoverWindow) popoverWindow.hide(); });
  ipcMain.on('pet:pickArea', () => openAreaPicker());
  ipcMain.on('pet:resetArea', () => {
    const wa = screen.getPrimaryDisplay().workArea;
    applySettingsUpdate({ petArea: defaultPetAreaScreenDIP({ ...wa }), followMode: 'pet' });
  });
  ipcMain.on('picker:result', (e, payload: { rect: Rect | null }) => {
    if (!pickerWindow || e.sender !== pickerWindow.webContents) return;
    const rect = payload?.rect ?? null;
    if (pickerWindow) pickerWindow.close();
    if (rect) applySettingsUpdate({ petArea: rect, followMode: 'pet' });
    else syncBorderWindow(settingsStore.get());
  });
}

function startFrameLoop(): void {
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    const dt = Math.min(0.05, Math.max(1 / 240, (now - last) / 1000));
    last = now;

    const s = settingsStore.get();
    if (!catWindow || catWindow.isDestroyed()) return;

    // Always feed cursor so the cat wakes cleanly when unpaused.
    const cursorDip = screen.getCursorScreenPoint();
    const cursorYUp = toYUp(cursorDip);
    const ppu = BASE_PPU * s.sizeScale;

    stateMachine.updatePointer(cursorYUp, s.followMode, ppu);
    stateMachine.petArea = s.followMode === 'pet' ? petAreaToState(s.petArea) : null;

    if (s.isEnabled) {
      if (leftMouseDown) stateMachine.handleLeftDrag(cursorYUp);
      const snap = stateMachine.tick(dt);

      const centerDip = toDip(snap.position);
      const size = panelSizeFor(s);
      const wx = Math.round(centerDip.x - size / 2);
      const wy = Math.round(centerDip.y - size / 2);
      const b = catWindow.getBounds();
      if (b.x !== wx || b.y !== wy || b.width !== size) {
        catWindow.setBounds({ x: wx, y: wy, width: size, height: size }, false);
      }
      if (!catWindow.isVisible()) catWindow.showInactive();

      const payload: FramePayload = {
        pose: snap.pose,
        yaw: snap.yaw,
        coat: s.coat,
        sizeScale: s.sizeScale,
        showBones: s.showBones,
        clip: snap.clip,
        active: true,
        soundEnabled: s.soundEnabled,
        soundVolume: s.soundVolume,
        cues: snap.soundCues,
      };
      if (!catWindow.webContents.isDestroyed()) catWindow.webContents.send('frame:update', payload);
    } else {
      if (!catWindow.webContents.isDestroyed()) {
        catWindow.webContents.send('frame:update', {
          pose: CatPose.rest(), yaw: 0, coat: s.coat, sizeScale: s.sizeScale,
          showBones: s.showBones, clip: 'idle', active: false, soundEnabled: s.soundEnabled, soundVolume: 0, cues: [],
        } satisfies FramePayload);
      }
    }
  }, 1000 / 60);
  timer.unref();
}

function setupMouseHooks(): void {
  hookManager = new WinHookManager({
    onMouseDown(x, y, button) {
      const dip = screen.screenToDipPoint({ x, y });
      if (isPickingArea) return;
      // Ignore clicks inside our own popover so adjusting sliders never startles the cat.
      if (popoverWindow && popoverWindow.isVisible()) {
        const b = popoverWindow.getBounds();
        if (dip.x >= b.x && dip.x <= b.x + b.width && dip.y >= b.y && dip.y <= b.y + b.height) return;
      }
      const yUp = toYUp(dip);
      stateMachine.updatePointer(yUp, settingsStore.get().followMode, BASE_PPU * settingsStore.get().sizeScale);
      if (button === 0) { leftMouseDown = true; stateMachine.handleLeftClick(yUp); }
      else if (button === 2) stateMachine.handleRightClick();
      else if (button === 1) stateMachine.handleMiddleClick();
    },
    onMouseUp(_x, _y, button) {
      if (button === 0) { leftMouseDown = false; stateMachine.handleLeftUp(); }
    },
    onWheel(_x, _y, delta) {
      if (isPickingArea) return;
      stateMachine.handleScroll(0, (delta / 120) * 8, false, false);
    },
    onVolume(value, muted) {
      stateMachine.handleVolumeChange(value, muted);
    },
  });
  hookManager.start(app.getAppPath(), process.resourcesPath);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => { if (popoverWindow) togglePopover(); });
  app.whenReady().then(() => {
    app.setAppUserModelId('com.sunyi00.catcursor');
    settingsStore = new SettingsStore(app.getPath('userData'));

    const s0 = settingsStore.get();
    const cursorYUp = toYUp(screen.getCursorScreenPoint());
    stateMachine = new CatStateMachine({
      initialPosition: cursorYUp,
      followMode: s0.followMode,
      pixelsPerUnit: BASE_PPU * s0.sizeScale,
      config: {
        reactToVolume: s0.reactToVolume,
        reactToShake: s0.reactToShake,
        reactToScroll: s0.reactToScroll,
        idleSleepEnabled: s0.idleSleepEnabled,
      } as Partial<CatBehaviorConfig>,
    });
    stateMachine.petArea = s0.followMode === 'pet' ? petAreaToState(s0.petArea) : null;

    registerIpc();
    catWindow = createCatWindow(s0);
    popoverWindow = createPopoverWindow();
    createTray();
    applySettings(s0, s0);
    setupMouseHooks();
    startFrameLoop();

    globalShortcut.register('Control+Alt+P', () => {
      const cur = settingsStore.get();
      const nextMode = cur.followMode === 'pet' ? 'onPointer' : 'pet';
      applySettingsUpdate({ followMode: nextMode });
    });

    try { app.setLoginItemSettings({ openAtLogin: settingsStore.get().launchAtLogin }); } catch { /* unsupported in some dev environments */ }
    if (process.env.CAT_SMOKE_OUT) void runSmokeTest(process.env.CAT_SMOKE_OUT);
  });
}

app.on('before-quit', () => {
  isQuitting = true;
  hookManager?.stop();
  globalShortcut.unregisterAll();
});
app.on('window-all-closed', () => { /* keep tray app alive */ });


/** Optional headless-friendly self-check used by scripts/smoke script (`CAT_SMOKE_OUT=/dir`). */
async function runSmokeTest(outDir: string): Promise<void> {
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  try {
    fs.mkdirSync(outDir, { recursive: true });
    await sleep(2500);
    const s1 = applySettingsUpdate({ coat: 'dayu', isEnabled: true, followMode: 'onPointer' });
    if (catWindow) catWindow.showInactive();
    stateMachine.triggerManualClip('meow');
    await sleep(700);
    const catImg = catWindow ? await catWindow.webContents.capturePage() : null;
    if (catImg) fs.writeFileSync(path.join(outDir, 'cat-dayu.png'), catImg.toPNG());

    applySettingsUpdate({ coat: 'orange', sizeScale: 1.2 });
    await sleep(500);
    const catImg2 = catWindow ? await catWindow.webContents.capturePage() : null;
    if (catImg2) fs.writeFileSync(path.join(outDir, 'cat-orange.png'), catImg2.toPNG());

    if (popoverWindow) {
      positionPopover();
      popoverWindow.show();
      await sleep(800);
      const popImg = await popoverWindow.webContents.capturePage();
      fs.writeFileSync(path.join(outDir, 'popover.png'), popImg.toPNG());
      popoverWindow.hide();
    }

    const audioLoaded = catWindow
      ? await catWindow.webContents.executeJavaScript('window.__soundLoadedCount ?? -1')
      : -1;
    applySettingsUpdate({ followMode: 'pet' });
    await sleep(600);
    const petS = settingsStore.get();
    const borderVisible = borderWindow ? borderWindow.isVisible() : false;
    fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify({
      ok: true,
      petAreaCreated: petS.petArea !== null,
      borderVisible,
      catPngBytes: catImg ? catImg.toPNG().length : 0,
      catOrangePngBytes: catImg2 ? catImg2.toPNG().length : 0,
      audioLoaded,
      followMode: s1.followMode,
      settingsPersisted: fs.existsSync(path.join(app.getPath('userData'), 'catcursor-settings.json')),
    }, null, 2));
  } catch (e) {
    fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify({ ok: false, error: String(e) }));
  } finally {
    quitApp();
    setTimeout(() => app.exit(0), 800).unref();
  }
}
