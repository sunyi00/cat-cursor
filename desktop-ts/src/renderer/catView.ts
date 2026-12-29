import { drawCat } from '../core/renderer';
import { Canvas2DCtx2D } from '../core/ctx2d';
import type { CatPose } from '../core/pose';
import { SoundEngine } from './soundEngine';
import type { FramePayload } from '../preload/index';

declare global {
  interface Window { catApi: import('../preload/index').CatPreloadApi }
}

const canvas = document.getElementById('cat') as HTMLCanvasElement;
const sound = new SoundEngine();

async function boot(): Promise<void> {
  const rawFiles = await window.catApi.loadSounds();
  try {
    await sound.init(rawFiles);
  } catch (err) {
    console.error('Audio init failed', err);
  }

  window.catApi.onFrame((frame: FramePayload) => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    const dpr = window.devicePixelRatio || 1;
    const bw = Math.round(w * dpr);
    const bh = Math.round(h * dpr);
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw;
      canvas.height = bh;
    }
    const raw = canvas.getContext('2d');
    if (!raw) return;
    raw.save();
    raw.setTransform(1, 0, 0, 1, 0, 0);
    raw.clearRect(0, 0, bw, bh);
    raw.restore();

    if (frame.active) {
      const ctx = new Canvas2DCtx2D(raw, w, h, dpr);
      drawCat(ctx, { x: 0, y: 0, width: w, height: h }, frame.pose as CatPose, frame.yaw, 46.0 * frame.sizeScale, {
        coat: frame.coat,
        showBones: frame.showBones,
        showShadow: true,
        showPlatform: false,
      });
    }

    // Mirrors AppDelegate.stepFrame cue routing: loops & fall/drop/rub are handled inside syncState.
    sound.enabled = frame.soundEnabled;
    sound.masterVolume = frame.soundVolume;
    for (const cue of frame.cues ?? []) {
      if (cue.type === 'meow' || cue.type === 'pawTap' || cue.type === 'wakeStretch') sound.play(cue);
    }
    sound.syncState(frame.clip, frame.coat, frame.active);
  });
}

void boot();
