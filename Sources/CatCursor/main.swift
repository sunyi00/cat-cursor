import AppKit
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers
import CatCursorCore

/// Supports headless offline rendering flags for build-time app icon export and QA visual verification:
/// - `--export-icon <path.png> [size]`
/// - `--render-qa-sheet <path.png>`
@MainActor
private func handleUtilityFlagsIfPresent() -> Bool {
    let args = CommandLine.arguments
    if let idx = args.firstIndex(of: "--export-icon"), idx + 1 < args.count {
        let outPath = args[idx + 1]
        let size = (idx + 2 < args.count ? Int(args[idx + 2]) : nil) ?? 1024
        exportAppIconPNG(to: outPath, size: size)
        return true
    }
    if let idx = args.firstIndex(of: "--render-qa-sheet"), idx + 1 < args.count {
        exportVisualQASheet(to: args[idx + 1])
        return true
    }
    if let idx = args.firstIndex(of: "--render-settle-strip"), idx + 1 < args.count {
        exportSettleTransitionStrip(to: args[idx + 1])
        return true
    }
    if let idx = args.firstIndex(of: "--render-pet-agent-qa"), idx + 1 < args.count {
        PetAgentQA.run(to: args[idx + 1])
        return true
    }
    if args.contains("--verify-audio") {
        let engine = SoundEngine()
        let loaded = engine.loadedAssetCount
        let expected = SoundEngine.SoundID.allCases.count
        print("Loaded \(loaded)/\(expected) cat audio assets")
        if loaded != expected { exit(1) }
        return true
    }
    return false
}

private func writePNG(image: CGImage, to path: String) {
    let url = URL(fileURLWithPath: path)
    guard let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else {
        fputs("Failed to create PNG destination at \(path)\n", stderr)
        exit(1)
    }
    CGImageDestinationAddImage(dest, image, nil)
    if !CGImageDestinationFinalize(dest) {
        fputs("Failed to write PNG at \(path)\n", stderr)
        exit(1)
    }
}

private func exportAppIconPNG(to path: String, size: Int) {
    let cs = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
        data: nil,
        width: size,
        height: size,
        bitsPerComponent: 8,
        bytesPerRow: size * 4,
        space: cs,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else { exit(1) }

    let s = CGFloat(size)
    let inset = s * 0.08
    let cardRect = CGRect(x: inset, y: inset, width: s - inset * 2, height: s - inset * 2)
    let cardPath = CGPath(roundedRect: cardRect, cornerWidth: s * 0.22, cornerHeight: s * 0.22, transform: nil)

    // Warm light macOS squircle backdrop matching the Cat cursor brand
    ctx.setFillColor(CGColor(srgbRed: 0.94, green: 0.94, blue: 0.925, alpha: 1.0))
    ctx.addPath(cardPath)
    ctx.fillPath()

    ctx.setStrokeColor(CGColor(srgbRed: 0.82, green: 0.82, blue: 0.80, alpha: 1.0))
    ctx.setLineWidth(max(2.0, s * 0.01))
    ctx.addPath(cardPath)
    ctx.strokePath()

    let pose = CatAnimations.evaluate(clip: .sit, progress: 0.1, yaw: -.pi / 4.0)
    CatRenderer.draw(
        in: ctx,
        rect: CGRect(x: -s * 0.045, y: -s * 0.015, width: s, height: s),
        pose: pose,
        yaw: -.pi / 4.0,
        pixelsPerUnit: Double(s) * 0.39,
        options: CatRenderer.RenderOptions(
            coat: .black,
            showBones: false,
            showShadow: true,
            showPlatform: false,
            stickerOutlineScale: 1.12
        )
    )

    guard let cgImg = ctx.makeImage() else { exit(1) }
    writePNG(image: cgImg, to: path)
}

