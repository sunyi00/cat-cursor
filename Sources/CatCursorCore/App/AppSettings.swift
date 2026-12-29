import Foundation
import Combine

/// Persistent user preferences for the Cat Cursor desktop app.
@MainActor
public final class AppSettings: ObservableObject {
    private let defaults: UserDefaults

    private enum Keys {
        static let isEnabled = "catcursor.isEnabled"
        static let coat = "catcursor.coat"
        static let sizeScale = "catcursor.sizeScale"
        static let followMode = "catcursor.followMode"
        static let pointerDotStyle = "catcursor.pointerDotStyle"
        static let showHotspotDot = "catcursor.showHotspotDot"
        static let soundEnabled = "catcursor.soundEnabled"
        static let soundVolume = "catcursor.soundVolume"
        static let reactToVolume = "catcursor.reactToVolume"
        static let reactToShake = "catcursor.reactToShake"
        static let reactToScroll = "catcursor.reactToScroll"
        static let idleSleepEnabled = "catcursor.idleSleepEnabled"
        static let showBones = "catcursor.showBones"
        static let petArea = "catcursor.petArea"
        static let showPetAreaBorder = "catcursor.showPetAreaBorder"
        static let petAgentQuestion = "catcursor.petAgentQuestion"
        static let petAgentCorpusPath = "catcursor.petAgentCorpusPath"
    }

    @Published public var isEnabled: Bool {
        didSet { defaults.set(isEnabled, forKey: Keys.isEnabled) }
    }

    @Published public var coat: CatCoat {
        didSet { defaults.set(coat.rawValue, forKey: Keys.coat) }
    }

    /// Cat render scale multiplier (`0.6` to `1.6`, default `1.0`).
    @Published public var sizeScale: Double {
        didSet { defaults.set(sizeScale, forKey: Keys.sizeScale) }
    }

    @Published public var followMode: CursorFollowMode {
        didSet { defaults.set(followMode.rawValue, forKey: Keys.followMode) }
    }

    @Published public var pointerDotStyle: PointerDotStyle {
        didSet { defaults.set(pointerDotStyle.rawValue, forKey: Keys.pointerDotStyle) }
    }

    @Published public var soundEnabled: Bool {
        didSet { defaults.set(soundEnabled, forKey: Keys.soundEnabled) }
    }

    /// Audio output gain (`0.0` to `1.0`).
    @Published public var soundVolume: Double {
        didSet { defaults.set(soundVolume, forKey: Keys.soundVolume) }
    }

    @Published public var reactToVolume: Bool {
        didSet { defaults.set(reactToVolume, forKey: Keys.reactToVolume) }
    }

    @Published public var reactToShake: Bool {
        didSet { defaults.set(reactToShake, forKey: Keys.reactToShake) }
    }

    @Published public var reactToScroll: Bool {
        didSet { defaults.set(reactToScroll, forKey: Keys.reactToScroll) }
    }

    @Published public var idleSleepEnabled: Bool {
        didSet { defaults.set(idleSleepEnabled, forKey: Keys.idleSleepEnabled) }
    }

    @Published public var showBones: Bool {
        didSet { defaults.set(showBones, forKey: Keys.showBones) }
    }

    /// Roaming rectangle in screen coordinates for Desktop pet mode (`nil` falls back to a default area).
    @Published public var petArea: CGRect? {
        didSet {
            if let rect = petArea, let data = try? JSONEncoder().encode(rect) {
                defaults.set(data, forKey: Keys.petArea)
            } else {
                defaults.removeObject(forKey: Keys.petArea)
            }
        }
    }

    @Published public var showPetAreaBorder: Bool {
        didSet { defaults.set(showPetAreaBorder, forKey: Keys.showPetAreaBorder) }
    }

    @Published public var petAgentQuestion: String {
        didSet { defaults.set(petAgentQuestion, forKey: Keys.petAgentQuestion) }
    }

    @Published public var petAgentCorpusPath: String {
        didSet { defaults.set(petAgentCorpusPath, forKey: Keys.petAgentCorpusPath) }
    }

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        self.isEnabled = defaults.object(forKey: Keys.isEnabled) as? Bool ?? true
        self.coat = (defaults.string(forKey: Keys.coat).flatMap(CatCoat.init)) ?? .black
        let savedScale = defaults.object(forKey: Keys.sizeScale) as? Double ?? 1.0
        self.sizeScale = min(max(savedScale, 0.6), 1.6)
        self.followMode = (defaults.string(forKey: Keys.followMode).flatMap(CursorFollowMode.init)) ?? .onPointer
        if let savedDot = defaults.string(forKey: Keys.pointerDotStyle).flatMap(PointerDotStyle.init) {
            self.pointerDotStyle = savedDot
        } else {
            let legacyDot = defaults.object(forKey: Keys.showHotspotDot) as? Bool ?? true
            self.pointerDotStyle = legacyDot ? .classic : .off
        }
        self.soundEnabled = defaults.object(forKey: Keys.soundEnabled) as? Bool ?? true
        let savedVol = defaults.object(forKey: Keys.soundVolume) as? Double ?? 0.65
        self.soundVolume = min(max(savedVol, 0.0), 1.0)
        self.reactToVolume = defaults.object(forKey: Keys.reactToVolume) as? Bool ?? true
        self.reactToShake = defaults.object(forKey: Keys.reactToShake) as? Bool ?? true
        self.reactToScroll = defaults.object(forKey: Keys.reactToScroll) as? Bool ?? true
        self.idleSleepEnabled = defaults.object(forKey: Keys.idleSleepEnabled) as? Bool ?? true
        self.showBones = defaults.object(forKey: Keys.showBones) as? Bool ?? false
        if let data = defaults.data(forKey: Keys.petArea) {
            self.petArea = try? JSONDecoder().decode(CGRect.self, from: data)
        } else {
            self.petArea = nil
        }
        self.showPetAreaBorder = defaults.object(forKey: Keys.showPetAreaBorder) as? Bool ?? true
        self.petAgentQuestion = defaults.string(forKey: Keys.petAgentQuestion)
            ?? "main findings limitations overview"
        self.petAgentCorpusPath = defaults.string(forKey: Keys.petAgentCorpusPath) ?? ""
    }

    /// Default roaming box centered horizontally in the lower third of a screen's visible frame.
    public static func defaultPetArea(visibleFrame: CGRect) -> CGRect {
        let w = min(visibleFrame.width * 0.45, 480.0)
        let h = min(visibleFrame.height * 0.40, 340.0)
        let x = (visibleFrame.midX - w * 0.5).rounded()
        let y = (visibleFrame.minY + visibleFrame.height * 0.14).rounded()
        return CGRect(x: x, y: y, width: w, height: h)
    }

    public func toggleCoatBlackOrange() {
        coat = (coat == .black) ? .orange : .black
    }
}
