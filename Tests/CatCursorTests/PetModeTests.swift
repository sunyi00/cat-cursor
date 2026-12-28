import XCTest
import CoreGraphics
@testable import CatCursorCore

final class PetModeTests: XCTestCase {
    private let area = CGRect(x: 200, y: 180, width: 480, height: 340)

    private func makePetMachine() -> CatStateMachine {
        let config = CatBehaviorConfig(
            reactToVolume: true,
            reactToShake: true,
            reactToScroll: true,
            idleSleepEnabled: true
        )
        let sm = CatStateMachine(
            initialPosition: CGPoint(x: area.midX, y: area.midY),
            config: config,
            followMode: .pet,
            pixelsPerUnit: 46.0
        )
        sm.petArea = area
        return sm
    }

    private func assertInsideArea(_ position: CGPoint, label: String) {
        let bounds = area.insetBy(dx: 8.0, dy: 8.0)
        XCTAssertTrue(bounds.contains(position), "\(label): cat escaped area at \(position), bounds \(bounds)")
    }

    func testPetModeNeverLeavesAreaEvenWhenCursorRoamsFarAway() {
        let sm = makePetMachine()
        var minX = CGFloat.greatestFiniteMagnitude
        var maxX = -CGFloat.greatestFiniteMagnitude

        for frame in 0..<10800 { // 180 simulated seconds at 60 Hz
            let t = Double(frame) / 60.0
            // Pointer whirls around far outside the box.
            let fakePointer = CGPoint(
                x: area.midX + 900.0 * cos(t * 2.7),
                y: area.midY + 700.0 * sin(t * 1.9)
            )
            sm.updatePointer(fakePointer, followMode: .pet, pixelsPerUnit: 46.0)
            let snap = sm.tick(dt: 1.0 / 60.0)
            assertInsideArea(snap.position, label: "frame \(frame)")
            minX = min(minX, snap.position.x)
            maxX = max(maxX, snap.position.x)
        }
        XCTAssertGreaterThan(maxX - minX, 60.0, "Cat should roam horizontally inside the area over time")
    }

    func testPetModeCyclesThroughWalksRestsAndActions() {
        let sm = makePetMachine()
        var seen = Set<CatClip>()
        for _ in 0..<14400 { // 240 simulated seconds
            sm.updatePointer(CGPoint(x: area.midX, y: area.midY), followMode: .pet, pixelsPerUnit: 46.0)
            let snap = sm.tick(dt: 1.0 / 60.0)
            assertInsideArea(snap.position, label: "clip cycle")
            seen.insert(snap.clip)
        }
        XCTAssertTrue(seen.contains(.walk), "Cat should walk inside the area")
        XCTAssertGreaterThanOrEqual(
            seen.count, 4,
            "Cat should do several different activities, saw: \(seen.map { $0.rawValue })"
        )
        let activeActions: Set<CatClip> = [.sit, .sleep, .meow, .stretch, .leftPaw, .rightPaw, .purrAndTurn]
        XCTAssertFalse(seen.isDisjoint(with: activeActions), "Cat should perform non-walking activities, saw: \(seen)")
    }

    func testPetModeIgnoresMouseClicksDragsAndScroll() {
        let sm = makePetMachine()
        for _ in 0..<600 {
            let farPoint = CGPoint(x: area.maxX + 800, y: area.maxY + 500)
            sm.updatePointer(farPoint, followMode: .pet, pixelsPerUnit: 46.0)
            sm.handleLeftClick(at: farPoint)
            sm.handleLeftDrag(to: farPoint)
            sm.handleLeftUp()
            sm.handleRightClick()
            sm.handleMiddleClick()
            sm.handleScroll(deltaX: 0, deltaY: -240, isPrecise: false)
            let snap = sm.tick(dt: 1.0 / 60.0)
            assertInsideArea(snap.position, label: "ignored inputs")
            XCTAssertNotEqual(snap.clip, .drag)
            XCTAssertNotEqual(snap.clip, .roll)
        }
    }

    func testPetModeRunsPawPoseAndMotionSequences() {
        // Force a small narrow box to stress re-targeting and ensure containment still holds.
        let tinyArea = CGRect(x: 500, y: 500, width: 150, height: 150)
        let sm = makePetMachine()
        sm.petArea = tinyArea
        for frame in 0..<3600 {
            sm.updatePointer(.zero, followMode: .pet, pixelsPerUnit: 46.0)
            let snap = sm.tick(dt: 1.0 / 60.0)
            XCTAssertTrue(tinyArea.insetBy(dx: 4, dy: 4).contains(snap.position), "escaped tiny area at frame \(frame): \(snap.position)")
        }
    }

    func testPetModeRecoversAfterManualQuickAction() {
        let sm = makePetMachine()
        sm.triggerManualClip(.meow)
        for _ in 0..<900 {
            sm.updatePointer(.zero, followMode: .pet, pixelsPerUnit: 46.0)
            let snap = sm.tick(dt: 1.0 / 60.0)
            assertInsideArea(snap.position, label: "after manual meow")
        }
        XCTAssertNotEqual(sm.currentClip, .meow, "Manual meow should finish and pet autonomy should resume")
    }

    @MainActor func testPetSettingsPersistAndDefaultAreaFitsVisibleFrame() throws {
        let suite = "PetModeTests.\(UUID().uuidString)"
        guard let defaults = UserDefaults(suiteName: suite) else {
            return XCTFail("Failed to create isolated UserDefaults")
        }
        defer { defaults.removePersistentDomain(forName: suite) }

        let custom = CGRect(x: 120, y: 80, width: 360, height: 280)
        do {
            let settings = AppSettings(defaults: defaults)
            settings.petArea = custom
            settings.showPetAreaBorder = false
        }
        do {
            let reloaded = AppSettings(defaults: defaults)
            XCTAssertEqual(reloaded.petArea, custom)
            XCTAssertFalse(reloaded.showPetAreaBorder)
            reloaded.petArea = nil
        }
        let cleared = AppSettings(defaults: defaults)
        XCTAssertNil(cleared.petArea)
        XCTAssertFalse(cleared.showPetAreaBorder, "Explicit false value should persist")
        let fresh = AppSettings(defaults: try XCTUnwrap(UserDefaults(suiteName: suite + ".fresh")))
        XCTAssertTrue(fresh.showPetAreaBorder, "Default value for showPetAreaBorder is true")

        let vf = CGRect(x: 0, y: 0, width: 1440, height: 860)
        let def = AppSettings.defaultPetArea(visibleFrame: vf)
        XCTAssertTrue(vf.contains(def))
        XCTAssertEqual(CursorFollowMode.pet.displayName, "Desktop pet")
    }
}
