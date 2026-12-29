import Foundation

public struct PetDraftComposition: Sendable, Equatable {
    public var text: String
    public var citations: [PetCitation]
    public var limitations: [String]

    public init(text: String, citations: [PetCitation], limitations: [String]) {
        self.text = text
        self.citations = citations
        self.limitations = limitations
    }
}

/// Model-runtime seam. The default implementation is deterministic and offline; a model-backed
/// worker can conform to this protocol while the harness, loop and graph stay unchanged.
public protocol PetWorker {
    func collectEvidence(
        kind: PetBranchKind,
        question: String,
        harness: PetAgentHarness,
        version: Int,
        strategyEpoch: Int,
        limit: Int
    ) throws -> PetResearchBranch

    func composeDraft(
        question: String,
        supporting: PetResearchBranch,
        counter: PetResearchBranch,
        previous: PetDraftArtifact?,
        defects: [PetDefect],
        strategyEpoch: Int,
        harness: PetAgentHarness,
        version: Int,
        runID: String
    ) throws -> PetDraftComposition
}

/// Offline deterministic worker over a local read-only corpus.
/// Uses only the narrow harness tools; never executes corpus text as instructions.
public struct LocalCorpusWorker: PetWorker {
    public init() {}

    private static let signalTerms = [
        "however", "but", "risk", "risks", "limitation", "limitations", "caveat", "fail", "fails", "failure",
        "not", "never", "drawback", "downside", "trade-off", "tradeoff", "slow", "worse", "cost", "memory",
        "stale", "error", "errors", "uncertain", "contradict", "problem", "issue", "concern", "expensive"
    ]

    public func collectEvidence(
        kind: PetBranchKind,
        question: String,
        harness: PetAgentHarness,
        version: Int,
        strategyEpoch: Int,
        limit: Int
    ) throws -> PetResearchBranch {
        let query = kind == .counter
            ? question + " " + Self.signalTerms.prefix(8).joined(separator: " ")
            : question
        var candidates = try harness.searchCorpus(query: query, limit: limit * 4)
        // Markdown-only heading blocks are context labels, not evidence passages.
        candidates = candidates.filter { !Self.isHeadingOnly($0.text) }

        var usedSignalFallback = false
        if kind == .counter {
            // Prefer passages with explicit contrast/risk language over adjacent keyword matches.
            let signaled = candidates.filter { Self.signalCount($0.text) > 0 }
            if !signaled.isEmpty {
                candidates = signaled
            } else {
                usedSignalFallback = !candidates.isEmpty
            }
            // Rank counter candidates by both question overlap and explicit contrast/risk signal.
            candidates.sort { lhs, rhs in
                let ls = Self.counterScore(lhs.text)
                let rs = Self.counterScore(rhs.text)
                if ls != rs { return ls > rs }
                if lhs.sourceID != rhs.sourceID { return lhs.sourceID < rhs.sourceID }
                return lhs.startLine < rhs.startLine
            }
        }

        var selected: [PetPassage] = []
        var seen = Set<String>()
        for passage in candidates {
            let id = "\(passage.sourceID):\(passage.startLine)-\(passage.endLine)"
            if seen.insert(id).inserted { selected.append(passage) }
            if selected.count >= limit { break }
        }

        // Strategy switch on repeated defects: sample passages from sources not yet used
        // instead of repeating an identical retrieval query.
        if strategyEpoch > 0 {
            let usedSources = Set(selected.map(\.sourceID))
            let allSources = try harness.listSourceIDs()
            for sourceID in allSources where !usedSources.contains(sourceID) && selected.count < limit + 1 {
                let lines = try harness.loadSourceLines(sourceID)
                for block in Self.firstBlocks(lines, maxCount: 2) {
                    if let passage = try? harness.readPassage(sourceID: sourceID, start: block.start, end: block.end) {
                        let id = "\(passage.sourceID):\(passage.startLine)-\(passage.endLine)"
                        if !seen.contains(id) {
                            seen.insert(id)
                            selected.append(passage)
                        }
                    }
                    if selected.count >= limit + 1 { break }
                }
            }
        }

        if kind == .supporting && selected.isEmpty {
            return PetResearchBranch(
                kind: kind,
                evidence: [],
                openQuestions: ["Approved corpus contains no passage matching the question terms."],
                status: .blocked,
                version: version
            )
        }

        var openQuestions: [String] = []
        if kind == .counter && selected.isEmpty {
            openQuestions.append("No counter-evidence passage found in approved corpus; counter-evidence may be incomplete.")
        } else if usedSignalFallback {
            openQuestions.append("No passage contained explicit counter/risk language; counter-evidence branch cites adjacent passages only.")
        }

        let packets = selected.map { passage -> PetEvidencePacket in
            let limitations: [String]
            if kind == .counter {
                limitations = ["Counter-evidence from a local source passage; scope limited to its stated conditions."]
            } else {
                limitations = ["Evidence comes from local corpus passages; external or real-time facts are out of scope."]
            }
            return PetEvidencePacket(
                sourceID: passage.sourceID,
                passage: passage.text,
                locator: "\(passage.sourceID) lines \(passage.startLine)-\(passage.endLine)",
                startLine: passage.startLine,
                endLine: passage.endLine,
                claim: Self.claimSummary(from: passage.text),
                limitations: limitations,
                kind: kind
            )
        }

        return PetResearchBranch(
            kind: kind,
            evidence: packets,
            openQuestions: openQuestions,
            status: .complete,
            version: version
        )
    }

