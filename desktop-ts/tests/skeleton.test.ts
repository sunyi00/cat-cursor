import { describe, expect, it } from 'vitest';
import { CatPose, Vec3, clonePose, makePose } from '../src/core/pose';
import type { CatPose as CatPoseType } from '../src/core/pose';
import {
  CatProjection,
  CatRigSolver,
  CatRigSpec,
  CatRootFrame,
  SolvedCatRig,
  earSlice,
  projectRigYDown,
  solve,
} from '../src/core/skeleton';
import type { SolvedLeg } from '../src/core/skeleton';
import type { CatClip } from '../src/core/types';

const ALL_CLIPS: CatClip[] = [
  'idle', 'walk', 'run', 'sit', 'loading', 'lieDown', 'sleep', 'wakeUp',
  'leftPaw', 'rightPaw', 'bothPaws', 'drag', 'spinAndFall', 'purrAndTurn',
  'stretch', 'meow', 'roll',
];

function expectVecClose(a: Vec3, b: Vec3, eps = 1e-9): void {
  expect(a.x).toBeCloseTo(b.x, 8);
  expect(a.y).toBeCloseTo(b.y, 8);
  expect(a.z).toBeCloseTo(b.z, 8);
  expect(Math.abs(a.x - b.x)).toBeLessThan(eps * 10 + 1e-12);
}

function expectFiniteRig(rig: ReturnType<typeof solve>): void {
  const vecs: Vec3[] = [
    rig.root, rig.pelvis, rig.spine, rig.chest, rig.neck, rig.head,
    rig.earL.base, rig.earL.tip, rig.earR.base, rig.earR.tip,
    rig.headAxisX, rig.headAxisY, rig.headAxisZ,
    rig.mid, rig.neckCtl, rig.back,
    ...rig.tail,
  ];
  for (const leg of [rig.legFL, rig.legFR, rig.legBL, rig.legBR]) {
    vecs.push(leg.hip, leg.knee, leg.paw, leg.foot, leg.toe, leg.dir, leg.floor);
  }
  for (const v of vecs) {
    expect(Number.isFinite(v.x)).toBe(true);
    expect(Number.isFinite(v.y)).toBe(true);
    expect(Number.isFinite(v.z)).toBe(true);
  }
  expect(Number.isFinite(rig.up)).toBe(true);
  expect(Number.isFinite(rig.spineLen)).toBe(true);
}

function makeSittingPose(): CatPoseType {
  return makePose({
    pelvis: { x: 0, y: 11, z: -14, roll: 0 },
    chest: { x: 0, y: 32, z: -2, roll: 0 },
    head: { x: 0, y: 54, z: 8, yaw: 0.2, pitch: -0.15, roll: 0 },
    legFL: { x: 9, y: 0, z: 20, curl: 0 },
    legFR: { x: -9, y: 0, z: 20, curl: 0 },
    legBL: { x: 12, y: 2, z: -14, curl: 0.4 },
    legBR: { x: -12, y: 2, z: -14, curl: 0.4 },
    tail: { lift: 0.4, curlUp: 0.6, ground: 1 },
  });
}

function makeCrouchedPose(): CatPoseType {
  return makePose({
    root: { x: 3, y: -4, z: 2, yaw: 0.4, pitch: 0.18, roll: -0.12, pivotY: 14, squash: 1.15 },
    pelvis: { x: 1, y: 15, z: -17, roll: 0.08 },
    chest: { x: -1, y: 17, z: 14, roll: -0.1 },
    head: { x: 2, y: 30, z: 26, yaw: -0.35, pitch: 0.25, roll: 0.15 },
    earL: { pitch: 0.4, splay: -0.2 },
    earR: { pitch: 0.3, splay: 0.25 },
    legFL: { x: 12, y: 3, z: 22, curl: 0.5 },
    legFR: { x: -11, y: 1, z: 19, curl: 0.2 },
    legBL: { x: 13, y: 0, z: -19, curl: 0.7 },
    legBR: { x: -13, y: 2, z: -15, curl: 0.3 },
    tail: { lift: 0.9, side: 0.5, curlUp: 1.2, curlSide: 1.8, wave: 0.8, phase: 1.3, ground: 0.7 },
  });
}

