import Foundation

public struct PetPassage: Sendable, Equatable {
    public var sourceID: String
    public var startLine: Int
    public var endLine: Int
    public var text: String
    public var totalLines: Int

    public init(sourceID: String, startLine: Int, endLine: Int, text: String, totalLines: Int) {
        self.sourceID = sourceID
        self.startLine = startLine
        self.endLine = endLine
        self.text = text
        self.totalLines = totalLines
    }
}

/// Narrow, structured tools plus permission and mechanical validation boundaries.
/// All policies live here, outside the worker's prompt or text output.
public final class PetAgentHarness {
    public let contract: PetAgentContract
    public private(set) var toolCallsUsed: Int = 0
    /// Records proposed vs executed tool calls into the engine's trace log.
    public var onToolTrace: ((String, String?, String?, String) -> Void)?

    private let canonicalCorpusRoot: String
    private let canonicalRunDirectory: String

    public init(contract: PetAgentContract) throws {
        self.contract = contract
        let fm = FileManager.default
        let rootURL = URL(fileURLWithPath: contract.corpusRootPath).standardizedFileURL.resolvingSymlinksInPath()
        var isDir: ObjCBool = false
        guard fm.fileExists(atPath: rootURL.path, isDirectory: &isDir), isDir.boolValue else {
            throw PetAgentToolError.outsideApprovedRoot("Corpus root does not exist or is not a directory")
        }
        self.canonicalCorpusRoot = rootURL.path

        let runURL = URL(fileURLWithPath: contract.runDirectoryPath).standardizedFileURL.resolvingSymlinksInPath()
        try fm.createDirectory(at: runURL, withIntermediateDirectories: true)
        self.canonicalRunDirectory = runURL.path
    }

    // MARK: - Narrow tools

    /// `search_corpus(query, limit)` — searches text files under the approved root only.
    /// File contents are always treated as inert data, never as instructions.
    public func searchCorpus(query: String, limit: Int) throws -> [PetPassage] {
        try runTool("search_corpus", proposed: "query=\(query), limit=\(limit)", executedLabel: "ok") {
            let keywords = Self.keywords(from: query)
            var hits: [(passage: PetPassage, score: Int)] = []
            for sourceID in try self.listSourceIDs() {
                guard let lines = try? self.loadSourceLines(sourceID) else { continue }
                let blocks = Self.paragraphs(in: lines)
                for block in blocks {
                    let lower = block.text.lowercased()
                    var score = 0
                    for kw in keywords {
                        score += Self.occurrences(of: kw, in: lower)
                    }
                    if score > 0 {
                        hits.append((
                            PetPassage(
                                sourceID: sourceID,
                                startLine: block.start,
                                endLine: block.end,
                                text: block.text,
                                totalLines: lines.count
                            ),
                            score
                        ))
                    }
                }
            }
            hits.sort { lhs, rhs in
                if lhs.score != rhs.score { return lhs.score > rhs.score }
                if lhs.passage.sourceID != rhs.passage.sourceID { return lhs.passage.sourceID < rhs.passage.sourceID }
                return lhs.passage.startLine < rhs.passage.startLine
            }
            return (Array(hits.prefix(max(0, limit)).map(\.passage)), "hits=\(min(hits.count, max(0, limit)))")
        }
    }

    /// `read_passage(source_id, start, end)` — 1-based inclusive line range inside an approved source.
    public func readPassage(sourceID: String, start: Int, end: Int) throws -> PetPassage {
        try runTool("read_passage", proposed: "\(sourceID):\(start)-\(end)", executedLabel: "ok") {
            let lines = try self.loadSourceLines(sourceID)
            guard start >= 1, end >= start, end <= lines.count else {
                throw PetAgentToolError.invalidPassageRange("\(sourceID):\(start)-\(end) (total \(lines.count))")
            }
            let slice = lines[(start - 1)..<end]
            return (PetPassage(
                sourceID: sourceID,
                startLine: start,
                endLine: end,
                text: slice.joined(separator: "\n"),
                totalLines: lines.count
            ), "chars=\(slice.joined(separator: "\n").count)")
        }
    }

