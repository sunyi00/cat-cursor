import {
  CAT_CLIP_META,
  CURSOR_FOLLOW_DISPLAY_NAME,
  CGRect,
  clamp,
  followOffsetPoints,
  type CatClip,
  type CatSoundCue,
  type CursorFollowMode,
  type Point,
  type Rect,
} from './types';
import { CatPose, clonePose, type LegTarget, type CatPose as CatPoseType } from './pose';
import { CatRigSpec, CatProjection } from './skeleton';
import { CatAnimations } from './animations';

export interface CatBehaviorConfigInit {
  reactToVolume?: boolean;
  reactToShake?: boolean;
  reactToScroll?: boolean;
  idleSleepEnabled?: boolean;
}

/** Configuration knobs passed into `CatStateMachine` from `AppSettings`. */
export class CatBehaviorConfig {
  reactToVolume: boolean;
  reactToShake: boolean;
  reactToScroll: boolean;
  idleSleepEnabled: boolean;

  constructor(init: CatBehaviorConfigInit = {}) {
    this.reactToVolume = init.reactToVolume ?? true;
    this.reactToShake = init.reactToShake ?? true;
    this.reactToScroll = init.reactToScroll ?? true;
    this.idleSleepEnabled = init.idleSleepEnabled ?? true;
  }
}

/** Output snapshot produced each tick for the renderer and overlay window. */
export interface CatFrameSnapshot {
  position: Point;
  yaw: number;
  clip: CatClip;
  progress: number;
  pose: CatPoseType;
  soundCues: CatSoundCue[];
}

export type PetStage =
  | { kind: 'wandering'; goal: Point }
  | { kind: 'settling'; remaining: number }
  | { kind: 'sitting'; remaining: number }
  | { kind: 'fallingAsleep'; sleepDuration: number }
  | { kind: 'sleeping'; remaining: number }
  | { kind: 'acting'; remaining: number }
  | { kind: 'manualWait' };

type PerchState =
  | { kind: 'none' }
  | { kind: 'dwell'; elapsed: number }
  | { kind: 'walkingToPerch' }
  | { kind: 'settled' };

type RollStage = 'inactive' | 'rolling' | 'settling' | 'uncurling';

interface MotionSample {
  time: number;
  position: Point;
  speed: number;
}

interface PendingClick {
  clip: CatClip;
  tapIntensity: number;
  elapsed: number;
}

interface FootStep {
  u: number;
  dur: number;
  startX: number;
  startZ: number;
  targetX: number | null;
  targetZ: number | null;
  liftHeight: number;
}

interface FootTrack {
  x: number;
  z: number;
  y: number;
  rx: number;
  rz: number;
  h: number;
  step: FootStep | null;
  down: boolean;
  bx: number;
  bz: number;
  curl: number;
}

export interface CatStateMachineOptions {
  initialPosition?: Point;
  config?: CatBehaviorConfigInit;
  followMode?: CursorFollowMode;
  pixelsPerUnit?: number;
  /** Injectable uniform RNG in [0, 1) replacing Swift Double.random / Int.random. */
  rng?: () => number;
}

/** Display name helper matching `CursorFollowMode.displayName`. */
export function cursorFollowDisplayName(mode: CursorFollowMode): string {
  return CURSOR_FOLLOW_DISPLAY_NAME[mode];
}

/** Swift `.rounded()` (half away from zero). */
function roundHalfAwayFromZero(x: number): number {
  return x >= 0 ? Math.floor(x + 0.5) : Math.ceil(x - 0.5);
}

function standardizedRect(r: Rect): Rect {
  const minX = CGRect.minX(r);
  const minY = CGRect.minY(r);
  return { x: minX, y: minY, width: Math.abs(r.width), height: Math.abs(r.height) };
}

