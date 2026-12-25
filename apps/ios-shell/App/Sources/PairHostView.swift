import CodexHostCore
import SwiftUI
import UIKit

struct PairHostView: View {
    enum Mode: String, CaseIterable, Identifiable {
        case scan
        case manual
        var id: String { rawValue }

        var title: String {
            switch self {
            case .scan: return L10n.Pair.modeScan
            case .manual: return L10n.Pair.modeManual
            }
        }
    }

    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase

    @ObservedObject var appState: AppState
    let initialAddress: String
    let initialName: String

    @State private var mode: Mode = .scan
    @State private var addressText: String = ""
    @State private var tokenText: String = ""
    @State private var nameText: String = ""
    @State private var autoSeededName: String = ""
    @State private var errorMessage: String?

    init(
        appState: AppState,
        initialAddress: String = "",
        initialName: String = "",
        initialMode: Mode? = nil
    ) {
        self.appState = appState
        self.initialAddress = initialAddress
        self.initialName = initialName
        _addressText = State(initialValue: initialAddress)
        _nameText = State(initialValue: initialName)
        _autoSeededName = State(initialValue: initialName)
        _mode = State(initialValue: initialMode ?? (initialAddress.isEmpty ? .scan : .manual))
    }

    private var parsedLink: PairingLink? {
        PairingLinkParser.parse(addressText, manualToken: tokenText)
    }

    var body: some View {
        NavigationStack {
            ZStack {
                VStack(spacing: 0) {
                    Picker(L10n.Pair.modePickerLabel, selection: $mode) {
                        ForEach(Mode.allCases) { item in
                            Text(item.title).tag(item)
                        }
                    }
                    .pickerStyle(.segmented)
                    .padding(.horizontal)
                    .padding(.vertical, 10)

                    if mode == .scan {
                        QrScannerView { scanned in
                            handleScannedCode(scanned)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .overlay(alignment: .bottom) {
                            if let errorMessage {
                                Text(errorMessage)
                                    .font(.footnote)
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 8)
                                    .background(.red.opacity(0.88), in: Capsule())
                                    .padding(.bottom, 24)
                            } else {
                                Text(L10n.Pair.scanHint)
                                    .font(.footnote)
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 8)
                                    .background(.black.opacity(0.65), in: Capsule())
                                    .padding(.bottom, 24)
                            }
                        }
                    } else {
                        manualForm
                    }
                }

                // Cover credentials while app is inactive or backgrounded to prevent snapshot leakage.
                if scenePhase != .active {
                    Color(uiColor: .systemBackground)
                        .ignoresSafeArea()
                        .overlay {
                            VStack(spacing: 12) {
                                Image(systemName: "lock.shield")
                                    .font(.largeTitle)
                                    .foregroundStyle(.secondary)
                                Text(L10n.Pair.privacyHidden)
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                            }
                        }
                }
            }
            .navigationTitle(L10n.Pair.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.Common.cancel) {
                        dismiss()
                    }
                }
            }
        }
    }

    private var manualForm: some View {
        Form {
            Section(L10n.Pair.sectionConnection) {
                TextField(L10n.Pair.fieldAddress, text: $addressText, axis: .vertical)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)

                SecureField(L10n.Pair.fieldToken, text: $tokenText)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()

                TextField(L10n.Pair.fieldName, text: $nameText)
            }

            if let link = parsedLink {
                Section(L10n.Pair.sectionPreview) {
                    LabeledContent(L10n.Pair.previewOrigin, value: link.origin.address)
                    if let relayV2 = link.relayV2 {
                        LabeledContent(L10n.Pair.previewRelay, value: relayV2.relayUrl)
                    }
                    HStack {
                        Text(L10n.Pair.previewTransport)
                        Spacer()
                        TransportSecurityBadge(origin: link.origin, isRelayV2: link.isRelayV2)
                    }
                    if TransportSecurity.classify(link.origin) == .publicUnencryptedHttp {
                        Text(L10n.Pair.publicHttpWarning)
                            .font(.caption)
                            .foregroundStyle(.red)
                    }
                }
            }

            if let errorMessage {
                Section {
                    Text(errorMessage)
                        .font(.footnote)
                        .foregroundStyle(.red)
                }
            }

            Section {
                Button {
                    saveCurrentLink()
                } label: {
                    Text(L10n.Pair.saveAndConnect)
                        .frame(maxWidth: .infinity)
                        .fontWeight(.semibold)
                }
                .disabled(parsedLink == nil)
            }
        }
    }

    private func handleScannedCode(_ raw: String) {
        guard let link = PairingLinkParser.parse(raw) else {
            errorMessage = L10n.Pair.invalidQrError
            return
        }
        errorMessage = nil
        let feedback = UINotificationFeedbackGenerator()
        feedback.notificationOccurred(.success)
        addressText = link.manualAddress
        tokenText = link.token
        if nameText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let suggested = link.suggestedName ?? ""
            nameText = suggested
            autoSeededName = suggested
        }
        mode = .manual
    }

    private func saveCurrentLink() {
        guard let link = parsedLink else {
            errorMessage = L10n.Pair.invalidLinkError
            return
        }
        let trimmed = nameText.trimmingCharacters(in: .whitespacesAndNewlines)
        let isUserEditedName = !trimmed.isEmpty && trimmed != autoSeededName.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            _ = try appState.savePairing(link: link, customName: nameText, isUserEditedName: isUserEditedName)
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
