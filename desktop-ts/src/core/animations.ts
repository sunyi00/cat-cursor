import { CatClip, CAT_CLIP_META, makeFXState } from './types';
import { CatPose, LegTarget, clonePose, mirroredPoseX } from './pose';

/**
 * Procedural 3D animation clip evaluator ported 1:1 from CatAnimations.swift (`clips.js`).
 *
 * Public API notes:
 * - `evaluate(clip, progress, yaw = -45 * PI/180, ambientTime = 0)` takes positional arguments
 *   matching the Swift signature's order and defaults (`ambientTime` is accepted for
 *   compatibility and unused by deterministic clips).
 * - `blend(a, b, weight)` clamps weight to [0, 1] and always returns a fresh pose.
 * - `evaluateSitStandUpAnticipation(weight)` corresponds to Swift `weight:` label.
 * - `evalStretchAt(q, height = 0)` evaluates the stretch pose at target paw height.
 * - `meowEnvelope(q)` returns the meow loudness envelope.
 * - `applyScream(pose, env, loudness, clockSec)` mutates `pose` in place (Swift `inout`).
 * - `evaluateRoll(angle, curl, landingBounce = 0)` evaluates scroll-driven roll
 *   (Swift labels `angle:`, `curl:`, `landingBounce:`).
 */

const deg: number = Math.PI / 180.0;
const tau: number = Math.PI * 2.0;
const defaultPreviewYaw: number = -45.0 * (Math.PI / 180.0);

/** Normalized progress where `lieDown` is seated in `sitBase` before lowering to sleep. */
export const lieDownSeatedProgress = 0.36;

/**
 * Evaluates a `CatPose` for any clip at normalized phase `progress` (`0.0 ... 1.0`).
 * Progress is wrapped for looping clips and clamped for one-shots.
 */
export function evaluate(
  clip: CatClip,
  progress: number,
  yaw: number = defaultPreviewYaw,
  ambientTime: number = 0,
): CatPose {
  void ambientTime;
  const t = CAT_CLIP_META[clip].loops ? frac(progress) : clamp(progress, 0.0, 1.0);

  switch (clip) {
    case 'idle':
      return evalIdle(t);
    case 'walk':
      return evalWalk(t);
    case 'run':
      return evalRun(t);
    case 'sit':
      return evalSit(t);
    case 'loading':
      return evalLoading(t);
    case 'lieDown':
      return evalLieDown(t);
    case 'sleep':
      return evalSleep(t);
    case 'wakeUp':
      return evalWake(t);
    case 'leftPaw':
      return evalPawLeft(t, yaw);
    case 'rightPaw':
      return evalPawRight(t, yaw);
    case 'bothPaws':
      return evalPawBoth(t, yaw);
    case 'drag':
      return evalDrag(t);
    case 'spinAndFall':
      return evalSpinFall(t);
    case 'purrAndTurn':
      return evalPurr360(t);
    case 'stretch':
      return evalStretch(t);
    case 'meow':
      return evalMeow(t);
    case 'roll':
      return evalRollCycle(t);
  }
}

/** Interpolates smoothly between two poses (`CatPose.lerp`), returning a freshly-owned pose. */
export function blend(a: CatPose, b: CatPose, weight: number): CatPose {
  const w = clamp(weight, 0.0, 1.0);
  if (w <= 0.0005) return clonePose(a);
  if (w >= 0.9995) return clonePose(b);
  return CatPose.lerp(a, b, w);
}

/** Subtle stand-up perk-up anticipation when exiting Sit on a micro-move. */
export function evaluateSitStandUpAnticipation(weight: number): CatPose {
  const w = clamp(weight, 0.0, 1.0);
  const p = clonePose(idleZero);
  p.pelvis.y += 1.5;
  p.chest.y -= 2.0;
  p.chest.z += 3.0;
  p.head.y -= 3.0;
  p.head.z += 3.5;
  p.head.pitch += 4.0 * deg;
  p.tail.lift = 18.0 * deg;
  p.tail.curlUp = 20.0 * deg;
  return blend(idleZero, p, w);
}

/** Exact `CatClips.stretchAt(q, height)` (`$A` in `clips.js`). */
export function evalStretchAt(q: number, height: number = 0): CatPose {
  const c = clamp(height / 34.0);
  const a = 0.5 - 0.5 * cosTau(2.0 * q);
  const b = 0.5 - 0.5 * cosTau(q);
  const p = over(idleZero, (v) => {
    v.pelvis = { x: 0, y: 32.0 - 2.0 * c, z: -20.0 - 1.5 * b, roll: 0 };
    v.chest = { x: 0, y: 15.5 + 8.0 * c + 0.6 * a, z: 11.0 - b, roll: 0 };
    v.head = {
      x: 0,
      y: 32.0 + 27.0 * c + 0.8 * a,
      z: 21.0 - 9.0 * c - b,
      yaw: 0,
      pitch: (4.0 - 2.0 * c) * deg,
      roll: 3.0 * deg * sinTau(q),
    };
    v.earL = { pitch: 14.0 * deg, splay: 8.0 * deg };
    v.earR = { pitch: 14.0 * deg, splay: 8.0 * deg };
    v.tail.lift = 74.0 * deg;
    v.tail.curlUp = 34.0 * deg;
    v.tail.side = 12.0 * deg * sinTau(q);
    v.tail.curlSide = 34.0 * deg * sinTau(q - 0.14);
  });
  p.legFL = { x: 6.5 - c, y: height, z: pawReachZ, curl: 0 };
  p.legFR = { x: -(6.5 - c), y: height, z: pawReachZ, curl: 0 };
  p.legBL.z = -22;
  p.legBR.z = -22;
  p.eyes.open = 1.0 - bump(q, 0.5, 0.05);
  return p;
}

export function meowEnvelope(q: number): number {
  return ss(0.03, 0.17, q) * (1.0 - ss(0.72, 0.95, q)) - 0.16 * bump(q, 0.03, 0.05);
}

/**
 * Layers expressive meow facial/posture animation and speech bubble onto `pose`,
 * mutating it in place (`scream` in `clips.js`).
 */
export function applyScream(
  pose: CatPose,
  rawEnv: number,
  loudness: number,
  clockSec: number,
): void {
  const c = rawEnv * (0.6 + 0.4 * loudness);
  const clamped = clamp(rawEnv);
  const posLoud = Math.max(0.0, rawEnv) * loudness;

  pose.pelvis.y += -1.5 * c;
  pose.chest.y += 3.0 * c;
  pose.chest.z += 1.5 * c;
  pose.head.y += 6.0 * c;
  pose.head.z += 3.0 * c;
  pose.head.pitch += -19.0 * deg * c;
  pose.earL.pitch += 20.0 * deg * c;
  pose.earL.splay += 16.0 * deg * c;
  pose.earR.pitch += 20.0 * deg * c;
  pose.earR.splay += 16.0 * deg * c;
  pose.tail.lift += 16.0 * deg * c;
  pose.tail.curlUp += -22.0 * deg * c;

  pose.mouth.open = Math.max(pose.mouth.open, clamped * (0.62 + 0.38 * loudness) * (1.0 + 0.07 * Math.sin(clockSec * 41.0)));
  pose.head.x += 0.5 * posLoud * Math.sin(clockSec * 67.0);
  pose.head.roll += 1.6 * deg * posLoud * Math.sin(clockSec * 53.0);
  pose.eyes.happy = Math.max(pose.eyes.happy, ss(0.3, 0.7, rawEnv));
  pose.fx.meow = Math.max(pose.fx.meow, clamped);
  pose.fx.loud = loudness;
  pose.fx.boil = Number(Math.floor(clockSec * 7.0) % 3);
}

/** Evaluates continuous scroll-driven 3D roll with smooth curl-in/out between standing and `rollBase`. */
export function evaluateRoll(angle: number, rawCurl: number, landingBounce: number = 0): CatPose {
  const curl = clamp(rawCurl, 0.0, 1.0);
  const q = frac(angle / tau);
  const rolled = evalRollCycle(q);
  if (curl >= 0.995) return rolled;

  const base = clonePose(idleZero);
  if (landingBounce > 0.01) {
    const b = Math.sin(Math.min(1.0, landingBounce) * Math.PI);
    base.root.squash = 1.0 - 0.05 * b;
    base.tail.lift = mix(base.tail.lift, 16.0 * deg, b);
    base.tail.curlUp = mix(base.tail.curlUp, 18.0 * deg, b);
  }
  return CatPose.lerp(base, rolled, ss(0.0, 1.0, curl));
}

