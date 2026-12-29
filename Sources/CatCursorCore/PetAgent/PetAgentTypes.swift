import Foundation

// MARK: - Harness: task contract and hard limits

public struct PetAgentLimits: Codable, Sendable, Equatable {
    public var maxAttempts: Int
    public var maxToolCalls: Int
    public var maxEvidencePerBranch: Int

    public init(maxAttempts: Int = 3, maxToolCalls: Int = 80, maxEvidencePerBranch: Int = 4) {
        self.maxAttempts = maxAttempts
        self.maxToolCalls = maxToolCalls
        self.maxEvidencePerBranch = maxEvidencePerBranch
    }
}

/// Immutable task contract. Boundaries live here and in the harness, never in a prompt.
public struct PetAgentContract: Codable, Sendable, Equatable {
    public var runID: String
    public var task: String
    public var question: String
    /// Canonical path of the read-only approved corpus directory.
    public var corpusRootPath: String
    /// Canonical path of this run's private directory (`runs/<runID>`).
    public var runDirectoryPath: String
    public var required: [String]
    public var forbidden: [String]
    public var limits: PetAgentLimits

    public init(
        runID: String,
        question: String,
        corpusRootPath: String,
        runDirectoryPath: String,
        task: String = "Write a citation-grounded research brief answering the question.",
        required: [String] = ["citations_valid", "findings_section", "limitations_section", "counter_evidence_disclosed"],
        forbidden: [String] = [
            "write_to_corpus",
            "read_outside_approved_root",
            "execute_corpus_text",
            "publish_without_human_approval",
            "declare_own_completion"
        ],
        limits: PetAgentLimits = PetAgentLimits()
    ) {
        self.runID = runID
        self.task = task
        self.question = question
        self.corpusRootPath = corpusRootPath
        self.runDirectoryPath = runDirectoryPath
        self.required = required
        self.forbidden = forbidden
        self.limits = limits
    }
}

// MARK: - Typed graph edges

public enum PetBranchKind: String, Codable, Sendable, CaseIterable {
    /// Supporting evidence branch.
    case supporting = "supporting"
    /// Counter-evidence / challenge branch.
    case counter = "counter"
}

public enum PetBranchStatus: String, Codable, Sendable {
    case complete
    case blocked
}

public struct PetCitation: Codable, Sendable, Equatable {
    public var sourceID: String
    public var startLine: Int
    /// Inclusive 1-based line number.
    public var endLine: Int
    public var quote: String

    public init(sourceID: String, startLine: Int, endLine: Int, quote: String) {
        self.sourceID = sourceID
        self.startLine = startLine
        self.endLine = endLine
        self.quote = quote
    }

    public var marker: String { "[\(sourceID):\(startLine)-\(endLine)]" }
    public var evidenceID: String { "\(sourceID):\(startLine)-\(endLine)" }
}

/// Narrow, typed evidence object passed along graph edges.
public struct PetEvidencePacket: Codable, Sendable, Equatable {
    public var sourceID: String
    public var passage: String
    public var locator: String
    public var startLine: Int
    public var endLine: Int
    public var claim: String
    public var limitations: [String]
    public var kind: PetBranchKind

    public init(
        sourceID: String,
        passage: String,
        locator: String,
        startLine: Int,
        endLine: Int,
        claim: String,
        limitations: [String],
        kind: PetBranchKind
    ) {
        self.sourceID = sourceID
        self.passage = passage
        self.locator = locator
        self.startLine = startLine
        self.endLine = endLine
        self.claim = claim
        self.limitations = limitations
        self.kind = kind
    }

    public var citation: PetCitation {
        PetCitation(sourceID: sourceID, startLine: startLine, endLine: endLine, quote: passage)
    }

    public var evidenceID: String { citation.evidenceID }
}

public struct PetResearchBranch: Codable, Sendable, Equatable {
    public var kind: PetBranchKind
    public var evidence: [PetEvidencePacket]
    public var openQuestions: [String]
    public var status: PetBranchStatus
    public var version: Int

