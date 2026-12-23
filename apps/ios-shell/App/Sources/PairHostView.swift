import CodexHostCore
import SwiftUI
import UIKit

struct PairHostView: View {
    enum Mode: String, CaseIterable, Identifiable {
        case scan = "Scan QR"
        case manual = "Manual"
        var id: String { rawValue }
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
    @State private var errorMessage: String?

    init(appState: AppState, initialAddress: String = "", initialName: String = "") {
        self.appState = appState
        self.initialAddress = initialAddress
        self.initialName = initialName
        _addressText = State(initialValue: initialAddress)
        _nameText = State(initialValue: initialName)
        _mode = State(initialValue: initialAddress.isEmpty ? .scan : .manual)
    }

    private var parsedLink: PairingLink? {
        PairingLinkParser.parse(addressText, manualToken: tokenText)
    }

    var body: some View {
        NavigationStack {
            ZStack {
                VStack(spacing: 0) {
                    Picker("Pairing Mode", selection: $mode) {
                        ForEach(Mode.allCases) { item in
                            Text(item.rawValue).tag(item)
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
                                Text("Point at the pairing QR code on your computer")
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
                                Text("Pairing credentials hidden")
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                            }
                        }
                }
            }
            .navigationTitle("Pair Computer")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        dismiss()
                    }
                }
            }
        }
    }

    private var manualForm: some View {
        Form {
            Section("Connection") {
                TextField("Address or pairing link", text: $addressText, axis: .vertical)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)

                SecureField("Access token (if not in link)", text: $tokenText)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()

                TextField("Display name (optional)", text: $nameText)
            }

            if let link = parsedLink {
                Section("Preview") {
                    LabeledContent("Origin", value: link.origin.address)
                    if let relayV2 = link.relayV2 {
                        LabeledContent("Relay", value: relayV2.relayUrl)
                    }
                    HStack {
                        Text("Transport")
                        Spacer()
                        TransportSecurityBadge(origin: link.origin, isRelayV2: link.isRelayV2)
                    }
                    if TransportSecurity.classify(link.origin) == .publicUnencryptedHttp {
                        Text("This connection uses unencrypted HTTP over a non-private address. Prefer HTTPS on public networks.")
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
                    Text("Save & Connect")
                        .frame(maxWidth: .infinity)
                        .fontWeight(.semibold)
                }
                .disabled(parsedLink == nil)
            }
        }
    }

    private func handleScannedCode(_ raw: String) {
        guard let link = PairingLinkParser.parse(raw) else {
            errorMessage = "QR code is not a valid codexhost pairing link."
            return
        }
        errorMessage = nil
        let feedback = UINotificationFeedbackGenerator()
        feedback.notificationOccurred(.success)
        addressText = link.manualAddress
        tokenText = link.token
        if nameText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            nameText = link.suggestedName ?? ""
        }
        mode = .manual
    }

    private func saveCurrentLink() {
        guard let link = parsedLink else {
            errorMessage = "Enter a valid codexhost address and access token."
            return
        }
        do {
            _ = try appState.savePairing(link: link, customName: nameText)
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