describe('CatRigSpec', () => {
  it('exposes exact rig constants from Swift', () => {
    expect(CatRigSpec.elevationDeg).toBe(22);
    expect(CatRigSpec.elevationRad).toBeCloseTo((22 * Math.PI) / 180, 15);
    expect(CatRigSpec.sinElev).toBe(Math.sin(CatRigSpec.elevationRad));
    expect(CatRigSpec.cosElev).toBe(Math.cos(CatRigSpec.elevationRad));
    expect(CatRigSpec.skull).toEqual([26, 20, 21.5]);
    expect(CatRigSpec.thigh).toBe(11.5);
    expect(CatRigSpec.shin).toBe(11);
    expect(CatRigSpec.upper).toBe(10.5);
    expect(CatRigSpec.fore).toBe(10.5);
    expect(CatRigSpec.tailN).toBe(12);
    expect(CatRigSpec.tailLen).toBe(52);
    expect(CatRigSpec.rigUnitsPerUnit).toBe(60);
    expect(CatRigSpec.pawReachRigUnits).toBe(41.8);
  });
});

describe('CatRootFrame', () => {
  it('is identity for default root and applies pivot and lift offsets', () => {
    const frame = new CatRootFrame(CatPose.rest().root);
    const v = new Vec3(3, 17, -5);
    expectVecClose(frame.dir(v), v);
    expectVecClose(frame.vec(v), v);
    expectVecClose(frame.pt(v), v);

    frame.lift = 4;
    expectVecClose(frame.pt(v), new Vec3(3, 21, -5));

    const raised = new CatRootFrame({ ...CatPose.rest().root, y: 10, pivotY: 20, squash: 1.5 });
    const p = raised.pt(new Vec3(0, 20, 0));
    // pt maps y -> (y*sq - pivotY) + pivotY + rootY = (20*1.5 - 20) + 20 + 10 = 40
    expect(p.y).toBeCloseTo(40, 9);
  });

  it('clamps squash to [0.4, 2.0] and scales vec by kx, sq, kx', () => {
    const low = new CatRootFrame({ ...CatPose.rest().root, squash: 0.1 });
    expect(low.sq).toBeCloseTo(0.4, 12);
    expect(low.kx).toBeCloseTo(1 / Math.sqrt(0.4), 12);
    const v = low.vec(new Vec3(2, 3, 5));
    expect(v.x).toBeCloseTo(2 * low.kx, 12);
    expect(v.y).toBeCloseTo(3 * 0.4, 12);
    expect(v.z).toBeCloseTo(5 * low.kx, 12);

    const high = new CatRootFrame({ ...CatPose.rest().root, squash: 99 });
    expect(high.sq).toBe(2.0);
  });

  it('dir rotates without squash and pt applies yaw rotation around pivotY', () => {
    const root = { ...CatPose.rest().root, yaw: Math.PI / 2, pivotY: 10, rootY: 0 };
    const frame = new CatRootFrame({ ...root, y: 7 });
    const d = frame.dir(new Vec3(1, 0, 0));
    expectVecClose(d, new Vec3(0, 0, -1), 1e-9);

    const local = new Vec3(0, 20, 0);
    const w = frame.pt(local);
    // y - pivotY = 10 above pivot, pivot at rootY=7 + pivotY=10 -> 27
    expect(w.y).toBeCloseTo(27, 9);
  });
});

