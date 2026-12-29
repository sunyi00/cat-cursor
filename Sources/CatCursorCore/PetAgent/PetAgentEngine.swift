import Foundation

/// Drives the research graph, bounded defect-ticket loop, partial invalidation, and human gate.
/// Externalized state (`state.json`) and an append-only `trace.jsonl` record every transition.
/// Synchronous and confined to its caller's actor (MainActor in the app).
public final class PetAgentEngine {
    public let contract: PetAgentContract
    public let runDirectory: URL
    public private(set) var state: PetRunState
    public private(set) var approvalPackage: PetApprovalPackage?
    public private(set) var traceEvents: [PetAgentTraceEvent] = []

    private let harness: PetAgentHarness
    private let worker: PetWorker

    private enum PendingNode {
        case supporting
        case counter
        case synthesize
        case verify
    }

    private var pendingNode: PendingNode = .supporting
    private var feedbackDefects: [PetDefect] = []
    private var strategyEpoch = 0
    private var stallStrikes = 0
    private var lastDefectSignature: Set<String>?
    private var lastEvidenceIDSet: Set<String>?
    private var seq: Int = 0

    public init(
        contract: PetAgentContract,
        runDirectory: URL,
        worker: PetWorker = LocalCorpusWorker()
    ) throws {
        self.contract = contract
        self.runDirectory = runDirectory
        self.worker = worker
        self.state = PetRunState(contract: contract)
        self.harness = try PetAgentHarness(contract: contract)
        bindToolTracing()
        try saveJSON(contract, to: runDirectory.appendingPathComponent("contract.json"))
        // Fresh run truncates its own trace log.
        try Data().write(to: traceFileURL, options: .atomic)
        recordTrace(
            event: "contract_loaded",
            proposed: "task=\(contract.task); question=\(contract.question)",
            executed: "harness_bound",
            inputVersions: [:],
            outputVersions: [:],
            reason: "Loaded task contract, limits \(contract.limits), forbidden \(contract.forbidden)"
        )
        try persistState()
    }

    private init(
        resumingContract: PetAgentContract,
        runDirectory: URL,
        worker: PetWorker,
        state: PetRunState,
        seq: Int,
        priorEvents: [PetAgentTraceEvent]
    ) throws {
        self.contract = resumingContract
        self.runDirectory = runDirectory
        self.worker = worker
        self.state = state
        self.seq = seq
        self.traceEvents = priorEvents
        self.harness = try PetAgentHarness(contract: resumingContract)
        bindToolTracing()
    }

    // MARK: - Public status

    public var status: PetRunStatus { state.status }

    /// True only when draft, verdict and branch versions are all mutually current.
    public var isDraftReadyForApproval: Bool {
        PetAgentHarness.isVerdictCurrent(
            state.lastVerdict,
            draft: state.draft,
            supporting: state.supportingBranch,
            counter: state.counterBranch
        ) && !state.needsRevalidation
    }

    public var embodimentCue: PetAgentEmbodimentCue? {
        switch state.status {
        case .running:
            switch state.phase {
            case "discover": return .searching
            case "challenge": return .challenging
            case "repair": return .repairing
            default: return .synthesizing
            }
        case .awaitingApproval: return .awaitingApproval
        case .accepted: return .celebrating
        case .blocked: return .blocked
        case .exhausted, .rejected, .cancelled: return .exhausted
        }
    }

    // MARK: - Graph + Loop driver (one step per call)

    public func step() {
        guard state.status == .running else { return }
        do {
            switch pendingNode {
            case .supporting:
                try runBranch(.supporting)
            case .counter:
                try runBranch(.counter)
            case .synthesize:
                try runSynthesize()
            case .verify:
                try runVerify()
            }
            state.toolCallsUsed = harness.toolCallsUsed
            try persistState()
        } catch let error as PetAgentToolError {
            state.toolCallsUsed = harness.toolCallsUsed
            switch error {
            case .toolBudgetExceeded:
                terminateLoop(.exhausted, status: .exhausted, reason: "Tool call budget exceeded (\(harness.toolCallsUsed) calls)")
            default:
                terminateLoop(.blocked, status: .blocked, reason: "Tool policy or access error: \(String(describing: error))")
            }
            try? persistState()
        } catch {
            terminateLoop(.blocked, status: .blocked, reason: "Worker error: \(String(describing: error))")
            try? persistState()
        }
    }

