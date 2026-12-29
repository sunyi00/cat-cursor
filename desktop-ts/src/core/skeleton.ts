import { CatPose, Vec3 } from './pose';
import type { Ear, LegTarget, Root } from './pose';
import type { CatClip, Point } from './types';

/** Unlabeled 2-tuple from Swift `(Double, Double)`. */
export type Tuple2 = [number, number];
/** Unlabeled 3-tuple from Swift `(Double, Double, Double)`. */
export type Tuple3 = [number, number, number];
/** Named projection result matching Swift `(x: Double, y: Double, depth: Double)`. */
export interface RigProjection2D {
  x: number;
  y: number;
  depth: number;
}

/** Exact rig dimensions ported 1:1 from `CatSkeleton.swift` (`CatRigSpec`). */
export const CatRigSpec = {
  elevationDeg: 22.0,
  elevationRad: (22.0 * Math.PI) / 180.0,
  sinElev: Math.sin((22.0 * Math.PI) / 180.0),
  cosElev: Math.cos((22.0 * Math.PI) / 180.0),

  headScale: 0.8,
  headPull: 0.85,

  skull: [26.0, 20.0, 21.5] as Tuple3,
  thigh: 11.5,
  shin: 11.0,
  upper: 10.5,
  fore: 10.5,
  tailN: 12,
  tailLen: 52.0,
  tailR0: 4.5,
  tailR1: 1.7,
  outline: 3.1,
  eyeAz: 0.485,
  eyeEl: 0.12,
  eyeR: 5.6,
  eyeW: 1.5,
  spinEl: 0.99,
  spinR: 7.4,
  spokeL: 5.4,
  spokeW: 3.5,

  bodyPelvis: [14.8, 19.0] as Tuple2,
  bodyMid: [14.4, 19.0] as Tuple2,
  bodyChest: [14.6, 16.4] as Tuple2,
  bodyNeck: [10.6, 12.6] as Tuple2,
  bodyFront: [7.4, 6.4] as Tuple2,
  bodyBack0: [8.6, 12.0] as Tuple2,
  bodyBack1: [7.2, 9.5] as Tuple2,
  bodyPaw: 5.1,
  bodyFoot: [4.5, 7.0, 5.2] as Tuple3,
  earMelt: 2.0,

  earTipX: 15.5,
  earTipY: 41.0,
  earTipZ: -2.5,
  earH: 25.0,

  rigUnitsPerUnit: 60.0,
  pawReachRigUnits: 41.8,
};

/** Root squash-stretch & Z-X-Y Euler transform (`aq` in `rig.js`). */
export class CatRootFrame {
  readonly rootX: number;
  readonly rootY: number;
  readonly rootZ: number;
  readonly pivotY: number;
  readonly kx: number;
  readonly sq: number;
  lift: number;

  private readonly cy: number;
  private readonly sy: number;
  private readonly cp: number;
  private readonly sp: number;
  private readonly cr: number;
  private readonly sr: number;

  constructor(root: Root) {
    const sqVal = Math.min(Math.max(root.squash, 0.4), 2.0);
    this.sq = sqVal;
    this.kx = 1.0 / Math.sqrt(sqVal);
    this.pivotY = root.pivotY;
    this.rootX = root.x;
    this.rootY = root.y;
    this.rootZ = root.z;
    this.lift = 0;
    this.cy = Math.cos(root.yaw);
    this.sy = Math.sin(root.yaw);
    this.cp = Math.cos(root.pitch);
    this.sp = Math.sin(root.pitch);
    this.cr = Math.cos(root.roll);
    this.sr = Math.sin(root.roll);
  }

  private rotate(m: number, w: number, t: number): Vec3 {
    const ma = m * this.cr - w * this.sr;
    const x = m * this.sr + w * this.cr;
    const b = x * this.cp - t * this.sp;
    const u = x * this.sp + t * this.cp;
    return new Vec3(ma * this.cy + u * this.sy, b, -ma * this.sy + u * this.cy);
  }

  dir(v: Vec3): Vec3 {
    return this.rotate(v.x, v.y, v.z);
  }

  vec(v: Vec3): Vec3 {
    return this.rotate(v.x * this.kx, v.y * this.sq, v.z * this.kx);
  }