// MARK: - Math Helpers (Exact `clips.js` primitives)

function sinTau(q: number): number {
  return Math.sin(q * tau);
}

function cosTau(q: number): number {
  return Math.cos(q * tau);
}

function clamp(q: number, lo: number = 0.0, hi: number = 1.0): number {
  return q < lo ? lo : q > hi ? hi : q;
}

function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function ss(e0: number, e1: number, x: number): number {
  const u = clamp((x - e0) / (e1 - e0), 0.0, 1.0);
  return u * u * (3.0 - 2.0 * u);
}

function frac(q: number): number {
  return q - Math.floor(q);
}

function bump(q: number, center: number, halfW: number): number {
  const a = Math.abs(q - center) / halfW;
  return a >= 1.0 ? 0.0 : (1.0 + Math.cos(a * Math.PI)) * 0.5;
}

function win(q: number, start: number, end: number, ramp: number): number {
  return ss(start, start + ramp, q) * (1.0 - ss(end - ramp, end, q));
}

function over(base: CatPose, mutate: (p: CatPose) => void): CatPose {
  const copy = clonePose(base);
  mutate(copy);
  return copy;
}

// MARK: - Monotone Cubic Hermite Keyframe Sequencer (`Iq` in `clips.js`)

enum PosePart {
  root = 0,
  pelvis,
  chest,
  head,
  earL,
  earR,
  legFL,
  legFR,
  legBL,
  legBR,
  tail,
  eyes,
  mouth,
  spinner,
  shadow,
  fx,
}

const POSE_PART_COUNT = 16;

/** Flat 70-channel serialization of `CatPose` preserving exact part groupings for follow-through lag. */
export function packPose(p: CatPose): number[] {
  return [
    p.root.x, p.root.y, p.root.z, p.root.yaw, p.root.pitch, p.root.roll, p.root.pivotY, p.root.squash,
    p.pelvis.x, p.pelvis.y, p.pelvis.z, p.pelvis.roll,
    p.chest.x, p.chest.y, p.chest.z, p.chest.roll,
    p.head.x, p.head.y, p.head.z, p.head.yaw, p.head.pitch, p.head.roll,
    p.earL.pitch, p.earL.splay,
    p.earR.pitch, p.earR.splay,
    p.legFL.x, p.legFL.y, p.legFL.z, p.legFL.curl,
    p.legFR.x, p.legFR.y, p.legFR.z, p.legFR.curl,
    p.legBL.x, p.legBL.y, p.legBL.z, p.legBL.curl,
    p.legBR.x, p.legBR.y, p.legBR.z, p.legBR.curl,
    p.tail.lift, p.tail.side, p.tail.curlUp, p.tail.curlSide, p.tail.wave, p.tail.phase, p.tail.ground,
    p.eyes.open, p.eyes.lookX, p.eyes.lookY, p.eyes.happy, p.eyes.dizzy, p.eyes.phase,
    p.mouth.open,
    p.spinner.alpha, p.spinner.phase,
    p.shadow.alpha, p.shadow.scale,
    p.fx.zzz, p.fx.hearts, p.fx.stars, p.fx.impactL, p.fx.impactR, p.fx.purr, p.fx.meow, p.fx.loud, p.fx.boil, p.fx.phase,
  ];
}

export function unpackPose(v: number[]): CatPose {
  return {
    root: { x: v[0], y: v[1], z: v[2], yaw: v[3], pitch: v[4], roll: v[5], pivotY: v[6], squash: v[7] },
    pelvis: { x: v[8], y: v[9], z: v[10], roll: v[11] },
    chest: { x: v[12], y: v[13], z: v[14], roll: v[15] },
    head: { x: v[16], y: v[17], z: v[18], yaw: v[19], pitch: v[20], roll: v[21] },
    earL: { pitch: v[22], splay: v[23] },
    earR: { pitch: v[24], splay: v[25] },
    legFL: { x: v[26], y: v[27], z: v[28], curl: v[29] },
    legFR: { x: v[30], y: v[31], z: v[32], curl: v[33] },
    legBL: { x: v[34], y: v[35], z: v[36], curl: v[37] },
    legBR: { x: v[38], y: v[39], z: v[40], curl: v[41] },
    tail: { lift: v[42], side: v[43], curlUp: v[44], curlSide: v[45], wave: v[46], phase: v[47], ground: v[48] },
    eyes: { open: v[49], lookX: v[50], lookY: v[51], happy: v[52], dizzy: v[53], phase: v[54] },
    mouth: { open: v[55] },
    spinner: { alpha: v[56], phase: v[57] },
    shadow: { alpha: v[58], scale: v[59] },
    fx: makeFXState({
      zzz: v[60], hearts: v[61], stars: v[62],
      impactL: v[63], impactR: v[64], purr: v[65],
      meow: v[66], loud: v[67], boil: v[68], phase: v[69],
    }),
  };
}

interface Keyframe {
  t: number;
  pose: CatPose;
  isHit: boolean;
}

function kf(t: number, pose: CatPose, hit: boolean = false): Keyframe {
  return { t, pose, isHit: hit };
}

// 70 channels total (matches packPose/unpackPose exact indices 0...69)
const channelPartFull: PosePart[] = [
  PosePart.root, PosePart.root, PosePart.root, PosePart.root,
  PosePart.root, PosePart.root, PosePart.root, PosePart.root,
  PosePart.pelvis, PosePart.pelvis, PosePart.pelvis, PosePart.pelvis,
  PosePart.chest, PosePart.chest, PosePart.chest, PosePart.chest,
  PosePart.head, PosePart.head, PosePart.head, PosePart.head, PosePart.head, PosePart.head,
  PosePart.earL, PosePart.earL, PosePart.earR, PosePart.earR,
  PosePart.legFL, PosePart.legFL, PosePart.legFL, PosePart.legFL,
  PosePart.legFR, PosePart.legFR, PosePart.legFR, PosePart.legFR,
  PosePart.legBL, PosePart.legBL, PosePart.legBL, PosePart.legBL,
  PosePart.legBR, PosePart.legBR, PosePart.legBR, PosePart.legBR,
  PosePart.tail, PosePart.tail, PosePart.tail, PosePart.tail, PosePart.tail, PosePart.tail, PosePart.tail,
  PosePart.eyes, PosePart.eyes, PosePart.eyes, PosePart.eyes, PosePart.eyes, PosePart.eyes,
  PosePart.mouth,
  PosePart.spinner, PosePart.spinner,
  PosePart.shadow, PosePart.shadow,
  PosePart.fx, PosePart.fx, PosePart.fx, PosePart.fx, PosePart.fx,
  PosePart.fx, PosePart.fx, PosePart.fx, PosePart.fx, PosePart.fx,
];

class HermiteSequence {
  private readonly times: number[];
  private readonly values: number[][];
  private readonly mi: number[][];
  private readonly mo: number[][];
  private readonly partLag: number[];

  constructor(keys: Keyframe[], lag: Partial<Record<PosePart, number>> = {}) {
    const n = keys.length;
    const ts = keys.map((k) => k.t);
    const packed = keys.map((k) => packPose(k.pose));
    const chCount = packed[0].length;

    const vals: number[][] = Array.from({ length: chCount }, () => new Array<number>(n).fill(0));
    const inT: number[][] = Array.from({ length: chCount }, () => new Array<number>(n).fill(0));
    const outT: number[][] = Array.from({ length: chCount }, () => new Array<number>(n).fill(0));

    for (let ch = 0; ch < chCount; ch++) {
      const z = new Array<number>(n).fill(0);
      for (let k = 0; k < n; k++) z[k] = packed[k][ch];
      vals[ch] = z;

      const slopes = new Array<number>(n - 1).fill(0);
      for (let k = 0; k < n - 1; k++) {
        slopes[k] = (z[k + 1] - z[k]) / (ts[k + 1] - ts[k]);
      }
      for (let k = 1; k < n - 1; k++) {
        if (keys[k].isHit) {
          inT[ch][k] = 2.0 * slopes[k - 1];
          outT[ch][k] = 0.0;
          continue;
        }
        if (slopes[k - 1] * slopes[k] > 0) {
          const d0 = ts[k] - ts[k - 1];
          const d1 = ts[k + 1] - ts[k];
          const w0 = 2.0 * d1 + d0;
          const w1 = d1 + 2.0 * d0;
          const m = (w0 + w1) / (w0 / slopes[k - 1] + w1 / slopes[k]);
          inT[ch][k] = m;
          outT[ch][k] = m;
        }
      }
    }

    const lags = new Array<number>(POSE_PART_COUNT).fill(0);
    for (const [part, l] of Object.entries(lag)) {
      if (l !== undefined) lags[Number(part)] = l;
    }

    this.times = ts;
    this.values = vals;
    this.mi = inT;
    this.mo = outT;
    this.partLag = lags;
  }

