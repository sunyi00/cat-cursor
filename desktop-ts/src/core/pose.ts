import { CatFXState, makeFXState } from './types';

export interface Vec3JSON { x: number; y: number; z: number }

export class Vec3 {
  constructor(public x: number = 0, public y: number = 0, public z: number = 0) {}
  static zero(): Vec3 { return new Vec3(0, 0, 0); }
  get length(): number { return Math.sqrt(this.x * this.x + this.y * this.y + this.z * this.z); }
  clone(): Vec3 { return new Vec3(this.x, this.y, this.z); }
  add(o: Vec3): Vec3 { return new Vec3(this.x + o.x, this.y + o.y, this.z + o.z); }
  sub(o: Vec3): Vec3 { return new Vec3(this.x - o.x, this.y - o.y, this.z - o.z); }
  scale(s: number): Vec3 { return new Vec3(this.x * s, this.y * s, this.z * s); }
  normalized(fallback: Vec3 = new Vec3(0, 0, 1)): Vec3 {
    const len = this.length;
    return len > 1e-6 ? new Vec3(this.x / len, this.y / len, this.z / len) : fallback.clone();
  }
  dot(o: Vec3): number { return this.x * o.x + this.y * o.y + this.z * o.z; }
  cross(o: Vec3): Vec3 {
    return new Vec3(this.y * o.z - this.z * o.y, this.z * o.x - this.x * o.z, this.x * o.y - this.y * o.x);
  }
  lerped(to: Vec3, t: number): Vec3 {
    return new Vec3(this.x + (to.x - this.x) * t, this.y + (to.y - this.y) * t, this.z + (to.z - this.z) * t);
  }
  static bezier(a: Vec3, b: Vec3, c: Vec3, t: number): Vec3 {
    const k = 1 - t;
    const w0 = k * k, w1 = 2 * k * t, w2 = t * t;
    return new Vec3(a.x * w0 + b.x * w1 + c.x * w2, a.y * w0 + b.y * w1 + c.y * w2, a.z * w0 + b.z * w1 + c.z * w2);
  }
  rotated(axis: Vec3, angle: number): Vec3 {
    const c = Math.cos(angle), s = Math.sin(angle);
    const d = this.dot(axis) * (1 - c);
    const cr = axis.cross(this);
    return new Vec3(
      this.x * c + cr.x * s + axis.x * d,
      this.y * c + cr.y * s + axis.y * d,
      this.z * c + cr.z * s + axis.z * d,
    );
  }
  rotatedY(radians: number): Vec3 {
    const c = Math.cos(radians), s = Math.sin(radians);
    return new Vec3(this.x * c + this.z * s, this.y, -this.x * s + this.z * c);
  }
  rotatedX(radians: number): Vec3 {
    const c = Math.cos(radians), s = Math.sin(radians);
    return new Vec3(this.x, this.y * c - this.z * s, this.y * s + this.z * c);
  }
  rotatedZ(radians: number): Vec3 {
    const c = Math.cos(radians), s = Math.sin(radians);
    return new Vec3(this.x * c - this.y * s, this.x * s + this.y * c, this.z);
  }
}

export interface Root {
  x: number; y: number; z: number;
  yaw: number; pitch: number; roll: number;
  pivotY: number; squash: number;
}
export interface TorsoJoint { x: number; y: number; z: number; roll: number }
export interface Head { x: number; y: number; z: number; yaw: number; pitch: number; roll: number }
export interface Ear { pitch: number; splay: number }
export interface LegTarget { x: number; y: number; z: number; curl: number }
export interface TailParams {
  lift: number; side: number; curlUp: number; curlSide: number;
  wave: number; phase: number; ground: number;
}
export interface Eyes { open: number; lookX: number; lookY: number; happy: number; dizzy: number; phase: number }
export interface Mouth { open: number }
export interface Spinner { alpha: number; phase: number }
export interface Shadow { alpha: number; scale: number }

