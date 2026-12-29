export const ALL_CLIPS = [
  'idle', 'walk', 'run', 'sit', 'loading', 'lieDown', 'sleep', 'wakeUp',
  'leftPaw', 'rightPaw', 'bothPaws', 'drag', 'spinAndFall', 'purrAndTurn',
  'stretch', 'meow', 'roll',
] as const;

export type CatClip = (typeof ALL_CLIPS)[number];

export interface CatClipMeta {
  rawValue: CatClip;
  displayName: string;
  duration: number;
  frameCount: number;
  loops: boolean;
}

export const CAT_CLIP_META: Record<CatClip, CatClipMeta> = {
  idle: { rawValue: 'idle', displayName: 'Idle', duration: 4.0, frameCount: 32, loops: true },
  walk: { rawValue: 'walk', displayName: 'Walk', duration: 0.72, frameCount: 16, loops: true },
  run: { rawValue: 'run', displayName: 'Run', duration: 0.44, frameCount: 12, loops: true },
  sit: { rawValue: 'sit', displayName: 'Sit', duration: 4.0, frameCount: 32, loops: true },
  loading: { rawValue: 'loading', displayName: 'Loading', duration: 3.2, frameCount: 32, loops: true },
  lieDown: { rawValue: 'lieDown', displayName: 'Lie down', duration: 2.1, frameCount: 32, loops: false },
  sleep: { rawValue: 'sleep', displayName: 'Sleep', duration: 3.6, frameCount: 32, loops: true },
  wakeUp: { rawValue: 'wakeUp', displayName: 'Wake up', duration: 2.8, frameCount: 42, loops: false },
  leftPaw: { rawValue: 'leftPaw', displayName: 'Left paw', duration: 0.42, frameCount: 16, loops: false },
  rightPaw: { rawValue: 'rightPaw', displayName: 'Right paw', duration: 0.42, frameCount: 16, loops: false },
  bothPaws: { rawValue: 'bothPaws', displayName: 'Both paws', duration: 0.52, frameCount: 20, loops: false },
  drag: { rawValue: 'drag', displayName: 'Drag', duration: 0.72, frameCount: 16, loops: true },
  spinAndFall: { rawValue: 'spinAndFall', displayName: 'Spin and fall', duration: 3.6, frameCount: 48, loops: false },
  purrAndTurn: { rawValue: 'purrAndTurn', displayName: 'Purr and turn', duration: 2.6, frameCount: 40, loops: false },
  stretch: { rawValue: 'stretch', displayName: 'Stretch', duration: 2.8, frameCount: 24, loops: true },
  meow: { rawValue: 'meow', displayName: 'Meow', duration: 1.1, frameCount: 28, loops: false },
  roll: { rawValue: 'roll', displayName: 'Roll', duration: 0.64, frameCount: 24, loops: true },
};

export const ALL_COATS = ['black', 'orange', 'tuxedo', 'white', 'gray', 'dayu'] as const;
export type CatCoat = (typeof ALL_COATS)[number];

export const CAT_COAT_DISPLAY_NAME: Record<CatCoat, string> = {
  black: 'Black',
  orange: 'Orange',
  tuxedo: 'Tuxedo',
  white: 'Snow',
  gray: 'Tabby',
  dayu: 'Dayu',
};

export type CursorFollowMode = 'onPointer' | 'companion' | 'pet';

export const CURSOR_FOLLOW_DISPLAY_NAME: Record<CursorFollowMode, string> = {
  onPointer: 'On cursor',
  companion: 'Companion',
  pet: 'Desktop pet',
};

export function followOffsetPoints(mode: CursorFollowMode): Point {
  switch (mode) {
    case 'onPointer': return { x: 0, y: 0 };
    case 'companion': return { x: 28, y: -22 };
    case 'pet': return { x: 0, y: 0 };
  }
}

export type PointerDotStyle = 'off' | 'classic' | 'laser';

export interface Point {
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function pt(x: number, y: number): Point {
  return { x, y };
}

export function rect(x: number, y: number, width: number, height: number): Rect {
  return { x, y, width, height };
}

export const CGRect = {
  zero: (): Rect => ({ x: 0, y: 0, width: 0, height: 0 }),
  minX: (r: Rect): number => Math.min(r.x, r.x + r.width),
  maxX: (r: Rect): number => Math.max(r.x, r.x + r.width),
  minY: (r: Rect): number => Math.min(r.y, r.y + r.height),
  maxY: (r: Rect): number => Math.max(r.y, r.y + r.height),
  midX: (r: Rect): number => r.x + r.width / 2,
  midY: (r: Rect): number => r.y + r.height / 2,
  width: (r: Rect): number => r.width,
  height: (r: Rect): number => r.height,
  insetBy: (r: Rect, dx: number, dy = dx): Rect => ({
    x: r.x + dx,
    y: r.y + dy,
    width: r.width - 2 * dx,
    height: r.height - 2 * dy,
  }),
  contains: (r: Rect, p: Point): boolean =>
    p.x >= CGRect.minX(r) && p.x <= CGRect.maxX(r) && p.y >= CGRect.minY(r) && p.y <= CGRect.maxY(r),
  intersection: (a: Rect, b: Rect): Rect | null => {
    const x = Math.max(a.x, b.x);
    const y = Math.max(a.y, b.y);
    const r = Math.min(a.x + a.width, b.x + b.width);
    const t = Math.min(a.y + a.height, b.y + b.height);
    if (r <= x || t <= y) return null;
    return { x, y, width: r - x, height: t - y };
  },
};

export type CatExpression =
  | 'neutral' | 'blink' | 'happy' | 'sleepy' | 'asleep' | 'meow' | 'dizzy' | 'loading';

export type CatSoundCue =
  | { type: 'meow'; pitch: number }
  | { type: 'purr' }
  | { type: 'pawTap'; intensity: number }
  | { type: 'spinDizzy' }
  | { type: 'rollWhoosh' }
  | { type: 'wakeStretch' };

export interface CatFXState {
  zzz: number;
  hearts: number;
  stars: number;
  impactL: number;
  impactR: number;
  purr: number;
  meow: number;
  loud: number;
  boil: number;
  phase: number;
}

export function makeFXState(partial: Partial<CatFXState> = {}): CatFXState {
  return {
    zzz: 0, hearts: 0, stars: 0, impactL: 0, impactR: 0,
    purr: 0, meow: 0, loud: 1, boil: 0, phase: 0,
    ...partial,
  };
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}