  evaluate(j: number): CatPose {
    const n = this.times.length;
    const chCount = this.values.length;
    const out = new Array<number>(chCount).fill(0);

    const partTime = new Array<number>(POSE_PART_COUNT).fill(j);
    for (let p = 0; p < partTime.length; p++) {
      const lag = this.partLag[p];
      if (lag > 0) {
        partTime[p] = clamp(
          j - lag * ss(0, 3.0 * lag, j) * (1.0 - ss(1.0 - 3.0 * lag, 1.0, j)),
          0.0,
          1.0,
        );
      }
    }

    for (let ch = 0; ch < chCount; ch++) {
      const tEval = partTime[channelPartFull[ch]];
      let seg = 0;
      while (seg < n - 2 && tEval >= this.times[seg + 1]) {
        seg += 1;
      }
      const dt = this.times[seg + 1] - this.times[seg];
      const u = clamp((tEval - this.times[seg]) / dt, 0.0, 1.0);
      const u2 = u * u;
      const u3 = u2 * u;
      const v = this.values[ch];
      const mOut = this.mo[ch];
      const mIn = this.mi[ch];
      out[ch] = (2.0 * u3 - 3.0 * u2 + 1.0) * v[seg]
        + (u3 - 2.0 * u2 + u) * dt * mOut[seg]
        + (3.0 * u2 - 2.0 * u3) * v[seg + 1]
        + (u3 - u2) * dt * mIn[seg + 1];
    }
    return unpackPose(out);
  }
}

// MARK: - Canonical Stances (`QV`, `mq`, `Jq`, `Bq`, `pA`, `EV` in `clips.js`)

function standBase(mutate?: (p: CatPose) => void): CatPose {
  const p = CatPose.rest();
  p.pelvis.y = 28;
  p.pelvis.z = -16.5;
  p.chest.y = 29.5;
  p.chest.z = 14;
  p.head.y = 53;
  p.head.z = 23;
  mutate?.(p);
  return p;
}

const idleBase: CatPose = standBase((p) => {
  p.tail.lift = 50.0 * deg;
  p.tail.curlUp = 55.0 * deg;
  p.tail.side = 0;
  p.tail.curlSide = 0;
});

const idleZero: CatPose = evalIdle(0);

const sitBase: CatPose = (() => {
  const p = CatPose.rest();
  p.pelvis.y = 14;
  p.pelvis.z = -6;
  p.chest.y = 33;
  p.chest.z = 3.5;
  p.head = { x: 0, y: 62.5, z: 12, yaw: 0.47, pitch: -0.04, roll: 0.15 };
  p.legFL = { x: 7.5, y: 0, z: 18, curl: 0 };
  p.legFR = { x: -7.5, y: 0, z: 18, curl: 0 };
  p.legBL = { x: 16, y: 0, z: 8, curl: 0 };
  p.legBR = { x: -16, y: 0, z: 8, curl: 0 };
  p.tail.lift = 0;
  p.tail.side = 2.35;
  p.tail.curlUp = 0;
  p.tail.curlSide = -2.1;
  return p;
})();

const sleepBase: CatPose = (() => {
  const p = CatPose.rest();
  p.pelvis = { x: 6, y: 12, z: -15, roll: 0 };
  p.chest = { x: -2, y: 12, z: 5, roll: 0 };
  p.head = { x: 4, y: 14, z: 22, yaw: 52.0 * deg, pitch: 10.0 * deg, roll: 14.0 * deg };
  p.earL = { pitch: 8.0 * deg, splay: 6.0 * deg };
  p.earR = { pitch: 8.0 * deg, splay: 4.0 * deg };
  p.legFL = { x: 13, y: 0, z: 9, curl: 1 };
  p.legFR = { x: -4, y: 0, z: 16, curl: 1 };
  p.legBL = { x: 17, y: 0, z: 1, curl: 0.6 };
  p.legBR = { x: -9, y: 0, z: -10, curl: 0.6 };
  p.tail.lift = -10.0 * deg;
  p.tail.side = 84.0 * deg;
  p.tail.curlUp = 0;
  p.tail.curlSide = 140.0 * deg;
  p.eyes.open = 0;
  p.shadow.scale = 1.05;
  return p;
})();

const sleepZero: CatPose = evalSleep(0);

// MARK: - 1. Idle (`wV`)

function evalIdle(q: number): CatPose {
  return over(idleBase, (v) => {
    const c = 0.5 - 0.5 * cosTau(2.0 * q);
    v.chest.y += 0.9 * c;
    v.pelvis.y += 0.5 * c;
    v.head.y += 1.4 * (0.5 - 0.5 * cosTau(2.0 * q - 0.08));
    v.head.x += 0.9 * sinTau(q);
    v.head.yaw += 6.0 * deg * bump(q, 0.62, 0.2);
    v.head.roll += 4.0 * deg * bump(q, 0.62, 0.22);
    v.pelvis.x += 0.7 * sinTau(q);
    v.chest.x += 0.7 * sinTau(q);
    v.tail.side += 14.0 * deg * sinTau(q);
    v.tail.curlSide += 30.0 * deg * sinTau(q - 0.14);
    v.tail.curlUp += 8.0 * deg * sinTau(2.0 * q - 0.2);
    v.eyes.open = 1.0 - bump(q, 0.3, 0.035);
    const twitch = bump(q, 0.545, 0.022) + 0.7 * bump(q, 0.6, 0.022);
    v.earL.splay += 24.0 * deg * twitch;
    v.earL.pitch += 14.0 * deg * twitch;
  });
}

// MARK: - 2. Walk (`Eq` + `OA`)

interface GaitFoot {
  z: number;
  y: number;
  curl: number;
  swing: number;
}

function gaitFoot(rawQ: number, stride: number, duty: number, liftH: number): GaitFoot {
  const q = frac(rawQ);
  const halfSpan = stride * duty * 0.5;
  if (q < duty) {
    return { z: halfSpan - stride * q, y: 0, curl: 0, swing: 0 };
  }
  const u = (q - duty) / (1.0 - duty);
  const swingDur = 1.0 - duty;
  const vel = -stride * swingDur;
  const u2 = u * u;
  const u3 = u2 * u;
  const z = (2.0 * u3 - 3.0 * u2 + 1.0) * (-halfSpan)
    + (u3 - 2.0 * u2 + u) * vel
    + (3.0 * u2 - 2.0 * u3) * halfSpan
    + (u3 - u2) * vel;
  const y = liftH * Math.pow(Math.sin(Math.PI * Math.pow(u, 0.85)), 1.25);
  const curl = Math.pow(Math.sin(Math.PI * Math.pow(u, 0.7)), 2.0);
  return { z, y, curl, swing: Math.sin(Math.PI * u) };
}

function evalWalk(q: number): CatPose {
  const v = standBase();
  const strideLen = 40.0;
  const duty = 0.62;

  const fBL = gaitFoot(q - 0.0, strideLen, duty, 9.0);
  const fFL = gaitFoot(q - 0.25, strideLen, duty, 10.5);
  const fBR = gaitFoot(q - 0.5, strideLen, duty, 9.0);
  const fFR = gaitFoot(q - 0.75, strideLen, duty, 10.5);

  v.legBL.z += fBL.z; v.legBL.y = fBL.y; v.legBL.curl = 0.8 * fBL.curl; v.legBL.x = 1.0 * (8.6 - 1.4 * fBL.swing);
  v.legFL.z += fFL.z; v.legFL.y = fFL.y; v.legFL.curl = 0.8 * fFL.curl; v.legFL.x = 1.0 * (8.6 - 1.4 * fFL.swing);
  v.legBR.z += fBR.z; v.legBR.y = fBR.y; v.legBR.curl = 0.8 * fBR.curl; v.legBR.x = -1.0 * (8.6 - 1.4 * fBR.swing);
  v.legFR.z += fFR.z; v.legFR.y = fFR.y; v.legFR.curl = 0.8 * fFR.curl; v.legFR.x = -1.0 * (8.6 - 1.4 * fFR.swing);

  v.pelvis.y = 27.4 + 1.3 * cosTau(2.0 * q - 0.62);
  v.chest.y = 29.0 + 1.3 * cosTau(2.0 * q - 0.62 - 0.5);
  v.pelvis.x = 1.6 * cosTau(q - 0.31);
  v.chest.x = 1.4 * cosTau(q - 0.56);
  v.pelvis.roll = 6.0 * deg * cosTau(q - 0.31);
  v.chest.roll = 5.0 * deg * cosTau(q - 0.56);
  v.head.y = 52.0 + 1.2 * cosTau(2.0 * q - 1.28);
  v.head.z = 24.5 + 0.8 * cosTau(2.0 * q - 0.3);
  v.head.x = 1.0 * cosTau(q - 0.62);
  v.head.pitch = 3.0 * deg + 2.2 * deg * cosTau(2.0 * q - 0.2);
  v.head.roll = -2.0 * deg * cosTau(q - 0.6);
  const earP = 5.0 * deg + 3.0 * deg * cosTau(2.0 * q - 0.45);
  v.earL.pitch = earP;
  v.earR.pitch = earP;
  v.tail.lift = 48.0 * deg + 4.0 * deg * cosTau(2.0 * q - 0.8);
  v.tail.curlUp = 62.0 * deg + 9.0 * deg * cosTau(2.0 * q - 1.05);
  v.tail.side = 12.0 * deg * cosTau(q - 0.45);
  v.tail.curlSide = 30.0 * deg * cosTau(q - 0.68);
  return v;
}

