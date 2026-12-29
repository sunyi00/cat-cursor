import { Color, colorToCSS } from './palette';
import { Point, Rect } from './types';

export interface CTM { a: number; b: number; c: number; d: number; tx: number; ty: number }

export type PathCommand =
  | { kind: 'move'; x: number; y: number }
  | { kind: 'line'; x: number; y: number }
  | { kind: 'quad'; cx: number; cy: number; x: number; y: number }
  | { kind: 'curve'; c1x: number; c1y: number; c2x: number; c2y: number; x: number; y: number }
  | { kind: 'arc'; cx: number; cy: number; radius: number; startAngle: number; endAngle: number; clockwise: boolean }
  | { kind: 'close' };

/** Replacement for CGMutablePath / CGPath. */
export class CatPath {
  readonly commands: PathCommand[] = [];
  moveTo(x: number, y: number): void { this.commands.push({ kind: 'move', x, y }); }
  addLineTo(x: number, y: number): void { this.commands.push({ kind: 'line', x, y }); }
  addQuadCurve(toX: number, toY: number, controlX: number, controlY: number): void {
    this.commands.push({ kind: 'quad', cx: controlX, cy: controlY, x: toX, y: toY });
  }
  addCurve(toX: number, toY: number, control1X: number, control1Y: number, control2X: number, control2Y: number): void {
    this.commands.push({ kind: 'curve', c1x: control1X, c1y: control1Y, c2x: control2X, c2y: control2Y, x: toX, y: toY });
  }
  addArc(cx: number, cy: number, radius: number, startAngle: number, endAngle: number, clockwise: boolean): void {
    this.commands.push({ kind: 'arc', cx, cy, radius, startAngle, endAngle, clockwise });
  }
  closeSubpath(): void { this.commands.push({ kind: 'close' }); }
  addRect(r: Rect): void {
    this.moveTo(r.x, r.y);
    this.addLineTo(r.x + r.width, r.y);
    this.addLineTo(r.x + r.width, r.y + r.height);
    this.addLineTo(r.x, r.y + r.height);
    this.closeSubpath();
  }
  addEllipseInRect(r: Rect): void {
    const cx = r.x + r.width / 2, cy = r.y + r.height / 2, rx = r.width / 2, ry = r.height / 2;
    for (let i = 0; i <= 32; i++) {
      const a = (i / 32) * Math.PI * 2;
      const px = cx + Math.cos(a) * rx, py = cy + Math.sin(a) * ry;
      if (i === 0) this.moveTo(px, py); else this.addLineTo(px, py);
    }
    this.closeSubpath();
  }
  get isEmpty(): boolean { return this.commands.length === 0; }
}

/**
 * Subset of CGContext methods used by CatRenderer, ported with positional arguments.
 * Coordinates are in a Y-up space (matches Swift CGContext before scaleBy(x: s, y: -s) flip).
 */
export interface Ctx2D {
  ctm: CTM;
  saveGState(): void;
  restoreGState(): void;
  beginPath(): void;
  closePath(): void;
  move(x: number, y: number): void;
  addLine(x: number, y: number): void;
  addQuadCurve(x: number, y: number, controlX: number, controlY: number): void;
  addCurve(x: number, y: number, c1x: number, c1y: number, c2x: number, c2y: number): void;
  addArc(cx: number, cy: number, radius: number, startAngle: number, endAngle: number, clockwise: boolean): void;
  addPath(path: CatPath): void;
  clip(): void;
  fillPath(): void;
  strokePath(): void;
  drawPath(using: 'fillStroke' | 'fill' | 'stroke'): void;
  fillEllipse(x: number, y: number, width: number, height: number): void;
  strokeEllipse(x: number, y: number, width: number, height: number): void;
  setFillColor(c: Color): void;
  setStrokeColor(c: Color): void;
  setAlpha(a: number): void;
  setLineWidth(w: number): void;
  setLineCap(cap: 'butt' | 'round' | 'square'): void;
  setLineJoin(join: 'miter' | 'round' | 'bevel'): void;
  translateBy(x: number, y: number): void;
  scaleBy(x: number, y: number): void;
  rotate(by: number): void;
}

/** Concatenates a local transform onto an existing CTM (current ∘ local, like CGContextScaleCTM). */
function multiplyCTM(current: CTM, local: CTM): CTM {
  return {
    a: current.a * local.a + current.c * local.b,
    b: current.b * local.a + current.d * local.b,
    c: current.a * local.c + current.c * local.d,
    d: current.b * local.c + current.d * local.d,
    tx: current.a * local.tx + current.c * local.ty + current.tx,
    ty: current.b * local.tx + current.d * local.ty + current.ty,
  };
}