function rectsEqual(a: Rect | null, b: Rect | null): boolean {
  if (a === null || b === null) return a === b;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function makeFootTrack(x: number, z: number, y: number): FootTrack {
  return {
    x, z, y,
    rx: 0, rz: 0, h: 0,
    step: null, down: true, bx: 0, bz: 0, curl: 0,
  };
}

/** Default roaming box centered horizontally in the lower third of a screen's visible frame. */
export function defaultPetArea(visibleFrame: Rect): Rect {
  const w = Math.min(visibleFrame.width * 0.45, 480.0);
  const h = Math.min(visibleFrame.height * 0.4, 340.0);
  const x = roundHalfAwayFromZero((visibleFrame.x + visibleFrame.width / 2) - w * 0.5);
  const y = roundHalfAwayFromZero(CGRect.minY(visibleFrame) + visibleFrame.height * 0.14);
  return { x, y, width: w, height: h };
}

/**
 * Real-time behavioral brain translating desktop cursor events, drags, teasing/shakes,
 * scroll physics, system volume, and idle durations into smooth 17-clip animations and sound cues.
 */
export class CatStateMachine {
  static readonly canonicalRestYaw: number = -Math.PI / 4.0;

  position: Point;
  pointerPosition: Point;
  targetPosition: Point;

  yaw: number = CatStateMachine.canonicalRestYaw;
  targetYaw: number = CatStateMachine.canonicalRestYaw;
  currentClip: CatClip = 'idle';
  clipTime: number = 0.0;
  idleDuration: number = 0.0;
  isDragging: boolean = false;

  isFascinatedTracking: boolean = false;
  isPouncing: boolean = false;
  get isSettledAtCanonicalPerch(): boolean { return this.perchState.kind === 'settled'; }
  isDrowsySitting: boolean = false;

  smoothedPointerSpeed: number = 0.0;
  rollAngle: number = 0.0;
  rollAngularVelocity: number = 0.0;
  rollCurl: number = 0.0;

  config: CatBehaviorConfig;

  followMode: CursorFollowMode;
  pixelsPerUnit: number;

  private _petArea: Rect | null = null;
  get petArea(): Rect | null {
    return this._petArea ? { ...this._petArea } : null;
  }
  set petArea(value: Rect | null) {
    const old = this._petArea;
    this._petArea = value ? { ...value } : null;
    if (!rectsEqual(old, this._petArea)) {
      this.resetPetModeState();
    }
  }

  private petStage: PetStage = { kind: 'settling', remaining: 1.0 };
  private petWalkSpeed: number = 76.0;

  private rng: () => number;
  private clock: number = 0.0;
  private previousPointerPosition: Point;

  private previousPose: CatPoseType = CatPose.neutralStanding();
  private lastEvaluatedPose: CatPoseType = CatPose.neutralStanding();
  private blendProgress: number = 1.0;
  private activeBlendDuration: number = 0.10;

  private activeOneShot: CatClip | null = null;
  private isSystemBusy: boolean = false;
  private isRunningMode: boolean = false;
  private runMomentumHold: number = 0.0;
  private runBankRoll: number = 0.0;
  private currentChaseSpeed: number = 0.0;

  // Canonical perch & idle lifecycle state
  private perchState: PerchState = { kind: 'settled' };
  private orbitDesiredYaw: number = CatStateMachine.canonicalRestYaw;
  private yawVelocity: number = 0.0;
  private yawTurnSign: number = 0.0;
  private prevGroundPos: { x: number; z: number } | null = null;
  private groundVelocity: { x: number; z: number } = { x: 0, z: 0 };
  private smoothedGroundSpeed: number = 0.0;
  private feet: (FootTrack | null)[] = [null, null, null, null];
  private lastFootScalePPU: number = 34.0;
  private tailTurnLagX: number = 0.0;
  private tailTurnLagV: number = 0.0;
  private gazeHeadYaw: number = 0.0;
  private gazeEyeX: number = 0.0;
  private gazeEyeY: number = 0.0;
  private gazeWeight: number = 1.0;
  private sleepAnchorPointer: Point;
  private sitAnchorPointer: Point;
  private standUpAnticTimer: number = 0.0;
  private drowsySitFactor: number = 0.0;
  private lieDownEyeCap: number | null = null;

  // Pending click-on-arrival lunge when clicking while cat is far behind cursor
  private pendingClick: PendingClick | null = null;

  // Fascinated laser head-tracking state
  private fascinatedHeadYaw: number = 0.0;
  private fascinatedHeadRoll: number = 0.0;
  private fascinatedStillTimer: number = 0.0;
  private fascinatedNoReverseTimer: number = 0.0;

  // Left-button drag tracking
  private isLeftMouseDown: boolean = false;
  private leftDownPointer: Point = { x: 0, y: 0 };
  private dragSpeed: number = 0.0;

  // Physics-based 3-stage 3D scroll roll state
  private rollStage: RollStage = 'inactive';
  private rollLandingBounce: number = 0.0;
  private lastScrollWasPrecise: boolean = false;
  private scrollIdleTimer: number = 0.0;
  private scrollSoundCooldown: number = 0.0;

  // Oscillation / shake detection state
  private motionSamples: MotionSample[] = [];
  private shakeCooldown: number = 0.0;
  private volumeMeowCooldown: number = 0.0;
  private pendingCues: CatSoundCue[] = [];

  constructor(options: CatStateMachineOptions = {}) {
    const initialPosition = options.initialPosition ?? { x: 0, y: 0 };
    this.followMode = options.followMode ?? 'onPointer';
    this.pixelsPerUnit = options.pixelsPerUnit ?? 34.0;
    this.rng = options.rng ?? Math.random;
    this.config = new CatBehaviorConfig(options.config);
    this.pointerPosition = { x: initialPosition.x, y: initialPosition.y };
    this.previousPointerPosition = { x: initialPosition.x, y: initialPosition.y };
    this.sleepAnchorPointer = { x: initialPosition.x, y: initialPosition.y };
    this.sitAnchorPointer = { x: initialPosition.x, y: initialPosition.y };
    const aligned = CatStateMachine.computeAlignedBodyCenter(
      initialPosition,
      'idle',
      CatStateMachine.canonicalRestYaw,
      this.followMode,
      this.pixelsPerUnit,
    );
    this.position = aligned;
    this.targetPosition = { x: aligned.x, y: aligned.y };
    this.lastFootScalePPU = this.pixelsPerUnit;
    this.prevGroundPos = this.screenPosToGroundRig(aligned);
  }

  private rand(lo: number, hi: number): number {
    return lo + (hi - lo) * this.rng();
  }

  private randInt(loInclusive: number, hiExclusive: number): number {
    return Math.floor(loInclusive + (hiExclusive - loInclusive) * this.rng());
  }

  private get isPetModeActive(): boolean {
    return this.followMode === 'pet' && this._petArea !== null;
  }

  // MARK: - External Event Inputs

  updatePointer(
    pointer: Point,
    followMode: CursorFollowMode = 'onPointer',
    pixelsPerUnit: number = 34.0,
  ): void {
    this.pointerPosition = { x: pointer.x, y: pointer.y };
    this.followMode = followMode;
    this.pixelsPerUnit = pixelsPerUnit;
  }

  updatePointerTarget(newTarget: Point): void {
    this.updatePointer(newTarget, this.followMode, this.pixelsPerUnit);
  }

  handleLeftClick(at?: Point | null): void {
    if (this.isPetModeActive) return;
    if (at) this.pointerPosition = { x: at.x, y: at.y };
    this.isLeftMouseDown = true;
    this.leftDownPointer = { ...this.pointerPosition };
    this.isDragging = false;
    this.triggerClickAction('leftPaw', 0.72);
  }

  handleLeftDrag(point: Point): void {
    if (this.isPetModeActive) return;
    this.pointerPosition = { x: point.x, y: point.y };
    this.idleDuration = 0;
    this.isDrowsySitting = false;
    this.isFascinatedTracking = false;
    this.isPouncing = false;
    this.pendingClick = null;
    this.perchState = { kind: 'none' };

    if (!this.isLeftMouseDown) {
      this.isLeftMouseDown = true;
      this.leftDownPointer = { ...point };
    }

    const dragDist = Math.hypot(point.x - this.leftDownPointer.x, point.y - this.leftDownPointer.y);
    if (!this.isDragging && dragDist >= 6.0) {
      this.isDragging = true;
      this.activeOneShot = null;
      this.stopRollImmediately();
      this.switchClip('drag', 0.06);
    }
  }

  handleLeftUp(): void {
    this.isLeftMouseDown = false;
    if (this.isDragging) {
      this.isDragging = false;
      this.dragSpeed = 0;
      this.perchState = { kind: 'none' };
      if (this.currentClip === 'drag') {
        this.switchClip('idle');
      }
    }
  }

  handleRightClick(): void {
    if (this.isPetModeActive) return;
    this.triggerClickAction('rightPaw', 0.88);
  }

  handleMiddleClick(): void {
    if (this.isPetModeActive) return;
    this.triggerClickAction('bothPaws', 1.0);
  }

  handleScroll(
    deltaX: number,
    deltaY: number,
    isPrecise: boolean = false,
    isMomentum: boolean = false,
  ): void {
    if (!this.config.reactToScroll) return;
    if (this.isPetModeActive) return;
    if (this.isDragging) return;
    const primary = Math.abs(deltaY) >= Math.abs(deltaX) ? deltaY : deltaX;
    const mag = Math.abs(primary);
    if (mag <= (isPrecise ? 0.45 : 0.08)) return;

    this.idleDuration = 0;
    this.isDrowsySitting = false;
    this.isFascinatedTracking = false;
    this.isPouncing = false;
    this.pendingClick = null;
    this.perchState = { kind: 'none' };
    this.scrollIdleTimer = 0.0;
    this.lastScrollWasPrecise = isPrecise;

    if (!isMomentum) {
      if (primary > 0) {
        this.targetYaw = 0.0;
      } else {
        this.targetYaw = this.yaw >= 0 ? 1.12 : -1.12;
      }
    }

    if (isPrecise) {
      const deltaRad = primary * 0.054;
      this.rollAngle += deltaRad;
      const instVel = clamp(deltaRad * 60.0, -15.0, 15.0);
      this.rollAngularVelocity = this.rollAngularVelocity * 0.45 + instVel * 0.55;
    } else {
      const sign = primary >= 0 ? 1.0 : -1.0;
      const stepImpulse = sign * clamp(mag * 3.4, 6.8, 12.5);
      this.rollAngularVelocity = clamp(this.rollAngularVelocity * 0.45 + stepImpulse, -15.5, 15.5);
    }

    if (this.activeOneShot !== 'spinAndFall' && this.activeOneShot !== 'meow') {
      this.activeOneShot = null;
      if (this.rollStage === 'inactive') {
        this.rollStage = 'rolling';
        this.rollCurl = 0.0;
        this.rollLandingBounce = 0.0;
        if (!isPrecise) {
          this.rollAngle = 0.0;
        }
        this.switchClip('roll');
      } else {
        this.rollStage = 'rolling';
        this.rollLandingBounce = 0.0;
        if (this.currentClip !== 'roll') {
          this.switchClip('roll');
        }
      }
    }

    if (this.scrollSoundCooldown <= 0 && !isMomentum) {
      this.pendingCues.push({ type: 'rollWhoosh' });
      this.scrollSoundCooldown = 0.55;
    }
  }

  handleVolumeChange(volume: number, muted: boolean): void {
    if (!this.config.reactToVolume) return;
    this.idleDuration = 0;
    this.isDrowsySitting = false;
    this.isFascinatedTracking = false;
    this.isPouncing = false;
    this.pendingClick = null;
    if (this.volumeMeowCooldown <= 0) {
      this.stopRollImmediately();
      if (Math.abs(CatStateMachine.shortestAngleDelta(this.yaw, 0)) > 1.7) {
        this.targetYaw = this.yaw >= 0 ? 0.45 : -0.45;
      }
      this.triggerOneShot('meow', true);
      const clamped = clamp(volume, 0.0, 1.0);
      const pitch = muted ? 0.76 : (0.82 + clamped * 0.46);
      this.pendingCues.push({ type: 'meow', pitch });
      this.volumeMeowCooldown = 0.36;
    }
  }

  setSystemBusy(busy: boolean): void {
    this.isSystemBusy = busy;
  }

  triggerManualClip(clip: CatClip): void {
    if (this.isPetModeActive) this.petStage = { kind: 'manualWait' };
    const wasSitting = this.currentClip === 'sit';
    const priorDrowsyFactor = wasSitting ? this.drowsySitFactor : 0.0;
    this.idleDuration = 0;
    this.isDrowsySitting = false;
    this.drowsySitFactor = 0.0;
    this.isDragging = false;
    this.isFascinatedTracking = false;
    this.isPouncing = false;
    this.pendingClick = null;
    this.stopRollImmediately();
    switch (clip) {
      case 'meow':
        this.triggerOneShot('meow', true);
        this.pendingCues.push({ type: 'meow', pitch: 1.05 });
        break;
      case 'purrAndTurn':
        this.triggerOneShot('purrAndTurn', true);
        this.pendingCues.push({ type: 'purr' });
        break;
      case 'spinAndFall':
        this.triggerOneShot('spinAndFall', true);
        this.pendingCues.push({ type: 'spinDizzy' });
        break;
      case 'leftPaw':
        this.triggerOneShot('leftPaw', true, 0.035);
        this.pendingCues.push({ type: 'pawTap', intensity: 0.75 });
        break;
      case 'rightPaw':
        this.triggerOneShot('rightPaw', true, 0.035);
        this.pendingCues.push({ type: 'pawTap', intensity: 0.85 });
        break;
      case 'bothPaws':
        this.triggerOneShot('bothPaws', true, 0.035);
        this.pendingCues.push({ type: 'pawTap', intensity: 1.0 });
        break;
      case 'stretch':
        this.triggerOneShot('stretch', true);
        this.pendingCues.push({ type: 'wakeStretch' });
        break;
      case 'roll':
        this.rollStage = 'rolling';
        this.rollCurl = 0.0;
        this.rollLandingBounce = 0.0;
        this.scrollIdleTimer = 0;
        this.lastScrollWasPrecise = false;
        this.rollAngle = 0;
        this.rollAngularVelocity = 10.5;
        this.activeOneShot = null;
        this.switchClip('roll');
        this.pendingCues.push({ type: 'rollWhoosh' });
        break;
      case 'lieDown':
        this.enterLieDown(wasSitting, priorDrowsyFactor);
        break;
      case 'sleep':
        this.activeOneShot = null;
        this.perchState = { kind: 'settled' };
        this.idleDuration = 5.0;
        this.sleepAnchorPointer = { ...this.pointerPosition };
        this.switchClip('sleep');
        break;
      case 'loading':
        this.activeOneShot = null;
        this.switchClip('loading');
        break;
      case 'drag':
        this.isDragging = true;
        this.activeOneShot = null;
        this.switchClip('drag');
        break;
      default:
        this.activeOneShot = CAT_CLIP_META[clip].loops ? null : clip;
        this.switchClip(clip);
        break;
    }
  }

  // MARK: - Per-Frame Tick

  tick(rawDt: number): CatFrameSnapshot {
    const dt = clamp(rawDt, 1.0 / 240.0, 0.05);
    this.clock += dt;
    this.shakeCooldown = Math.max(0, this.shakeCooldown - dt);
    this.volumeMeowCooldown = Math.max(0, this.volumeMeowCooldown - dt);
    this.scrollSoundCooldown = Math.max(0, this.scrollSoundCooldown - dt);
    this.runMomentumHold = Math.max(0, this.runMomentumHold - dt);
    this.standUpAnticTimer = Math.max(0, this.standUpAnticTimer - dt);

    if (this.isPetModeActive && this._petArea) {
      return this.tickPet(dt, standardizedRect(this._petArea));
    }

    // 1. Measure RAW pointer displacement & velocity
    const rawDx = this.pointerPosition.x - this.previousPointerPosition.x;
    const rawDy = this.pointerPosition.y - this.previousPointerPosition.y;
    const rawStepDist = Math.hypot(rawDx, rawDy);
    const rawPointerSpeed = rawStepDist / dt;
    this.previousPointerPosition = { ...this.pointerPosition };

    const isRestingAsleep = (this.currentClip === 'sleep' || this.currentClip === 'lieDown')
      && this.activeOneShot === null && !this.isDragging && this.rollStage === 'inactive';
    const sleepDrift = Math.hypot(
      this.pointerPosition.x - this.sleepAnchorPointer.x,
      this.pointerPosition.y - this.sleepAnchorPointer.y,
    );
    const suppressedBySleepDeadzone = isRestingAsleep && sleepDrift < 8.5;

    const isRestingSitting = this.currentClip === 'sit'
      && this.activeOneShot === null && !this.isDragging && this.rollStage === 'inactive';
    const sitDrift = Math.hypot(
      this.pointerPosition.x - this.sitAnchorPointer.x,
      this.pointerPosition.y - this.sitAnchorPointer.y,
    );
    const suppressedBySitDeadzone = isRestingSitting && sitDrift < 3.0;

    const effectivePointerSpeed = (suppressedBySleepDeadzone || suppressedBySitDeadzone) ? 0.0 : rawPointerSpeed;
    const effectiveStepDist = (suppressedBySleepDeadzone || suppressedBySitDeadzone) ? 0.0 : rawStepDist;

    const velRate = effectivePointerSpeed > this.smoothedPointerSpeed ? 22.0 : 8.5;
    this.smoothedPointerSpeed += (effectivePointerSpeed - this.smoothedPointerSpeed) * (1.0 - Math.exp(-velRate * dt));
    if (this.smoothedPointerSpeed < 2.0) this.smoothedPointerSpeed = 0;

    // 2. Oscillation / teasing / shake detection on raw pointer history
    if (!this.isDragging && !suppressedBySleepDeadzone && this.rollStage === 'inactive') {
      this.recordMotionSample(this.pointerPosition, rawPointerSpeed);
      this.analyzeOscillationAndShake(dt, rawPointerSpeed);
    } else {
      this.motionSamples = [];
      if (suppressedBySleepDeadzone) {
        this.isFascinatedTracking = false;
      }
    }

    // 3. Handle Sleep wake-up
    if (isRestingAsleep && !suppressedBySleepDeadzone && sleepDrift >= 8.5) {
      this.idleDuration = 0;
      this.isDrowsySitting = false;
      this.perchState = { kind: 'none' };
      if (sleepDrift > 26.0) {
        this.activeOneShot = null;
        this.isRunningMode = this.smoothedPointerSpeed > 320.0 || sleepDrift > 65.0;
        this.runMomentumHold = this.isRunningMode ? 0.22 : 0.0;
        this.switchClip(this.isRunningMode ? 'run' : 'walk', 0.06);
      } else {
        this.triggerOneShot('wakeUp', true, 0.08);
        this.pendingCues.push({ type: 'wakeStretch' });
      }
    }

    if (this.activeOneShot === 'wakeUp') {
      if (sleepDrift > 32.0) {
        this.activeOneShot = null;
        this.perchState = { kind: 'none' };
        this.isRunningMode = this.smoothedPointerSpeed > 320.0 || sleepDrift > 68.0;
        this.runMomentumHold = this.isRunningMode ? 0.20 : 0.0;
        this.switchClip(this.isRunningMode ? 'run' : 'walk', 0.07);
      }
    }

    // 4. Handle Sit micro-move perk-up
    if (isRestingSitting && !suppressedBySitDeadzone && sitDrift >= 3.0) {
      this.idleDuration = 0;
      this.isDrowsySitting = false;
      this.perchState = { kind: 'none' };
      this.standUpAnticTimer = 0.16;
      if (rawPointerSpeed > 340.0) {
        this.isRunningMode = true;
        this.runMomentumHold = 0.20;
        this.switchClip('run', 0.06);
      } else if (sitDrift >= 12.0 || rawPointerSpeed > 40.0) {
        this.switchClip('walk', 0.07);
      } else {
        this.switchClip('idle', 0.06);
      }
    }

    // 5. Advance 3-stage 3D Scroll Roll
    const isRollActive = this.rollStage !== 'inactive';
    if (isRollActive) {
      this.advanceScrollRoll(dt);
    }
    const isRollingNow = this.rollStage !== 'inactive';

    // 6. Determine movement intent & perch state
    const isPointerActivelyMoving = effectivePointerSpeed > 22.0 || this.smoothedPointerSpeed > 24.0 || effectiveStepDist > 1.5;
    if (isPointerActivelyMoving && this.activeOneShot !== 'wakeUp' && !this.isFascinatedTracking) {
      this.perchState = { kind: 'none' };
      this.idleDuration = 0;
      this.isDrowsySitting = false;
    }

    if (Math.abs(this.pixelsPerUnit - this.lastFootScalePPU) > 0.1) {
      this.resetFootTrackers();
      this.lastFootScalePPU = this.pixelsPerUnit;
    }

    // 7. Compute desired yaw & body position across modes
    const prevYaw = this.yaw;
    const scaleFactor = this.pixelsPerUnit / 34.0;
    const activeClickPin = this.isDragging || this.activeOneShot === 'leftPaw'
      || this.activeOneShot === 'rightPaw' || this.activeOneShot === 'bothPaws';
    let useCriticallyDampedYaw = false;

    if (this.pendingClick) {
      const pending = this.pendingClick;
      const clickAnchorCenter = CatStateMachine.computeAlignedBodyCenter(
        this.pointerPosition,
        pending.clip,
        this.yaw,
        this.followMode,
        this.pixelsPerUnit,
      );
      const dx = clickAnchorCenter.x - this.position.x;
      const dy = clickAnchorCenter.y - this.position.y;
      const dist = Math.hypot(dx, dy);
      if (dist > 2.0) {
        this.targetYaw = Math.atan2(dx, -dy);
      }
      const lungeSpeed = Math.max(920.0, Math.min(1650.0, dist * 16.0));
      const step = Math.min(dist, lungeSpeed * dt);
      if (dist > 0.1) {
        this.position = {
          x: this.position.x + (dx / dist) * step,
          y: this.position.y + (dy / dist) * step,
        };
      }
      this.targetPosition = clickAnchorCenter;
      const updatedElapsed = pending.elapsed + dt;
      const remaining = Math.hypot(clickAnchorCenter.x - this.position.x, clickAnchorCenter.y - this.position.y);
      if (remaining <= 22.0 || updatedElapsed >= 0.26) {
        this.pendingClick = null;
        this.position = { x: clickAnchorCenter.x, y: clickAnchorCenter.y };
        this.triggerOneShot(pending.clip, true, 0.03);
        this.pendingCues.push({ type: 'pawTap', intensity: pending.tapIntensity });
      } else {
        this.pendingClick = { clip: pending.clip, tapIntensity: pending.tapIntensity, elapsed: updatedElapsed };
        this.isRunningMode = true;
        if (this.currentClip !== 'run') {
          this.switchClip('run', 0.05);
        }
      }
    } else if (this.isFascinatedTracking) {
      this.currentChaseSpeed *= Math.exp(-22.0 * dt);
      this.targetPosition = { ...this.position };
      const toCursorX = this.pointerPosition.x - this.position.x;
      const toCursorY = this.pointerPosition.y - this.position.y;
      const toCursorDist = Math.hypot(toCursorX, toCursorY);
      if (toCursorDist > 6.0) {
        const cursorBearing = Math.atan2(toCursorX, -toCursorY);
        const relYaw = CatStateMachine.shortestAngleDelta(this.yaw, cursorBearing);
        const clampedHead = clamp(relYaw, -0.95, 0.95);
        this.fascinatedHeadYaw += (clampedHead - this.fascinatedHeadYaw) * (1.0 - Math.exp(-24.0 * dt));
        const desiredRoll = clamp(-relYaw * 0.14, -0.14, 0.14);
        this.fascinatedHeadRoll += (desiredRoll - this.fascinatedHeadRoll) * (1.0 - Math.exp(-18.0 * dt));
        if (Math.abs(relYaw) > 1.12) {
          this.targetYaw = CatStateMachine.wrapAngle(this.yaw + (relYaw > 0 ? 0.35 : -0.35));
        } else {
          this.targetYaw = this.yaw;
        }
      }
    } else if (this.perchState.kind === 'walkingToPerch' && !activeClickPin && !isRollingNow && this.activeOneShot === null) {
      this.fascinatedHeadYaw *= Math.exp(-14.0 * dt);
      this.fascinatedHeadRoll *= Math.exp(-14.0 * dt);
      this.currentChaseSpeed = 0;
      useCriticallyDampedYaw = true;

      const orbitAngularSpeed = 95.0 / CatRigSpec.pawReachRigUnits;
      const rem = CatStateMachine.shortestAngleDelta(this.orbitDesiredYaw, CatStateMachine.canonicalRestYaw);
      const maxStep = orbitAngularSpeed * dt;
      if (Math.abs(rem) <= maxStep) {
        this.orbitDesiredYaw = CatStateMachine.canonicalRestYaw;
      } else {
        this.orbitDesiredYaw = CatStateMachine.wrapAngle(this.orbitDesiredYaw + (rem >= 0 ? maxStep : -maxStep));
      }
      this.targetYaw = this.orbitDesiredYaw;

      this.advanceYawCriticallyDamped(this.targetYaw, dt);

      const ptrG = this.pointerToGroundRig(this.pointerPosition);
      const curG = this.screenPosToGroundRig(this.position);
      const goalX = ptrG.x - CatRigSpec.pawReachRigUnits * Math.sin(this.yaw);
      const goalZ = ptrG.z - CatRigSpec.pawReachRigUnits * Math.cos(this.yaw);
      const dx = goalX - curG.x;
      const dz = goalZ - curG.z;
      const dist = Math.hypot(dx, dz);
      const moveFrac = dist > 1e-6 ? Math.min(1.0, (700.0 * dt) / dist) : 1.0;
      const nextX = curG.x + dx * moveFrac;
      const nextZ = curG.z + dz * moveFrac;
      this.position = this.groundRigToScreenPos(nextX, nextZ);

      const perchPos = this.canonicalPerchCenter(this.pointerPosition);
      this.targetPosition = perchPos;
      const yawErr = Math.abs(CatStateMachine.shortestAngleDelta(this.yaw, CatStateMachine.canonicalRestYaw));
      const perchDist = Math.hypot(perchPos.x - this.position.x, perchPos.y - this.position.y);
      if (yawErr < 0.035 && perchDist < 2.2) {
        this.perchState = { kind: 'settled' };
        this.targetYaw = CatStateMachine.canonicalRestYaw;
        this.orbitDesiredYaw = CatStateMachine.canonicalRestYaw;
        this.idleDuration = Math.max(this.idleDuration, 0.50);
      }
    } else {
      this.fascinatedHeadYaw *= Math.exp(-14.0 * dt);
      this.fascinatedHeadRoll *= Math.exp(-14.0 * dt);

      if (!suppressedBySleepDeadzone && !suppressedBySitDeadzone && this.activeOneShot !== 'wakeUp') {
        if (effectiveStepDist > 1.2) {
          this.targetYaw = Math.atan2(rawDx, -rawDy);
        } else if (this.perchState.kind === 'settled') {
          this.targetYaw = CatStateMachine.canonicalRestYaw;
        } else {
          const ptrG = this.pointerToGroundRig(this.pointerPosition);
          const curG = this.screenPosToGroundRig(this.position);
          const toPtrX = ptrG.x - curG.x;
          const toPtrZ = ptrG.z - curG.z;
          if (Math.hypot(toPtrX, toPtrZ) > CatRigSpec.pawReachRigUnits * 0.45 && !isRollingNow) {
            this.targetYaw = Math.atan2(toPtrX, toPtrZ);
          }
        }
      }

      this.targetPosition = CatStateMachine.computeAlignedBodyCenter(
        this.pointerPosition,
        this.currentClip,
        this.yaw,
        this.followMode,
        this.pixelsPerUnit,
      );

      if (!suppressedBySleepDeadzone && this.activeOneShot !== 'wakeUp') {
        const bodyDx = this.targetPosition.x - this.position.x;
        const bodyDy = this.targetPosition.y - this.position.y;
        const bodyDist = Math.hypot(bodyDx, bodyDy);

        if (activeClickPin) {
          const alpha = 1.0 - Math.exp(-42.0 * dt);
          if (bodyDist < 0.2) {
            this.position = { ...this.targetPosition };
          } else {
            this.position = {
              x: this.position.x + bodyDx * alpha,
              y: this.position.y + bodyDy * alpha,
            };
          }
          this.currentChaseSpeed = 0;
        } else if (bodyDist < 0.35) {
          this.position = { ...this.targetPosition };
          this.currentChaseSpeed = 0;
          if (this.isPouncing) this.isPouncing = false;
        } else {
          let maxSpeed: number;
          if (this.isPouncing) {
            maxSpeed = 1080.0 * scaleFactor;
          } else if (this.isRunningMode) {
            maxSpeed = clamp(520.0 + bodyDist * 2.2, 680.0, 980.0) * scaleFactor;
          } else {
            maxSpeed = clamp(150.0 + bodyDist * 4.5, 230.0, 370.0) * scaleFactor;
          }
          const arrivalGain = (this.isRunningMode || this.isPouncing) ? 11.5 : 10.5;
          const desiredSpeed = Math.min(maxSpeed, bodyDist * arrivalGain);
          const accelRate = desiredSpeed > this.currentChaseSpeed ? 18.0 : 22.0;
          this.currentChaseSpeed += (desiredSpeed - this.currentChaseSpeed) * (1.0 - Math.exp(-accelRate * dt));
          const step = Math.min(bodyDist, this.currentChaseSpeed * dt);
          this.position = {
            x: this.position.x + (bodyDx / bodyDist) * step,
            y: this.position.y + (bodyDy / bodyDist) * step,
          };
          if (this.isPouncing && (bodyDist - step) < 12.0) {
            this.isPouncing = false;
          }
        }
      }
    }

    if (!useCriticallyDampedYaw) {
      const yawDelta = CatStateMachine.shortestAngleDelta(this.yaw, this.targetYaw);
      const yawRateGain: number = this.isDragging ? 13.0 : (this.isFascinatedTracking ? 4.5 : 15.0);
      this.yaw = CatStateMachine.wrapAngle(this.yaw + yawDelta * (1.0 - Math.exp(-yawRateGain * dt)));
      this.yawVelocity = CatStateMachine.shortestAngleDelta(prevYaw, this.yaw) / dt;
    }

    // 8. Recompute body distance & locomotion / perch / idle state arbitration
    const bodyDistAfterStep = Math.hypot(this.targetPosition.x - this.position.x, this.targetPosition.y - this.position.y);
    const isChasing = !suppressedBySleepDeadzone && !suppressedBySitDeadzone && !this.isFascinatedTracking
      && this.perchState.kind !== 'walkingToPerch' && (
        isPointerActivelyMoving || bodyDistAfterStep > 4.2 || this.isPouncing
      );

    if (this.isDragging) {
      this.dragSpeed += (rawPointerSpeed - this.dragSpeed) * (1.0 - Math.exp(-14.0 * dt));
    }

    // Walk vs Run hysteresis
    if (isChasing && !this.isDragging && !isRollingNow && this.perchState.kind !== 'walkingToPerch') {
      if (this.isPouncing) {
        this.isRunningMode = true;
      } else if (!this.isRunningMode && (this.smoothedPointerSpeed >= 340.0 || bodyDistAfterStep >= 48.0)) {
        this.isRunningMode = true;
        this.runMomentumHold = 0.22;
      } else if (this.isRunningMode && this.smoothedPointerSpeed < 185.0 && bodyDistAfterStep < 18.0 && this.runMomentumHold <= 0) {
        this.isRunningMode = false;
      }
    } else if (!isChasing && !this.isPouncing) {
      if (this.runMomentumHold <= 0) {
        this.isRunningMode = false;
      }
    }

    // Motion-to-Still Perch state machine
    if (!isChasing && !this.isDragging && !isRollingNow && !this.isFascinatedTracking
      && this.pendingClick === null && this.activeOneShot === null && !isRestingAsleep) {
      switch (this.perchState.kind) {
        case 'none': {
          const perchPos = this.canonicalPerchCenter(this.pointerPosition);
          const distToPerch = Math.hypot(perchPos.x - this.position.x, perchPos.y - this.position.y);
          const yawErr = Math.abs(CatStateMachine.shortestAngleDelta(this.yaw, CatStateMachine.canonicalRestYaw));
          if (distToPerch < 4.5 && yawErr < 0.16) {
            this.perchState = { kind: 'settled' };
            this.targetYaw = CatStateMachine.canonicalRestYaw;
            this.orbitDesiredYaw = CatStateMachine.canonicalRestYaw;
          } else {
            this.perchState = { kind: 'dwell', elapsed: 0.0 };
          }
          break;
        }
        case 'dwell': {
          const next = this.perchState.elapsed + dt;
          if (next >= 0.42) {
            this.perchState = { kind: 'walkingToPerch' };
            this.orbitDesiredYaw = this.yaw;
            this.yawVelocity = 0;
          } else {
            this.perchState = { kind: 'dwell', elapsed: next };
          }
          break;
        }
        case 'walkingToPerch':
          break;
        case 'settled':
          this.idleDuration += dt;
          break;
      }
    } else if (isRestingAsleep && this.perchState.kind === 'settled') {
      this.idleDuration += dt;
    }

    // Playback speed scaling
    let playbackRate: number;
    switch (this.currentClip) {
      case 'walk':
        if (this.perchState.kind === 'walkingToPerch') {
          playbackRate = 1.0;
        } else {
          playbackRate = clamp(Math.max(this.smoothedPointerSpeed, this.currentChaseSpeed) / 210.0, 0.75, 1.55);
        }
        break;
      case 'run':
        playbackRate = clamp(Math.max(this.smoothedPointerSpeed, this.currentChaseSpeed) / 520.0, 1.10, 2.15);
        break;
      case 'drag':
        playbackRate = rawStepDist > 0.35 ? clamp(this.dragSpeed / 260.0, 0.75, 2.0) : 0.18;
        break;
      default:
        playbackRate = 1.0;
        break;
    }

    // Priority arbitration
    if (this.isDragging) {
      if (this.currentClip !== 'drag') this.switchClip('drag');
    } else if (this.pendingClick !== null) {
      if (this.currentClip !== 'run') this.switchClip('run', 0.05);
    } else if (this.activeOneShot !== null) {
      const oneShot = this.activeOneShot;
      if (this.clipTime >= CAT_CLIP_META[oneShot].duration) {
        this.activeOneShot = null;
        if (oneShot === 'lieDown') {
          this.sleepAnchorPointer = { ...this.pointerPosition };
          this.switchClip('sleep');
        } else if (oneShot === 'wakeUp') {
          this.perchState = { kind: 'none' };
          this.selectLocomotionOrIdleClip(isChasing);
        } else {
          this.selectLocomotionOrIdleClip(isChasing);
        }
      }
    } else if (isRollingNow) {
      if (this.currentClip !== 'roll') this.switchClip('roll');
    } else if (this.isFascinatedTracking) {
      if (this.currentClip !== 'idle') this.switchClip('idle', 0.07);
    } else if (this.perchState.kind === 'walkingToPerch') {
      if (this.currentClip !== 'walk') this.switchClip('walk', 0.14);
    } else if (this.isSystemBusy && !isChasing) {
      if (this.currentClip !== 'loading') this.switchClip('loading', 0.30);
    } else {
      this.selectLocomotionOrIdleClip(isChasing);
    }

    return this.renderSnapshot(dt, playbackRate, isChasing, prevYaw);
  }

  private renderSnapshot(dt: number, playbackRate: number, isChasing: boolean, prevYaw: number): CatFrameSnapshot {
    const prevGround = this.prevGroundPos ?? this.screenPosToGroundRig(this.position);
    const isRollingNow = this.rollStage !== 'inactive';
    const instantYawRate = CatStateMachine.shortestAngleDelta(prevYaw, this.yaw) / dt;

    const curGround = this.screenPosToGroundRig(this.position);
    const gxVel = (curGround.x - prevGround.x) / dt;
    const gzVel = (curGround.z - prevGround.z) / dt;
    if (Math.hypot(curGround.x - prevGround.x, curGround.z - prevGround.z) > 180.0) {
      this.resetFootTrackers();
      this.groundVelocity = { x: 0, z: 0 };
    } else {
      this.groundVelocity = { x: gxVel, z: gzVel };
    }
    this.prevGroundPos = curGround;
    const cYaw = Math.cos(this.yaw), sYaw = Math.sin(this.yaw);
    const fwdVel = this.groundVelocity.x * sYaw + this.groundVelocity.z * cYaw;
    const latVel = this.groundVelocity.x * cYaw - this.groundVelocity.z * sYaw;
    const instSpeed = Math.hypot(fwdVel, 0.45 * latVel);
    this.smoothedGroundSpeed += (instSpeed - this.smoothedGroundSpeed) * (1.0 - Math.exp(-dt / 0.045));

    this.clipTime += dt * playbackRate;

    let progress: number;
    let rawPose: CatPoseType;
    if (this.currentClip === 'roll' && isRollingNow) {
      const tau = Math.PI * 2.0;
      const norm = (this.rollAngle / tau) % 1.0;
      progress = norm < 0 ? norm + 1.0 : norm;
      rawPose = CatAnimations.evaluateRoll(this.rollAngle, this.rollCurl, this.rollLandingBounce);
    } else if (this.perchState.kind === 'walkingToPerch' && this.currentClip === 'walk') {
      progress = this.clipTime / Math.max(0.01, CAT_CLIP_META.idle.duration);
      rawPose = CatAnimations.evaluate('idle', progress, this.yaw, this.clock);
    } else {
      progress = this.clipTime / Math.max(0.01, CAT_CLIP_META[this.currentClip].duration);
      rawPose = CatAnimations.evaluate(this.currentClip, progress, this.yaw, this.clock);
    }

    // Layer 1: Drowsy half-lidded Sit expression
    if (this.currentClip === 'sit' && this.drowsySitFactor > 0.001) {
      const maxOpen = 1.0 - 0.58 * this.drowsySitFactor;
      rawPose.eyes.open = Math.min(rawPose.eyes.open, maxOpen);
      rawPose.head.pitch += 4.0 * CatPose.deg * this.drowsySitFactor;
    } else if (this.currentClip === 'lieDown' && this.lieDownEyeCap !== null) {
      rawPose.eyes.open = Math.min(rawPose.eyes.open, this.lieDownEyeCap);
    }

    // Layer 2: Sit -> Stand-up spring anticipation
    if (this.standUpAnticTimer > 0 && (this.currentClip === 'idle' || this.currentClip === 'walk') && this.perchState.kind !== 'walkingToPerch') {
      const w = Math.sin((this.standUpAnticTimer / 0.16) * Math.PI);
      const antic = CatAnimations.evaluateSitStandUpAnticipation(w);
      rawPose = clonePose(CatAnimations.blend(rawPose, antic, w * 0.78));
    }

    // Layer 3: Fascinated laser head-tracking
    if (Math.abs(this.fascinatedHeadYaw) > 0.01 || this.isFascinatedTracking) {
      const trackBlend = this.isFascinatedTracking ? 1.0 : Math.min(1.0, Math.abs(this.fascinatedHeadYaw) * 2.5);
      rawPose.head.yaw += this.fascinatedHeadYaw;
      rawPose.head.roll += this.fascinatedHeadRoll;
      rawPose.eyes.lookX = clamp(rawPose.eyes.lookX + this.fascinatedHeadYaw * 1.1, -1.0, 1.0);
      if (this.isFascinatedTracking) {
        rawPose.chest.y -= 2.2 * trackBlend;
        rawPose.head.y -= 1.8 * trackBlend;
        rawPose.head.pitch += 3.5 * CatPose.deg * trackBlend;
        rawPose.eyes.open = 1.0;
        rawPose.tail.side += 18.0 * CatPose.deg * Math.sin(this.clock * 6.5) * trackBlend;
        rawPose.tail.curlSide += 28.0 * CatPose.deg * Math.sin(this.clock * 6.5 - 0.8) * trackBlend;
      }
    }

    // Layer 4: Subtle banking lean into turns when sprinting
    const targetBank = (this.currentClip === 'run') ? clamp(-instantYawRate * 0.028, -0.20, 0.20) : 0.0;
    this.runBankRoll += (targetBank - this.runBankRoll) * (1.0 - Math.exp(-12.0 * dt));
    if (Math.abs(this.runBankRoll) > 0.002) {
      rawPose.root.roll += this.runBankRoll;
    }

    if (this.blendProgress < 1.0) {
      this.blendProgress = Math.min(1.0, this.blendProgress + dt / Math.max(0.02, this.activeBlendDuration));
    }
    const easedBlend = this.smoothQuintic(this.blendProgress);
    const finalPose = clonePose(CatAnimations.blend(this.previousPose, rawPose, easedBlend));
    this.lastEvaluatedPose = clonePose(finalPose);

    // Layer 5 & 6: gaze + foot pinning
    this.applyGazeAndInertia(finalPose, dt, curGround, instantYawRate);
    this.applyFootPinning(finalPose, dt, curGround, this.groundVelocity, instantYawRate, isChasing);

    const emitted = this.pendingCues;
    this.pendingCues = [];

    return {
      position: { x: this.position.x, y: this.position.y },
      yaw: this.yaw,
      clip: this.currentClip,
      progress: CAT_CLIP_META[this.currentClip].loops
        ? (((progress % 1.0) + 1.0) % 1.0)
        : clamp(progress, 0.0, 1.0),
      pose: clonePose(finalPose),
      soundCues: emitted,
    };
  }

  // MARK: - Helpers

  static computeAlignedBodyCenter(
    pointer: Point,
    clip: CatClip,
    yaw: number,
    followMode: CursorFollowMode,
    pixelsPerUnit: number,
  ): Point {
    const anchor3D = CatProjection.pawContactAnchor(clip);
    const pawOffset = CatProjection.screenOffsetFromCenter(anchor3D, yaw, pixelsPerUnit);
    const extra = followOffsetPoints(followMode);
    const scaleFactor = pixelsPerUnit / 34.0;
    return {
      x: pointer.x - pawOffset.x + extra.x * scaleFactor,
      y: pointer.y - pawOffset.y + extra.y * scaleFactor,
    };
  }

  computeAlignedBodyCenter(
    pointer: Point,
    clip: CatClip,
    yaw: number,
    followMode: CursorFollowMode,
    pixelsPerUnit: number,
  ): Point {
    return CatStateMachine.computeAlignedBodyCenter(pointer, clip, yaw, followMode, pixelsPerUnit);
  }

  canonicalPerchCenter(pointer: Point): Point {
    return CatStateMachine.computeAlignedBodyCenter(
      pointer,
      'idle',
      CatStateMachine.canonicalRestYaw,
      this.followMode,
      this.pixelsPerUnit,
    );
  }

  private triggerClickAction(clip: CatClip, intensity: number): void {
    this.idleDuration = 0;
    this.isDrowsySitting = false;
    this.isFascinatedTracking = false;
    this.isPouncing = false;
    this.perchState = { kind: 'none' };
    this.stopRollImmediately();

    const clickCenter = CatStateMachine.computeAlignedBodyCenter(
      this.pointerPosition,
      clip,
      this.yaw,
      this.followMode,
      this.pixelsPerUnit,
    );
    const dist = Math.hypot(clickCenter.x - this.position.x, clickCenter.y - this.position.y);
    if (dist > 42.0) {
      this.activeOneShot = null;
      this.pendingClick = { clip, tapIntensity: intensity, elapsed: 0 };
      this.isRunningMode = true;
      this.switchClip('run', 0.04);
    } else {
      this.pendingClick = null;
      this.triggerOneShot(clip, true, 0.03);
      this.pendingCues.push({ type: 'pawTap', intensity });
    }
  }

  private advanceScrollRoll(dt: number): void {
    this.scrollIdleTimer += dt;
    switch (this.rollStage) {
      case 'rolling':
        this.rollCurl = Math.min(1.0, this.rollCurl + dt / 0.11);
        if (!this.lastScrollWasPrecise) {
          this.rollAngle += this.rollAngularVelocity * dt;
          const damping = this.scrollIdleTimer > 0.06 ? 5.2 : 2.2;
          this.rollAngularVelocity *= Math.exp(-damping * dt);
        } else {
          if (this.scrollIdleTimer > 0.025) {
            this.rollAngle += this.rollAngularVelocity * dt * 0.45;
            this.rollAngularVelocity *= Math.exp(-9.5 * dt);
          }
        }
        {
          const idleCutoff = this.lastScrollWasPrecise ? 0.12 : 0.14;
          if (this.scrollIdleTimer > idleCutoff && Math.abs(this.rollAngularVelocity) < 2.2) {
            this.rollStage = 'settling';
          }
        }
        break;

      case 'settling': {
        this.rollCurl = Math.min(1.0, this.rollCurl + dt / 0.11);
        const tau = Math.PI * 2.0;
        const nearestUpright = roundHalfAwayFromZero(this.rollAngle / tau) * tau;
        const err = nearestUpright - this.rollAngle;
        this.rollAngle += err * (1.0 - Math.exp(-15.0 * dt));
        this.rollAngularVelocity *= Math.exp(-12.0 * dt);
        if (Math.abs(err) < 0.10) {
          this.rollAngle = nearestUpright;
          this.rollAngularVelocity = 0;
          this.rollStage = 'uncurling';
          this.rollLandingBounce = 0.0;
        }
        break;
      }

      case 'uncurling':
        this.rollCurl = Math.max(0.0, this.rollCurl - dt / 0.17);
        this.rollLandingBounce = Math.min(1.0, this.rollLandingBounce + dt / 0.17);
        if (this.rollCurl <= 0.001) {
          this.rollStage = 'inactive';
          this.rollAngle = 0;
          this.rollAngularVelocity = 0;
          this.rollLandingBounce = 0;
        }
        break;

      case 'inactive':
        break;
    }
  }

  private selectLocomotionOrIdleClip(isMoving: boolean): void {
    if (isMoving) {
      this.isDrowsySitting = false;
      const desired: CatClip = this.isRunningMode ? 'run' : 'walk';
      if (this.currentClip !== desired) {
        this.switchClip(desired);
      }
      return;
    }

    if (this.config.idleSleepEnabled && this.perchState.kind === 'settled') {
      if (this.currentClip === 'sleep') {
        this.isDrowsySitting = false;
        this.drowsySitFactor = 0.0;
        return;
      }
      if (this.idleDuration >= 3.6) {
        const wasSitting = this.currentClip === 'sit';
        const priorDrowsyFactor = wasSitting ? this.drowsySitFactor : 0.0;
        this.isDrowsySitting = false;
        this.drowsySitFactor = 0.0;
        this.sleepAnchorPointer = { ...this.pointerPosition };
        this.enterLieDown(wasSitting, priorDrowsyFactor);
        return;
      }
      if (this.idleDuration >= 1.0) {
        this.isDrowsySitting = this.idleDuration >= 2.5;
        this.drowsySitFactor = this.smoothstep(2.35, 2.75, this.idleDuration);
        if (this.currentClip !== 'sit') {
          this.sitAnchorPointer = { ...this.pointerPosition };
          this.switchClip('sit', 0.34);
        }
        return;
      }
    }

    this.isDrowsySitting = false;
    this.drowsySitFactor = 0.0;
    if (this.currentClip !== 'idle') {
      this.switchClip('idle');
    }
  }

  private enterLieDown(fromSitting: boolean, drowsyFactor: number): void {
    const startProgress = fromSitting ? CatAnimations.lieDownSeatedProgress : 0.0;
    const eyeCap: number | null = (fromSitting && drowsyFactor > 0.01) ? (1.0 - 0.58 * drowsyFactor) : null;
    this.triggerOneShot(
      'lieDown',
      true,
      fromSitting ? 0.18 : 0.10,
      startProgress * CAT_CLIP_META.lieDown.duration,
    );
    this.lieDownEyeCap = eyeCap;
  }

  private stopRollImmediately(): void {
    this.rollStage = 'inactive';
    this.rollCurl = 0;
    this.rollAngle = 0;
    this.rollAngularVelocity = 0;
    this.rollLandingBounce = 0;
    this.scrollIdleTimer = 0;
  }

  private triggerOneShot(
    clip: CatClip,
    interruptible: boolean,
    blendDuration: number = 0.10,
    initialClipTime: number = 0.0,
  ): void {
    if (!interruptible && this.activeOneShot !== null) return;
    this.activeOneShot = clip;
    this.switchClip(clip, blendDuration, initialClipTime);
  }

  private switchClip(
    newClip: CatClip,
    blendDuration: number = 0.10,
    initialClipTime: number = 0.0,
  ): void {
    this.previousPose = clonePose(this.lastEvaluatedPose);
    this.blendProgress = 0.0;
    this.activeBlendDuration = blendDuration;
    if (newClip !== 'sit') {
      this.drowsySitFactor = 0.0;
    }
    if (newClip !== 'lieDown') {
      this.lieDownEyeCap = null;
    }
    this.currentClip = newClip;
    this.clipTime = initialClipTime;
  }

  private recordMotionSample(position: Point, speed: number): void {
    this.motionSamples.push({ time: this.clock, position: { ...position }, speed });
    const cutoff = this.clock - 0.62;
    while (this.motionSamples.length > 0 && this.motionSamples[0].time < cutoff) {
      this.motionSamples.shift();
    }
  }

  private analyzeOscillationAndShake(dt: number, rawPointerSpeed: number): void {
    if (this.isFascinatedTracking) {
      if (rawPointerSpeed < 48.0) {
        this.fascinatedStillTimer += dt;
      } else {
        this.fascinatedStillTimer = 0;
      }

      const distToCursor = Math.hypot(this.pointerPosition.x - this.position.x, this.pointerPosition.y - this.position.y);
      if (this.fascinatedStillTimer >= 0.085 || (distToCursor > 360.0 && this.fascinatedNoReverseTimer > 0.30)) {
        this.isFascinatedTracking = false;
        this.fascinatedStillTimer = 0;
        this.fascinatedNoReverseTimer = 0;
        this.motionSamples = [];
        this.perchState = { kind: 'none' };
        if (distToCursor >= 24.0) {
          this.isPouncing = true;
          this.isRunningMode = true;
          this.runMomentumHold = 0.28;
          this.switchClip('run', 0.05);
        }
        return;
      }
    }

    if (this.activeOneShot === 'spinAndFall' || this.activeOneShot === 'purrAndTurn') return;
    if (this.motionSamples.length < 6) return;

    let reversals = 0;
    let lastDir: { x: number; y: number } | null = null;
    let totalPath = 0;
    let lastStrokeStart = this.motionSamples[0].position;
    let minX = this.motionSamples[0].position.x;
    let maxX = minX;
    let minY = this.motionSamples[0].position.y;
    let maxY = minY;

    for (let i = 1; i < this.motionSamples.length; i++) {
      const prev = this.motionSamples[i - 1];
      const curr = this.motionSamples[i];
      const cx = curr.position.x;
      const cy = curr.position.y;
      minX = Math.min(minX, cx); maxX = Math.max(maxX, cx);
      minY = Math.min(minY, cy); maxY = Math.max(maxY, cy);

      const segX = cx - prev.position.x;
      const segY = cy - prev.position.y;
      totalPath += Math.hypot(segX, segY);

      const strokeX = cx - lastStrokeStart.x;
      const strokeY = cy - lastStrokeStart.y;
      const strokeLen = Math.hypot(strokeX, strokeY);
      if (strokeLen >= 16.0) {
        const dir = { x: strokeX / strokeLen, y: strokeY / strokeLen };
        if (lastDir) {
          const dot = lastDir.x * dir.x + lastDir.y * dir.y;
          if (dot < -0.45) {
            reversals += 1;
          }
        }
        lastDir = dir;
        lastStrokeStart = curr.position;
      }
    }

    if (this.isFascinatedTracking) {
      if (reversals >= 1) {
        this.fascinatedNoReverseTimer = 0;
      } else {
        this.fascinatedNoReverseTimer += dt;
      }
    }

    const span = Math.max(0.15, this.motionSamples[this.motionSamples.length - 1].time - this.motionSamples[0].time);
    const avgSpeed = totalPath / span;
    const oscSpan = Math.hypot(maxX - minX, maxY - minY);

    // Tier 3: Frantic shake -> Spin and fall
    if (this.config.reactToShake && this.shakeCooldown <= 0 && reversals >= 4 && totalPath >= 520.0 && avgSpeed >= 1350.0) {
      this.shakeCooldown = 2.2;
      this.isFascinatedTracking = false;
      this.isPouncing = false;
      this.stopRollImmediately();
      this.motionSamples = [];
      this.triggerOneShot('spinAndFall', true);
      this.pendingCues.push({ type: 'spinDizzy' });
      return;
    }

    // Tier 1: Tight small rub -> Purr and turn
    if (this.config.reactToShake && this.shakeCooldown <= 0 && !this.isFascinatedTracking
      && reversals >= 3 && oscSpan <= 80.0 && totalPath >= 120.0 && totalPath < 520.0 && avgSpeed >= 220.0) {
      this.shakeCooldown = 2.0;
      this.stopRollImmediately();
      this.motionSamples = [];
      this.triggerOneShot('purrAndTurn', true);
      this.pendingCues.push({ type: 'purr' });
      return;
    }

    // Tier 2: Wider left-right teasing -> Fascinated Head-Tracking
    if (!this.isFascinatedTracking && this.shakeCooldown <= 0 && this.activeOneShot === null
      && reversals >= 2 && oscSpan >= 85.0 && avgSpeed >= 360.0 && avgSpeed < 1450.0) {
      this.isFascinatedTracking = true;
      this.isPouncing = false;
      this.isRunningMode = false;
      this.perchState = { kind: 'none' };
      this.idleDuration = 0;
      this.isDrowsySitting = false;
      this.fascinatedStillTimer = 0;
      this.fascinatedNoReverseTimer = 0;
      if (Math.abs(CatStateMachine.shortestAngleDelta(this.yaw, 0)) > 1.35) {
        this.targetYaw = this.yaw >= 0 ? 0.35 : -0.35;
      }
      this.switchClip('idle', 0.08);
    }
  }

  // MARK: - Ground-Plane Kinematics, Foot-Pinning & Gaze

  private screenPosToGroundRig(screenCenter: Point): { x: number; z: number } {
    const rigS = CatProjection.rigScale(this.pixelsPerUnit);
    const sinE = CatRigSpec.sinElev;
    const anchorY = screenCenter.y - this.pixelsPerUnit * CatProjection.renderAnchorYFactor;
    return { x: screenCenter.x / rigS, z: -anchorY / (rigS * sinE) };
  }

  private groundRigToScreenPos(gx: number, gz: number): Point {
    const rigS = CatProjection.rigScale(this.pixelsPerUnit);
    const sinE = CatRigSpec.sinElev;
    const anchorX = gx * rigS;
    const anchorY = -gz * rigS * sinE;
    return { x: anchorX, y: anchorY + this.pixelsPerUnit * CatProjection.renderAnchorYFactor };
  }

  private pointerToGroundRig(pointer: Point): { x: number; z: number } {
    const extra = followOffsetPoints(this.followMode);
    const scaleFactor = this.pixelsPerUnit / 34.0;
    const targetPt = { x: pointer.x + extra.x * scaleFactor, y: pointer.y + extra.y * scaleFactor };
    const rigS = CatProjection.rigScale(this.pixelsPerUnit);
    const sinE = CatRigSpec.sinElev;
    return { x: targetPt.x / rigS, z: -targetPt.y / (rigS * sinE) };
  }

  private resetFootTrackers(): void {
    this.feet = [null, null, null, null];
  }

  private advanceYawCriticallyDamped(goal: number, dt: number): void {
    let delta = CatStateMachine.shortestAngleDelta(this.yaw, goal);
    if (Math.abs(delta) > 2.6 && this.yawTurnSign === 0) {
      this.yawTurnSign = Math.sin(this.yaw) > 0 ? -1.0 : 1.0;
    }
    if (Math.abs(delta) > 2.4 && this.yawTurnSign !== 0 && (delta >= 0 ? 1.0 : -1.0) !== this.yawTurnSign) {
      delta += (Math.PI * 2.0) * this.yawTurnSign;
    } else {
      this.yawTurnSign = Math.abs(delta) > 0.6 ? (delta >= 0 ? 1.0 : -1.0) : 0.0;
    }
    const turnGain = 21.0;
    const accel = turnGain * turnGain * delta - 2.0 * turnGain * this.yawVelocity;
    this.yawVelocity = clamp(this.yawVelocity + accel * dt, -17.0, 17.0);
    this.yaw = CatStateMachine.wrapAngle(this.yaw + this.yawVelocity * dt);
  }

  private smoothQuintic(x: number): number {
    const u = clamp(x, 0.0, 1.0);
    return u * u * u * (10.0 + u * (-15.0 + 6.0 * u));
  }

  private smoothstep(e0: number, e1: number, x: number): number {
    const u = clamp((x - e0) / (e1 - e0), 0.0, 1.0);
    return u * u * (3.0 - 2.0 * u);
  }

  private applyGazeAndInertia(
    pose: CatPoseType,
    dt: number,
    groundPos: { x: number; z: number },
    yawVel: number,
  ): void {
    const isIdleLike = (this.currentClip === 'idle' || (this.currentClip === 'walk' && this.perchState.kind === 'walkingToPerch'))
      && this.activeOneShot === null && !this.isDragging && this.rollStage === 'inactive';
    const targetW: number = isIdleLike ? 1.0 : ((this.currentClip === 'sit' || this.currentClip === 'loading') ? 0.25 : 0.0);
    this.gazeWeight += (targetW - this.gazeWeight) * (1.0 - Math.exp(-dt / 0.09));

    const subDt = dt / 4.0;
    const clampedTurn = clamp(yawVel, -9.0, 9.0) * 0.075;
    for (let i = 0; i < 4; i++) {
      this.tailTurnLagV += ((clampedTurn - this.tailTurnLagX) * 210.0 - this.tailTurnLagV * 13.0) * subDt;
      this.tailTurnLagX += this.tailTurnLagV * subDt;
    }
    const tailLag = 0.75 * Math.tanh(this.tailTurnLagX / 0.75) * this.gazeWeight;
    pose.tail.side -= tailLag * 0.6;
    pose.tail.curlSide -= tailLag * 1.5;

    if (!this.isFascinatedTracking && this.gazeWeight > 0.01) {
      const ptrG = this.pointerToGroundRig(this.pointerPosition);
      const dx = ptrG.x - groundPos.x;
      const dz = ptrG.z - groundPos.z;
      const dist = Math.hypot(dx, dz);
      let wantYaw = 0.0;
      let wantEx = 0.0;
      let wantEy = 0.0;
      if (isIdleLike && dist > 0.5 * CatRigSpec.pawReachRigUnits) {
        const rel = CatStateMachine.shortestAngleDelta(this.yaw, Math.atan2(dx, dz));
        wantYaw = clamp(rel, -0.85, 0.85) * (Math.abs(rel) > 2.6 ? 0.3 : 1.0);
        wantEx = clamp(rel * 1.4, -1.0, 1.0);
        wantEy = -clamp((CatRigSpec.pawReachRigUnits - dist) / CatRigSpec.pawReachRigUnits, 0.0, 0.6);
      }
      const alpha = 1.0 - Math.exp(-dt / 0.055);
      this.gazeHeadYaw += (wantYaw * 0.8 - this.gazeHeadYaw) * alpha;
      this.gazeEyeX += (wantEx - this.gazeEyeX) * alpha;
      this.gazeEyeY += (wantEy - this.gazeEyeY) * alpha;

      pose.head.yaw += this.gazeHeadYaw * this.gazeWeight;
      pose.head.roll -= this.gazeHeadYaw * 0.12 * this.gazeWeight;
      pose.eyes.lookX = clamp(pose.eyes.lookX + this.gazeEyeX * this.gazeWeight, -1.0, 1.0);
      pose.eyes.lookY = clamp(pose.eyes.lookY + this.gazeEyeY * this.gazeWeight, -1.0, 1.0);
    }
  }

  private applyFootPinning(
    pose: CatPoseType,
    dt: number,
    groundPos: { x: number; z: number },
    groundVel: { x: number; z: number },
    yawVel: number,
    isChasing: boolean,
  ): void {
    const jq = Math.pow(CatRigSpec.sinElev, 0.62);
    const uYaw = this.yaw + pose.root.yaw;
    const c = Math.cos(uYaw);
    const s = Math.sin(uYaw);
    const kx = groundPos.x + pose.root.x;
    const kz = groundPos.z + pose.root.z;

    const eligibleClip = (
      this.currentClip === 'idle' || this.currentClip === 'walk' || this.currentClip === 'run'
      || this.currentClip === 'sit' || this.currentClip === 'loading'
    ) && this.activeOneShot === null && !this.isDragging && this.rollStage === 'inactive';
    const airborne = pose.root.y > 1.2 || !eligibleClip;

    const isSettling = this.smoothedGroundSpeed < 14.0 && Math.abs(yawVel) < 0.6 && !isChasing && this.perchState.kind !== 'walkingToPerch';
    const bodyMotionMag = Math.hypot(groundVel.x, groundVel.z * jq) + Math.abs(yawVel) * 20.0;
    const baseStepDur = clamp(0.17 - bodyMotionMag * 2e-4, 0.09, 0.17);

    const legValue = (id: number, p: CatPoseType): LegTarget => {
      switch (id) {
        case 0: return { ...p.legFL };
        case 1: return { ...p.legFR };
        case 2: return { ...p.legBL };
        default: return { ...p.legBR };
      }
    };
    const setLegValue = (id: number, value: LegTarget, p: CatPoseType): void => {
      switch (id) {
        case 0: p.legFL = value; break;
        case 1: p.legFR = value; break;
        case 2: p.legBL = value; break;
        default: p.legBR = value; break;
      }
    };

    let inAirCount = 0;
    for (const f of this.feet) {
      if (f && f.step !== null) inAirCount += 1;
    }

    const candidates: { err: number; id: number }[] = [];

    for (let id = 0; id < 4; id++) {
      const leg = legValue(id, pose);
      const bx = kx + leg.x * c + leg.z * s;
      const bz = kz - leg.x * s + leg.z * c;

      const track = this.feet[id] ? { ...this.feet[id]! } : makeFootTrack(bx, bz, leg.y);
      track.bx = bx;
      track.bz = bz;
      track.curl = leg.curl;

      if (airborne || leg.y > 0.9) {
        track.step = null;
        track.down = false;
        const decay = Math.exp(-dt / (airborne ? 0.05 : 0.04));
        track.rx *= decay;
        track.rz *= decay;
        track.h *= decay;
      } else if (track.step !== null) {
        const step = { ...track.step };
        step.u = Math.min(1.0, step.u + dt / step.dur);
        const sq = this.smoothstep(0.0, 1.0, step.u);
        const retargetW = step.targetX === null ? 1.0 : (1.0 - this.smoothstep(0.35, 0.70, step.u));
        const leadX = bx + clamp(groundVel.x * step.dur * 0.6, -14.0, 14.0);
        const leadZ = bz + clamp(groundVel.z * step.dur * 0.6, -14.0, 14.0);
        step.targetX = retargetW >= 1.0 ? leadX : step.targetX! + (leadX - step.targetX!) * retargetW;
        step.targetZ = retargetW >= 1.0 ? leadZ : step.targetZ! + (leadZ - step.targetZ!) * retargetW;
        const curX = step.startX + (step.targetX - step.startX) * sq;
        const curZ = step.startZ + (step.targetZ - step.startZ) * sq;
        track.rx = curX - bx;
        track.rz = curZ - bz;
        const arc = Math.sin(Math.PI * step.u);
        track.h = step.liftHeight * arc;
        track.curl = Math.max(track.curl, 0.5 * arc);
        if (step.u >= 1.0) {
          track.step = null;
          track.down = true;
          track.h = 0;
        } else {
          track.step = step;
        }
      } else {
        if (track.down) {
          track.rx = track.x - bx;
          track.rz = track.z - bz;
        } else {
          track.down = true;
        }
        track.h *= Math.exp(-dt / 0.03);
        const err = Math.hypot(track.rx, track.rz * jq);
        candidates.push({ err, id });
      }
      this.feet[id] = track;
    }

    candidates.sort((a, b) => b.err - a.err);
    const stepThresh: number = isSettling ? 2.2 : 9.0;
    const stepMax: number = 17.0 * (this.currentClip === 'run' ? 1.4 : 1.0);
    for (const cand of candidates) {
      const existing = this.feet[cand.id];
      if (!existing) continue;
      const track = { ...existing };
      const pair = cand.id ^ 1;
      const pairStepping = this.feet[pair]?.step != null;
      if (cand.err > stepMax || (cand.err > stepThresh && inAirCount < 2 && !pairStepping)) {
        track.step = {
          u: 0,
          dur: cand.err > stepMax ? baseStepDur * 0.75 : baseStepDur,
          startX: track.x,
          startZ: track.z,
          targetX: null,
          targetZ: null,
          liftHeight: clamp(3.0 + cand.err * 0.35, 3.0, 9.0),
        };
        this.feet[cand.id] = track;
        inAirCount += 1;
      }
    }

    for (let id = 0; id < 4; id++) {
      const existing = this.feet[id];
      if (!existing) continue;
      const track = { ...existing };
      const leg = legValue(id, pose);
      const wx = track.bx + track.rx;
      const wz = track.bz + track.rz;
      track.x = wx;
      track.z = wz;
      track.y = leg.y + track.h;
      this.feet[id] = track;

      const vx = wx - kx;
      const vz = wz - kz;
      leg.x = vx * c - vz * s;
      leg.z = vx * s + vz * c;
      leg.y = track.y;
      leg.curl = track.curl;
      setLegValue(id, leg, pose);
    }
  }

  // MARK: - Angle Utilities

  static wrapAngle(angle: number): number {
    let a = angle % (Math.PI * 2.0);
    if (a > Math.PI) a -= Math.PI * 2.0;
    if (a < -Math.PI) a += Math.PI * 2.0;
    return a;
  }

  static shortestAngleDelta(from: number, to: number): number {
    return CatStateMachine.wrapAngle(to - from);
  }

  // MARK: - Desktop Pet Mode (bounded, autonomous, slow-paced)

  private resetPetModeState(): void {
    this.activeOneShot = null;
    this.pendingClick = null;
    this.isDragging = false;
    this.isLeftMouseDown = false;
    this.isFascinatedTracking = false;
    this.isPouncing = false;
    this.isRunningMode = false;
    this.runMomentumHold = 0;
    this.stopRollImmediately();
    this.isDrowsySitting = false;
    this.drowsySitFactor = 0;
    this.lieDownEyeCap = null;
    this.idleDuration = 0;
    this.perchState = { kind: 'settled' };
    this.smoothedPointerSpeed = 0;
    this.petWalkSpeed = 76.0;
    this.petStage = { kind: 'settling', remaining: 0.9 };
    if (this.currentClip !== 'idle' && CAT_CLIP_META[this.currentClip].loops) {
      this.switchClip('idle', 0.3);
    }
  }

  private randomPetGoal(area: Rect, origin: Point): Point {
    const margin = Math.max(18.0, Math.min(area.width, area.height) * 0.14);
    const inner = CGRect.insetBy(area, margin, margin);
    const box = inner.width > 1 && inner.height > 1 ? inner : area;
    let best: Point = { x: CGRect.midX(box), y: CGRect.midY(box) };
    for (let i = 0; i < 6; i++) {
      const candidate = {
        x: this.rand(CGRect.minX(box), CGRect.maxX(box)),
        y: this.rand(CGRect.minY(box), CGRect.maxY(box)),
      };
      best = candidate;
      if (Math.hypot(candidate.x - origin.x, candidate.y - origin.y) > 45.0) {
        break;
      }
    }
    return best;
  }

  private chooseNextPetActivity(area: Rect): void {
    if (this.rand(0, 1) < 0.42) {
      this.petStage = { kind: 'wandering', goal: this.randomPetGoal(area, this.position) };
      return;
    }
    let pick = this.randInt(0, 100);
    const take = (weight: number): boolean => {
      if (pick < weight) return true;
      pick -= weight;
      return false;
    };
    if (take(22)) {
      if (this.currentClip !== 'sit') this.switchClip('sit', 0.38);
      this.petStage = { kind: 'sitting', remaining: this.rand(8.0, 16.0) };
    } else if (take(14)) {
      this.enterLieDown(this.currentClip === 'sit', this.drowsySitFactor);
      this.petStage = { kind: 'fallingAsleep', sleepDuration: this.rand(16.0, 30.0) };
    } else if (take(14)) {
      this.triggerOneShot('meow', true, 0.12);
      this.pendingCues.push({ type: 'meow', pitch: 1.0 });
      this.petStage = { kind: 'acting', remaining: CAT_CLIP_META.meow.duration + 2.0 };
    } else if (take(13)) {
      this.triggerOneShot('stretch', true, 0.16);
      this.pendingCues.push({ type: 'wakeStretch' });
      this.petStage = { kind: 'acting', remaining: CAT_CLIP_META.stretch.duration + 2.0 };
    } else if (take(8)) {
      this.triggerOneShot('leftPaw', true, 0.06);
      this.pendingCues.push({ type: 'pawTap', intensity: 0.65 });
      this.petStage = { kind: 'acting', remaining: CAT_CLIP_META.leftPaw.duration + 2.0 };
    } else if (take(8)) {
      this.triggerOneShot('rightPaw', true, 0.06);
      this.pendingCues.push({ type: 'pawTap', intensity: 0.65 });
      this.petStage = { kind: 'acting', remaining: CAT_CLIP_META.rightPaw.duration + 2.0 };
    } else if (take(5)) {
      this.triggerOneShot('purrAndTurn', true, 0.18);
      this.pendingCues.push({ type: 'purr' });
      this.petStage = { kind: 'acting', remaining: CAT_CLIP_META.purrAndTurn.duration + 2.5 };
    } else {
      if (this.currentClip !== 'idle') this.switchClip('idle', 0.3);
      this.petStage = { kind: 'settling', remaining: this.rand(3.0, 6.5) };
    }
  }

  private tickPet(dt: number, area: Rect): CatFrameSnapshot {
    const prevYaw = this.yaw;
    this.previousPointerPosition = { ...this.pointerPosition };
    this.smoothedPointerSpeed = 0.0;
    this.volumeMeowCooldown = Math.max(0, this.volumeMeowCooldown - dt);
    if (this.rollStage !== 'inactive') this.stopRollImmediately();
    this.isRunningMode = false;
    this.runMomentumHold = 0;
    this.isPouncing = false;
    this.isFascinatedTracking = false;
    this.isDragging = false;
    this.pendingClick = null;
    this.perchState = { kind: 'settled' };
    this.targetPosition = { ...this.position };

    if (this.activeOneShot !== null && this.clipTime >= CAT_CLIP_META[this.activeOneShot].duration) {
      const oneShot = this.activeOneShot;
      this.activeOneShot = null;
      if (oneShot !== 'lieDown' && !CAT_CLIP_META[oneShot].loops) {
        this.switchClip('idle', 0.28);
      }
    }

    let isChasing = false;
    let playbackRate = 1.0;

    switch (this.petStage.kind) {
      case 'wandering': {
        const goal = this.petStage.goal;
        const dx = goal.x - this.position.x;
        const dy = goal.y - this.position.y;
        const dist = Math.hypot(dx, dy);
        const inside = CGRect.contains(CGRect.insetBy(area, 26, 26), this.position);
        this.petWalkSpeed = inside ? 74.0 : 185.0;
        const step = Math.min(dist, this.petWalkSpeed * dt);
        if (dist > 0.001) {
          this.position = { x: this.position.x + dx / dist * step, y: this.position.y + dy / dist * step };
        }
        if (dist > 4.0) this.targetYaw = Math.atan2(dx, -dy);
        isChasing = dist > 7.0;
        if (isChasing) {
          if (this.activeOneShot === null && this.currentClip !== 'walk') this.switchClip('walk', 0.24);
          playbackRate = clamp(this.petWalkSpeed / 84.0, 0.85, 1.15);
        } else {
          this.petStage = { kind: 'settling', remaining: this.rand(1.4, 4.2) };
          if (this.activeOneShot === null && this.currentClip !== 'idle') this.switchClip('idle', 0.3);
        }
        break;
      }

      case 'settling': {
        const next = this.petStage.remaining - dt;
        if (this.activeOneShot === null && this.currentClip !== 'idle') this.switchClip('idle', 0.3);
        this.targetYaw = CatStateMachine.canonicalRestYaw;
        if (next <= 0) {
          this.chooseNextPetActivity(area);
        } else {
          this.petStage = { kind: 'settling', remaining: next };
        }
        break;
      }

      case 'sitting': {
        const next = this.petStage.remaining - dt;
        if (this.activeOneShot === null && this.currentClip !== 'sit') this.switchClip('sit', 0.32);
        this.targetYaw = CatStateMachine.canonicalRestYaw;
        this.drowsySitFactor = clamp(this.smoothstep(0.0, 7.0, 7.0 - next), 0.0, 0.85);
        if (next <= 0) {
          this.petStage = { kind: 'settling', remaining: this.rand(0.8, 2.4) };
        } else {
          this.petStage = { kind: 'sitting', remaining: next };
        }
        break;
      }

      case 'fallingAsleep': {
        const sleepDuration = this.petStage.sleepDuration;
        if (this.activeOneShot === null) {
          this.switchClip('sleep', 0.25);
          this.petStage = { kind: 'sleeping', remaining: sleepDuration };
        }
        break;
      }

      case 'sleeping': {
        const next = this.petStage.remaining - dt;
        if (this.activeOneShot === null && this.currentClip !== 'sleep') this.switchClip('sleep', 0.25);
        this.sleepAnchorPointer = { ...this.position };
        this.targetYaw = this.yaw;
        if (next <= 0) {
          this.drowsySitFactor = 0;
          this.triggerOneShot('wakeUp', true, 0.14);
          this.pendingCues.push({ type: 'wakeStretch' });
          this.petStage = { kind: 'acting', remaining: CAT_CLIP_META.wakeUp.duration + 2.0 };
        } else {
          this.petStage = { kind: 'sleeping', remaining: next };
        }
        break;
      }

      case 'acting': {
        const next = this.petStage.remaining - dt;
        this.targetYaw = this.yaw;
        if (this.activeOneShot === null || next <= 0) {
          if (next <= 0) this.activeOneShot = null;
          this.chooseNextPetActivity(area);
        } else {
          this.petStage = { kind: 'acting', remaining: next };
        }
        break;
      }

      case 'manualWait':
        this.targetYaw = this.yaw;
        if (!this.isDragging && this.activeOneShot === null && this.rollStage === 'inactive') {
          if (this.currentClip !== 'idle') this.switchClip('idle', 0.25);
          this.petStage = { kind: 'settling', remaining: this.rand(1.0, 2.5) };
        }
        break;
    }

    // Smooth, unhurried turns and hard containment inside the user's area.
    const yawDelta = CatStateMachine.shortestAngleDelta(this.yaw, this.targetYaw);
    this.yaw = CatStateMachine.wrapAngle(this.yaw + yawDelta * (1.0 - Math.exp(-8.0 * dt)));
    this.yawVelocity = CatStateMachine.shortestAngleDelta(prevYaw, this.yaw) / dt;

    const clampBox = CGRect.insetBy(area, 26, 26);
    this.position = {
      x: clamp(this.position.x, CGRect.minX(clampBox), CGRect.maxX(clampBox)),
      y: clamp(this.position.y, CGRect.minY(clampBox), CGRect.maxY(clampBox)),
    };

    return this.renderSnapshot(dt, playbackRate, isChasing, prevYaw);
  }
}