// MARK: - 3. Run (`DA`)

function evalRun(q: number): CatPose {
  const v = standBase();
  const strideLen = 100.0;
  const duty = 0.27;
  const c = cosTau(q - 0.36);
  const a = 0.5 + 0.5 * cosTau(2.0 * q - 0.74);

  const fBL = gaitFoot(q - 0.0, strideLen, duty, 12.0);
  const fBR = gaitFoot(q - 0.07, strideLen, duty, 12.0);
  const fFR = gaitFoot(q - 0.43, strideLen, duty, 13.0);
  const fFL = gaitFoot(q - 0.51, strideLen, duty, 13.0);

  v.legBL.z = -16.0 + fBL.z; v.legBL.y = fBL.y; v.legBL.curl = 0.9 * fBL.curl; v.legBL.x = 9.0;
  v.legBR.z = -16.0 + fBR.z; v.legBR.y = fBR.y; v.legBR.curl = 0.9 * fBR.curl; v.legBR.x = -9.0;
  v.legFR.z = 22.0 + fFR.z; v.legFR.y = fFR.y; v.legFR.curl = 0.9 * fFR.curl; v.legFR.x = -7.5;
  v.legFL.z = 22.0 + fFL.z; v.legFL.y = fFL.y; v.legFL.curl = 0.9 * fFL.curl; v.legFL.x = 7.5;

  v.pelvis.y = 26.0 + 4.0 * a + 4.5 * cosTau(q - 0.86);
  v.chest.y = 27.0 + 4.0 * a + 4.0 * cosTau(q - 0.3);
  v.pelvis.z = -16.0 - 4.5 * c;
  v.chest.z = 14.0 + 5.0 * c;
  v.head.y = 47.0 + 4.0 * a + 2.6 * cosTau(q - 0.36);
  v.head.z = 27.0 + 5.0 * c;
  v.head.pitch = 7.0 * deg - 6.0 * deg * cosTau(q - 0.42);
  const earP = 18.0 * deg + 7.0 * deg * cosTau(q - 0.62);
  v.earL.pitch = earP; v.earR.pitch = earP;
  v.earL.splay = 6.0 * deg; v.earR.splay = 6.0 * deg;
  v.tail.lift = 20.0 * deg + 13.0 * deg * cosTau(q - 0.16);
  v.tail.curlUp = 12.0 * deg + 28.0 * deg * cosTau(q - 0.42);
  v.tail.side = 5.0 * deg * sinTau(q);
  v.tail.curlSide = 10.0 * deg * sinTau(q - 0.15);
  v.tail.wave = 0.1;
  v.tail.phase = -tau * q;
  v.shadow.scale = 1.0 - 0.1 * a;
  v.shadow.alpha = 1.0 - 0.15 * a;
  return v;
}

// MARK: - 4. Sit (`dA`)

function evalSit(q: number): CatPose {
  return over(sitBase, (v) => {
    const c = 0.5 - 0.5 * cosTau(2.0 * q);
    v.chest.y += 0.9 * c;
    v.head.y += 1.3 * (0.5 - 0.5 * cosTau(2.0 * q - 0.08));
    v.head.x += 0.5 * sinTau(q);
    v.head.roll += 3.0 * deg * sinTau(q);
    v.tail.curlSide += 16.0 * deg * sinTau(q - 0.1);
    v.tail.side += 4.0 * deg * sinTau(q);
    v.tail.curlUp += 14.0 * deg * bump(q, 0.55, 0.13);
    v.eyes.open = 1.0 - bump(q, 0.4, 0.035);
    const twitch = bump(q, 0.7, 0.025);
    v.earR.splay += 22.0 * deg * twitch;
    v.earR.pitch += 12.0 * deg * twitch;
  });
}

// MARK: - 5. Loading (`yq`)

function evalLoading(q: number): CatPose {
  return over(sitBase, (v) => {
    const c = 0.5 - 0.5 * cosTau(2.0 * q);
    v.chest.y += 0.8 * c;
    v.head.y += 1.3 * (0.5 - 0.5 * cosTau(2.0 * q - 0.08));
    const a = win(q, 0.12, 0.46, 0.09);
    const b = win(q, 0.58, 0.92, 0.09);
    v.head.roll += 9.0 * deg * a - 8.0 * deg * b;
    v.head.x += 1.6 * a - 1.4 * b;
    v.earL.splay += 5.0 * deg * a;
    v.earR.splay += 5.0 * deg * b;
    v.eyes.lookX = 0;
    v.eyes.open = 1.0 - bump(q, 0.53, 0.03);
    v.tail.curlSide += 16.0 * deg * sinTau(q - 0.1);
    v.tail.side += 4.0 * deg * sinTau(q);
    v.spinner.alpha = 1.0;
    v.spinner.phase = frac(0.75 + 4.0 * q);
  });
}

// MARK: - 6. Sleep (`Wq`)

function evalSleep(q: number): CatPose {
  return over(sleepBase, (v) => {
    const c = 0.5 - 0.5 * cosTau(q);
    v.root.squash = 1.0 + 0.035 * c;
    v.chest.y += 1.3 * c;
    v.pelvis.y += 1.0 * c;
    v.head.y += 0.7 * (0.5 - 0.5 * cosTau(q - 0.08));
    v.tail.curlSide += 5.0 * deg * c;
    const twitch = bump(q, 0.72, 0.03) + 0.6 * bump(q, 0.79, 0.03);
    v.earL.splay += 14.0 * deg * twitch;
    v.fx.zzz = 1.0;
    v.fx.phase = q;
  });
}

// MARK: - 7. Lie down (`Oq` + `Fq`)

const lieDownSeq: HermiteSequence = (() => {
  const q = over(sitBase, (p) => {
    p.eyes.open = 1;
    p.head.pitch = 3.0 * deg;
  });
  const q2 = over(q, (p) => { p.head.y = 61; });
  const v = over(sitBase, (p) => {
    p.pelvis.y = 11; p.pelvis.z = -12;
    p.chest.y = 12; p.chest.z = 6;
    p.head.y = 32; p.head.z = 16; p.head.pitch = 6.0 * deg; p.head.yaw = 8.0 * deg;
    p.legFL.x = 8; p.legFL.z = 24;
    p.legFR.x = -8; p.legFR.z = 24;
    p.legBL.x = 13; p.legBL.z = -5;
    p.legBR.x = -12; p.legBR.z = -6;
    p.tail.side = 112.0 * deg; p.tail.curlSide = 0;
    p.eyes.open = 0.78;
  });
  const c = over(sleepBase, (p) => {
    p.pelvis.y = 13;
    p.head.y = 22; p.head.x = 5; p.head.z = 21;
    p.head.yaw = 36.0 * deg; p.head.roll = 5.0 * deg; p.head.pitch = 2.0 * deg;
    p.chest.y = 13;
    p.legFL.z = 19; p.legFL.curl = 0.6;
    p.legFR.z = 19; p.legFR.curl = 0.6;
    p.tail.curlSide = 100.0 * deg;
    p.eyes.open = 0.08;
  });
  const a = over(sleepZero, (p) => {
    p.root.squash = 0.95;
    p.head.y = 13.2;
    p.fx.zzz = 0;
  });
  return new HermiteSequence(
    [
      kf(0.0, idleZero),
      kf(0.26, q),
      kf(0.36, q2),
      kf(0.58, v),
      kf(0.78, c),
      kf(0.9, a),
      kf(1.0, sleepZero),
    ],
    { [PosePart.tail]: 0.05, [PosePart.earL]: 0.03, [PosePart.earR]: 0.03, [PosePart.head]: 0.02 },
  );
})();