private func exportVisualQASheet(to path: String) {
    let cols = 4
    let rows = 5
    let cell = 240
    let width = cols * cell
    let height = rows * cell
    let cs = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
        data: nil,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: width * 4,
        space: cs,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else { exit(1) }

    // Warm Cat cursor background
    ctx.setFillColor(CGColor(srgbRed: 0.918, green: 0.918, blue: 0.918, alpha: 1.0))
    ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))

    enum QAPoseSource {
        case clip(CatClip, Double)
        case drowsySit
        case headTrack(Double)
        case rollStage(angle: Double, curl: Double, landing: Double)
    }

    let perchYaw = CatStateMachine.canonicalRestYaw
    let samples: [(source: QAPoseSource, yaw: Double, coat: CatCoat, bones: Bool, platform: Bool, showDot: Bool)] = [
        // Row 1: Idle, Walk (with platform), Run (with platform), Sit
        (.clip(.idle, 0.15), perchYaw, .black, false, false, true),
        (.clip(.walk, 0.25), perchYaw, .black, false, true, false),
        (.clip(.run, 0.45), perchYaw, .black, false, true, false),
        (.clip(.sit, 0.15), perchYaw, .black, false, false, true),
        // Row 2: Loading, Sleep, Wake stretch, Meow!
        (.clip(.loading, 0.25), perchYaw, .black, false, false, false),
        (.clip(.sleep, 0.35), perchYaw, .black, false, false, true),
        (.clip(.wakeUp, 0.55), perchYaw, .black, false, false, false),
        (.clip(.meow, 0.40), perchYaw, .black, false, false, false),
        // Row 3: Left paw windup & hit, Both paws hit, Purr & turn
        (.clip(.leftPaw, 0.24), perchYaw, .black, false, false, true),
        (.clip(.leftPaw, 0.42), perchYaw, .black, false, false, true),
        (.clip(.bothPaws, 0.42), perchYaw, .black, false, false, true),
        (.clip(.purrAndTurn, 0.35), perchYaw, .black, false, false, false),
        // Row 4: Spin & fall (stars + dizzy eyes), Roll, Stretch, Show bones!
        (.clip(.spinAndFall, 0.72), perchYaw, .black, false, false, false),
        (.clip(.roll, 0.86), perchYaw, .black, false, false, false),
        (.clip(.stretch, 0.20), perchYaw, .black, false, false, true),
        (.clip(.walk, 0.25), perchYaw, .black, true, true, false),
        // Row 5: Orange Tabby showcase (Idle, Meow, Sleep, Drag)
        (.clip(.idle, 0.15), perchYaw, .orange, false, false, true),
        (.clip(.meow, 0.40), perchYaw, .orange, false, false, false),
        (.clip(.sleep, 0.35), perchYaw, .orange, false, false, true),
        (.clip(.drag, 0.25), perchYaw, .orange, false, false, true)
    ]

    for (idx, s) in samples.enumerated() {
        let col = idx % cols
        let row = rows - 1 - (idx / cols)
        let rect = CGRect(x: col * cell, y: row * cell, width: cell, height: cell)
        let card = rect.insetBy(dx: 10, dy: 10)
        ctx.setFillColor(CGColor(srgbRed: 0.965, green: 0.965, blue: 0.953, alpha: 1.0))
        ctx.addPath(CGPath(roundedRect: card, cornerWidth: 20, cornerHeight: 20, transform: nil))
        ctx.fillPath()

        let ppu = 68.0
        var pose: CatPose
        let anchorClip: CatClip
        switch s.source {
        case .clip(let c, let p):
            pose = CatAnimations.evaluate(clip: c, progress: p, yaw: s.yaw)
            anchorClip = c
        case .drowsySit:
            pose = CatAnimations.evaluate(clip: .sit, progress: 0.15, yaw: s.yaw)
            pose.eyes.open = 0.42
            pose.head.pitch += 4.0 * CatPose.deg
            anchorClip = .sit
        case .headTrack(let hYaw):
            pose = CatAnimations.evaluate(clip: .idle, progress: 0.2, yaw: s.yaw)
            pose.head.yaw = hYaw
            pose.head.roll = -hYaw * 0.14
            pose.chest.y -= 2.2
            anchorClip = .idle
        case .rollStage(let angle, let curl, let landing):
            pose = CatAnimations.evaluateRoll(angle: angle, curl: curl, landingBounce: landing)
            anchorClip = .roll
        }

        CatRenderer.draw(
            in: ctx,
            rect: card,
            pose: pose,
            yaw: s.yaw,
            pixelsPerUnit: ppu,
            options: CatRenderer.RenderOptions(
                coat: s.coat,
                showBones: s.bones,
                showShadow: true,
                showPlatform: s.platform,
                platformActiveDirection: s.platform ? 5 : nil
            )
        )

        if s.showDot {
            let offset = CatProjection.screenOffsetFromCenter(
                localPoint: CatProjection.pawContactAnchor(for: anchorClip),
                yaw: s.yaw,
                pixelsPerUnit: ppu
            )
            let pt = CGPoint(x: card.midX + offset.x, y: card.midY + offset.y)
            ctx.saveGState()
            let r: CGFloat = 6.0
            let dot = CGRect(x: pt.x - r, y: pt.y - r, width: r * 2, height: r * 2)
            ctx.setFillColor(CGColor(srgbRed: 0.02, green: 0.02, blue: 0.02, alpha: 0.96))
            ctx.setStrokeColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 0.98))
            ctx.setLineWidth(2.6)
            ctx.fillEllipse(in: dot)
            ctx.strokeEllipse(in: dot)
            ctx.restoreGState()
        }
    }

    guard let cgImg = ctx.makeImage() else { exit(1) }
    writePNG(image: cgImg, to: path)
}