    public func runUntilSettled(maxSteps: Int = 64) {
        var steps = 0
        while state.status == .running && steps < maxSteps {
            step()
            steps += 1
        }
    }

    private func runBranch(_ kind: PetBranchKind) throws {
        let priorVersion = kind == .supporting
            ? (state.supportingBranch?.version ?? 0)
            : (state.counterBranch?.version ?? 0)
        let version = priorVersion + 1
        let inputVersions = state.branchVersions
        recordTrace(
            event: "node_start",
            proposed: "collectEvidence(kind: \(kind.rawValue))",
            executed: nil,
            inputVersions: inputVersions,
            outputVersions: [:],
            reason: "Branch inputs ready; disjoint evidence output for \(kind.rawValue)"
        )
        let branch = try worker.collectEvidence(
            kind: kind,
            question: contract.question,
            harness: harness,
            version: version,
            strategyEpoch: strategyEpoch,
            limit: contract.limits.maxEvidencePerBranch
        )
        let encoded = try prettyJSON(branch)
        _ = try harness.saveArtifact(
            runID: contract.runID,
            relativeName: "evidence/\(kind.rawValue)-v\(version).json",
            content: encoded
        )
        if kind == .supporting {
            state.supportingBranch = branch
            state.phase = "challenge"
            pendingNode = .counter
        } else {
            state.counterBranch = branch
            state.phase = "synthesize"
            pendingNode = .synthesize
        }
        refreshEvidenceIDs()
        recordTrace(
            event: "node_complete",
            proposed: "save evidence/\(kind.rawValue)-v\(version).json",
            executed: "persisted",
            inputVersions: inputVersions,
            outputVersions: state.branchVersions,
            reason: "Branch \(kind.rawValue) status=\(branch.status.rawValue), evidence=\(branch.evidence.count), openQuestions=\(branch.openQuestions.count)"
        )

        if kind == .counter {
            // Graph gate: synthesize requires both branches complete with supporting evidence.
            if branch.status != .complete || state.supportingBranch?.status != .complete
                || (state.supportingBranch?.evidence.isEmpty ?? true) {
                terminateLoop(
                    .blocked,
                    status: .blocked,
                    reason: "Missing supporting evidence in approved corpus; refusing to fabricate a brief"
                )
            }
        }
    }

    private func runSynthesize() throws {
        guard let supporting = state.supportingBranch, let counter = state.counterBranch else {
            terminateLoop(.blocked, status: .blocked, reason: "Synthesize gate missing branch inputs")
            return
        }
        guard supporting.status == .complete, counter.status == .complete else {
            terminateLoop(.blocked, status: .blocked, reason: "Synthesize gate blocked upstream branch")
            return
        }
        state.attemptsUsed += 1
        state.attemptsRemaining = max(0, contract.limits.maxAttempts - state.attemptsUsed)
        let version = state.draftVersion + 1
        let inputVersions = state.branchVersions
        let previous = state.draft
        let composition = try worker.composeDraft(
            question: contract.question,
            supporting: supporting,
            counter: counter,
            previous: previous,
            defects: feedbackDefects,
            strategyEpoch: strategyEpoch,
            harness: harness,
            version: version,
            runID: contract.runID
        )
        let draft = PetDraftArtifact(
            runID: contract.runID,
            version: version,
            text: composition.text,
            citations: composition.citations,
            limitations: composition.limitations,
            dependsOn: inputVersions,
            contentHash: PetAgentHarness.contentHash(of: composition.text),
            needsRevalidation: false
        )
        _ = try harness.saveArtifact(runID: contract.runID, relativeName: "drafts/v\(version).md", content: draft.text)
        _ = try harness.saveArtifact(runID: contract.runID, relativeName: "drafts/v\(version).json", content: prettyJSON(draft))

        state.draftVersion = version
        state.draft = draft
        state.phase = "verify"
        state.unresolvedClaims = []
        approvalPackage = nil
        recordTrace(
            event: "artifact_saved",
            proposed: "draft v\(version)",
            executed: "drafts/v\(version).md",
            inputVersions: inputVersions,
            outputVersions: ["draft": version],
            reason: "Checkpointed draft v\(version) with depends_on \(inputVersions), repair tickets carried=\(feedbackDefects.count), previousDraftUsed=\(previous != nil)"
        )
        pendingNode = .verify
    }