  pt(v: Vec3): Vec3 {
    const w = this.rotate(v.x * this.kx, v.y * this.sq - this.pivotY, v.z * this.kx);
    return new Vec3(w.x + this.rootX, w.y + this.pivotY + this.rootY + this.lift, w.z + this.rootZ);
  }
}

/** Solved 3D articulated leg joints (`tA[nq]` in `rig.js`). */
export interface SolvedLeg {
  hip: Vec3;
  knee: Vec3;
  paw: Vec3;
  foot: Vec3;
  toe: Vec3;
  dir: Vec3;
  /** +1 left, -1 right */
  side: number;
  isFront: boolean;
  floor: Vec3;
}

/** Solved 3D ear segment (`LA` in `rig.js`). */
export interface EarSlice {
  x: number;
  y: number;
  z: number;
  hw: number;
  th: number;
  a: number;
  b: number;
}

/** Solved 3D ear endpoints. */
export interface SolvedEar {
  base: Vec3;
  tip: Vec3;
}

/** Complete analytical IK solution produced by `CatRigSolver.solve` (`fA` in `rig.js`). */
export interface SolvedCatRig {
  root: Vec3;
  pelvis: Vec3;
  spine: Vec3;
  chest: Vec3;
  neck: Vec3;
  head: Vec3;
  earL: SolvedEar;
  earR: SolvedEar;
  legFL: SolvedLeg;
  legFR: SolvedLeg;
  legBL: SolvedLeg;
  legBR: SolvedLeg;
  /** tailN + 1 = 13 points */
  tail: Vec3[];

  headAxisX: Vec3;
  headAxisY: Vec3;
  headAxisZ: Vec3;

  frame: CatRootFrame;
  mid: Vec3;
  neckCtl: Vec3;
  back: Vec3;
  up: number;
  spineLen: number;

  headPoint(x: number, y: number, z: number): Vec3;
}

/** Static helpers namespace for `SolvedCatRig`. */
export const SolvedCatRig = {
  tailRadius(index: number): number {
    const u = Math.pow(index / CatRigSpec.tailN, 0.9);
    return CatRigSpec.tailR0 + (CatRigSpec.tailR1 - CatRigSpec.tailR0) * u;
  },
};

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smooth(e0: number, e1: number, x: number): number {
  const f = clamp((x - e0) / (e1 - e0), 0, 1);
  return f * f * (3.0 - 2.0 * f);
}

function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function computeEarSlice(side: number, ear: Ear, depth: number): EarSlice {
  const curve = (e: number, r: number, p: number): number =>
    r * Math.pow(1.0 - Math.pow(1.0 - Math.min(e / 34.0, 1.0), p), 0.86);
  const fo = 1.0 + curve(depth, 10.4, 1.9);
  const fi = 1.0 + curve(depth, 12.5, 1.6);
  const fth = 1.0 + curve(depth, 9.5, 1.5);
  const k = smooth(-34.0, -10.0, -depth);

  const ax = CatRigSpec.earTipX + (fo - fi) * 0.5;
  const ay = CatRigSpec.earTipY - depth;
  const az = CatRigSpec.earTipZ + 0.06 * depth;
  const g = 15.0, e = 13.0, s = -2.0;
  const pitchAng = -ear.pitch * k;
  const splayAng = -ear.splay * k;

  let w = ax - g;
  let t = ay - e;
  let ma = az - s;
  const cp = Math.cos(pitchAng), sp = Math.sin(pitchAng);
  const cs = Math.cos(splayAng), ss = Math.sin(splayAng);

  let tmp = t * cp - ma * sp;
  ma = t * sp + ma * cp;
  t = tmp;

  tmp = w * cs - t * ss;
  t = w * ss + t * cs;
  w = tmp;

  return {
    x: side * (g + w),
    y: e + t,
    z: s + ma,
    hw: (fo + fi) * 0.5,
    th: fth,
    a: pitchAng,
    b: side * splayAng,
  };
}

