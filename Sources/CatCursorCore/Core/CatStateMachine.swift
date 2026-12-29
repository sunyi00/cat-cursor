import Foundation
import CoreGraphics

/// Configuration knobs passed into `CatStateMachine` from `AppSettings`.
public struct CatBehaviorConfig: Equatable, Sendable {
    public var reactToVolume: Bool
    public var reactToShake: Bool
    public var reactToScroll: Bool
    public var idleSleepEnabled: Bool

    public init(
        reactToVolume: Bool = true,
        reactToShake: Bool = true,
        reactToScroll: Bool = true,
        idleSleepEnabled: Bool = true
    ) {
        self.reactToVolume = reactToVolume
        self.reactToShake = reactToShake
        self.reactToScroll = reactToScroll
        self.idleSleepEnabled = idleSleepEnabled
    }
}

/// Output snapshot produced each tick for the renderer and overlay window.
public struct CatFrameSnapshot: Sendable {
    public let position: CGPoint
    public let yaw: Double
    public let clip: CatClip
    public let progress: Double
    public let pose: CatPose
    public let soundCues: [CatSoundCue]

    public init(
        position: CGPoint,
        yaw: Double,
        clip: CatClip,
        progress: Double,
        pose: CatPose,
        soundCues: [CatSoundCue]
    ) {
        self.position = position
        self.yaw = yaw
        self.clip = clip
        self.progress = progress
        self.pose = pose
        self.soundCues = soundCues
    }
}

/// Real-time behavioral brain translating desktop cursor events, drags, teasing/shakes,
/// scroll physics, system volume, and idle durations into smooth 17-clip animations and sound cues.
public final class CatStateMachine: @unchecked Sendable {
    private struct MotionSample {
        let time: Double
        let position: CGPoint
        let speed: Double
    }

    private struct PendingClick {
        let clip: CatClip
        let tapIntensity: Float
        var elapsed: Double
    }

    private enum PerchState: Equatable {
        case none
        case dwell(Double)
        case walkingToPerch
        case settled
    }

    private enum RollStage {
        case inactive
        case rolling
        case settling
        case uncurling
    }

    private struct FootStep {
        var u: Double = 0
        var dur: Double
        var startX: Double
        var startZ: Double
        var targetX: Double?
        var targetZ: Double?
        var liftHeight: Double
    }

    private struct FootTrack {
        var x: Double
        var z: Double
        var y: Double = 0
        var rx: Double = 0
        var rz: Double = 0
        var h: Double = 0
        var step: FootStep? = nil
        var down: Bool = true
        var bx: Double = 0
        var bz: Double = 0
        var curl: Double = 0
    }

    private enum FootID: Int, CaseIterable {
        case fl = 0, fr = 1, bl = 2, br = 3

        var pair: FootID {
            switch self {
            case .fl: return .fr
            case .fr: return .fl
            case .bl: return .br
            case .br: return .bl
            }
        }
    }

    /// Canonical resting facing angle (radians): matches `cat-cursor-xi.vercel.app` (`DA = -π/4`),
    /// perched upper-right of the dot facing down-left 3/4 toward both the dot and the viewer.
    public static let canonicalRestYaw: Double = -.pi / 4.0

    /// Cat render-box center in macOS screen coordinates.
    public private(set) var position: CGPoint
    /// Raw macOS pointer hotspot in screen coordinates.
    public private(set) var pointerPosition: CGPoint
    /// Computed target body center after applying paw-hotspot alignment & follow-mode offset.
    public private(set) var targetPosition: CGPoint

    public private(set) var yaw: Double = CatStateMachine.canonicalRestYaw
    public private(set) var targetYaw: Double = CatStateMachine.canonicalRestYaw
    public private(set) var currentClip: CatClip = .idle
    public private(set) var clipTime: Double = 0.0
    public private(set) var idleDuration: Double = 0.0
    public private(set) var isDragging: Bool = false

    /// True while the cat is planted in place turning its head left-right tracking an oscillating cursor.
    public private(set) var isFascinatedTracking: Bool = false
    /// True during the explosive dash immediately after cursor teasing stops.
    public private(set) var isPouncing: Bool = false
    /// True once the cat has finished circling around to the canonical upper-right perch.
    public var isSettledAtCanonicalPerch: Bool { perchState == .settled }
    /// True during the intermediate flat-lidded drowsy sitting phase right before lying down.
    public private(set) var isDrowsySitting: Bool = false

    /// Fast-attack / soft-release pointer velocity (`pt/s`) driving crisp Walk vs Run distinction.
    public private(set) var smoothedPointerSpeed: Double = 0.0
    /// Continuous 3D roll angle (radians) driven directly by scroll wheel / trackpad inertia.
    public private(set) var rollAngle: Double = 0.0
    public private(set) var rollAngularVelocity: Double = 0.0
    /// Smooth curl-in / uncurl-out envelope (`0` = standing, `1` = full 3D rolling ball).
    public private(set) var rollCurl: Double = 0.0

    public var config: CatBehaviorConfig

    /// Roaming rectangle for Desktop pet mode. Non-nil together with `followMode == .pet` enables pet autonomy.
    public var petArea: CGRect? {
        didSet {
            if petArea != oldValue { resetPetModeState() }
        }
    }

    private enum PetStage: Equatable {
        case wandering(goal: CGPoint)
        case settling(remaining: Double)
        case sitting(remaining: Double)
        case fallingAsleep(sleepDuration: Double)
        case sleeping(remaining: Double)
        case acting(remaining: Double)
        case manualWait
    }

    private var petStage: PetStage = .settling(remaining: 1.0)
    private var petWalkSpeed: Double = 76.0

    /// Non-nil while a Pet Agent run drives the cat's motion in Desktop pet mode.
    public var petAgentCue: PetAgentEmbodimentCue? {
        didSet {
            guard petAgentCue != oldValue else { return }
            petAgentGoal = nil
            petAgentDwell = 0
            petAgentActionCooldown = 0
            drowsySitFactor = 0
            switch petAgentCue {
            case .celebrating:
                triggerOneShot(.purrAndTurn, interruptible: true, blendDuration: 0.16)
                pendingCues.append(.purr)
                pendingCues.append(.meow(pitch: 1.12))
            case .searching:
                if activeOneShot == nil, currentClip != .idle, currentClip != .walk {
                    switchClip(to: .idle, blendDuration: 0.25)
                }
            default:
                break
            }
        }
    }

    private var petAgentGoal: CGPoint?
    private var petAgentDwell: Double = 0
    private var petAgentActionCooldown: Double = 0

    private var followMode: CursorFollowMode = .onPointer
    private var pixelsPerUnit: Double = 34.0
    private var clock: Double = 0.0
    private var previousPointerPosition: CGPoint

    private var previousPose: CatPose = .neutralStanding()
    private var lastEvaluatedPose: CatPose = .neutralStanding()
    private var blendProgress: Double = 1.0
    private var activeBlendDuration: Double = 0.10

    private var activeOneShot: CatClip?
    private var isSystemBusy: Bool = false
    private var isRunningMode: Bool = false
    private var runMomentumHold: Double = 0.0
    private var runBankRoll: Double = 0.0
    private var currentChaseSpeed: Double = 0.0

    // Canonical perch & idle lifecycle state (ported from `controller.js` Z/G/X)
    private var perchState: PerchState = .settled
    private var orbitDesiredYaw: Double = CatStateMachine.canonicalRestYaw
    private var yawVelocity: Double = 0.0
    private var yawTurnSign: Double = 0.0
    private var prevGroundPos: (x: Double, z: Double)? = nil
    private var groundVelocity: (x: Double, z: Double) = (0, 0)
    private var smoothedGroundSpeed: Double = 0.0
    private var feet: [FootTrack?] = [nil, nil, nil, nil]
    private var lastFootScalePPU: Double = 34.0
    private var tailTurnLagX: Double = 0.0
    private var tailTurnLagV: Double = 0.0
    private var gazeHeadYaw: Double = 0.0
    private var gazeEyeX: Double = 0.0
    private var gazeEyeY: Double = 0.0
    private var gazeWeight: Double = 1.0
    private var sleepAnchorPointer: CGPoint = .zero
    private var sitAnchorPointer: CGPoint = .zero
    private var standUpAnticTimer: Double = 0.0
    private var drowsySitFactor: Double = 0.0
    private var lieDownEyeCap: Double? = nil

    // Pending click-on-arrival lunge when clicking while cat is far behind cursor
    private var pendingClick: PendingClick?

    // Fascinated laser head-tracking state
    private var fascinatedHeadYaw: Double = 0.0
    private var fascinatedHeadRoll: Double = 0.0
    private var fascinatedStillTimer: Double = 0.0
    private var fascinatedNoReverseTimer: Double = 0.0

    // Left-button drag tracking
    private var isLeftMouseDown: Bool = false
    private var leftDownPointer: CGPoint = .zero
    private var dragSpeed: Double = 0.0

    // Physics-based 3-stage 3D scroll roll state
    private var rollStage: RollStage = .inactive
    private var rollLandingBounce: Double = 0.0
    private var lastScrollWasPrecise: Bool = false
    private var scrollIdleTimer: Double = 0.0
    private var scrollSoundCooldown: Double = 0.0

    // Oscillation / shake detection state
    private var motionSamples: [MotionSample] = []
    private var shakeCooldown: Double = 0.0
    private var volumeMeowCooldown: Double = 0.0
    private var pendingCues: [CatSoundCue] = []

    public init(
        initialPosition: CGPoint = .zero,
        config: CatBehaviorConfig = CatBehaviorConfig(),
        followMode: CursorFollowMode = .onPointer,
        pixelsPerUnit: Double = 34.0
    ) {
        self.pointerPosition = initialPosition
        self.previousPointerPosition = initialPosition
        self.sleepAnchorPointer = initialPosition
        self.sitAnchorPointer = initialPosition
        self.followMode = followMode
        self.pixelsPerUnit = pixelsPerUnit
        self.config = config
        let aligned = Self.computeAlignedBodyCenter(
            pointer: initialPosition,
            clip: .idle,
            yaw: Self.canonicalRestYaw,
            followMode: followMode,
            pixelsPerUnit: pixelsPerUnit
        )
        self.position = aligned
        self.targetPosition = aligned
        self.lastFootScalePPU = pixelsPerUnit
        self.prevGroundPos = screenPosToGroundRig(aligned)
    }

    // MARK: - External Event Inputs

    /// Updates the raw macOS pointer position along with current cursor mode and render scale.
    public func updatePointer(
        _ pointer: CGPoint,
        followMode: CursorFollowMode = .onPointer,
        pixelsPerUnit: Double = 34.0
    ) {
        self.pointerPosition = pointer
        self.followMode = followMode
        self.pixelsPerUnit = pixelsPerUnit
    }