export function makeRoot(p: Partial<Root> = {}): Root {
  return { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0, pivotY: 0, squash: 1, ...p };
}
export function makeTorsoJoint(p: Partial<TorsoJoint> & Pick<TorsoJoint, 'y' | 'z'>): TorsoJoint {
  return { x: 0, roll: 0, ...p };
}
export function makeHead(p: Partial<Head> = {}): Head {
  return { x: 0, y: 50, z: 22, yaw: 0, pitch: 0, roll: 0, ...p };
}
export function makeEar(p: Partial<Ear> = {}): Ear {
  return { pitch: 0, splay: 0, ...p };
}
export function makeLegTarget(p: Pick<LegTarget, 'x' | 'z'> & Partial<LegTarget>): LegTarget {
  return { y: 0, curl: 0, ...p };
}
export function legTargetVec3(l: LegTarget): Vec3 { return new Vec3(l.x, l.y, l.z); }
export function makeTailParams(p: Partial<TailParams> = {}): TailParams {
  return {
    lift: 35.0 * (Math.PI / 180), side: 0, curlUp: 40.0 * (Math.PI / 180), curlSide: 0,
    wave: 0, phase: 0, ground: 1, ...p,
  };
}
export function makeEyes(p: Partial<Eyes> = {}): Eyes {
  return { open: 1, lookX: 0, lookY: 0, happy: 0, dizzy: 0, phase: 0, ...p };
}
export function makeMouth(p: Partial<Mouth> = {}): Mouth { return { open: 0, ...p }; }
export function makeSpinner(p: Partial<Spinner> = {}): Spinner { return { alpha: 0, phase: 0, ...p }; }
export function makeShadow(p: Partial<Shadow> = {}): Shadow { return { alpha: 1, scale: 1, ...p }; }

export interface CatPose {
  root: Root;
  pelvis: TorsoJoint;
  chest: TorsoJoint;
  head: Head;
  earL: Ear;
  earR: Ear;
  legFL: LegTarget;
  legFR: LegTarget;
  legBL: LegTarget;
  legBR: LegTarget;
  tail: TailParams;
  eyes: Eyes;
  mouth: Mouth;
  spinner: Spinner;
  shadow: Shadow;
  fx: CatFXState;
}

export interface CatPoseInit {
  root?: Partial<Root>;
  pelvis?: Partial<TorsoJoint>;
  chest?: Partial<TorsoJoint>;
  head?: Partial<Head>;
  earL?: Partial<Ear>;
  earR?: Partial<Ear>;
  legFL?: Partial<LegTarget>;
  legFR?: Partial<LegTarget>;
  legBL?: Partial<LegTarget>;
  legBR?: Partial<LegTarget>;
  tail?: Partial<TailParams>;
  eyes?: Partial<Eyes>;
  mouth?: Partial<Mouth>;
  spinner?: Partial<Spinner>;
  shadow?: Partial<Shadow>;
  fx?: Partial<CatFXState>;
}

export function makePose(init: CatPoseInit = {}): CatPose {
  return {
    root: makeRoot(init.root),
    pelvis: { x: 0, y: 25, z: -15, roll: 0, ...init.pelvis },
    chest: { x: 0, y: 27, z: 13, roll: 0, ...init.chest },
    head: makeHead(init.head),
    earL: makeEar(init.earL),
    earR: makeEar(init.earR),
    legFL: { x: 10, y: 0, z: 17, curl: 0, ...init.legFL },
    legFR: { x: -10, y: 0, z: 17, curl: 0, ...init.legFR },
    legBL: { x: 10, y: 0, z: -17, curl: 0, ...init.legBL },
    legBR: { x: -10, y: 0, z: -17, curl: 0, ...init.legBR },
    tail: makeTailParams(init.tail),
    eyes: makeEyes(init.eyes),
    mouth: makeMouth(init.mouth),
    spinner: makeSpinner(init.spinner),
    shadow: makeShadow(init.shadow),
    fx: makeFXState(init.fx),
  };
}

