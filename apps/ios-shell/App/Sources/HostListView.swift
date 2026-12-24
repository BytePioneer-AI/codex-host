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
                        Label(L10n.HostList.emptyTitle, systemImage: "desktopcomputer")
                    } description: {
                        Text(L10n.HostList.emptyDescription)
                    } actions: {
                        Button {
                            appState.presentPairNewHost()
                        } label: {
                            Label(L10n.HostList.addComputer, systemImage: "qrcode.viewfinder")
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
                                    Label(L10n.Common.delete, systemImage: "trash")
                                }
                                Button {
                                    beginRename(host)
                                } label: {
                                    Label(L10n.Common.rename, systemImage: "pencil")
                                }
                                .tint(.blue)
                            }
                            .contextMenu {
                                Button {
                                    beginRename(host)
                                } label: {
                                    Label(L10n.Common.rename, systemImage: "pencil")
                                }
                                Button(role: .destructive) {
                                    hostToDelete = host
                                } label: {
                                    Label(L10n.Common.delete, systemImage: "trash")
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
                    .accessibilityLabel(L10n.HostList.notifications)

                    Button {
                        appState.presentPairNewHost()
                    } label: {
                        Image(systemName: "plus")
                    }
                    .accessibilityLabel(L10n.HostList.addComputer)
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
            .alert(L10n.HostList.deleteFailedTitle, isPresented: $deleteFailed) {
                Button(L10n.Common.ok, role: .cancel) {}
            } message: {
                Text(L10n.HostList.deleteFailedMessage)
            }
            .confirmationDialog(
                L10n.HostList.deleteConfirmTitle(
                    name: hostToDelete?.name ?? L10n.HostList.deleteFallbackName
                ),
                isPresented: Binding(
                    get: { hostToDelete != nil },
                    set: { if !$0 { hostToDelete = nil } }
                ),
                titleVisibility: .visible
            ) {
                Button(L10n.HostList.deleteConfirmAction, role: .destructive) {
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
                Button(L10n.Common.cancel, role: .cancel) {
                    hostToDelete = nil
                }
            } message: {
                Text(L10n.HostList.deleteConfirmMessage)
            }
        }
    }

    private func beginRename(_ host: HostProfile) {
        renameDraft = host.name
        hostToRename = host
    }
}

struct HostRowView: View {
    private static let lastOpenedFormatter: RelativeDateTimeFormatter = {
        let formatter = RelativeDateTimeFormatter()
        formatter.locale = .autoupdatingCurrent
        formatter.unitsStyle = .full
        formatter.dateTimeStyle = .named
        return formatter
    }()

    let host: HostProfile

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                Text(host.name)
                    .font(.headline)
                    .lineLimit(1)
                Spacer(minLength: 8)
                if let lastOpenedAt = host.lastOpenedAt {
                    Text(Self.lastOpenedFormatter.localizedString(for: lastOpenedAt, relativeTo: Date()))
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
        let label = localizedLabel(for: level, isRelayV2: isRelayV2)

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

    private func localizedLabel(for level: TransportSecurityLevel, isRelayV2: Bool) -> String {
        switch level {
        case .https:
            return isRelayV2 ? L10n.Transport.relayHttps : L10n.Transport.https
        case .localUnencryptedHttp:
            return L10n.Transport.localHttp
        case .publicUnencryptedHttp:
            return L10n.Transport.publicHttp
        }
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