    /// Convenience alias keeping compatibility with simpler callers/tests.
    public func updatePointerTarget(_ newTarget: CGPoint) {
        updatePointer(newTarget, followMode: followMode, pixelsPerUnit: pixelsPerUnit)
    }

    public func handleLeftClick(at point: CGPoint? = nil) {
        guard !isPetModeActive else { return }
        if let point { pointerPosition = point }
        isLeftMouseDown = true
        leftDownPointer = pointerPosition
        isDragging = false
        triggerClickAction(clip: .leftPaw, intensity: 0.72)
    }

    public func handleLeftDrag(to point: CGPoint) {
        guard !isPetModeActive else { return }
        pointerPosition = point
        idleDuration = 0
        isDrowsySitting = false
        isFascinatedTracking = false
        isPouncing = false
        pendingClick = nil
        perchState = .none

        if !isLeftMouseDown {
            isLeftMouseDown = true
            leftDownPointer = point
        }

        let dragDist = hypot(Double(point.x - leftDownPointer.x), Double(point.y - leftDownPointer.y))
        if !isDragging && dragDist >= 6.0 {
            isDragging = true
            activeOneShot = nil
            stopRollImmediately()
            switchClip(to: .drag, blendDuration: 0.06)
        }
    }

    public func handleLeftUp() {
        isLeftMouseDown = false
        if isDragging {
            isDragging = false
            dragSpeed = 0
            perchState = .none
            if currentClip == .drag {
                switchClip(to: .idle)
            }
        }
    }

    public func handleRightClick() {
        guard !isPetModeActive else { return }
        triggerClickAction(clip: .rightPaw, intensity: 0.88)
    }

    public func handleMiddleClick() {
        guard !isPetModeActive else { return }
        triggerClickAction(clip: .bothPaws, intensity: 1.0)
    }

    /// Feeds macOS trackpad (precise pixel) or stepped mouse-wheel deltas into smooth 3-stage 3D rolling.
    public func handleScroll(
        deltaX: Double,
        deltaY: Double,
        isPrecise: Bool = false,
        isMomentum: Bool = false
    ) {
        guard config.reactToScroll else { return }
        guard !isPetModeActive else { return }
        guard !isDragging else { return }
        let primary = abs(deltaY) >= abs(deltaX) ? deltaY : deltaX
        let mag = abs(primary)
        guard mag > (isPrecise ? 0.45 : 0.08) else { return }

        idleDuration = 0
        isDrowsySitting = false
        isFascinatedTracking = false
        isPouncing = false
        pendingClick = nil
        perchState = .none
        scrollIdleTimer = 0.0
        lastScrollWasPrecise = isPrecise

        if !isMomentum {
            if primary > 0 {
                targetYaw = 0.0
            } else {
                targetYaw = (yaw >= 0) ? 1.12 : -1.12
            }
        }

        if isPrecise {
            let deltaRad = primary * 0.054
            rollAngle += deltaRad
            let instVel = min(15.0, max(-15.0, deltaRad * 60.0))
            rollAngularVelocity = rollAngularVelocity * 0.45 + instVel * 0.55
        } else {
            let sign = primary >= 0 ? 1.0 : -1.0
            let stepImpulse = sign * min(12.5, max(6.8, mag * 3.4))
            rollAngularVelocity = min(15.5, max(-15.5, rollAngularVelocity * 0.45 + stepImpulse))
        }

        if activeOneShot != .spinAndFall && activeOneShot != .meow {
            activeOneShot = nil
            if rollStage == .inactive {
                rollStage = .rolling
                rollCurl = 0.0
                rollLandingBounce = 0.0
                if !isPrecise {
                    rollAngle = 0.0
                }
                switchClip(to: .roll)
            } else {
                rollStage = .rolling
                rollLandingBounce = 0.0
                if currentClip != .roll {
                    switchClip(to: .roll)
                }
            }
        }

        if scrollSoundCooldown <= 0 && !isMomentum {
            pendingCues.append(.rollWhoosh)
            scrollSoundCooldown = 0.55
        }
    }

    public func handleVolumeChange(volume: Float, muted: Bool) {
        guard config.reactToVolume else { return }
        idleDuration = 0
        isDrowsySitting = false
        isFascinatedTracking = false
        isPouncing = false
        pendingClick = nil
        if volumeMeowCooldown <= 0 {
            stopRollImmediately()
            if abs(Self.shortestAngleDelta(from: yaw, to: 0)) > 1.7 {
                targetYaw = yaw >= 0 ? 0.45 : -0.45
            }
            triggerOneShot(.meow, interruptible: true)
            let clamped = min(max(volume, 0.0), 1.0)
            let pitch: Float = muted ? 0.76 : (0.82 + clamped * 0.46)
            pendingCues.append(.meow(pitch: pitch))
            volumeMeowCooldown = 0.36
        }
    }

    public func setSystemBusy(_ busy: Bool) {
        isSystemBusy = busy
    }

    /// Manually triggers any clip (used by Menu Bar quick-action bar).
    public func triggerManualClip(_ clip: CatClip) {
        if isPetModeActive { petStage = .manualWait }
        let wasSitting = (currentClip == .sit)
        let priorDrowsyFactor = wasSitting ? drowsySitFactor : 0.0
        idleDuration = 0
        isDrowsySitting = false
        drowsySitFactor = 0.0
        isDragging = false
        isFascinatedTracking = false
        isPouncing = false
        pendingClick = nil
        stopRollImmediately()
        switch clip {
        case .meow:
            triggerOneShot(.meow, interruptible: true)
            pendingCues.append(.meow(pitch: 1.05))
        case .purrAndTurn:
            triggerOneShot(.purrAndTurn, interruptible: true)
            pendingCues.append(.purr)
        case .spinAndFall:
            triggerOneShot(.spinAndFall, interruptible: true)
            pendingCues.append(.spinDizzy)
        case .leftPaw:
            triggerOneShot(.leftPaw, interruptible: true, blendDuration: 0.035)
            pendingCues.append(.pawTap(intensity: 0.75))
        case .rightPaw:
            triggerOneShot(.rightPaw, interruptible: true, blendDuration: 0.035)
            pendingCues.append(.pawTap(intensity: 0.85))
        case .bothPaws:
            triggerOneShot(.bothPaws, interruptible: true, blendDuration: 0.035)
            pendingCues.append(.pawTap(intensity: 1.0))
        case .stretch:
            triggerOneShot(.stretch, interruptible: true)
            pendingCues.append(.wakeStretch)
        case .roll:
            rollStage = .rolling
            rollCurl = 0.0
            rollLandingBounce = 0.0
            scrollIdleTimer = 0
            lastScrollWasPrecise = false
            rollAngle = 0
            rollAngularVelocity = 10.5
            activeOneShot = nil
            switchClip(to: .roll)
            pendingCues.append(.rollWhoosh)
        case .lieDown:
            enterLieDown(fromSitting: wasSitting, drowsyFactor: priorDrowsyFactor)
        case .sleep:
            activeOneShot = nil
            perchState = .settled
            idleDuration = 5.0
            sleepAnchorPointer = pointerPosition
            switchClip(to: .sleep)
        case .loading:
            activeOneShot = nil
            switchClip(to: .loading)
        case .drag:
            isDragging = true
            activeOneShot = nil
            switchClip(to: .drag)
        default:
            activeOneShot = clip.loops ? nil : clip
            switchClip(to: clip)
        }
    }

    // MARK: - Per-Frame Tick