describe('CatRigSolver.solve', () => {
  it('solves rest pose with finite landmarks, 13 tail points, and exact metadata', () => {
    const pose = CatPose.rest();
    const rig = CatRigSolver.solve(pose);
    expectFiniteRig(rig);
    expect(rig.tail).toHaveLength(CatRigSpec.tailN + 1);
    expect(rig.root.x).toBe(0);
    expect(rig.root.y).toBe(0);
    expect(rig.root.z).toBe(0);
    expect(rig.spineLen).toBeCloseTo(Math.hypot(2, 28), 10);
    expect(rig.legFL.side).toBe(1);
    expect(rig.legFR.side).toBe(-1);
    expect(rig.legBL.side).toBe(1);
    expect(rig.legBR.side).toBe(-1);
    expect(rig.legFL.isFront).toBe(true);
    expect(rig.legFR.isFront).toBe(true);
    expect(rig.legBL.isFront).toBe(false);
    expect(rig.legBR.isFront).toBe(false);
    expect(rig.headPoint(0, 0, 0).x).toBeCloseTo(rig.head.x, 12);
    expectVecClose(rig.headPoint(1, 0, 0), rig.head.add(rig.headAxisX));
    expect(rig.legFL.dir.length).toBeCloseTo(1, 10);
  });

  it('preserves upper/lower segment lengths for reachable standing and uniform stretch for sitting targets', () => {
    const poses: Array<[string, CatPoseType]> = [
      ['rest', CatPose.rest()],
      ['neutralStanding', CatPose.neutralStanding()],
      ['sitting', makeSittingPose()],
    ];
    for (const [name, pose] of poses) {
      const rig = solve(pose);
      expectFiniteRig(rig);
      const cases: Array<[SolvedLeg, number, number]> = [
        [rig.legFL, CatRigSpec.upper, CatRigSpec.fore],
        [rig.legFR, CatRigSpec.upper, CatRigSpec.fore],
        [rig.legBL, CatRigSpec.thigh, CatRigSpec.shin],
        [rig.legBR, CatRigSpec.thigh, CatRigSpec.shin],
      ];
      for (const [leg, upper, lower] of cases) {
        const hipKnee = leg.hip.sub(leg.knee).length;
        const kneePaw = leg.knee.sub(leg.paw).length;
        // Both bones share the same stretch factor; when reachable stretch is 1.
        expect(hipKnee / upper).toBeCloseTo(kneePaw / lower, 7);
        expect(hipKnee).toBeGreaterThanOrEqual(upper - 1e-7);
        expect(hipKnee).toBeLessThanOrEqual(upper * 1.7 + 1e-7);
        if (name !== 'sitting') {
          expect(hipKnee).toBeCloseTo(upper, 7);
          expect(kneePaw).toBeCloseTo(lower, 7);
        }
      }
      expect(rig.legFL.hip.sub(rig.legFR.hip).x).toBeGreaterThan(0);
      if (name === 'sitting') {
        // Sitting keeps rear hips lower than front shoulders
        expect(rig.legBL.hip.y).toBeLessThan(rig.legFL.hip.y);
      }
    }
  });

  it('clamps and stretches unreachable extreme leg targets without NaN or unbounded reach', () => {
    const base = makeCrouchedPose();
    // squash = 1 keeps frame.pt a pure rigid transform (rotation + translation).
    base.root.squash = 1;
    const extremes: Array<[string, Partial<CatPoseType['legFL']>]> = [
      ['very far', { x: 600, y: 400, z: -500, curl: 0 }],
      ['very close to hip', { x: 0, y: 0, z: 0, curl: 1 }],
      ['negative lift deep underground', { x: -30, y: -200, z: 40, curl: -5 }],
      ['over-unit curl clamped', { x: 14, y: 25, z: 20, curl: 9 }],
    ];
    for (const [, patch] of extremes) {
      const pose = clonePose(base);
      pose.legFL = { ...pose.legFL, ...patch };
      const rig = solve(pose);
      expectFiniteRig(rig);
      const maxReach = (CatRigSpec.upper + CatRigSpec.fore) * 0.985;
      // Maximum bone stretch is capped at 1.7x in solveTwoBoneIK.
      const maxUpper = CatRigSpec.upper * 1.7 + 1e-6;
      expect(rig.legFL.hip.sub(rig.legFL.knee).length).toBeLessThanOrEqual(maxUpper);
      // Clamped paw target stays within maxReach * 1.7 of the hip.
      const pawToHip = rig.legFL.paw.sub(rig.legFL.hip).length;
      expect(pawToHip).toBeLessThanOrEqual(maxReach * 1.7 + 1e-6);
    }
  });

  it('keeps tail segments near segment length and above floor with full ground weight', () => {
    const pose = makeCrouchedPose();
    pose.root.squash = 1;
    pose.root.pitch = 0;
    pose.root.roll = 0;
    pose.tail.ground = 1;
    pose.tail.lift = 0.15;
    const rig = solve(pose);
    const segLen = CatRigSpec.tailLen / CatRigSpec.tailN;
    for (let i = 0; i <= CatRigSpec.tailN; i++) {
      const floorY = pose.root.y + SolvedCatRig.tailRadius(i);
      expect(rig.tail[i].y).toBeGreaterThanOrEqual(floorY - 1e-6);
      if (i > 0) {
        const seg = rig.tail[i].sub(rig.tail[i - 1]).length;
        expect(seg).toBeGreaterThan(segLen * 0.85);
        expect(seg).toBeLessThan(segLen * 1.05);
      }
    }
  });

  it('produces monotonically decreasing tailRadius from tailR0 to tailR1', () => {
    expect(SolvedCatRig.tailRadius(0)).toBeCloseTo(CatRigSpec.tailR0, 12);
    expect(SolvedCatRig.tailRadius(CatRigSpec.tailN)).toBeCloseTo(CatRigSpec.tailR1, 12);
    for (let i = 1; i <= CatRigSpec.tailN; i++) {
      expect(SolvedCatRig.tailRadius(i)).toBeLessThan(SolvedCatRig.tailRadius(i - 1));
    }
  });

  it('mirrors symmetric torso hips and ears left-right for a left-right symmetric pose', () => {
    const pose = makePose({
      legFL: { x: 10, y: 0, z: 18 },
      legFR: { x: -10, y: 0, z: 18 },
      legBL: { x: 10, y: 0, z: -18 },
      legBR: { x: -10, y: 0, z: -18 },
    });
    const rig = solve(pose);
    expect(rig.legFL.hip.x).toBeCloseTo(-rig.legFR.hip.x, 9);
    expect(rig.legFL.hip.y).toBeCloseTo(rig.legFR.hip.y, 9);
    expect(rig.legFL.hip.z).toBeCloseTo(rig.legFR.hip.z, 9);
    expect(rig.earL.base.x).toBeCloseTo(-rig.earR.base.x, 9);
    expect(rig.earL.tip.x).toBeCloseTo(-rig.earR.tip.x, 9);
    expect(rig.earL.tip.y).toBeCloseTo(rig.earR.tip.y, 9);
    expect(rig.earL.tip.z).toBeCloseTo(rig.earR.tip.z, 9);
  });

  it('never mutates the input CatPose or returns shared state across calls', () => {
    const pose = makeCrouchedPose();
    const before = JSON.stringify(pose);
    const r1 = solve(pose);
    expect(JSON.stringify(pose)).toBe(before);
    const r2 = solve(pose);
    expect(r1.tail).not.toBe(r2.tail);
    expect(r1.head).not.toBe(r2.head);
    r1.tail[0].x += 1000;
    expect(r2.tail[0].x).not.toBe(r1.tail[0].x);
  });

  it('keeps head bone axes orthonormal up to headScale for unsquashed root', () => {
    const pose = makeSittingPose();
    pose.root.squash = 1;
    pose.root.yaw = 0.7;
    pose.root.pitch = -0.3;
    pose.root.roll = 0.2;
    const rig = solve(pose);
    expect(rig.headAxisX.length).toBeCloseTo(CatRigSpec.headScale, 9);
    expect(rig.headAxisY.length).toBeCloseTo(CatRigSpec.headScale, 9);
    expect(rig.headAxisZ.length).toBeCloseTo(CatRigSpec.headScale, 9);
    expect(rig.headAxisX.dot(rig.headAxisY)).toBeCloseTo(0, 9);
    expect(rig.headAxisY.dot(rig.headAxisZ)).toBeCloseTo(0, 9);
  });
});