    private func runVerify() throws {
        guard let draft = state.draft else {
            terminateLoop(.blocked, status: .blocked, reason: "Verify node has no draft artifact")
            return
        }
        let verdict = harness.validateCitations(
            draft,
            supporting: state.supportingBranch,
            counter: state.counterBranch
        )
        _ = try harness.saveArtifact(
            runID: contract.runID,
            relativeName: "verdicts/v\(draft.version).json",
            content: prettyJSON(verdict)
        )
        state.lastVerdict = verdict
        state.unresolvedClaims = Array(Set(verdict.defects.map(\.claimID))).sorted()
        recordTrace(
            event: "verdict",
            proposed: "validate draft v\(draft.version)",
            executed: verdict.verdict.rawValue,
            inputVersions: draft.dependsOn,
            outputVersions: ["draft": draft.version],
            reason: verdict.defects.isEmpty
                ? "Checks passed: \(verdict.checksSummary.joined(separator: "; "))"
                : "Defect ticket: \(verdict.defects.map(\.signature).joined(separator: ", "))"
        )

        if verdict.verdict == .accept, isDraftReadyForApproval {
            // Loop termination `accepted` opens the human gate; producer never self-publishes.
            state.loopTermination = .accepted
            state.status = .awaitingApproval
            state.phase = "awaiting_approval"
            state.stopReason = nil
            let destination = runDirectory.appendingPathComponent("export/brief.md").standardizedFileURL.path
            let package = PetApprovalPackage(
                runID: contract.runID,
                finalBrief: draft.text,
                citations: draft.citations,
                limitations: draft.limitations,
                checksSummary: verdict.checksSummary,
                draftVersion: draft.version,
                contentHash: draft.contentHash,
                actionID: Self.makeActionID(runID: contract.runID, draft: draft),
                branchVersions: state.branchVersions,
                exportedPath: destination
            )
            approvalPackage = package
            recordTrace(
                event: "loop_termination",
                proposed: "loop termination",
                executed: PetLoopTermination.accepted.rawValue,
                inputVersions: draft.dependsOn,
                outputVersions: ["draft": draft.version],
                reason: "Evidence and mechanical checks complete for exact draft v\(draft.version)"
            )
            recordTrace(
                event: "gate_opened",
                proposed: "approve action \(package.actionID)",
                executed: "waiting_for_human",
                inputVersions: state.branchVersions,
                outputVersions: ["draft": draft.version],
                reason: "Producer cannot self-approve; human gate required before external commitment"
            )
            return
        }

        if verdict.verdict == .blocked {
            terminateLoop(.blocked, status: .blocked, reason: "Verifier reported missing evidence or access; refusing to fabricate")
            return
        }

        // Repair ticket branch (also catches a stale verdict whose version binding failed).
        var defects = verdict.defects
        if verdict.verdict == .accept && !isDraftReadyForApproval && defects.isEmpty {
            defects = [PetDefect(
                claimID: "stale_verdict",
                code: .staleDependencies,
                action: "Verdict does not match current draft/branch versions; re-verify current inputs."
            )]
        }
        state.attemptsRemaining = max(0, contract.limits.maxAttempts - state.attemptsUsed)
        if state.attemptsRemaining <= 0 {
            terminateLoop(
                .exhausted,
                status: .exhausted,
                reason: "Attempt budget exhausted after \(state.attemptsUsed) attempts; unresolved: \(state.unresolvedClaims.joined(separator: ", "))"
            )
            return
        }

        // Progress measurement: track unresolved defect signatures vs new evidence.
        let signature = Set(defects.map(\.signature))
        let evidenceSet = Set(state.evidenceIDs)
        let sameSignature = signature == lastDefectSignature
        let noNewEvidence = evidenceSet == lastEvidenceIDSet
        if sameSignature && noNewEvidence {
            stallStrikes += 1
        } else {
            stallStrikes = 0
        }
        lastDefectSignature = signature
        lastEvidenceIDSet = evidenceSet

        if stallStrikes >= 2 {
            terminateLoop(
                .exhausted,
                status: .exhausted,
                reason: "Stalled: identical defect tickets repeated without new evidence after strategy change"
            )
            return
        }

        var reason = "Returning \(defects.count) defect ticket(s) with previous draft v\(draft.version) for repair; budget left \(state.attemptsRemaining)"
        if sameSignature {
            strategyEpoch += 1
            reason += ". Same defect signature repeated: switching retrieval strategy (epoch \(strategyEpoch))"
        }
        feedbackDefects = defects
        state.phase = "repair"
        pendingNode = .synthesize
        recordTrace(
            event: "repair_scheduled",
            proposed: "repair draft v\(draft.version)",
            executed: "scheduled attempt \(state.attemptsUsed + 1)",
            inputVersions: draft.dependsOn,
            outputVersions: ["draft": draft.version],
            reason: reason
        )
    }

