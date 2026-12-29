import { Ctx2D, CatPath } from './ctx2d';
import { Color, rgba, hexColor, paletteFor, CatPalette, CatPalettes } from './palette';
import { CatPose, Vec3, clonePose } from './pose';
import { CatRigSolver, CatRigSpec, CatProjection, SolvedCatRig, SolvedLeg } from './skeleton';
import { CatCoat, Rect, CatFXState } from './types';

export { paletteFor };
export type { CatPalette };
export { CatPalettes };

export interface RenderOptions {
  coat: CatCoat;
  showBones: boolean;
  showShadow: boolean;
  showPlatform: boolean;
  platformActiveDirection: number | null;
  stickerOutlineScale: number;
}

export function defaultRenderOptions(partial: Partial<RenderOptions> = {}): RenderOptions {
  return {
    coat: 'black',
    showBones: false,
    showShadow: true,
    showPlatform: false,
    platformActiveDirection: null,
    stickerOutlineScale: 1.0,
    ...partial,
  };
}

const tau = Math.PI * 2.0;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function smooth(e0: number, e1: number, x: number): number {
  const f = clamp((x - e0) / (e1 - e0), 0.0, 1.0);
  return f * f * (3.0 - 2.0 * f);
}

// MARK: - Reusable SDF & Ellipsoid Scratch Workspace

interface Span {
  part: number;
  a: number;
  b: number;
  rim: number;
}

class RigWorkspace {
  static readonly maxEllipsoids = 160;
  static readonly numDirs = 48;
  static readonly partBody = 0;
  static readonly partTail = 5;
  static readonly partSkull = 6;
  static readonly partEarL = 7;
  static readonly partEarR = 8;
  static readonly sdfPad = 7.0;
  static readonly sdfFar = 30.0;

  readonly cosDir: number[] = [];
  readonly sinDir: number[] = [];

  count = 0;
  spans: Span[] = [];
  chestAt = 0;

  part = new Uint8Array(RigWorkspace.maxEllipsoids);
  wy = new Float64Array(RigWorkspace.maxEllipsoids);
  cx = new Float64Array(RigWorkspace.maxEllipsoids);
  cy = new Float64Array(RigWorkspace.maxEllipsoids);
  cz = new Float64Array(RigWorkspace.maxEllipsoids);
  rad2 = new Float64Array(RigWorkspace.maxEllipsoids);
  approxR = new Float64Array(RigWorkspace.maxEllipsoids);
  cxx = new Float64Array(RigWorkspace.maxEllipsoids);
  cxy = new Float64Array(RigWorkspace.maxEllipsoids);
  cyy = new Float64Array(RigWorkspace.maxEllipsoids);
  cxz = new Float64Array(RigWorkspace.maxEllipsoids);
  cyz = new Float64Array(RigWorkspace.maxEllipsoids);
  inv00 = new Float64Array(RigWorkspace.maxEllipsoids);
  inv01 = new Float64Array(RigWorkspace.maxEllipsoids);
  inv11 = new Float64Array(RigWorkspace.maxEllipsoids);
  dzx = new Float64Array(RigWorkspace.maxEllipsoids);
  dzy = new Float64Array(RigWorkspace.maxEllipsoids);
  zVar = new Float64Array(RigWorkspace.maxEllipsoids);

  shX = new Float64Array(RigWorkspace.maxEllipsoids);
  shZ = new Float64Array(RigWorkspace.maxEllipsoids);
  shXX = new Float64Array(RigWorkspace.maxEllipsoids);
  shXZ = new Float64Array(RigWorkspace.maxEllipsoids);
  shZZ = new Float64Array(RigWorkspace.maxEllipsoids);
  shMinR = new Float64Array(RigWorkspace.maxEllipsoids);

  supX = new Float64Array(RigWorkspace.maxEllipsoids * RigWorkspace.numDirs);
  supY = new Float64Array(RigWorkspace.maxEllipsoids * RigWorkspace.numDirs);
  supD = new Float64Array(RigWorkspace.maxEllipsoids * RigWorkspace.numDirs);
  supAux = new Float64Array(RigWorkspace.maxEllipsoids * RigWorkspace.numDirs);

  gridW = 0;
  gridH = 0;
  gridX0 = 0;
  gridY0 = 0;
  gridStep = 1.0;
  gridCap = 0;

  partSDF: Float32Array[] = [];
  mergedSDF = new Float32Array(0);
  sharpSDF = new Float32Array(0);
  blurTmp = new Float32Array(0);
  msNext = new Int32Array(0);

  constructor() {
    const n = RigWorkspace.numDirs;
    for (let i = 0; i < n; i++) {
      const ang = (i / n) * tau;
      this.cosDir.push(Math.cos(ang));
      this.sinDir.push(Math.sin(ang));
    }
  }

  ensureGrid(scale: number): void {
    let minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9;
    for (let i = 0; i < this.count; i++) {
      const rx = Math.sqrt(this.cxx[i]);
      const ry = Math.sqrt(this.cyy[i]);
      minX = Math.min(minX, this.cx[i] - rx);
      maxX = Math.max(maxX, this.cx[i] + rx);
      minY = Math.min(minY, this.cy[i] - ry);
      maxY = Math.max(maxY, this.cy[i] + ry);
    }
    const step = scale > 3.0 ? 0.55 : Math.min(Math.max(3.2 / scale, 1.0), 1.25);
    this.gridStep = step;
    this.gridX0 = Math.floor((minX - RigWorkspace.sdfPad) / step) * step;
    this.gridY0 = Math.floor((minY - RigWorkspace.sdfPad) / step) * step;
    this.gridW = Math.ceil((maxX + RigWorkspace.sdfPad - this.gridX0) / step) + 1;
    this.gridH = Math.ceil((maxY + RigWorkspace.sdfPad - this.gridY0) / step) + 1;
    const total = this.gridW * this.gridH;
    if (total > this.gridCap) {
      this.gridCap = Math.ceil(total * 1.3);
      this.partSDF = [];
      for (let p = 0; p < 9; p++) {
        const arr = new Float32Array(this.gridCap);
        arr.fill(RigWorkspace.sdfFar);
        this.partSDF.push(arr);
      }
      this.mergedSDF = new Float32Array(this.gridCap);
      this.mergedSDF.fill(RigWorkspace.sdfFar);
      this.sharpSDF = new Float32Array(this.gridCap);
      this.sharpSDF.fill(RigWorkspace.sdfFar);
      this.blurTmp = new Float32Array(this.gridCap);
      this.blurTmp.fill(RigWorkspace.sdfFar);
      this.msNext = new Int32Array(this.gridCap * 2);
      this.msNext.fill(-1);
    }
  }

  pushEllipsoid(
    partId: number,
    r: Vec3,
    inXX: number,
    inXY: number,
    inXZ: number,
    inYY: number,
    inYZ: number,
    inZZ: number,
    floorY: number | null,
  ): number {
    const idx = this.count;
    this.count += 1;
    let y = inXX, f = inXY, k = inXZ, a = inYY, i = inYZ, h = inZZ;
    if (floorY !== null) {
      const m = Math.sqrt(a);
      const p = r.y - floorY;
      if (p < m) {
        const j = Math.max(0.3, p / m);
        const u = Math.pow(j, -0.22);
        f *= j * u;
        i *= j * u;
        a *= j * j;
        y *= u * u;
        k *= u * u;
        h *= u * u;
      }
    }
    const sinE = CatRigSpec.sinElev;
    const cosE = CatRigSpec.cosElev;

    this.part[idx] = partId;
    this.wy[idx] = r.y;
    this.cx[idx] = r.x;
    this.cy[idx] = r.z * sinE - r.y * cosE;
    this.cz[idx] = r.z * cosE + r.y * sinE;

    const s00 = y;
    const s01 = k * sinE - f * cosE;
    const s11 = h * sinE * sinE - 2.0 * i * sinE * cosE + a * cosE * cosE;
    const s02 = k * cosE + f * sinE;
    const s12 = h * sinE * cosE + i * (sinE * sinE - cosE * cosE) - a * sinE * cosE;
    const s22 = h * cosE * cosE + 2.0 * i * sinE * cosE + a * sinE * sinE;

    this.cxx[idx] = s00;
    this.cxy[idx] = s01;
    this.cyy[idx] = s11;
    this.cxz[idx] = s02;
    this.cyz[idx] = s12;

    const det = Math.max(s00 * s11 - s01 * s01, 1e-6);
    const i00 = s11 / det;
    const i01 = -s01 / det;
    const i11 = s00 / det;
    this.inv00[idx] = i00;
    this.inv01[idx] = i01;
    this.inv11[idx] = i11;

    const mx = i00 * s02 + i01 * s12;
    const my = i01 * s02 + i11 * s12;
    this.dzx[idx] = mx;
    this.dzy[idx] = my;
    this.zVar[idx] = Math.max(0.0, s22 - (mx * s02 + my * s12));
    this.rad2[idx] = s00 + s11;
    this.approxR[idx] = Math.sqrt((s00 + s11) * 0.5);

    const b = Math.exp(-Math.max(0.0, r.y) / 34.0);
    const lx = 0.34 * b;
    const lz = 0.13 * b;
    const q = 34.0 * (1.0 - b);
    this.shX[idx] = r.x + 0.34 * q;
    this.shZ[idx] = r.z + 0.13 * q;
    const wxx = y + 2.0 * lx * f + lx * lx * a;
    const wxz = k + lx * i + lz * f + lx * lz * a;
    const wzz = h + 2.0 * lz * i + lz * lz * a;
    this.shXX[idx] = wxx;
    this.shXZ[idx] = wxz;
    this.shZZ[idx] = wzz;
    const midEig = (wxx + wzz) * 0.5;
    const spreadEig = Math.hypot((wxx - wzz) * 0.5, wxz);
    this.shMinR[idx] = Math.sqrt(Math.max(0.0, partId >= RigWorkspace.partEarL ? midEig + spreadEig : midEig - spreadEig));
    return idx;
  }