private func exportSettleTransitionStrip(to path: String) {
    // 4x4 grid (16 frames spanning 0.0s .. 2.4s after cursor stops moving left -> right)
    let cols = 4
    let rows = 4
    let cell = 200
    let width = cols * cell
    let height = rows * cell
    let cs = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
        data: nil,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: width * 4,
        space: cs,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else { exit(1) }

    ctx.setFillColor(CGColor(srgbRed: 0.918, green: 0.918, blue: 0.918, alpha: 1.0))
    ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))

    let stopPoint = CGPoint(x: 500, y: 400)
    let startPoint = CGPoint(x: 320, y: 400)
    let ppu = 46.0
    let dt = 1.0 / 60.0
    let sm = CatStateMachine(initialPosition: startPoint, pixelsPerUnit: ppu)

    for i in 1...18 {
        let t = CGFloat(i) / 18.0
        sm.updatePointer(CGPoint(x: startPoint.x + (stopPoint.x - startPoint.x) * t, y: stopPoint.y), followMode: .onPointer, pixelsPerUnit: ppu)
        _ = sm.tick(dt: dt)
    }
    // Wait until cat reaches near stopPoint
    for _ in 0..<18 { _ = sm.tick(dt: dt) }

    // Capture 16 frames spaced by 9 ticks (0.15s each -> 0.00s .. 2.25s)
    var frames: [CatFrameSnapshot] = []
    for f in 0..<16 {
        var snap = sm.tick(dt: dt)
        if f > 0 {
            for _ in 1..<9 { snap = sm.tick(dt: dt) }
        }
        frames.append(snap)
    }

    for (idx, snap) in frames.enumerated() {
        let col = idx % cols
        let row = rows - 1 - (idx / cols)
        let card = CGRect(x: col * cell, y: row * cell, width: cell, height: cell).insetBy(dx: 8, dy: 8)
        ctx.setFillColor(CGColor(srgbRed: 0.965, green: 0.965, blue: 0.953, alpha: 1.0))
        ctx.addPath(CGPath(roundedRect: card, cornerWidth: 16, cornerHeight: 16, transform: nil))
        ctx.fillPath()

        // Pin cursor dot at card center - (0, 22) so cat orbits visually around the fixed dot!
        let dotPt = CGPoint(x: card.midX, y: card.midY - 18)
        let catOffsetX = snap.position.x - stopPoint.x
        let catOffsetY = snap.position.y - stopPoint.y
        let catCenter = CGPoint(x: dotPt.x + catOffsetX, y: dotPt.y + catOffsetY)
        let catRect = CGRect(x: catCenter.x - 100, y: catCenter.y - 100, width: 200, height: 200)

        // Draw fixed cursor dot
        ctx.saveGState()
        let r: CGFloat = 5.0
        let dotRect = CGRect(x: dotPt.x - r, y: dotPt.y - r, width: r * 2, height: r * 2)
        ctx.setFillColor(CGColor(srgbRed: 0.02, green: 0.02, blue: 0.02, alpha: 0.96))
        ctx.setStrokeColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 0.98))
        ctx.setLineWidth(2.4)
        ctx.fillEllipse(in: dotRect)
        ctx.strokeEllipse(in: dotRect)
        ctx.restoreGState()

        CatRenderer.draw(
            in: ctx,
            rect: catRect,
            pose: snap.pose,
            yaw: snap.yaw,
            pixelsPerUnit: ppu,
            options: CatRenderer.RenderOptions(coat: .black, showBones: false, showShadow: true)
        )
    }

    guard let cgImg = ctx.makeImage() else { exit(1) }
    writePNG(image: cgImg, to: path)
}

if !handleUtilityFlagsIfPresent() {
    let app = NSApplication.shared
    let delegate = AppDelegate()
    app.delegate = delegate
    app.run()
}