    // MARK: - Partial invalidation (incremental graph)

    /// Recomputes ONLY the invalidated branch and marks downstream draft/verdict/approval stale.
    public func invalidateBranch(_ kind: PetBranchKind) {
        guard let existing = kind == .supporting ? state.supportingBranch : state.counterBranch else { return }
        guard state.status != .accepted else { return }

        let newVersion = existing.version + 1
        let untouchedVersion = kind == .supporting ? state.counterBranch?.version : state.supportingBranch?.version
        do {
            let branch = try worker.collectEvidence(
                kind: kind,
                question: contract.question,
                harness: harness,
                version: newVersion,
                strategyEpoch: strategyEpoch,
                limit: contract.limits.maxEvidencePerBranch
            )
            _ = try harness.saveArtifact(
                runID: contract.runID,
                relativeName: "evidence/\(kind.rawValue)-v\(newVersion).json",
                content: prettyJSON(branch)
            )
            if kind == .supporting {
                state.supportingBranch = branch
            } else {
                state.counterBranch = branch
            }
            state.draft?.needsRevalidation = true
            approvalPackage = nil
            refreshEvidenceIDs()
            recordTrace(
                event: "branch_invalidated",
                proposed: "recompute branch \(kind.rawValue)",
                executed: "version \(existing.version) -> \(newVersion)",
                inputVersions: [kind.rawValue: newVersion],
                outputVersions: state.branchVersions,
                reason: "Partial invalidation: recomputed \(kind.rawValue) and invalidated synthesize/verify/approval; untouched branch kept at v\(untouchedVersion ?? -1)"
            )
            // Fresh bounded verification pass over the invalidated subgraph.
            state.attemptsUsed = 0
            state.attemptsRemaining = contract.limits.maxAttempts
            state.unresolvedClaims = []
            state.loopTermination = nil
            state.status = .running
            state.phase = "synthesize"
            pendingNode = .synthesize
            feedbackDefects = [PetDefect(
                claimID: "branch_\(kind.rawValue)",
                code: .staleDependencies,
                action: "Branch \(kind.rawValue) advanced to v\(newVersion); re-synthesize and re-verify brief."
            )]
            stallStrikes = 0
            lastDefectSignature = nil
            lastEvidenceIDSet = nil
            state.toolCallsUsed = harness.toolCallsUsed
            try? persistState()
        } catch {
            state.toolCallsUsed = harness.toolCallsUsed
            terminateLoop(.blocked, status: .blocked, reason: "Branch revalidation failed: \(String(describing: error))")
            try? persistState()
        }
    }

    // MARK: - Human approval gate & idempotent external commitment