function solveTwoBoneIK(
  hip: Vec3,
  target: Vec3,
  rawUpper: number,
  rawLower: number,
  bendHint: Vec3,
): { knee: Vec3; paw: Vec3 } {
  let upperLen = rawUpper;
  let lowerLen = rawLower;
  let diff = target.sub(hip);
  let dist = diff.length;
  const maxReach = (upperLen + lowerLen) * 0.985;
  let clampedTarget = target.clone();

  if (dist > maxReach) {
    const stretch = Math.min(dist / maxReach, 1.7);
    upperLen *= stretch;
    lowerLen *= stretch;
    if (dist > maxReach * 1.7) {
      clampedTarget = hip.add(diff.scale((maxReach * 1.7) / dist));
      diff = clampedTarget.sub(hip);
      dist = maxReach * 1.7;
    }
  }

  const dir = diff.normalized(new Vec3(0, -1, 0));
  const safeDist = Math.max(dist, Math.abs(upperLen - lowerLen) + 0.5);
  let pole = bendHint.sub(dir.scale(bendHint.dot(dir)));
  if (pole.length < 0.05) {
    pole = new Vec3(0, 1, 0).sub(dir.scale(dir.y));
  }
  pole = pole.normalized(new Vec3(0, 1, 0));

  const along = clamp(
    (upperLen * upperLen - lowerLen * lowerLen + safeDist * safeDist) / (2.0 * safeDist),
    -upperLen,
    upperLen,
  );
  const perp = Math.sqrt(Math.max(0.0, upperLen * upperLen - along * along));
  const knee = hip.add(dir.scale(along)).add(pole.scale(perp));
  return { knee, paw: clampedTarget };
}

export function projectRigYDown(v: Vec3): RigProjection2D {
  return {
    x: v.x,
    y: v.z * CatRigSpec.sinElev - v.y * CatRigSpec.cosElev,
    depth: v.z * CatRigSpec.cosElev + v.y * CatRigSpec.sinElev,
  };
}

