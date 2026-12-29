import { describe, expect, it } from 'vitest';
import {
  CatAnimations,
  applyScream,
  blend,
  evalStretchAt,
  evaluate,
  evaluateRoll,
  evaluateSitStandUpAnticipation,
  lieDownSeatedProgress,
  meowEnvelope,
  packPose,
  unpackPose,
} from '../src/core/animations';
import { ALL_CLIPS, CAT_CLIP_META } from '../src/core/types';
import { CatPose, clonePose, makePose, mirroredPoseX } from '../src/core/pose';

const ANGLE_INDICES = new Set([3, 4, 5, 47]); // root.yaw, root.pitch, root.roll, tail.phase
const CYCLE_PHASE_INDICES = new Set([57, 69]); // spinner.phase, fx.phase (sawtooth cycles in [0, 1))

function wrapAngle(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a));
}

function wrapUnit(a: number): number {
  return a - Math.floor(a);
}

function maxPoseDiff(a: ReturnType<typeof evaluate>, b: ReturnType<typeof evaluate>): number {
  const pa = packPose(a);
  const pb = packPose(b);
  expect(pa).toHaveLength(70);
  let max = 0;
  for (let i = 0; i < pa.length; i++) {
    let d: number;
    if (ANGLE_INDICES.has(i)) {
      d = Math.abs(wrapAngle(pa[i] - pb[i]));
    } else if (CYCLE_PHASE_INDICES.has(i)) {
      d = Math.min(wrapUnit(pa[i] - pb[i]), 1 - wrapUnit(pa[i] - pb[i]));
    } else {
      d = Math.abs(pa[i] - pb[i]);
    }
    if (d > max) max = d;
  }
  return max;
}

function expectAllFinite(p: ReturnType<typeof evaluate>): void {
  const flat = packPose(p);
  expect(flat).toHaveLength(70);
  for (const v of flat) {
    expect(Number.isFinite(v)).toBe(true);
  }
}

describe('CatAnimations.evaluate', () => {
  it('produces finite poses for all 17 clips across progress, yaw, and ambientTime', () => {
    expect(ALL_CLIPS).toHaveLength(17);
    const progresses = Array.from({ length: 41 }, (_, i) => -0.2 + (1.4 * i) / 40);
    const yaws = [-2, -0.78, 0, 1.3];
    const ambientTimes = [0, 3.7, 42.125];

    for (const clip of ALL_CLIPS) {
      for (const progress of progresses) {
        for (const yaw of yaws) {
          for (const ambientTime of ambientTimes) {
            expectAllFinite(evaluate(clip, progress, yaw, ambientTime));
          }
        }
      }
    }
  });

  it('exposes CatAnimations.evaluate with matching defaults and deterministic results', () => {
    expect(CatAnimations.evaluate).toBe(evaluate);
    const defaultYaw = evaluate('leftPaw', 0.3);
    const explicitYaw = evaluate('leftPaw', 0.3, -45 * (Math.PI / 180), 0);
    expect(maxPoseDiff(defaultYaw, explicitYaw)).toBeLessThan(1e-12);

    // ambientTime is unused by deterministic clips
    expect(maxPoseDiff(evaluate('meow', 0.4, 0.5, 0), evaluate('meow', 0.4, 0.5, 999))).toBe(0);
  });

  it('wraps progress for looping clips and clamps for one-shot clips', () => {
    for (const clip of ALL_CLIPS) {
      if (CAT_CLIP_META[clip].loops) {
        expect(maxPoseDiff(evaluate(clip, 1.0, 0.3), evaluate(clip, 0.0, 0.3))).toBeLessThan(1e-12);
        for (const p of [0.13, 0.42, 0.77]) {
          expect(maxPoseDiff(evaluate(clip, p + 3, -0.4), evaluate(clip, p, -0.4))).toBeLessThan(1e-9);
        }
      } else {
        expect(maxPoseDiff(evaluate(clip, -0.5), evaluate(clip, 0))).toBe(0);
        expect(maxPoseDiff(evaluate(clip, 1.5), evaluate(clip, 1))).toBe(0);
      }
    }
  });

  it('keeps looping clips continuous across the 0/1 loop seam', () => {
    for (const clip of ALL_CLIPS) {
      if (!CAT_CLIP_META[clip].loops) continue;
      const seamDiff = maxPoseDiff(evaluate(clip, 0), evaluate(clip, 1 - 1e-6));
      expect(seamDiff, `loop seam diff for ${clip}`).toBeLessThan(0.05);
    }
  });

  it('returns freshly-owned nested objects on every call', () => {
    for (const clip of ALL_CLIPS) {
      const first = evaluate(clip, 0.35, 0.4);
      const snapshot = clonePose(first);
      first.legFL.x += 1000;
      first.legFR.z -= 500;
      first.fx.zzz = 99;
      first.fx.impactL = -77;
      first.root.yaw += 10;
      first.head.pitch = 123;
      first.tail.side = -88;

      const second = evaluate(clip, 0.35, 0.4);
      expect(maxPoseDiff(second, snapshot)).toBe(0);
    }

    // Endpoint blends also return clones rather than shared references
    const base = makePose();
    const blended = blend(base, base, 0);
    blended.legFL.x = 999;
    expect(base.legFL.x).not.toBe(999);
  });
});

