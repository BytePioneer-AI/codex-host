import CodexHostCore
import SwiftUI

struct HostListView: View {
    private struct UnavailableAlertItem: Identifiable {
        let id = UUID()
        let name: String
        let reason: AccountDeviceUnavailableReason
    }

    @ObservedObject var appState: AppState

    @State private var hostToRename: HostProfile?
    @State private var renameDraft = ""
    @State private var hostToDelete: HostProfile?
    @State private var isDeletingHost = false
    @State private var deleteFailed = false
    @State private var unavailableAlert: UnavailableAlertItem?
    @State private var lastFailedDevice: MergedAccountDevice?

    var body: some View {
        NavigationStack {
            contentView
                .navigationTitle("codexhost")
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        accountToolbarButton
                    }

                    ToolbarItemGroup(placement: .topBarTrailing) {
                        Button {
                            appState.isShowingNotificationSettings = true
                        } label: {
                            Image(systemName: "bell")
                        }
                        .tint(OnboardingStyle.accent)
                        .accessibilityLabel(L10n.HostList.notifications)

                        Button {
                            appState.presentPairNewHost()
                        } label: {
                            Image(systemName: "plus")
                        }
                        .tint(OnboardingStyle.accent)
                        .accessibilityLabel(L10n.HostList.addComputer)
                    }
                }
                .task(id: appState.accountManager.isSignedIn) {
                    if appState.accountManager.isSignedIn {
                        await appState.refreshAccountDevices()
                    } else {
                        lastFailedDevice = nil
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
                .alert(
                    unavailableAlertTitle(for: unavailableAlert?.reason),
                    isPresented: Binding(
                        get: { unavailableAlert != nil },
                        set: { if !$0 { unavailableAlert = nil } }
                    )
                ) {
                    Button(L10n.HostList.addComputerManualFallback) {
                        unavailableAlert = nil
                        appState.presentPairNewHost()
                    }
                    Button(L10n.Common.ok, role: .cancel) {
                        unavailableAlert = nil
                    }
                } message: {
                    Text(unavailableAlertMessage(for: unavailableAlert))
                }
        }
        .alert(
            L10n.HostList.deleteConfirmTitle(
                name: hostToDelete?.name ?? L10n.HostList.deleteFallbackName
            ),
            isPresented: Binding(
                get: { hostToDelete != nil },
                set: { if !$0 { hostToDelete = nil } }
            ),
            presenting: hostToDelete
        ) { target in
            Button(L10n.HostList.deleteConfirmAction, role: .destructive) {
                guard !isDeletingHost else { return }
                isDeletingHost = true
                Task {
                    defer { isDeletingHost = false }
                    do {
                        try await appState.deleteHost(id: target.id)
                    } catch {
                        deleteFailed = true
                    }
                }
            }
            Button(L10n.Common.cancel, role: .cancel) {}
        } message: { _ in
            Text(L10n.HostList.deleteConfirmMessage)
        }
    }

    @ViewBuilder
    private var contentView: some View {
        if appState.accountManager.isSignedIn {
            let catalog = appState.mergedHostCatalog
            if catalog.isEmpty && !appState.accountManager.isLoadingDevices {
                EmptyHostListView(appState: appState)
                    .navigationBarTitleDisplayMode(.inline)
                    .refreshable {
                        await appState.refreshAccountDevices()
                    }
            } else {
                signedInList(catalog: catalog)
            }
        } else if appState.hosts.isEmpty {
            EmptyHostListView(appState: appState)
                .navigationBarTitleDisplayMode(.inline)
        } else {
            List {
                ForEach(appState.hosts) { host in
                    localHostRow(host)
                }
            }
            .listStyle(.insetGrouped)
        }
    }