  buildEllipsoids(rig: SolvedCatRig, pose: CatPose, hi: boolean, earScale = 1.0): void {
    this.count = 0;
    this.spans.length = 0;

    const frame = rig.frame;
    const up = rig.up;
    const rootY = pose.root.y;
    const s0 = frame.vec(new Vec3(1, 0, 0));
    const s1 = frame.vec(new Vec3(0, 1, 0));
    const s2 = frame.vec(new Vec3(0, 0, 1));
    const m00 = s0.x * s0.x + s1.x * s1.x + s2.x * s2.x;
    const m01 = s0.x * s0.y + s1.x * s1.y + s2.x * s2.y;
    const m02 = s0.x * s0.z + s1.x * s1.z + s2.x * s2.z;
    const m11 = s0.y * s0.y + s1.y * s1.y + s2.y * s2.y;
    const m12 = s0.y * s0.z + s1.y * s1.z + s2.y * s2.z;
    const m22 = s0.z * s0.z + s1.z * s1.z + s2.z * s2.z;

    const addSphere = (partId: number, pos: Vec3, rad: number, floorY: number | null): void => {
      const r2 = rad * rad;
      this.pushEllipsoid(partId, pos, m00 * r2, m01 * r2, m02 * r2, m11 * r2, m12 * r2, m22 * r2, floorY);
    };

    const addOriented = (partId: number, pos: Vec3, ax: Vec3, ay: Vec3, az: Vec3, rx: number, ry: number, rz: number): void => {
      const x2 = rx * rx, y2 = ry * ry, z2 = rz * rz;
      this.pushEllipsoid(
        partId, pos,
        ax.x * ax.x * x2 + ay.x * ay.x * y2 + az.x * az.x * z2,
        ax.x * ax.y * x2 + ay.x * ay.y * y2 + az.x * az.y * z2,
        ax.x * ax.z * x2 + ay.x * ay.z * y2 + az.x * az.z * z2,
        ax.y * ax.y * x2 + ay.y * ay.y * y2 + az.y * az.y * z2,
        ax.y * ax.z * x2 + ay.y * ay.z * y2 + az.y * az.z * z2,
        ax.z * ax.z * x2 + ay.z * ay.z * y2 + az.z * az.z * z2,
        null,
      );
    };

    // 1. Torso & Neck
    let startIdx = this.count;
    const slScale = Math.min(Math.max(Math.pow(28.0 / Math.max(rig.spineLen, 8.0), 0.25), 0.93), 1.13);
    const rPelvis = mix(CatRigSpec.bodyPelvis[0], CatRigSpec.bodyPelvis[1], up) * slScale;
    const rMid = mix(CatRigSpec.bodyMid[0], CatRigSpec.bodyMid[1], up) * slScale;
    const rChest = mix(CatRigSpec.bodyChest[0], CatRigSpec.bodyChest[1], up) * slScale;
    const rNeck = mix(CatRigSpec.bodyNeck[0], CatRigSpec.bodyNeck[1], up);
    const uSteps = hi ? 10 : 5;
    const dSteps = hi ? 8 : 3;

    for (let i = 0; i <= uSteps; i++) {
      const u = i / uSteps;
      const r = (1 - u) * (1 - u) * rPelvis + 2 * u * (1 - u) * rMid + u * u * rChest;
      addSphere(RigWorkspace.partBody, Vec3.bezier(rig.pelvis, rig.mid, rig.chest, u), r, rootY);
    }
    for (let i = 1; i <= dSteps; i++) {
      const u = i / dSteps;
      addSphere(RigWorkspace.partBody, Vec3.bezier(rig.chest, rig.neckCtl, rig.head, u), mix(rChest, rNeck, Math.sqrt(u)), rootY);
    }
    this.spans.push({ part: RigWorkspace.partBody, a: startIdx, b: this.count - 1, rim: 0 });
    this.chestAt = startIdx + uSteps;

    // 2. 4 Articulated Legs & Feet
    const legs: SolvedLeg[] = [rig.legFL, rig.legFR, rig.legBL, rig.legBR];
    const legSteps = hi ? 8 : 4;
    for (let idx = 0; idx < legs.length; idx++) {
      const leg = legs[idx];
      const partId = 1 + idx;
      const rootAnchor = leg.hip.lerped(leg.isFront ? rig.chest : rig.pelvis, 0.22);
      startIdx = this.count;
      const ctrl = new Vec3(
        leg.knee.x * 1.7 - (leg.hip.x + leg.paw.x) * 0.35,
        leg.knee.y * 1.7 - (leg.hip.y + leg.paw.y) * 0.35,
        leg.knee.z * 1.7 - (leg.hip.z + leg.paw.z) * 0.35,
      );
      const r0 = leg.isFront ? CatRigSpec.bodyFront[0] : mix(CatRigSpec.bodyBack0[0], CatRigSpec.bodyBack0[1], up);
      const r1 = leg.isFront ? CatRigSpec.bodyFront[1] : mix(CatRigSpec.bodyBack1[0], CatRigSpec.bodyBack1[1], up);
      const r2 = CatRigSpec.bodyPaw;
      for (let k = 0; k <= legSteps; k++) {
        const u = k / legSteps;
        const rad = (1 - u) * (1 - u) * r0 + 2 * u * (1 - u) * r1 + u * u * r2;
        addSphere(partId, Vec3.bezier(rootAnchor, ctrl, leg.paw, u), rad, rootY);
      }
      const dirW = frame.vec(leg.dir);
      const f0Sq = CatRigSpec.bodyFoot[0] * CatRigSpec.bodyFoot[0];
      const f1Diff = CatRigSpec.bodyFoot[1] * CatRigSpec.bodyFoot[1] - f0Sq;
      const sideLocal = new Vec3(0, 1, 0).cross(leg.dir).normalized(new Vec3(1, 0, 0));
      const sideW = frame.vec(sideLocal);
      const f2Diff = CatRigSpec.bodyFoot[2] * CatRigSpec.bodyFoot[2] - f0Sq;
      this.pushEllipsoid(
        partId,
        leg.foot,
        m00 * f0Sq + dirW.x * dirW.x * f1Diff + sideW.x * sideW.x * f2Diff,
        m01 * f0Sq + dirW.x * dirW.y * f1Diff + sideW.x * sideW.y * f2Diff,
        m02 * f0Sq + dirW.x * dirW.z * f1Diff + sideW.x * sideW.z * f2Diff,
        m11 * f0Sq + dirW.y * dirW.y * f1Diff + sideW.y * sideW.y * f2Diff,
        m12 * f0Sq + dirW.y * dirW.z * f1Diff + sideW.y * sideW.z * f2Diff,
        m22 * f0Sq + dirW.z * dirW.z * f1Diff + sideW.z * sideW.z * f2Diff,
        rootY,
      );
      this.spans.push({ part: partId, a: startIdx, b: this.count - 1, rim: 1 });
    }

    // 3. 12-segment Tail
    startIdx = this.count;
    const tailN = CatRigSpec.tailN;
    for (let i = 0; i <= tailN; i++) {
      addSphere(RigWorkspace.partTail, rig.tail[i], SolvedCatRig.tailRadius(i), null);
      if (hi && i < tailN) {
        const pPrev = rig.tail[Math.max(0, i - 1)];
        const pCur = rig.tail[i];
        const pNext = rig.tail[i + 1];
        const pNext2 = rig.tail[Math.min(tailN, i + 2)];
        const midPt = new Vec3(
          (9.0 * (pCur.x + pNext.x) - pPrev.x - pNext2.x) / 16.0,
          (9.0 * (pCur.y + pNext.y) - pPrev.y - pNext2.y) / 16.0,
          (9.0 * (pCur.z + pNext.z) - pPrev.z - pNext2.z) / 16.0,
        );
        addSphere(RigWorkspace.partTail, midPt, SolvedCatRig.tailRadius(i + 0.5), null);
      }
    }
    this.spans.push({ part: RigWorkspace.partTail, a: startIdx, b: this.count - 1, rim: 1 });

    // 4. Skull
    const hx = rig.headAxisX;
    const hy = rig.headAxisY;
    const hz = rig.headAxisZ;
    const sk = CatRigSpec.skull;
    startIdx = this.count;
    addOriented(RigWorkspace.partSkull, rig.head, hx, hy, hz, sk[0], sk[1], sk[2]);
    this.spans.push({ part: RigWorkspace.partSkull, a: startIdx, b: this.count - 1, rim: 2 });

    // 5. Ears + skull base weld
    const earSpecs: [number, number, { pitch: number; splay: number }][] = [
      [RigWorkspace.partEarL, 1.0, pose.earL],
      [RigWorkspace.partEarR, -1.0, pose.earR],
    ];
    const earSteps = hi ? 12 : 6;
    for (const [partId, side, earParam] of earSpecs) {
      startIdx = this.count;
      for (let d = 0; d < earSteps; d++) {
        const u = d / (earSteps - 1);
        const wa = CatRigSpec.earH * (0.4 * u + 0.6 * u * u) * earScale;
        const sl = CatRigSolver.earSlice(side, earParam, wa);
        const ca = Math.cos(sl.a), sa = Math.sin(sl.a);
        const cb = Math.cos(sl.b), sb = Math.sin(sl.b);
        const earAxis = (ex: number, ey: number, ez: number): Vec3 => {
          const pv = ey * ca - ez * sa;
          const ev = ey * sa + ez * ca;
          const nq = ex * cb - pv * sb;
          const xa = ex * sb + pv * cb;
          return new Vec3(
            hx.x * nq + hy.x * xa + hz.x * ev,
            hx.y * nq + hy.y * xa + hz.y * ev,
            hx.z * nq + hy.z * xa + hz.z * ev,
          );
        };
        addOriented(
          partId,
          rig.headPoint(sl.x, sl.y, sl.z),
          earAxis(1, 0, 0), earAxis(0, 1, 0), earAxis(0, 0, 1),
          sl.hw * earScale, 1.0 + 0.03 * wa, sl.th * earScale,
        );
      }
      this.spans.push({ part: partId, a: startIdx, b: this.count - 1, rim: 3 });
      const weldStart = this.count - 1;
      addOriented(RigWorkspace.partSkull, rig.head, hx, hy, hz, sk[0] * 0.995, sk[1] * 0.995, sk[2] * 0.995);
      this.spans.push({ part: partId, a: weldStart, b: this.count - 1, rim: 0 });
    }
  }

  projectSupports(dirStep: number): void {
    const n = RigWorkspace.numDirs;
    for (let r = 0; r < this.count; r++) {
      const s00 = this.cxx[r], s01 = this.cxy[r], s11 = this.cyy[r];
      const ax = this.cx[r], ay = this.cy[r];
      const base = r * n;
      for (let g = 0; g < n; g += dirStep) {
        const dx = this.cosDir[g], dy = this.sinDir[g];
        const gx = s00 * dx + s01 * dy;
        const gy = s01 * dx + s11 * dy;
        const w = Math.sqrt(Math.max(1e-12, gx * dx + gy * dy));
        this.supX[base + g] = ax + gx / w;
        this.supY[base + g] = ay + gy / w;
        this.supD[base + g] = ax * dx + ay * dy + w;
      }
    }
  }

  depthAt(px: number, py: number, skipMask: number): number {
    let best = -1e9;
    for (let k = 0; k < this.count; k++) {
      if (((skipMask >> this.part[k]) & 1) !== 0) continue;
      const dx = px - this.cx[k];
      const dy = py - this.cy[k];
      if (dx * dx + dy * dy > this.rad2[k]) continue;
      const h = 1.0 - (dx * dx * this.inv00[k] + 2.0 * dx * dy * this.inv01[k] + dy * dy * this.inv11[k]);
      if (h <= 0) continue;
      const d = this.cz[k] + this.dzx[k] * dx + this.dzy[k] * dy + Math.sqrt(h * this.zVar[k]);
      if (d > best) best = d;
    }
    return best;
  }

  stampSegmentSDF(
    grid: Float32Array,
    r: number,
    y: number,
    dirStep: number,
    smoothK: number,
    shrink = 0,
  ): void {
    const n = RigWorkspace.numDirs;
    const iBase = r * n;
    const hBase = y * n;
    const oct = n / 8;

    for (let dIdx = 0; dIdx < n; dIdx += dirStep) {
      this.supAux[dIdx] = Math.max(this.supD[iBase + dIdx], this.supD[hBase + dIdx]) - shrink;
    }

    const sCol = Math.max(0, Math.floor((-this.supAux[n / 2] - RigWorkspace.sdfPad - this.gridX0) / this.gridStep));
    const eCol = Math.min(this.gridW - 1, Math.ceil((this.supAux[0] + RigWorkspace.sdfPad - this.gridX0) / this.gridStep));
    const sRow = Math.max(0, Math.floor((-this.supAux[n * 3 / 4] - RigWorkspace.sdfPad - this.gridY0) / this.gridStep));
    const eRow = Math.min(this.gridH - 1, Math.ceil((this.supAux[n / 4] + RigWorkspace.sdfPad - this.gridY0) / this.gridStep));
    if (sCol > eCol || sRow > eRow) return;

    const d0 = this.supAux[0], d1 = this.supAux[oct], d2 = this.supAux[2 * oct], d3 = this.supAux[3 * oct];
    const d4 = this.supAux[4 * oct], d5 = this.supAux[5 * oct], d6 = this.supAux[6 * oct], d7 = this.supAux[7 * oct];
    const midX = (this.cx[r] + this.cx[y]) * 0.5;
    const midY = (this.cy[r] + this.cy[y]) * 0.5;
    const boundR = Math.max(
      Math.sqrt(Math.max(this.cxx[r], this.cyy[r]) + Math.abs(this.cxy[r])),
      Math.sqrt(Math.max(this.cxx[y], this.cyy[y]) + Math.abs(this.cxy[y])),
    ) + Math.hypot(this.cx[r] - this.cx[y], this.cy[r] - this.cy[y]) * 0.5 - shrink;
    const invSqrt2 = 0.7071067811865476;
    const pad = RigWorkspace.sdfPad;
    const gw = this.gridW;
    const x0 = this.gridX0;
    const y0 = this.gridY0;
    const step = this.gridStep;

    for (let row = sRow; row <= eRow; row++) {
      const py = y0 + row * step;
      const dy2 = (py - midY) * (py - midY);
      const rowOff = row * gw;
      for (let col = sCol; col <= eCol; col++) {
        const off = rowOff + col;
        const cur = grid[off];
        if (cur < -7.0) continue;
        const px = x0 + col * step;
        const limit = boundR + (cur + smoothK < pad ? cur + smoothK : pad);
        if (limit < 0 || (px - midX) * (px - midX) + dy2 > limit * limit) continue;

        const diag1 = (px + py) * invSqrt2;
        const diag2 = (py - px) * invSqrt2;
        let best = px - d0;
        let bestIdx = 0;
        let cand = diag1 - d1;
        if (cand > best) { best = cand; bestIdx = oct; }
        cand = py - d2;
        if (cand > best) { best = cand; bestIdx = 2 * oct; }
        cand = diag2 - d3;
        if (cand > best) { best = cand; bestIdx = 3 * oct; }
        cand = -px - d4;
        if (cand > best) { best = cand; bestIdx = 4 * oct; }
        cand = -diag1 - d5;
        if (cand > best) { best = cand; bestIdx = 5 * oct; }
        cand = -py - d6;
        if (cand > best) { best = cand; bestIdx = 6 * oct; }
        cand = -diag2 - d7;
        if (cand > best) { best = cand; bestIdx = 7 * oct; }

        if (best > cur + smoothK || best > pad) continue;

        let nxt = bestIdx + dirStep;
        if (nxt === n) nxt = 0;
        let rightVal = px * this.cosDir[nxt] + py * this.sinDir[nxt] - this.supAux[nxt];
        let prv = bestIdx !== 0 ? bestIdx - dirStep : n - dirStep;
        let leftVal = px * this.cosDir[prv] + py * this.sinDir[prv] - this.supAux[prv];

        if (rightVal > best) {
          do {
            leftVal = best;
            best = rightVal;
            bestIdx = bestIdx + dirStep === n ? 0 : bestIdx + dirStep;
            nxt = bestIdx + dirStep === n ? 0 : bestIdx + dirStep;
            rightVal = px * this.cosDir[nxt] + py * this.sinDir[nxt] - this.supAux[nxt];
          } while (rightVal > best);
        } else {
          while (leftVal > best) {
            rightVal = best;
            best = leftVal;
            bestIdx = bestIdx !== 0 ? bestIdx - dirStep : n - dirStep;
            prv = bestIdx !== 0 ? bestIdx - dirStep : n - dirStep;
            leftVal = px * this.cosDir[prv] + py * this.sinDir[prv] - this.supAux[prv];
          }
        }

        const curv = 2.0 * best - leftVal - rightVal;
        if (curv > 1e-6) {
          best += (rightVal - leftVal) * (rightVal - leftVal) / (8.0 * curv);
        }

        if (smoothK > 0) {
          const h = Math.max(smoothK - Math.abs(best - cur), 0.0) / smoothK;
          grid[off] = Math.min(best, cur) - h * h * smoothK * 0.25;
        } else if (best < cur) {
          grid[off] = best;
        }
      }
    }
  }