describe('Specific clip behavior', () => {
  it('meow opens mouth mid-clip above 0.15', () => {
    let peak = 0;
    let peakQ = 0;
    for (let i = 0; i <= 200; i++) {
      const q = i / 200;
      const p = evaluate('meow', q);
      if (p.mouth.open > peak) {
        peak = p.mouth.open;
        peakQ = q;
      }
    }
    expect(peak).toBeGreaterThan(0.15);
    expect(peakQ).toBeGreaterThan(0.1);
    expect(peakQ).toBeLessThan(0.8);
    expect(meowEnvelope(0.4)).toBeGreaterThan(0.5);
  });

  it('sleep keeps eyes near closed and zzz elevated', () => {
    for (let i = 0; i <= 32; i++) {
      const p = evaluate('sleep', i / 32);
      expect(p.eyes.open).toBeLessThanOrEqual(0.001);
      expect(p.fx.zzz).toBeGreaterThan(0.95);
      expect(p.shadow.scale).toBeCloseTo(1.05, 10);
    }
  });

  it('stretch lowers chest and extends front paws, responding to height', () => {
    const idle = evaluate('idle', 0);
    for (const q of [0.25, 0.5, 0.75]) {
      const s = evaluate('stretch', q);
      expect(s.chest.y).toBeLessThan(idle.chest.y - 8);
      expect(s.legFL.z).toBeCloseTo(40, 10);
      expect(s.legFR.z).toBeCloseTo(40, 10);
      expect(s.legFL.x).toBeGreaterThan(0);
      expect(s.legFR.x).toBeLessThan(0);
    }
    const raised = evalStretchAt(0.5, 20);
    expect(raised.legFL.y).toBeCloseTo(20, 10);
    expect(raised.legFR.y).toBeCloseTo(20, 10);
    expect(raised.chest.y).toBeGreaterThan(evalStretchAt(0.5, 0).chest.y);
    expect(CatAnimations.evalStretchAt).toBe(evalStretchAt);
  });

  it('lieDown settles into sleep and exposes lieDownSeatedProgress', () => {
    expect(lieDownSeatedProgress).toBe(0.36);
    expect(CatAnimations.lieDownSeatedProgress).toBe(0.36);
    const seated = evaluate('lieDown', lieDownSeatedProgress);
    const sit = evaluate('sit', 0);
    expect(Math.abs(seated.pelvis.y - sit.pelvis.y)).toBeLessThan(1.5);

    const end = evaluate('lieDown', 1);
    const sleep = evaluate('sleep', 0);
    expect(end.eyes.open).toBeLessThan(0.05);
    expect(end.fx.zzz).toBeCloseTo(1, 10);
    expect(maxPoseDiff(end, sleep)).toBeLessThan(1e-9);
  });

  it('evaluateRoll produces angle-driven pitch rotation and curl blending', () => {
    const tau = Math.PI * 2;
    const r0 = evaluateRoll(0, 1);
    const rHalf = evaluateRoll(tau / 2, 1);
    const rThreeQuarter = evaluateRoll(tau * 0.75, 1);
    const rFull = evaluateRoll(tau, 1);
    expect(r0.root.pitch).toBeCloseTo(0, 10);
    expect(rHalf.root.pitch).toBeCloseTo(Math.PI, 10);
    expect(rThreeQuarter.root.pitch).toBeCloseTo(tau * 0.75, 10);
    expect(rFull.root.pitch).toBeCloseTo(0, 10); // evaluateRoll wraps phase via frac(angle / tau)
    expect(r0.root.pivotY).toBe(22);

    // curl < 0.995 blends toward idle stance
    const standing = evaluateRoll(0.8, 0);
    expect(maxPoseDiff(standing, evaluate('idle', 0))).toBeLessThan(1e-9);

    // landingBounce squashes root
    const bounced = evaluateRoll(0.8, 0, 0.5);
    expect(bounced.root.squash).toBeLessThan(standing.root.squash);
    expect(CatAnimations.evaluateRoll).toBe(evaluateRoll);
  });

  it('leftPaw and rightPaw strike with mirrored front paws and impact channels', () => {
    let maxL = 0;
    let maxR = 0;
    for (let i = 0; i <= 100; i++) {
      const q = i / 100;
      const l = evaluate('leftPaw', q, -Math.PI / 4);
      const r = evaluate('rightPaw', q, Math.PI / 4);
      expectAllFinite(l);
      expectAllFinite(r);
      maxL = Math.max(maxL, l.legFL.z);
      maxR = Math.max(maxR, r.legFR.z);
    }
    expect(maxL).toBeGreaterThan(35);
    expect(maxR).toBeGreaterThan(35);

    // At strike time impact FX land on the striking side
    const hitL = evaluate('leftPaw', 0.42, -Math.PI / 4);
    const hitR = evaluate('rightPaw', 0.42, Math.PI / 4);
    expect(hitL.fx.impactL).toBeGreaterThan(0.5);
    expect(hitR.fx.impactR).toBeGreaterThan(0.5);
  });

  it('spinAndFall spins, falls on its side with dizzy eyes and stars, then recovers', () => {
    const mid = evaluate('spinAndFall', 0.3);
    expect(Math.abs(mid.root.yaw)).toBeGreaterThan(1.0);
    const fallen = evaluate('spinAndFall', 0.68);
    expect(Math.abs(fallen.root.roll)).toBeGreaterThan(1.5);
    expect(fallen.eyes.dizzy).toBeGreaterThan(0.9);
    expect(fallen.fx.stars).toBeGreaterThan(0.5);
    const end = evaluate('spinAndFall', 1);
    expect(maxPoseDiff(end, evaluate('idle', 0))).toBeLessThan(1e-9);
  });
});