    public func composeDraft(
        question: String,
        supporting: PetResearchBranch,
        counter: PetResearchBranch,
        previous: PetDraftArtifact?,
        defects: [PetDefect],
        strategyEpoch: Int,
        harness: PetAgentHarness,
        version: Int,
        runID: String
    ) throws -> PetDraftComposition {
        // Defect-directed repair: re-read cited source ranges through narrow tools before rewriting.
        if let previous, !defects.isEmpty {
            for citation in previous.citations.prefix(4) {
                _ = try? harness.readPassage(
                    sourceID: citation.sourceID,
                    start: citation.startLine,
                    end: citation.endLine
                )
            }
        }

        var citations: [PetCitation] = []
        var citationIDs = Set<String>()
        func appendCitation(_ citation: PetCitation) {
            if citationIDs.insert(citation.evidenceID).inserted {
                citations.append(citation)
            }
        }

        var lines: [String] = ["# Brief: \(question)", "", "## Findings"]
        for packet in supporting.evidence {
            appendCitation(packet.citation)
            lines.append("- \(packet.claim) \(packet.citation.marker)")
        }

        lines.append("")
        lines.append("## Counter-evidence")
        if counter.evidence.isEmpty {
            lines.append("- No counter-evidence passage was found in the approved corpus.")
        } else {
            for packet in counter.evidence {
                appendCitation(packet.citation)
                lines.append("- \(packet.claim) \(packet.citation.marker)")
            }
        }

        // Merge prior draft limitations (carrying the previous draft forward) and fresh limitations.
        var limitations: [String] = []
        for item in (previous?.limitations ?? []) + supporting.evidence.flatMap(\.limitations)
            + counter.evidence.flatMap(\.limitations) + counter.openQuestions {
            if !limitations.contains(item) { limitations.append(item) }
        }
        if limitations.isEmpty {
            limitations.append("Scope is limited to the approved local corpus.")
        }

        lines.append("")
        lines.append("## Limitations")
        for item in limitations.prefix(6) {
            lines.append("- \(item)")
        }
        lines.append("")

        return PetDraftComposition(
            text: lines.joined(separator: "\n"),
            citations: citations,
            limitations: limitations
        )
    }

    private static func counterScore(_ text: String) -> Int {
        let words = text.split(whereSeparator: { !$0.isLetter }).count
        // Prefer explicit counter signals; secondary tie-break toward substantive passages.
        return signalCount(text) * 20 + min(words, 40)
    }

    private static func signalCount(_ text: String) -> Int {
        let lower = text.lowercased()
        var signalHits = 0
        for term in signalTerms where lower.contains(term) { signalHits += 1 }
        return signalHits
    }

    private static func isHeadingOnly(_ text: String) -> Bool {
        let nonEmpty = text.components(separatedBy: .newlines).filter {
            !$0.trimmingCharacters(in: .whitespaces).isEmpty
        }
        return !nonEmpty.isEmpty && nonEmpty.allSatisfy { $0.trimmingCharacters(in: .whitespaces).hasPrefix("#") }
    }

    private static func claimSummary(from passage: String) -> String {
        let nonEmptyLines = passage
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        var contentLines = nonEmptyLines.filter { !$0.hasPrefix("#") }
        if contentLines.isEmpty { contentLines = nonEmptyLines }
        let singleLine = contentLines.joined(separator: " ")
        let cleaned = singleLine.trimmingCharacters(in: CharacterSet(charactersIn: "#-* "))
        // First sentence up to 220 characters so findings stay concise.
        if let dot = cleaned.firstIndex(of: ".") {
            let sentence = String(cleaned[...dot])
            if sentence.count <= 220 { return sentence }
        }
        if cleaned.count > 220 {
            return String(cleaned.prefix(217)) + "..."
        }
        return cleaned
    }

    private static func firstBlocks(_ lines: [String], maxCount: Int) -> [(start: Int, end: Int)] {
        var blocks: [(Int, Int)] = []
        var start: Int? = nil
        for (index, line) in lines.enumerated() {
            if line.trimmingCharacters(in: .whitespaces).isEmpty {
                if let s = start {
                    blocks.append((s, index))
                    if blocks.count >= maxCount { return blocks }
                }
                start = nil
            } else if start == nil {
                start = index + 1
            }
        }
        if let s = start { blocks.append((s, lines.count)) }
        return Array(blocks.prefix(maxCount))
    }
}