    public func approve(actionID: String) -> Bool {
        // Idempotent replay after an already-committed run: report success without side effects.
        if state.status == .accepted, state.committedActionIDs.contains(actionID) {
            recordTrace(
                event: "idempotent_replay",
                proposed: "approve \(actionID)",
                executed: "no_op",
                inputVersions: state.branchVersions,
                outputVersions: [:],
                reason: "Action \(actionID) already committed; returning recorded result without rewriting output"
            )
            try? persistState()
            return true
        }
        guard state.status == .awaitingApproval,
              let package = approvalPackage,
              package.actionID == actionID,
              let draft = state.draft,
              package.contentHash == draft.contentHash,
              isDraftReadyForApproval else {
            recordTrace(
                event: "approval_rejected",
                proposed: "approve \(actionID)",
                executed: "denied",
                inputVersions: state.branchVersions,
                outputVersions: [:],
                reason: "Approval refused: gate not open, actionID mismatch, or draft/input versions stale"
            )
            try? persistState()
            return false
        }

        let destination = URL(fileURLWithPath: package.exportedPath).standardizedFileURL.resolvingSymlinksInPath()
        let runRoot = harness.canonicalRunDirectoryPath()
        let corpusRoot = harness.canonicalCorpusRootPath()
        // External commitment is confined to run folder and can never touch corpus files.
        guard (destination.path == runRoot || destination.path.hasPrefix(runRoot + "/")),
              !(destination.path == corpusRoot || destination.path.hasPrefix(corpusRoot + "/")) else {
            recordTrace(
                event: "external_commit",
                proposed: "write \(destination.path)",
                executed: "denied",
                inputVersions: draft.dependsOn,
                outputVersions: [:],
                reason: "Export path outside run directory or overlaps read-only corpus"
            )
            try? persistState()
            return false
        }

        let marker = "<!-- pet-agent-action: \(actionID) -->"
        let expectedContent = "\(marker)\n<!-- draft-hash: \(draft.contentHash) -->\n\n\(draft.text)"

        // Reconcile before re-running uncertain high-impact operation: inspect destination first.
        if let existingOnDisk = try? String(contentsOf: destination, encoding: .utf8),
           existingOnDisk == expectedContent {
            state.committedActionIDs = Array(Set(state.committedActionIDs + [actionID])).sorted()
            state.exportedPath = destination.path
            state.status = .accepted
            state.phase = "done"
            recordTrace(
                event: "reconciled_commit",
                proposed: "commit \(actionID)",
                executed: "found_on_disk",
                inputVersions: draft.dependsOn,
                outputVersions: ["draft": draft.version],
                reason: "Destination already holds exact output for actionID; reconciled state without rewriting"
            )
            try? persistState()
            return true
        }

        recordTrace(
            event: "human_approval",
            proposed: "approve actionID \(actionID)",
            executed: "approved draft v\(draft.version) hash \(draft.contentHash)",
            inputVersions: draft.dependsOn,
            outputVersions: ["draft": draft.version],
            reason: "Human reviewer approved exact brief version and content hash"
        )
        do {
            let fm = FileManager.default
            try fm.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
            try expectedContent.write(to: destination, atomically: true, encoding: .utf8)
            state.committedActionIDs = Array(Set(state.committedActionIDs + [actionID])).sorted()
            state.exportedPath = destination.path
            state.status = .accepted
            state.phase = "done"
            recordTrace(
                event: "external_commit",
                proposed: "write \(destination.path)",
                executed: "written once for \(actionID)",
                inputVersions: draft.dependsOn,
                outputVersions: ["draft": draft.version],
                reason: "Atomic export completed and committed actionID persisted"
            )
            try? persistState()
            return true
        } catch {
            // Outcome uncertain: record trace and leave status awaiting so reconcile can recover.
            recordTrace(
                event: "external_commit",
                proposed: "write \(destination.path)",
                executed: "uncertain: \(error.localizedDescription)",
                inputVersions: draft.dependsOn,
                outputVersions: [:],
                reason: "Export write outcome uncertain; will reconcile destination before retry"
            )
            try? persistState()
            return false
        }
    }

    public func reject() {
        guard state.status == .awaitingApproval else { return }
        state.status = .rejected
        state.phase = "done"
        state.stopReason = "Rejected by human reviewer"
        approvalPackage = nil
        recordTrace(
            event: "human_reject",
            proposed: "review gate",
            executed: "rejected",
            inputVersions: state.branchVersions,
            outputVersions: [:],
            reason: "Human reviewer rejected draft v\(state.draftVersion); no external commitment made"
        )
        try? persistState()
    }

    public func cancel() {
        guard state.status == .running else { return }
        state.status = .cancelled
        state.stopReason = "Cancelled by user"
        recordTrace(
            event: "cancelled",
            proposed: "cancel run",
            executed: "cancelled",
            inputVersions: state.branchVersions,
            outputVersions: [:],
            reason: "User cancelled run"
        )
        try? persistState()
    }

    // MARK: - Resume from externalized state

