import CodexHostCore
import SwiftUI
import UIKit

struct HostSwitcherSheet: View {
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
                Section("Computers") {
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
                                    Text(host.name)
                                        .font(.body.weight(isActive ? .semibold : .regular))
                                        .foregroundStyle(.primary)
                                        .lineLimit(1)
                                    Text(host.displayAddress)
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
                                Label("Rename", systemImage: "pencil")
                            }
                            .tint(.blue)
                        }
                    }
                }

                Section {
                    Button {
                        onAddHost()
                    } label: {
                        Label("Add Computer", systemImage: "plus.circle")
                    }

                    Button {
                        onShowAllHosts()
                    } label: {
                        Label("All Computers", systemImage: "list.bullet")
                    }
                }
            }
            .navigationTitle("Switch Computer")
            .navigationBarTitleDisplayMode(.inline)
            .alert("Rename Computer", isPresented: Binding(
                get: { hostToRename != nil },
                set: { if !$0 { hostToRename = nil } }
            )) {
                TextField("Name", text: $renameDraft)
                Button("Save") {
                    if let target = hostToRename {
                        try? appState.renameHost(id: target.id, name: renameDraft)
                    }
                    hostToRename = nil
                }
                Button("Cancel", role: .cancel) {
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
}