    public init(
        kind: PetBranchKind,
        evidence: [PetEvidencePacket],
        openQuestions: [String],
        status: PetBranchStatus,
        version: Int
    ) {
        self.kind = kind
        self.evidence = evidence
        self.openQuestions = openQuestions
        self.status = status
        self.version = version
    }

    public var currentBranchVersions: [String: Int] { [kind.rawValue: version] }
}

public struct PetDraftArtifact: Codable, Sendable, Equatable {
    public var runID: String
    public var version: Int
    public var text: String
    public var citations: [PetCitation]
    public var limitations: [String]
    /// Typed version dependency map: branch name -> branch version at synthesis time.
    public var dependsOn: [String: Int]
    public var contentHash: String
    /// True when an upstream branch changed after this draft was synthesized.
    public var needsRevalidation: Bool

    public init(
        runID: String,
        version: Int,
        text: String,
        citations: [PetCitation],
        limitations: [String],
        dependsOn: [String: Int],
        contentHash: String,
        needsRevalidation: Bool = false
    ) {
        self.runID = runID
        self.version = version
        self.text = text
        self.citations = citations
        self.limitations = limitations
        self.dependsOn = dependsOn
        self.contentHash = contentHash
        self.needsRevalidation = needsRevalidation
    }
}

// MARK: - Loop: defect-ticket feedback and three terminations

public enum PetDefectCode: String, Codable, Sendable {
    case missingSource
    case invalidPassage
    case unsupportedClaim
    case missingSection
    case undisclosedContradiction
    case staleDependencies
}

/// A defect ticket, not motivational prose. Handed back to the worker with the previous draft.
public struct PetDefect: Codable, Sendable, Equatable, Hashable {
    public var claimID: String
    public var code: PetDefectCode
    public var action: String

    public init(claimID: String, code: PetDefectCode, action: String) {
        self.claimID = claimID
        self.code = code
        self.action = action
    }

    public var signature: String { "\(code.rawValue):\(claimID)" }
}

public enum PetVerdictValue: String, Codable, Sendable {
    case accept
    case repair
    case blocked
}

public struct PetVerdict: Codable, Sendable, Equatable {
    public var runID: String
    public var verdict: PetVerdictValue
    public var defects: [PetDefect]
    public var checksSummary: [String]
    /// Exact draft version this verdict evaluated. A green check on an old draft never carries over.
    public var evaluatedDraftVersion: Int
    /// Exact branch versions this verdict evaluated.
    public var evaluatedBranchVersions: [String: Int]

    public init(
        runID: String,
        verdict: PetVerdictValue,
        defects: [PetDefect],
        checksSummary: [String],
        evaluatedDraftVersion: Int,
        evaluatedBranchVersions: [String: Int]
    ) {
        self.runID = runID
        self.verdict = verdict
        self.defects = defects
        self.checksSummary = checksSummary
        self.evaluatedDraftVersion = evaluatedDraftVersion
        self.evaluatedBranchVersions = evaluatedBranchVersions
    }
}

/// The only three ways the bounded worker loop ends.
public enum PetLoopTermination: String, Codable, Sendable {
    case accepted
    case blocked
    case exhausted
}

public enum PetRunStatus: String, Codable, Sendable {
    case running
    case awaitingApproval
    case accepted
    case rejected
    case blocked
    case exhausted
    case cancelled
}

public struct PetRunState: Codable, Sendable, Equatable {
    public var runID: String
    public var phase: String
    public var draftVersion: Int
    public var evidenceIDs: [String]
    public var unresolvedClaims: [String]
    public var attemptsRemaining: Int
    public var status: PetRunStatus
    public var attemptsUsed: Int
    public var toolCallsUsed: Int
    public var loopTermination: PetLoopTermination?
    public var stopReason: String?
    public var committedActionIDs: [String]
    public var exportedPath: String?
    /// Embedded artifacts so externalized state alone restores a run after relaunch.
    public var supportingBranch: PetResearchBranch?
    public var counterBranch: PetResearchBranch?
    public var draft: PetDraftArtifact?
    public var lastVerdict: PetVerdict?

