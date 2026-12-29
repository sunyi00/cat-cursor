import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ALL_CLIPS, CatClip } from '../src/core/types';
import { CatPose, Vec3 } from '../src/core/pose';
import { evaluate as evaluateAnim, evaluateRoll } from '../src/core/animations';
import { CatRigSolver, CatProjection, SolvedCatRig } from '../src/core/skeleton';

interface PoseEntry { key: string; values: Record<string, number> }
interface ProjEntry { key: string; x: number; y: number; depth: number; scale: number }
interface Fixture {
  poses: PoseEntry[];
  rigs: PoseEntry[];
  projections: ProjEntry[];
}

const fixture: Fixture = JSON.parse(
  readFileSync(resolve(__dirname, 'fixtures/reference-parity.json'), 'utf8'),
);

function getPath(obj: unknown, path: string): number {
  const parts = path.split('.');
  let cur: unknown = obj;
  for (const p of parts) {
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur as number;
}

const yaws = [-0.7853981633974483, 0.0, 0.73, 2.4];
const ambients = [0.0, 3.7];
const progresses = [0.0, 0.07, 0.21, 0.37, 0.5, 0.68, 0.85, 1.0];

function tsPoseForKey(key: string): CatPose {
  const [name, ...rest] = key.split('|');
  if (name === 'rollSpecial') {
    const idx = Number(rest[0]);
    const degs = [0.0, 35.0, 120.0, -240.0, 720.0];
    return evaluateRoll((degs[idx] * Math.PI) / 180, idx * 0.2, idx * 0.05);
  }
  const clip = name as CatClip;
  const yi = Number(rest[0].slice(1));
  const ai = Number(rest[1].slice(1));
  const pi = Number(rest[2].slice(1));
  return evaluateAnim(clip, progresses[pi], yaws[yi], ambients[ai]);
}

function closeEnough(actual: number, expected: number): boolean {
  const diff = Math.abs(actual - expected);
  const scale = Math.max(1, Math.abs(expected));
  return diff <= 1e-8 * scale;
}

describe('Swift reference parity', () => {
  it('matches all CatAnimations poses within 1e-8', () => {
    expect(fixture.poses.length).toBeGreaterThan(1000);
    let mismatches = 0;
    let firstFailure = '';
    for (const entry of fixture.poses) {
      const ts = tsPoseForKey(entry.key);
      for (const [field, expected] of Object.entries(entry.values)) {
        const actual = getPath(ts, field);
        if (!closeEnough(actual, expected)) {
          mismatches++;
          if (!firstFailure) firstFailure = `${entry.key} ${field}: ts=${actual} swift=${expected}`;
        }
      }
    }
    expect(mismatches, firstFailure).toBe(0);
  });

  it('matches all CatRigSolver solutions within 1e-8', () => {
    let mismatches = 0;
    let firstFailure = '';
    for (const entry of fixture.rigs) {
      const pose = tsPoseForKey(entry.key);
      const rig = CatRigSolver.solve(pose) as unknown as Record<string, unknown>;
      // Also verify headPoint method and frame fields via lookup below.
      for (const [field, expected] of Object.entries(entry.values)) {
        let actual: number;
        if (field.startsWith('headPoint.')) {
          const parts = field.split('.');
          const hpCoords = [[0, 0, 0], [3, -2, 5], [-4, 6, -3]][Number(parts[1])];
          const hp = (rig as unknown as SolvedCatRig).headPoint(hpCoords[0], hpCoords[1], hpCoords[2]);
          actual = getPath(hp, parts[2]);
        } else if (field.startsWith('earSlice.')) {
          const slice = CatRigSolver.earSlice(1, pose.earL, 8.0) as unknown as Record<string, number>;
          actual = slice[field.slice('earSlice.'.length)];
        } else if (field.startsWith('tailRadius.')) {
          actual = SolvedCatRig.tailRadius(Number(field.slice('tailRadius.'.length)));
        } else if (field === 'frame.kx') {
          actual = (rig.frame as { kx: number }).kx;
        } else if (field === 'frame.sq') {
          actual = (rig.frame as { sq: number }).sq;
        } else if (field === 'frame.lift') {
          actual = (rig.frame as { lift: number }).lift;
        } else {
          actual = getPath(rig, field);
        }
        if (typeof actual !== 'number' || !closeEnough(actual, expected)) {
          mismatches++;
          if (!firstFailure) firstFailure = `${entry.key} ${field}: ts=${actual} swift=${expected}`;
        }
      }
    }
    expect(mismatches, firstFailure).toBe(0);
  });

  it('matches CatProjection math within 1e-9', () => {
    const cfgs: Array<[number, number, number, number, number, number, Vec3]> = [
      [0, 0, 120, 0.3, 0, 0, new Vec3(0, 0, 0)],
      [130, 260, 78.5, -0.785, 0.2, -0.15, new Vec3(1, -2, 3)],
    ];
    const locals = [new Vec3(0, 0, 0), new Vec3(10, 20, -15), new Vec3(-25, 5, 41.8), new Vec3(40, 50, 12)];
    for (const entry of fixture.projections) {
      if (entry.key.startsWith('off')) {
        const ci = Number(entry.key.slice(3));
        const cfg = cfgs[ci];
        const off = CatProjection.screenOffsetFromCenter(
          new Vec3(0, 0, 41.8), cfg[3], cfg[2], cfg[4], cfg[5], cfg[6],
        );
        expect(off.x).toBeCloseTo(entry.x, 8);
        expect(off.y).toBeCloseTo(entry.y, 8);
      } else {
        const ci = Number(entry.key.slice(1, entry.key.indexOf('p')));
        const pi = Number(entry.key.slice(entry.key.indexOf('p') + 1));
        const cfg = cfgs[ci];
        const proj = new CatProjection(
          { x: cfg[0], y: cfg[1] }, cfg[2], cfg[3], cfg[4], cfg[5], cfg[6],
        );
        const pp = proj.project(locals[pi]);
        expect(pp.point.x).toBeCloseTo(entry.x, 8);
        expect(pp.point.y).toBeCloseTo(entry.y, 8);
        expect(pp.depth).toBeCloseTo(entry.depth, 8);
        expect(pp.scale).toBeCloseTo(entry.scale, 8);
      }
    }
    expect(ALL_CLIPS.length).toBe(17);
  });
});
