import { describe, it, expect } from 'vitest';
import { MemoryCtx2D } from '../src/core/ctx2d';
import { CatPose, clonePose } from '../src/core/pose';
import { CatRigSolver } from '../src/core/skeleton';
import { ALL_CLIPS, ALL_COATS, CatCoat, CatClip } from '../src/core/types';
import { CatAnimations } from '../src/core/animations';
import { drawCat, defaultRenderOptions, CatRenderer } from '../src/core/renderer';

const DRAW_OPS = new Set([
  'beginPath', 'move', 'addLine', 'addQuadCurve', 'addCurve', 'addArc',
  'addPath', 'closePath', 'fillPath', 'strokePath', 'drawPath', 'fillEllipse',
]);

function assertCleanRender(ctx: MemoryCtx2D, minDrawOps = 50): void {
  const saves = ctx.calls.filter((c) => c.op === 'saveGState').length;
  const restores = ctx.calls.filter((c) => c.op === 'restoreGState').length;
  expect(restores).toBe(saves);
  const stack = (ctx as unknown as { stack: unknown[] }).stack;
  expect(stack.length).toBe(0);

  const drawOps = ctx.calls.filter((c) => DRAW_OPS.has(c.op)).length;
  expect(drawOps).toBeGreaterThan(minDrawOps);

  for (const call of ctx.calls) {
    for (const arg of call.args) {
      if (typeof arg === 'number') {
        expect(Number.isFinite(arg), `Non-finite arg in ${call.op}`).toBe(true);
      }
    }
    const m = call.ctm;
    expect(Number.isFinite(m.a) && Number.isFinite(m.b) && Number.isFinite(m.c)
      && Number.isFinite(m.d) && Number.isFinite(m.tx) && Number.isFinite(m.ty)).toBe(true);
  }
}

describe('CatRenderer.drawCat', () => {
  const rect = { x: 0, y: 0, width: 260, height: 260 };

  it('exports defaultRenderOptions and CatRenderer namespace', () => {
    const opts = defaultRenderOptions();
    expect(opts).toEqual({
      coat: 'black',
      showBones: false,
      showShadow: true,
      showPlatform: false,
      platformActiveDirection: null,
      stickerOutlineScale: 1.0,
    });
    expect(defaultRenderOptions({ coat: 'dayu' }).coat).toBe('dayu');
    expect(CatRenderer.draw).toBe(drawCat);
    expect(CatRigSolver).toBeDefined();
  });

  it('renders all 6 coats across all 17 clips cleanly with balanced gstates and finite numbers', () => {
    for (const coat of ALL_COATS) {
      for (const clip of ALL_CLIPS) {
        for (const progress of [0.15, 0.55]) {
          const pose = CatAnimations.evaluate(clip as CatClip, progress, 0.2, progress * 2);
          const ctx = new MemoryCtx2D();
          drawCat(ctx, rect, pose, 0.3, 3, { coat: coat as CatCoat });
          expect(ctx.calls.length, `${coat}/${clip}`).toBeGreaterThan(50);
          assertCleanRender(ctx, 50);
        }
      }
    }
  }, 120_000);

  it('renders neutralStanding and rest poses without mutating input pose', () => {
    const base = CatPose.neutralStanding();
    const snapshot = clonePose(base);
    const ctx = new MemoryCtx2D();
    drawCat(ctx, rect, base, 0.3, 3, { coat: 'orange' });
    assertCleanRender(ctx, 50);
    expect(base).toEqual(snapshot);

    const ctx2 = new MemoryCtx2D();
    drawCat(ctx2, rect, CatPose.rest(), -0.8, 2, { coat: 'white' });
    assertCleanRender(ctx2, 50);
  });

  it('renders Dayu coat distinctly from black coat (folded ears and stripes)', () => {
    const pose = CatPose.neutralStanding();
    const ctxBlack = new MemoryCtx2D();
    drawCat(ctxBlack, rect, pose, 0.3, 3, { coat: 'black' });
    const ctxDayu = new MemoryCtx2D();
    drawCat(ctxDayu, rect, pose, 0.3, 3, { coat: 'dayu' });
    assertCleanRender(ctxDayu, 50);
    const sig = (ctx: MemoryCtx2D): string =>
      JSON.stringify(ctx.calls.filter((c) => c.op === 'move' || c.op === 'addLine').map((c) => c.args));
    expect(sig(ctxDayu)).not.toBe(sig(ctxBlack));
    expect(ctxDayu.calls.length).toBeGreaterThan(ctxBlack.calls.length);
  });

  it('handles showBones, showShadow=false, showPlatform, platformActiveDirection and stickerOutlineScale', () => {
    const pose = CatAnimations.evaluate('walk', 0.35, 0, 0);
    const ctx = new MemoryCtx2D();
    drawCat(ctx, rect, pose, 0.5, 3, {
      coat: 'gray',
      showBones: true,
      showShadow: false,
      showPlatform: true,
      platformActiveDirection: 3,
      stickerOutlineScale: 1.5,
    });
    assertCleanRender(ctx, 50);
    expect(ctx.calls.some((c) => c.op === 'fillEllipse')).toBe(true);
  });

  it('exercises rich facial expressions and FX layers (dizzy, happy, meow, spinner, stars, hearts, zzz, purr, impacts)', () => {
    const pose = CatPose.neutralStanding();
    pose.eyes.dizzy = 1;
    pose.eyes.happy = 0;
    pose.eyes.phase = 1.2;
    pose.mouth.open = 0.8;
    pose.spinner.alpha = 0.9;
    pose.spinner.phase = 0.3;
    pose.fx = {
      zzz: 0.8, hearts: 0.9, stars: 1.0, impactL: 0.8, impactR: 0.7,
      purr: 0.8, meow: 0.9, loud: 1, boil: 0.5, phase: 0.42,
    };
    for (const yaw of [0.0, 2.6]) {
      const ctx = new MemoryCtx2D();
      drawCat(ctx, rect, pose, yaw, 3, { coat: 'tuxedo' });
      assertCleanRender(ctx, 50);
    }

    const happy = CatPose.neutralStanding();
    happy.eyes.happy = 1;
    happy.eyes.open = 0.2;
    const ctxHappy = new MemoryCtx2D();
    drawCat(ctxHappy, rect, happy, 0, 3, { coat: 'orange' });
    assertCleanRender(ctxHappy, 50);
  });

  it('handles low scale (hi=false path, dirStep=2) and zero sticker outline', () => {
    const ctx = new MemoryCtx2D();
    drawCat(ctx, rect, CatPose.neutralStanding(), 0.3, 0.6, {
      coat: 'gray',
      stickerOutlineScale: 0,
    });
    assertCleanRender(ctx, 10);
  });
});