/** Swift `CatPose` struct value semantics: always deep-copy before mutating a copy. */
export function clonePose(p: CatPose): CatPose {
  return {
    root: { ...p.root },
    pelvis: { ...p.pelvis },
    chest: { ...p.chest },
    head: { ...p.head },
    earL: { ...p.earL },
    earR: { ...p.earR },
    legFL: { ...p.legFL },
    legFR: { ...p.legFR },
    legBL: { ...p.legBL },
    legBR: { ...p.legBR },
    tail: { ...p.tail },
    eyes: { ...p.eyes },
    mouth: { ...p.mouth },
    spinner: { ...p.spinner },
    shadow: { ...p.shadow },
    fx: { ...p.fx },
  };
}

export function poseExpression(p: CatPose): string {
  if (p.eyes.dizzy > 0.45) return 'dizzy';
  if (p.spinner.alpha > 0.25) return 'loading';
  if (p.mouth.open > 0.15 || p.fx.meow > 0.15) return 'meow';
  if (p.eyes.happy > 0.45) return 'happy';
  if (p.eyes.open <= 0.08) return p.fx.zzz > 0.05 ? 'asleep' : 'blink';
  if (p.eyes.open < 0.72) return 'sleepy';
  return 'neutral';
}

export function mirroredPoseX(pose: CatPose): CatPose {
  const out = clonePose(pose);
  out.earL = { ...pose.earR };
  out.earR = { ...pose.earL };
  out.legFL = { ...pose.legFR };
  out.legFR = { ...pose.legFL };
  out.legBL = { ...pose.legBR };
  out.legBR = { ...pose.legBL };

  out.root.x = -out.root.x;
  out.root.yaw = -out.root.yaw;
  out.root.roll = -out.root.roll;
  out.pelvis.x = -out.pelvis.x;
  out.pelvis.roll = -out.pelvis.roll;
  out.chest.x = -out.chest.x;
  out.chest.roll = -out.chest.roll;
  out.head.x = -out.head.x;
  out.head.yaw = -out.head.yaw;
  out.head.roll = -out.head.roll;
  out.legFL.x = -out.legFL.x;
  out.legFR.x = -out.legFR.x;
  out.legBL.x = -out.legBL.x;
  out.legBR.x = -out.legBR.x;
  out.tail.side = -out.tail.side;
  out.tail.curlSide = -out.tail.curlSide;
  out.eyes.lookX = -out.eyes.lookX;
  const tmpImpact = out.fx.impactL;
  out.fx.impactL = out.fx.impactR;
  out.fx.impactR = tmpImpact;
  return out;
}

