import SwiftUI
import AppKit
import CatCursorCore

/// Editorial Cat cursor design palette tokens matching the visual identity.
public enum CatTheme {
    public static let ground = Color(red: 0.918, green: 0.918, blue: 0.918)     // #eaeaea
    public static let paper = Color(red: 0.965, green: 0.965, blue: 0.953)      // #f6f6f3
    public static let dim = Color(red: 0.863, green: 0.863, blue: 0.851)        // #dcdcd9
    public static let line = Color(red: 0.831, green: 0.831, blue: 0.820)       // #d4d4d1
    public static let ink = Color(red: 0.020, green: 0.020, blue: 0.020)        // #050505
    public static let text = Color(red: 0.298, green: 0.298, blue: 0.290)       // #4c4c4a
    public static let amber = Color(red: 0.914, green: 0.710, blue: 0.227)      // #e9b53a
}

/// Live CoreGraphics cat portrait view embedded inside SwiftUI coat swatches and cards.
public struct CatMiniPreview: NSViewRepresentable {
    public var coat: CatCoat
    public var clip: CatClip
    public var progress: Double
    public var yaw: Double
    public var ppuRatio: Double
    public var showBones: Bool
    public var showPlatform: Bool
    public var activeDirection: Int?

    public init(
        coat: CatCoat,
        clip: CatClip = .sit,
        progress: Double = 0.0,
        yaw: Double = -.pi / 4.0,
        ppuRatio: Double = 0.48,
        showBones: Bool = false,
        showPlatform: Bool = false,
        activeDirection: Int? = nil
    ) {
        self.coat = coat
        self.clip = clip
        self.progress = progress
        self.yaw = yaw
        self.ppuRatio = ppuRatio
        self.showBones = showBones
        self.showPlatform = showPlatform
        self.activeDirection = activeDirection
    }

    public func makeNSView(context: Context) -> CatStaticCanvasView {
        CatStaticCanvasView()
    }

    public func updateNSView(_ nsView: CatStaticCanvasView, context: Context) {
        nsView.coat = coat
        nsView.clip = clip
        nsView.progress = progress
        nsView.yaw = yaw
        nsView.ppuRatio = ppuRatio
        nsView.showBones = showBones
        nsView.showPlatform = showPlatform
        nsView.activeDirection = activeDirection
        nsView.needsDisplay = true
    }
}

public final class CatStaticCanvasView: NSView {
    public var coat: CatCoat = .black
    public var clip: CatClip = .sit
    public var progress: Double = 0.0
    public var yaw: Double = -.pi / 4.0
    public var ppuRatio: Double = 0.48
    public var showBones: Bool = false
    public var showPlatform: Bool = false
    public var activeDirection: Int?

    public override var isOpaque: Bool { false }

    public override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        ctx.clear(bounds)
        let pose = CatAnimations.evaluate(clip: clip, progress: progress, yaw: yaw)
        let side = Double(min(bounds.width, bounds.height))
        CatRenderer.draw(
            in: ctx,
            rect: bounds,
            pose: pose,
            yaw: yaw,
            pixelsPerUnit: side * ppuRatio,
            options: CatRenderer.RenderOptions(
                coat: coat,
                showBones: showBones,
                showShadow: true,
                showPlatform: showPlatform,
                platformActiveDirection: activeDirection
            )
        )
    }
}

/// Primary macOS Menu Bar control panel for Cat cursor.
public struct MenuBarPopoverView: View {
    @ObservedObject public var settings: AppSettings
    @ObservedObject public var petAgentController: PetAgentController
    public let isAccessibilityTrusted: Bool
    public let onTriggerClip: (CatClip) -> Void
    public let onOpenInspector: () -> Void
    public let onOpenAccessibility: () -> Void
    public let onPickPetArea: () -> Void
    public let onResetPetArea: () -> Void
    public let onQuit: () -> Void