    public static func resume(runDirectory: URL, worker: PetWorker = LocalCorpusWorker()) throws -> PetAgentEngine {
        let decoder = JSONDecoder()
        let contract = try decoder.decode(
            PetAgentContract.self,
            from: Data(contentsOf: runDirectory.appendingPathComponent("contract.json"))
        )
        let state = try decoder.decode(
            PetRunState.self,
            from: Data(contentsOf: runDirectory.appendingPathComponent("state.json"))
        )
        let traceURL = runDirectory.appendingPathComponent("trace.jsonl")
        var priorEvents: [PetAgentTraceEvent] = []
        if let text = try? String(contentsOf: traceURL, encoding: .utf8) {
            for line in text.split(separator: "\n") {
                if let data = String(line).data(using: .utf8),
                   let event = try? decoder.decode(PetAgentTraceEvent.self, from: data) {
                    priorEvents.append(event)
                }
            }
        }
        let engine = try PetAgentEngine(
            resumingContract: contract,
            runDirectory: runDirectory,
            worker: worker,
            state: state,
            seq: priorEvents.last?.seq ?? 0,
            priorEvents: priorEvents
        )
        engine.restorePendingPointers()
        try engine.persistState()
        return engine
    }

    private func restorePendingPointers() {
        if state.status == .awaitingApproval, let draft = state.draft, isDraftReadyForApproval {
            let verdict = state.lastVerdict
            approvalPackage = PetApprovalPackage(
                runID: contract.runID,
                finalBrief: draft.text,
                citations: draft.citations,
                limitations: draft.limitations,
                checksSummary: verdict?.checksSummary ?? [],
                draftVersion: draft.version,
                contentHash: draft.contentHash,
                actionID: Self.makeActionID(runID: contract.runID, draft: draft),
                branchVersions: state.branchVersions,
                exportedPath: state.exportedPath ?? runDirectory.appendingPathComponent("export/brief.md").standardizedFileURL.path
            )
        } else if state.status == .running {
            switch state.phase {
            case "discover": pendingNode = .supporting
            case "challenge": pendingNode = .counter
            case "verify": pendingNode = .verify
            default: pendingNode = .synthesize
            }
        }
    }

    // MARK: - Persistence & trace internals

    private static func makeActionID(runID: String, draft: PetDraftArtifact) -> String {
        "export-\(runID)-v\(draft.version)-\(draft.contentHash)"
    }

    private var traceFileURL: URL { runDirectory.appendingPathComponent("trace.jsonl") }

    private func bindToolTracing() {
        harness.onToolTrace = { [weak self] name, proposed, executed, detail in
            guard let self else { return }
            self.recordTrace(
                event: "tool_call",
                proposed: "\(name): \(proposed ?? "")",
                executed: executed,
                inputVersions: self.state.branchVersions,
                outputVersions: [:],
                reason: detail
            )
        }
    }

    private func refreshEvidenceIDs() {
        let ids = (state.supportingBranch?.evidence ?? []).map(\.evidenceID)
            + (state.counterBranch?.evidence ?? []).map(\.evidenceID)
        state.evidenceIDs = Array(Set(ids)).sorted()
    }

    private func terminateLoop(_ termination: PetLoopTermination, status: PetRunStatus, reason: String) {
        state.loopTermination = termination
        state.status = status
        state.stopReason = reason
        state.phase = "done"
        recordTrace(
            event: "loop_termination",
            proposed: "bounded loop",
            executed: termination.rawValue,
            inputVersions: state.branchVersions,
            outputVersions: ["draft": state.draftVersion],
            reason: reason
        )
    }

    private func recordTrace(
        event: String,
        proposed: String?,
        executed: String?,
        inputVersions: [String: Int],
        outputVersions: [String: Int],
        reason: String
    ) {
        seq += 1
        let item = PetAgentTraceEvent(
            seq: seq,
            runID: contract.runID,
            event: event,
            proposed: proposed,
            executed: executed,
            inputVersions: inputVersions,
            outputVersions: outputVersions,
            reason: reason
        )
        traceEvents.append(item)
        guard let data = try? JSONEncoder().encode(item) else { return }
        let fm = FileManager.default
        if !fm.fileExists(atPath: traceFileURL.path) {
            try? Data().write(to: traceFileURL)
        }
        if let handle = try? FileHandle(forWritingTo: traceFileURL) {
            defer { try? handle.close() }
            handle.seekToEndOfFile()
            handle.write(data)
            handle.write(Data([0x0A]))
        }
    }

    private func persistState() throws {
        try saveJSON(state, to: runDirectory.appendingPathComponent("state.json"))
    }

    private func prettyJSON<T: Encodable>(_ value: T) throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let data = try encoder.encode(value)
        return String(decoding: data, as: UTF8.self)
    }

    private func saveJSON<T: Encodable>(_ value: T, to url: URL) throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let data = try encoder.encode(value)
        try data.write(to: url, options: .atomic)
    }
}