function evalLieDown(q: number): CatPose {
  const v = lieDownSeq.evaluate(q);
  v.eyes.open *= 1.0 - bump(q, 0.33, 0.045);
  v.legBL.y += 3.5 * bump(q, 0.12, 0.07);
  v.legBR.y += 3.5 * bump(q, 0.19, 0.07);
  v.legFL.y += 3.0 * bump(q, 0.43, 0.05);
  v.legFR.y += 3.0 * bump(q, 0.5, 0.05);
  v.fx.zzz = ss(0.92, 1.0, q);
  v.fx.phase = 0;
  return v;
}

// MARK: - 8. Wake up (`VV` + `hV` + `lV` head-shake)

const wakeSeq: HermiteSequence = (() => {
  const q = over(sleepBase, (p) => {
    p.head.y = 24; p.head.x = 8; p.head.yaw = 26.0 * deg; p.head.roll = 4.0 * deg; p.head.pitch = 0;
    p.eyes.open = 0.55;
    p.fx.zzz = 0;
  });
  const q2 = over(q, (p) => { p.head.y = 24.6; });
  const v = over(idleZero, (p) => {
    p.pelvis.y = 21; p.pelvis.z = -14;
    p.chest.y = 19; p.chest.z = 7;
    p.head.y = 40; p.head.z = 18; p.head.pitch = 4.0 * deg;
    p.legFL.z = 20; p.legFR.z = 20;
    p.tail.lift = 30.0 * deg; p.tail.side = 20.0 * deg; p.tail.curlSide = 30.0 * deg;
    p.eyes.open = 0.6;
  });
  const c = over(idleZero, (p) => {
    p.pelvis.y = 32; p.pelvis.z = -18;
    p.chest.y = 13; p.chest.z = 7;
    p.head.y = 27; p.head.z = 21; p.head.pitch = -8.0 * deg;
    p.legFL.x = 11; p.legFL.z = 38;
    p.legFR.x = -11; p.legFR.z = 38;
    p.legBL.x = 11; p.legBL.z = -18;
    p.legBR.x = -11; p.legBR.z = -18;
    p.earL.pitch = 13.0 * deg; p.earL.splay = 10.0 * deg;
    p.earR.pitch = 13.0 * deg; p.earR.splay = 10.0 * deg;
    p.tail.lift = 88.0 * deg; p.tail.curlUp = 55.0 * deg;
    p.eyes.open = 0;
  });
  const a = over(c, (p) => {
    p.pelvis.y = 33.5; p.pelvis.z = -19;
    p.chest.y = 11.5;
    p.head.y = 25; p.head.pitch = -14.0 * deg;
    p.legFL.z = 40; p.legFR.z = 40;
    p.tail.lift = 96.0 * deg; p.tail.curlUp = 40.0 * deg;
  });
  const bigC = over(idleZero, (p) => {
    p.pelvis.y = 27;
    p.chest.y = 31; p.chest.z = 15;
    p.head.y = 55; p.head.z = 24; p.head.pitch = -3.0 * deg;
    p.eyes.open = 0.35;
  });
  return new HermiteSequence(
    [
      kf(0.0, sleepZero),
      kf(0.13, q),
      kf(0.2, q2),
      kf(0.34, v),
      kf(0.46, c),
      kf(0.6, a),
      kf(0.74, bigC),
      kf(0.9, idleZero),
      kf(1.0, idleZero),
    ],
    { [PosePart.tail]: 0.035, [PosePart.earL]: 0.025, [PosePart.earR]: 0.025 },
  );
})();

/** Adorable brisk head-shake with flapping ears (`lV` in `clips.js`). */
function applyHeadShake(p: CatPose, q: number, start: number, end: number, cycles: number): void {
  if (!(q > start && q < end)) return;
  const u = (q - start) / (end - start);
  const env = Math.pow(Math.sin(Math.PI * u), 1.2);
  const j = sinTau(cycles * u);
  const ea = sinTau(cycles * u - 0.16);
  p.head.roll += 15.0 * deg * env * j;
  p.head.yaw += 13.0 * deg * env * j;
  p.earL.splay += 20.0 * deg * env * (0.6 - ea);
  p.earR.splay += 20.0 * deg * env * (0.6 + ea);
  p.chest.roll += 4.0 * deg * env * sinTau(cycles * u - 0.1);
  p.tail.curlSide -= 14.0 * deg * env * sinTau(cycles * u - 0.3);
  p.eyes.open *= 1.0 - 0.95 * ss(0, 0.2, u) * (1.0 - ss(0.8, 1.0, u));
}

function evalWake(q: number): CatPose {
  const v = wakeSeq.evaluate(q);
  v.fx.zzz = 1.0 - ss(0, 0.09, q);
  v.fx.phase = 0;
  v.legFL.y += 4.0 * bump(q, 0.27, 0.05) + 3.0 * bump(q, 0.4, 0.05) + 5.0 * bump(q, 0.66, 0.05);
  v.legFR.y += 4.0 * bump(q, 0.31, 0.05) + 3.0 * bump(q, 0.43, 0.05) + 5.0 * bump(q, 0.7, 0.05);
  const quiver = win(q, 0.44, 0.62, 0.05) * Math.sin(q * 230.0);
  v.tail.curlSide += 8.0 * deg * quiver;
  applyHeadShake(v, q, 0.76, 0.93, 3.5);
  v.eyes.open *= 1.0 - bump(q, 0.17, 0.03);
  return v;
}

// MARK: - 9 & 10. Left Paw / Right Paw (`mA`, `lq`, `IA`, `fA`, `ZA`)

const pawHitTime = 0.4;
const pawReachX = 5.0;
const pawReachZ = 40.0;

function buildSinglePawSeq(base: CatPose, wideTurn: boolean): HermiteSequence {
  const windup = wideTurn
    ? over(base, (p) => {
      p.root.yaw = 24.0 * deg;
      p.pelvis.x = 0; p.pelvis.y = 21; p.pelvis.z = -13;
      p.chest.x = -4; p.chest.y = 36; p.chest.z = 7; p.chest.roll = 10.0 * deg;
      p.head.x = -9; p.head.y = 57; p.head.z = 14;
      p.head.yaw = 2.0 * deg; p.head.pitch = 2.0 * deg; p.head.roll = -16.0 * deg;
      p.legFL = { x: 38, y: 55, z: 10, curl: 0.1 };
    })
    : over(base, (p) => {
      p.root.yaw = 0;
      p.pelvis.x = 0; p.pelvis.y = 21; p.pelvis.z = -15;
      p.chest.x = -4; p.chest.y = 36; p.chest.z = 2; p.chest.roll = 10.0 * deg;
      p.head.x = -9; p.head.y = 57; p.head.z = 6;
      p.head.yaw = 4.0 * deg; p.head.pitch = 2.0 * deg; p.head.roll = -14.0 * deg;
      p.legFL = { x: 27, y: 47, z: 26, curl: 0.15 };
    });
  windup.legFR.z = 16;
  windup.earL.pitch = 10.0 * deg;
  windup.earR.pitch = 10.0 * deg;
  windup.tail.side = -10.0 * deg;
  windup.tail.curlSide = -24.0 * deg;

  const strike = over(base, (p) => {
    p.pelvis.x = 0; p.pelvis.y = 26.5; p.pelvis.z = -12;
    p.chest.x = 2; p.chest.y = 20.5; p.chest.z = 18; p.chest.roll = 7.0 * deg;
    p.head.x = 0; p.head.y = 39; p.head.z = 25;
    p.head.yaw = 6.0 * deg; p.head.pitch = 14.0 * deg; p.head.roll = 5.0 * deg;
    p.legFL = { x: pawReachX, y: 0, z: pawReachZ, curl: 0 };
    p.legFR.z = 16;
    p.earL.pitch = 24.0 * deg; p.earL.splay = 6.0 * deg;
    p.earR.pitch = 24.0 * deg; p.earR.splay = 6.0 * deg;
    p.tail.lift = 60.0 * deg; p.tail.side = 4.0 * deg; p.tail.curlSide = 4.0 * deg;
  });
  const follow = over(strike, (p) => {
    p.chest.y = 19.8;
    p.head.y = 38;
    p.legFL.z = pawReachZ + 0.6;
  });
  const recover = over(base, (p) => {
    p.chest.y = 28; p.chest.z = 14.5;
    p.head.y = 50; p.head.z = 23.5; p.head.pitch = 4.0 * deg;
    p.legFL = { x: 9, y: 7, z: 25, curl: 0.5 };
  });

  return new HermiteSequence(
    [
      kf(0.0, base),
      kf(0.24, windup),
      kf(pawHitTime, strike, true),
      kf(0.55, follow),
      kf(0.76, recover),
      kf(1.0, base),
    ],
    { [PosePart.tail]: 0.07, [PosePart.earL]: 0.03, [PosePart.earR]: 0.03 },
  );
}