    public func tick(dt rawDt: Double) -> CatFrameSnapshot {
        let dt = min(max(rawDt, 1.0 / 240.0), 0.05)
        clock += dt
        shakeCooldown = max(0, shakeCooldown - dt)
        volumeMeowCooldown = max(0, volumeMeowCooldown - dt)
        scrollSoundCooldown = max(0, scrollSoundCooldown - dt)
        runMomentumHold = max(0, runMomentumHold - dt)
        standUpAnticTimer = max(0, standUpAnticTimer - dt)

        if isPetModeActive, let area = petArea?.standardized {
            return tickPet(dt: dt, area: area)
        }

        // 1. Measure RAW pointer displacement & velocity
        let rawDx = Double(pointerPosition.x - previousPointerPosition.x)
        let rawDy = Double(pointerPosition.y - previousPointerPosition.y)
        let rawStepDist = hypot(rawDx, rawDy)
        let rawPointerSpeed = rawStepDist / dt
        previousPointerPosition = pointerPosition

        // Asymmetric deadzones: sleeping ignores tiny <=8.5pt desk bumps; sitting ignores <=3pt micro-noise!
        let isRestingAsleep = (currentClip == .sleep || currentClip == .lieDown) && activeOneShot == nil && !isDragging && rollStage == .inactive
        let sleepDrift = hypot(Double(pointerPosition.x - sleepAnchorPointer.x), Double(pointerPosition.y - sleepAnchorPointer.y))
        let suppressedBySleepDeadzone = isRestingAsleep && sleepDrift < 8.5

        let isRestingSitting = (currentClip == .sit) && activeOneShot == nil && !isDragging && rollStage == .inactive
        let sitDrift = hypot(Double(pointerPosition.x - sitAnchorPointer.x), Double(pointerPosition.y - sitAnchorPointer.y))
        let suppressedBySitDeadzone = isRestingSitting && sitDrift < 3.0

        let effectivePointerSpeed = (suppressedBySleepDeadzone || suppressedBySitDeadzone) ? 0.0 : rawPointerSpeed
        let effectiveStepDist = (suppressedBySleepDeadzone || suppressedBySitDeadzone) ? 0.0 : rawStepDist

        let velRate = effectivePointerSpeed > smoothedPointerSpeed ? 22.0 : 8.5
        smoothedPointerSpeed += (effectivePointerSpeed - smoothedPointerSpeed) * (1.0 - exp(-velRate * dt))
        if smoothedPointerSpeed < 2.0 { smoothedPointerSpeed = 0 }

        // 2. Oscillation / teasing / shake detection on raw pointer history
        if !isDragging && !suppressedBySleepDeadzone && rollStage == .inactive {
            recordMotionSample(position: pointerPosition, speed: rawPointerSpeed)
            analyzeOscillationAndShake(dt: dt, rawPointerSpeed: rawPointerSpeed)
        } else {
            motionSamples.removeAll(keepingCapacity: true)
            if suppressedBySleepDeadzone {
                isFascinatedTracking = false
            }
        }

        // 3. Handle Sleep wake-up (gentle nudge-and-stop 8.5..26pt -> full open-eyes + deep stretch; >26pt -> immediate chase!)
        if isRestingAsleep && !suppressedBySleepDeadzone && sleepDrift >= 8.5 {
            idleDuration = 0
            isDrowsySitting = false
            perchState = .none
            if sleepDrift > 26.0 {
                // Cursor moved far away: skip lazy stretch and jump directly into pursuit!
                activeOneShot = nil
                isRunningMode = smoothedPointerSpeed > 320.0 || sleepDrift > 65.0
                runMomentumHold = isRunningMode ? 0.22 : 0.0
                switchClip(to: isRunningMode ? .run : .walk, blendDuration: 0.06)
            } else {
                // Gentle small nudge-and-stop (`e1a_s5_16px`, `e1c_s5_10px`): wake in place -> blissful play-bow stretch!
                triggerOneShot(.wakeUp, interruptible: true, blendDuration: 0.08)
                pendingCues.append(.wakeStretch)
            }
        }

        // If user keeps pulling the cursor away (>32pt) DURING the lazy wake-up stretch, abort stretch immediately into chase!
        if activeOneShot == .wakeUp {
            if sleepDrift > 32.0 {
                activeOneShot = nil
                perchState = .none
                isRunningMode = smoothedPointerSpeed > 320.0 || sleepDrift > 68.0
                runMomentumHold = isRunningMode ? 0.20 : 0.0
                switchClip(to: isRunningMode ? .run : .walk, blendDuration: 0.07)
            }
        }

        // 4. Handle Sit micro-move perk-up (`d2_sit4px`, `d2_sit_start`): even a 4pt twitch springs cat onto all fours!
        if isRestingSitting && !suppressedBySitDeadzone && sitDrift >= 3.0 {
            idleDuration = 0
            isDrowsySitting = false
            perchState = .none
            standUpAnticTimer = 0.16
            if rawPointerSpeed > 340.0 {
                isRunningMode = true
                runMomentumHold = 0.20
                switchClip(to: .run, blendDuration: 0.06)
            } else if sitDrift >= 12.0 || rawPointerSpeed > 40.0 {
                switchClip(to: .walk, blendDuration: 0.07)
            } else {
                // Tiny 3..11pt twitch: stand up alertly with flaring tail, then settle again if nothing moves!
                switchClip(to: .idle, blendDuration: 0.06)
            }
        }

        // 5. Advance 3-stage 3D Scroll Roll
        let isRollActive = (rollStage != .inactive)
        if isRollActive {
            advanceScrollRoll(dt: dt)
        }
        let isRollingNow = (rollStage != .inactive)

        // 6. Determine movement intent & perch state
        let isPointerActivelyMoving = effectivePointerSpeed > 22.0 || smoothedPointerSpeed > 24.0 || effectiveStepDist > 1.5
        if isPointerActivelyMoving && activeOneShot != .wakeUp && !isFascinatedTracking {
            perchState = .none
            idleDuration = 0
            isDrowsySitting = false
        }

        // Keep foot world-coordinates coherent if render scale changed
        if abs(pixelsPerUnit - lastFootScalePPU) > 0.1 {
            resetFootTrackers()
            lastFootScalePPU = pixelsPerUnit
        }

        // 7. Compute desired yaw & body position across modes:
        //    (a) Fascinated Head-Tracking (planted in place, head swivels tracking dot!)
        //    (b) Pending Far-Click Lunge (high-speed dash to dot, firing slap on arrival!)
        //    (c) Ground-Plane 3D Orbit to Canonical Perch (`Z` + `G()` from `controller.js`:
        //        orbits smoothly around the cursor dot at fixed paw reach while facing it,
        //        stepping paw-by-paw via `X()` until perched upper-right!)
        //    (d) Normal velocity-clamped elastic chase / action-pinned click & drag
        let prevYaw = yaw
        let scaleFactor = Double(pixelsPerUnit / 34.0)
        let activeClickPin = isDragging || activeOneShot == .leftPaw || activeOneShot == .rightPaw || activeOneShot == .bothPaws
        var useCriticallyDampedYaw = false

        if let pending = pendingClick {
            // Sprint straight toward the dot to execute the click right on top of it (`e3_farclick`)!
            let clickAnchorCenter = Self.computeAlignedBodyCenter(
                pointer: pointerPosition,
                clip: pending.clip,
                yaw: yaw,
                followMode: followMode,
                pixelsPerUnit: pixelsPerUnit
            )
            let dx = Double(clickAnchorCenter.x - position.x)
            let dy = Double(clickAnchorCenter.y - position.y)
            let dist = hypot(dx, dy)
            if dist > 2.0 {
                targetYaw = atan2(dx, -dy)
            }
            let lungeSpeed = max(920.0, min(1650.0, dist * 16.0))
            let step = min(dist, lungeSpeed * dt)
            if dist > 0.1 {
                position = CGPoint(
                    x: position.x + CGFloat((dx / dist) * step),
                    y: position.y + CGFloat((dy / dist) * step)
                )
            }
            targetPosition = clickAnchorCenter
            let updatedElapsed = pending.elapsed + dt
            let remaining = hypot(Double(clickAnchorCenter.x - position.x), Double(clickAnchorCenter.y - position.y))
            if remaining <= 22.0 || updatedElapsed >= 0.26 {
                pendingClick = nil
                position = clickAnchorCenter
                triggerOneShot(pending.clip, interruptible: true, blendDuration: 0.03)
                pendingCues.append(.pawTap(intensity: pending.tapIntensity))
            } else {
                pendingClick = PendingClick(clip: pending.clip, tapIntensity: pending.tapIntensity, elapsed: updatedElapsed)
                isRunningMode = true
                if currentClip != .run {
                    switchClip(to: .run, blendDuration: 0.05)
                }
            }
        } else if isFascinatedTracking {
            // Planted in place! Brake body velocity smoothly to 0 and swivel HEAD to track cursor!
            currentChaseSpeed *= exp(-22.0 * dt)
            targetPosition = position
            let toCursorX = Double(pointerPosition.x - position.x)
            let toCursorY = Double(pointerPosition.y - position.y)
            let toCursorDist = hypot(toCursorX, toCursorY)
            if toCursorDist > 6.0 {
                let cursorBearing = atan2(toCursorX, -toCursorY)
                let relYaw = Self.shortestAngleDelta(from: yaw, to: cursorBearing)
                let clampedHead = min(0.95, max(-0.95, relYaw))
                fascinatedHeadYaw += (clampedHead - fascinatedHeadYaw) * (1.0 - exp(-24.0 * dt))
                let desiredRoll = min(0.14, max(-0.14, -relYaw * 0.14))
                fascinatedHeadRoll += (desiredRoll - fascinatedHeadRoll) * (1.0 - exp(-18.0 * dt))
                // Gentle body yaw assist only if cursor swings behind our neck limits
                if abs(relYaw) > 1.12 {
                    targetYaw = Self.wrapAngle(yaw + (relYaw > 0 ? 0.35 : -0.35))
                } else {
                    targetYaw = yaw
                }
            }
        } else if perchState == .walkingToPerch && !activeClickPin && !isRollingNow && activeOneShot == nil {
            // Exact `controller.js` `Z` + `G()` ground-plane orbit around cursor dot:
            // Angular speed `95 / reach` (~2.27 rad/s), keeping gaze & paws aimed at the cursor
            // on the true 3D ground ellipse while `X()` steps each paw cleanly one by one!
            fascinatedHeadYaw *= exp(-14.0 * dt)
            fascinatedHeadRoll *= exp(-14.0 * dt)
            currentChaseSpeed = 0
            useCriticallyDampedYaw = true

            let orbitAngularSpeed = 95.0 / CatRigSpec.pawReachRigUnits
            let rem = Self.shortestAngleDelta(from: orbitDesiredYaw, to: Self.canonicalRestYaw)
            let maxStep = orbitAngularSpeed * dt
            if abs(rem) <= maxStep {
                orbitDesiredYaw = Self.canonicalRestYaw
            } else {
                orbitDesiredYaw = Self.wrapAngle(orbitDesiredYaw + (rem >= 0 ? maxStep : -maxStep))
            }
            targetYaw = orbitDesiredYaw

            // Advance yaw using the exact critically damped spring (`turn = 21, turnMax = 17`)
            advanceYawCriticallyDamped(toward: targetYaw, dt: dt)

            let ptrG = pointerToGroundRig(pointerPosition)
            let curG = screenPosToGroundRig(position)
            let goalX = ptrG.x - CatRigSpec.pawReachRigUnits * sin(yaw)
            let goalZ = ptrG.z - CatRigSpec.pawReachRigUnits * cos(yaw)
            let dx = goalX - curG.x
            let dz = goalZ - curG.z
            let dist = hypot(dx, dz)
            let moveFrac = dist > 1e-6 ? min(1.0, (700.0 * dt) / dist) : 1.0
            let nextX = curG.x + dx * moveFrac
            let nextZ = curG.z + dz * moveFrac
            position = groundRigToScreenPos(nextX, nextZ)

            let perchPos = canonicalPerchCenter(for: pointerPosition)
            targetPosition = perchPos
            let yawErr = abs(Self.shortestAngleDelta(from: yaw, to: Self.canonicalRestYaw))
            let perchDist = hypot(Double(perchPos.x - position.x), Double(perchPos.y - position.y))
            if yawErr < 0.035 && perchDist < 2.2 {
                perchState = .settled
                targetYaw = Self.canonicalRestYaw
                orbitDesiredYaw = Self.canonicalRestYaw
                // Leave ~0.5s calm upright settling before blending smoothly into Sit
                idleDuration = max(idleDuration, 0.50)
            }
        } else {
            // Decay any leftover head-track offsets smoothly back to 0
            fascinatedHeadYaw *= exp(-14.0 * dt)
            fascinatedHeadRoll *= exp(-14.0 * dt)

            // Update facing yaw from travel direction when moving
            if !suppressedBySleepDeadzone && !suppressedBySitDeadzone && activeOneShot != .wakeUp {
                if effectiveStepDist > 1.2 {
                    targetYaw = atan2(rawDx, -rawDy)
                } else if perchState == .settled {
                    targetYaw = Self.canonicalRestYaw
                } else {
                    let ptrG = pointerToGroundRig(pointerPosition)
                    let curG = screenPosToGroundRig(position)
                    let toPtrX = ptrG.x - curG.x
                    let toPtrZ = ptrG.z - curG.z
                    if hypot(toPtrX, toPtrZ) > CatRigSpec.pawReachRigUnits * 0.45 && !isRollingNow {
                        targetYaw = atan2(toPtrX, toPtrZ)
                    }
                }
            }

            // Always align anchor to CURRENT `yaw` (never jump directly to `canonicalRestYaw`)
            targetPosition = Self.computeAlignedBodyCenter(
                pointer: pointerPosition,
                clip: currentClip,
                yaw: yaw,
                followMode: followMode,
                pixelsPerUnit: pixelsPerUnit
            )

            // Freeze body position during sleep deadzone or in-place wake-up stretch
            if !suppressedBySleepDeadzone && activeOneShot != .wakeUp {
                let bodyDx = Double(targetPosition.x - position.x)
                let bodyDy = Double(targetPosition.y - position.y)
                let bodyDist = hypot(bodyDx, bodyDy)

                if activeClickPin {
                    // Razor-tight pinning on clicks & drags so paw strikes & clutches stay dead-center on dot!
                    let alpha = 1.0 - exp(-42.0 * dt)
                    if bodyDist < 0.2 {
                        position = targetPosition
                    } else {
                        position = CGPoint(
                            x: position.x + CGFloat(bodyDx * alpha),
                            y: position.y + CGFloat(bodyDy * alpha)
                        )
                    }
                    currentChaseSpeed = 0
                } else if bodyDist < 0.35 {
                    position = targetPosition
                    currentChaseSpeed = 0
                    if isPouncing { isPouncing = false }
                } else {
                    // Velocity-clamped elastic chase physics (genuinely runs across screen to catch up!)
                    let maxSpeed: Double
                    if isPouncing {
                        maxSpeed = 1080.0 * scaleFactor
                    } else if isRunningMode {
                        maxSpeed = max(680.0, min(980.0, 520.0 + bodyDist * 2.2)) * scaleFactor
                    } else {
                        maxSpeed = max(230.0, min(370.0, 150.0 + bodyDist * 4.5)) * scaleFactor
                    }
                    let arrivalGain = (isRunningMode || isPouncing) ? 11.5 : 10.5
                    let desiredSpeed = min(maxSpeed, bodyDist * arrivalGain)
                    let accelRate = desiredSpeed > currentChaseSpeed ? 18.0 : 22.0
                    currentChaseSpeed += (desiredSpeed - currentChaseSpeed) * (1.0 - exp(-accelRate * dt))
                    let step = min(bodyDist, currentChaseSpeed * dt)
                    position = CGPoint(
                        x: position.x + CGFloat((bodyDx / bodyDist) * step),
                        y: position.y + CGFloat((bodyDy / bodyDist) * step)
                    )
                    if isPouncing && (bodyDist - step) < 12.0 {
                        isPouncing = false
                    }
                }
            }
        }

        // Smooth 360° yaw tracking (skip when critically damped orbit already integrated yaw)
        if !useCriticallyDampedYaw {
            let yawDelta = Self.shortestAngleDelta(from: yaw, to: targetYaw)
            let yawRateGain: Double = isDragging ? 13.0 : (isFascinatedTracking ? 4.5 : 15.0)
            yaw = Self.wrapAngle(yaw + yawDelta * (1.0 - exp(-yawRateGain * dt)))
            yawVelocity = Self.shortestAngleDelta(from: prevYaw, to: yaw) / dt
        }

        // 8. Recompute body distance & locomotion / perch / idle state arbitration
        let bodyDistAfterStep = hypot(Double(targetPosition.x - position.x), Double(targetPosition.y - position.y))
        let isChasing = !suppressedBySleepDeadzone && !suppressedBySitDeadzone && !isFascinatedTracking && perchState != .walkingToPerch && (
            isPointerActivelyMoving || bodyDistAfterStep > 4.2 || isPouncing
        )

        if isDragging {
            dragSpeed += (rawPointerSpeed - dragSpeed) * (1.0 - exp(-14.0 * dt))
        }

        // Walk vs Run hysteresis
        if isChasing && !isDragging && !isRollingNow && perchState != .walkingToPerch {
            if isPouncing {
                isRunningMode = true
            } else if !isRunningMode && (smoothedPointerSpeed >= 340.0 || bodyDistAfterStep >= 48.0) {
                isRunningMode = true
                runMomentumHold = 0.22
            } else if isRunningMode && smoothedPointerSpeed < 185.0 && bodyDistAfterStep < 18.0 && runMomentumHold <= 0 {
                isRunningMode = false
            }
        } else if !isChasing && !isPouncing {
            if runMomentumHold <= 0 {
                isRunningMode = false
            }
        }

        // Motion-to-Still Perch state machine (`dwell` -> `walkingToPerch` -> `settled`)
        // Mirrors `controller.js`: wait `faceAfter` (~0.42s), then step smoothly around to upper-right!
        if !isChasing && !isDragging && !isRollingNow && !isFascinatedTracking && pendingClick == nil && activeOneShot == nil && !isRestingAsleep {
            switch perchState {
            case .none:
                let perchPos = canonicalPerchCenter(for: pointerPosition)
                let distToPerch = hypot(Double(perchPos.x - position.x), Double(perchPos.y - position.y))
                let yawErr = abs(Self.shortestAngleDelta(from: yaw, to: Self.canonicalRestYaw))
                if distToPerch < 4.5 && yawErr < 0.16 {
                    // Already facing the canonical upper-right perch: settle directly without unnecessary walk-around
                    perchState = .settled
                    targetYaw = Self.canonicalRestYaw
                    orbitDesiredYaw = Self.canonicalRestYaw
                } else {
                    perchState = .dwell(0.0)
                }
            case .dwell(let elapsed):
                let next = elapsed + dt
                if next >= 0.42 {
                    perchState = .walkingToPerch
                    orbitDesiredYaw = yaw
                    yawVelocity = 0
                } else {
                    perchState = .dwell(next)
                }
            case .walkingToPerch:
                break
            case .settled:
                idleDuration += dt
            }
        } else if isRestingAsleep && perchState == .settled {
            idleDuration += dt
        }

        // Playback speed scaling
        let playbackRate: Double
        switch currentClip {
        case .walk:
            if perchState == .walkingToPerch {
                playbackRate = 1.0
            } else {
                playbackRate = min(1.55, max(0.75, max(smoothedPointerSpeed, currentChaseSpeed) / 210.0))
            }
        case .run:
            playbackRate = min(2.15, max(1.10, max(smoothedPointerSpeed, currentChaseSpeed) / 520.0))
        case .drag:
            playbackRate = rawStepDist > 0.35 ? min(2.0, max(0.75, dragSpeed / 260.0)) : 0.18
        default:
            playbackRate = 1.0
        }


        // Priority arbitration: Drag > PendingClick > One-Shot > Scroll Roll > Fascinated Watch > Perch Walk > Busy > Locomotion/Idle
        // Note: during `.walkingToPerch`, we report `.walk` (matching `controller.js` `Z ? "walk" : lA`)
        // while evaluating the calm upright `idle` pose driven by world-space IK foot-stepping (`X()`),
        // so the kitten genuinely steps paw-by-paw around the cursor to the upper-right!
        if isDragging {
            if currentClip != .drag { switchClip(to: .drag) }
        } else if pendingClick != nil {
            if currentClip != .run { switchClip(to: .run, blendDuration: 0.05) }
        } else if let oneShot = activeOneShot {
            if clipTime >= oneShot.duration {
                activeOneShot = nil
                if oneShot == .lieDown {
                    sleepAnchorPointer = pointerPosition
                    switchClip(to: .sleep)
                } else if oneShot == .wakeUp {
                    perchState = .none
                    selectLocomotionOrIdleClip(isMoving: isChasing)
                } else {
                    selectLocomotionOrIdleClip(isMoving: isChasing)
                }
            }
        } else if isRollingNow {
            if currentClip != .roll { switchClip(to: .roll) }
        } else if isFascinatedTracking {
            if currentClip != .idle { switchClip(to: .idle, blendDuration: 0.07) }
        } else if perchState == .walkingToPerch {
            if currentClip != .walk { switchClip(to: .walk, blendDuration: 0.14) }
        } else if isSystemBusy && !isChasing {
            if currentClip != .loading { switchClip(to: .loading, blendDuration: 0.30) }
        } else {
            selectLocomotionOrIdleClip(isMoving: isChasing)
        }

        return renderSnapshot(dt: dt, playbackRate: playbackRate, isChasing: isChasing, prevYaw: prevYaw)
    }