  partBounds(partId: number): [number, number, number, number] {
    let minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9;
    for (let a = 0; a < this.count; a++) {
      const p = this.part[a];
      if (p === partId || (partId >= RigWorkspace.partEarL && p === RigWorkspace.partSkull)) {
        const rad = this.approxR[a] * 1.5 + 4.0;
        minX = Math.min(minX, this.cx[a] - rad);
        maxX = Math.max(maxX, this.cx[a] + rad);
        minY = Math.min(minY, this.cy[a] - rad);
        maxY = Math.max(maxY, this.cy[a] + rad);
      }
    }
    return [
      Math.max(0, Math.floor((minX - this.gridX0) / this.gridStep)),
      Math.max(0, Math.floor((minY - this.gridY0) / this.gridStep)),
      Math.min(this.gridW - 1, Math.ceil((maxX - this.gridX0) / this.gridStep)),
      Math.min(this.gridH - 1, Math.ceil((maxY - this.gridY0) / this.gridStep)),
    ];
  }

  blurGrid(grid: Float32Array, passes: number, bounds?: [number, number, number, number] | null): void {
    if (passes <= 0) return;
    const [xMin, yMin, xMax, yMax] = bounds ?? [0, 0, this.gridW - 1, this.gridH - 1];
    if (xMin >= xMax || yMin >= yMax) return;
    const gw = this.gridW;
    const tmp = this.blurTmp;
    for (let p = 0; p < passes; p++) {
      for (let row = yMin; row <= yMax; row++) {
        const g = row * gw + xMin;
        const end = row * gw + xMax;
        tmp[g] = grid[g];
        tmp[end] = grid[end];
        for (let s = g + 1; s < end; s++) {
          tmp[s] = (grid[s - 1] + 2.0 * grid[s] + grid[s + 1]) * 0.25;
        }
      }
      if (yMin + 1 < yMax) {
        for (let row = yMin + 1; row < yMax; row++) {
          const g = row * gw + xMin;
          const end = row * gw + xMax;
          for (let s = g; s <= end; s++) {
            grid[s] = (tmp[s - gw] + 2.0 * tmp[s] + tmp[s + gw]) * 0.25;
          }
        }
      }
    }
  }

  evaluateSDF(scale: number, dirStep: number, rig: SolvedCatRig, pose: CatPose): void {
    this.ensureGrid(scale);
    const total = this.gridW * this.gridH;
    const touched = new Array<boolean>(9).fill(false);

    for (const sp of this.spans) {
      if (!touched[sp.part]) {
        touched[sp.part] = true;
        this.partSDF[sp.part].fill(RigWorkspace.sdfFar, 0, total);
      }
      const lastStart = Math.max(sp.b, sp.a + 1);
      const isLeg = sp.rim === 1 && sp.part !== RigWorkspace.partTail;
      for (let j = sp.a; j < lastStart; j++) {
        this.stampSegmentSDF(
          this.partSDF[sp.part],
          j,
          Math.min(j + 1, sp.b),
          dirStep,
          isLeg && j === lastStart - 1 ? 2.5 : 0.0,
        );
      }
    }

    const rootY = pose.root.y;
    const up = rig.up;
    const crouch = (1.0 - smooth(17.0, 24.0, rig.pelvis.y - rootY)) * (1.0 - smooth(0.2, 0.6, Math.abs(pose.root.roll)));
    if (crouch > 0.02) {
      const feet: { idx: number; up: number }[] = [];
      for (const sp of this.spans) {
        if (sp.rim === 1 && sp.part !== RigWorkspace.partTail) {
          feet.push({ idx: sp.b, up: Math.max(0.0, this.wy[sp.b] - rootY - 5.0) });
        }
      }
      if (feet.length >= 4) {
        for (let q = 0; q < 4; q++) {
          for (let m = q + 1; m < 4; m++) {
            this.stampSegmentSDF(
              this.partSDF[RigWorkspace.partBody],
              feet[q].idx,
              feet[m].idx,
              dirStep,
              0.0,
              14.0 * (1.0 - crouch) + 1.2 * Math.max(feet[q].up, feet[m].up),
            );
          }
          if (q < 2 && up > 0.05) {
            this.stampSegmentSDF(
              this.partSDF[RigWorkspace.partBody],
              this.chestAt,
              feet[q].idx,
              dirStep,
              0.0,
              14.0 * (1.0 - crouch * up) + 1.2 * feet[q].up,
            );
          }
        }
      }
    }

    const blurCount = (r: number): number => Math.round((2.0 * r * r) / (this.gridStep * this.gridStep));
    for (let legPart = 1; legPart <= 4; legPart++) {
      if (touched[legPart]) {
        this.blurGrid(this.partSDF[legPart], blurCount(1.1), this.partBounds(legPart));
      }
    }

    const legMelt = Math.fround(0.5 + 4.5 * (1.0 - crouch));
    const earMelt = Math.fround(CatRigSpec.earMelt);

    const smin = (a: number, b: number, k: number): number => {
      const h = k - Math.abs(a - b);
      return Math.fround((a < b ? a : b) - (h > 0 ? (h * h) / k * 0.25 : 0));
    };

    for (let t = 0; t < total; t++) {
      const bodyV = this.partSDF[RigWorkspace.partBody][t];
      const skullV = this.partSDF[RigWorkspace.partSkull][t];
      let m = smin(bodyV, skullV, 4.0);
      for (let p = 1; p <= 4; p++) {
        const lv = smin(bodyV, this.partSDF[p][t], legMelt);
        if (lv < m) m = lv;
      }
      const earV = Math.min(this.partSDF[RigWorkspace.partEarL][t], this.partSDF[RigWorkspace.partEarR][t]);
      const headEar = smin(skullV, earV, earMelt);
      const v = Math.min(m, headEar);
      this.mergedSDF[t] = v;
      this.sharpSDF[t] = v;
    }

    this.blurGrid(this.mergedSDF, blurCount(1.7));

    const tipL = CatRigSolver.projectRigYDown(rig.earL.tip);
    const tipR = CatRigSolver.projectRigYDown(rig.earR.tip);
    const gw = this.gridW;
    const gh = this.gridH;
    const x0 = this.gridX0;
    const y0 = this.gridY0;
    const step = this.gridStep;
    let qIdx = 0;
    for (let row = 0; row < gh; row++) {
      const py = y0 + row * step;
      for (let col = 0; col < gw; col++) {
        const px = x0 + col * step;
        const dL = (px - tipL.x) * (px - tipL.x) + (py - tipL.y) * (py - tipL.y);
        const dR = (px - tipR.x) * (px - tipR.x) + (py - tipR.y) * (py - tipR.y);
        const dMin = Math.min(dL, dR);
        if (dMin < 144.0) {
          const blend = Math.fround(smooth(4.0, 12.0, Math.sqrt(dMin)));
          this.mergedSDF[qIdx] = this.sharpSDF[qIdx] + (this.mergedSDF[qIdx] - this.sharpSDF[qIdx]) * blend;
        }
        this.mergedSDF[qIdx] = smin(this.mergedSDF[qIdx], this.partSDF[RigWorkspace.partTail][qIdx], 5.0);
        qIdx += 1;
      }
    }
    this.blurGrid(this.mergedSDF, 1);
  }

  marchingSquares(
    grid: Float32Array,
    iso: number,
    smoothPasses: number,
    bounds?: [number, number, number, number] | null,
  ): number[][] {
    const gw = this.gridW;
    const gh = this.gridH;
    const total = gw * gh;
    const [xMin, yMin, xMax, yMax] = bounds ?? [0, 0, gw - 1, gh - 1];
    if (xMin >= xMax || yMin >= yMax) return [];

    const next = this.msNext;
    next.fill(-1, 0, total * 2);
    for (let row = yMin; row < yMax; row++) {
      let g = row * gw + xMin;
      const end = row * gw + xMax;
      while (g < end) {
        const w = (grid[g] < iso ? 1 : 0)
          | (grid[g + 1] < iso ? 2 : 0)
          | (grid[g + gw + 1] < iso ? 4 : 0)
          | (grid[g + gw] < iso ? 8 : 0);
        if (w !== 0 && w !== 15) {
          const top = g * 2;
          const right = (g + 1) * 2 + 1;
          const bot = (g + gw) * 2;
          const left = g * 2 + 1;
          switch (w) {
            case 1: next[left] = top; break;
            case 2: next[top] = right; break;
            case 3: next[left] = right; break;
            case 4: next[right] = bot; break;
            case 6: next[top] = bot; break;
            case 7: next[left] = bot; break;
            case 8: next[bot] = left; break;
            case 9: next[bot] = top; break;
            case 11: next[bot] = right; break;
            case 12: next[right] = left; break;
            case 13: next[right] = top; break;
            case 14: next[top] = left; break;
            case 5: next[left] = top; next[right] = bot; break;
            case 10: next[top] = right; next[bot] = left; break;
            default: break;
          }
        }
        g += 1;
      }
    }

    const loops: number[][] = [];
    const startEdge = yMin * gw * 2;
    const endEdge = Math.min(total, (yMax + 1) * gw) * 2;
    const x0 = this.gridX0;
    const y0 = this.gridY0;
    const step = this.gridStep;

    for (let s = startEdge; s < endEdge; s++) {
      if (next[s] < 0) continue;
      let pts: number[] = [];
      let cur = s;
      while (cur >= 0 && next[cur] >= 0) {
        const cell = cur >> 1;
        const isVert = (cur & 1) !== 0;
        const vA = grid[cell];
        const vB = grid[isVert ? cell + gw : cell + 1];
        const denom = vB - vA;
        const frac = Math.abs(denom) > 1e-12 ? Math.min(Math.max((iso - vA) / denom, 0.0), 1.0) : 0.5;
        const col = cell % gw;
        const row = (cell - col) / gw;
        pts.push(x0 + (col + (isVert ? 0.0 : frac)) * step);
        pts.push(y0 + (row + (isVert ? frac : 0.0)) * step);
        const nxt = next[cur];
        next[cur] = -1;
        cur = nxt;
      }
      if (pts.length >= 12) {
        if (smoothPasses > 0) {
          for (let p = 0; p < smoothPasses; p++) {
            const m = pts.length;
            const smoothed = new Array<number>(m);
            for (let i = 0; i < m; i++) {
              smoothed[i] = (pts[(i - 2 + m) % m] + 2.0 * pts[i] + pts[(i + 2) % m]) * 0.25;
            }
            pts = smoothed;
          }
        }
        loops.push(pts);
      }
    }
    return loops;
  }
}

const sharedWorkspace = new RigWorkspace();

// MARK: - Cat Renderer

type FXLayer = 'back' | 'front';
type ViewBounds = [number, number, number, number];