export namespace CatPose {
  export const deg = Math.PI / 180.0;
  export function rest(): CatPose { return makePose(); }
  export function neutralStanding(): CatPose {
    const p = makePose();
    p.pelvis.y = 28;
    p.pelvis.z = -16.5;
    p.chest.y = 29.5;
    p.chest.z = 14;
    p.head.y = 53;
    p.head.z = 23;
    p.tail.lift = 50.0 * deg;
    p.tail.curlUp = 55.0 * deg;
    return p;
  }
  export function wrap(a: number): number { return Math.atan2(Math.sin(a), Math.cos(a)); }
  export function lerp(a: CatPose, b: CatPose, t: number): CatPose {
    const mix = (x: number, y: number): number => x + (y - x) * t;
    const mixA = (x: number, y: number): number => x + CatPose.wrap(y - x) * t;
    return makePose({
      root: {
        x: mix(a.root.x, b.root.x), y: mix(a.root.y, b.root.y), z: mix(a.root.z, b.root.z),
        yaw: mixA(a.root.yaw, b.root.yaw), pitch: mixA(a.root.pitch, b.root.pitch), roll: mixA(a.root.roll, b.root.roll),
        pivotY: mix(a.root.pivotY, b.root.pivotY), squash: mix(a.root.squash, b.root.squash),
      },
      pelvis: {
        x: mix(a.pelvis.x, b.pelvis.x), y: mix(a.pelvis.y, b.pelvis.y),
        z: mix(a.pelvis.z, b.pelvis.z), roll: mix(a.pelvis.roll, b.pelvis.roll),
      },
      chest: {
        x: mix(a.chest.x, b.chest.x), y: mix(a.chest.y, b.chest.y),
        z: mix(a.chest.z, b.chest.z), roll: mix(a.chest.roll, b.chest.roll),
      },
      head: {
        x: mix(a.head.x, b.head.x), y: mix(a.head.y, b.head.y), z: mix(a.head.z, b.head.z),
        yaw: mixA(a.head.yaw, b.head.yaw), pitch: mix(a.head.pitch, b.head.pitch), roll: mix(a.head.roll, b.head.roll),
      },
      earL: { pitch: mix(a.earL.pitch, b.earL.pitch), splay: mix(a.earL.splay, b.earL.splay) },
      earR: { pitch: mix(a.earR.pitch, b.earR.pitch), splay: mix(a.earR.splay, b.earR.splay) },
      legFL: { x: mix(a.legFL.x, b.legFL.x), y: mix(a.legFL.y, b.legFL.y), z: mix(a.legFL.z, b.legFL.z), curl: mix(a.legFL.curl, b.legFL.curl) },
      legFR: { x: mix(a.legFR.x, b.legFR.x), y: mix(a.legFR.y, b.legFR.y), z: mix(a.legFR.z, b.legFR.z), curl: mix(a.legFR.curl, b.legFR.curl) },
      legBL: { x: mix(a.legBL.x, b.legBL.x), y: mix(a.legBL.y, b.legBL.y), z: mix(a.legBL.z, b.legBL.z), curl: mix(a.legBL.curl, b.legBL.curl) },
      legBR: { x: mix(a.legBR.x, b.legBR.x), y: mix(a.legBR.y, b.legBR.y), z: mix(a.legBR.z, b.legBR.z), curl: mix(a.legBR.curl, b.legBR.curl) },
      tail: {
        lift: mix(a.tail.lift, b.tail.lift), side: mix(a.tail.side, b.tail.side), curlUp: mix(a.tail.curlUp, b.tail.curlUp),
        curlSide: mix(a.tail.curlSide, b.tail.curlSide), wave: mix(a.tail.wave, b.tail.wave),
        phase: mixA(a.tail.phase, b.tail.phase), ground: mix(a.tail.ground, b.tail.ground),
      },
      eyes: {
        open: mix(a.eyes.open, b.eyes.open), lookX: mix(a.eyes.lookX, b.eyes.lookX), lookY: mix(a.eyes.lookY, b.eyes.lookY),
        happy: mix(a.eyes.happy, b.eyes.happy), dizzy: mix(a.eyes.dizzy, b.eyes.dizzy), phase: mix(a.eyes.phase, b.eyes.phase),
      },
      mouth: { open: mix(a.mouth.open, b.mouth.open) },
      spinner: { alpha: mix(a.spinner.alpha, b.spinner.alpha), phase: mix(a.spinner.phase, b.spinner.phase) },
      shadow: { alpha: mix(a.shadow.alpha, b.shadow.alpha), scale: mix(a.shadow.scale, b.shadow.scale) },
      fx: {
        zzz: mix(a.fx.zzz, b.fx.zzz), hearts: mix(a.fx.hearts, b.fx.hearts), stars: mix(a.fx.stars, b.fx.stars),
        impactL: mix(a.fx.impactL, b.fx.impactL), impactR: mix(a.fx.impactR, b.fx.impactR),
        purr: mix(a.fx.purr, b.fx.purr), meow: mix(a.fx.meow, b.fx.meow), loud: mix(a.fx.loud, b.fx.loud),
        boil: mix(a.fx.boil, b.fx.boil), phase: mix(a.fx.phase, b.fx.phase),
      },
    });
  }
  export function mirroredX(p: CatPose): CatPose { return mirroredPoseX(p); }
  export function expression(p: CatPose): CatExpression {
    return poseExpression(p) as CatExpression;
  }
}

import type { CatExpression } from './types';
export { CatExpression };