    /// Shared tail of `tick`: advances clip time, evaluates & blends the 3D pose, and applies
    /// gaze follow-through and world-space IK foot pinning before emitting the frame snapshot.
    private func renderSnapshot(dt: Double, playbackRate: Double, isChasing: Bool, prevYaw: Double) -> CatFrameSnapshot {
        let prevGround = prevGroundPos ?? screenPosToGroundRig(position)
        let isRollingNow = (rollStage != .inactive)
        let instantYawRate = Self.shortestAngleDelta(from: prevYaw, to: yaw) / dt

        // Measure 3D ground-plane velocity for foot-pinning & body-inertia follow-through
        let curGround = screenPosToGroundRig(position)
        let gxVel = (curGround.x - prevGround.x) / dt
        let gzVel = (curGround.z - prevGround.z) / dt
        // Guard against discontinuous teleport jumps
        if hypot(curGround.x - prevGround.x, curGround.z - prevGround.z) > 180.0 {
            resetFootTrackers()
            groundVelocity = (0, 0)
        } else {
            groundVelocity = (gxVel, gzVel)
        }
        prevGroundPos = curGround
        let cYaw = cos(yaw), sYaw = sin(yaw)
        let fwdVel = groundVelocity.x * sYaw + groundVelocity.z * cYaw
        let latVel = groundVelocity.x * cYaw - groundVelocity.z * sYaw
        let instSpeed = hypot(fwdVel, 0.45 * latVel)
        smoothedGroundSpeed += (instSpeed - smoothedGroundSpeed) * (1.0 - exp(-dt / 0.045))

        clipTime += dt * playbackRate

        // 9. Evaluate 3D pose & layer expressive micro-behaviors
        let progress: Double
        var rawPose: CatPose
        if currentClip == .roll && isRollingNow {
            let tau = .pi * 2.0
            let norm = (rollAngle / tau).truncatingRemainder(dividingBy: 1.0)
            progress = norm < 0 ? norm + 1.0 : norm
            rawPose = CatAnimations.evaluateRoll(
                angle: rollAngle,
                curl: rollCurl,
                landingBounce: rollLandingBounce
            )
        } else if perchState == .walkingToPerch && currentClip == .walk {
            // Exact `controller.js` `Z` behavior: calm upright idle body + procedural paw-by-paw stepping (`X()`)!
            progress = clipTime / max(0.01, CatClip.idle.duration)
            rawPose = CatAnimations.evaluate(clip: .idle, progress: progress, yaw: yaw, ambientTime: clock)
        } else {
            progress = clipTime / max(0.01, currentClip.duration)
            rawPose = CatAnimations.evaluate(clip: currentClip, progress: progress, yaw: yaw, ambientTime: clock)
        }

        // Layer 1: Smooth drowsy half-lidded Sit expression and seamless eyelid carry-over into Lie down
        if currentClip == .sit && drowsySitFactor > 0.001 {
            let maxOpen = 1.0 - 0.58 * drowsySitFactor
            rawPose.eyes.open = min(rawPose.eyes.open, maxOpen)
            rawPose.head.pitch += 4.0 * CatPose.deg * drowsySitFactor
        } else if currentClip == .lieDown, let eyeCap = lieDownEyeCap {
            rawPose.eyes.open = min(rawPose.eyes.open, eyeCap)
        }

        // Layer 2: Sit -> Stand-up spring anticipation
        if standUpAnticTimer > 0 && (currentClip == .idle || currentClip == .walk) && perchState != .walkingToPerch {
            let w = sin((standUpAnticTimer / 0.16) * .pi)
            let antic = CatAnimations.evaluateSitStandUpAnticipation(weight: w)
            rawPose = CatAnimations.blend(rawPose, antic, weight: w * 0.78)
        }

        // Layer 3: Fascinated laser head-tracking (planted alert stance + lively swiveling head & gaze)
        if abs(fascinatedHeadYaw) > 0.01 || isFascinatedTracking {
            let trackBlend = isFascinatedTracking ? 1.0 : min(1.0, abs(fascinatedHeadYaw) * 2.5)
            rawPose.head.yaw += fascinatedHeadYaw
            rawPose.head.roll += fascinatedHeadRoll
            rawPose.eyes.lookX = min(1.0, max(-1.0, rawPose.eyes.lookX + fascinatedHeadYaw * 1.1))
            if isFascinatedTracking {
                rawPose.chest.y -= 2.2 * trackBlend
                rawPose.head.y -= 1.8 * trackBlend
                rawPose.head.pitch += 3.5 * CatPose.deg * trackBlend
                rawPose.eyes.open = 1.0
                rawPose.tail.side += 18.0 * CatPose.deg * sin(clock * 6.5) * trackBlend
                rawPose.tail.curlSide += 28.0 * CatPose.deg * sin(clock * 6.5 - 0.8) * trackBlend
            }
        }

        // Layer 4: Subtle banking lean into turns when sprinting
        let targetBank = (currentClip == .run) ? min(0.20, max(-0.20, -instantYawRate * 0.028)) : 0.0
        runBankRoll += (targetBank - runBankRoll) * (1.0 - exp(-12.0 * dt))
        if abs(runBankRoll) > 0.002 {
            rawPose.root.roll += runBankRoll
        }

        if blendProgress < 1.0 {
            blendProgress = min(1.0, blendProgress + dt / max(0.02, activeBlendDuration))
        }
        // Smooth C2 quintic easing for silky Sit / Idle / Walk transitions (matches `controller.js` `lV`)
        let easedBlend = smoothQuintic(blendProgress)
        var finalPose = CatAnimations.blend(previousPose, rawPose, weight: easedBlend)
        // Store pre-overlay pose for future blend transitions (matches `controller.js` `_q.set(Xq)` before `MA`/`X`)
        lastEvaluatedPose = finalPose

        // Layer 5: Subtle cursor gaze + tail turn follow-through (`MA()` in `controller.js`)
        applyGazeAndInertia(&finalPose, dt: dt, groundPos: curGround, yawVel: instantYawRate)

        // Layer 6: World-space IK foot-pinning & procedural step-by-step walking (`X()` in `controller.js`)
        applyFootPinning(
            &finalPose,
            dt: dt,
            groundPos: curGround,
            groundVel: groundVelocity,
            yawVel: instantYawRate,
            isChasing: isChasing
        )

        let emitted = pendingCues
        pendingCues.removeAll(keepingCapacity: true)

        return CatFrameSnapshot(
            position: position,
            yaw: yaw,
            clip: currentClip,
            progress: currentClip.loops
                ? ((progress.truncatingRemainder(dividingBy: 1.0)) + 1.0).truncatingRemainder(dividingBy: 1.0)
                : min(max(progress, 0.0), 1.0),
            pose: finalPose,
            soundCues: emitted
        )
    }