export function drawCat(
  ctx: Ctx2D,
  rect: Rect,
  rawPose: CatPose,
  yaw: number,
  pixelsPerUnit: number,
  options?: Partial<RenderOptions>,
): void {
  const opts = defaultRenderOptions(options);
  ctx.saveGState();
  try {
    const pose = clonePose(rawPose);
    pose.root.yaw += yaw;

    const palette = paletteFor(opts.coat);
    pose.earL.pitch += palette.earFoldPitch;
    pose.earR.pitch += palette.earFoldPitch;
    pose.earL.splay += palette.earFoldSplay;
    pose.earR.splay += palette.earFoldSplay;
    const rigScale = CatProjection.rigScale(pixelsPerUnit);
    const anchorX = rect.x + rect.width / 2;
    const anchorY = rect.y + rect.height / 2 - pixelsPerUnit * CatProjection.renderAnchorYFactor;

    const ctm = ctx.ctm;
    const backingScale = Math.max(1.0, Math.hypot(ctm.a, ctm.b));
    const effScale = rigScale * backingScale;
    const hi = effScale > 3.0;
    const dirStep = hi ? 1 : 2;

    ctx.translateBy(anchorX, anchorY);
    ctx.scaleBy(rigScale, -rigScale);

    const viewRectRig: ViewBounds = [
      (rect.x - anchorX) / rigScale,
      (anchorY - (rect.y + rect.height)) / rigScale,
      (rect.x + rect.width - anchorX) / rigScale,
      (anchorY - rect.y) / rigScale,
    ];

    // 0. Optional turntable platform
    if (opts.showPlatform) {
      drawPlatform(ctx, opts.platformActiveDirection);
    }

    const rig = CatRigSolver.solve(pose);
    const ws = sharedWorkspace;
    ws.buildEllipsoids(rig, pose, false, palette.earScale);

    // 1. Ground shadow
    if (opts.showShadow) {
      drawShadow(ctx, ws, pose, hi);
    }

    // 2. Back-layer FX
    drawFX(ctx, rig, pose, 'back', viewRectRig);

    // 3. SDF metaball blend
    if (hi) {
      ws.buildEllipsoids(rig, pose, true, palette.earScale);
    }
    ws.projectSupports(dirStep);
    ws.evaluateSDF(effScale, dirStep, rig, pose);

    // 4. Die-cut sticker outline
    if (opts.stickerOutlineScale > 0.01) {
      const outlineIso = CatRigSpec.outline * opts.stickerOutlineScale;
      const outlineLoops = ws.marchingSquares(ws.mergedSDF, outlineIso, 6);
      const outlinePath = makeSmoothContourPath(outlineLoops);
      ctx.setFillColor(palette.sticker);
      ctx.addPath(outlinePath);
      ctx.fillPath();
    }

    // 5. Fur silhouette
    const furLoops = ws.marchingSquares(ws.mergedSDF, 0.0, 1);
    const furPath = makeSmoothContourPath(furLoops);
    ctx.setFillColor(palette.fur);
    ctx.addPath(furPath);
    ctx.fillPath();

    // 6. Coat markings
    if (palette.stripe) {
      ctx.saveGState();
      try {
        ctx.addPath(furPath);
        ctx.clip();
        drawStripes(ctx, ws, rig, pose, palette.stripe, hi);
      } finally {
        ctx.restoreGState();
      }
    } else if (opts.coat === 'tuxedo') {
      ctx.saveGState();
      try {
        ctx.addPath(furPath);
        ctx.clip();
        drawTuxedoMarkings(ctx, rig);
      } finally {
        ctx.restoreGState();
      }
    }

    // 7. Skull decals
    drawFace(ctx, ws, rig, pose, palette, effScale, hi);

    // 8. Depth-aware crease / rim highlights
    drawDepthRim(ctx, ws, rig, palette.rim, effScale);

    // 9. Front-layer comic FX
    drawFX(ctx, rig, pose, 'front', viewRectRig);

    // 10. Optional bone rig overlay
    if (opts.showBones) {
      drawBones(ctx, rig, rigScale);
    }
  } finally {
    ctx.restoreGState();
  }
}

export const CatRenderer = {
  draw: drawCat,
  RenderOptions: defaultRenderOptions,
  defaultRenderOptions,
};

// MARK: - Quadratic Bezier Loop Path Builder

function makeSmoothContourPath(loops: number[][]): CatPath {
  const path = new CatPath();
  for (const loop of loops) {
    const n = loop.length;
    if (n < 4) continue;
    path.moveTo((loop[n - 2] + loop[0]) * 0.5, (loop[n - 1] + loop[1]) * 0.5);
    let k = 0;
    while (k < n) {
      const next = (k + 2) % n;
      path.addQuadCurve(
        (loop[k] + loop[next]) * 0.5,
        (loop[k + 1] + loop[next + 1]) * 0.5,
        loop[k],
        loop[k + 1],
      );
      k += 2;
    }
    path.closeSubpath();
  }
  return path;
}

// MARK: - Mechanism Turntable Platform

function drawPlatform(ctx: Ctx2D, activeDir: number | null): void {
  const r = 66.0;
  const ry = r * CatRigSpec.sinElev;
  ctx.saveGState();
  try {
    ctx.setFillColor(rgba(0.878, 0.878, 0.867, 1.0));
    ctx.fillEllipse(-r, -ry, r * 2, ry * 2);

    const compassYaws: number[] = [
      -3 * Math.PI / 4, Math.PI, 3 * Math.PI / 4,
      -Math.PI / 2, Math.PI / 2,
      -Math.PI / 4, 0, Math.PI / 4,
    ];
    const ringR = r * 0.9;
    for (let idx = 0; idx < compassYaws.length; idx++) {
      const a = compassYaws[idx];
      const isActive = activeDir === idx;
      const px = Math.sin(a) * ringR;
      const py = Math.cos(a) * ringR * CatRigSpec.sinElev;
      const dr = isActive ? 5.2 : 2.6;
      const dry = dr * CatRigSpec.sinElev;
      ctx.setFillColor(isActive ? rgba(0.914, 0.710, 0.227, 1.0) : rgba(0.741, 0.741, 0.729, 1.0));
      ctx.fillEllipse(px - dr, py - dry, dr * 2, dry * 2);
    }
  } finally {
    ctx.restoreGState();
  }
}

// MARK: - Multi-Layer Projected 3D Ground Shadow

function drawShadow(ctx: Ctx2D, ws: RigWorkspace, pose: CatPose, hi: boolean): void {
  const totalAlpha = clamp(pose.shadow.alpha, 0.0, 1.0) * 0.16;
  if (totalAlpha <= 0.002) return;
  const shScale = pose.shadow.scale;
  const layers = hi ? 11 : 8;
  const rx0 = pose.root.x;
  const rz0 = pose.root.z;
  const gStep = 4;
  const n = RigWorkspace.numDirs;

  ctx.saveGState();
  try {
    ctx.scaleBy(1.0, CatRigSpec.sinElev);

    for (let e = 0; e < ws.count; e++) {
      const base = e * n;
      const gx = rx0 + (ws.shX[e] - rx0) * shScale;
      const gz = rz0 + (ws.shZ[e] - rz0) * shScale;
      const w00 = ws.shXX[e] * shScale * shScale;
      const w01 = ws.shXZ[e] * shScale * shScale;
      const w11 = ws.shZZ[e] * shScale * shScale;
      for (let k = 0; k < n; k += gStep) {
        const dx = ws.cosDir[k], dy = ws.sinDir[k];
        const tx = w00 * dx + w01 * dy;
        const ty = w01 * dx + w11 * dy;
        const m = Math.sqrt(Math.max(1e-12, tx * dx + ty * dy));
        ws.supX[base + k] = gx + tx / m;
        ws.supY[base + k] = gz + ty / m;
        ws.supD[base + k] = gx * dx + gz * dy + m;
        ws.supAux[base + k] = m * 0.95;
      }
    }

    const perLayerAlpha = 1.0 - Math.pow(1.0 - totalAlpha, 1.0 / layers);
    ctx.setFillColor(rgba(0, 0, 0, perLayerAlpha));

    for (let layer = 0; layer < layers; layer++) {
      const spread = mix(-4.5, 4.5, layer / (layers - 1));
      ctx.beginPath();
      for (const sp of ws.spans) {
        let stepT: number;
        if (sp.part >= RigWorkspace.partEarL && sp.b > sp.a) {
          stepT = sp.b - sp.a;
        } else if (sp.a === sp.b) {
          stepT = 1;
        } else if (sp.part === RigWorkspace.partTail) {
          stepT = 2;
        } else {
          stepT = 1;
        }
        const endT = Math.max(sp.b, sp.a + 1);
        for (let t = sp.a; t < endT; t += stepT) {
          const t2 = Math.min(t + stepT, sp.b);
          const xBase = t * n;
          const bBase = t2 * n;
          const e1 = spread * (0.55 + Math.max(0.0, ws.wy[t]) / 38.0);
          const e2 = spread * (0.55 + Math.max(0.0, ws.wy[t2]) / 38.0);
          if (!(e1 < -ws.shMinR[t] && e2 < -ws.shMinR[t2])) {
            for (let q = 0; q < n; q += gStep) {
              const dx = ws.cosDir[q], dy = ws.sinDir[q];
              const d1 = Math.max(e1, -ws.supAux[xBase + q]);
              const d2 = Math.max(e2, -ws.supAux[bBase + q]);
              const useFirst = ws.supD[xBase + q] + d1 >= ws.supD[bBase + q] + d2;
              const idx = (useFirst ? xBase : bBase) + q;
              const off = useFirst ? d1 : d2;
              const x = ws.supX[idx] + dx * off;
              const y = ws.supY[idx] + dy * off;
              if (q === 0) ctx.move(x, y); else ctx.addLine(x, y);
            }
            ctx.closePath();
          }
        }
      }
      ctx.fillPath();
    }
  } finally {
    ctx.restoreGState();
  }
}

// MARK: - 3D Depth-Aware Crease / Rim Highlights

function drawDepthRim(ctx: Ctx2D, ws: RigWorkspace, rig: SolvedCatRig, rimColor: Color, effScale: number): void {
  const rimWidth = Math.max(0.85, 1.0 / effScale);
  ctx.setFillColor(rimColor);
  ctx.beginPath();

  const gw = ws.gridW;
  const gh = ws.gridH;
  const x0 = ws.gridX0;
  const y0 = ws.gridY0;
  const step = ws.gridStep;

  for (const sp of ws.spans) {
    if (sp.rim === 0) continue;
    const rimKind = sp.rim;
    const selfBit = 1 << sp.part;
    let mask: number;
    if (rimKind === 1) {
      mask = selfBit;
    } else if (rimKind === 2) {
      mask = selfBit | (1 << RigWorkspace.partEarL) | (1 << RigWorkspace.partEarR);
    } else {
      mask = selfBit | (1 << RigWorkspace.partSkull);
    }
    const dMin = rimKind === 3 ? 5.0 : rimKind === 2 ? 0.8 : 0.6;
    const dMax = rimKind === 3 ? 14.0 : rimKind === 2 ? 5.0 : 3.6;
    const earTip = rimKind === 3
      ? CatRigSolver.projectRigYDown(sp.part === RigWorkspace.partEarL ? rig.earL.tip : rig.earR.tip)
      : null;

    const loops = ws.marchingSquares(ws.partSDF[sp.part], 0.0, 3, ws.partBounds(sp.part));
    for (const loop of loops) {
      const m = loop.length / 2;
      if (m < 6) continue;
      let weight = new Array<number>(m).fill(0);
      const nx = new Array<number>(m).fill(0);
      const ny = new Array<number>(m).fill(0);
      let anyPositive = false;

      for (let q = 0; q < m; q++) {
        const prev = (q - 2 + m) % m;
        const next = (q + 2) % m;
        const tx = loop[next * 2] - loop[prev * 2];
        const ty = loop[next * 2 + 1] - loop[prev * 2 + 1];
        const len = Math.max(1e-6, Math.hypot(tx, ty));
        const onx = ty / len;
        const ony = -tx / len;
        nx[q] = onx;
        ny[q] = ony;

        const ux = loop[q * 2];
        const uy = loop[q * 2 + 1];
        let depthSum = 0.0;
        let wSum = 0.0;
        for (let idx = sp.a; idx <= sp.b; idx++) {
          const dx = ux - ws.cx[idx];
          const dy = uy - ws.cy[idx];
          const dist = Math.sqrt(dx * dx + dy * dy) - ws.approxR[idx];
          if (dist > 12.0) continue;
          const wt = dist > 0 ? Math.exp(-dist / 1.5) : 1.0;
          depthSum += wt * (ws.cz[idx] + ws.dzx[idx] * dx + ws.dzy[idx] * dy);
          wSum += wt;
        }
        if (wSum < 1e-9) continue;
        const myDepth = depthSum / wSum;
        const bgDepth = ws.depthAt(ux + onx * 0.6, uy + ony * 0.6, mask);
        const gc = Math.min(Math.max(Math.round((ux - x0) / step), 0), gw - 1);
        const gr = Math.min(Math.max(Math.round((uy - y0) / step), 0), gh - 1);
        const inside = -ws.mergedSDF[gr * gw + gc];
        if (bgDepth > -1e8 && bgDepth < myDepth + 0.4) {
          let val = smooth(dMin, dMax, myDepth - bgDepth) * smooth(0.8, 2.6, inside);
          if (earTip) {
            val *= 1.0 - smooth(7.0, 15.0, Math.hypot(ux - earTip.x, uy - earTip.y));
          }
          weight[q] = val;
          if (val > 0) anyPositive = true;
        }
      }
      if (!anyPositive) continue;

      const rad = Math.max(1, Math.round(2.6 / step));
      const morph = (useMax: boolean): void => {
        const nextW = new Array<number>(m);
        for (let p = 0; p < m; p++) {
          let v = weight[p];
          for (let u = -rad; u <= rad; u++) {
            const cand = weight[(p + u + m) % m];
            v = useMax ? Math.max(v, cand) : Math.min(v, cand);
          }
          nextW[p] = v;
        }
        weight = nextW;
      };
      morph(true); morph(false); morph(false); morph(true);
      const denom = 2 * rad + 1;
      for (let pass = 0; pass < 2; pass++) {
        const nextW = new Array<number>(m);
        for (let p = 0; p < m; p++) {
          let sum = 0.0;
          for (let u = -rad; u <= rad; u++) {
            sum += weight[(p + u + m) % m];
          }
          nextW[p] = sum / denom;
        }
        weight = nextW;
      }

      let start = 0;
      while (start < m && weight[start] > 0.04) start += 1;
      if (start === m) start = 0;

      let q = 0;
      while (q < m) {
        if (weight[(start + q) % m] <= 0.04) {
          q += 1;
          continue;
        }
        let end = q;
        let arcLen = 0.0;
        let peak = 0.0;
        while (end < m && weight[(start + end) % m] > 0.04) {
          const d0 = (start + end) % m;
          const d1 = (d0 + 1) % m;
          arcLen += Math.hypot(loop[d1 * 2] - loop[d0 * 2], loop[d1 * 2 + 1] - loop[d0 * 2 + 1]);
          peak = Math.max(peak, weight[d0]);
          end += 1;
        }
        if (arcLen > 9.0 && peak > 0.45) {
          for (let u = q; u < end; u++) {
            const d = (start + u) % m;
            const x = loop[d * 2], y = loop[d * 2 + 1];
            if (u === q) ctx.move(x, y); else ctx.addLine(x, y);
          }
          for (let u = end - 1; u >= q; u--) {
            const d = (start + u) % m;
            const thick = weight[d] * rimWidth;
            ctx.addLine(loop[d * 2] - nx[d] * thick, loop[d * 2 + 1] - ny[d] * thick);
          }
          ctx.closePath();
        }
        q = end;
      }
    }
  }
  ctx.fillPath();
}