export function solve(pose: CatPose): SolvedCatRig {
  const frame = new CatRootFrame(pose.root);
  const fPelvis = new Vec3(pose.pelvis.x, pose.pelvis.y, pose.pelvis.z);
  const fChest = new Vec3(pose.chest.x, pose.chest.y, pose.chest.z);
  const spineVec = fChest.sub(fPelvis);
  const spineDir = spineVec.normalized();
  const spineLen = spineVec.length;
  const upFactor = smooth(0.05, 0.85, spineDir.y);

  const fwd = new Vec3(spineVec.x, 0, Math.max(spineVec.z, -6.0) + 9.0 + 6.0 * upFactor).normalized();
  const sideAxis = new Vec3(fwd.z, 0, -fwd.x);

  const torsoOffset = (
    origin: Vec3,
    side: number,
    width: number,
    drop: number,
    forward: number,
    roll: number,
  ): Vec3 => {
    const cr = Math.cos(roll);
    const sr = Math.sin(roll);
    const kv = side * width;
    const uv = -drop;
    const fv = kv * cr - uv * sr;
    const gv = kv * sr + uv * cr;
    return new Vec3(origin.x, origin.y + gv, origin.z).add(sideAxis.scale(fv)).add(fwd.scale(forward));
  };

  let backVec = new Vec3(-fwd.x * upFactor, 1.0 - upFactor, -fwd.z * upFactor);
  backVec = backVec.sub(spineDir.scale(backVec.dot(spineDir))).normalized(new Vec3(0, 1, 0));
  const arch = clamp(1.5 + (28.0 - spineLen) * 0.35, -2.0, 7.0);
  const midLocal = fPelvis.lerped(fChest, 0.5).add(backVec.scale(arch));

  // Automatic body lift so pelvis/chest never sink below ground during pitch/roll/squash
  const minTorsoY = Math.min(frame.pt(fPelvis).y - pose.root.y, frame.pt(fChest).y - pose.root.y);
  frame.lift = Math.max(0.0, 8.0 - minTorsoY);

  // Head orientation & auto floor clearance
  const h = pose.head;
  const cy = Math.cos(h.yaw), sy = Math.sin(h.yaw);
  const cp = Math.cos(h.pitch), sp = Math.sin(h.pitch);
  const cr = Math.cos(h.roll), sr = Math.sin(h.roll);
  const headRot = (nx: number, ny: number, nz: number): Vec3 => {
    const pa = nx * cr - ny * sr;
    const cq = nx * sr + ny * cr;
    const dq = cq * cp - nz * sp;
    const nq = cq * sp + nz * cp;
    return new Vec3(pa * cy + nq * sy, dq, -pa * sy + nq * cy);
  };

  const uHead = CatRigSpec.headScale;
  const axisX = frame.vec(headRot(uHead, 0, 0));
  const axisY = frame.vec(headRot(0, uHead, 0));
  const axisZ = frame.vec(headRot(0, 0, uHead));
  const headPos = frame.pt(fChest.lerped(new Vec3(h.x, h.y, h.z), CatRigSpec.headPull));
  const sk = CatRigSpec.skull;
  const skullHalfHeight = Math.hypot(Math.hypot(axisX.y * sk[0], axisY.y * sk[1]), axisZ.y * sk[2]);
  headPos.y += Math.max(0.0, skullHalfHeight - (headPos.y - pose.root.y));

  const hp = (x: number, y: number, z: number): Vec3 =>
    new Vec3(
      headPos.x + axisX.x * x + axisY.x * y + axisZ.x * z,
      headPos.y + axisX.y * x + axisY.y * y + axisZ.y * z,
      headPos.z + axisX.z * x + axisY.z * y + axisZ.z * z,
    );

  const solveLeg = (side: number, isFront: boolean, target: LegTarget): SolvedLeg => {
    const hipLocal = isFront
      ? torsoOffset(fChest, side, 8.6, 5.0 + 1.0 * upFactor, 1.0 + 9.5 * upFactor, pose.chest.roll)
      : torsoOffset(fPelvis, side, 9.2 + 2.0 * upFactor, 5.0 - 4.0 * upFactor, 2.5 * upFactor, pose.pelvis.roll);
    const liftFactor = smooth(4.0, 16.0, target.y);
    const curlVal = clamp(target.curl, 0.0, 1.0);
    const baseFootDir = new Vec3(0.1 * side, 0, 1).add(fwd.scale(0.6)).normalized();
    const pawTarget = new Vec3(target.x, target.y + 4.6, target.z);
    const limbDir = pawTarget.sub(hipLocal).normalized(new Vec3(0, -1, 0));
    const bendCross = limbDir.cross(sideAxis);
    const bendSign = isFront ? -1.0 : 1.0;
    const sideDotSq = limbDir.dot(sideAxis) * limbDir.dot(sideAxis);
    const bendHint = new Vec3(bendCross.x * bendSign, bendCross.y * bendSign, bendCross.z * bendSign)
      .add((isFront ? new Vec3(0, 1, 0) : fwd).scale(0.7 * bendSign * sideDotSq))
      .add(sideAxis.scale(0.28 * side));

    const ik = isFront
      ? solveTwoBoneIK(hipLocal, pawTarget, CatRigSpec.upper, CatRigSpec.fore, bendHint)
      : solveTwoBoneIK(hipLocal, pawTarget, CatRigSpec.thigh, CatRigSpec.shin, bendHint);

    const shinDir = ik.paw.sub(ik.knee).normalized(new Vec3(0, -1, 0)).add(fwd.scale(isFront ? 0.9 : 0.0)).normalized();
    let footDir = baseFootDir.lerped(shinDir, liftFactor * 0.85).normalized(baseFootDir);
    footDir = footDir.lerped(new Vec3(0, -1, -0.25), curlVal * 0.8).normalized(baseFootDir);
    const footLocal = ik.paw.add(footDir.scale(1.8));
    footLocal.y -= 0.2;

    return {
      hip: frame.pt(hipLocal),
      knee: frame.pt(ik.knee),
      paw: frame.pt(ik.paw),
      foot: frame.pt(footLocal),
      toe: frame.pt(footLocal.add(footDir.scale(6.5))),
      dir: footDir,
      side,
      isFront,
      floor: frame.pt(new Vec3(target.x, target.y, target.z)),
    };
  };

  const legFL = solveLeg(1, true, pose.legFL);
  const legFR = solveLeg(-1, true, pose.legFR);
  const legBL = solveLeg(1, false, pose.legBL);
  const legBR = solveLeg(-1, false, pose.legBR);

  // Solve 12-segment ground-colliding tail
  const tailP = pose.tail;
  const tailN = CatRigSpec.tailN;
  const segLen = CatRigSpec.tailLen / tailN;
  const yAxis = new Vec3(0, 1, 0);

  let tTan = new Vec3(-fwd.x * Math.cos(tailP.lift), Math.sin(tailP.lift), -fwd.z * Math.cos(tailP.lift));
  let tUp = new Vec3(fwd.x * Math.sin(tailP.lift), Math.cos(tailP.lift), fwd.z * Math.sin(tailP.lift));
  tTan = tTan.rotated(yAxis, -tailP.side);
  tUp = tUp.rotated(yAxis, -tailP.side);

  const tailBaseLocal = fPelvis
    .add(spineDir.scale(-9.0 - 1.0 * upFactor))
    .add(fwd.scale(-3.0 - 7.0 * upFactor))
    .add(backVec.scale(3.0 * (1.0 - upFactor)));
  tTan = frame.dir(tTan);
  tUp = frame.dir(tUp);

  const tailPts: Vec3[] = [];
  const p0 = frame.pt(tailBaseLocal);
  const rootY = pose.root.y;
  const groundWeight = clamp(tailP.ground, 0.0, 1.0);
  if (groundWeight > 0) {
    p0.y = Math.max(p0.y, mix(p0.y, rootY + SolvedCatRig.tailRadius(0), groundWeight));
  }
  tailPts.push(p0);

  let prevWave = 0.0;
  let horizDir: { x: number; z: number };
  {
    const initH = frame.dir(new Vec3(-fwd.x, 0, -fwd.z).rotated(yAxis, -tailP.side));
    const lenH = Math.hypot(initH.x, initH.z);
    horizDir = lenH > 0.05 ? { x: initH.x / lenH, z: initH.z / lenH } : { x: 0, z: 1 };
  }

  for (let idx = 1; idx <= tailN; idx++) {
    const latAxis = tUp.cross(tTan);
    const u = idx / tailN;
    const waveVal = tailP.wave * Math.sin(tailP.phase - 3.6 * u) * (0.15 + 0.85 * u);
    const dSide = tailP.curlSide / tailN + (waveVal - prevWave);
    const dUp = tailP.curlUp / tailN;
    prevWave = waveVal;

    const tanSide = tTan.add(latAxis.scale(-Math.tan(clamp(dSide, -1.2, 1.2)))).normalized();
    const tanCurved = new Vec3(
      tanSide.x * Math.cos(dUp),
      tanSide.y * Math.cos(dUp),
      tanSide.z * Math.cos(dUp),
    ).add(tUp.scale(Math.sin(dUp)));
    tUp = tUp.sub(tanSide.scale(Math.sin(dUp) / Math.max(0.2, Math.cos(dUp)))).normalized();
    tTan = tanCurved.normalized();
    tUp = tUp.sub(tTan.scale(tUp.dot(tTan))).normalized();

    const prevPt = tailPts[idx - 1];
    let nextPt = prevPt.add(tTan.scale(segLen));
    const floorY = rootY + SolvedCatRig.tailRadius(idx);

    if (groundWeight > 0 && nextPt.y < floorY) {
      const rawPt = nextPt;
      const rawUp = tUp;
      const pen = Math.min(1.0, (floorY - nextPt.y) / segLen);
      const clampedY = mix(nextPt.y, floorY, groundWeight);
      const dy = clamp(clampedY - prevPt.y, -segLen, segLen);
      const horizLen = Math.sqrt(Math.max(0.05, segLen * segLen - dy * dy));
      const push = Math.max(0.0, 0.45 - (tTan.x * horizDir.x + tTan.z * horizDir.z));
      let hx = tTan.x + horizDir.x * push;
      let hz = tTan.z + horizDir.z * push;
      const hNorm = Math.hypot(hx, hz);
      if (hNorm > 1e-6) {
        hx /= hNorm;
        hz /= hNorm;
      } else {
        hx = horizDir.x;
        hz = horizDir.z;
      }
      nextPt = new Vec3(prevPt.x + hx * horizLen, clampedY, prevPt.z + hz * horizLen);
      tTan = nextPt.sub(prevPt).normalized();
      tUp = tUp.add(new Vec3(0, 1, 0).scale(3.0 * pen * groundWeight));
      tUp = tUp.sub(tTan.scale(tUp.dot(tTan))).normalized(new Vec3(0, 1, 0));
      if (groundWeight < 1.0) {
        nextPt = rawPt.lerped(nextPt, groundWeight);
        tTan = nextPt.sub(prevPt).normalized();
        tUp = rawUp.lerped(tUp, groundWeight);
        tUp = tUp.sub(tTan.scale(tUp.dot(tTan))).normalized(rawUp);
      }
    }

    const curHoriz = Math.hypot(tTan.x, tTan.z);
    const blendX = horizDir.x * (1.0 - curHoriz) + tTan.x;
    const blendZ = horizDir.z * (1.0 - curHoriz) + tTan.z;
    const blendLen = Math.hypot(blendX, blendZ);
    if (blendLen > 1e-6) {
      horizDir = { x: blendX / blendLen, z: blendZ / blendLen };
    }
    tailPts.push(nextPt);
  }

  const pelvisW = frame.pt(fPelvis);
  const chestW = frame.pt(fChest);
  const spineW = frame.pt(fPelvis.lerped(fChest, 0.5).lerped(midLocal, 0.5));
  const neckCtlLocal = fChest.add(spineDir.scale(6.0));
  const neckCtlW = frame.pt(neckCtlLocal);
  const neckW = neckCtlW.lerped(headPos, 0.45);

  const solveEar = (side: number, ear: Ear): SolvedEar => {
    const tipS = computeEarSlice(side, ear, 0);
    const baseS = computeEarSlice(side, ear, CatRigSpec.earH);
    return {
      base: hp(baseS.x, baseS.y, baseS.z),
      tip: hp(tipS.x, tipS.y, tipS.z),
    };
  };

  return {
    root: new Vec3(pose.root.x, pose.root.y, pose.root.z),
    pelvis: pelvisW,
    spine: spineW,
    chest: chestW,
    neck: neckW,
    head: headPos,
    earL: solveEar(1, pose.earL),
    earR: solveEar(-1, pose.earR),
    legFL,
    legFR,
    legBL,
    legBR,
    tail: tailPts,
    headAxisX: axisX,
    headAxisY: axisY,
    headAxisZ: axisZ,
    frame,
    mid: frame.pt(midLocal),
    neckCtl: neckCtlW,
    back: frame.dir(backVec),
    up: upFactor,
    spineLen,
    headPoint(x: number, y: number, z: number): Vec3 {
      return new Vec3(
        headPos.x + axisX.x * x + axisY.x * y + axisZ.x * z,
        headPos.y + axisX.y * x + axisY.y * y + axisZ.y * z,
        headPos.z + axisX.z * x + axisY.z * y + axisZ.z * z,
      );
    },
  };
}