export interface RecordedCall {
  op: string;
  args: unknown[];
  ctm: CTM;
}

/** Headless Ctx2D implementation for Node tests and parity checks. */
export class MemoryCtx2D implements Ctx2D {
  ctm: CTM = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
  private stack: CTM[] = [];
  readonly calls: RecordedCall[] = [];
  private log(op: string, args: unknown[] = []): void {
    this.calls.push({ op, args, ctm: { ...this.ctm } });
  }
  saveGState(): void { this.stack.push({ ...this.ctm }); this.log('saveGState'); }
  restoreGState(): void {
    const c = this.stack.pop();
    if (c) this.ctm = c;
    this.log('restoreGState');
  }
  beginPath(): void { this.log('beginPath'); }
  closePath(): void { this.log('closePath'); }
  move(x: number, y: number): void { this.log('move', [x, y]); }
  addLine(x: number, y: number): void { this.log('addLine', [x, y]); }
  addQuadCurve(x: number, y: number, cx: number, cy: number): void { this.log('addQuadCurve', [x, y, cx, cy]); }
  addCurve(x: number, y: number, c1x: number, c1y: number, c2x: number, c2y: number): void {
    this.log('addCurve', [x, y, c1x, c1y, c2x, c2y]);
  }
  addArc(cx: number, cy: number, r: number, sa: number, ea: number, cw: boolean): void {
    this.log('addArc', [cx, cy, r, sa, ea, cw]);
  }
  addPath(path: CatPath): void { this.log('addPath', [path.commands.length]); }
  clip(): void { this.log('clip'); }
  fillPath(): void { this.log('fillPath'); }
  strokePath(): void { this.log('strokePath'); }
  drawPath(using: string): void { this.log('drawPath', [using]); }
  fillEllipse(x: number, y: number, w: number, h: number): void { this.log('fillEllipse', [x, y, w, h]); }
  strokeEllipse(x: number, y: number, w: number, h: number): void { this.log('strokeEllipse', [x, y, w, h]); }
  setFillColor(_c: Color): void {}
  setStrokeColor(_c: Color): void {}
  setAlpha(_a: number): void {}
  setLineWidth(w: number): void { this.log('setLineWidth', [w]); }
  setLineCap(cap: string): void { this.log('setLineCap', [cap]); }
  setLineJoin(join: string): void { this.log('setLineJoin', [join]); }
  translateBy(x: number, y: number): void {
    this.ctm = multiplyCTM(this.ctm, { a: 1, b: 0, c: 0, d: 1, tx: x, ty: y });
    this.log('translateBy', [x, y]);
  }
  scaleBy(x: number, y: number): void {
    this.ctm = multiplyCTM(this.ctm, { a: x, b: 0, c: 0, d: y, tx: 0, ty: 0 });
    this.log('scaleBy', [x, y]);
  }
  rotate(by: number): void {
    const c = Math.cos(by), s = Math.sin(by);
    this.ctm = multiplyCTM(this.ctm, { a: c, b: s, c: -s, d: c, tx: 0, ty: 0 });
    this.log('rotate', [by]);
  }
}

/** Browser / Electron CanvasRenderingContext2D adapter. Flips Y-up user space to screen Y-down. */
export class Canvas2DCtx2D implements Ctx2D {
  private innerStack: CTM[] = [];
  private _ctm: CTM = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
  private fillStyle = 'rgba(0,0,0,1)';
  private strokeStyle = 'rgba(0,0,0,1)';
  private alpha = 1;

  constructor(
    private ctx: CanvasRenderingContext2D,
    private viewWidthCSS: number,
    private viewHeightCSS: number,
    private pixelRatio: number = 1,
  ) {}