// MARK: - 3D Surface-Wrapped Tabby Stripes

interface SurfaceSample {
  p: Vec3;
  n: Vec3;
  t: Vec3;
}

interface EvalPt {
  k: number;
  s: SurfaceSample;
  q: { x: number; y: number; depth: number };
  hidden: number;
}

function drawSurfaceBand(
  ctx: Ctx2D,
  ws: RigWorkspace,
  sampleAt: (k: number) => SurfaceSample,
  halfWidth: number,
  steps: number,
  depthBias: number,
  taper = true,
): void {
  const sinE = CatRigSpec.sinElev;
  const cosE = CatRigSpec.cosElev;

  const evalPt = (k: number): EvalPt => {
    const s = sampleAt(k);
    const q = CatRigSolver.projectRigYDown(s.p);
    let hidden: number;
    if (s.n.y * sinE + s.n.z * cosE < -0.12) {
      hidden = 1;
    } else if (ws.depthAt(q.x, q.y, 0) > q.depth + depthBias) {
      hidden = 2;
    } else {
      hidden = 0;
    }
    return { k, s, q, hidden };
  };

  const bisect = (vis: EvalPt, hid: EvalPt): { pt: EvalPt; cut: boolean } => {
    let a = vis, b = hid;
    for (let i = 0; i < 4; i++) {
      const mid = evalPt((a.k + b.k) * 0.5);
      if (mid.hidden !== 0) b = mid; else a = mid;
    }
    return { pt: a, cut: b.hidden === 2 };
  };

  const run: EvalPt[] = [];
  let startCut = false;

  const trace = (pts: { x: number; y: number }[]): void => {
    for (let p = 1; p < pts.length; p++) {
      ctx.addQuadCurve((pts[p - 1].x + pts[p].x) * 0.5, (pts[p - 1].y + pts[p].y) * 0.5, pts[p - 1].x, pts[p - 1].y);
    }
    ctx.addLine(pts[pts.length - 1].x, pts[pts.length - 1].y);
  };

  const flush = (endCut: boolean): void => {
    const wCount = run.length;
    if (wCount < 2) {
      run.length = 0;
      return;
    }
    const dists = new Array<number>(wCount).fill(0);
    for (let i = 1; i < wCount; i++) {
      dists[i] = dists[i - 1] + Math.hypot(run[i].q.x - run[i - 1].q.x, run[i].q.y - run[i - 1].q.y);
    }
    const totalLen = dists[wCount - 1];
    const visScale = smooth(halfWidth * 1.4, halfWidth * 4.0, totalLen);
    const endFade = halfWidth * 4.0;
    if (visScale > 0.05) {
      const sideA: { x: number; y: number }[] = [];
      const sideB: { x: number; y: number }[] = [];
      for (let i = 0; i < wCount; i++) {
        const pt = run[i];
        let hw = halfWidth * visScale * (taper ? Math.pow(Math.max(0.0, 1.0 - pt.k * pt.k), 0.6) : 1.0);
        if (taper && startCut) hw *= Math.sqrt(Math.min(1.0, dists[i] / endFade));
        if (taper && endCut) hw *= Math.sqrt(Math.min(1.0, (totalLen - dists[i]) / endFade));
        const pA = CatRigSolver.projectRigYDown(pt.s.p.add(pt.s.t.scale(hw)));
        const pB = CatRigSolver.projectRigYDown(pt.s.p.sub(pt.s.t.scale(hw)));
        sideA.push({ x: pA.x, y: pA.y });
        sideB.push({ x: pB.x, y: pB.y });
      }
      ctx.move(sideA[0].x, sideA[0].y);
      trace(sideA);
      sideB.reverse();
      ctx.addLine(sideB[0].x, sideB[0].y);
      trace(sideB);
      ctx.closePath();
    }
    run.length = 0;
  };

  let prev: EvalPt | null = null;
  for (let m = 0; m <= steps; m++) {
    const cur = evalPt((m / steps) * 2.0 - 1.0);
    if (cur.hidden !== 0) {
      if (prev && prev.hidden === 0) {
        const edge = bisect(prev, cur);
        if (edge.pt.k !== prev.k) run.push(edge.pt);
        flush(edge.cut);
      }
    } else {
      if (prev && prev.hidden !== 0) {
        const edge = bisect(cur, prev);
        startCut = edge.cut;
        if (edge.pt.k !== cur.k) run.push(edge.pt);
      } else if (prev === null) {
        startCut = false;
      }
      run.push(cur);
    }
    prev = cur;
  }
  flush(false);
}

function drawStripes(ctx: Ctx2D, ws: RigWorkspace, rig: SolvedCatRig, pose: CatPose, stripeColor: Color, hi: boolean): void {
  const frame = rig.frame;
  const steps = hi ? 28 : 16;
  ctx.setFillColor(stripeColor);
  ctx.beginPath();

  const ringSampler = (center: Vec3, tangent: Vec3, upHint: Vec3, radius: number, arcSpan: number): ((k: number) => SurfaceSample) => {
    const v = upHint.sub(tangent.scale(upHint.dot(tangent))).normalized(new Vec3(0, 1, 0));
    const o = tangent.cross(v);
    return (k: number): SurfaceSample => {
      const ang = k * arcSpan;
      const n = v.scale(Math.cos(ang)).add(o.scale(Math.sin(ang)));
      return { p: center.add(n.scale(radius)), n, t: tangent };
    };
  };

  const bezTangent = (a: Vec3, b: Vec3, c: Vec3, u: number): Vec3 =>
    Vec3.bezier(a, b, c, Math.min(1.0, u + 0.05)).sub(Vec3.bezier(a, b, c, Math.max(0.0, u - 0.05))).normalized();

  const up = rig.up;
  const slScale = clamp(Math.pow(28.0 / Math.max(rig.spineLen, 8.0), 0.25), 0.93, 1.13);
  const rPelvis = mix(14.8, 19.0, up) * slScale;
  const rMid = mix(14.4, 19.0, up) * slScale;
  const rChest = mix(14.6, 16.4, up) * slScale;
  const torsoBands: [number, number, number][] = [
    [-0.02, 1.5, 1.9], [0.24, 1.95, 2.1], [0.49, 1.5, 2.1], [0.74, 1.95, 2.1], [0.98, 1.45, 1.9],
  ];
  for (const [u, arc, hw] of torsoBands) {
    const center = Vec3.bezier(rig.pelvis, rig.mid, rig.chest, u);
    const rad = (1 - u) * (1 - u) * rPelvis + 2 * u * (1 - u) * rMid + u * u * rChest;
    drawSurfaceBand(
      ctx, ws,
      ringSampler(center, bezTangent(rig.pelvis, rig.mid, rig.chest, clamp(u, 0, 1)), rig.back, rad, arc),
      hw, steps, 4.0,
    );
  }

  for (const leg of [rig.legFL, rig.legFR, rig.legBL, rig.legBR]) {
    const rootAnchor = leg.hip.lerped(leg.isFront ? rig.chest : rig.pelvis, 0.22);
    const outHint = frame.dir(new Vec3(leg.side, 0, 0.35));
    const ctrl = new Vec3(
      leg.knee.x * 1.7 - (leg.hip.x + leg.paw.x) * 0.35,
      leg.knee.y * 1.7 - (leg.hip.y + leg.paw.y) * 0.35,
      leg.knee.z * 1.7 - (leg.hip.z + leg.paw.z) * 0.35,
    );
    const r0 = leg.isFront ? 7.4 : mix(8.6, 12.0, up);
    const r1 = leg.isFront ? 6.4 : mix(7.2, 9.5, up);
    for (const u of [0.56, 0.86]) {
      const rad = (1 - u) * (1 - u) * r0 + 2 * u * (1 - u) * r1 + u * u * 5.1;
      drawSurfaceBand(
        ctx, ws,
        ringSampler(Vec3.bezier(rootAnchor, ctrl, leg.paw, u), bezTangent(rootAnchor, ctrl, leg.paw, u), outHint, rad, 1.35),
        1.35, 10, 2.5,
      );
    }
  }

  const tailN = CatRigSpec.tailN;
  const viewUp = new Vec3(0, CatRigSpec.sinElev, CatRigSpec.cosElev);
  for (const u of [2.5, 4.7, 6.9, 9.1]) {
    const idx = Math.floor(u);
    const pos = rig.tail[idx].lerped(rig.tail[idx + 1], u - idx);
    const tan = rig.tail[idx + 1].sub(rig.tail[idx]).normalized(new Vec3(0, 1, 0));
    drawSurfaceBand(
      ctx, ws,
      ringSampler(pos, tan, viewUp, SolvedCatRig.tailRadius(u), 1.75),
      1.25, 10, 2.0, false,
    );
  }
  ctx.fillPath();

  const tipProj = CatRigSolver.projectRigYDown(rig.tail[tailN]);
  if (ws.depthAt(tipProj.x, tipProj.y, 1 << RigWorkspace.partTail) < tipProj.depth + 1.0) {
    ctx.beginPath();
    for (const u of [10.9, 11.4, 12.0]) {
      const idx = Math.min(tailN - 1, Math.floor(u));
      const pt = CatRigSolver.projectRigYDown(rig.tail[idx].lerped(rig.tail[idx + 1], u - idx));
      const r = SolvedCatRig.tailRadius(u) + 0.9;
      ctx.move(pt.x + r, pt.y);
      ctx.addArc(pt.x, pt.y, r, 0, tau, false);
    }
    ctx.fillPath();
  }

  const sk = CatRigSpec.skull;
  const hxN = rig.headAxisX.normalized();
  const hyN = rig.headAxisY.normalized();
  const hzN = rig.headAxisZ.normalized();

  const skullPoint = (az: number, el: number): { p: Vec3; n: Vec3 } => {
    const sx = sk[0] * Math.sin(az);
    const sy = sk[1] * Math.cos(az) * Math.sin(el);
    const sz = sk[2] * Math.cos(az) * Math.cos(el);
    const nx = sx / (sk[0] * sk[0]);
    const ny = sy / (sk[1] * sk[1]);
    const nz = sz / (sk[2] * sk[2]);
    const n = hxN.scale(nx).add(hyN.scale(ny)).add(hzN.scale(nz)).normalized();
    return { p: rig.headPoint(sx, sy, sz), n };
  };

  const headBand = (a0: number, e0: number, a1: number, e1: number, hw: number, st: number): void => {
    drawSurfaceBand(
      ctx, ws,
      (k: number): SurfaceSample => {
        const u = (k + 1.0) * 0.5;
        const p0 = skullPoint(mix(a0, a1, u), mix(e0, e1, u));
        const p1 = skullPoint(mix(a0, a1, u + 0.03), mix(e0, e1, u + 0.03));
        const t = p1.p.sub(p0.p).cross(p0.n).normalized();
        return { p: p0.p, n: p0.n, t };
      },
      hw, st, 1.2,
    );
  };

  ctx.beginPath();
  for (const side of [1.0, -1.0]) {
    headBand(side * 0.98, 0.02, side * 1.5, -0.25, 1.25, 8);
    headBand(side * 0.94, -0.42, side * 1.42, -0.95, 1.2, 8);
    headBand(side * 0.36, 1.85, side * 0.42, 2.75, 1.5, 10);
  }
  headBand(0, 1.75, 0, 2.95, 1.7, 12);
  ctx.fillPath();

  const foreheadAlpha = 1.0 - clamp(pose.spinner.alpha, 0.0, 1.0);
  if (foreheadAlpha > 0.01) {
    ctx.saveGState();
    try {
      ctx.setAlpha(foreheadAlpha);
      ctx.beginPath();
      headBand(0, 0.62, 0, 1.6, 1.7, 12);
      for (const side of [1.0, -1.0]) {
        headBand(side * 0.27, 0.68, side * 0.3, 1.5, 1.5, 12);
      }
      ctx.fillPath();
    } finally {
      ctx.restoreGState();
    }
  }
}