export type EarSliceArgs =
  | { side: number; ear: Ear; depth: number }
  | [side: number, ear: Ear, depth: number];

export function earSlice(args: { side: number; ear: Ear; depth: number }): EarSlice;
export function earSlice(side: number, ear: Ear, depth: number): EarSlice;
export function earSlice(
  first: number | { side: number; ear: Ear; depth: number },
  second?: Ear,
  third?: number,
): EarSlice {
  if (typeof first === 'object') {
    return computeEarSlice(first.side, first.ear, first.depth);
  }
  return computeEarSlice(first, second as Ear, third as number);
}

export const CatRigSolver = {
  solve,
  earSlice,
  projectRigYDown,
};

/** Projected 2D point + depth & scale returned by `CatProjection` (`CGPoint` -> `Point`). */
export interface ProjectedPoint {
  point: Point;
  depth: number;
  scale: number;
}

export interface CatProjectionOptions {
  center: Point;
  pixelsPerUnit: number;
  yaw: number;
  bodyRoll?: number;
  bodyPitch?: number;
  rootOffset?: Vec3;
  cameraPitch?: number;
}

export interface ScreenOffsetOptions {
  localPoint: Vec3;
  yaw: number;
  pixelsPerUnit: number;
  bodyRoll?: number;
  bodyPitch?: number;
  rootOffset?: Vec3;
}