  get ctm(): CTM {
    return { ...this._ctm, a: this._ctm.a * this.pixelRatio, b: this._ctm.b * this.pixelRatio };
  }
  private syncCTM(m: CTM): void {
    this._ctm = m;
    const d = this.pixelRatio;
    const H = this.viewHeightCSS * d;
    // User (x, y) -> logical CTM (u, v) -> device (u*dpr, H - v*dpr).
    this.ctx.setTransform(m.a * d, -m.b * d, m.c * d, -m.d * d, m.tx * d, H - m.ty * d);
  }
  private compose(m: CTM): void { this.syncCTM(multiplyCTM(this._ctm, m)); }
  private applyFill(): void {
    this.ctx.save();
    this.ctx.globalAlpha *= this.alpha;
    this.ctx.fillStyle = this.fillStyle;
    this.ctx.fill();
    this.ctx.restore();
  }
  private applyStroke(): void {
    this.ctx.save();
    this.ctx.globalAlpha *= this.alpha;
    this.ctx.strokeStyle = this.strokeStyle;
    this.ctx.stroke();
    this.ctx.restore();
  }
  saveGState(): void {
    this.innerStack.push({ ...this._ctm });
    this.ctx.save();
  }
  restoreGState(): void {
    this.ctx.restore();
    const prev = this.innerStack.pop();
    if (prev) this._ctm = prev;
  }
  beginPath(): void { this.ctx.beginPath(); }
  closePath(): void { this.ctx.closePath(); }
  move(x: number, y: number): void { this.ctx.moveTo(x, y); }
  addLine(x: number, y: number): void { this.ctx.lineTo(x, y); }
  addQuadCurve(x: number, y: number, cx: number, cy: number): void { this.ctx.quadraticCurveTo(cx, cy, x, y); }
  addCurve(x: number, y: number, c1x: number, c1y: number, c2x: number, c2y: number): void {
    this.ctx.bezierCurveTo(c1x, c1y, c2x, c2y, x, y);
  }
  addArc(cx: number, cy: number, r: number, sa: number, ea: number, cw: boolean): void {
    // Angles are in user space; Canvas anticlockwise=false sweeps increasing angle like CGContext clockwise=false.
    this.ctx.arc(cx, cy, r, sa, ea, !cw);
  }
  addPath(p: CatPath): void {
    for (const c of p.commands) {
      switch (c.kind) {
        case 'move': this.ctx.moveTo(c.x, c.y); break;
        case 'line': this.ctx.lineTo(c.x, c.y); break;
        case 'quad': this.ctx.quadraticCurveTo(c.cx, c.cy, c.x, c.y); break;
        case 'curve': this.ctx.bezierCurveTo(c.c1x, c.c1y, c.c2x, c.c2y, c.x, c.y); break;
        case 'arc': this.addArc(c.cx, c.cy, c.radius, c.startAngle, c.endAngle, c.clockwise); break;
        case 'close': this.ctx.closePath(); break;
      }
    }
  }
  clip(): void { this.ctx.clip(); }
  fillPath(): void { this.applyFill(); }
  strokePath(): void { this.applyStroke(); }
  drawPath(using: 'fillStroke' | 'fill' | 'stroke'): void {
    if (using === 'fillStroke') { this.applyFill(); this.applyStroke(); }
    else if (using === 'fill') this.applyFill();
    else this.applyStroke();
  }
  fillEllipse(x: number, y: number, w: number, h: number): void {
    this.ctx.beginPath();
    this.ctx.ellipse(x + w / 2, y + h / 2, Math.abs(w / 2), Math.abs(h / 2), 0, 0, Math.PI * 2);
    this.applyFill();
  }
  strokeEllipse(x: number, y: number, w: number, h: number): void {
    this.ctx.beginPath();
    this.ctx.ellipse(x + w / 2, y + h / 2, Math.abs(w / 2), Math.abs(h / 2), 0, 0, Math.PI * 2);
    this.applyStroke();
  }
  setFillColor(c: Color): void { this.fillStyle = colorToCSS(c); }
  setStrokeColor(c: Color): void { this.strokeStyle = colorToCSS(c); }
  setAlpha(a: number): void { this.alpha = a; }
  setLineWidth(w: number): void { this.ctx.lineWidth = w; }
  setLineCap(cap: 'butt' | 'round' | 'square'): void { this.ctx.lineCap = cap; }
  setLineJoin(join: 'miter' | 'round' | 'bevel'): void { this.ctx.lineJoin = join; }
  translateBy(x: number, y: number): void { this.compose({ a: 1, b: 0, c: 0, d: 1, tx: x, ty: y }); }
  scaleBy(x: number, y: number): void { this.compose({ a: x, b: 0, c: 0, d: y, tx: 0, ty: 0 }); }
  rotate(by: number): void {
    const c = Math.cos(by), s = Math.sin(by);
    this.compose({ a: c, b: s, c: -s, d: c, tx: 0, ty: 0 });
  }
}

export function rectCenter(r: Rect): Point { return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; }