function drawTuxedoMarkings(ctx: Ctx2D, rig: SolvedCatRig): void {
  const sinE = CatRigSpec.sinElev;
  const cosE = CatRigSpec.cosElev;
  const forwardDot = rig.headAxisZ.y * sinE + rig.headAxisZ.z * cosE;
  ctx.setFillColor(rgba(0.965, 0.965, 0.955, 1.0));

  if (forwardDot > 0.05) {
    const bibPos = CatRigSolver.projectRigYDown(rig.chest.add(rig.headAxisZ.normalized().scale(8.0)).add(new Vec3(0, -3.5, 0)));
    const rx = 8.5 * Math.min(1.0, forwardDot * 1.4);
    const ry = 10.5;
    ctx.fillEllipse(bibPos.x - rx, bibPos.y - ry, rx * 2, ry * 2);
  }
  for (const leg of [rig.legFL, rig.legFR, rig.legBL, rig.legBR]) {
    const p = CatRigSolver.projectRigYDown(leg.foot);
    ctx.fillEllipse(p.x - 4.4, p.y - 3.6, 8.8, 7.2);
  }
}

// MARK: - 3D Geodesic Skull Decals

interface DecalPoint {
  u: number;
  v: number;
  f: number;
  ok: boolean;
}

function makeSkullDecal(
  ws: RigWorkspace,
  rig: SolvedCatRig,
  az: number,
  el: number,
  depthBias = 0.3,
): (b: number, d: number) => DecalPoint {
  const sk = CatRigSpec.skull;
  const hx = rig.headAxisX;
  const hy = rig.headAxisY;
  const hz = rig.headAxisZ;
  const sinE = CatRigSpec.sinElev;
  const cosE = CatRigSpec.cosElev;

  const h = Math.sin(az) * Math.cos(el);
  const g = Math.sin(el);
  const e = Math.cos(az) * Math.cos(el);
  const s = 1.0 / Math.sqrt((h / sk[0]) * (h / sk[0]) + (g / sk[1]) * (g / sk[1]) + (e / sk[2]) * (e / sk[2]));
  const gx = h * s, gy = g * s, gz = e * s;
  const normal = new Vec3(gx / (sk[0] * sk[0]), gy / (sk[1] * sk[1]), gz / (sk[2] * sk[2])).normalized();
  const tangentU = new Vec3(normal.z, 0, -normal.x).normalized(new Vec3(1, 0, 0));
  const tangentV = normal.cross(tangentU);

  return (b: number, d: number): DecalPoint => {
    let tx = gx + tangentU.x * b + tangentV.x * d;
    let ty = gy + tangentU.y * b + tangentV.y * d;
    let tz = gz + tangentU.z * b + tangentV.z * d;
    const p = 1.0 / Math.sqrt((tx / sk[0]) * (tx / sk[0]) + (ty / sk[1]) * (ty / sk[1]) + (tz / sk[2]) * (tz / sk[2]));
    tx *= p; ty *= p; tz *= p;
    const nx = tx / (sk[0] * sk[0]);
    const ny = ty / (sk[1] * sk[1]);
    const nz = tz / (sk[2] * sk[2]);
    const nLen = Math.hypot(Math.hypot(nx, ny), nz);
    const ky = hx.y * nx + hy.y * ny + hz.y * nz;
    const kz = hx.z * nx + hy.z * ny + hz.z * nz;
    const world = rig.headPoint(tx, ty, tz);
    const facing = (ky * sinE + kz * cosE) / Math.max(1e-9, nLen) / CatRigSpec.headScale;
    const u = world.x;
    const v = world.z * sinE - world.y * cosE;
    const depth = world.z * cosE + world.y * sinE;
    const ok = facing > 0.06 && ws.depthAt(u, v, 1 << RigWorkspace.partSkull) < depth + depthBias;
    return { u, v, f: facing, ok };
  };
}

function strokeDecal(ctx: Ctx2D, pts: DecalPoint[], closed: boolean, width: number, minWidth: number): void {
  const count = pts.length;
  let fSum = 0.0;
  let okCount = 0;
  for (const p of pts) {
    if (p.ok) {
      fSum += p.f;
      okCount += 1;
    }
  }
  if (okCount < 2) return;
  ctx.setLineWidth(Math.max(minWidth, width * (0.45 + 0.55 * clamp((fSum / okCount) * 1.15, 0, 1))));
  ctx.beginPath();
  if (closed && okCount === count) {
    for (let i = 0; i < pts.length; i++) {
      if (i === 0) ctx.move(pts[i].u, pts[i].v); else ctx.addLine(pts[i].u, pts[i].v);
    }
    ctx.closePath();
  } else {
    let start = 0;
    if (closed) {
      while (start < count && pts[start].ok) start += 1;
    }
    let drawing = false;
    for (let i = 0; i < count; i++) {
      const p = pts[(start + i) % count];
      if (p.ok) {
        if (drawing) ctx.addLine(p.u, p.v); else ctx.move(p.u, p.v);
        drawing = true;
      } else {
        drawing = false;
      }
    }
  }
  ctx.strokePath();
}

function drawFace(
  ctx: Ctx2D,
  ws: RigWorkspace,
  rig: SolvedCatRig,
  pose: CatPose,
  palette: CatPalette,
  effScale: number,
  hi: boolean,
): void {
  const eyes = pose.eyes;
  const minW = 0.95 / effScale;
  ctx.setLineCap('round');
  ctx.setLineJoin('round');

  const openVal = clamp(eyes.open, 0.0, 1.25);
  const happyVal = clamp(eyes.happy, 0.0, 1.0);
  const dizzyVal = clamp(eyes.dizzy, 0.0, 1.0);

  // 1. Eyes
  for (const side of [1.0, -1.0]) {
    const decal = makeSkullDecal(
      ws, rig,
      side * CatRigSpec.eyeAz + clamp(eyes.lookX, -1, 1) * 0.09,
      CatRigSpec.eyeEl + clamp(eyes.lookY, -1, 1) * 0.09,
    );
    const vis = smooth(0.08, 0.26, decal(0, 0).f);
    if (vis <= 0) continue;

    ctx.saveGState();
    try {
      ctx.setAlpha(vis);

      const isLid = Math.max(happyVal, 1.0 - smooth(0.3, 0.55, openVal));
      ctx.setStrokeColor(dizzyVal > 0.5 || isLid > 0.5 ? palette.lid : palette.eye);

      if (dizzyVal > 0.5) {
        const segs = hi ? 44 : 30;
        const phase = eyes.phase * side;
        const maxR = CatRigSpec.eyeR + 0.5;
        const pts: DecalPoint[] = [];
        for (let i = 0; i <= segs; i++) {
          const u = i / segs;
          const ang = u * tau * 2.15 + phase;
          const rad = maxR * (0.06 + 0.94 * u);
          pts.push(decal(Math.cos(ang) * rad * side, Math.sin(ang) * rad));
        }
        strokeDecal(ctx, pts, false, CatRigSpec.eyeW * 0.92, minW);
        continue;
      }

      const radius = CatRigSpec.eyeR * mix(1.0, 0.75, dizzyVal * 2.0);
      const segs = hi ? 40 : 26;
      const p = Math.min(openVal, 1.0);
      let topLift = p > 0.12 ? mix(0.3, 1.0, (p - 0.12) / 0.88) : mix(-0.5, 0.3, p / 0.12);
      let botDrop = mix(-0.5, -1.0, Math.min(1.0, p / 0.3));
      const tilt = 0.16 * smooth(0.0, 0.3, p) * (1.0 - smooth(0.45, 0.95, p)) * (1.0 - happyVal) * side;
      if (openVal > 1.0) {
        topLift = openVal;
        botDrop = -openVal;
      }
      topLift = mix(topLift, 0.62, happyVal);
      botDrop = mix(botDrop, 0.62, happyVal);
      const yOff = mix(mix(1.2, 0.0, p), -2.0, happyVal);
      const xScale = mix(1.0, 1.04, Math.max(happyVal, 1.0 - p));

      const pts: DecalPoint[] = [];
      for (let k = 0; k < segs; k++) {
        const ang = (k / segs) * tau;
        const sv = Math.sin(ang);
        const cv = Math.cos(ang);
        const lx = cv * radius * xScale;
        const ly = yOff + radius * ((sv > 0 ? topLift * sv : -botDrop * sv) - (sv > 0 ? tilt * cv * sv : 0.0));
        pts.push(decal(lx, ly));
      }

      if (palette.pupil && isLid <= 0.5) {
        const visible = pts.filter((pt) => pt.ok);
        if (visible.length > 5) {
          ctx.setFillColor(palette.pupil);
          ctx.beginPath();
          for (let i = 0; i < visible.length; i++) {
            if (i === 0) ctx.move(visible[i].u, visible[i].v); else ctx.addLine(visible[i].u, visible[i].v);
          }
          ctx.closePath();
          ctx.fillPath();
        }
      }
      strokeDecal(ctx, pts, true, CatRigSpec.eyeW * mix(1.0, 1.12, happyVal), minW);
    } finally {
      ctx.restoreGState();
    }
  }

  // 2. Open mouth with tongue & fangs
  const m = clamp(pose.mouth.open, 0.0, 1.15);
  if (m > 0.03) {
    const decal = makeSkullDecal(ws, rig, 0, -0.3, 0.6);
    const vis = smooth(0.06, 0.24, decal(0, 0).f);
    if (vis > 0) {
      const b = mix(2.8, 8.0, Math.sqrt(Math.min(1.0, m)));
      const depth = 12.5 * m;
      const topY = 3.2;
      const segs = hi ? 36 : 22;

      const fillPoly = (coords: [number, number][], color: Color): void => {
        const mapped = coords.map(([x, y]) => decal(x, y)).filter((pt) => pt.ok);
        if (mapped.length < 3) return;
        ctx.setFillColor(color);
        ctx.beginPath();
        for (let i = 0; i < mapped.length; i++) {
          if (i === 0) ctx.move(mapped[i].u, mapped[i].v); else ctx.addLine(mapped[i].u, mapped[i].v);
        }
        ctx.closePath();
        ctx.fillPath();
      };

      ctx.saveGState();
      try {
        ctx.setAlpha(vis);

        const cavity: [number, number][] = [];
        const tongue: [number, number][] = [];
        for (let i = 0; i < segs; i++) {
          const u = (i / segs) * tau;
          const su = Math.sin(u);
          const cu = Math.cos(u);
          cavity.push([
            cu * b * (su < 0 ? 1.0 - 0.1 * su * su : 1.0),
            topY - 1.6 * m + su * (su > 0 ? 2.2 * m : depth),
          ]);
          tongue.push([
            cu * b * 0.62,
            topY - 1.6 * m - depth * 0.72 + su * depth * (su > 0 ? 0.26 : 0.2),
          ]);
        }

        fillPoly(cavity, palette.mouth);
        fillPoly(tongue, rgba(0.949, 0.529, 0.549, 1.0));
        if (m > 0.35) {
          const white = rgba(1, 1, 1, 1);
          for (const side of [1.0, -1.0]) {
            fillPoly([
              [side * b * 0.74, topY - 0.5 * m],
              [side * b * 0.34, topY + 0.3 * m],
              [side * b * 0.52, topY - 4.2 * m],
            ], white);
          }
        }
      } finally {
        ctx.restoreGState();
      }
    }
  }

  // 3. Forehead 8-spoke loading spinner
  const sinE = CatRigSpec.sinElev;
  const cosE = CatRigSpec.cosElev;
  const spinVis = clamp(pose.spinner.alpha, 0.0, 1.0) * smooth(-0.5, -0.15, rig.headAxisZ.y * sinE + rig.headAxisZ.z * cosE);
  if (spinVis > 0.01) {
    const decal = makeSkullDecal(ws, rig, 0, CatRigSpec.spinEl, 5.0);
    const spinR = CatRigSpec.spinR;
    const halfSeg = (CatRigSpec.spokeL - CatRigSpec.spokeW) * 0.5;
    const capR = CatRigSpec.spokeW * 0.5;
    const phase = pose.spinner.phase - Math.floor(pose.spinner.phase);

    for (let q = 0; q < 8; q++) {
      const ang = (q / 8.0) * tau;
      const sa = Math.sin(ang), ca = Math.cos(ang);
      const spokePt = (o: number, oa: number): DecalPoint => decal(-(sa * o) - ca * oa, ca * o - sa * oa);
      const centerPt = spokePt(spinR, 0);
      const spokeVis = centerPt.ok ? smooth(0.16, 0.42, centerPt.f) : 0.0;
      if (spokeVis < 0.02) continue;

      const k = (phase - q / 8.0) - Math.floor(phase - q / 8.0);
      const shade = smooth(0.12, 0.98, k);
      const r = mix(palette.spinLight[0], palette.spinDark[0], shade) / 255.0;
      const g = mix(palette.spinLight[1], palette.spinDark[1], shade) / 255.0;
      const b = mix(palette.spinLight[2], palette.spinDark[2], shade) / 255.0;
      ctx.setFillColor(rgba(r, g, b, spinVis * spokeVis));
      ctx.beginPath();
      for (let o = 0; o < 14; o++) {
        const dir = o < 7 ? 1.0 : -1.0;
        const capAng = ((o % 7) / 6.0) * Math.PI - Math.PI * 0.5 + (dir < 0 ? Math.PI : 0.0);
        const pt = spokePt(spinR + dir * halfSeg + Math.cos(capAng) * capR, Math.sin(capAng) * capR);
        if (o === 0) ctx.move(pt.u, pt.v); else ctx.addLine(pt.u, pt.v);
      }
      ctx.closePath();
      ctx.fillPath();
    }
  }
}