    private let quickTriggers: [(label: String, icon: String, clip: CatClip)] = [
        ("Meow", "waveform", .meow),
        ("Purr", "heart.fill", .purrAndTurn),
        ("Spin", "sparkles", .spinAndFall),
        ("Stretch", "arrow.up.left.and.arrow.down.right", .stretch),
        ("Roll", "arrow.trianglehead.2.clockwise.rotate.90", .roll),
        ("Sleep", "moon.zzz.fill", .sleep)
    ]

    public var body: some View {
        Group {
            if settings.followMode == .pet {
                ScrollView { contentStack }
                    .frame(width: 342, height: 720)
            } else {
                contentStack
            }
        }
        .background(CatTheme.ground)
        .foregroundStyle(CatTheme.ink)
    }

    private var contentStack: some View {
        VStack(spacing: 12) {
            headerSection
            coatSection
            sizeAndModeSection
            behaviorAndAudioSection
            quickActionsSection
            footerSection
        }
        .padding(14)
    }

    // MARK: - Header

    private var headerSection: some View {
        HStack(spacing: 10) {
            CatMiniPreview(coat: settings.coat, clip: settings.isEnabled ? .idle : .sleep, progress: 0.15, yaw: -.pi / 4.0, ppuRatio: 0.50)
                .frame(width: 38, height: 38)
                .background(CatTheme.paper, in: Circle())
                .overlay(Circle().stroke(CatTheme.line, lineWidth: 1))

            VStack(alignment: .leading, spacing: 1) {
                Text("Cat cursor")
                    .font(.system(size: 16, weight: .bold, design: .rounded))
                    .foregroundStyle(CatTheme.ink)
                HStack(spacing: 5) {
                    Circle()
                        .fill(settings.isEnabled ? CatTheme.amber : CatTheme.text.opacity(0.45))
                        .frame(width: 6, height: 6)
                    Text(settings.isEnabled ? "Active on desktop" : "Paused (Cmd+Opt+P)")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(CatTheme.text)
                }
            }

            Spacer()

            Button {
                settings.isEnabled.toggle()
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: settings.isEnabled ? "pause.fill" : "play.fill")
                        .font(.system(size: 10, weight: .bold))
                    Text(settings.isEnabled ? "Pause" : "Resume")
                        .font(.system(size: 12, weight: .semibold))
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(settings.isEnabled ? CatTheme.paper : CatTheme.amber, in: Capsule())
                .overlay(Capsule().stroke(settings.isEnabled ? CatTheme.line : Color.clear, lineWidth: 1))
                .foregroundStyle(CatTheme.ink)
            }
            .buttonStyle(.plain)
        }
    }

    // MARK: - Coat Palette

    private var coatSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Coat")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(CatTheme.text)
                Spacer()
                Text(settings.coat.displayName)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(CatTheme.ink)
            }

            HStack(spacing: 8) {
                ForEach(CatCoat.allCases) { coat in
                    let selected = settings.coat == coat
                    Button {
                        settings.coat = coat
                    } label: {
                        VStack(spacing: 4) {
                            CatMiniPreview(coat: coat, clip: .sit, progress: 0.0, yaw: -.pi / 4.0, ppuRatio: 0.50)
                                .frame(width: 44, height: 44)
                                .background(selected ? CatTheme.paper : CatTheme.ground.opacity(0.75), in: Circle())
                                .overlay(
                                    Circle()
                                        .stroke(selected ? CatTheme.amber : CatTheme.line, lineWidth: selected ? 2.5 : 1)
                                )
                            Text(coat.displayName)
                                .font(.system(size: 10, weight: selected ? .bold : .medium))
                                .foregroundStyle(selected ? CatTheme.ink : CatTheme.text)
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .padding(11)
        .background(CatTheme.paper, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }

    // MARK: - Size & Pointer Mode

    private var sizeAndModeSection: some View {
        VStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 5) {
                HStack {
                    Label("Size", systemImage: "arrow.up.left.and.down.right.magnifyingglass")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(CatTheme.ink)
                    Spacer()
                    Text("\(Int(round(settings.sizeScale * 100)))%")
                        .font(.system(size: 11, weight: .bold, design: .monospaced))
                        .foregroundStyle(CatTheme.text)
                    if abs(settings.sizeScale - 1.0) > 0.03 {
                        Button("Reset") {
                            settings.sizeScale = 1.0
                        }
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(CatTheme.ink)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(CatTheme.dim, in: Capsule())
                        .buttonStyle(.plain)
                    }
                }
                Slider(value: $settings.sizeScale, in: 0.6...1.6, step: 0.05)
                    .tint(CatTheme.amber)
            }

            Divider().overlay(CatTheme.line)

            HStack(spacing: 8) {
                ForEach(CursorFollowMode.allCases) { mode in
                    let active = settings.followMode == mode
                    Button {
                        settings.followMode = mode
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: mode == .onPointer ? "cursorarrow" : (mode == .companion ? "cursorarrow.motionlines" : "cat"))
                                .font(.system(size: 11, weight: .semibold))
                            Text(mode.displayName)
                                .font(.system(size: 11, weight: .semibold))
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 6)
                        .background(active ? CatTheme.amber : CatTheme.ground, in: Capsule())
                        .foregroundStyle(CatTheme.ink)
                    }
                    .buttonStyle(.plain)
                }
            }

            if settings.followMode == .pet {
                Divider().overlay(CatTheme.line)
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Text("Roaming area")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(CatTheme.ink)
                        Spacer()
                        if let area = settings.petArea {
                            Text("\(Int(area.width)) x \(Int(area.height))")
                                .font(.system(size: 10, weight: .medium, design: .monospaced))
                                .foregroundStyle(CatTheme.text)
                        }
                    }
                    Button {
                        onPickPetArea()
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "rectangle.dashed")
                            Text("Draw area on screen")
                        }
                        .font(.system(size: 11, weight: .semibold))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 6)
                        .background(CatTheme.ink, in: Capsule())
                        .foregroundStyle(CatTheme.paper)
                    }
                    .buttonStyle(.plain)
                    HStack {
                        Toggle("Show area outline", isOn: $settings.showPetAreaBorder)
                            .font(.system(size: 11, weight: .medium))
                            .toggleStyle(.checkbox)
                        Spacer()
                        Button("Reset area") {
                            onResetPetArea()
                        }
                        .font(.system(size: 11, weight: .medium))
                        .buttonStyle(.plain)
                        .foregroundStyle(CatTheme.text)
                    }
                    Text("In Desktop pet mode the cat ignores your cursor and slowly wanders, sits, stretches, meows, and naps inside this box.")
                        .font(.system(size: 10))
                        .foregroundStyle(CatTheme.text)
                        .fixedSize(horizontal: false, vertical: true)
                }

                Divider().overlay(CatTheme.line)
                PetAgentSectionView(controller: petAgentController, settings: settings)
            }

            if settings.followMode != .pet {
            HStack(spacing: 6) {
                Text("Target dot")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(CatTheme.text)
                Spacer()
                ForEach(PointerDotStyle.allCases) { style in
                    let active = settings.pointerDotStyle == style
                    Button {
                        settings.pointerDotStyle = style
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: style == .off ? "circle.slash" : (style == .classic ? "circle.inset.filled" : "scope"))
                                .font(.system(size: 10, weight: .bold))
                            Text(style.displayName)
                                .font(.system(size: 11, weight: .semibold))
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(
                            active
                                ? (style == .laser ? Color(red: 0.94, green: 0.24, blue: 0.24) : CatTheme.ink)
                                : CatTheme.ground,
                            in: Capsule()
                        )
                        .foregroundStyle(active ? Color.white : CatTheme.text)
                    }
                    .buttonStyle(.plain)
                }
            }
            }
        }
        .padding(11)
        .background(CatTheme.paper, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }

    // MARK: - Audio & Reactions

    private var behaviorAndAudioSection: some View {
        VStack(spacing: 10) {
            HStack(spacing: 8) {
                Button {
                    settings.soundEnabled.toggle()
                } label: {
                    Image(systemName: settings.soundEnabled ? "speaker.wave.2.fill" : "speaker.slash.fill")
                        .font(.system(size: 13, weight: .semibold))
                        .frame(width: 28, height: 28)
                        .background(settings.soundEnabled ? CatTheme.amber : CatTheme.dim, in: Circle())
                        .foregroundStyle(CatTheme.ink)
                }
                .buttonStyle(.plain)

                Slider(value: $settings.soundVolume, in: 0.0...1.0)
                    .tint(CatTheme.amber)
                    .disabled(!settings.soundEnabled)
                    .opacity(settings.soundEnabled ? 1.0 : 0.45)

                Text("\(Int(round(settings.soundVolume * 100)))%")
                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                    .foregroundStyle(CatTheme.text)
                    .frame(width: 34, alignment: .trailing)
            }

            LazyVGrid(columns: [GridItem(.flexible(), spacing: 6), GridItem(.flexible(), spacing: 6)], spacing: 6) {
                reactionChip(title: "Volume meow", icon: "speaker.wave.3", isOn: $settings.reactToVolume)
                reactionChip(title: "Shake tricks", icon: "hand.wave", isOn: $settings.reactToShake)
                reactionChip(title: "Scroll roll", icon: "computermouse", isOn: $settings.reactToScroll)
                reactionChip(title: "Idle nap", icon: "moon.zzz", isOn: $settings.idleSleepEnabled)
            }
        }
        .padding(11)
        .background(CatTheme.paper, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }

    private func reactionChip(title: String, icon: String, isOn: Binding<Bool>) -> some View {
        Button {
            isOn.wrappedValue.toggle()
        } label: {
            HStack(spacing: 6) {
                Image(systemName: icon)
                    .font(.system(size: 11, weight: .semibold))
                Text(title)
                    .font(.system(size: 11, weight: .semibold))
                Spacer()
                Circle()
                    .fill(isOn.wrappedValue ? CatTheme.amber : CatTheme.line)
                    .frame(width: 8, height: 8)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(CatTheme.ground, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .foregroundStyle(isOn.wrappedValue ? CatTheme.ink : CatTheme.text)
        }
        .buttonStyle(.plain)
    }

    // MARK: - Quick Triggers

    private var quickActionsSection: some View {
        VStack(alignment: .leading, spacing: 7) {
            Text("Try personality")
                .font(.system(size: 11, weight: .bold))
                .foregroundStyle(CatTheme.text)

            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 6), count: 3), spacing: 6) {
                ForEach(quickTriggers, id: \.label) { item in
                    Button {
                        onTriggerClip(item.clip)
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: item.icon)
                                .font(.system(size: 10, weight: .bold))
                            Text(item.label)
                                .font(.system(size: 11, weight: .semibold))
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 7)
                        .background(CatTheme.ground, in: Capsule())
                        .foregroundStyle(CatTheme.ink)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .padding(11)
        .background(CatTheme.paper, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }

    // MARK: - Footer

    private var footerSection: some View {
        VStack(spacing: 8) {
            if !isAccessibilityTrusted {
                Button {
                    onOpenAccessibility()
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "hand.raised.circle")
                            .font(.system(size: 12, weight: .semibold))
                        Text("Grant Accessibility for global clicks in all apps")
                            .font(.system(size: 11, weight: .medium))
                        Spacer()
                        Image(systemName: "arrow.up.right")
                            .font(.system(size: 10, weight: .bold))
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .background(CatTheme.amber.opacity(0.24), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .foregroundStyle(CatTheme.ink)
                }
                .buttonStyle(.plain)
            }

            HStack(spacing: 8) {
                Button {
                    onOpenInspector()
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "figure.walk.motion")
                            .font(.system(size: 12, weight: .semibold))
                        Text("Mechanism & Sprites")
                            .font(.system(size: 12, weight: .semibold))
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 8)
                    .background(CatTheme.ink, in: Capsule())
                    .foregroundStyle(Color.white)
                }
                .buttonStyle(.plain)

                Button {
                    onQuit()
                } label: {
                    Text("Quit")
                        .font(.system(size: 12, weight: .semibold))
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(CatTheme.paper, in: Capsule())
                        .overlay(Capsule().stroke(CatTheme.line, lineWidth: 1))
                        .foregroundStyle(CatTheme.text)
                }
                .buttonStyle(.plain)
            }
        }
    }
}