/** 3D-to-2D orthographic camera projection matching `CatRig` (22° elevation, Y-up). */
export class CatProjection {
  readonly center: Point;
  readonly pixelsPerUnit: number;
  readonly yaw: number;
  readonly bodyRoll: number;
  readonly bodyPitch: number;
  readonly rootOffset: Vec3;
  readonly cameraPitch: number;

  static readonly renderAnchorYFactor: number = 0.56;

  constructor(options: CatProjectionOptions);
  constructor(
    center: Point,
    pixelsPerUnit: number,
    yaw: number,
    bodyRoll?: number,
    bodyPitch?: number,
    rootOffset?: Vec3,
    cameraPitch?: number,
  );
  constructor(
    first: CatProjectionOptions | Point,
    pixelsPerUnit?: number,
    yaw?: number,
    bodyRoll = 0,
    bodyPitch = 0,
    rootOffset: Vec3 = Vec3.zero(),
    cameraPitch: number = CatRigSpec.elevationRad,
  ) {
    if ('pixelsPerUnit' in first && 'center' in first) {
      const o = first as CatProjectionOptions;
      this.center = { x: o.center.x, y: o.center.y };
      this.pixelsPerUnit = o.pixelsPerUnit;
      this.yaw = o.yaw;
      this.bodyRoll = o.bodyRoll ?? 0;
      this.bodyPitch = o.bodyPitch ?? 0;
      this.rootOffset = (o.rootOffset ?? Vec3.zero()).clone();
      this.cameraPitch = o.cameraPitch ?? CatRigSpec.elevationRad;
    } else {
      const c = first as Point;
      this.center = { x: c.x, y: c.y };
      this.pixelsPerUnit = pixelsPerUnit as number;
      this.yaw = yaw as number;
      this.bodyRoll = bodyRoll;
      this.bodyPitch = bodyPitch;
      this.rootOffset = rootOffset.clone();
      this.cameraPitch = cameraPitch;
    }
  }