    // MARK: - Helpers

    /// Computes the render-box center that places the cat's front paw contact zone directly on `pointer`.
    public static func computeAlignedBodyCenter(
        pointer: CGPoint,
        clip: CatClip,
        yaw: Double,
        followMode: CursorFollowMode,
        pixelsPerUnit: Double
    ) -> CGPoint {
        let anchor3D = CatProjection.pawContactAnchor(for: clip)
        let pawOffset = CatProjection.screenOffsetFromCenter(
            localPoint: anchor3D,
            yaw: yaw,
            pixelsPerUnit: pixelsPerUnit
        )
        let extra = followMode.offsetPoints
        let scaleFactor = CGFloat(pixelsPerUnit / 34.0)
        return CGPoint(
            x: pointer.x - pawOffset.x + extra.x * scaleFactor,
            y: pointer.y - pawOffset.y + extra.y * scaleFactor
        )
    }

    /// Returns the canonical upper-right resting body center for `pointer`.
    public func canonicalPerchCenter(for pointer: CGPoint) -> CGPoint {
        Self.computeAlignedBodyCenter(
            pointer: pointer,
            clip: .idle,
            yaw: Self.canonicalRestYaw,
            followMode: followMode,
            pixelsPerUnit: pixelsPerUnit
        )
    }

    private func effectiveOrbitCenter(for pointer: CGPoint) -> CGPoint {
        let extra = followMode.offsetPoints
        let scaleFactor = CGFloat(pixelsPerUnit / 34.0)
        return CGPoint(x: pointer.x + extra.x * scaleFactor, y: pointer.y + extra.y * scaleFactor)
    }

    private func triggerClickAction(clip: CatClip, intensity: Float) {
        idleDuration = 0
        isDrowsySitting = false
        isFascinatedTracking = false
        isPouncing = false
        perchState = .none
        stopRollImmediately()

        let clickCenter = Self.computeAlignedBodyCenter(
            pointer: pointerPosition,
            clip: clip,
            yaw: yaw,
            followMode: followMode,
            pixelsPerUnit: pixelsPerUnit
        )
        let dist = hypot(Double(clickCenter.x - position.x), Double(clickCenter.y - position.y))
        if dist > 42.0 {
            // Far-away click (`e3_farclick`): dash straight to the dot and strike on arrival!
            activeOneShot = nil
            pendingClick = PendingClick(clip: clip, tapIntensity: intensity, elapsed: 0)
            isRunningMode = true
            switchClip(to: .run, blendDuration: 0.04)
        } else {
            // Immediate snappy slap (even from deep sleep — 20ms startle snap `d1_lc_sleep`!)
            pendingClick = nil
            triggerOneShot(clip, interruptible: true, blendDuration: 0.03)
            pendingCues.append(.pawTap(intensity: intensity))
        }
    }

    private func advanceScrollRoll(dt: Double) {
        scrollIdleTimer += dt
        switch rollStage {
        case .rolling:
            rollCurl = min(1.0, rollCurl + dt / 0.11)
            if !lastScrollWasPrecise {
                rollAngle += rollAngularVelocity * dt
                let damping = scrollIdleTimer > 0.06 ? 5.2 : 2.2
                rollAngularVelocity *= exp(-damping * dt)
            } else {
                if scrollIdleTimer > 0.025 {
                    rollAngle += rollAngularVelocity * dt * 0.45
                    rollAngularVelocity *= exp(-9.5 * dt)
                }
            }
            let idleCutoff = lastScrollWasPrecise ? 0.12 : 0.14
            if scrollIdleTimer > idleCutoff && abs(rollAngularVelocity) < 2.2 {
                rollStage = .settling
            }

        case .settling:
            rollCurl = min(1.0, rollCurl + dt / 0.11)
            let tau = .pi * 2.0
            let nearestUpright = (rollAngle / tau).rounded() * tau
            let err = nearestUpright - rollAngle
            rollAngle += err * (1.0 - exp(-15.0 * dt))
            rollAngularVelocity *= exp(-12.0 * dt)
            if abs(err) < 0.10 {
                rollAngle = nearestUpright
                rollAngularVelocity = 0
                rollStage = .uncurling
                rollLandingBounce = 0.0
            }

        case .uncurling:
            rollCurl = max(0.0, rollCurl - dt / 0.17)
            rollLandingBounce = min(1.0, rollLandingBounce + dt / 0.17)
            if rollCurl <= 0.001 {
                rollStage = .inactive
                rollAngle = 0
                rollAngularVelocity = 0
                rollLandingBounce = 0
            }

        case .inactive:
            break
        }
    }

    private func selectLocomotionOrIdleClip(isMoving: Bool) {
        if isMoving {
            isDrowsySitting = false
            let desired: CatClip = isRunningMode ? .run : .walk
            if currentClip != desired {
                switchClip(to: desired)
            }
            return
        }

        if config.idleSleepEnabled && perchState == .settled {
            if currentClip == .sleep {
                isDrowsySitting = false
                drowsySitFactor = 0.0
                return
            }
            if idleDuration >= 3.6 {
                let wasSitting = (currentClip == .sit)
                let priorDrowsyFactor = wasSitting ? drowsySitFactor : 0.0
                isDrowsySitting = false
                drowsySitFactor = 0.0
                sleepAnchorPointer = pointerPosition
                enterLieDown(fromSitting: wasSitting, drowsyFactor: priorDrowsyFactor)
                return
            }
            if idleDuration >= 1.0 {
                isDrowsySitting = idleDuration >= 2.5
                drowsySitFactor = smoothstep(2.35, 2.75, idleDuration)
                if currentClip != .sit {
                    sitAnchorPointer = pointerPosition
                    switchClip(to: .sit, blendDuration: 0.34)
                }
                return
            }
        }

        isDrowsySitting = false
        drowsySitFactor = 0.0
        if currentClip != .idle {
            switchClip(to: .idle)
        }
    }

    private func enterLieDown(fromSitting: Bool, drowsyFactor: Double) {
        let startProgress = fromSitting ? CatAnimations.lieDownSeatedProgress : 0.0
        let eyeCap: Double? = (fromSitting && drowsyFactor > 0.01) ? (1.0 - 0.58 * drowsyFactor) : nil
        triggerOneShot(
            .lieDown,
            interruptible: true,
            blendDuration: fromSitting ? 0.18 : 0.10,
            initialClipTime: startProgress * CatClip.lieDown.duration
        )
        lieDownEyeCap = eyeCap
    }

    private func stopRollImmediately() {
        rollStage = .inactive
        rollCurl = 0
        rollAngle = 0
        rollAngularVelocity = 0
        rollLandingBounce = 0
        scrollIdleTimer = 0
    }

    private func triggerOneShot(
        _ clip: CatClip,
        interruptible: Bool,
        blendDuration: Double = 0.10,
        initialClipTime: Double = 0.0
    ) {
        if !interruptible && activeOneShot != nil { return }
        activeOneShot = clip
        switchClip(to: clip, blendDuration: blendDuration, initialClipTime: initialClipTime)
    }