// MARK: - Comic & Atmospheric FX

const letterGlyphs: Record<string, { width: number; strokes: [number, number][][] }> = {
  M: { width: 10.6, strokes: [[[0.2, 10.3], [0.9, 0.1], [4.7, 6.6], [8.5, -0.3], [9.5, 10.0]]] },
  E: { width: 6.6, strokes: [[[6.3, 0.2], [0.5, 0.0], [0.0, 9.8], [6.6, 10.1]], [[-0.3, 5.1], [5.3, 4.6]]] },
  O: { width: 9.4, strokes: [[[5.4, -0.2], [1.5, 0.9], [-0.1, 5.2], [1.8, 9.4], [5.2, 10.1], [8.8, 8.0], [9.3, 4.0], [7.3, 0.6], [4.0, 0.1]]] },
  W: { width: 12.0, strokes: [[[0.0, -0.2], [2.8, 10.1], [6.0, 2.6], [8.9, 9.8], [12.1, -0.6]]] },
  '!': { width: 1.2, strokes: [[[0.9, -0.9], [0.4, 6.3]], [[0.1, 9.7], [0.4, 10.0]]] },
};

const letterJitter: [number, number][] = [
  [-7, 0.7], [4, -0.8], [-3, 0.5], [6, -0.3], [9, -0.9],
];

function hashNoise(e: number): number {
  const r = Math.sin(e * 127.1 + 3.7) * 43758.5453;
  return (r - Math.floor(r)) * 2.0 - 1.0;
}

function drawTaperedInkLine(ctx: Ctx2D, pts: [number, number][], widthAt: (u: number) => number): void {
  const n = pts.length;
  if (n < 2) return;
  const sideA: [number, number][] = [];
  const sideB: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const pPrev = pts[Math.max(0, i - 1)];
    const pNext = pts[Math.min(n - 1, i + 1)];
    const len = Math.max(1e-6, Math.hypot(pNext[0] - pPrev[0], pNext[1] - pPrev[1]));
    const hw = (widthAt(i / (n - 1))) * 0.5;
    const nx = -((pNext[1] - pPrev[1]) / len) * hw;
    const ny = ((pNext[0] - pPrev[0]) / len) * hw;
    sideA.push([pts[i][0] + nx, pts[i][1] + ny]);
    sideB.push([pts[i][0] - nx, pts[i][1] - ny]);
  }
  ctx.beginPath();
  for (let i = 0; i < sideA.length; i++) {
    if (i === 0) ctx.move(sideA[i][0], sideA[i][1]); else ctx.addLine(sideA[i][0], sideA[i][1]);
  }
  for (let i = sideB.length - 1; i >= 0; i--) {
    ctx.addLine(sideB[i][0], sideB[i][1]);
  }
  ctx.closePath();
  ctx.fillPath();

  const caps: [[number, number], number][] = [[pts[0], 0.0], [pts[n - 1], 1.0]];
  for (const [pt, u] of caps) {
    const r = widthAt(u) * 0.5;
    ctx.beginPath();
    ctx.addArc(pt[0], pt[1], r, 0, tau, false);
    ctx.fillPath();
  }
}

function drawStickerShape(
  ctx: Ctx2D,
  buildPath: () => void,
  fillColor: Color | null,
  strokeColor: Color | null,
  strokeWidth: number,
): void {
  ctx.setLineJoin('round');
  ctx.setLineCap('round');
  ctx.setStrokeColor(CatPalettes.colSticker);
  ctx.setLineWidth((strokeColor !== null ? strokeWidth : 0.0) + 2.6);
  buildPath();
  ctx.strokePath();
  if (fillColor) {
    ctx.setFillColor(fillColor);
    buildPath();
    ctx.fillPath();
  }
  if (strokeColor) {
    ctx.setStrokeColor(strokeColor);
    ctx.setLineWidth(strokeWidth);
    buildPath();
    ctx.strokePath();
  }
}

function drawMeowBubble(ctx: Ctx2D, rig: SolvedCatRig, fx: CatFXState, viewBounds: ViewBounds | null): void {
  const loud = clamp(fx.loud, 0.0, 1.0);
  const meowVal = clamp(fx.meow, 0.0, 1.0);
  const word = loud > 0.5 ? 'MEOW!' : 'MEOW';
  const spacing = 3.1;
  const boilSeed = fx.boil * 31.0;
  const scale = mix(0.72, 1.0, loud) * mix(0.35, 1.0, meowVal);

  const chars = word.split('');
  let textWidth = -spacing;
  for (const ch of chars) {
    textWidth += (letterGlyphs[ch]?.width ?? 8.0) + spacing;
  }
  const rx = (textWidth * 0.5 + 10.5) * scale;
  const ry = 13.6 * scale;
  const head2D = CatRigSolver.projectRigYDown(rig.head);
  const biasX = clamp((rig.headAxisZ.x / CatRigSpec.headScale) * 1.5, -1.0, 1.0);
  let bx = head2D.x + biasX * 24.0;
  let by = head2D.y - 53.5 - 4.0 * loud;
  if (viewBounds) {
    bx = clamp(bx, viewBounds[0] + rx + 5.0, Math.max(viewBounds[0] + rx + 5.0, viewBounds[2] - rx - 5.0));
    by = clamp(by, viewBounds[1] + ry + 4.5, Math.max(viewBounds[1] + ry + 4.5, viewBounds[3]));
  }

  const wobblePt = (cx: number, cy: number, k: number, n: number, ang: number, seed: number, amp: number): [number, number] => {
    const ca = Math.cos(ang), sa = Math.sin(ang);
    const w = 1.0 + amp * (Math.sin(2.0 * ang + seed) * 0.5 + Math.sin(3.0 * ang + seed * 1.7) * 0.35 + Math.sin(5.0 * ang + seed * 2.3) * 0.18);
    const expP = k > 9.0 * scale ? 0.86 : 1.0;
    const sx = (ca < 0 ? -1.0 : ca > 0 ? 1.0 : 0.0) * Math.pow(Math.abs(ca), expP);
    const sy = (sa < 0 ? -1.0 : sa > 0 ? 1.0 : 0.0) * Math.pow(Math.abs(sa), expP);
    return [cx + sx * k * w, cy + sy * n * w];
  };

  const drawBubbleOval = (cx: number, cy: number, k: number, n: number, seed: number, amp: number, overlap: number, inkW: number): void => {
    const segs = k > 9.0 * scale ? 64 : 24;
    const startA = -2.2;
    ctx.setFillColor(rgba(1, 1, 1, 1));
    ctx.beginPath();
    for (let i = 0; i < segs; i++) {
      const pt = wobblePt(cx, cy, k, n, startA + (i / segs) * tau, seed, amp);
      if (i === 0) ctx.move(pt[0], pt[1]); else ctx.addLine(pt[0], pt[1]);
    }
    ctx.closePath();
    if (k < 9.0 * scale) {
      ctx.saveGState();
      try {
        ctx.setStrokeColor(rgba(1, 1, 1, 1));
        ctx.setLineWidth(inkW + 3.0 * scale);
        ctx.drawPath('fillStroke');
      } finally {
        ctx.restoreGState();
      }
    } else {
      ctx.fillPath();
    }

    const outlinePts: [number, number][] = [];
    for (let i = 0; i <= segs; i++) {
      const u = i / segs;
      const pt = wobblePt(cx, cy, k, n, startA + u * (tau + overlap), seed, amp);
      const grow = 1.0 + amp * 1.5 * (smooth(0.8, 1.0, u) - smooth(0.86, 1.0, 1.0 - u) * 0.5);
      outlinePts.push([cx + (pt[0] - cx) * grow, cy + (pt[1] - cy) * grow]);
    }
    ctx.setFillColor(CatPalettes.colInk);
    drawTaperedInkLine(ctx, outlinePts, (u: number) =>
      inkW * (0.8 + 0.3 * Math.sin(u * 9.0 + seed) * Math.sin(u * 4.0 + 1.0)) * (0.45 + 0.55 * smooth(0.0, 0.09, Math.min(u, 1.0 - u))));
  };

  ctx.saveGState();
  try {
    ctx.setAlpha(smooth(0.05, 0.4, meowVal));
    ctx.setLineJoin('round');
    ctx.setLineCap('round');

    const qx = head2D.x + biasX * 5.0;
    const mx = bx + clamp((qx - bx) * 0.55, -rx * 0.62, rx * 0.62);
    const ratio = (mx - bx) / Math.max(1e-6, rx);
    const py = ry * Math.sqrt(Math.max(0.0, 1.0 - ratio * ratio)) + 1.2 * scale;
    const jx = clamp(qx - mx, -8.0, 8.0) * scale;

    drawBubbleOval(mx + jx * 0.35, by + py + 4.6 * scale, 3.9 * scale, 3.0 * scale, 1.3 + boilSeed, 0.1, 0.4, 1.7 * scale);
    drawBubbleOval(mx + jx, by + py + 11.2 * scale, 2.2 * scale, 1.8 * scale, 4.1 + boilSeed, 0.1, 0.4, 1.4 * scale);
    drawBubbleOval(bx, by, rx, ry, 0.6 + boilSeed * 0.4, 0.045, 0.3, 3.0 * scale);

    ctx.setStrokeColor(CatPalettes.colInk);
    let cursorX = bx - (textWidth * 0.5) * scale;
    for (let uIdx = 0; uIdx < chars.length; uIdx++) {
      const ch = chars[uIdx];
      const glyph = letterGlyphs[ch];
      if (!glyph) continue;
      const jit = letterJitter[uIdx % letterJitter.length];
      const rot = (jit[0] + 1.6 * hashNoise(uIdx + boilSeed)) * (Math.PI / 180.0);
      const cr = Math.cos(rot), sr = Math.sin(rot);
      for (let sIdx = 0; sIdx < glyph.strokes.length; sIdx++) {
        const stroke = glyph.strokes[sIdx];
        const pts: { x: number; y: number }[] = [];
        for (let dIdx = 0; dIdx < stroke.length; dIdx++) {
          const rawPt = stroke[dIdx];
          const seed = uIdx * 40 + sIdx * 9 + dIdx + boilSeed;
          const lx = (rawPt[0] - glyph.width * 0.5 + hashNoise(seed) * 0.32) * scale;
          const ly = (rawPt[1] - 5.0 + hashNoise(seed + 0.5) * 0.32) * scale;
          pts.push({
            x: cursorX + glyph.width * 0.5 * scale + lx * cr - ly * sr,
            y: by + jit[1] * scale + lx * sr + ly * cr,
          });
        }
        ctx.setLineWidth((2.45 + 0.35 * hashNoise(uIdx * 3 + sIdx)) * scale);
        ctx.beginPath();
        ctx.move(pts[0].x, pts[0].y);
        for (let r = 1; r < pts.length; r++) {
          const prev = pts[r - 1];
          const curr = pts[r];
          if (ch === 'O') {
            if (r + 1 < pts.length) {
              const nxt = pts[r + 1];
              ctx.addQuadCurve((curr.x + nxt.x) * 0.5, (curr.y + nxt.y) * 0.5, curr.x, curr.y);
            } else {
              ctx.addLine(curr.x, curr.y);
            }
          } else {
            const bend = 0.045 * hashNoise(uIdx * 7 + sIdx * 3 + r);
            const ctrlX = (prev.x + curr.x) * 0.5 - (curr.y - prev.y) * bend;
            const ctrlY = (prev.y + curr.y) * 0.5 + (curr.x - prev.x) * bend;
            ctx.addQuadCurve(curr.x, curr.y, ctrlX, ctrlY);
          }
        }
        ctx.strokePath();
      }
      cursorX += (glyph.width + spacing) * scale;
    }
  } finally {
    ctx.restoreGState();
  }
}