    private enum CodingKeys: String, CodingKey {
        case runID = "run_id"
        case phase
        case draftVersion = "draft_version"
        case evidenceIDs = "evidence_ids"
        case unresolvedClaims = "unresolved_claims"
        case attemptsRemaining = "attempts_remaining"
        case status
        case attemptsUsed = "attempts_used"
        case toolCallsUsed = "tool_calls_used"
        case loopTermination = "loop_termination"
        case stopReason = "stop_reason"
        case committedActionIDs = "committed_action_ids"
        case exportedPath = "exported_path"
        case supportingBranch = "supporting_branch"
        case counterBranch = "counter_branch"
        case draft
        case lastVerdict = "last_verdict"
    }

    public init(contract: PetAgentContract) {
        self.runID = contract.runID
        self.phase = "discover"
        self.draftVersion = 0
        self.evidenceIDs = []
        self.unresolvedClaims = []
        self.attemptsRemaining = contract.limits.maxAttempts
        self.status = .running
        self.attemptsUsed = 0
        self.toolCallsUsed = 0
        self.loopTermination = nil
        self.stopReason = nil
        self.committedActionIDs = []
        self.exportedPath = nil
        self.supportingBranch = nil
        self.counterBranch = nil
        self.draft = nil
        self.lastVerdict = nil
    }

    public var branchVersions: [String: Int] {
        var result: [String: Int] = [:]
        if let supportingBranch { result[PetBranchKind.supporting.rawValue] = supportingBranch.version }
        if let counterBranch { result[PetBranchKind.counter.rawValue] = counterBranch.version }
        return result
    }

    public var needsRevalidation: Bool {
        guard let draft else { return false }
        if draft.needsRevalidation { return true }
        guard draft.dependsOn.count == 2 else { return true }
        return draft.dependsOn != branchVersions
    }
}

// MARK: - Approval gate and trace

public struct PetApprovalPackage: Codable, Sendable, Equatable {
    public var runID: String
    public var finalBrief: String
    public var citations: [PetCitation]
    public var limitations: [String]
    public var checksSummary: [String]
    public var draftVersion: Int
    public var contentHash: String
    public var actionID: String
    public var branchVersions: [String: Int]
    public var exportedPath: String

    public init(
        runID: String,
        finalBrief: String,
        citations: [PetCitation],
        limitations: [String],
        checksSummary: [String],
        draftVersion: Int,
        contentHash: String,
        actionID: String,
        branchVersions: [String: Int],
        exportedPath: String
    ) {
        self.runID = runID
        self.finalBrief = finalBrief
        self.citations = citations
        self.limitations = limitations
        self.checksSummary = checksSummary
        self.draftVersion = draftVersion
        self.contentHash = contentHash
        self.actionID = actionID
        self.branchVersions = branchVersions
        self.exportedPath = exportedPath
    }
}

public struct PetAgentTraceEvent: Codable, Sendable, Equatable {
    public var seq: Int
    public var runID: String
    public var event: String
    public var proposed: String?
    public var executed: String?
    public var inputVersions: [String: Int]
    public var outputVersions: [String: Int]
    public var reason: String
}

public enum PetAgentToolError: Error, Equatable {
    case outsideApprovedRoot(String)
    case sourceNotFound(String)
    case invalidPassageRange(String)
    case artifactPathDenied(String)
    case toolBudgetExceeded(used: Int, limit: Int)
}

// MARK: - Pet embodiment cue

public enum PetAgentEmbodimentCue: String, Sendable, Equatable {
    case searching
    case challenging
    case synthesizing
    case repairing
    case awaitingApproval
    case celebrating
    case blocked
    case exhausted
}