const leftPawWideSeq = buildSinglePawSeq(idleZero, true);
const leftPawFrontSeq = buildSinglePawSeq(idleZero, false);
const rightPawWideSeq = buildSinglePawSeq(mirroredPoseX(idleZero), true);
const rightPawFrontSeq = buildSinglePawSeq(mirroredPoseX(idleZero), false);

function pawTurnBlend(yaw: number, side: number): number {
  return Math.max(ss(-0.6, 0.6, -side * Math.sin(yaw)), ss(-0.1, 0.6, -Math.cos(yaw)));
}

function evalSinglePaw(q: number, yaw: number, side: number): CatPose {
  const blendW = pawTurnBlend(yaw, side);
  const a = side > 0
    ? CatPose.lerp(leftPawFrontSeq.evaluate(q), leftPawWideSeq.evaluate(q), blendW)
    : CatPose.lerp(rightPawFrontSeq.evaluate(q), rightPawWideSeq.evaluate(q), blendW);
  const cy = Math.cos(a.root.yaw);
  const sy = Math.sin(a.root.yaw);
  // Pin non-striking feet while upper body twists
  const frX = a.legFR.x, frZ = a.legFR.z;
  a.legFR.x = frX * cy - frZ * sy; a.legFR.z = frZ * cy + frX * sy;
  const blX = a.legBL.x, blZ = a.legBL.z;
  a.legBL.x = blX * cy - blZ * sy; a.legBL.z = blZ * cy + blX * sy;
  const brX = a.legBR.x, brZ = a.legBR.z;
  a.legBR.x = brX * cy - brZ * sy; a.legBR.z = brZ * cy + brX * sy;

  a.fx.impactL = q < pawHitTime ? 0 : Math.pow(clamp(1.0 - (q - pawHitTime) / 0.36), 1.4);
  if (q >= pawHitTime) {
    a.fx.phase = q < 1.0 ? clamp((q - pawHitTime) / 0.36) : 0;
  }
  return side > 0 ? a : mirroredPoseX(a);
}

function evalPawLeft(q: number, yaw: number): CatPose {
  return evalSinglePaw(q, yaw, 1.0);
}

function evalPawRight(q: number, yaw: number): CatPose {
  return evalSinglePaw(q, yaw, -1.0);
}

// MARK: - 11. Both Paws (`Mq` + `xq`)

const bothPawsSeq: HermiteSequence = (() => {
  function sym(leg: LegTarget, mutate: (p: CatPose) => void): CatPose {
    return over(idleZero, (p) => {
      mutate(p);
      p.legFL = { ...leg };
      p.legFR = { x: -leg.x, y: leg.y, z: leg.z, curl: leg.curl };
    });
  }
  const k1 = sym({ x: 11, y: 4, z: 19, curl: 0.5 }, (p) => {
    p.pelvis.y = 22; p.pelvis.z = -15;
    p.chest.y = 25; p.chest.z = 9;
    p.head.x = 0; p.head.y = 46; p.head.z = 19; p.head.pitch = 6.0 * deg;
    p.earL.pitch = 8.0 * deg; p.earR.pitch = 8.0 * deg;
  });
  const k2 = sym({ x: 39, y: 58, z: 9, curl: 0.1 }, (p) => {
    p.pelvis.x = 0; p.pelvis.y = 21; p.pelvis.z = -13;
    p.chest.x = 0; p.chest.y = 43; p.chest.z = 0;
    p.head = { x: 0, y: 65, z: 6, yaw: 0, pitch: -4.0 * deg, roll: 0 };
    p.earL.pitch = 10.0 * deg; p.earL.splay = 8.0 * deg;
    p.earR.pitch = 10.0 * deg; p.earR.splay = 8.0 * deg;
    p.tail.lift = 25.0 * deg; p.tail.curlUp = 50.0 * deg; p.tail.side = 0; p.tail.curlSide = 0;
    p.eyes.open = 1.12;
  });
  const k3 = sym({ x: 7.5, y: 0, z: pawReachZ, curl: 0 }, (p) => {
    p.pelvis.x = 0; p.pelvis.y = 28; p.pelvis.z = -11;
    p.chest.x = 0; p.chest.y = 19.5; p.chest.z = 18;
    p.head = { x: 0, y: 37, z: 26, yaw: 0, pitch: 16.0 * deg, roll: 0 };
    p.earL.pitch = 28.0 * deg; p.earL.splay = 10.0 * deg;
    p.earR.pitch = 28.0 * deg; p.earR.splay = 10.0 * deg;
    p.tail.lift = 72.0 * deg; p.tail.side = 0; p.tail.curlSide = 0;
  });
  const k4 = over(k3, (p) => {
    p.chest.y = 18.6;
    p.head.y = 35.5;
  });
  const k5 = sym({ x: 9.5, y: 6, z: 25, curl: 0.5 }, (p) => {
    p.chest.y = 28; p.chest.z = 14.5;
    p.head.x = 0; p.head.y = 50; p.head.z = 23.5; p.head.pitch = 4.0 * deg;
  });
  return new HermiteSequence(
    [
      kf(0.0, idleZero),
      kf(0.07, k1),
      kf(0.27, k2),
      kf(pawHitTime, k3, true),
      kf(0.56, k4),
      kf(0.78, k5),
      kf(1.0, idleZero),
    ],
    { [PosePart.tail]: 0.07, [PosePart.earL]: 0.03, [PosePart.earR]: 0.03 },
  );
})();

function evalPawBoth(q: number, yaw: number): CatPose {
  const c = bothPawsSeq.evaluate(q);
  const a = -38.0 * deg * Math.sin(yaw) * ss(0.04, 0.24, q) * (1.0 - ss(0.28, pawHitTime, q));
  c.root.yaw += a;
  const ca = Math.cos(a), sa = Math.sin(a);
  const blX = c.legBL.x, blZ = c.legBL.z;
  c.legBL.x = blX * ca - blZ * sa; c.legBL.z = blZ * ca + blX * sa;
  const brX = c.legBR.x, brZ = c.legBR.z;
  c.legBR.x = brX * ca - brZ * sa; c.legBR.z = brZ * ca + brX * sa;

  const impact = q < pawHitTime ? 0 : Math.pow(clamp(1.0 - (q - pawHitTime) / 0.36), 1.4);
  c.fx.impactL = impact;
  c.fx.impactR = impact;
  if (q >= pawHitTime) {
    c.fx.phase = q < 1.0 ? clamp((q - pawHitTime) / 0.36) : 0;
  }
  return c;
}

// MARK: - 12. Purr and turn (`Hq` + `oq` + `vq`)

/** Pivoting foot-shuffle helper during in-place turns (`vq` in `clips.js`). */
function applyTurnSteps(
  p: CatPose,
  angle: number,
  stepSpan: number,
  duty: number,
  liftH: number,
  weight: number,
): void {
  function stepLeg(leg: LegTarget, phase: number): void {
    const ea = frac(angle / stepSpan - phase);
    let qa: number;
    let fa = 0.0;
    let qq = 0.0;
    if (ea < duty) {
      qa = stepSpan * (duty * 0.5 - ea);
    } else {
      const u = (ea - duty) / (1.0 - duty);
      qa = stepSpan * duty * (ss(0, 1, u) - 0.5);
      fa = Math.sin(Math.PI * u);
      qq = fa * fa;
    }
    qa *= weight;
    const x0 = leg.x, z0 = leg.z;
    const c = Math.cos(qa), s = Math.sin(qa);
    leg.x = x0 * c + z0 * s;
    leg.z = z0 * c - x0 * s;
    leg.y += liftH * weight * fa;
    leg.curl = Math.max(leg.curl, 0.9 * weight * qq);
  }
  stepLeg(p.legFL, 0.0);
  stepLeg(p.legBR, 0.04);
  stepLeg(p.legFR, 0.5);
  stepLeg(p.legBL, 0.54);
}

