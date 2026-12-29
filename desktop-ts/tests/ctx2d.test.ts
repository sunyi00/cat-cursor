import { describe, expect, it } from 'vitest';
import { Canvas2DCtx2D } from '../src/core/ctx2d';
import { drawCat } from '../src/core/renderer';
import { evaluate } from '../src/core/animations';
import { CatRigSolver } from '../src/core/skeleton';

type Mat = [number, number, number, number, number, number];

function apply(m: Mat, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function mul(a: Mat, b: Mat): Mat {
  // Compose m1 after m2: point -> a -> b? Canvas transform(m) multiplies current CTM by m (post-multiplies in column-vector convention):
  // setTransform sets CTM = m directly.
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ];
}

class MockCanvasCtx {
  m: Mat = [1, 0, 0, 1, 0, 0];
  stack: Mat[] = [];
  saves = 0;
  restores = 0;
  points: Array<[number, number]> = [];
  lineWidths: number[] = [];

  private pushPt(x: number, y: number): void {
    const p = apply(this.m, x, y);
    if (Number.isFinite(p[0]) && Number.isFinite(p[1])) this.points.push(p);
  }
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void { this.m = [a, b, c, d, e, f]; }
  transform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.m = mul(this.m, [a, b, c, d, e, f]);
  }
  save(): void { this.saves++; this.stack.push([...this.m] as Mat); }
  restore(): void { this.restores++; const m = this.stack.pop(); if (m) this.m = m; }
  beginPath(): void {}
  closePath(): void {}
  moveTo(x: number, y: number): void { this.pushPt(x, y); }
  lineTo(x: number, y: number): void { this.pushPt(x, y); }
  quadraticCurveTo(_cx: number, _cy: number, x: number, y: number): void { this.pushPt(x, y); }
  bezierCurveTo(_c1x: number, _c1y: number, _c2x: number, _c2y: number, x: number, y: number): void { this.pushPt(x, y); }
  arc(cx: number, cy: number, r: number): void { this.pushPt(cx + r, cy); }
  ellipse(cx: number, cy: number, rx: number, ry: number): void { this.pushPt(cx + rx, cy + ry); }
  clip(): void {}
  fill(): void {}
  stroke(): void {}
  set fillStyle(_v: string) {}
  set strokeStyle(_v: string) {}
  set globalAlpha(_v: number) {}
  get globalAlpha(): number { return 1; }
  set lineWidth(v: number) { this.lineWidths.push(v); }
  set lineCap(_v: string) {}
  set lineJoin(_v: string) {}
}

describe('Canvas2DCtx2D adapter', () => {
  it('maps drawCat output into a centered on-screen device-pixel bounding box at DPR 2', () => {
    const mock = new MockCanvasCtx();
    const ctx = new Canvas2DCtx2D(mock as unknown as CanvasRenderingContext2D, 260, 260, 2);
    const pose = evaluate('idle', 0.25, -Math.PI / 4, 0);
    drawCat(ctx, { x: 0, y: 0, width: 260, height: 260 }, pose, -Math.PI / 4, 46, { coat: 'dayu' });

    expect(mock.saves).toBe(mock.restores);
    expect(mock.points.length).toBeGreaterThan(500);
    const xs = mock.points.map((p) => p[0]);
    const ys = mock.points.map((p) => p[1]);
    const minX = Math.min(...xs), maxX = Math.max(...xs);
    const minY = Math.min(...ys), maxY = Math.max(...ys);
    // Device pixels on a 520x520 backing store: the cat body should sit mostly inside the window,
    // centered horizontally and vertically (catching flipped-Y or double-scale bugs).
    expect(minX).toBeGreaterThan(-40);
    expect(maxX).toBeLessThan(560);
    expect(minY).toBeGreaterThan(-40);
    expect(maxY).toBeLessThan(560);
    expect((minX + maxX) / 2).toBeGreaterThan(200);
    expect((minX + maxX) / 2).toBeLessThan(320);
    expect((minY + maxY) / 2).toBeGreaterThan(150);
    expect((minY + maxY) / 2).toBeLessThan(370);

    // Right-side-up check: replicate drawCat's internal anchor + flip, project ear tip vs paw tip.
    const m2 = new MockCanvasCtx();
    const ctx2 = new Canvas2DCtx2D(m2 as unknown as CanvasRenderingContext2D, 260, 260, 2);
    const ppu = 46;
    const rigScale = ppu / 60;
    const anchorX = 130;
    const anchorY = 130 - ppu * 0.56;
    ctx2.translateBy(anchorX, anchorY);
    ctx2.scaleBy(rigScale, -rigScale);
    const rig = CatRigSolver.solve(pose);
    const ear = CatRigSolver.projectRigYDown(rig.earL.tip);
    const paw = CatRigSolver.projectRigYDown(rig.legFL.foot);
    ctx2.move(ear.x, ear.y);
    ctx2.move(paw.x, paw.y);
    const [earDevY, pawDevY] = [m2.points[0][1], m2.points[1][1]];
    expect(earDevY).toBeLessThan(pawDevY);
  });
});