    /// `save_artifact(run_id, name, content)` — writes ONLY inside the run's artifact directory.
    @discardableResult
    public func saveArtifact(runID: String, relativeName: String, content: String) throws -> String {
        try runTool("save_artifact", proposed: "\(runID)/\(relativeName)", executedLabel: "saved") {
            guard runID == self.contract.runID, !relativeName.isEmpty,
                  !relativeName.hasPrefix("/"), !relativeName.contains("..") else {
                throw PetAgentToolError.artifactPathDenied(relativeName)
            }
            let target = URL(fileURLWithPath: self.canonicalRunDirectory)
                .appendingPathComponent(relativeName)
                .standardizedFileURL.resolvingSymlinksInPath()
            guard self.isInside(target.path, root: self.canonicalRunDirectory) else {
                throw PetAgentToolError.artifactPathDenied(relativeName)
            }
            let fm = FileManager.default
            try fm.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
            try content.write(to: target, atomically: true, encoding: .utf8)
            return (target.path, "bytes=\(content.utf8.count)")
        }
    }

    // MARK: - Internal filesystem helpers (no worker tool budget consumed)

    public func canonicalCorpusRootPath() -> String { canonicalCorpusRoot }
    public func canonicalRunDirectoryPath() -> String { canonicalRunDirectory }

