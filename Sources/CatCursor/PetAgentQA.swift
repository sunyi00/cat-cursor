import AppKit
import SwiftUI
import CatCursorCore

/// Offline end-to-end QA harness for Pet Agent: runs a real corpus task through controller and engine,
/// renders the approval popover via SwiftUI hosting, and renders the cat's phase motion strip.
enum PetAgentQA {
    @MainActor
    static func run(to directoryPath: String) {
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.accessory)

        let fm = FileManager.default
        let outDir = URL(fileURLWithPath: directoryPath, isDirectory: true)
        try? fm.removeItem(at: outDir)
        try! fm.createDirectory(at: outDir, withIntermediateDirectories: true)

        // Isolated UserDefaults so QA never mutates the user's real settings.
        let suite = "CatCursorPetAgentQA-\(UUID().uuidString)"
        guard let defaults = UserDefaults(suiteName: suite) else { exit(1) }
        defer { defaults.removePersistentDomain(forName: suite) }

        let corpusURL = outDir.appendingPathComponent("corpus", isDirectory: true)
        try! fm.createDirectory(at: corpusURL, withIntermediateDirectories: true)
        try! """
        # Indoor cat enrichment notes

        Puzzle feeders slow down rapid eating and provide mental stimulation that reduces boredom in indoor cats.

        Placing water stations away from litter boxes encourages higher daily hydration in indoor cats.
        """.write(to: corpusURL.appendingPathComponent("enrichment.md"), atomically: true, encoding: .utf8)
        try! """
        # Enrichment trade-offs and risks

        However, puzzle feeders that are too difficult can cause frustration and food refusal in timid cats.

        Risk: plastic water fountains may harbor biofilm if not cleaned regularly, a hygiene limitation owners must weigh.
        """.write(to: corpusURL.appendingPathComponent("tradeoffs.md"), atomically: true, encoding: .utf8)

        let settings = AppSettings(defaults: defaults)
        settings.coat = .dayu
        settings.followMode = .pet
        settings.petArea = CGRect(x: 300, y: 200, width: 480, height: 340)
        settings.petAgentCorpusPath = corpusURL.path
        settings.petAgentQuestion = "How do puzzle feeders and water stations improve indoor cat enrichment?"

        // 1. Render idle popover.
        let idleSettings = AppSettings(defaults: UserDefaults(suiteName: "\(suite)-idle")!)
        idleSettings.followMode = .pet
        idleSettings.petAgentCorpusPath = corpusURL.path
        idleSettings.petAgentQuestion = "How do puzzle feeders and water stations improve indoor cat enrichment?"
        let idleController = PetAgentController(settings: idleSettings, baseRunsDirectory: outDir.appendingPathComponent("idle-runs"))
        writeViewPNG(
            MenuBarPopoverView(
                settings: idleSettings,
                petAgentController: idleController,
                isAccessibilityTrusted: true,
                onTriggerClip: { _ in },
                onOpenInspector: {},
                onOpenAccessibility: {},
                onPickPetArea: {},
                onResetPetArea: {},
                onQuit: {}
            ),
            to: outDir.appendingPathComponent("popover-idle.png")
        )

        // 2. Run controller until human approval gate.
        let controller = PetAgentController(settings: settings, baseRunsDirectory: outDir.appendingPathComponent("runs"))
        controller.start()
        for _ in 0..<30 where controller.runState?.status == .running {
            controller.tick(dt: 2.0)
        }
        guard controller.runState?.status == .awaitingApproval, let package = controller.approvalPackage else {
            print("Pet Agent QA failed: expected awaitingApproval, got \(String(describing: controller.runState?.status))")
            exit(1)
        }

        writeViewPNG(
            MenuBarPopoverView(
                settings: settings,
                petAgentController: controller,
                isAccessibilityTrusted: true,
                onTriggerClip: { _ in },
                onOpenInspector: {},
                onOpenAccessibility: {},
                onPickPetArea: {},
                onResetPetArea: {},
                onQuit: {}
            ),
            to: outDir.appendingPathComponent("popover-awaiting-approval.png")
        )

        // 3. Render cat embodiment strip for the Pet Agent cues.
        let stripPath = outDir.appendingPathComponent("pet-agent-cat-cues.png")
        renderCatCueStrip(to: stripPath)