    private func switchClip(
        to newClip: CatClip,
        blendDuration: Double = 0.10,
        initialClipTime: Double = 0.0
    ) {
        previousPose = lastEvaluatedPose
        blendProgress = 0.0
        activeBlendDuration = blendDuration
        if newClip != .sit {
            drowsySitFactor = 0.0
        }
        if newClip != .lieDown {
            lieDownEyeCap = nil
        }
        currentClip = newClip
        clipTime = initialClipTime
    }

    private func recordMotionSample(position: CGPoint, speed: Double) {
        motionSamples.append(MotionSample(time: clock, position: position, speed: speed))
        let cutoff = clock - 0.62
        while let first = motionSamples.first, first.time < cutoff {
            motionSamples.removeFirst()
        }
    }

    /// 3-tier back-and-forth oscillation analyzer:
    /// 1. Frantic high-speed shake -> `Spin and fall` (dizzy stars)
    /// 2. Tight gentle rub over cat -> `Purr and turn` (hearts & purring)
    /// 3. Wide medium-fast left-right teasing -> `Fascinated Head-Tracking` (planted body + head tracks cursor -> pounces on stop!)
    private func analyzeOscillationAndShake(dt: Double, rawPointerSpeed: Double) {
        // Check exit condition first if already in fascinated head-tracking mode!
        if isFascinatedTracking {
            if rawPointerSpeed < 48.0 {
                fascinatedStillTimer += dt
            } else {
                fascinatedStillTimer = 0
            }

            let distToCursor = hypot(Double(pointerPosition.x - position.x), Double(pointerPosition.y - position.y))
            // Exit immediately into explosive pounce once cursor stops waving (or leaves far without reversing)!
            if fascinatedStillTimer >= 0.085 || (distToCursor > 360.0 && fascinatedNoReverseTimer > 0.30) {
                isFascinatedTracking = false
                fascinatedStillTimer = 0
                fascinatedNoReverseTimer = 0
                motionSamples.removeAll(keepingCapacity: true)
                perchState = .none
                if distToCursor >= 24.0 {
                    isPouncing = true
                    isRunningMode = true
                    runMomentumHold = 0.28
                    switchClip(to: .run, blendDuration: 0.05)
                }
                return
            }
        }

        guard activeOneShot != .spinAndFall && activeOneShot != .purrAndTurn else { return }
        guard motionSamples.count >= 6 else { return }

        var reversals = 0
        var lastDir: CGVector?
        var totalPath: Double = 0
        var lastStrokeStart = motionSamples[0].position
        var minX = Double(motionSamples[0].position.x)
        var maxX = minX
        var minY = Double(motionSamples[0].position.y)
        var maxY = minY

        for i in 1..<motionSamples.count {
            let prev = motionSamples[i - 1]
            let curr = motionSamples[i]
            let cx = Double(curr.position.x)
            let cy = Double(curr.position.y)
            minX = min(minX, cx); maxX = max(maxX, cx)
            minY = min(minY, cy); maxY = max(maxY, cy)

            let segX = cx - Double(prev.position.x)
            let segY = cy - Double(prev.position.y)
            totalPath += hypot(segX, segY)

            let strokeX = cx - Double(lastStrokeStart.x)
            let strokeY = cy - Double(lastStrokeStart.y)
            let strokeLen = hypot(strokeX, strokeY)
            if strokeLen >= 16.0 {
                let dir = CGVector(dx: strokeX / strokeLen, dy: strokeY / strokeLen)
                if let prevDir = lastDir {
                    let dot = Double(prevDir.dx * dir.dx + prevDir.dy * dir.dy)
                    if dot < -0.45 {
                        reversals += 1
                    }
                }
                lastDir = dir
                lastStrokeStart = curr.position
            }
        }

        if isFascinatedTracking {
            if reversals >= 1 {
                fascinatedNoReverseTimer = 0
            } else {
                fascinatedNoReverseTimer += dt
            }
        }

        let span = max(0.15, motionSamples.last!.time - motionSamples.first!.time)
        let avgSpeed = totalPath / span
        let oscSpan = hypot(maxX - minX, maxY - minY)

        // Tier 3: Vigorous frantic shake -> Spin and fall (can upgrade even out of fascinated watch!)
        if config.reactToShake && shakeCooldown <= 0 && reversals >= 4 && totalPath >= 520.0 && avgSpeed >= 1350.0 {
            shakeCooldown = 2.2
            isFascinatedTracking = false
            isPouncing = false
            stopRollImmediately()
            motionSamples.removeAll(keepingCapacity: true)
            triggerOneShot(.spinAndFall, interruptible: true)
            pendingCues.append(.spinDizzy)
            return
        }

        // Tier 1: Tight small rub over the cat -> Purr and turn
        if config.reactToShake && shakeCooldown <= 0 && !isFascinatedTracking &&
            reversals >= 3 && oscSpan <= 80.0 && totalPath >= 120.0 && totalPath < 520.0 && avgSpeed >= 220.0 {
            shakeCooldown = 2.0
            stopRollImmediately()
            motionSamples.removeAll(keepingCapacity: true)
            triggerOneShot(.purrAndTurn, interruptible: true)
            pendingCues.append(.purr)
            return
        }

        // Tier 2: Wider medium-fast left-right teasing -> Planted Fascinated Head-Tracking (`sheet_G` row 1!)
        if !isFascinatedTracking && shakeCooldown <= 0 && activeOneShot == nil &&
            reversals >= 2 && oscSpan >= 85.0 && avgSpeed >= 360.0 && avgSpeed < 1450.0 {
            isFascinatedTracking = true
            isPouncing = false
            isRunningMode = false
            perchState = .none
            idleDuration = 0
            isDrowsySitting = false
            fascinatedStillTimer = 0
            fascinatedNoReverseTimer = 0
            // Bias planted stance toward viewer-front 3/4 so both golden eyes clearly track left & right!
            if abs(Self.shortestAngleDelta(from: yaw, to: 0)) > 1.35 {
                targetYaw = yaw >= 0 ? 0.35 : -0.35
            }
            switchClip(to: .idle, blendDuration: 0.08)
        }
    }

    // MARK: - Ground-Plane Kinematics, Foot-Pinning (`X()`) & Gaze (`MA()`)

    private func screenPosToGroundRig(_ screenCenter: CGPoint) -> (x: Double, z: Double) {
        let rigS = CatProjection.rigScale(for: pixelsPerUnit)
        let sinE = CatRigSpec.sinElev
        let anchorY = Double(screenCenter.y) - pixelsPerUnit * CatProjection.renderAnchorYFactor
        return (Double(screenCenter.x) / rigS, -anchorY / (rigS * sinE))
    }

    private func groundRigToScreenPos(_ gx: Double, _ gz: Double) -> CGPoint {
        let rigS = CatProjection.rigScale(for: pixelsPerUnit)
        let sinE = CatRigSpec.sinElev
        let anchorX = gx * rigS
        let anchorY = -gz * rigS * sinE
        return CGPoint(x: anchorX, y: anchorY + pixelsPerUnit * CatProjection.renderAnchorYFactor)
    }

    private func pointerToGroundRig(_ pointer: CGPoint) -> (x: Double, z: Double) {
        let extra = followMode.offsetPoints
        let scaleFactor = CGFloat(pixelsPerUnit / 34.0)
        let targetPt = CGPoint(x: pointer.x + extra.x * scaleFactor, y: pointer.y + extra.y * scaleFactor)
        let rigS = CatProjection.rigScale(for: pixelsPerUnit)
        let sinE = CatRigSpec.sinElev
        return (Double(targetPt.x) / rigS, -Double(targetPt.y) / (rigS * sinE))
    }

    private func resetFootTrackers() {
        feet = [nil, nil, nil, nil]
    }

    /// Critically damped yaw spring ported from `controller.js` (`G()`, `pA.turn = 21, turnMax = 17`).
    private func advanceYawCriticallyDamped(toward goal: Double, dt: Double) {
        var delta = Self.shortestAngleDelta(from: yaw, to: goal)
        if abs(delta) > 2.6 && yawTurnSign == 0 {
            yawTurnSign = sin(yaw) > 0 ? -1.0 : 1.0
        }
        if abs(delta) > 2.4 && yawTurnSign != 0 && (delta >= 0 ? 1.0 : -1.0) != yawTurnSign {
            delta += (.pi * 2.0) * yawTurnSign
        } else {
            yawTurnSign = abs(delta) > 0.6 ? (delta >= 0 ? 1.0 : -1.0) : 0.0
        }
        let turnGain = 21.0
        let accel = turnGain * turnGain * delta - 2.0 * turnGain * yawVelocity
        yawVelocity = min(17.0, max(-17.0, yawVelocity + accel * dt))
        yaw = Self.wrapAngle(yaw + yawVelocity * dt)
    }

    @inline(__always)
    private func smoothQuintic(_ x: Double) -> Double {
        let u = min(max(x, 0.0), 1.0)
        return u * u * u * (10.0 + u * (-15.0 + 6.0 * u))
    }

    @inline(__always)
    private func smoothstep(_ e0: Double, _ e1: Double, _ x: Double) -> Double {
        let u = min(max((x - e0) / (e1 - e0), 0.0), 1.0)
        return u * u * (3.0 - 2.0 * u)
    }

    /// Subtle cursor gaze tracking and tail turn follow-through (`MA()` in `controller.js`).
    private func applyGazeAndInertia(
        _ pose: inout CatPose,
        dt: Double,
        groundPos: (x: Double, z: Double),
        yawVel: Double
    ) {
        let isIdleLike = (currentClip == .idle || (currentClip == .walk && perchState == .walkingToPerch)) && activeOneShot == nil && !isDragging && rollStage == .inactive
        let targetW: Double = isIdleLike ? 1.0 : ((currentClip == .sit || currentClip == .loading) ? 0.25 : 0.0)
        gazeWeight += (targetW - gazeWeight) * (1.0 - exp(-dt / 0.09))

        // Tail angular inertia spring (4 substeps matching `controller.js`)
        let subDt = dt / 4.0
        let clampedTurn = min(9.0, max(-9.0, yawVel)) * 0.075
        for _ in 0..<4 {
            tailTurnLagV += ((clampedTurn - tailTurnLagX) * 210.0 - tailTurnLagV * 13.0) * subDt
            tailTurnLagX += tailTurnLagV * subDt
        }
        let tailLag = 0.75 * tanh(tailTurnLagX / 0.75) * gazeWeight
        pose.tail.side -= tailLag * 0.6
        pose.tail.curlSide -= tailLag * 1.5

        // Gentle cursor gaze when not overridden by fascinated tracking
        if !isFascinatedTracking && gazeWeight > 0.01 {
            let ptrG = pointerToGroundRig(pointerPosition)
            let dx = ptrG.x - groundPos.x
            let dz = ptrG.z - groundPos.z
            let dist = hypot(dx, dz)
            var wantYaw = 0.0
            var wantEx = 0.0
            var wantEy = 0.0
            if isIdleLike && dist > 0.5 * CatRigSpec.pawReachRigUnits {
                let rel = Self.shortestAngleDelta(from: yaw, to: atan2(dx, dz))
                wantYaw = min(0.85, max(-0.85, rel)) * (abs(rel) > 2.6 ? 0.3 : 1.0)
                wantEx = min(1.0, max(-1.0, rel * 1.4))
                wantEy = -min(0.6, max(0.0, (CatRigSpec.pawReachRigUnits - dist) / CatRigSpec.pawReachRigUnits))
            }
            let alpha = 1.0 - exp(-dt / 0.055)
            gazeHeadYaw += (wantYaw * 0.8 - gazeHeadYaw) * alpha
            gazeEyeX += (wantEx - gazeEyeX) * alpha
            gazeEyeY += (wantEy - gazeEyeY) * alpha

            pose.head.yaw += gazeHeadYaw * gazeWeight
            pose.head.roll -= gazeHeadYaw * 0.12 * gazeWeight
            pose.eyes.lookX = min(1.0, max(-1.0, pose.eyes.lookX + gazeEyeX * gazeWeight))
            pose.eyes.lookY = min(1.0, max(-1.0, pose.eyes.lookY + gazeEyeY * gazeWeight))
        }
    }