function drawFX(ctx: Ctx2D, rig: SolvedCatRig, pose: CatPose, layer: FXLayer, viewBounds: ViewBounds | null): void {
  const fx = pose.fx;
  if (!(fx.zzz > 0.01 || fx.hearts > 0.01 || fx.stars > 0.01 ||
    fx.impactL > 0.01 || fx.impactR > 0.01 || fx.purr > 0.01 || fx.meow > 0.01)) {
    return;
  }
  const gPhase = fx.phase - Math.floor(fx.phase);
  const isFront = layer === 'front';
  const isBack = layer === 'back';
  const head2D = CatRigSolver.projectRigYDown(rig.head);

  ctx.saveGState();
  try {
    // 1. Orbiting 3D dizzy stars
    if (fx.stars > 0.01) {
      const orbitR = 24.0 * (0.7 + 0.3 * fx.stars);
      const starY = rig.head.y + 40.0;
      const stars: Vec3[] = [];
      for (let i = 0; i < 5; i++) {
        const ang = (i / 5.0 + gPhase) * tau;
        stars.push(new Vec3(rig.head.x + Math.cos(ang) * orbitR, starY + 1.5 * Math.sin(ang * 2.0), rig.head.z + Math.sin(ang) * orbitR));
      }
      stars.sort((a, b) => a.z - b.z);
      for (const st of stars) {
        const behindHead = st.z < rig.head.z;
        if (behindHead ? !isBack : !isFront) continue;
        const pt = CatRigSolver.projectRigYDown(st);
        const rad = 4.1 * (0.85 + (0.15 * (st.z - rig.head.z)) / orbitR) * mix(0.4, 1.0, fx.stars);
        ctx.saveGState();
        try {
          ctx.setAlpha(clamp(fx.stars * 1.5, 0, 1));
          drawStickerShape(ctx, () => {
            ctx.beginPath();
            for (let d = 0; d < 10; d++) {
              const ang = -Math.PI * 0.5 + (d * Math.PI) / 5.0;
              const r = (d & 1) !== 0 ? rad * 0.52 : rad;
              const x = pt.x + Math.cos(ang) * r, y = pt.y + Math.sin(ang) * r;
              if (d === 0) ctx.move(x, y); else ctx.addLine(x, y);
            }
            ctx.closePath();
          }, CatPalettes.colAmber, null, 0);
        } finally {
          ctx.restoreGState();
        }
      }
    }

    // 2. Sleep Zzz
    if (isFront && fx.zzz > 0.01) {
      const zStroke = rgba(0.227, 0.227, 0.227, 1.0);
      for (let b = 0; b < 3; b++) {
        const u = (gPhase + b / 3.0) % 1.0;
        const alpha = smooth(0.0, 0.18, u) * (1.0 - smooth(0.72, 1.0, u)) * fx.zzz;
        if (alpha < 0.02) continue;
        const sz = mix(2.4, 5.4, u);
        const px = head2D.x + 17.0 + u * 17.0 + Math.sin(u * 7.0) * 2.2;
        const py = head2D.y - 20.0 - u * 30.0;
        const rot = -0.14 + 0.1 * Math.sin(u * 6.0);
        ctx.saveGState();
        try {
          ctx.setAlpha(alpha);
          ctx.translateBy(px, py);
          ctx.rotate(rot);
          drawStickerShape(ctx, () => {
            ctx.beginPath();
            ctx.move(-sz * 0.8, -sz);
            ctx.addLine(sz * 0.8, -sz);
            ctx.addLine(-sz * 0.8, sz);
            ctx.addLine(sz * 0.8, sz);
          }, null, zStroke, mix(1.5, 2.2, u));
        } finally {
          ctx.restoreGState();
        }
      }
    }

    // 3. Rising golden hearts
    if (isFront && fx.hearts > 0.01) {
      for (let b = 0; b < 3; b++) {
        const u = (gPhase + b / 3.0) % 1.0;
        const alpha = smooth(0.0, 0.15, u) * (1.0 - smooth(0.7, 1.0, u)) * fx.hearts;
        if (alpha < 0.02) continue;
        const side = b === 1 ? -1.0 : 1.0;
        const sz = mix(2.6, 4.8, smooth(0.0, 0.5, u));
        const px = head2D.x + side * (22.0 + 9.0 * u + 2.5 * Math.sin(u * 9.0 + b));
        const py = head2D.y - 14.0 - u * 32.0;
        const rot = 0.16 * Math.sin(u * 8.0 + b);
        ctx.saveGState();
        try {
          ctx.setAlpha(alpha);
          ctx.translateBy(px, py);
          ctx.rotate(rot);
          ctx.scaleBy(sz, sz);
          const heartPath = new CatPath();
          heartPath.moveTo(0, 1);
          heartPath.addCurve(-0.5, -1.05, -1.5, -0.05, -1.15, -1.15);
          heartPath.addCurve(0, -0.5, -0.2, -1.0, 0, -0.75);
          heartPath.addCurve(0.5, -1.05, 0, -0.75, 0.2, -1.0);
          heartPath.addCurve(0, 1, 1.15, -1.15, 1.5, -0.05);
          heartPath.closeSubpath();

          ctx.setLineJoin('round');
          ctx.setStrokeColor(CatPalettes.colSticker);
          ctx.setLineWidth(2.6 / sz);
          ctx.addPath(heartPath);
          ctx.strokePath();
          ctx.setFillColor(CatPalettes.colAmber);
          ctx.addPath(heartPath);
          ctx.fillPath();
        } finally {
          ctx.restoreGState();
        }
      }
    }

    // 4. MEOW! speech bubble
    if (isFront && fx.meow > 0.01) {
      drawMeowBubble(ctx, rig, fx, viewBounds);
    }

    // 5. Flanking purr vibration arcs
    if (isBack && fx.purr > 0.01) {
      const body2D = CatRigSolver.projectRigYDown(rig.chest.lerped(rig.head, 0.15));
      const leftEdge = Math.min(rig.pelvis.x - 17.0, Math.min(rig.chest.x - 18.0, head2D.x - 24.0));
      const rightEdge = Math.max(rig.pelvis.x + 17.0, Math.max(rig.chest.x + 18.0, head2D.x + 24.0));
      ctx.setLineCap('round');
      const span = 0.3;
      for (const side of [-1.0, 1.0]) {
        for (let j = 0; j < 3; j++) {
          const u = (gPhase * 2.0 + j / 3.0) % 1.0;
          const rad = 29.0 + u * 11.0;
          const alpha = smooth(0.0, 0.25, u) * (1.0 - smooth(0.55, 1.0, u)) * fx.purr;
          if (alpha < 0.02) continue;
          ctx.saveGState();
          try {
            ctx.setAlpha(alpha);
            ctx.setStrokeColor(CatPalettes.colGrey);
            ctx.setLineWidth(1.5);
            ctx.beginPath();
            ctx.addArc(
              side > 0 ? rightEdge - 24.0 : leftEdge + 24.0,
              body2D.y,
              rad,
              side > 0 ? -span : Math.PI - span,
              side > 0 ? span : Math.PI + span,
              false,
            );
            ctx.strokePath();
          } finally {
            ctx.restoreGState();
          }
        }
      }
    }

    // 6. Radial paw-strike impact lines
    const fwdW = rig.frame.dir(new Vec3(0, 0, 1));
    const impL = fx.impactL;
    const impR = fx.impactR;
    const both = impL > 0.01 && impR > 0.01;
    if (fwdW.z > 0.1 ? isFront : isBack) {
      const strikes: [number, Vec3][] = both
        ? [[Math.max(impL, impR), rig.legFL.foot.lerped(rig.legFR.foot, 0.5)]]
        : [[impL, rig.legFL.foot], [impR, rig.legFR.foot]];
      const sinE = CatRigSpec.sinElev;
      const cosE = CatRigSpec.cosElev;
      const coreInk = rgba(0.169, 0.169, 0.169, 1.0);

      for (const [strength, foot] of strikes) {
        if (strength < 0.01) continue;
        const rootY = pose.root.y;
        const innerR = (both ? 17.0 : 11.0) + (1.0 - strength) * 7.0;
        const rayLen = (3.0 + 5.0 * strength) * (both ? 1.15 : 1.0);
        const baseAng = Math.atan2(fwdW.x, fwdW.z);

        ctx.saveGState();
        try {
          ctx.setAlpha(clamp(strength * 1.8, 0.0, 1.0));
          ctx.setLineCap('round');
          for (let pass = 0; pass <= 1; pass++) {
            ctx.beginPath();
            for (let d = -2; d <= 2; d++) {
              const ang = baseAng + d * 0.62;
              const lenScale = (d & 1) !== 0 ? 0.6 : 1.0;
              const sa = Math.sin(ang), ca = Math.cos(ang);
              const r1 = innerR + rayLen * lenScale;
              ctx.move(foot.x + sa * innerR, (foot.z + ca * innerR) * sinE - rootY * cosE);
              ctx.addLine(foot.x + sa * r1, (foot.z + ca * r1) * sinE - rootY * cosE);
            }
            ctx.setStrokeColor(pass === 1 ? coreInk : CatPalettes.colSticker);
            ctx.setLineWidth(pass === 1 ? 2.0 : 4.4);
            ctx.strokePath();
          }
        } finally {
          ctx.restoreGState();
        }
      }
    }
  } finally {
    ctx.restoreGState();
  }
}

// MARK: - 5-Color Skeleton Debug Overlay

function drawBones(ctx: Ctx2D, rig: SolvedCatRig, scale: number): void {
  const invScale = 1.0 / Math.max(0.25, scale);
  ctx.saveGState();
  try {
    ctx.setLineCap('round');
    ctx.setLineJoin('round');

    const cyan = rgba(0.200, 0.710, 0.898, 1.0);
    const pink = rgba(1.000, 0.365, 0.451, 1.0);
    const violet = rgba(0.690, 0.486, 1.000, 1.0);
    const mint = rgba(0.373, 0.827, 0.553, 1.0);
    const amber = CatPalettes.colAmber;
    const white = rgba(1, 1, 1, 1);

    const chain = (pts: Vec3[], color: Color): void => {
      ctx.setStrokeColor(color);
      ctx.setLineWidth(Math.max(1.1, 1.4 * invScale));
      ctx.beginPath();
      for (let i = 0; i < pts.length; i++) {
        const p = CatRigSolver.projectRigYDown(pts[i]);
        if (i === 0) ctx.move(p.x, p.y); else ctx.addLine(p.x, p.y);
      }
      ctx.strokePath();

      const r = Math.max(1.15, 1.5 * invScale);
      ctx.setFillColor(white);
      ctx.setLineWidth(Math.max(0.5, 0.7 * invScale));
      for (const v of pts) {
        const p = CatRigSolver.projectRigYDown(v);
        ctx.beginPath();
        ctx.addArc(p.x, p.y, r, 0, tau, false);
        ctx.drawPath('fillStroke');
      }
    };

    chain([rig.chest, rig.legFL.hip, rig.legFL.knee, rig.legFL.paw, rig.legFL.toe], cyan);
    chain([rig.pelvis, rig.legBL.hip, rig.legBL.knee, rig.legBL.paw, rig.legBL.toe], cyan);
    chain([rig.chest, rig.legFR.hip, rig.legFR.knee, rig.legFR.paw, rig.legFR.toe], pink);
    chain([rig.pelvis, rig.legBR.hip, rig.legBR.knee, rig.legBR.paw, rig.legBR.toe], pink);
    chain([rig.pelvis, ...rig.tail], violet);
    chain([rig.head, rig.earL.base, rig.earL.tip], mint);
    chain([rig.head, rig.earR.base, rig.earR.tip], mint);
    chain([rig.pelvis, rig.spine, rig.chest, rig.neck, rig.head], amber);
  } finally {
    ctx.restoreGState();
  }
}