const purrSeq: HermiteSequence = (() => {
  const k1 = over(idleZero, (p) => {
    p.chest.y = 27;
    p.head.y = 49; p.head.pitch = 6.0 * deg;
    p.pelvis.y = 26;
    p.tail.lift = 60.0 * deg;
  });
  const k2 = over(idleZero, (p) => {
    p.chest.y = 32; p.chest.z = 14;
    p.pelvis.y = 29.5;
    p.head.y = 57; p.head.z = 22; p.head.pitch = -7.0 * deg;
    p.tail.lift = 90.0 * deg; p.tail.curlUp = 6.0 * deg;
  });
  const k3 = over(idleZero, (p) => {
    p.chest.y = 28.5;
    p.head.y = 51;
  });
  return new HermiteSequence(
    [
      kf(0.0, idleZero),
      kf(0.07, k1),
      kf(0.17, k2),
      kf(0.84, k2),
      kf(0.93, k3),
      kf(1.0, idleZero),
    ],
    { [PosePart.tail]: 0.03, [PosePart.earL]: 0.02, [PosePart.earR]: 0.02 },
  );
})();

function evalPurr360(q: number): CatPose {
  const v = purrSeq.evaluate(q);
  const c = win(q, 0.07, 0.95, 0.1);
  const a = clamp((q - 0.09) / 0.8);
  const ramp = 0.16;
  let yawProg: number;
  if (a < ramp) {
    yawProg = (a * a) / (2.0 * ramp);
  } else if (a > 1.0 - ramp) {
    yawProg = 1.0 - ramp - ((1.0 - a) * (1.0 - a)) / (2.0 * ramp);
  } else {
    yawProg = a - ramp * 0.5;
  }
  const yawAngle = (tau * yawProg) / (1.0 - ramp);
  v.root.yaw = q >= 0.89 ? tau : yawAngle;
  const stepCount = 6.0;
  const j = (v.root.yaw / tau) * stepCount;
  applyTurnSteps(v, v.root.yaw, tau / stepCount, 0.56, 12.0, win(q, 0.08, 0.92, 0.07));

  const ea = 0.5 - 0.5 * cosTau(2.0 * j - 0.05);
  v.chest.y += 1.9 * c * ea;
  v.pelvis.y += 1.6 * c * (0.5 - 0.5 * cosTau(2.0 * j - 0.12));
  v.head.y += 2.0 * c * (0.5 - 0.5 * cosTau(2.0 * j - 0.16));
  v.head.roll += 7.0 * deg * c * sinTau(j - 0.1);
  v.head.yaw += 14.0 * deg * c;
  v.chest.roll += 4.0 * deg * c * sinTau(j);
  v.pelvis.roll -= 4.0 * deg * c * sinTau(j);
  v.tail.wave += 0.1 * c;
  v.tail.phase = -tau * 9.0 * q;
  v.tail.curlSide += 9.0 * deg * c * Math.sin(tau * 17.0 * q) - 10.0 * deg * c * win(q, 0.1, 0.9, 0.15);
  v.eyes.happy = ss(0.09, 0.14, q) * (1.0 - ss(0.9, 0.95, q));
  v.fx.purr = c;
  v.fx.hearts = win(q, 0.16, 0.97, 0.1);
  v.fx.phase = q < 1.0 ? frac(q * 2.0) : 0;
  return v;
}

// MARK: - 13. Spin and fall (`mV` + `rV` + `GA` + `aV`)

const spinA = 0.05;
const spinB = 0.4;
const spinTurns = 3.0;

const spinIntegralTable: number[] = (() => {
  const c: number[] = [0.0];
  for (let i = 0; i < 200; i++) {
    const u = (i + 0.5) / 200.0;
    const vel = Math.min(1.0, u / 0.14) * Math.pow(1.0 - u, 0.75);
    c.push(c[i] + vel);
  }
  return c;
})();

function spinAngleAt(q: number): number {
  const idxFloat = clamp((q - spinA) / (spinB - spinA)) * 200.0;
  const i = Math.min(199, Math.floor(idxFloat));
  const t = idxFloat - i;
  return (spinTurns * tau * mix(spinIntegralTable[i], spinIntegralTable[i + 1], t)) / spinIntegralTable[200];
}

const spinFallSeq: HermiteSequence = (() => {
  const wideStance = over(idleZero, (p) => {
    p.legFL.x = 14; p.legFL.z = 19;
    p.legFR.x = -14; p.legFR.z = 19;
    p.legBL.x = 14; p.legBL.z = -19;
    p.legBR.x = -14; p.legBR.z = -19;
  });
  const kV = over(idleZero, (p) => {
    p.root.yaw = -26.0 * deg;
    p.chest.y = 22; p.pelvis.y = 21;
    p.head.y = 42; p.head.yaw = -14.0 * deg;
    p.tail.side = 20.0 * deg; p.tail.curlSide = 40.0 * deg;
    p.earL.pitch = 8.0 * deg; p.earR.pitch = 8.0 * deg;
  });
  const kC = over(wideStance, (p) => {
    p.chest.y = 26; p.pelvis.y = 24;
    p.head.y = 48; p.head.pitch = -2.0 * deg;
    p.earL.pitch = 8.0 * deg; p.earL.splay = 14.0 * deg;
    p.earR.pitch = 8.0 * deg; p.earR.splay = 14.0 * deg;
    p.tail.lift = 30.0 * deg; p.tail.curlUp = 10.0 * deg; p.tail.side = -25.0 * deg; p.tail.curlSide = -95.0 * deg;
    p.eyes.dizzy = 0.7;
  });
  const kA = over(wideStance, (p) => {
    p.root.roll = -10.0 * deg;
    p.chest.x = 6; p.chest.y = 24;
    p.pelvis.x = 3; p.pelvis.y = 22;
    p.head.x = 12; p.head.y = 44; p.head.roll = -18.0 * deg; p.head.pitch = 4.0 * deg;
    p.tail.lift = 45.0 * deg; p.tail.side = 25.0 * deg; p.tail.curlSide = 60.0 * deg;
    p.eyes.dizzy = 1;
    p.legFR = { x: -14, y: 9, z: 21, curl: 0.3 };
    p.legBR.y = 4;
  });
  const kBigC = over(wideStance, (p) => {
    p.root.roll = 13.0 * deg; p.root.yaw = -10.0 * deg;
    p.chest.x = -6; p.chest.y = 25;
    p.pelvis.x = -4; p.pelvis.y = 22;
    p.head.x = -14; p.head.y = 45; p.head.roll = 20.0 * deg; p.head.pitch = -6.0 * deg;
    p.tail.lift = 60.0 * deg; p.tail.side = -20.0 * deg; p.tail.curlSide = -50.0 * deg;
    p.eyes.dizzy = 1;
    p.legFL = { x: 18, y: 17, z: 22, curl: 0.2 };
    p.legBL.y = 9; p.legBL.x = 17;
  });
  const kI = over(idleZero, (p) => {
    p.root.roll = 90.0 * deg; p.root.yaw = -30.0 * deg; p.root.x = 24; p.root.z = 6; p.root.y = 7;
    p.chest.y = 25; p.chest.z = 11;
    p.pelvis.y = 25;
    p.head.x = -2; p.head.y = 38; p.head.z = 27; p.head.yaw = 8.0 * deg; p.head.pitch = 40.0 * deg;
    p.legFL = { x: 12, y: -6, z: 18, curl: 0 };
    p.legFR = { x: -6, y: -8, z: 23, curl: 0 };
    p.legBL = { x: 12, y: -6, z: -18, curl: 0 };
    p.legBR = { x: -6, y: -8, z: -23, curl: 0 };
    p.tail.lift = 25.0 * deg; p.tail.side = -10.0 * deg; p.tail.curlUp = 25.0 * deg; p.tail.curlSide = 0;
    p.eyes.dizzy = 1;
  });
  const kL = over(kI, (p) => {
    p.root.roll = 150.0 * deg; p.root.yaw = -35.0 * deg; p.root.x = 12; p.root.z = 9; p.root.y = 9;
    p.head.y = 34; p.head.yaw = -25.0 * deg; p.head.pitch = 62.0 * deg;
    p.legFL = { x: 24, y: -13, z: 13, curl: 0 };
    p.legFR = { x: -24, y: -9, z: 12, curl: 0 };
    p.legBL = { x: 26, y: -8, z: -22, curl: 0 };
    p.legBR = { x: -18, y: -13, z: -22, curl: 0 };
    p.tail.side = 0; p.tail.curlUp = -20.0 * deg; p.tail.curlSide = -55.0 * deg;
  });
  const kJ = over(kL, (p) => {
    p.root.roll = 162.0 * deg; p.root.y = 13;
    p.head.pitch = 50.0 * deg;
    p.legFL = { x: 28, y: -14, z: 18, curl: 0 };
    p.legBL = { x: 30, y: -8, z: -28, curl: 0 };
    p.legFR.x = -23; p.legFR.y = -10;
    p.legBR.x = -21; p.legBR.y = -14;
    p.tail.curlUp = 20.0 * deg;
  });
  const kEA = over(idleZero, (p) => {
    p.root.roll = 34.0 * deg; p.root.yaw = -14.0 * deg; p.root.x = 8; p.root.y = 3;
    p.chest.y = 18; p.pelvis.y = 17;
    p.head.x = 5; p.head.y = 37; p.head.z = 21; p.head.pitch = 14.0 * deg; p.head.roll = -16.0 * deg;
    p.eyes.dizzy = 0.5;
    p.legFL.x = 15; p.legFL.z = 20;
    p.legFR.x = -6; p.legFR.z = 17;
    p.legBL.x = 14;
    p.legBR.x = -7;
  });
  const kZ = over(wideStance, (p) => {
    p.chest.y = 25; p.pelvis.y = 23.5;
    p.head.y = 46; p.head.pitch = 5.0 * deg;
  });

  return new HermiteSequence(
    [
      kf(0.0, idleZero),
      kf(0.05, kV),
      kf(0.13, kC),
      kf(0.34, kC),
      kf(0.43, kA),
      kf(0.51, kBigC),
      kf(0.57, kI, true),
      kf(0.61, kJ),
      kf(0.65, kL),
      kf(0.82, kL),
      kf(0.885, kEA),
      kf(0.925, kZ),
      kf(1.0, idleZero),
    ],
    { [PosePart.tail]: 0.02, [PosePart.earL]: 0.012, [PosePart.earR]: 0.012 },
  );
})();