describe('CatRigSolver.earSlice', () => {
  it('computes symmetric ear slices across side=+1 and side=-1', () => {
    const ear = { pitch: 0.35, splay: -0.22 };
    for (const depth of [0, 5, CatRigSpec.earH, 20]) {
      const left = CatRigSolver.earSlice(1, ear, depth);
      const right = earSlice({ side: -1, ear, depth });
      expect(left.x).toBeCloseTo(-right.x, 12);
      expect(left.y).toBeCloseTo(right.y, 12);
      expect(left.z).toBeCloseTo(right.z, 12);
      expect(left.hw).toBeCloseTo(right.hw, 12);
      expect(left.th).toBeCloseTo(right.th, 12);
      expect(left.a).toBeCloseTo(right.a, 12);
      expect(left.b).toBeCloseTo(-right.b, 12);
      expect(left.hw).toBeGreaterThan(0);
      expect(left.th).toBeGreaterThan(0);
    }
  });

  it('places ear tip at unrotated tip constants for zero pitch/splay at depth 0', () => {
    const s = earSlice(1, { pitch: 0, splay: 0 }, 0);
    // For pitch=0, ay = earTipY -> y = 41; width at depth 0: fo = fi = 1 -> ax = earTipX
    expect(s.y).toBeCloseTo(CatRigSpec.earTipY, 10);
    expect(s.x).toBeCloseTo(CatRigSpec.earTipX, 10);
    expect(s.hw).toBeCloseTo(1, 12);
    expect(s.th).toBeCloseTo(1, 12);

    const baseS = earSlice(1, { pitch: 0, splay: 0 }, CatRigSpec.earH);
    expect(baseS.y).toBeLessThan(s.y);
    expect(baseS.hw).toBeGreaterThan(s.hw);
  });

  it('matches SolvedEar endpoints via rig.headPoint', () => {
    const pose = makeCrouchedPose();
    const rig = solve(pose);
    const tipL = earSlice(1, pose.earL, 0);
    const baseL = earSlice({ side: 1, ear: pose.earL, depth: CatRigSpec.earH });
    expectVecClose(rig.headPoint(tipL.x, tipL.y, tipL.z), rig.earL.tip);
    expectVecClose(rig.headPoint(baseL.x, baseL.y, baseL.z), rig.earL.base);
  });
});

