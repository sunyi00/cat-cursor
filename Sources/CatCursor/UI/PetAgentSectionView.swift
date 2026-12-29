import SwiftUI
import CatCursorCore

/// Desktop pet mode Pet Agent controls and human approval gate inside the menu bar popover.
public struct PetAgentSectionView: View {
    @ObservedObject var controller: PetAgentController
    @ObservedObject var settings: AppSettings

    public init(controller: PetAgentController, settings: AppSettings) {
        self.controller = controller
        self.settings = settings
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Label("Pet Agent", systemImage: "pawprint.fill")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(CatTheme.ink)
                Spacer()
                Text(statusBadgeText)
                    .font(.system(size: 10, weight: .semibold))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(badgeColor.opacity(0.22), in: Capsule())
                    .foregroundStyle(CatTheme.ink)
            }

            Text("Researches an approved read-only folder, verifies citations, and waits for your approval before exporting.")
                .font(.system(size: 10))
                .foregroundStyle(CatTheme.text)
                .fixedSize(horizontal: false, vertical: true)

            if let state = controller.runState {
                activeRunContent(state)
            } else {
                idleStartContent
            }

            if let error = controller.lastError {
                Text(error)
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(Color(red: 0.78, green: 0.18, blue: 0.16))
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(10)
        .background(CatTheme.ground.opacity(0.65), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    // MARK: - Idle form

    private var idleStartContent: some View {
        VStack(alignment: .leading, spacing: 8) {
            TextField("Question to research", text: $settings.petAgentQuestion)
                .textFieldStyle(.roundedBorder)
                .font(.system(size: 11))

            HStack(spacing: 6) {
                Button("Choose folder…") {
                    controller.chooseCorpusFolder()
                }
                .font(.system(size: 10, weight: .semibold))
                .buttonStyle(.plain)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(CatTheme.paper, in: Capsule())
                .overlay(Capsule().stroke(CatTheme.line, lineWidth: 1))

                Text(settings.petAgentCorpusPath.isEmpty ? "No read-only folder chosen" : settings.petAgentCorpusPath)
                    .font(.system(size: 10))
                    .foregroundStyle(settings.petAgentCorpusPath.isEmpty ? CatTheme.text : CatTheme.ink)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer(minLength: 0)
            }

            Button {
                controller.start()
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "play.fill")
                        .font(.system(size: 9, weight: .bold))
                    Text("Start Pet Agent")
                        .font(.system(size: 11, weight: .semibold))
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 7)
                .background(canStart ? CatTheme.ink : CatTheme.dim, in: Capsule())
                .foregroundStyle(canStart ? Color.white : CatTheme.text)
            }
            .buttonStyle(.plain)
            .disabled(!canStart)
        }
    }

    private var canStart: Bool {
        !settings.petAgentCorpusPath.trimmingCharacters(in: .whitespaces).isEmpty
            && !settings.petAgentQuestion.trimmingCharacters(in: .whitespaces).isEmpty
    }

    // MARK: - Active / settled run