/** Transfers `root.x/z` into body-local coordinates across `root.roll` (`aV` in `clips.js`). */
function bakeRootShiftIntoBody(q: CatPose): void {
  const vx = q.root.x;
  const vz = q.root.z;
  const cr = Math.cos(q.root.roll);
  const sr = Math.sin(q.root.roll);
  q.root.x = 0;
  q.root.z = 0;
  const dx = vx * cr;
  const dy = -vx * sr;
  q.pelvis.x += dx; q.pelvis.y += dy; q.pelvis.z += vz;
  q.chest.x += dx; q.chest.y += dy; q.chest.z += vz;
  q.head.x += dx; q.head.y += dy; q.head.z += vz;
  q.legFL.x += dx; q.legFL.y += dy; q.legFL.z += vz;
  q.legFR.x += dx; q.legFR.y += dy; q.legFR.z += vz;
  q.legBL.x += dx; q.legBL.y += dy; q.legBL.z += vz;
  q.legBR.x += dx; q.legBR.y += dy; q.legBR.z += vz;
}

function evalSpinFall(q: number): CatPose {
  const v = spinFallSeq.evaluate(q);
  bakeRootShiftIntoBody(v);
  const c = clamp((q - spinA) / (spinB - spinA));
  const a = spinAngleAt(q);
  const w = win(q, 0.07, 0.43, 0.05);

  v.root.yaw += a;
  applyTurnSteps(v, a, tau * 0.42, 0.5, 12.0, w);
  v.root.x += 3.5 * w * sinTau(a / tau);
  v.root.z += 3.5 * w * cosTau(a / tau);
  v.root.roll += 6.0 * deg * w * sinTau(c * 3.0);
  v.head.roll += 9.0 * deg * w * sinTau(c * 3.0 - 0.12);

  const kickEnv = win(q, 0.64, 0.85, 0.05);
  const kickT = (q - 0.64) / 0.115;
  v.legFL.z += 3.5 * kickEnv * sinTau(kickT);
  v.legBL.z += 3.0 * kickEnv * sinTau(kickT - 0.3);
  v.legFR.z += 2.0 * kickEnv * sinTau(kickT - 0.5);
  v.legBR.y += 2.0 * kickEnv * sinTau(kickT - 0.2);
  v.head.roll += 7.0 * deg * kickEnv * sinTau(kickT * 0.5);
  v.tail.curlUp += 40.0 * deg * bump(q, 0.745, 0.05);
  v.eyes.dizzy = ss(0.12, 0.2, q) * (1.0 - ss(0.885, 0.9, q));
  applyHeadShake(v, q, 0.885, 0.985, 3.0);
  v.eyes.phase = q < 0.92 ? 3.0 * q * tau : 0;
  v.fx.stars = ss(0.52, 0.6, q) * (1.0 - ss(0.85, 0.9, q));
  v.fx.phase = q < 0.95 ? frac(q * 3.0) : 0;
  return v;
}

// MARK: - 14. Stretch & Drag

function evalStretch(q: number): CatPose {
  return evalStretchAt(q, 0);
}

/** Drag clip matching `controller.js` (`kA` grab blend). */
function evalDrag(q: number): CatPose {
  const walk = evalWalk(q);
  const grip = evalStretchAt(q, 2.0);

  walk.pelvis.x = mix(walk.pelvis.x, grip.pelvis.x, 0.85);
  walk.pelvis.y = mix(walk.pelvis.y, grip.pelvis.y, 0.85);
  walk.pelvis.z = mix(walk.pelvis.z, grip.pelvis.z, 0.85);
  walk.chest.x = mix(walk.chest.x, grip.chest.x, 0.9);
  walk.chest.y = mix(walk.chest.y, grip.chest.y, 0.9);
  walk.chest.z = mix(walk.chest.z, grip.chest.z, 0.9);
  walk.head.x = mix(walk.head.x, grip.head.x, 0.9);
  walk.head.y = mix(walk.head.y, grip.head.y, 0.9);
  walk.head.z = mix(walk.head.z, grip.head.z, 0.9);
  walk.head.pitch = mix(walk.head.pitch, grip.head.pitch, 0.9);
  walk.head.roll = mix(walk.head.roll, grip.head.roll, 0.9);
  walk.earL = { ...grip.earL };
  walk.earR = { ...grip.earR };
  walk.tail.lift = mix(walk.tail.lift, grip.tail.lift, 0.9);
  walk.tail.curlUp = mix(walk.tail.curlUp, grip.tail.curlUp, 0.9);
  walk.legFL = { ...grip.legFL };
  walk.legFR = { ...grip.legFR };
  walk.legBL.z -= 5.0;
  walk.legBR.z -= 5.0;
  return walk;
}

// MARK: - 15. Meow (`wA` + `f` / `scream` + `rA`)

function evalMeow(q: number): CatPose {
  const v = clonePose(idleZero);
  applyScream(v, meowEnvelope(q), 1.0, q * 1.1);
  return v;
}

// MARK: - 16. Roll (`Y` + `l`)

const rollBase: CatPose = (() => {
  const p = CatPose.rest();
  p.root.pivotY = 22;
  p.pelvis = { x: 0, y: 18, z: -10, roll: 0 };
  p.chest = { x: 0, y: 26, z: 0, roll: 0 };
  p.head = { x: 0, y: 21, z: 14, yaw: 0, pitch: 32.0 * deg, roll: 0 };
  p.legFL = { x: 7, y: 3, z: 6, curl: 1 };
  p.legFR = { x: -7, y: 3, z: 6, curl: 1 };
  p.legBL = { x: 9, y: 2, z: -2, curl: 1 };
  p.legBR = { x: -9, y: 2, z: -2, curl: 1 };
  p.tail.lift = -115.0 * deg;
  p.tail.curlUp = -120.0 * deg;
  p.tail.ground = 0;
  return p;
})();

function evalRollCycle(q: number): CatPose {
  return over(rollBase, (v) => {
    const c = tau * q;
    v.root.pitch = c;
    const a = Math.pow(0.5 + 0.5 * Math.cos(c - 130.0 * deg), 1.5);
    const earP = (10.0 + 85.0 * a) * deg;
    v.earL.pitch = earP;
    v.earR.pitch = earP;
    v.root.y = 2.0 * a;
    v.shadow.scale = 1.0 - 0.06 * a;
  });
}

export const CatAnimations = {
  evaluate,
  blend,
  evaluateSitStandUpAnticipation,
  evalStretchAt,
  meowEnvelope,
  applyScream,
  evaluateRoll,
  lieDownSeatedProgress,
  packPose,
  unpackPose,
};