    /// World-space IK foot-pinning & procedural alternating paw-stepping (`X()` in `controller.js`).
    /// Keeps planted feet locked to the floor and lifts each paw in a natural alternating arc
    /// as the cat pivots around the cursor dot to the upper-right perch or settles to rest.
    private func applyFootPinning(
        _ pose: inout CatPose,
        dt: Double,
        groundPos: (x: Double, z: Double),
        groundVel: (x: Double, z: Double),
        yawVel: Double,
        isChasing: Bool
    ) {
        let jq = pow(CatRigSpec.sinElev, 0.62)
        let uYaw = yaw + pose.root.yaw
        let c = cos(uYaw)
        let s = sin(uYaw)
        let kx = groundPos.x + pose.root.x
        let kz = groundPos.z + pose.root.z

        let eligibleClip = (
            currentClip == .idle ||
            currentClip == .walk ||
            currentClip == .run ||
            currentClip == .sit ||
            currentClip == .loading
        ) && activeOneShot == nil && !isDragging && rollStage == .inactive
        let airborne = pose.root.y > 1.2 || !eligibleClip

        let isSettling = smoothedGroundSpeed < 14.0 && abs(yawVel) < 0.6 && !isChasing && perchState != .walkingToPerch
        let bodyMotionMag = hypot(groundVel.x, groundVel.z * jq) + abs(yawVel) * 20.0
        let baseStepDur = min(0.17, max(0.09, 0.17 - bodyMotionMag * 2e-4))

        func legValue(_ id: FootID, in p: CatPose) -> CatPose.LegTarget {
            switch id {
            case .fl: return p.legFL
            case .fr: return p.legFR
            case .bl: return p.legBL
            case .br: return p.legBR
            }
        }

        func setLegValue(_ id: FootID, _ value: CatPose.LegTarget, in p: inout CatPose) {
            switch id {
            case .fl: p.legFL = value
            case .fr: p.legFR = value
            case .bl: p.legBL = value
            case .br: p.legBR = value
            }
        }

        var inAirCount = 0
        for f in feet where f?.step != nil { inAirCount += 1 }

        var candidates: [(err: Double, id: FootID)] = []
        candidates.reserveCapacity(4)

        for id in FootID.allCases {
            let leg = legValue(id, in: pose)
            let bx = kx + leg.x * c + leg.z * s
            let bz = kz - leg.x * s + leg.z * c

            var track = feet[id.rawValue] ?? FootTrack(x: bx, z: bz, y: leg.y)
            track.bx = bx
            track.bz = bz
            track.curl = leg.curl

            if airborne || leg.y > 0.9 {
                track.step = nil
                track.down = false
                let decay = exp(-dt / (airborne ? 0.05 : 0.04))
                track.rx *= decay
                track.rz *= decay
                track.h *= decay
            } else if var step = track.step {
                step.u = min(1.0, step.u + dt / step.dur)
                let sq = smoothstep(0.0, 1.0, step.u)
                let retargetW = step.targetX == nil ? 1.0 : (1.0 - smoothstep(0.35, 0.70, step.u))
                let leadX = bx + min(14.0, max(-14.0, groundVel.x * step.dur * 0.6))
                let leadZ = bz + min(14.0, max(-14.0, groundVel.z * step.dur * 0.6))
                step.targetX = (retargetW >= 1.0) ? leadX : (step.targetX! + (leadX - step.targetX!) * retargetW)
                step.targetZ = (retargetW >= 1.0) ? leadZ : (step.targetZ! + (leadZ - step.targetZ!) * retargetW)
                let curX = step.startX + (step.targetX! - step.startX) * sq
                let curZ = step.startZ + (step.targetZ! - step.startZ) * sq
                track.rx = curX - bx
                track.rz = curZ - bz
                let arc = sin(.pi * step.u)
                track.h = step.liftHeight * arc
                track.curl = max(track.curl, 0.5 * arc)
                if step.u >= 1.0 {
                    track.step = nil
                    track.down = true
                    track.h = 0
                } else {
                    track.step = step
                }
            } else {
                if track.down {
                    track.rx = track.x - bx
                    track.rz = track.z - bz
                } else {
                    track.down = true
                }
                track.h *= exp(-dt / 0.03)
                let err = hypot(track.rx, track.rz * jq)
                candidates.append((err, id))
            }
            feet[id.rawValue] = track
        }

        // Largest-error feet step first, alternating pairs (`FL/FR` & `BL/BR`) with at most 2 paws lifted
        candidates.sort { $0.err > $1.err }
        let stepThresh: Double = isSettling ? 2.2 : 9.0
        let stepMax: Double = 17.0 * (currentClip == .run ? 1.4 : 1.0)
        for cand in candidates {
            guard var track = feet[cand.id.rawValue] else { continue }
            let pairStepping = feet[cand.id.pair.rawValue]?.step != nil
            if cand.err > stepMax || (cand.err > stepThresh && inAirCount < 2 && !pairStepping) {
                track.step = FootStep(
                    u: 0,
                    dur: cand.err > stepMax ? baseStepDur * 0.75 : baseStepDur,
                    startX: track.x,
                    startZ: track.z,
                    targetX: nil,
                    targetZ: nil,
                    liftHeight: min(9.0, max(3.0, 3.0 + cand.err * 0.35))
                )
                feet[cand.id.rawValue] = track
                inAirCount += 1
            }
        }

        // Write pinned/stepping world-space paw positions back into cat-local leg targets
        for id in FootID.allCases {
            guard var track = feet[id.rawValue] else { continue }
            var leg = legValue(id, in: pose)
            let wx = track.bx + track.rx
            let wz = track.bz + track.rz
            track.x = wx
            track.z = wz
            track.y = leg.y + track.h
            feet[id.rawValue] = track

            let vx = wx - kx
            let vz = wz - kz
            leg.x = vx * c - vz * s
            leg.z = vx * s + vz * c
            leg.y = track.y
            leg.curl = track.curl
            setLegValue(id, leg, in: &pose)
        }
    }

    // MARK: - Angle Utilities

    public static func wrapAngle(_ angle: Double) -> Double {
        var a = angle.truncatingRemainder(dividingBy: .pi * 2.0)
        if a > .pi { a -= .pi * 2.0 }
        if a < -.pi { a += .pi * 2.0 }
        return a
    }

    public static func shortestAngleDelta(from: Double, to: Double) -> Double {
        wrapAngle(to - from)
    }

    // MARK: - Desktop Pet Mode (bounded, autonomous, slow-paced)

    private var isPetModeActive: Bool { followMode == .pet && petArea != nil }

    private func resetPetModeState() {
        activeOneShot = nil
        pendingClick = nil
        isDragging = false
        isLeftMouseDown = false
        isFascinatedTracking = false
        isPouncing = false
        isRunningMode = false
        runMomentumHold = 0
        stopRollImmediately()
        isDrowsySitting = false
        drowsySitFactor = 0
        lieDownEyeCap = nil
        idleDuration = 0
        perchState = .settled
        smoothedPointerSpeed = 0
        petWalkSpeed = 76.0
        petStage = .settling(remaining: 0.9)
        if currentClip != .idle && currentClip.loops { switchClip(to: .idle, blendDuration: 0.3) }
    }

    private func randomPetGoal(in area: CGRect, awayFrom origin: CGPoint) -> CGPoint {
        let margin: CGFloat = max(18.0, min(area.width, area.height) * 0.14)
        let inner = area.insetBy(dx: margin, dy: margin)
        let box = inner.width > 1 && inner.height > 1 ? inner : area
        var best = CGPoint(x: box.midX, y: box.midY)
        for _ in 0..<6 {
            let candidate = CGPoint(
                x: CGFloat.random(in: box.minX...box.maxX),
                y: CGFloat.random(in: box.minY...box.maxY)
            )
            best = candidate
            // Prefer a point that is neither right under our feet nor crossing the whole box every time.
            if hypot(Double(candidate.x - origin.x), Double(candidate.y - origin.y)) > 45.0 {
                break
            }
        }
        return best
    }

    /// Picks the next unhurried activity. Weights favor calm, slow actions so the cat feels at home.
    private func chooseNextPetActivity(area: CGRect) {
        if (Double.random(in: 0...1) < 0.42) {
            petStage = .wandering(goal: randomPetGoal(in: area, awayFrom: position))
            return
        }
        // Weighted action menu (weights sum to 100).
        var pick = Int.random(in: 0..<100)
        func take(_ weight: Int) -> Bool {
            if pick < weight { return true }
            pick -= weight
            return false
        }
        if take(22) {
            // Sit and watch the world; eyelids grow heavy in the last few seconds.
            if currentClip != .sit { switchClip(to: .sit, blendDuration: 0.38) }
            petStage = .sitting(remaining: Double.random(in: 8.0...16.0))
        } else if take(14) {
            // Curl up: lie down, sleep for a while, then wake with a stretch.
            enterLieDown(fromSitting: currentClip == .sit, drowsyFactor: drowsySitFactor)
            petStage = .fallingAsleep(sleepDuration: Double.random(in: 16.0...30.0))
        } else if take(14) {
            triggerOneShot(.meow, interruptible: true, blendDuration: 0.12)
            pendingCues.append(.meow(pitch: 1.0))
            petStage = .acting(remaining: CatClip.meow.duration + 2.0)
        } else if take(13) {
            triggerOneShot(.stretch, interruptible: true, blendDuration: 0.16)
            pendingCues.append(.wakeStretch)
            petStage = .acting(remaining: CatClip.stretch.duration + 2.0)
        } else if take(8) {
            triggerOneShot(.leftPaw, interruptible: true, blendDuration: 0.06)
            pendingCues.append(.pawTap(intensity: 0.65))
            petStage = .acting(remaining: CatClip.leftPaw.duration + 2.0)
        } else if take(8) {
            triggerOneShot(.rightPaw, interruptible: true, blendDuration: 0.06)
            pendingCues.append(.pawTap(intensity: 0.65))
            petStage = .acting(remaining: CatClip.rightPaw.duration + 2.0)
        } else if take(5) {
            triggerOneShot(.purrAndTurn, interruptible: true, blendDuration: 0.18)
            pendingCues.append(.purr)
            petStage = .acting(remaining: CatClip.purrAndTurn.duration + 2.5)
        } else {
            // Brief standing pause: look around, ears twitch.
            if currentClip != .idle { switchClip(to: .idle, blendDuration: 0.3) }
            petStage = .settling(remaining: Double.random(in: 3.0...6.5))
        }
    }