    private func signedInList(catalog: MergedHostCatalog) -> some View {
        List {
            if let errorMessage = appState.accountManager.pairingError ?? appState.accountManager.devicesError {
                Section {
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(.orange)
                        VStack(alignment: .leading, spacing: 6) {
                            Text(errorMessage)
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                            if appState.accountManager.pairingError != nil,
                               let retryDevice = lastFailedDevice {
                                Button(L10n.Common.retry) {
                                    handleAccountDeviceTap(retryDevice)
                                }
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(OnboardingStyle.accent)
                                .buttonStyle(.plain)
                            }
                        }
                        Spacer(minLength: 4)
                        Button {
                            appState.accountManager.pairingError = nil
                            appState.accountManager.devicesError = nil
                            lastFailedDevice = nil
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundStyle(.tertiary)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.vertical, 2)
                }
            }

            if appState.accountManager.isLoadingDevices && catalog.isEmpty {
                Section {
                    HStack(spacing: 10) {
                        ProgressView()
                        Text(L10n.Account.loadingDevices)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 6)
                }
            }

            if !catalog.accountDevices.isEmpty {
                Section(L10n.HostList.sectionAccountComputers) {
                    ForEach(catalog.accountDevices) { item in
                        accountDeviceRow(item)
                    }
                }
            }

            if !catalog.localOnlyHosts.isEmpty {
                Section(L10n.HostList.sectionLocalComputers) {
                    ForEach(catalog.localOnlyHosts) { host in
                        localHostRow(host)
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .refreshable {
            await appState.refreshAccountDevices()
        }
    }

    @ViewBuilder
    private var accountToolbarButton: some View {
        Button {
            appState.presentAccountEntry()
        } label: {
            if let user = appState.accountManager.user {
                AccountAvatarView(user: user, size: 28)
            } else {
                Image(systemName: "person.crop.circle")
                    .font(.body)
            }
        }
        .tint(OnboardingStyle.accent)
        .accessibilityLabel(
            appState.accountManager.isSignedIn ? L10n.Account.manageTitle : L10n.Account.signIn
        )
    }

    @ViewBuilder
    private func accountDeviceRow(_ item: MergedAccountDevice) -> some View {
        let isPairingThis = appState.accountManager.pairingDeviceId == item.device.deviceId
        let isAnyPairing = appState.accountManager.pairingDeviceId != nil

        HStack(alignment: .center, spacing: 8) {
            Button {
                guard !isPairingThis else { return }
                handleAccountDeviceTap(item)
            } label: {
                AccountDeviceRowView(
                    item: item,
                    isPairing: isPairingThis,
                    pairingStatus: isPairingThis ? appState.accountManager.pairingStatusMessage : nil,
                    onCancelPairing: isPairingThis ? {
                        appState.accountManager.cancelActivePairing()
                    } : nil
                )
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .buttonStyle(.plain)
            .disabled(isAnyPairing && !isPairingThis)

            if let local = item.localProfile, !isPairingThis {
                hostActionsMenu(for: local)
            }
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if let local = item.localProfile {
                Button {
                    hostToDelete = local
                } label: {
                    Label(L10n.Common.delete, systemImage: "trash")
                }
                .tint(.red)
                Button {
                    beginRename(local)
                } label: {
                    Label(L10n.Common.rename, systemImage: "pencil")
                }
                .tint(.blue)
            }
        }
        .contextMenu {
            if let local = item.localProfile {
                Button {
                    beginRename(local)
                } label: {
                    Label(L10n.Common.rename, systemImage: "pencil")
                }
                Button(role: .destructive) {
                    hostToDelete = local
                } label: {
                    Label(L10n.Common.delete, systemImage: "trash")
                }
            }
        }
    }

    private func localHostRow(_ host: HostProfile) -> some View {
        HStack(alignment: .center, spacing: 8) {
            Button {
                appState.openHost(host.id)
            } label: {
                HostRowView(host: host)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .buttonStyle(.plain)

            hostActionsMenu(for: host)
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button {
                hostToDelete = host
            } label: {
                Label(L10n.Common.delete, systemImage: "trash")
            }
            .tint(.red)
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

    private func hostActionsMenu(for host: HostProfile) -> some View {
        Menu {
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
        } label: {
            Image(systemName: "ellipsis")
                .font(.body)
                .foregroundStyle(.secondary)
                .frame(width: 32, height: 32)
                .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .accessibilityLabel(L10n.HostList.moreActions)
    }

    private func handleAccountDeviceTap(_ item: MergedAccountDevice) {
        switch item.action {
        case .directConnect(let profile):
            lastFailedDevice = nil
            appState.openHost(profile.id)
        case .directKnock:
            Task {
                let connected = await appState.connectAccountDevice(item)
                lastFailedDevice = connected ? nil : item
            }
        case .unavailable(let reason):
            unavailableAlert = UnavailableAlertItem(name: item.displayName, reason: reason)
        }
    }

    private func unavailableAlertTitle(for reason: AccountDeviceUnavailableReason?) -> String {
        switch reason {
        case .remoteAccessDisabled:
            return L10n.Account.notShareableTitle
        case .missingHostPublicKey, .missingEndpoint, .none:
            return L10n.Account.unavailableTitle
        }
    }

    private func unavailableAlertMessage(for alert: UnavailableAlertItem?) -> String {
        guard let alert else { return "" }
        switch alert.reason {
        case .remoteAccessDisabled:
            return L10n.Account.notShareableMessage(name: alert.name)
        case .missingHostPublicKey:
            return L10n.Account.errorHostKeyMissing(name: alert.name)
        case .missingEndpoint:
            return L10n.Account.errorMissingEndpoint(name: alert.name)
        }
    }

    private func beginRename(_ host: HostProfile) {
        renameDraft = host.name
        hostToRename = host
    }
}

struct AccountDeviceRowView: View {
    let item: MergedAccountDevice
    let isPairing: Bool
    let pairingStatus: String?
    let onCancelPairing: (() -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(alignment: .center, spacing: 8) {
                Image(systemName: item.device.platformSymbolName)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(.secondary)
                    .frame(width: 18)

                Text(item.displayName)
                    .font(.headline)
                    .foregroundStyle(.primary)
                    .lineLimit(1)

                Spacer(minLength: 6)

                if let version = item.device.appVersion?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !version.isEmpty {
                    Text(version.hasPrefix("v") ? version : "v\(version)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            HStack(spacing: 6) {
                Text(item.device.platformDisplayName)
                    .font(.caption)
                    .foregroundStyle(.secondary)

                endpointBadge

                switch item.action {
                case .directConnect:
                    statusPill(
                        text: L10n.Account.badgePaired,
                        symbol: "checkmark.shield.fill",
                        tint: OnboardingStyle.accent
                    )
                case .directKnock:
                    EmptyView()
                case .unavailable(let reason):
                    unavailablePill(reason)
                }
            }

            if isPairing {
                HStack(spacing: 8) {
                    ProgressView()
                        .controlSize(.small)
                    Text(pairingStatus ?? L10n.Account.pairingEstablishing)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(OnboardingStyle.accent)
                    Spacer(minLength: 4)
                    if let onCancelPairing {
                        Button(L10n.Common.cancel) {
                            onCancelPairing()
                        }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)
                        .buttonStyle(.plain)
                    }
                }
                .padding(.top, 2)
            }
        }
        .padding(.vertical, 4)
        .contentShape(Rectangle())
    }

    @ViewBuilder
    private var endpointBadge: some View {
        switch item.device.endpointKind {
        case .relay:
            statusPill(
                text: L10n.Account.reachabilityRelay,
                symbol: "lock.fill",
                tint: .green
            )
        case .direct:
            statusPill(
                text: L10n.Account.reachabilityLan,
                symbol: "wifi",
                tint: .blue
            )
        case .unavailable:
            EmptyView()
        }
    }

    private func unavailablePill(_ reason: AccountDeviceUnavailableReason) -> some View {
        switch reason {
        case .remoteAccessDisabled:
            return statusPill(
                text: L10n.Account.badgeRemoteOff,
                symbol: "lock.slash",
                tint: .orange
            )
        case .missingHostPublicKey:
            return statusPill(
                text: L10n.Account.badgeUpdateRequired,
                symbol: "arrow.triangle.2.circlepath",
                tint: .orange
            )
        case .missingEndpoint:
            return statusPill(
                text: L10n.Account.badgeNoEndpoint,
                symbol: "network.slash",
                tint: .orange
            )
        }
    }

    private func statusPill(text: String, symbol: String, tint: Color) -> some View {
        HStack(spacing: 4) {
            Image(systemName: symbol)
                .font(.caption2)
            Text(text)
                .font(.caption2.weight(.medium))
        }
        .foregroundStyle(tint)
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .background(tint.opacity(0.12), in: Capsule())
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