  static rigScale(pixelsPerUnit: number): number {
    return pixelsPerUnit / CatRigSpec.rigUnitsPerUnit;
  }

  static pawContactAnchor(_clip?: CatClip): Vec3 {
    return new Vec3(0.0, 0.0, CatRigSpec.pawReachRigUnits);
  }

  toWorld(local: Vec3): Vec3 {
    let v = local;
    if (Math.abs(this.bodyRoll) > 1e-5) v = v.rotatedZ(this.bodyRoll);
    if (Math.abs(this.bodyPitch) > 1e-5) v = v.rotatedX(this.bodyPitch);
    v = v.add(this.rootOffset);
    return v.rotatedY(this.yaw);
  }

  project(local: Vec3): ProjectedPoint {
    const w = this.toWorld(local);
    const cosP = Math.cos(this.cameraPitch);
    const sinP = Math.sin(this.cameraPitch);
    const rigS = CatProjection.rigScale(this.pixelsPerUnit);

    const cx = w.x;
    const cy = w.y * cosP - w.z * sinP;
    const cz = w.y * sinP + w.z * cosP;

    const screenX = this.center.x + cx * rigS;
    const screenY = this.center.y + cy * rigS;
    return { point: { x: screenX, y: screenY }, depth: cz, scale: 1.0 };
  }

  static screenOffsetFromCenter(options: ScreenOffsetOptions): Point;
  static screenOffsetFromCenter(
    localPoint: Vec3,
    yaw: number,
    pixelsPerUnit: number,
    bodyRoll?: number,
    bodyPitch?: number,
    rootOffset?: Vec3,
  ): Point;
  static screenOffsetFromCenter(
    first: ScreenOffsetOptions | Vec3,
    yaw?: number,
    pixelsPerUnit?: number,
    bodyRoll = 0,
    bodyPitch = 0,
    rootOffset: Vec3 = Vec3.zero(),
  ): Point {
    let localPoint: Vec3;
    if ('localPoint' in first) {
      localPoint = first.localPoint;
      yaw = first.yaw;
      pixelsPerUnit = first.pixelsPerUnit;
      bodyRoll = first.bodyRoll ?? 0;
      bodyPitch = first.bodyPitch ?? 0;
      rootOffset = first.rootOffset ?? Vec3.zero();
    } else {
      localPoint = first;
    }
    const ppu = pixelsPerUnit as number;
    const proj = new CatProjection(
      { x: 0, y: -ppu * CatProjection.renderAnchorYFactor },
      ppu,
      yaw as number,
      bodyRoll,
      bodyPitch,
      rootOffset,
    );
    return proj.project(localPoint).point;
  }
}