    private func tickPet(dt: Double, area: CGRect) -> CatFrameSnapshot {
        let prevYaw = yaw
        previousPointerPosition = pointerPosition
        smoothedPointerSpeed = 0.0
        volumeMeowCooldown = max(0, volumeMeowCooldown - dt)
        if rollStage != .inactive { stopRollImmediately() }
        isRunningMode = false
        runMomentumHold = 0
        isPouncing = false
        isFascinatedTracking = false
        isDragging = false
        pendingClick = nil
        perchState = .settled
        targetPosition = position

        // Generic one-shot completion (except lieDown, whose transition belongs to `fallingAsleep`).
        if let oneShot = activeOneShot, clipTime >= oneShot.duration {
            activeOneShot = nil
            if oneShot != .lieDown && !oneShot.loops { switchClip(to: .idle, blendDuration: 0.28) }
        }

        var isChasing = false
        var playbackRate: Double = 1.0

        if let cue = petAgentCue {
            (isChasing, playbackRate) = tickPetAgentBehavior(dt: dt, area: area, cue: cue)
        } else {
        switch petStage {
        case .wandering(let goal):
            let dx = Double(goal.x - position.x)
            let dy = Double(goal.y - position.y)
            let dist = hypot(dx, dy)
            // Unhurried stroll inside the box; brisker trot only to get back inside after the area changes.
            let inside = area.insetBy(dx: 26, dy: 26).contains(position)
            petWalkSpeed = inside ? 74.0 : 185.0
            let step = min(dist, petWalkSpeed * dt)
            if dist > 0.001 {
                position = CGPoint(x: position.x + CGFloat(dx / dist * step), y: position.y + CGFloat(dy / dist * step))
            }
            if dist > 4.0 { targetYaw = atan2(dx, -dy) }
            isChasing = dist > 7.0
            if isChasing {
                if activeOneShot == nil && currentClip != .walk { switchClip(to: .walk, blendDuration: 0.24) }
                playbackRate = min(1.15, max(0.85, petWalkSpeed / 84.0))
            } else {
                petStage = .settling(remaining: Double.random(in: 1.4...4.2))
                if activeOneShot == nil && currentClip != .idle { switchClip(to: .idle, blendDuration: 0.3) }
            }

        case .settling(remaining: let remaining):
            let next = remaining - dt
            if activeOneShot == nil && currentClip != .idle { switchClip(to: .idle, blendDuration: 0.3) }
            targetYaw = Self.canonicalRestYaw
            if next <= 0 {
                chooseNextPetActivity(area: area)
            } else {
                petStage = .settling(remaining: next)
            }

        case .sitting(let remaining):
            let next = remaining - dt
            if activeOneShot == nil && currentClip != .sit { switchClip(to: .sit, blendDuration: 0.32) }
            targetYaw = Self.canonicalRestYaw
            // Gently half-close the eyes over the final 7 seconds of a sit.
            drowsySitFactor = min(0.85, max(0.0, smoothstep(0.0, 7.0, 7.0 - next)))
            if next <= 0 {
                petStage = .settling(remaining: Double.random(in: 0.8...2.4))
            } else {
                petStage = .sitting(remaining: next)
            }

        case .fallingAsleep(let sleepDuration):
            if activeOneShot == nil {
                switchClip(to: .sleep, blendDuration: 0.25)
                petStage = .sleeping(remaining: sleepDuration)
            }

        case .sleeping(let remaining):
            let next = remaining - dt
            if activeOneShot == nil && currentClip != .sleep { switchClip(to: .sleep, blendDuration: 0.25) }
            sleepAnchorPointer = position
            targetYaw = yaw
            if next <= 0 {
                drowsySitFactor = 0
                triggerOneShot(.wakeUp, interruptible: true, blendDuration: 0.14)
                pendingCues.append(.wakeStretch)
                petStage = .acting(remaining: CatClip.wakeUp.duration + 2.0)
            } else {
                petStage = .sleeping(remaining: next)
            }

        case .acting(let remaining):
            let next = remaining - dt
            targetYaw = yaw
            if activeOneShot == nil || next <= 0 {
                if next <= 0 { activeOneShot = nil }
                chooseNextPetActivity(area: area)
            } else {
                petStage = .acting(remaining: next)
            }

        case .manualWait:
            // A menu-bar quick action is playing; let it finish, then return to pet life.
            targetYaw = yaw
            if !isDragging && activeOneShot == nil && rollStage == .inactive {
                if currentClip != .idle { switchClip(to: .idle, blendDuration: 0.25) }
                petStage = .settling(remaining: Double.random(in: 1.0...2.5))
            }
        }
        }

        // Smooth, unhurried turns and hard containment inside the user's area.
        let yawDelta = Self.shortestAngleDelta(from: yaw, to: targetYaw)
        yaw = Self.wrapAngle(yaw + yawDelta * (1.0 - exp(-8.0 * dt)))
        yawVelocity = Self.shortestAngleDelta(from: prevYaw, to: yaw) / dt

        let clampBox = area.insetBy(dx: 26, dy: 26)
        position = CGPoint(
            x: min(max(position.x, clampBox.minX), clampBox.maxX),
            y: min(max(position.y, clampBox.minY), clampBox.maxY)
        )

        return renderSnapshot(dt: dt, playbackRate: playbackRate, isChasing: isChasing, prevYaw: prevYaw)
    }

    /// Drives cat motion from Pet Agent graph/loop/gate state, bounded by the pet roaming box.
    private func tickPetAgentBehavior(
        dt: Double,
        area: CGRect,
        cue: PetAgentEmbodimentCue
    ) -> (isChasing: Bool, playbackRate: Double) {
        drowsySitFactor = 0

        func walkToward(_ goal: CGPoint, speed: Double, rate: Double) -> (Bool, Double) {
            let dx = Double(goal.x - position.x)
            let dy = Double(goal.y - position.y)
            let dist = hypot(dx, dy)
            let step = min(dist, speed * dt)
            if dist > 0.001 {
                position = CGPoint(x: position.x + CGFloat(dx / dist * step), y: position.y + CGFloat(dy / dist * step))
            }
            if dist > 4.0 { targetYaw = atan2(dx, -dy) }
            let moving = dist > 7.0
            if moving {
                if activeOneShot == nil && currentClip != .walk { switchClip(to: .walk, blendDuration: 0.24) }
            } else if activeOneShot == nil && currentClip != .idle {
                switchClip(to: .idle, blendDuration: 0.3)
            }
            return (moving, rate)
        }

        switch cue {
        case .searching:
            if petAgentDwell > 0 {
                petAgentDwell -= dt
                if activeOneShot == nil && currentClip != .idle { switchClip(to: .idle, blendDuration: 0.3) }
                targetYaw = Self.canonicalRestYaw + 0.3 * sin(clock * 1.4)
                return (false, 1.0)
            }
            let goal = petAgentGoal ?? randomPetGoal(in: area, awayFrom: position)
            petAgentGoal = goal
            let result = walkToward(goal, speed: 88.0, rate: 1.02)
            if !result.0 {
                petAgentGoal = nil
                petAgentDwell = 0.9
            }
            return result

        case .challenging:
            petAgentActionCooldown = max(0, petAgentActionCooldown - dt)
            if let goal = petAgentGoal, petAgentDwell > 0 {
                petAgentDwell -= dt
                let result = walkToward(goal, speed: 92.0, rate: 1.05)
                if !result.0 { petAgentDwell = 0 }
                return result
            }
            // Bat at counter-evidence with alternating paws.
            if activeOneShot == nil, petAgentActionCooldown <= 0 {
                let clip: CatClip = Bool.random() ? .leftPaw : .rightPaw
                triggerOneShot(clip, interruptible: true, blendDuration: 0.06)
                pendingCues.append(.pawTap(intensity: 0.72))
                petAgentActionCooldown = 1.5
            }
            if activeOneShot == nil {
                targetYaw = Self.canonicalRestYaw
            }
            return (false, 1.0)

        case .synthesizing:
            if activeOneShot == nil && currentClip != .sit { switchClip(to: .sit, blendDuration: 0.32) }
            targetYaw = Self.canonicalRestYaw
            return (false, 1.0)

        case .repairing:
            if petAgentDwell > 0 {
                petAgentDwell -= dt
                if activeOneShot == nil && currentClip != .idle { switchClip(to: .idle, blendDuration: 0.25) }
                return (false, 1.0)
            }
            let goal = petAgentGoal ?? randomPetGoal(in: area, awayFrom: position)
            petAgentGoal = goal
            let result = walkToward(goal, speed: 126.0, rate: 1.2)
            if !result.0 {
                petAgentGoal = nil
                petAgentDwell = 0.25
            }
            return result

        case .awaitingApproval:
            let frontSpot = CGPoint(x: area.midX, y: area.minY + area.height * 0.28)
            let dist = hypot(Double(frontSpot.x - position.x), Double(frontSpot.y - position.y))
            if petAgentDwell < 900 {
                if dist > 6.0 {
                    petAgentDwell += dt
                    if petAgentDwell < 12.0 { return walkToward(frontSpot, speed: 92.0, rate: 1.05) }
                }
                petAgentDwell = 999
            }
            if activeOneShot == nil && currentClip != .sit { switchClip(to: .sit, blendDuration: 0.32) }
            targetYaw = Self.canonicalRestYaw + 0.16 * sin(clock * 0.9)
            return (false, 1.0)

        case .celebrating:
            if activeOneShot == nil && currentClip != .sit { switchClip(to: .sit, blendDuration: 0.3) }
            targetYaw = Self.canonicalRestYaw + 0.22 * sin(clock * 1.6)
            return (false, 1.0)

        case .blocked, .exhausted:
            if activeOneShot == nil && currentClip != .sleep { switchClip(to: .sleep, blendDuration: 0.6) }
            targetYaw = yaw
            return (false, 1.0)
        }
    }

}