    @ViewBuilder
    private func activeRunContent(_ state: PetRunState) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 10) {
                Text("Attempt \(min(state.attemptsUsed + (state.status == .running ? 1 : 0), controller.maxAttempts))/\(controller.maxAttempts)")
                    .font(.system(size: 10, weight: .medium, design: .monospaced))
                Text("Tools \(state.toolCallsUsed)")
                    .font(.system(size: 10, weight: .medium, design: .monospaced))
                Text("Draft v\(state.draftVersion)")
                    .font(.system(size: 10, weight: .medium, design: .monospaced))
            }
            .foregroundStyle(CatTheme.text)

            if state.status == .running {
                HStack(spacing: 8) {
                    ProgressView()
                        .scaleEffect(0.6)
                        .frame(width: 14, height: 14)
                    Text(phaseText(state))
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(CatTheme.ink)
                    Spacer()
                    Button("Cancel") { controller.cancel() }
                        .font(.system(size: 10, weight: .semibold))
                        .buttonStyle(.plain)
                        .foregroundStyle(CatTheme.text)
                }
            }

            if state.status == .awaitingApproval, let package = controller.approvalPackage {
                approvalCard(package)
            }

            if let reason = state.stopReason, state.status != .awaitingApproval {
                Text(reason)
                    .font(.system(size: 10))
                    .foregroundStyle(CatTheme.text)
                    .fixedSize(horizontal: false, vertical: true)
            }

            HStack(spacing: 8) {
                Button("Run folder") { controller.openRunFolder() }
                    .font(.system(size: 10, weight: .semibold))
                    .buttonStyle(.plain)
                    .foregroundStyle(CatTheme.ink)
                if let path = state.exportedPath, state.status == .accepted {
                    Text("Saved: \(URL(fileURLWithPath: path).lastPathComponent)")
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(CatTheme.text)
                }
                Spacer()
                if state.status != .running {
                    Button("New task") { controller.resetToIdle() }
                        .font(.system(size: 10, weight: .semibold))
                        .buttonStyle(.plain)
                        .foregroundStyle(CatTheme.ink)
                }
            }
        }
    }

    @ViewBuilder
    private func approvalCard(_ package: PetApprovalPackage) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("Approval package")
                    .font(.system(size: 11, weight: .bold))
                Spacer()
                Text("v\(package.draftVersion) · \(String(package.contentHash.prefix(8)))")
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
            }
            .foregroundStyle(CatTheme.ink)

            // Actions sit directly under the version identity so they are visible without scrolling.
            HStack(spacing: 8) {
                Button {
                    controller.approve(package: package)
                } label: {
                    Text("Approve & Export")
                        .font(.system(size: 11, weight: .semibold))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 6)
                        .background(CatTheme.amber, in: Capsule())
                        .foregroundStyle(CatTheme.ink)
                }
                .buttonStyle(.plain)

                Button("Reject") {
                    controller.reject()
                }
                .font(.system(size: 11, weight: .semibold))
                .buttonStyle(.plain)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(CatTheme.paper, in: Capsule())
                .foregroundStyle(CatTheme.text)
            }

            ForEach(package.checksSummary.prefix(3), id: \.self) { check in
                HStack(alignment: .top, spacing: 5) {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 10))
                        .foregroundStyle(Color(red: 0.2, green: 0.62, blue: 0.3))
                    Text(check)
                        .font(.system(size: 9.5))
                        .foregroundStyle(CatTheme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            Text("Sources (\(package.citations.count))")
                .font(.system(size: 10, weight: .bold))
                .foregroundStyle(CatTheme.text)
            ForEach(Array(package.citations.prefix(4)), id: \.evidenceID) { citation in
                Text("• \(citation.evidenceID)")
                    .font(.system(size: 9.5, design: .monospaced))
                    .lineLimit(1)
                    .foregroundStyle(CatTheme.ink)
            }
            if package.citations.count > 4 {
                Text("+ \(package.citations.count - 4) more citations")
                    .font(.system(size: 9.5))
                    .foregroundStyle(CatTheme.text)
            }

            if !package.limitations.isEmpty {
                Text("Limitations")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(CatTheme.text)
                ForEach(package.limitations.prefix(2), id: \.self) { item in
                    Text("• \(item)")
                        .font(.system(size: 9.5))
                        .foregroundStyle(CatTheme.text)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .padding(8)
        .background(CatTheme.paper, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(CatTheme.amber, lineWidth: 1))
    }

    // MARK: - Labels

    private var statusBadgeText: String {
        guard let status = controller.runState?.status else { return "Ready" }
        switch status {
        case .running: return "Working"
        case .awaitingApproval: return "Needs review"
        case .accepted: return "Exported"
        case .rejected: return "Rejected"
        case .blocked: return "Blocked"
        case .exhausted: return "Exhausted"
        case .cancelled: return "Cancelled"
        }
    }

    private var badgeColor: Color {
        guard let status = controller.runState?.status else { return CatTheme.line }
        switch status {
        case .awaitingApproval: return CatTheme.amber
        case .accepted: return Color(red: 0.25, green: 0.68, blue: 0.35)
        case .blocked, .exhausted, .rejected: return Color(red: 0.85, green: 0.4, blue: 0.3)
        case .running, .cancelled: return CatTheme.dim
        }
    }

    private func phaseText(_ state: PetRunState) -> String {
        switch state.phase {
        case "discover": return "Searching for supporting evidence…"
        case "challenge": return "Looking for counter-evidence…"
        case "synthesize": return "Sitting down to write draft v\(state.draftVersion + 1)…"
        case "verify": return "Checking citations and passages…"
        case "repair": return "Repairing defects with tickets (\(state.unresolvedClaims.count))…"
        default: return "Working…"
        }
    }
}