        // 4. Approve via human gate and verify idempotent export exists.
        let exportedPath = package.exportedPath
        controller.approve(package: package, revealInFinder: false)
        guard controller.runState?.status == .accepted, fm.fileExists(atPath: exportedPath) else {
            print("Pet Agent QA failed: approval/export did not complete")
            exit(1)
        }
        print("Pet Agent QA OK: draft v\(package.draftVersion), citations=\(package.citations.count), exported=\(exportedPath)")
    }

    @MainActor
    private static func writeViewPNG<V: View>(_ view: V, to url: URL) {
        let hosting = NSHostingView(rootView: view)
        let size = hosting.fittingSize
        hosting.frame = NSRect(origin: .zero, size: size)
        hosting.layoutSubtreeIfNeeded()
        guard let rep = hosting.bitmapImageRepForCachingDisplay(in: hosting.bounds) else { exit(1) }
        hosting.cacheDisplay(in: hosting.bounds, to: rep)
        guard let data = rep.representation(using: .png, properties: [:]) else { exit(1) }
        try! data.write(to: url)
    }

    @MainActor
    private static func renderCatCueStrip(to url: URL) {
        let labels: [(String, PetAgentEmbodimentCue)] = [
            ("Discover · walk", .searching),
            ("Challenge · paws", .challenging),
            ("Synthesize · sit", .synthesizing),
            ("Repair · brisk walk", .repairing),
            ("Gate · sit for human", .awaitingApproval),
            ("Approved · purr", .celebrating)
        ]
        let area = CGRect(x: 300, y: 200, width: 480, height: 340)
        let cols = 3
        let cellW = 320
        let cellH = 300
        let rows = 2
        let width = cols * cellW
        let height = rows * cellH
        let cs = CGColorSpaceCreateDeviceRGB()
        let ctx = CGContext(
            data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
            space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        )!

        let sm = CatStateMachine(initialPosition: CGPoint(x: area.midX, y: area.midY), followMode: .pet, pixelsPerUnit: 46)
        sm.petArea = area

        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: false)
        defer { NSGraphicsContext.restoreGraphicsState() }

        for (idx, item) in labels.enumerated() {
            sm.petAgentCue = item.1
            var snap = sm.tick(dt: 1.0 / 60.0)
            for _ in 0..<50 {
                sm.updatePointer(CGPoint(x: 1800, y: 1800), followMode: .pet, pixelsPerUnit: 46)
                snap = sm.tick(dt: 1.0 / 60.0)
            }
            let col = idx % cols
            let row = rows - 1 - (idx / cols)
            let card = CGRect(x: col * cellW, y: row * cellH, width: cellW, height: cellH).insetBy(dx: 10, dy: 10)
            ctx.setFillColor(CGColor(srgbRed: 0.965, green: 0.965, blue: 0.953, alpha: 1))
            ctx.addPath(CGPath(roundedRect: card, cornerWidth: 18, cornerHeight: 18, transform: nil))
            ctx.fillPath()
            ctx.setStrokeColor(CGColor(srgbRed: 0.918, green: 0.718, blue: 0.239, alpha: 0.7))
            ctx.setLineWidth(2)
            ctx.setLineDash(phase: 0, lengths: [6, 5])
            ctx.stroke(CGRect(x: card.minX + 12, y: card.minY + 34, width: card.width - 24, height: card.height - 46))
            ctx.setLineDash(phase: 0, lengths: [])

            let labelAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 13, weight: .semibold),
                .foregroundColor: NSColor.black
            ]
            String("\(item.0) — \(snap.clip.rawValue)").draw(at: CGPoint(x: card.minX + 16, y: card.maxY - 28), withAttributes: labelAttrs)

            CatRenderer.draw(
                in: ctx,
                rect: CGRect(x: card.midX - 90, y: card.minY + 10, width: 180, height: 180),
                pose: snap.pose,
                yaw: snap.yaw,
                pixelsPerUnit: 58,
                options: CatRenderer.RenderOptions(coat: .dayu, showBones: false, showShadow: true)
            )
        }
        guard let image = ctx.makeImage() else { exit(1) }
        let rep = NSBitmapImageRep(cgImage: image)
        try! rep.representation(using: .png, properties: [:])!.write(to: url)
    }
}
