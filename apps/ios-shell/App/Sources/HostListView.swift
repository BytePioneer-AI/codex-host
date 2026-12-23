import CodexHostCore
import SwiftUI

struct HostListView: View {
    @ObservedObject var appState: AppState

    @State private var hostToRename: HostProfile?
    @State private var renameDraft = ""
    @State private var hostToDelete: HostProfile?
    @State private var deleteFailed = false

    var body: some View {
        NavigationStack {
            Group {
                if appState.hosts.isEmpty {
                    ContentUnavailableView {
                        Label("No Paired Computers", systemImage: "desktopcomputer")
                    } description: {
                        Text("Scan a pairing QR code from codexhost on your computer, or enter its address and token manually.")
                    } actions: {
                        Button {
                            appState.presentPairNewHost()
                        } label: {
                            Label("Pair Computer", systemImage: "qrcode.viewfinder")
                        }
                        .buttonStyle(.borderedProminent)
                    }
                } else {
                    List {
                        ForEach(appState.hosts) { host in
                            Button {
                                appState.openHost(host.id)
                            } label: {
                                HostRowView(host: host)
                            }
                            .buttonStyle(.plain)
                            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                Button(role: .destructive) {
                                    hostToDelete = host
                                } label: {
                                    Label("Delete", systemImage: "trash")
                                }
                                Button {
                                    beginRename(host)
                                } label: {
                                    Label("Rename", systemImage: "pencil")
                                }
                                .tint(.blue)
                            }
                            .contextMenu {
                                Button {
                                    beginRename(host)
                                } label: {
                                    Label("Rename", systemImage: "pencil")
                                }
                                Button(role: .destructive) {
                                    hostToDelete = host
                                } label: {
                                    Label("Delete", systemImage: "trash")
                                }
                            }
                        }
                    }
                    .listStyle(.insetGrouped)
                }
            }
            .navigationTitle("codexhost")
            .toolbar {
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button {
                        appState.isShowingNotificationSettings = true
                    } label: {
                        Image(systemName: "bell")
                    }
                    .accessibilityLabel("Notifications")

                    Button {
                        appState.presentPairNewHost()
                    } label: {
                        Image(systemName: "plus")
                    }
                    .accessibilityLabel("Pair Computer")
                }
            }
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
            .alert("Couldn’t Remove Computer", isPresented: $deleteFailed) {
                Button("OK", role: .cancel) {}
            } message: {
                Text("Some data could not be removed. The computer is still listed so you can try again.")
            }
            .confirmationDialog(
                "Remove \(hostToDelete?.name ?? "computer")?",
                isPresented: Binding(
                    get: { hostToDelete != nil },
                    set: { if !$0 { hostToDelete = nil } }
                ),
                titleVisibility: .visible
            ) {
                Button("Delete Computer & Clear Data", role: .destructive) {
                    if let target = hostToDelete {
                        Task {
                            do {
                                try await appState.deleteHost(id: target.id)
                            } catch {
                                deleteFailed = true
                            }
                        }
                    }
                    hostToDelete = nil
                }
                Button("Cancel", role: .cancel) {
                    hostToDelete = nil
                }
            } message: {
                Text("This deletes the saved access token from Keychain and wipes this computer's isolated browser storage.")
            }
        }
    }

    private func beginRename(_ host: HostProfile) {
        renameDraft = host.name
        hostToRename = host
    }
}

struct HostRowView: View {
    let host: HostProfile

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                Text(host.name)
                    .font(.headline)
                    .lineLimit(1)
                Spacer(minLength: 8)
                if let lastOpenedAt = host.lastOpenedAt {
                    Text(lastOpenedAt, style: .relative)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            Text(host.displayAddress)
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .lineLimit(1)

            if let origin = host.parsedOrigin {
                TransportSecurityBadge(origin: origin, isRelayV2: host.isRelayV2)
            }
        }
        .padding(.vertical, 4)
        .contentShape(Rectangle())
    }
}

struct TransportSecurityBadge: View {
    let origin: Origin
    let isRelayV2: Bool

    var body: some View {
        let level = TransportSecurity.classify(origin)
        let label = TransportSecurity.badgeLabel(for: origin, isRelayV2: isRelayV2)

        HStack(spacing: 4) {
            Image(systemName: iconName(for: level))
                .font(.caption2)
            Text(label)
                .font(.caption2.weight(.medium))
        }
        .foregroundStyle(tintColor(for: level))
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .background(tintColor(for: level).opacity(0.12), in: Capsule())
    }

    private func iconName(for level: TransportSecurityLevel) -> String {
        switch level {
        case .https: return "lock.fill"
        case .localUnencryptedHttp: return "wifi"
        case .publicUnencryptedHttp: return "exclamationmark.triangle.fill"
        }
    }

    private func tintColor(for level: TransportSecurityLevel) -> Color {
        switch level {
        case .https: return .green
        case .localUnencryptedHttp: return .orange
        case .publicUnencryptedHttp: return .red
        }
    }
}
