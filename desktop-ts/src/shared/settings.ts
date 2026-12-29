import { CatCoat, CursorFollowMode, PointerDotStyle, Rect } from '../core/types';

export interface AppSettingsData {
  isEnabled: boolean;
  coat: CatCoat;
  sizeScale: number;
  followMode: CursorFollowMode;
  pointerDotStyle: PointerDotStyle;
  soundEnabled: boolean;
  soundVolume: number;
  reactToVolume: boolean;
  reactToShake: boolean;
  reactToScroll: boolean;
  idleSleepEnabled: boolean;
  showBones: boolean;
  petArea: Rect | null;
  showPetAreaBorder: boolean;
  launchAtLogin: boolean;
}

export const DEFAULT_SETTINGS: AppSettingsData = {
  isEnabled: true,
  coat: 'black',
  sizeScale: 1.0,
  followMode: 'onPointer',
  pointerDotStyle: 'classic',
  soundEnabled: true,
  soundVolume: 0.65,
  reactToVolume: true,
  reactToShake: true,
  reactToScroll: true,
  idleSleepEnabled: true,
  showBones: false,
  petArea: null,
  showPetAreaBorder: true,
  launchAtLogin: false,
};

export function sanitizeSettings(raw: Partial<AppSettingsData>): AppSettingsData {
  const s = { ...DEFAULT_SETTINGS, ...raw };
  const coats: CatCoat[] = ['black', 'orange', 'tuxedo', 'white', 'gray', 'dayu'];
  const modes: CursorFollowMode[] = ['onPointer', 'companion', 'pet'];
  const dots: PointerDotStyle[] = ['off', 'classic', 'laser'];
  if (!coats.includes(s.coat)) s.coat = 'black';
  if (!modes.includes(s.followMode)) s.followMode = 'onPointer';
  if (!dots.includes(s.pointerDotStyle)) s.pointerDotStyle = 'classic';
  s.sizeScale = Math.min(1.6, Math.max(0.6, Number(s.sizeScale) || 1));
  s.soundVolume = Math.min(1, Math.max(0, Number(s.soundVolume) ?? 0.65));
  if (s.petArea) {
    const { x, y, width, height } = s.petArea;
    if (![x, y, width, height].every(Number.isFinite) || width < 60 || height < 60) s.petArea = null;
  }
  return s;
}

/** Default roaming box in top-left screen DIP coordinates (lower third of a work area). */
export function defaultPetAreaScreenDIP(workArea: Rect): Rect {
  const w = Math.min(workArea.width * 0.45, 480);
  const h = Math.min(workArea.height * 0.40, 340);
  const x = Math.round(workArea.x + (workArea.width - w) * 0.5);
  const y = Math.round(workArea.y + workArea.height - h - (workArea.height * 0.14));
  return { x, y, width: Math.round(w), height: Math.round(h) };
}
