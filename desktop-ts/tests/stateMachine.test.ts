import { describe, it, expect } from 'vitest';
import {
  ALL_CLIPS,
  CURSOR_FOLLOW_DISPLAY_NAME,
  CGRect,
  rect,
  type CatClip,
  type CatSoundCue,
  type Point,
  type Rect,
} from '../src/core/types';
import { CatProjection } from '../src/core/skeleton';
import { poseExpression } from '../src/core/pose';
import {
  CatStateMachine,
  defaultPetArea,
} from '../src/core/stateMachine';

/** Deterministic mulberry32 PRNG so pet-mode random walks are reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function findNonFiniteInPose(value: unknown, path = 'pose'): string | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? null : path;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const bad = findNonFiniteInPose(v, `${path}.${k}`);
      if (bad) return bad;
    }
  }
  return null;
}

const VALID_CUE_TYPES = new Set(['meow', 'purr', 'pawTap', 'spinDizzy', 'rollWhoosh', 'wakeStretch']);
function cuesAreValid(cues: CatSoundCue[]): boolean {
  return cues.every((cue) => {
    if (!VALID_CUE_TYPES.has(cue.type)) return false;
    if (cue.type === 'meow' && !Number.isFinite(cue.pitch)) return false;
    if (cue.type === 'pawTap' && !Number.isFinite(cue.intensity)) return false;
    return true;
  });
}

// MARK: - Ported PetModeTests.swift

const petArea = rect(200, 180, 480, 340);

function makePetMachine(seed = 12345): CatStateMachine {
  const sm = new CatStateMachine({
    initialPosition: { x: CGRect.midX(petArea), y: CGRect.midY(petArea) },
    config: { reactToVolume: true, reactToShake: true, reactToScroll: true, idleSleepEnabled: true },
    followMode: 'pet',
    pixelsPerUnit: 46.0,
    rng: mulberry32(seed),
  });
  sm.petArea = petArea;
  return sm;
}

function assertInsideArea(position: Point, label: string): void {
  const bounds = CGRect.insetBy(petArea, 8.0, 8.0);
  expect(CGRect.contains(bounds, position), `${label}: cat escaped area at ${JSON.stringify(position)}`).toBe(true);
}

describe('PetModeTests (ported)', () => {
  it('pet mode never leaves area even when cursor roams far away', () => {
    const sm = makePetMachine();
    let minX = Infinity;
    let maxX = -Infinity;

    for (let frame = 0; frame < 10800; frame++) {
      const t = frame / 60.0;
      const fakePointer = {
        x: CGRect.midX(petArea) + 900.0 * Math.cos(t * 2.7),
        y: CGRect.midY(petArea) + 700.0 * Math.sin(t * 1.9),
      };
      sm.updatePointer(fakePointer, 'pet', 46.0);
      const snap = sm.tick(1.0 / 60.0);
      assertInsideArea(snap.position, `frame ${frame}`);
      minX = Math.min(minX, snap.position.x);
      maxX = Math.max(maxX, snap.position.x);
    }
    expect(maxX - minX).toBeGreaterThan(60.0);
  });

  it('pet mode cycles through walks rests and actions', () => {
    const sm = makePetMachine(42);
    const seen = new Set<CatClip>();
    for (let i = 0; i < 14400; i++) {
      sm.updatePointer({ x: CGRect.midX(petArea), y: CGRect.midY(petArea) }, 'pet', 46.0);
      const snap = sm.tick(1.0 / 60.0);
      assertInsideArea(snap.position, 'clip cycle');
      seen.add(snap.clip);
    }
    expect(seen.has('walk'), 'Cat should walk inside the area').toBe(true);
    expect(seen.size, `Cat should do several different activities, saw: ${[...seen].join(',')}`).toBeGreaterThanOrEqual(4);
    const activeActions: CatClip[] = ['sit', 'sleep', 'meow', 'stretch', 'leftPaw', 'rightPaw', 'purrAndTurn'];
    expect(activeActions.some((c) => seen.has(c))).toBe(true);
  });

  it('pet mode ignores mouse clicks drags and scroll', () => {
    const sm = makePetMachine();
    for (let i = 0; i < 600; i++) {
      const farPoint = { x: CGRect.maxX(petArea) + 800, y: CGRect.maxY(petArea) + 500 };
      sm.updatePointer(farPoint, 'pet', 46.0);
      sm.handleLeftClick(farPoint);
      sm.handleLeftDrag(farPoint);
      sm.handleLeftUp();
      sm.handleRightClick();
      sm.handleMiddleClick();
      sm.handleScroll(0, -240, false);
      const snap = sm.tick(1.0 / 60.0);
      assertInsideArea(snap.position, 'ignored inputs');
      expect(snap.clip).not.toBe('drag');
      expect(snap.clip).not.toBe('roll');
    }
  });

  it('pet mode runs paw pose and motion sequences inside tiny area', () => {
    const tinyArea = rect(500, 500, 150, 150);
    const sm = makePetMachine(7);
    sm.petArea = tinyArea;
    for (let frame = 0; frame < 3600; frame++) {
      sm.updatePointer({ x: 0, y: 0 }, 'pet', 46.0);
      const snap = sm.tick(1.0 / 60.0);
      expect(CGRect.contains(CGRect.insetBy(tinyArea, 4, 4), snap.position), `escaped tiny area at frame ${frame}`).toBe(true);
    }
  });

  it('pet mode recovers after manual quick action', () => {
    const sm = makePetMachine();
    sm.triggerManualClip('meow');
    for (let i = 0; i < 900; i++) {
      sm.updatePointer({ x: 0, y: 0 }, 'pet', 46.0);
      const snap = sm.tick(1.0 / 60.0);
      assertInsideArea(snap.position, 'after manual meow');
    }
    expect(sm.currentClip).not.toBe('meow');
  });

  it('default pet area fits visible frame and pet follow mode display name matches', () => {
    const vf = rect(0, 0, 1440, 860);
    const def = defaultPetArea(vf);
    expect(CGRect.contains(vf, { x: def.x, y: def.y })).toBe(true);
    expect(CGRect.contains(vf, { x: def.x + def.width, y: def.y + def.height })).toBe(true);
    expect(def).toEqual({ x: 480, y: 120, width: 480, height: 340 });
    expect(CURSOR_FOLLOW_DISPLAY_NAME.pet).toBe('Desktop pet');
  });
});

// MARK: - Additional Pet Mode & Invariant Tests

describe('PetMode extra invariants', () => {
  it('10 simulated minutes at 30 Hz stay inside petArea with valid pose and sound cues', () => {
    const area = rect(100, 150, 520, 380);
    const sm = new CatStateMachine({
      initialPosition: { x: CGRect.midX(area), y: CGRect.midY(area) },
      followMode: 'pet',
      pixelsPerUnit: 40,
      rng: mulberry32(987654321),
    });
    sm.petArea = area;
    const dt = 1 / 30;
    for (let i = 0; i < 10 * 60 * 30; i++) {
      if (i % 50 === 0) {
        sm.updatePointer({ x: (i * 37) % 3000 - 1500, y: (i * 91) % 2000 - 1000 }, 'pet', 40);
      }
      if (i === 3000) sm.triggerManualClip('spinAndFall');
      if (i === 6000) sm.triggerManualClip('roll');
      const snap = sm.tick(dt);
      expect(CGRect.contains(area, snap.position)).toBe(true);
      expect(CGRect.contains(CGRect.insetBy(area, 26, 26), snap.position)).toBe(true);
      expect(Number.isFinite(snap.yaw)).toBe(true);
      expect(Number.isFinite(snap.progress)).toBe(true);
      expect(ALL_CLIPS).toContain(snap.clip);
      expect(findNonFiniteInPose(snap.pose)).toBeNull();
      expect(cuesAreValid(snap.soundCues)).toBe(true);
    }
  }, 30000);

  it('petArea = null and pointer follow mode cleanly return to pointer following', () => {
    const sm = makePetMachine(77);
    for (let i = 0; i < 300; i++) sm.tick(1 / 60);

    sm.petArea = null;
    const target = { x: 1200, y: 700 };
    for (let i = 0; i < 300; i++) {
      sm.updatePointer(target, 'onPointer', 34);
      sm.tick(1 / 60);
    }
    const center = CatStateMachine.computeAlignedBodyCenter(target, 'idle', sm.yaw, 'onPointer', 34);
    expect(Math.hypot(sm.position.x - center.x, sm.position.y - center.y)).toBeLessThan(30);

    // Clicks work again once pet mode is off
    sm.handleLeftClick({ ...target });
    expect(sm.tick(1 / 60).clip).toBe('leftPaw');

    // Setting petArea back with followMode 'pet' resets pet state and enters pet autonomy
    sm.petArea = rect(200, 200, 300, 300);
    sm.updatePointer(target, 'pet', 34);
    const snap = sm.tick(1 / 60);
    expect(snap.clip).not.toBe('drag');
    expect(CGRect.contains(sm.petArea!, snap.position)).toBe(true);
  });

  it('triggerManualClip triggers all 17 clips and emits valid poses', () => {
    expect(ALL_CLIPS.length).toBe(17);
    for (const clip of ALL_CLIPS) {
      const sm = new CatStateMachine({ initialPosition: { x: 400, y: 300 }, rng: mulberry32(1) });
      sm.tick(1 / 60);
      sm.triggerManualClip(clip);
      expect(sm.currentClip).toBe(clip);
      const snap = sm.tick(1 / 60);
      // Stationary walk/run/sit/loading re-arbitrate to idle on tick in Swift; all others stick.
      if (!['idle', 'walk', 'run', 'sit', 'loading'].includes(clip)) {
        expect(snap.clip).toBe(clip);
      } else {
        expect(ALL_CLIPS).toContain(snap.clip);
      }
      expect(Number.isFinite(snap.progress)).toBe(true);
      expect(findNonFiniteInPose(snap.pose)).toBeNull();
      expect(cuesAreValid(snap.soundCues)).toBe(true);
    }
  });

  it('triggerManualClip emits expected sound cues', () => {
    const cases: [CatClip, CatSoundCue['type']][] = [
      ['meow', 'meow'],
      ['purrAndTurn', 'purr'],
      ['spinAndFall', 'spinDizzy'],
      ['leftPaw', 'pawTap'],
      ['rightPaw', 'pawTap'],
      ['bothPaws', 'pawTap'],
      ['stretch', 'wakeStretch'],
      ['roll', 'rollWhoosh'],
    ];
    for (const [clip, type] of cases) {
      const sm = new CatStateMachine();
      sm.triggerManualClip(clip);
      const snap = sm.tick(1 / 60);
      expect(snap.soundCues.some((c) => c.type === type)).toBe(true);
    }
  });

  it('snapshots have independent pose and position objects', () => {
    const sm = new CatStateMachine({ initialPosition: { x: 100, y: 100 } });
    const s1 = sm.tick(1 / 60);
    const rootY = s1.pose.root.y;
    const legX = s1.pose.legFL.x;
    s1.pose.root.y = 99999;
    s1.pose.legFL.x = -8888;
    s1.pose.eyes.open = -5;
    s1.position.x = -123456;

    const s2 = sm.tick(1 / 60);
    expect(s2.pose.root.y).not.toBe(99999);
    expect(Math.abs(s2.pose.root.y - rootY)).toBeLessThan(5);
    expect(Math.abs(s2.pose.legFL.x - legX)).toBeLessThan(5);
    expect(s2.pose.eyes.open).toBeGreaterThanOrEqual(0);
    expect(s2.position.x).not.toBe(-123456);

    s1.pose.head.yaw = 12345;
    expect(s2.pose.head.yaw).not.toBe(12345);
  });
});

// MARK: - Ported CatCursorCoreTests.swift (state machine behaviors)

describe('CatCursorCoreTests (ported state machine behaviors)', () => {
  it('shortestAngleDelta wraps correctly', () => {
    expect(CatStateMachine.shortestAngleDelta(Math.PI - 0.1, -Math.PI + 0.1)).toBeCloseTo(0.2, 6);
    expect(CatStateMachine.shortestAngleDelta(-Math.PI + 0.1, Math.PI - 0.1)).toBeCloseTo(-0.2, 6);
  });

  it('walk and run transitions with hysteresis', () => {
    const sm = new CatStateMachine({ initialPosition: { x: 100, y: 100 } });
    let lastClip: CatClip = 'idle';
    for (let i = 1; i <= 18; i++) {
      sm.updatePointerTarget({ x: 100 + i * 2.5, y: 100 });
      lastClip = sm.tick(1 / 60).clip;
    }
    expect(lastClip).toBe('walk');

    for (let i = 1; i <= 14; i++) {
      sm.updatePointerTarget({ x: 145 + i * 12.0, y: 100 });
      lastClip = sm.tick(1 / 60).clip;
    }
    expect(lastClip).toBe('run');
  });

  it('left drag activates drag clip and releases cleanly', () => {
    const sm = new CatStateMachine({ initialPosition: { x: 200, y: 200 } });
    sm.handleLeftClick({ x: 200, y: 200 });
    expect(sm.tick(1 / 60).clip).toBe('leftPaw');

    sm.handleLeftDrag({ x: 180, y: 200 });
    const dragSnap = sm.tick(1 / 60);
    expect(dragSnap.clip).toBe('drag');
    expect(sm.isDragging).toBe(true);

    sm.handleLeftUp();
    const afterUp = sm.tick(1 / 60);
    expect(sm.isDragging).toBe(false);
    expect(afterUp.clip).not.toBe('drag');
  });

  it('paw hotspot aligns exactly with pointer across all directions', () => {
    const pointer = { x: 500, y: 400 };
    const ppu = 34.0;
    for (let deg = -180; deg <= 135; deg += 45) {
      const yaw = (deg * Math.PI) / 180.0;
      for (const clip of ['leftPaw', 'rightPaw', 'bothPaws', 'drag'] as CatClip[]) {
        const bodyCenter = CatStateMachine.computeAlignedBodyCenter(pointer, clip, yaw, 'onPointer', ppu);
        const pawOffset = CatProjection.screenOffsetFromCenter(CatProjection.pawContactAnchor(clip), yaw, ppu);
        expect(bodyCenter.x + pawOffset.x).toBeCloseTo(pointer.x, 2);
        expect(bodyCenter.y + pawOffset.y).toBeCloseTo(pointer.y, 2);
      }
    }
  });

  it('clicks emit swats and sound cues', () => {
    const sm = new CatStateMachine();
    sm.handleLeftClick();
    const left = sm.tick(1 / 60);
    expect(left.clip).toBe('leftPaw');
    expect(left.soundCues.some((c) => c.type === 'pawTap')).toBe(true);

    sm.handleRightClick();
    expect(sm.tick(1 / 60).clip).toBe('rightPaw');

    sm.handleMiddleClick();
    expect(sm.tick(1 / 60).clip).toBe('bothPaws');
  });

  it('volume change triggers meow with pitch scaling and respects muted', () => {
    const sm = new CatStateMachine();
    sm.handleVolumeChange(0.9, false);
    const snap = sm.tick(1 / 60);
    expect(snap.clip).toBe('meow');
    const cue = snap.soundCues[0];
    expect(cue.type).toBe('meow');
    if (cue.type === 'meow') expect(cue.pitch).toBeGreaterThan(1.15);

    const mutedSm = new CatStateMachine();
    mutedSm.handleVolumeChange(0.5, true);
    const mutedCue = mutedSm.tick(1 / 60).soundCues[0];
    expect(mutedCue).toEqual({ type: 'meow', pitch: 0.76 });
  });

  it('bidirectional scroll drives 3D roll and settles upright', () => {
    const sm = new CatStateMachine();
    sm.handleScroll(0, 4.0, false, false);
    const upSnap = sm.tick(1 / 60);
    expect(upSnap.clip).toBe('roll');
    expect(sm.rollAngularVelocity).toBeGreaterThan(0);
    expect(upSnap.soundCues.some((c) => c.type === 'rollWhoosh')).toBe(true);

    const smTrackpad = new CatStateMachine();
    smTrackpad.handleScroll(0, 20.0, true, false);
    expect(smTrackpad.rollAngle).toBeGreaterThan(0.8);

    smTrackpad.handleScroll(0, -40.0, true, false);
    expect(smTrackpad.rollAngle).toBeLessThan(0.0);

    for (let i = 0; i < 180; i++) sm.tick(1 / 60);
    expect(sm.currentClip).not.toBe('roll');
  });

  it('gentle shake triggers purr and hard shake triggers spin and fall', () => {
    const gentle = new CatStateMachine({ initialPosition: { x: 300, y: 300 } });
    let triggeredPurr = false;
    for (let step = 0; step < 24; step++) {
      const offset = Math.floor(step / 4) % 2 === 0 ? 32 : -32;
      gentle.updatePointerTarget({ x: 300 + offset, y: 300 });
      if (gentle.tick(1 / 60).clip === 'purrAndTurn') {
        triggeredPurr = true;
        break;
      }
    }
    expect(triggeredPurr).toBe(true);

    const hard = new CatStateMachine({ initialPosition: { x: 300, y: 300 } });
    let triggeredSpin = false;
    for (let step = 0; step < 24; step++) {
      const offset = Math.floor(step / 2) % 2 === 0 ? 140 : -140;
      hard.updatePointerTarget({ x: 300 + offset, y: 300 });
      if (hard.tick(1 / 60).clip === 'spinAndFall') {
        triggeredSpin = true;
        break;
      }
    }
    expect(triggeredSpin).toBe(true);
  });

  it('idle progression goes through sit, drowsy, lieDown, sleep deadzone, gentle wake stretch, and chase abort', () => {
    const sm = new CatStateMachine({ initialPosition: { x: 200, y: 200 } });
    const seen = new Set<CatClip>();
    let sawDrowsySit = false;

    for (let i = 0; i < 7 * 30; i++) {
      const snap = sm.tick(1 / 30);
      seen.add(snap.clip);
      if (snap.clip === 'sit' && poseExpression(snap.pose) === 'sleepy') {
        sawDrowsySit = true;
      }
    }
    expect(seen.has('sit')).toBe(true);
    expect(sawDrowsySit).toBe(true);
    expect(seen.has('lieDown')).toBe(true);
    expect(seen.has('sleep')).toBe(true);
    expect(sm.currentClip).toBe('sleep');

    sm.updatePointerTarget({ x: 205, y: 200 });
    for (let i = 0; i < 15; i++) sm.tick(1 / 60);
    expect(sm.currentClip).toBe('sleep');

    sm.updatePointerTarget({ x: 216, y: 200 });
    const wakeSnap = sm.tick(1 / 60);
    expect(wakeSnap.clip).toBe('wakeUp');
    expect(wakeSnap.soundCues.some((c) => c.type === 'wakeStretch')).toBe(true);

    for (let i = 0; i < 50; i++) sm.tick(1 / 60);
    expect(sm.currentClip).toBe('wakeUp');

    sm.updatePointerTarget({ x: 340, y: 200 });
    const chaseSnap = sm.tick(1 / 60);
    expect(chaseSnap.clip === 'walk' || chaseSnap.clip === 'run').toBe(true);
  });

  it('sit to lieDown to sleep never stands up or twitches', async () => {
    const { CatAnimations } = await import('../src/core/animations');
    const sm = new CatStateMachine({ initialPosition: { x: 200, y: 200 }, pixelsPerUnit: 46.0 });
    const dt = 1 / 60;

    let prevPose: ReturnType<typeof sm.tick>['pose'] | null = null;
    let enteredSettledSit = false;
    let sawLieDown = false;
    let sawSleep = false;
    let firstLieDownProgress = -1;
    let maxPelvisY = -Infinity;
    let minBackLegZ = Infinity;
    let maxTailLift = -Infinity;
    let maxPelvisStep = 0;
    let maxChestStep = 0;
    let maxHeadPitchStep = 0;
    let prevLieDownEyeOpen: number | null = null;
    let maxLieDownEyeOpen = 0;

    for (let i = 0; i < 6 * 60 + 30; i++) {
      const snap = sm.tick(dt);
      const p = snap.pose;
      if (snap.clip === 'sit' && sm.idleDuration >= 2.0) enteredSettledSit = true;
      if (enteredSettledSit) {
        if (snap.clip === 'lieDown') {
          if (!sawLieDown) {
            sawLieDown = true;
            firstLieDownProgress = snap.progress;
          }
          maxLieDownEyeOpen = Math.max(maxLieDownEyeOpen, p.eyes.open);
          if (prevLieDownEyeOpen !== null) {
            expect(p.eyes.open).toBeLessThanOrEqual(prevLieDownEyeOpen + 1e-4);
          }
          prevLieDownEyeOpen = p.eyes.open;
        }
        if (snap.clip === 'sleep') sawSleep = true;

        maxPelvisY = Math.max(maxPelvisY, p.pelvis.y);
        minBackLegZ = Math.min(minBackLegZ, p.legBL.z, p.legBR.z);
        maxTailLift = Math.max(maxTailLift, p.tail.lift);

        if (prevPose) {
          maxPelvisStep = Math.max(maxPelvisStep, Math.hypot(p.pelvis.y - prevPose.pelvis.y, p.pelvis.z - prevPose.pelvis.z));
          maxChestStep = Math.max(maxChestStep, Math.hypot(p.chest.y - prevPose.chest.y, p.chest.z - prevPose.chest.z));
          maxHeadPitchStep = Math.max(maxHeadPitchStep, Math.abs(p.head.pitch - prevPose.head.pitch));
        }
      }
      prevPose = p;
    }

    expect(sawLieDown).toBe(true);
    expect(sawSleep).toBe(true);
    expect(Math.abs(firstLieDownProgress - CatAnimations.lieDownSeatedProgress)).toBeLessThan(0.02);
    expect(maxPelvisY).toBeLessThan(16.0);
    expect(minBackLegZ).toBeGreaterThan(-12.0);
    expect(maxTailLift).toBeLessThan(0.09);
    expect(maxLieDownEyeOpen).toBeLessThanOrEqual(0.43);
    expect(maxPelvisStep).toBeLessThan(1.5);
    expect(maxChestStep).toBeLessThan(2.2);
    expect(maxHeadPitchStep).toBeLessThan(1.5 * (Math.PI / 180));
  });

  it('manual lieDown preserves full sequence from standing and skips stand-up from sitting', async () => {
    const { CatAnimations } = await import('../src/core/animations');
    const dt = 1 / 60;

    const fromStand = new CatStateMachine({ initialPosition: { x: 200, y: 200 } });
    fromStand.tick(dt);
    expect(fromStand.currentClip).toBe('idle');
    fromStand.triggerManualClip('lieDown');
    const standSnap = fromStand.tick(dt);
    expect(standSnap.clip).toBe('lieDown');
    expect(standSnap.progress).toBeLessThan(0.05);

    const fromSit = new CatStateMachine({ initialPosition: { x: 200, y: 200 } });
    for (let i = 0; i < 120; i++) fromSit.tick(dt);
    expect(fromSit.currentClip).toBe('sit');
    fromSit.triggerManualClip('lieDown');
    const firstSitLieSnap = fromSit.tick(dt);
    expect(firstSitLieSnap.clip).toBe('lieDown');
    expect(Math.abs(firstSitLieSnap.progress - CatAnimations.lieDownSeatedProgress)).toBeLessThan(0.02);

    let maxPelvisY = firstSitLieSnap.pose.pelvis.y;
    for (let i = 0; i < 100; i++) {
      maxPelvisY = Math.max(maxPelvisY, fromSit.tick(dt).pose.pelvis.y);
    }
    expect(maxPelvisY).toBeLessThan(16.0);
    expect(fromSit.currentClip).toBe('sleep');
  });

  it('all four approach directions settle to identical canonical perch', () => {
    const stopPoint = { x: 500, y: 400 };
    const starts = [
      { x: 320, y: 400 },
      { x: 680, y: 400 },
      { x: 500, y: 580 },
      { x: 500, y: 220 },
    ];

    const settledPositions: Point[] = [];
    const settledYaws: number[] = [];

    for (const start of starts) {
      const sm = new CatStateMachine({ initialPosition: start });
      for (let i = 1; i <= 18; i++) {
        const t = i / 18.0;
        sm.updatePointerTarget({ x: start.x + (stopPoint.x - start.x) * t, y: start.y + (stopPoint.y - start.y) * t });
        sm.tick(1 / 60);
      }
      for (let i = 0; i < 120; i++) sm.tick(1 / 60);
      expect(sm.isSettledAtCanonicalPerch).toBe(true);
      settledPositions.push(sm.position);
      settledYaws.push(sm.yaw);
    }

    const expectedPerch = new CatStateMachine({ initialPosition: stopPoint }).canonicalPerchCenter(stopPoint);
    for (let i = 0; i < starts.length; i++) {
      expect(Math.abs(settledPositions[i].x - expectedPerch.x)).toBeLessThan(2.5);
      expect(Math.abs(settledPositions[i].y - expectedPerch.y)).toBeLessThan(2.5);
      expect(Math.abs(CatStateMachine.shortestAngleDelta(settledYaws[i], CatStateMachine.canonicalRestYaw))).toBeLessThan(0.12);
    }
  });

  it('motion to still walks step by step around dot without teleporting', () => {
    const stopPoint = { x: 500, y: 400 };
    const startPoint = { x: 320, y: 400 };
    const sm = new CatStateMachine({ initialPosition: startPoint, pixelsPerUnit: 46.0 });
    const dt = 1 / 60;

    for (let i = 1; i <= 18; i++) {
      const t = i / 18.0;
      sm.updatePointer({ x: startPoint.x + (stopPoint.x - startPoint.x) * t, y: stopPoint.y }, 'onPointer', 46.0);
      sm.tick(dt);
    }
    for (let i = 0; i < 20; i++) sm.tick(dt);

    let prevPos = sm.position;
    let maxFrameJump = 0;
    let pawLiftFrames = 0;
    let sawOrbitWalk = false;
    let sawSitAfterSettle = false;
    let stepTransitions = 0;
    let prevAnyPawLifted = false;

    for (let i = 0; i < 156; i++) {
      const snap = sm.tick(dt);
      maxFrameJump = Math.max(maxFrameJump, Math.hypot(snap.position.x - prevPos.x, snap.position.y - prevPos.y));
      prevPos = snap.position;

      const anyPawLifted = snap.pose.legFL.y > 1.5 || snap.pose.legFR.y > 1.5 || snap.pose.legBL.y > 1.5 || snap.pose.legBR.y > 1.5;
      if (snap.clip === 'walk' && !sm.isSettledAtCanonicalPerch) {
        sawOrbitWalk = true;
        if (anyPawLifted) pawLiftFrames += 1;
        if (anyPawLifted && !prevAnyPawLifted) stepTransitions += 1;
      }
      prevAnyPawLifted = anyPawLifted;
      if (sm.isSettledAtCanonicalPerch && snap.clip === 'sit') sawSitAfterSettle = true;
    }

    expect(sawOrbitWalk).toBe(true);
    expect(maxFrameJump).toBeLessThan(4.0);
    expect(pawLiftFrames).toBeGreaterThanOrEqual(15);
    expect(stepTransitions).toBeGreaterThanOrEqual(2);
    expect(sm.isSettledAtCanonicalPerch).toBe(true);
    expect(sawSitAfterSettle).toBe(true);
  });

  it('left-right teasing locks planted head tracking and pounces on stop', () => {
    const sm = new CatStateMachine({ initialPosition: { x: 400, y: 300 } });
    let enteredTracking = false;
    let plantedPos: Point | null = null;
    let minHeadYaw = Infinity;
    let maxHeadYaw = -Infinity;

    const dt = 1 / 60;
    for (let i = 1; i <= 90; i++) {
      const t = i * dt;
      const x = 400.0 + Math.sin((t * Math.PI * 2.0 * 2.2)) * 110.0;
      sm.updatePointerTarget({ x, y: 300 });
      const snap = sm.tick(dt);
      if (sm.isFascinatedTracking) {
        if (!enteredTracking) {
          enteredTracking = true;
          plantedPos = { ...sm.position };
        } else if (plantedPos) {
          const drift = Math.hypot(sm.position.x - plantedPos.x, sm.position.y - plantedPos.y);
          expect(drift).toBeLessThan(6.0);
        }
        minHeadYaw = Math.min(minHeadYaw, snap.pose.head.yaw);
        maxHeadYaw = Math.max(maxHeadYaw, snap.pose.head.yaw);
      }
    }
    expect(enteredTracking).toBe(true);
    expect(maxHeadYaw - minHeadYaw).toBeGreaterThan(0.7);

    sm.updatePointerTarget({ x: 510, y: 300 });
    let triggeredPounce = false;
    for (let i = 0; i < 20; i++) {
      const snap = sm.tick(dt);
      if (sm.isPouncing || snap.clip === 'run') {
        triggeredPounce = true;
        break;
      }
    }
    expect(triggeredPounce).toBe(true);
  });

  it('far away click dashes to dot before slapping', () => {
    const sm = new CatStateMachine({ initialPosition: { x: 200, y: 200 } });
    sm.handleLeftClick({ x: 420, y: 200 });
    expect(sm.tick(1 / 60).clip).toBe('run');

    let slappedNearDot = false;
    for (let i = 0; i < 30; i++) {
      const snap = sm.tick(1 / 60);
      if (snap.clip === 'leftPaw') {
        expect(Math.hypot(sm.position.x - 420.0, sm.position.y - 200.0)).toBeLessThan(45.0);
        slappedNearDot = true;
        break;
      }
    }
    expect(slappedNearDot).toBe(true);
  });
});
