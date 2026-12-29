import AppKit
import Foundation
import CatCursorCore

/// MainActor bridge between the pure Swift Pet Agent engine, Desktop pet cat motion,
/// and the SwiftUI menu-bar approval gate.
@MainActor
public final class PetAgentController: ObservableObject {
    public let settings: AppSettings
    private let baseRunsDirectory: URL
    private let stepInterval: TimeInterval

    private var engine: PetAgentEngine?
    private var stepAccumulator: TimeInterval = 0
    private var celebrationElapsed: TimeInterval = 0

    @Published public private(set) var runState: PetRunState?
    @Published public private(set) var approvalPackage: PetApprovalPackage?
    @Published public private(set) var lastError: String?

    public init(
        settings: AppSettings,
        baseRunsDirectory: URL? = nil,
        stepInterval: TimeInterval = 1.5
    ) {
        self.settings = settings
        self.stepInterval = stepInterval
        if let baseRunsDirectory {
            self.baseRunsDirectory = baseRunsDirectory
        } else {
            let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
            self.baseRunsDirectory = appSupport.appendingPathComponent("CatCursor/PetAgent/runs", isDirectory: true)
        }
        try? FileManager.default.createDirectory(at: self.baseRunsDirectory, withIntermediateDirectories: true)
        resumeMostRecentPendingGateIfNeeded()
    }

    public var hasActiveRun: Bool { engine != nil }
    public var isRunning: Bool { runState?.status == .running }
    public var maxAttempts: Int { engine?.contract.limits.maxAttempts ?? 3 }
    public var runID: String? { runState?.runID }
    public var runDirectoryURL: URL? { engine?.runDirectory }
    public var statusBanner: String? { makeStatusBanner() }

    /// Cue applied to `CatStateMachine.petAgentCue` each frame (nil = normal autonomous pet life).
    public var activeCueForCat: PetAgentEmbodimentCue? {
        guard let status = runState?.status, engine != nil else { return nil }
        if status == .accepted {
            return celebrationElapsed < 5.0 ? .celebrating : nil
        }
        if status == .cancelled { return nil }
        return engine?.embodimentCue
    }

    public func chooseCorpusFolder() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.prompt = "Approve read-only corpus"
        panel.message = "Pet Agent reads text files in this folder as data and never modifies them."
        if !settings.petAgentCorpusPath.isEmpty {
            panel.directoryURL = URL(fileURLWithPath: settings.petAgentCorpusPath)
        }
        if panel.runModal() == .OK, let url = panel.url {
            settings.petAgentCorpusPath = url.path
        }
    }

    public func start() {
        lastError = nil
        let question = settings.petAgentQuestion.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !question.isEmpty else {
            lastError = "Enter a question for the brief."
            return
        }
        let rawCorpus = settings.petAgentCorpusPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rawCorpus.isEmpty else {
            lastError = "Choose a local folder to use as the read-only corpus."
            return
        }
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: rawCorpus, isDirectory: &isDir), isDir.boolValue else {
            lastError = "Selected corpus folder does not exist."
            return
        }

        if engine?.status == .running { engine?.cancel() }

        let formatter = DateFormatter()
        formatter.dateFormat = "yyyyMMdd-HHmmss"
        let runID = "run-\(formatter.string(from: Date()))-\(String(UUID().uuidString.prefix(4)).lowercased())"
        let corpusCanonical = URL(fileURLWithPath: rawCorpus).standardizedFileURL.resolvingSymlinksInPath().path
        let runDir = baseRunsDirectory.appendingPathComponent(runID, isDirectory: true).standardizedFileURL
        let contract = PetAgentContract(
            runID: runID,
            question: question,
            corpusRootPath: corpusCanonical,
            runDirectoryPath: runDir.path
        )
        do {
            engine = try PetAgentEngine(contract: contract, runDirectory: runDir, worker: LocalCorpusWorker())
            stepAccumulator = stepInterval // Step immediately on the next frame tick.
            celebrationElapsed = 0
            // Ensure Desktop pet mode is active so the cat visibly acts out the run.
            settings.followMode = .pet
            settings.isEnabled = true
            publish()
        } catch {
            engine = nil
            lastError = "Could not start Pet Agent: \(error.localizedDescription)"
            publish()
        }
    }

    public func tick(dt: Double) {
        guard let engine else { return }
        if engine.status == .running {
            stepAccumulator += dt
            if stepAccumulator >= stepInterval {
                stepAccumulator = 0
                engine.step()
                publish()
            }
        } else if engine.status == .accepted {
            let wasCelebrating = celebrationElapsed < 5.0
            celebrationElapsed += dt
            if wasCelebrating && celebrationElapsed >= 5.0 {
                // Trigger SwiftUI refresh if open, while activeCueForCat transitions back to nil.
                publish()
            }
        }
    }

    public func approve(package: PetApprovalPackage, revealInFinder: Bool = true) {
        guard let engine else { return }
        let ok = engine.approve(actionID: package.actionID)
        celebrationElapsed = 0
        publish()
        if ok, revealInFinder {
            let fileURL = URL(fileURLWithPath: package.exportedPath)
            NSWorkspace.shared.activateFileViewerSelecting([fileURL])
        }
    }

    public func reject() {
        engine?.reject()
        publish()
    }

    public func cancel() {
        engine?.cancel()
        publish()
    }

    /// Resets the panel back to the new-task form. Any active run is cancelled cleanly first.
    public func resetToIdle() {
        if engine?.status == .running { engine?.cancel() }
        engine = nil
        runState = nil
        approvalPackage = nil
        lastError = nil
    }

    public func openRunFolder() {
        guard let url = engine?.runDirectory else { return }
        NSWorkspace.shared.open(url)
    }

    private func publish() {
        runState = engine?.state
        approvalPackage = engine?.approvalPackage
    }

    private func makeStatusBanner() -> String? {
        guard let state = runState else { return nil }
        let short: String
        switch state.status {
        case .running:
            switch state.phase {
            case "discover": short = "Discovering evidence"
            case "challenge": short = "Checking counter-evidence"
            case "repair": short = "Repairing draft"
            case "verify": short = "Verifying citations"
            default: short = "Synthesizing brief"
            }
        case .awaitingApproval: short = "Awaiting your approval"
        case .accepted: short = "Approved & exported"
        case .rejected: short = "Rejected by you"
        case .blocked: short = "Blocked: needs more evidence"
        case .exhausted: short = "Exhausted: budget or stall"
        case .cancelled: short = "Cancelled"
        }
        return "Pet Agent · \(short) · draft v\(state.draftVersion)"
    }

    private func resumeMostRecentPendingGateIfNeeded() {
        let fm = FileManager.default
        guard let entries = try? fm.contentsOfDirectory(
            at: baseRunsDirectory,
            includingPropertiesForKeys: [.contentModificationDateKey],
            options: [.skipsHiddenFiles]
        ) else { return }
        let sorted = entries.sorted { lhs, rhs in
            let l = (try? lhs.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            let r = (try? rhs.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            return l > r
        }
        for dir in sorted.prefix(8) {
            guard let resumed = try? PetAgentEngine.resume(runDirectory: dir) else { continue }
            if resumed.status == .awaitingApproval, resumed.isDraftReadyForApproval {
                engine = resumed
                publish()
                return
            }
        }
    }
}