describe('Public helpers used by CatStateMachine and controllers', () => {
  it('blend clamps weight and matches CatPose.lerp in the interior', () => {
    const a = evaluate('idle', 0.1);
    const b = evaluate('sit', 0.3);
    expect(maxPoseDiff(blend(a, b, -1), a)).toBe(0);
    expect(maxPoseDiff(blend(a, b, 2), b)).toBe(0);
    expect(maxPoseDiff(blend(a, b, 0.3), CatPose.lerp(a, b, 0.3))).toBeLessThan(1e-12);
  });

  it('evaluateSitStandUpAnticipation blends from idleZero', () => {
    const idleZero = evaluate('idle', 0);
    expect(maxPoseDiff(evaluateSitStandUpAnticipation(0), idleZero)).toBeLessThan(1e-12);
    const full = evaluateSitStandUpAnticipation(1);
    expect(full.pelvis.y).toBeCloseTo(idleZero.pelvis.y + 1.5, 10);
    expect(full.chest.y).toBeCloseTo(idleZero.chest.y - 2.0, 10);
    expect(full.head.pitch).toBeCloseTo(idleZero.head.pitch + 4 * (Math.PI / 180), 10);
  });

  it('applyScream mutates pose in place and preserves reference identity', () => {
    const p = makePose();
    const headRef = p.head;
    applyScream(p, 0.8, 1.0, 0.25);
    expect(p.mouth.open).toBeGreaterThan(0.3);
    expect(p.fx.meow).toBeGreaterThan(0.7);
    expect(p.fx.loud).toBe(1.0);
    expect(p.fx.boil).toBe(Math.floor(0.25 * 7) % 3);
    expect(p.head).toBe(headRef);
  });

  it('packPose and unpackPose round-trip all 70 channels with fresh objects', () => {
    const p = evaluate('spinAndFall', 0.58, 1.1);
    const packed = packPose(p);
    expect(packed).toHaveLength(70);
    const unpacked = unpackPose(packed);
    expect(packPose(unpacked)).toEqual(packed);
    unpacked.legFL.x = 1234;
    expect(p.legFL.x).not.toBe(1234);
  });

  it('mirroredPoseX produces independent mirrored poses', () => {
    const base = evaluate('idle', 0);
    const mirror = mirroredPoseX(base);
    expect(mirror).not.toBe(base);
    expect(mirror.legFL.x).toBeCloseTo(-base.legFR.x, 12);
    expect(mirror.root.yaw).toBeCloseTo(-base.root.yaw, 12);
    expect(mirror.earL).toEqual(base.earR);
  });
});