describe('projectRigYDown', () => {
  it('projects with exact 22-degree elevation formula and preserves x', () => {
    const v = new Vec3(12, 34, -21);
    const p = projectRigYDown(v);
    const q = CatRigSolver.projectRigYDown(v);
    expect(p.x).toBe(12);
    expect(p.y).toBeCloseTo(v.z * CatRigSpec.sinElev - v.y * CatRigSpec.cosElev, 12);
    expect(p.depth).toBeCloseTo(v.z * CatRigSpec.cosElev + v.y * CatRigSpec.sinElev, 12);
    expect(q).toEqual(p);
    // Camera pitch axis rotation preserves orthographic depth/y unit length
    expect(Math.hypot(p.y, p.depth)).toBeCloseTo(Math.hypot(v.y, v.z), 10);
  });
});

describe('CatProjection', () => {
  it('computes rigScale, pawContactAnchor and renderAnchorYFactor', () => {
    expect(CatProjection.rigScale(120)).toBeCloseTo(2, 12);
    expect(CatProjection.renderAnchorYFactor).toBe(0.56);
    const a1 = CatProjection.pawContactAnchor('idle');
    const a2 = CatProjection.pawContactAnchor('roll');
    expect(a1.x).toBe(0);
    expect(a1.y).toBe(0);
    expect(a1.z).toBe(41.8);
    expectVecClose(a1, a2);
    for (const clip of ALL_CLIPS) {
      expectVecClose(CatProjection.pawContactAnchor(clip), a1);
    }
  });

  it('applies roll, pitch, rootOffset, yaw in exact Swift order in toWorld and project', () => {
    const local = new Vec3(5, 12, -9);
    const roll = 0.25, pitch = -0.31, yaw = 0.8;
    const offset = new Vec3(3, -2, 7);
    const proj = new CatProjection({
      center: { x: 100, y: 200 },
      pixelsPerUnit: 60,
      yaw,
      bodyRoll: roll,
      bodyPitch: pitch,
      rootOffset: offset,
    });
    const expectedWorld = local.rotatedZ(roll).rotatedX(pitch).add(offset).rotatedY(yaw);
    expectVecClose(proj.toWorld(local), expectedWorld);

    const projected = proj.project(local);
    const rigS = CatProjection.rigScale(60);
    const cosP = Math.cos(proj.cameraPitch), sinP = Math.sin(proj.cameraPitch);
    expect(projected.point.x).toBeCloseTo(100 + expectedWorld.x * rigS, 10);
    expect(projected.point.y).toBeCloseTo(
      200 + (expectedWorld.y * cosP - expectedWorld.z * sinP) * rigS,
      10,
    );
    expect(projected.depth).toBeCloseTo(expectedWorld.y * sinP + expectedWorld.z * cosP, 10);
    expect(projected.scale).toBe(1);
  });

  it('supports positional constructor arguments and yaw=0/yaw=pi mirror symmetry', () => {
    const local = new Vec3(4, 20, 15);
    const p0 = new CatProjection({ x: 50, y: 60 }, 80, 0, 0, 0, Vec3.zero(), 0);
    const pPi = new CatProjection({ x: 50, y: 60 }, 80, Math.PI, 0, 0, Vec3.zero(), 0);
    const a = p0.project(local);
    const b = pPi.project(local);
    expect(a.point.x - 50).toBeCloseTo(-(b.point.x - 50), 9);
    expect(a.point.y).toBeCloseTo(b.point.y, 9);
    expect(a.depth).toBeCloseTo(-b.depth, 9);

    // Yaw rotation equivalence: projecting at yaw θ equals projecting at yaw 0 of local.rotatedY(θ)
    const theta = 0.93;
    const rotatedProj = new CatProjection({ x: 0, y: 0 }, 100, theta);
    const flatProj = new CatProjection({ x: 0, y: 0 }, 100, 0);
    const r1 = rotatedProj.project(local);
    const r2 = flatProj.project(local.rotatedY(theta));
    expect(r1.point.x).toBeCloseTo(r2.point.x, 10);
    expect(r1.point.y).toBeCloseTo(r2.point.y, 10);
    expect(r1.depth).toBeCloseTo(r2.depth, 10);
  });

  it('screenOffsetFromCenter matches render anchor offset for both call shapes', () => {
    const localPoint = CatProjection.pawContactAnchor('leftPaw');
    const ppu = 117.6;
    const yaw = 0.45;
    const a = CatProjection.screenOffsetFromCenter(localPoint, yaw, ppu);
    const b = CatProjection.screenOffsetFromCenter({
      localPoint, yaw, pixelsPerUnit: ppu, bodyRoll: 0.1, bodyPitch: -0.2,
    });
    const c = CatProjection.screenOffsetFromCenter(
      { localPoint, yaw, pixelsPerUnit: ppu },
    );
    const expected = new CatProjection({
      center: { x: 0, y: -ppu * CatProjection.renderAnchorYFactor },
      pixelsPerUnit: ppu,
      yaw,
    }).project(localPoint).point;
    expect(a.x).toBeCloseTo(expected.x, 10);
    expect(a.y).toBeCloseTo(expected.y, 10);
    expect(c.x).toBeCloseTo(a.x, 10);
    expect(c.y).toBeCloseTo(a.y, 10);
    expect(Number.isFinite(b.x)).toBe(true);
    expect(Number.isFinite(b.y)).toBe(true);
  });
});
