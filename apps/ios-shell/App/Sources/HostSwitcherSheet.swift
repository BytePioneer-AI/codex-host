import CodexHostCore
import SwiftUI
import UIKit

struct HostSwitcherSheet: View {
    @Environment(\.dismiss) private var dismiss

    @ObservedObject var appState: AppState
    let activeHostID: UUID
    let sessionStatus: SessionWebViewController.SessionStatus
    let onSelectHost: (UUID) -> Void
    let onAddHost: () -> Void
    let onShowAllHosts: () -> Void

    @State private var hostToRename: HostProfile?
    @State private var renameDraft = ""

    var body: some View {
        NavigationStack {
            List {
                Section(L10n.Switcher.sectionComputers) {
                    ForEach(appState.hosts) { host in
                        let isActive = host.id == activeHostID
                        Button {
                            if !isActive {
                                let feedback = UISelectionFeedbackGenerator()
                                feedback.selectionChanged()
                            }
                            onSelectHost(host.id)
                        } label: {
                            HStack(spacing: 12) {
                                Circle()
                                    .fill(isActive ? activeStatusColor : Color.secondary.opacity(0.35))
                                    .frame(width: 9, height: 9)

                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 6) {
                                        Text(host.name)
                                            .font(.body.weight(isActive ? .semibold : .regular))
                                            .foregroundStyle(.primary)
                                            .lineLimit(1)

                                        if isActive {
                                            Text(L10n.Switcher.activeBadge)
                                                .font(.caption2.weight(.medium))
                                                .foregroundStyle(Color.accentColor)
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 2)
                                                .background(Color.accentColor.opacity(0.12), in: Capsule())
                                        }
                                    }

                                    Text(isActive ? "\(activeStatusLabel) · \(host.displayAddress)" : host.displayAddress)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }

                                Spacer()

                                if isActive {
                                    Image(systemName: "checkmark")
                                        .font(.footnote.weight(.semibold))
                                        .foregroundStyle(Color.accentColor)
                                }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                            Button {
                                renameDraft = host.name
                                hostToRename = host
                            } label: {
                                Label(L10n.Common.rename, systemImage: "pencil")
                            }
                            .tint(.blue)
                        }
                    }
                }

                Section {
                    Button {
                        onAddHost()
                    } label: {
                        Label(L10n.Switcher.addComputer, systemImage: "plus.circle")
                    }

                    Button {
                        onShowAllHosts()
                    } label: {
                        Label(L10n.Switcher.allComputers, systemImage: "list.bullet")
                    }
                }
            }
            .navigationTitle(L10n.Switcher.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.Common.done) {
                        dismiss()
                    }
                    .fontWeight(.semibold)
                }
            }
            .alert(L10n.HostList.renameTitle, isPresented: Binding(
                get: { hostToRename != nil },
                set: { if !$0 { hostToRename = nil } }
            )) {
                TextField(L10n.HostList.renamePlaceholder, text: $renameDraft)
                Button(L10n.Common.save) {
                    if let target = hostToRename {
                        try? appState.renameHost(id: target.id, name: renameDraft)
                    }
                    hostToRename = nil
                }
                Button(L10n.Common.cancel, role: .cancel) {
                    hostToRename = nil
                }
            }
        }
    }

    private var activeStatusColor: Color {
        switch sessionStatus {
        case .connected: return .green
        case .connecting: return .orange
        case .error: return .red
        }
    }

    private var activeStatusLabel: String {
        switch sessionStatus {
        case .connected: return L10n.Switcher.statusConnected
        case .connecting: return L10n.Switcher.statusConnecting
        case .error: return L10n.Switcher.statusError
        }
    }
}
