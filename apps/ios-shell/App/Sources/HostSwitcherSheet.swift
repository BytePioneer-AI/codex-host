import CodexHostCore
import SwiftUI
import UIKit

struct HostSwitcherSheet: View {
    private struct UnavailableAlertItem: Identifiable {
        let id = UUID()
        let name: String
        let reason: AccountDeviceUnavailableReason
    }

    @Environment(\.dismiss) private var dismiss

    @ObservedObject var appState: AppState
    let activeHostID: UUID
    let sessionStatus: SessionWebViewController.SessionStatus
    let onSelectHost: (UUID) -> Void
    let onAddHost: () -> Void
    let onShowAllHosts: () -> Void

    @State private var hostToRename: HostProfile?
    @State private var renameDraft = ""
    @State private var isShowingLocalAccountLogin = false
    @State private var isShowingLocalAccountSheet = false
    @State private var unavailableAlert: UnavailableAlertItem?

    var body: some View {
        NavigationStack {
            List {
                if appState.accountManager.isSignedIn {
                    signedInSections
                } else {
                    Section(L10n.Switcher.sectionComputers) {
                        ForEach(appState.hosts) { host in
                            localHostRow(host)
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
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        if appState.accountManager.isSignedIn {
                            isShowingLocalAccountSheet = true
                        } else {
                            isShowingLocalAccountLogin = true
                        }
                    } label: {
                        if let user = appState.accountManager.user {
                            AccountAvatarView(user: user, size: 26)
                        } else {
                            Image(systemName: "person.crop.circle")
                        }
                    }
                    .tint(OnboardingStyle.accent)
                    .accessibilityLabel(
                        appState.accountManager.isSignedIn ? L10n.Account.manageTitle : L10n.Account.signIn
                    )
                }

                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.Common.done) {
                        dismiss()
                    }
                    .fontWeight(.semibold)
                }
            }
            .task(id: appState.accountManager.isSignedIn) {
                if appState.accountManager.isSignedIn {
                    await appState.refreshAccountDevices()
                }
            }
            .refreshable {
                if appState.accountManager.isSignedIn {
                    await appState.refreshAccountDevices()
                }
            }
            .sheet(isPresented: $isShowingLocalAccountLogin) {
                AccountLoginSheet(accountManager: appState.accountManager)
            }
            .sheet(isPresented: $isShowingLocalAccountSheet) {
                AccountSheetView(appState: appState)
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
            .alert(
                unavailableAlertTitle(for: unavailableAlert?.reason),
                isPresented: Binding(
                    get: { unavailableAlert != nil },
                    set: { if !$0 { unavailableAlert = nil } }
                )
            ) {
                Button(L10n.HostList.addComputerManualFallback) {
                    unavailableAlert = nil
                    onAddHost()
                }
                Button(L10n.Common.ok, role: .cancel) {
                    unavailableAlert = nil
                }
            } message: {
                Text(unavailableAlertMessage(for: unavailableAlert))
            }
        }
    }

    @ViewBuilder
    private var signedInSections: some View {
        let catalog = appState.mergedHostCatalog

        if let error = appState.accountManager.pairingError ?? appState.accountManager.devicesError {
            Section {
                Text(error)
                    .font(.footnote)
                    .foregroundStyle(.orange)
            }
        }

        if !catalog.accountDevices.isEmpty {
            Section(L10n.HostList.sectionAccountComputers) {
                ForEach(catalog.accountDevices) { item in
                    switcherAccountRow(item)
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

    @ViewBuilder
    private func switcherAccountRow(_ item: MergedAccountDevice) -> some View {
        let isActive = item.localProfile?.id == activeHostID
        let isPairingThis = appState.accountManager.pairingDeviceId == item.device.deviceId
        let isAnyPairing = appState.accountManager.pairingDeviceId != nil

        Button {
            guard !isPairingThis else { return }
            handleAccountDeviceTap(item, isActive: isActive)
        } label: {
            HStack(spacing: 12) {
                if isActive {
                    Circle()
                        .fill(activeStatusColor)
                        .frame(width: 9, height: 9)
                } else {
                    Image(systemName: item.device.platformSymbolName)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .frame(width: 14)
                }

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(item.displayName)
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

                    if isPairingThis {
                        HStack(spacing: 6) {
                            ProgressView()
                                .controlSize(.mini)
                            Text(L10n.Account.pairingEstablishing)
                                .font(.caption)
                                .foregroundStyle(OnboardingStyle.accent)
                        }
                    } else {
                        Text(switcherSubtitle(for: item, isActive: isActive))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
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
        .disabled(isAnyPairing && !isPairingThis)
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if let local = item.localProfile {
                Button {
                    renameDraft = local.name
                    hostToRename = local
                } label: {
                    Label(L10n.Common.rename, systemImage: "pencil")
                }
                .tint(.blue)
            }
        }
    }

    private func localHostRow(_ host: HostProfile) -> some View {
        let isActive = host.id == activeHostID
        return Button {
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

    private func handleAccountDeviceTap(_ item: MergedAccountDevice, isActive: Bool) {
        switch item.action {
        case .directConnect(let profile):
            if !isActive {
                UISelectionFeedbackGenerator().selectionChanged()
            }
            onSelectHost(profile.id)
        case .directKnock:
            Task {
                if await appState.connectAccountDevice(item) {
                    UISelectionFeedbackGenerator().selectionChanged()
                    dismiss()
                }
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

    private func switcherSubtitle(for item: MergedAccountDevice, isActive: Bool) -> String {
        var parts: [String] = []
        if isActive {
            parts.append(activeStatusLabel)
        }
        parts.append(item.device.platformDisplayName)
        switch item.device.endpointKind {
        case .relay:
            parts.append(L10n.Account.reachabilityRelay)
        case .direct:
            parts.append(L10n.Account.reachabilityLan)
        case .unavailable:
            if case .unavailable(let reason) = item.action {
                switch reason {
                case .remoteAccessDisabled:
                    parts.append(L10n.Account.badgeRemoteOff)
                case .missingHostPublicKey:
                    parts.append(L10n.Account.badgeUpdateRequired)
                case .missingEndpoint:
                    parts.append(L10n.Account.badgeNoEndpoint)
                }
            }
        }
        return parts.joined(separator: " · ")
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
