import XCTest
import CoreGraphics
@testable import CatCursorCore

final class PetAgentEmbodimentTests: XCTestCase {
    private let area = CGRect(x: 240, y: 160, width: 480, height: 340)

    private func makeMachine() -> CatStateMachine {
        let sm = CatStateMachine(
            initialPosition: CGPoint(x: area.midX, y: area.midY),
            followMode: .pet,
            pixelsPerUnit: 46.0
        )
        sm.petArea = area
        return sm
    }

    func testEveryCueKeepsCatInsidePetAreaEvenWithPointerFarAway() {
        let sm = makeMachine()
        let cues: [PetAgentEmbodimentCue] = [
            .searching, .challenging, .synthesizing, .repairing,
            .awaitingApproval, .celebrating, .blocked, .exhausted
        ]
        let safeBounds = area.insetBy(dx: 20, dy: 20)
        for cue in cues {
            sm.petAgentCue = cue
            for frame in 0..<600 {
                let t = Double(frame) / 60.0
                let pointer = CGPoint(x: area.midX + 1200 * cos(t), y: area.midY + 1200 * sin(t))
                sm.updatePointer(pointer, followMode: .pet, pixelsPerUnit: 46.0)
                let snap = sm.tick(dt: 1.0 / 60.0)
                XCTAssertTrue(safeBounds.contains(snap.position), "\(cue) escaped pet area at \(snap.position)")
            }
        }
    }

    func testCueMotionMapsToExpectedClipsAndPurrOnlyOnCelebration() {
        let sm = makeMachine()

        sm.petAgentCue = .searching
        var searchClips = Set<CatClip>()
        for _ in 0..<420 {
            sm.updatePointer(.zero, followMode: .pet, pixelsPerUnit: 46.0)
            searchClips.insert(sm.tick(dt: 1.0 / 60.0).clip)
        }
        XCTAssertTrue(searchClips.contains(.walk), "Discovery should walk to gather evidence")

        sm.petAgentCue = .synthesizing
        var synthesizedSit = false
        for _ in 0..<120 {
            sm.updatePointer(.zero, followMode: .pet, pixelsPerUnit: 46.0)
            if sm.tick(dt: 1.0 / 60.0).clip == .sit { synthesizedSit = true }
        }
        XCTAssertTrue(synthesizedSit, "Synthesis should sit and think")

        // Clear celebration trigger from previous states and check purr fired once.
        sm.petAgentCue = nil
        sm.petAgentCue = .celebrating
        var sawPurrClip = false
        var purrCues = 0
        for _ in 0..<300 {
            sm.updatePointer(.zero, followMode: .pet, pixelsPerUnit: 46.0)
            let snap = sm.tick(dt: 1.0 / 60.0)
            if snap.clip == .purrAndTurn { sawPurrClip = true }
            for cue in snap.soundCues {
                if case .purr = cue { purrCues += 1 }
            }
        }
        XCTAssertTrue(sawPurrClip, "Approval celebration should play purrAndTurn")
        XCTAssertEqual(purrCues, 1, "Celebration purr must fire once on approval, not repeatedly")

        sm.petAgentCue = .awaitingApproval
        var satWaiting = false
        for _ in 0..<600 {
            sm.updatePointer(.zero, followMode: .pet, pixelsPerUnit: 46.0)
            if sm.tick(dt: 1.0 / 60.0).clip == .sit { satWaiting = true }
        }
        XCTAssertTrue(satWaiting, "Human gate should sit calmly waiting for approval")

        sm.petAgentCue = .blocked
        var rested = false
        for _ in 0..<120 {
            sm.updatePointer(.zero, followMode: .pet, pixelsPerUnit: 46.0)
            if sm.tick(dt: 1.0 / 60.0).clip == .sleep { rested = true }
        }
        XCTAssertTrue(rested, "Blocked/exhausted termination should rest quietly without celebrating")
    }
}