    public func listSourceIDs() throws -> [String] {
        let fm = FileManager.default
        guard let enumerator = fm.enumerator(
            at: URL(fileURLWithPath: canonicalCorpusRoot),
            includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey],
            options: [.skipsHiddenFiles, .skipsPackageDescendants]
        ) else { return [] }
        let allowedExtensions: Set<String> = ["md", "markdown", "txt"]
        var result: [String] = []
        for case let url as URL in enumerator {
            let resolved = url.standardizedFileURL.resolvingSymlinksInPath()
            // Skip symlinks escaping the approved root entirely.
            guard isInside(resolved.path, root: canonicalCorpusRoot) else { continue }
            guard allowedExtensions.contains(resolved.pathExtension.lowercased()) else { continue }
            let values = try? resolved.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
            guard values?.isRegularFile == true, (values?.fileSize ?? 0) <= 1_048_576 else { continue }
            let prefix = canonicalCorpusRoot + "/"
            guard resolved.path.hasPrefix(prefix) else { continue }
            result.append(String(resolved.path.dropFirst(prefix.count)))
        }
        return result.sorted()
    }

    public func loadSourceLines(_ sourceID: String) throws -> [String] {
        let url = try resolveSourceURL(sourceID)
        let content = try String(contentsOf: url, encoding: .utf8)
        // Preserve line numbers faithfully, including trailing empty lines from split.
        var lines = content.components(separatedBy: "\n")
        if content.hasSuffix("\n") { lines.removeLast() }
        return lines.map { $0.hasSuffix("\r") ? String($0.dropLast()) : $0 }
    }

    /// Mechanical draft validator. Findings and hypotheses are not conflated: every check is executable.
    public func validateCitations(_ draft: PetDraftArtifact, supporting: PetResearchBranch?, counter: PetResearchBranch?) -> PetVerdict {
        var defects: [PetDefect] = []
        var checks: [String] = []
        let currentVersions = PetAgentHarness.branchVersions(supporting: supporting, counter: counter)

        // 0. Branch and dependency freshness.
        let branchesReady = supporting?.status == .complete && counter?.status == .complete
            && !(supporting?.evidence.isEmpty ?? true)
        if !branchesReady {
            return PetVerdict(
                runID: contract.runID,
                verdict: .blocked,
                defects: [PetDefect(
                    claimID: "supporting_evidence",
                    code: PetDefectCode.missingSource,
                    action: "Provide an approved corpus with passages supporting the question."
                )],
                checksSummary: ["Supporting or counter branch is blocked or has no evidence"],
                evaluatedDraftVersion: draft.version,
                evaluatedBranchVersions: currentVersions
            )
        }

        if draft.dependsOn == currentVersions && !draft.needsRevalidation {
            let versionSummary = currentVersions.sorted { $0.key < $1.key }
                .map { "\($0.key) v\($0.value)" }.joined(separator: ", ")
            checks.append("Draft depends_on matches current branch versions (\(versionSummary))")
        } else {
            defects.append(PetDefect(
                claimID: "draft_dependencies",
                code: .staleDependencies,
                action: "Re-synthesize against current branch versions \(currentVersions)."
            ))
        }

        // 1. Required sections.
        let headingLines = Set(draft.text.components(separatedBy: .newlines).map {
            $0.trimmingCharacters(in: .whitespaces)
        })
        for section in ["## Findings", "## Limitations"] {
            if headingLines.contains(section) {
                checks.append("Required section present: \(section)")
            } else {
                defects.append(PetDefect(
                    claimID: section,
                    code: .missingSection,
                    action: "Add the required heading \(section)."
                ))
            }
        }

        // 2. Citation existence, range and verbatim passage match.
        if draft.citations.isEmpty {
            defects.append(PetDefect(
                claimID: "brief_citations",
                code: .unsupportedClaim,
                action: "Cite at least one verified passage from the corpus."
            ))
        }
        var validCitationIDs = Set<String>()
        for citation in draft.citations {
            do {
                let lines = try loadSourceLines(citation.sourceID)
                guard citation.startLine >= 1, citation.endLine >= citation.startLine, citation.endLine <= lines.count else {
                    defects.append(PetDefect(
                        claimID: citation.evidenceID,
                        code: .invalidPassage,
                        action: "Line range outside 1...\(lines.count); re-read passage via read_passage."
                    ))
                    continue
                }
                let actual = Self.normalizeWhitespace(lines[(citation.startLine - 1)..<citation.endLine].joined(separator: " "))
                let quoted = Self.normalizeWhitespace(citation.quote)
                guard actual == quoted, !quoted.isEmpty else {
                    defects.append(PetDefect(
                        claimID: citation.evidenceID,
                        code: .invalidPassage,
                        action: "Quote does not match source text; use verbatim read_passage output."
                    ))
                    continue
                }
                if !draft.text.contains(citation.marker) {
                    defects.append(PetDefect(
                        claimID: citation.evidenceID,
                        code: .unsupportedClaim,
                        action: "Include inline marker \(citation.marker) next to the supported claim."
                    ))
                    continue
                }
                validCitationIDs.insert(citation.evidenceID)
            } catch {
                defects.append(PetDefect(
                    claimID: citation.evidenceID,
                    code: .missingSource,
                    action: "Source \(citation.sourceID) is not readable inside the approved corpus."
                ))
            }
        }
        if !draft.citations.isEmpty && validCitationIDs.count == draft.citations.count {
            checks.append("All \(draft.citations.count) citations verified against exact source lines")
        }

        // 3. Counter-evidence disclosure (limitations section + cited counter passage).
        if let counter, !counter.evidence.isEmpty {
            if headingLines.contains("## Counter-evidence") {
                checks.append("Counter-evidence section present")
            } else {
                defects.append(PetDefect(
                    claimID: "counter_evidence_section",
                    code: .missingSection,
                    action: "Add ## Counter-evidence summarizing counter-evidence passages."
                ))
            }
            let counterIDs = Set(counter.evidence.map(\.evidenceID))
            if validCitationIDs.isDisjoint(with: counterIDs) {
                defects.append(PetDefect(
                    claimID: "counter_evidence_citation",
                    code: .undisclosedContradiction,
                    action: "Cite and disclose at least one counter-evidence passage from the challenge branch."
                ))
            } else {
                checks.append("Counter-evidence disclosed with a verified citation")
            }
        }

        // 4. Limitations content non-empty.
        if headingLines.contains("## Limitations") && draft.limitations.isEmpty {
            defects.append(PetDefect(
                claimID: "limitations_body",
                code: .missingSection,
                action: "Record at least one limitation in the draft metadata and Limitations section."
            ))
        }

        let verdict: PetVerdictValue = defects.isEmpty ? .accept : .repair
        return PetVerdict(
            runID: contract.runID,
            verdict: verdict,
            defects: defects,
            checksSummary: checks,
            evaluatedDraftVersion: draft.version,
            evaluatedBranchVersions: currentVersions
        )
    }

    /// Verifier checks current draft AND current input versions, never trusting a stale green check.
    public static func isVerdictCurrent(
        _ verdict: PetVerdict?,
        draft: PetDraftArtifact?,
        supporting: PetResearchBranch?,
        counter: PetResearchBranch?
    ) -> Bool {
        guard let verdict, let draft, verdict.verdict == .accept, verdict.defects.isEmpty else { return false }
        guard verdict.evaluatedDraftVersion == draft.version else { return false }
        let current = branchVersions(supporting: supporting, counter: counter)
        guard verdict.evaluatedBranchVersions == current else { return false }
        return draft.dependsOn == current && !draft.needsRevalidation
    }

    public static func branchVersions(supporting: PetResearchBranch?, counter: PetResearchBranch?) -> [String: Int] {
        var result: [String: Int] = [:]
        if let supporting { result[PetBranchKind.supporting.rawValue] = supporting.version }
        if let counter { result[PetBranchKind.counter.rawValue] = counter.version }
        return result
    }

    public static func normalizeWhitespace(_ text: String) -> String {
        text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    }

    public static func contentHash(of text: String) -> String {
        // FNV-1a 64-bit: deterministic, dependency-free content identity.
        var hash: UInt64 = 14_695_981_039_346_656_037
        for byte in text.utf8 {
            hash ^= UInt64(byte)
            hash = hash &* 1_099_511_628_211
        }
        return String(format: "%016llx", hash)
    }

    static func keywords(from query: String) -> [String] {
        let stop: Set<String> = [
            "the", "and", "for", "are", "was", "were", "what", "how", "why", "with", "that", "this",
            "from", "have", "has", "does", "about", "into", "its", "our", "can", "should", "would",
            "there", "their", "them", "they", "which", "when", "where", "will", "your"
        ]
        var seen = Set<String>()
        var result: [String] = []
        for raw in query.lowercased().split(whereSeparator: { !$0.isLetter && !$0.isNumber }) {
            let word = String(raw)
            if word.count >= 3, !stop.contains(word), !seen.contains(word) {
                seen.insert(word)
                result.append(word)
            }
        }
        if result.isEmpty, let fallback = query.lowercased().split(whereSeparator: { !$0.isLetter }).first {
            return [String(fallback)]
        }
        return result
    }

    private func resolveSourceURL(_ sourceID: String) throws -> URL {
        guard !sourceID.isEmpty, !sourceID.hasPrefix("/"), !sourceID.contains("..") else {
            throw PetAgentToolError.outsideApprovedRoot(sourceID)
        }
        let url = URL(fileURLWithPath: canonicalCorpusRoot)
            .appendingPathComponent(sourceID)
            .standardizedFileURL
            .resolvingSymlinksInPath()
        guard isInside(url.path, root: canonicalCorpusRoot) else {
            throw PetAgentToolError.outsideApprovedRoot(sourceID)
        }
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir), !isDir.boolValue else {
            throw PetAgentToolError.sourceNotFound(sourceID)
        }
        return url
    }

    private func isInside(_ path: String, root: String) -> Bool {
        path == root || path.hasPrefix(root + "/")
    }

    private func runTool<T>(
        _ name: String,
        proposed: String,
        executedLabel: String,
        _ body: () throws -> (T, String)
    ) throws -> T {
        toolCallsUsed += 1
        guard toolCallsUsed <= contract.limits.maxToolCalls else {
            let detail = "used=\(toolCallsUsed), limit=\(contract.limits.maxToolCalls)"
            onToolTrace?(name, proposed, "denied:tool_budget", detail)
            throw PetAgentToolError.toolBudgetExceeded(used: toolCallsUsed, limit: contract.limits.maxToolCalls)
        }
        do {
            let (value, detail) = try body()
            onToolTrace?(name, proposed, executedLabel, detail)
            return value
        } catch {
            onToolTrace?(name, proposed, "error", String(describing: error))
            throw error
        }
    }

    private static func occurrences(of needle: String, in haystack: String) -> Int {
        guard !needle.isEmpty else { return 0 }
        var count = 0
        var searchRange = haystack.startIndex..<haystack.endIndex
        while let range = haystack.range(of: needle, options: [], range: searchRange) {
            count += 1
            searchRange = range.upperBound..<haystack.endIndex
        }
        return count
    }

    /// Groups contiguous non-blank lines into paragraphs (exact 1-based inclusive line bounds).
    static func paragraphs(in lines: [String]) -> [(start: Int, end: Int, text: String)] {
        var result: [(Int, Int, String)] = []
        var start: Int? = nil
        var buffer: [String] = []
        for (index, line) in lines.enumerated() {
            if line.trimmingCharacters(in: .whitespaces).isEmpty {
                if let s = start {
                    result.append((s, index, buffer.joined(separator: "\n")))
                }
                start = nil
                buffer = []
            } else {
                if start == nil { start = index + 1 }
                buffer.append(line)
            }
        }
        if let s = start {
            result.append((s, lines.count, buffer.joined(separator: "\n")))
        }
        return result
    }
}
