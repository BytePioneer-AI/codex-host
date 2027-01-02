import CodexHostCore
import Combine
import Foundation
import Network
import SwiftUI
import UIKit
import WebKit

private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?

    init(target: WKScriptMessageHandler) {
        self.target = target
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

private final class WeakScriptMessageHandlerWithReply: NSObject, WKScriptMessageHandlerWithReply {
    weak var target: WKScriptMessageHandlerWithReply?

    init(target: WKScriptMessageHandlerWithReply) {
        self.target = target
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        guard let target else {
            replyHandler(nil, "unavailable")
            return
        }
        target.userContentController(userContentController, didReceive: message, replyHandler: replyHandler)
    }
}

@MainActor
final class SessionWebViewController: UIViewController {
    enum SessionStatus: Equatable {
        case connecting
        case connected
        case error
    }

    var onOpenHostSwitcher: (() -> Void)?
    var onOpenNotificationSettings: (() -> Void)?
    var onPresentSettings: ((NativeSettingsRequest) -> Void)?
    var onDismissSettings: (() -> Void)?
    var onConsumeNotificationClick: ((UUID) -> Void)?
    var onServerHostIdUpdated: ((UUID) -> Void)?
    var onStagedPairingCommitted: ((UUID) -> Void)?
    var onPairAgain: ((UUID) -> Void)?
    var onStatusChange: ((SessionStatus) -> Void)?
    var onThemeChange: ((WebChromeTheme?) -> Void)?

    private let store: KeychainHostStore
    private let pushManager: PushNotificationManager
    private let authClient = AuthSessionClient()
    private let pathMonitor = NWPathMonitor()
    private let pathMonitorQueue = DispatchQueue(label: "ai.bytepioneer.codexhost.ios.network-monitor")

    private var hostID: UUID
    private var stagedPairing: AppState.StagedRelayV2Pairing?
    private var currentHostName: String = ""
    private var selectedOrigin: Origin?
    private var activeRelayV2: RelayV2Profile?
    private var activeRelayOrigin: Origin?

    private(set) var webView: WKWebView?
    private var relayTransport: NativeRelayTransport?
    private let voiceRecorder = NativeVoiceRecorder()
    private let mobileDownloadsBridge = NativeMobileDownloadsBridge()
    private var registrationCancellable: AnyCancellable?
    private var lastDispatchedRegistrationJSON: String?
    private var pendingNotificationClick: PendingNotificationClick?
    private var notificationClickAttempt: UUID?
    private var relayResumeID: UUID?
    private var pendingUnregisterContinuations: [String: CheckedContinuation<Bool, Never>] = [:]

    private var currentNotificationHostId: String {
        activeRelayV2?.hostId ?? store.get(id: hostID)?.notificationHostId ?? hostID.uuidString
    }
    private var enteredBackground = false
    private var connectGeneration: UInt64 = 0
    private var connectTask: Task<Void, Never>?
    private var hardReloadTask: Task<Void, Never>?
    private var lastEntryURL: URL?
    private var fallbackPillTask: Task<Void, Never>?
    private struct PendingDownloadShareSheet {
        let fileURL: URL
        let cleanupDirectoryOnComplete: Bool
    }

    private var downloadDestinations: [ObjectIdentifier: URL] = [:]
    private var pendingDownloadShareSheets: [PendingDownloadShareSheet] = []
    private var pendingRelayEvents: [String] = []
    private var pendingRelayEventsBytes = 0
    private weak var pendingRelayEventsWebView: WKWebView?
    private var relayEventFlushScheduled = false

    private var isOnline = true
    private var bridgeMounted = false
    private var coverActive = true
    private var opened = false
    private var failed = false
    private var revoked = false
    private var retryWhenOnline = false
    private var reconnectOnResume = false
    private var autoRecoveredRendererCrash = false
    private var pageFinishedAtMs: Int64?
    private var authRecovery: SessionAuthRecovery = .ready
    private var sessionStatus: SessionStatus = .connecting {
        didSet {
            updatePillStatusDot()
            onStatusChange?(sessionStatus)
        }
    }
    private var useLightSystemBars = false

    // MARK: - Native Chrome & Cover Subviews

    let webContainer = UIView()
    private let headerChromeModel = NativeHeaderChromeModel()
    /// Native settings sheet borrowing the web view (SessionWebViewController+SettingsDock.swift).
    weak var settingsDockHost: UIView?
    var settingsSnapshotView: UIView?
    var settingsDockGeneration: UInt64 = 0
    var settingsDockPresentation: String?
    private let headerChromeOverlayContainer = PassThroughHeaderChromeContainerView()
    private var headerChromeHostingController: UIHostingController<NativeHeaderChromeOverlayView>?
    private var headerChromeTransitionCount = 0
    private var lastHeaderChromeState: NativeHeaderChromeState = .hidden
    private var headerChromeTransitionRestoreTask: Task<Void, Never>?
    private var headerChromeSafeAreaResyncTask: Task<Void, Never>?
    private let fallbackPillButton = UIButton(type: .system)
    private let pillDotView = UIView()
    private let pillTitleLabel = UILabel()

    private let coverView = UIView()
    private let coverStack = UIStackView()
    private let coverSpinner = UIActivityIndicatorView(style: .large)
    private let coverTitleLabel = UILabel()
    private let coverMessageLabel = UILabel()
    private let coverPrimaryButton = UIButton(type: .system)
    private let coverSwitchButton = UIButton(type: .system)

    init(
        hostID: UUID,
        store: KeychainHostStore,
        pushManager: PushNotificationManager? = nil,
        stagedPairing: AppState.StagedRelayV2Pairing? = nil
    ) {
        self.hostID = hostID
        self.store = store
        self.pushManager = pushManager ?? .shared
        self.stagedPairing = stagedPairing
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    deinit {
        voiceRecorder.cancelImmediatelyFromDeinit()
        mobileDownloadsBridge.cleanupAllFromDeinit()
        relayTransport?.invalidateAll()
        pathMonitor.cancel()
        NotificationCenter.default.removeObserver(self)
    }

    override var preferredStatusBarStyle: UIStatusBarStyle {
        useLightSystemBars ? .darkContent : .lightContent
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor.systemBackground
        setupLayout()
        configureVoiceRecorder()
        startNetworkMonitoring()
        observeAppLifecycle()
        observePushRegistration()
        connect()
    }

    override func viewWillTransition(
        to size: CGSize,
        with coordinator: UIViewControllerTransitionCoordinator
    ) {
        super.viewWillTransition(to: size, with: coordinator)
        beginHeaderChromeTransitionSuspension()
        coordinator.animate(alongsideTransition: nil) { [weak self] _ in
            self?.endHeaderChromeTransitionSuspension()
        }
    }

    override func viewSafeAreaInsetsDidChange() {
        super.viewSafeAreaInsetsDidChange()
        scheduleHeaderChromeSafeAreaResync()
    }

    func setStagedPairing(_ pairing: AppState.StagedRelayV2Pairing?) {
        stagedPairing = pairing
    }

    func switchHost(to nextID: UUID) {
        if nextID == hostID && !revoked && !failed && stagedPairing?.targetProfileID != nextID {
            return
        }
        voiceRecorder.cancelImmediately()
        hostID = nextID
        if stagedPairing?.targetProfileID != nextID {
            stagedPairing = nil
        }
        revoked = false
        failed = false
        retryWhenOnline = false
        reconnectOnResume = false
        autoRecoveredRendererCrash = false
        authRecovery = .ready
        connect()
    }

    func updateHostNameIfNeeded(_ name: String) {
        guard name != currentHostName else { return }
        currentHostName = name
        pillTitleLabel.text = name
        let script = NativeBridgeScript.makeHostNameUpdateScript(name)
        webView?.evaluateJavaScript(script, completionHandler: nil)
    }

    func reconnectAfterRepair() {
        revoked = false
        autoRecoveredRendererCrash = false
        connect(forceRefresh: true)
    }

    func setPendingNotificationClick(_ click: PendingNotificationClick?) {
        if click?.id != pendingNotificationClick?.id { notificationClickAttempt = nil }
        pendingNotificationClick = click
        deliverPendingNotificationClickIfReady()
    }

    private func observePushRegistration() {
        registrationCancellable = pushManager.$registrationRevision
            .dropFirst()
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in
                guard let self else { return }
                let payloadJSON = self.pushManager.registrationPayloadJSON(forHostId: self.currentNotificationHostId)
                self.dispatchNotificationRegistration(payloadJSON)
            }

        pushManager.onSendTestRequest = { [weak self] deviceId in
            guard let self, let webView = self.webView, self.opened, !self.failed else {
                return false
            }
            let script = NativeBridgeScript.makeNotificationTestRequestDispatchScript(deviceId: deviceId)
            webView.evaluateJavaScript(script, completionHandler: nil)
            return true
        }

        pushManager.onSyncRegistrationNow = { [weak self] in
            guard let self else { return }
            let payloadJSON = self.pushManager.registrationPayloadJSON(forHostId: self.currentNotificationHostId)
            self.dispatchNotificationRegistration(payloadJSON, force: true)
        }

        pushManager.onUnregisterActiveHost = { [weak self] targetHostID, deviceId in
            guard let self, self.hostID == targetHostID else { return false }
            return await self.bestEffortUnregisterCurrentHost(deviceId: deviceId)
        }
    }

    private func bestEffortUnregisterCurrentHost(deviceId: String) async -> Bool {
        guard let webView, opened, !failed else { return false }
        let requestId = "unreg-\(UUID().uuidString.lowercased())"
        let payload = ApnsRegistrationPayload(
            action: .unregister,
            deviceId: deviceId,
            requestId: requestId
        )
        guard let payloadJSON = payload.toJSONString() else { return false }
        let script = NativeBridgeScript.makeNotificationRegistrationDispatchScript(payloadJSON: payloadJSON)
        let dispatched: Bool = await withCheckedContinuation { continuation in
            webView.evaluateJavaScript(script) { result, error in
                continuation.resume(returning: error == nil && (result as? Bool) == true)
            }
        }
        guard dispatched, self.webView === webView, opened, !failed else { return false }

        return await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
            pendingUnregisterContinuations[requestId] = continuation
            Task { @MainActor [weak self] in
                try? await Task.sleep(for: .milliseconds(1500))
                self?.resolvePendingUnregisterContinuation(requestId: requestId, ok: false)
            }
        }
    }

    private func resolvePendingUnregisterContinuation(requestId: String, ok: Bool) {
        guard let continuation = pendingUnregisterContinuations.removeValue(forKey: requestId) else {
            return
        }
        continuation.resume(returning: ok)
    }

    private func resolveAllPendingUnregisterContinuations() {
        guard !pendingUnregisterContinuations.isEmpty else { return }
        let continuations = Array(pendingUnregisterContinuations.values)
        pendingUnregisterContinuations.removeAll()
        for continuation in continuations {
            continuation.resume(returning: false)
        }
    }

    private func dispatchNotificationRegistration(_ payloadJSON: String, force: Bool = false) {
        guard let webView, opened, !failed, !payloadJSON.isEmpty else { return }
        if !force && lastDispatchedRegistrationJSON == payloadJSON {
            return
        }
        let script = NativeBridgeScript.makeNotificationRegistrationDispatchScript(payloadJSON: payloadJSON)
        webView.evaluateJavaScript(script) { [weak self, weak webView] result, error in
            guard let self, let webView, self.webView === webView, error == nil, (result as? Bool) == true else {
                return
            }
            self.lastDispatchedRegistrationJSON = payloadJSON
        }
    }

    private func deliverPendingNotificationClickIfReady() {
        guard let click = pendingNotificationClick,
              click.hostProfileID == hostID,
              notificationClickAttempt == nil, !enteredBackground, relayResumeID == nil,
              UIApplication.shared.applicationState == .active,
              let webView,
              opened,
              !failed, !revoked else {
            return
        }
        // A document can buffer the tap and then disappear during reconnect. Keep
        // the native destination until this attempt reports a terminal result.
        let attempt = UUID()
        notificationClickAttempt = attempt
        let script = NativeBridgeScript.makeNotificationClickDispatchScript(
            payloadJSON: click.deepLink.clickEventJSON(deliveryId: attempt)
        )
        webView.evaluateJavaScript(script) { [weak self, weak webView] result, error in
            guard let self, let webView, self.webView === webView,
                  self.notificationClickAttempt == attempt, self.hostID == click.hostProfileID else { return }
            if error != nil || (result as? Bool) != true {
                self.notificationClickAttempt = nil
            }
        }
    }

    // MARK: - Layout Setup

    private func setupLayout() {
        webContainer.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(webContainer)
        // Extend the WebView edge-to-edge into both top and bottom safe areas so
        // the web app's viewport-fit=cover CSS owns safe-area clearance cleanly
        // without leaving a dead band below the composer when the keyboard is closed.
        view.keyboardLayoutGuide.usesBottomSafeArea = false

        NSLayoutConstraint.activate([
            webContainer.topAnchor.constraint(equalTo: view.topAnchor),
            webContainer.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webContainer.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            webContainer.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
        ])

        setupHeaderChromeOverlay()
        setupFallbackPill()
        setupCoverView()
    }

    private func setupHeaderChromeOverlay() {
        headerChromeOverlayContainer.translatesAutoresizingMaskIntoConstraints = false
        headerChromeOverlayContainer.isHidden = true
        view.addSubview(headerChromeOverlayContainer)

        NSLayoutConstraint.activate([
            headerChromeOverlayContainer.topAnchor.constraint(equalTo: view.topAnchor),
            headerChromeOverlayContainer.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            headerChromeOverlayContainer.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            headerChromeOverlayContainer.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])

        let hostingController = UIHostingController(
            rootView: NativeHeaderChromeOverlayView(
                model: headerChromeModel,
                onAction: { [weak self] action in
                    self?.handleHeaderChromeAction(action)
                }
            )
        )
        hostingController.safeAreaRegions = []
        hostingController.view.translatesAutoresizingMaskIntoConstraints = false
        hostingController.view.backgroundColor = .clear
        hostingController.view.isOpaque = false

        addChild(hostingController)
        headerChromeOverlayContainer.addSubview(hostingController.view)
        NSLayoutConstraint.activate([
            hostingController.view.topAnchor.constraint(equalTo: headerChromeOverlayContainer.topAnchor),
            hostingController.view.leadingAnchor.constraint(equalTo: headerChromeOverlayContainer.leadingAnchor),
            hostingController.view.trailingAnchor.constraint(equalTo: headerChromeOverlayContainer.trailingAnchor),
            hostingController.view.bottomAnchor.constraint(equalTo: headerChromeOverlayContainer.bottomAnchor),
        ])
        hostingController.didMove(toParent: self)
        headerChromeHostingController = hostingController
    }

    private func setupFallbackPill() {
        fallbackPillButton.translatesAutoresizingMaskIntoConstraints = false
        fallbackPillButton.backgroundColor = UIColor.secondarySystemBackground.withAlphaComponent(0.92)
        fallbackPillButton.layer.cornerRadius = 16
        fallbackPillButton.layer.borderWidth = 0.5
        fallbackPillButton.layer.borderColor = UIColor.separator.cgColor
        fallbackPillButton.layer.shadowColor = UIColor.black.cgColor
        fallbackPillButton.layer.shadowOpacity = 0.12
        fallbackPillButton.layer.shadowRadius = 6
        fallbackPillButton.layer.shadowOffset = CGSize(width: 0, height: 2)
        fallbackPillButton.isHidden = true
        fallbackPillButton.addTarget(self, action: #selector(handleOpenSwitcherTap), for: .touchUpInside)

        pillDotView.translatesAutoresizingMaskIntoConstraints = false
        pillDotView.layer.cornerRadius = 4
        pillDotView.isUserInteractionEnabled = false

        pillTitleLabel.translatesAutoresizingMaskIntoConstraints = false
        pillTitleLabel.font = .preferredFont(forTextStyle: .footnote)
        pillTitleLabel.textColor = .label
        pillTitleLabel.lineBreakMode = .byTruncatingTail
        pillTitleLabel.isUserInteractionEnabled = false

        let chevron = UIImageView(image: UIImage(systemName: "chevron.up.chevron.down"))
        chevron.translatesAutoresizingMaskIntoConstraints = false
        chevron.tintColor = .secondaryLabel
        chevron.contentMode = .scaleAspectFit
        chevron.isUserInteractionEnabled = false

        let contentStack = UIStackView(arrangedSubviews: [pillDotView, pillTitleLabel, chevron])
        contentStack.translatesAutoresizingMaskIntoConstraints = false
        contentStack.axis = .horizontal
        contentStack.alignment = .center
        contentStack.spacing = 6
        contentStack.isUserInteractionEnabled = false

        fallbackPillButton.addSubview(contentStack)
        view.addSubview(fallbackPillButton)

        NSLayoutConstraint.activate([
            pillDotView.widthAnchor.constraint(equalToConstant: 8),
            pillDotView.heightAnchor.constraint(equalToConstant: 8),
            chevron.widthAnchor.constraint(equalToConstant: 11),
            chevron.heightAnchor.constraint(equalToConstant: 11),
            contentStack.topAnchor.constraint(equalTo: fallbackPillButton.topAnchor, constant: 6),
            contentStack.bottomAnchor.constraint(equalTo: fallbackPillButton.bottomAnchor, constant: -6),
            contentStack.leadingAnchor.constraint(equalTo: fallbackPillButton.leadingAnchor, constant: 12),
            contentStack.trailingAnchor.constraint(equalTo: fallbackPillButton.trailingAnchor, constant: -12),
            fallbackPillButton.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 8),
            fallbackPillButton.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            fallbackPillButton.widthAnchor.constraint(lessThanOrEqualTo: view.widthAnchor, multiplier: 0.72),
        ])
        updatePillStatusDot()
    }

    private func setupCoverView() {
        coverView.translatesAutoresizingMaskIntoConstraints = false
        coverView.backgroundColor = .systemBackground
        view.addSubview(coverView)

        coverStack.translatesAutoresizingMaskIntoConstraints = false
        coverStack.axis = .vertical
        coverStack.alignment = .center
        coverStack.spacing = 12
        coverView.addSubview(coverStack)

        coverSpinner.hidesWhenStopped = true

        coverTitleLabel.font = .preferredFont(forTextStyle: .headline)
        coverTitleLabel.textColor = .label
        coverTitleLabel.textAlignment = .center
        coverTitleLabel.numberOfLines = 2

        coverMessageLabel.font = .preferredFont(forTextStyle: .subheadline)
        coverMessageLabel.textColor = .secondaryLabel
        coverMessageLabel.textAlignment = .center
        coverMessageLabel.numberOfLines = 0

        var primaryConfig = UIButton.Configuration.filled()
        primaryConfig.title = L10n.Common.retry
        primaryConfig.cornerStyle = .medium
        coverPrimaryButton.configuration = primaryConfig
        coverPrimaryButton.addTarget(self, action: #selector(handlePrimaryCoverAction), for: .touchUpInside)

        var switchConfig = UIButton.Configuration.tinted()
        switchConfig.title = L10n.Session.switchComputer
        switchConfig.cornerStyle = .medium
        coverSwitchButton.configuration = switchConfig
        coverSwitchButton.addTarget(self, action: #selector(handleOpenSwitcherTap), for: .touchUpInside)

        let buttonRow = UIStackView(arrangedSubviews: [coverPrimaryButton, coverSwitchButton])
        buttonRow.axis = .horizontal
        buttonRow.spacing = 12

        coverStack.addArrangedSubview(coverSpinner)
        coverStack.addArrangedSubview(coverTitleLabel)
        coverStack.addArrangedSubview(coverMessageLabel)
        coverStack.addArrangedSubview(buttonRow)

        NSLayoutConstraint.activate([
            coverView.topAnchor.constraint(equalTo: view.topAnchor),
            coverView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            coverView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            coverView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            coverStack.centerXAnchor.constraint(equalTo: coverView.centerXAnchor),
            coverStack.centerYAnchor.constraint(equalTo: coverView.centerYAnchor),
            coverStack.leadingAnchor.constraint(greaterThanOrEqualTo: coverView.leadingAnchor, constant: 28),
            coverStack.trailingAnchor.constraint(lessThanOrEqualTo: coverView.trailingAnchor, constant: -28),
        ])
    }

    // MARK: - Network & Lifecycle

    private func startNetworkMonitoring() {
        pathMonitor.pathUpdateHandler = { [weak self] path in
            let satisfied = path.status == .satisfied
            Task { @MainActor [weak self] in
                self?.handleNetworkPathUpdate(online: satisfied)
            }
        }
        pathMonitor.start(queue: pathMonitorQueue)
    }

    private func handleNetworkPathUpdate(online: Bool) {
        isOnline = online
        if online {
            if SessionNetworkRecovery.shouldAutoRetryOnNetworkAvailable(
                opened: opened,
                retryWhenOnline: retryWhenOnline,
                connecting: connectTask != nil,
                revoked: revoked,
                online: isOnline
            ) {
                connect()
            }
        } else {
            switch SessionNetworkRecovery.onNetworkLost(opened: opened, online: false, revoked: revoked) {
            case .ignore, .keepLiveWebView:
                break
            case .showOfflineAndAwaitNetwork:
                connectTask?.cancel()
                connectTask = nil
                showError(
                    title: currentHostName.isEmpty ? L10n.Session.offlineTitle : currentHostName,
                    message: L10n.Session.offlineMessage,
                    retryOnNetwork: true
                )
            }
        }
    }

    private func observeAppLifecycle() {
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleWillEnterForeground),
            name: UIApplication.willEnterForegroundNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleDidEnterBackground),
            name: UIApplication.didEnterBackgroundNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleDidBecomeActive),
            name: UIApplication.didBecomeActiveNotification,
            object: nil
        )
    }

    @objc private func handleDidEnterBackground() {
        enteredBackground = true
        if let seconds = voiceRecorder.finishForBackground() {
            dispatchVoiceRecorderEvent(["type": "captureFinished", "seconds": seconds])
        }
    }

    @objc private func handleDidBecomeActive() {
        let resuming = enteredBackground
        enteredBackground = false
        guard resuming, let relayTransport else {
            deliverPendingNotificationClickIfReady()
            return
        }
        let resumeID = UUID()
        relayResumeID = resumeID
        relayTransport.handleDidBecomeActiveAfterBackground { [weak self] in
            guard let self, self.relayResumeID == resumeID else { return }
            self.flushRelayEvents { [weak self] in
                guard let self, self.relayResumeID == resumeID else { return }
                self.relayResumeID = nil
                self.deliverPendingNotificationClickIfReady()
            }
        }
    }

    @objc private func handleWillEnterForeground() {
        if reconnectOnResume && !revoked {
            reconnectOnResume = false
            connect()
        } else if SessionNetworkRecovery.shouldAutoRetryOnNetworkAvailable(
            opened: opened,
            retryWhenOnline: retryWhenOnline,
            connecting: connectTask != nil,
            revoked: revoked,
            online: isOnline
        ) {
            connect()
        }
    }

    // MARK: - Connection Flow

    func teardownSession() {
        stagedPairing = nil
        registrationCancellable?.cancel()
        registrationCancellable = nil
        pushManager.onSendTestRequest = nil
        pushManager.onSyncRegistrationNow = nil
        pushManager.onUnregisterActiveHost = nil
        resolveAllPendingUnregisterContinuations()
        pathMonitor.cancel()
        NotificationCenter.default.removeObserver(self)
        resetConnection()
    }

    private func resetConnection() {
        connectGeneration &+= 1
        connectTask?.cancel()
        connectTask = nil
        fallbackPillTask?.cancel()
        fallbackPillTask = nil
        pageFinishedAtMs = nil
        opened = false
        retryWhenOnline = false
        reconnectOnResume = false
        lastDispatchedRegistrationJSON = nil
        hideHeaderChromeImmediately()
        teardownWebView()
    }

    private func connect(forceRefresh: Bool = false) {
        resetConnection()
        let generation = connectGeneration
        bridgeMounted = false
        fallbackPillButton.isHidden = true
        failed = false
        authRecovery = .ready

        guard let profile = store.get(id: hostID) else {
            showError(title: L10n.Session.notFoundTitle, message: L10n.Session.notFoundMessage)
            return
        }

        currentHostName = profile.name
        pillTitleLabel.text = profile.name

        guard let origin = profile.parsedOrigin else {
            showError(title: profile.name, message: L10n.Session.invalidOrigin)
            return
        }

        let activeStaged = stagedPairing?.targetProfileID == hostID ? stagedPairing : nil
        let stagedReplacement: (relayV2: RelayV2Profile, token: String)? = {
            if case .commitReplacement(let relayV2, let token, _) = activeStaged?.mode {
                return (relayV2, token)
            }
            return nil
        }()
        let relayV2 = stagedReplacement?.relayV2 ?? profile.relayV2
        let relayOrigin = relayV2?.relayOrigin
        if relayV2 != nil && relayOrigin == nil {
            showError(title: profile.name, message: L10n.Session.invalidRelay)
            return
        }

        selectedOrigin = origin
        activeRelayV2 = relayV2
        activeRelayOrigin = relayOrigin

        guard let token = stagedReplacement?.token ?? store.token(for: hostID), isValidToken(token) else {
            showRevoked()
            return
        }

        if !isOnline {
            showError(
                title: profile.name,
                message: L10n.Session.offlineMessage,
                retryOnNetwork: true
            )
            return
        }

        showConnectingCover(title: profile.name, message: profile.displayAddress)

        let targetHostID = hostID
        connectTask = Task { @MainActor [weak self] in
            guard let self, !Task.isCancelled, self.connectGeneration == generation else { return }
            defer {
                if self.connectGeneration == generation {
                    self.connectTask = nil
                }
            }

            let allowedOrigins = [origin, relayOrigin].compactMap { $0 }
            let dataStore = await BrowserBoundary.makeIsolatedDataStore(
                for: targetHostID,
                allowedOrigins: allowedOrigins
            )
            guard !Task.isCancelled, self.connectGeneration == generation else { return }
            guard let dataStore else {
                self.showError(
                    title: profile.name,
                    message: L10n.Session.boundaryInit
                )
                return
            }

            if relayV2 == nil {
                let hasCookie = await AuthSessionClient.hasValidCookie(for: origin, in: dataStore)
                guard !Task.isCancelled, self.connectGeneration == generation else { return }
                if !hasCookie || forceRefresh {
                    let outcome = await self.authClient.login(origin: origin, token: token)
                    guard !Task.isCancelled, self.connectGeneration == generation else { return }

                    switch outcome {
                    case .authenticated(let cookie):
                        let applied = await AuthSessionClient.applyCookie(cookie, origin: origin, to: dataStore)
                        guard !Task.isCancelled, self.connectGeneration == generation else { return }
                        if !applied {
                            self.showError(title: profile.name, message: L10n.Session.cookieStore)
                            return
                        }
                        self.authRecovery = .loadingWithFreshCookie
                    case .tokenExpiredOrInvalid:
                        try? self.store.clearToken(for: targetHostID)
                        await AuthSessionClient.clearCookies(in: dataStore)
                        guard !Task.isCancelled, self.connectGeneration == generation else { return }
                        self.showRevoked()
                        return
                    case .rateLimited:
                        self.showError(title: profile.name, message: L10n.Session.rateLimited)
                        return
                    case .unavailable:
                        self.showError(
                            title: profile.name,
                            message: self.isOnline ? L10n.Session.hostUnreachable : L10n.Session.offlineShort,
                            retryOnNetwork: true
                        )
                        return
                    case .rejected:
                        self.showError(title: profile.name, message: L10n.Session.hostRejected)
                        return
                    }
                }
            }

            let contentRuleList = await BrowserBoundary.compileContentRuleList(
                hostID: targetHostID,
                allowedOrigins: allowedOrigins
            )
            guard !Task.isCancelled, self.connectGeneration == generation else { return }

            let relayPolicy = RelayTransportPolicy(
                entryOrigin: origin,
                pairedRelayOrigin: relayOrigin,
                pairedRelayPin: relayV2?.pin,
                catalogStore: UserDefaultsOfficialRelayCatalogStore()
            )
            let enableRelayTransport = relayPolicy.shouldExposeBridge
            let webView = self.buildWebView(
                dataStore: dataStore,
                allowedOrigins: allowedOrigins,
                contentRuleList: contentRuleList,
                observeAuthStatus401: relayV2 == nil,
                enableNativeRelayTransport: enableRelayTransport,
                stagedAttemptId: activeStaged?.attemptId
            )
            if enableRelayTransport {
                // GCD keeps the transport's serial order on the way to the main queue (separate
                // Tasks do not promise FIFO), so a close can never overtake its last message.
                self.relayTransport = NativeRelayTransport(policy: relayPolicy) { [weak self, weak webView] payloadJSON in
                    DispatchQueue.main.async {
                        MainActor.assumeIsolated {
                            guard let self, let webView, self.webView === webView else { return }
                            self.enqueueRelayEvent(payloadJSON, for: webView)
                        }
                    }
                }
            }

            let destinationString = relayV2?.buildUrl(
                entryOrigin: origin,
                key: token,
                name: profile.name
            ) ?? "\(origin.address)/"

            guard let destinationURL = URL(string: destinationString) else {
                self.showError(title: profile.name, message: L10n.Session.destinationUrl)
                return
            }

            self.lastEntryURL = destinationURL
            webView.load(URLRequest(url: destinationURL))
        }
    }

    private func buildWebView(
        dataStore: WKWebsiteDataStore,
        allowedOrigins: [Origin],
        contentRuleList: WKContentRuleList?,
        observeAuthStatus401: Bool,
        enableNativeRelayTransport: Bool,
        stagedAttemptId: String? = nil
    ) -> WKWebView {
        let controller = WKUserContentController()
        let initialNotificationRegistrationJSON = pushManager.registrationPayloadJSON(
            forHostId: currentNotificationHostId
        )
        lastDispatchedRegistrationJSON = initialNotificationRegistrationJSON
        let bridgeSource = NativeBridgeScript.makeDocumentStartScript(
            initialHostName: currentHostName,
            allowedOrigins: allowedOrigins,
            observeAuthStatus401: observeAuthStatus401,
            enableNativeRelayTransport: enableNativeRelayTransport,
            initialNotificationRegistrationJSON: initialNotificationRegistrationJSON,
            stagedAttemptId: stagedAttemptId,
            // The sheet borrows the web view; on iPad that would resize the whole app layout.
            enableNativeSettings: UIDevice.current.userInterfaceIdiom == .phone
        )
        let userScript = WKUserScript(
            source: bridgeSource,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        controller.addUserScript(userScript)
        controller.add(WeakScriptMessageHandler(target: self), name: NativeBridgeScript.messageHandlerName)
        controller.add(WeakScriptMessageHandler(target: self), name: NativeBridgeScript.notificationsMessageHandlerName)
        controller.addScriptMessageHandler(
            WeakScriptMessageHandlerWithReply(target: self),
            contentWorld: .page,
            name: NativeBridgeScript.downloadsMessageHandlerName
        )
        if let contentRuleList {
            controller.add(contentRuleList)
        }

        let config = WKWebViewConfiguration()
        config.websiteDataStore = dataStore
        config.userContentController = controller
        config.allowsInlineMediaPlayback = true
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        // Keep CSS viewport pixels 1:1 with UIKit points across phones, foldables, and tablets
        // so desktop-mode page scaling cannot inflate unfolded inner screens past layout breakpoints
        // or drift from native Liquid Glass overlay coordinates.
        config.defaultWebpagePreferences.preferredContentMode = .mobile

        let webView = SelectionMenuWebView(frame: .zero, configuration: config)
        webView.onSelectionMenuAction = { [weak self, weak webView] actionId in
            guard let self, let webView, self.webView === webView else { return }
            let script = NativeBridgeScript.makeSelectionMenuActionDispatchScript(actionId: actionId)
            webView.evaluateJavaScript(script, completionHandler: nil)
        }
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.isOpaque = false
        webView.backgroundColor = view.backgroundColor
        webView.underPageBackgroundColor = view.backgroundColor
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = false
        webView.allowsLinkPreview = false

        // Prevent WebKit from shifting the root document when focusing inputs with the software keyboard.
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.bounces = false
        webView.scrollView.alwaysBounceVertical = false
        webView.scrollView.alwaysBounceHorizontal = false
        webView.scrollView.delegate = self
        WebViewKeyboardAccessory.hide(in: webView)

        webContainer.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: webContainer.topAnchor),
            webView.leadingAnchor.constraint(equalTo: webContainer.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: webContainer.trailingAnchor),
            webView.bottomAnchor.constraint(equalTo: webContainer.bottomAnchor),
        ])
        webView.isHidden = true
        self.webView = webView
        return webView
    }

    private func teardownWebView() {
        relayResumeID = nil
        notificationClickAttempt = nil
        hardReloadTask?.cancel()
        hardReloadTask = nil
        lastEntryURL = nil
        voiceRecorder.cancelImmediately()
        mobileDownloadsBridge.cleanupAll()
        for fileURL in downloadDestinations.values {
            try? FileManager.default.removeItem(at: fileURL.deletingLastPathComponent())
        }
        downloadDestinations.removeAll()
        clearPendingDownloadShareSheets()
        hideHeaderChromeImmediately()
        clearPendingRelayEvents()
        relayTransport?.invalidateAll()
        relayTransport = nil
        resetSettingsDock()
        guard let existing = webView else { return }
        (existing as? SelectionMenuWebView)?.selectionMenuItems = []
        existing.stopLoading()
        existing.navigationDelegate = nil
        existing.uiDelegate = nil
        existing.scrollView.delegate = nil
        existing.configuration.userContentController.removeScriptMessageHandler(
            forName: NativeBridgeScript.messageHandlerName
        )
        existing.configuration.userContentController.removeScriptMessageHandler(
            forName: NativeBridgeScript.notificationsMessageHandlerName
        )
        existing.configuration.userContentController.removeScriptMessageHandler(
            forName: NativeBridgeScript.downloadsMessageHandlerName,
            contentWorld: .page
        )
        existing.removeFromSuperview()
        webView = nil
    }

    // MARK: - Cover & Pill UI

    private func showConnectingCover(title: String, message: String) {
        sessionStatus = .connecting
        coverActive = true
        hideHeaderChromeImmediately()
        coverView.layer.removeAllAnimations()
        coverView.alpha = 1
        coverView.isUserInteractionEnabled = true
        coverView.isHidden = false
        coverSpinner.startAnimating()
        coverTitleLabel.text = title
        coverMessageLabel.text = message
        coverPrimaryButton.isHidden = true
        coverSwitchButton.isHidden = false
    }

    private func showError(title: String, message: String, retryOnNetwork: Bool = false) {
        voiceRecorder.cancelImmediately()
        mobileDownloadsBridge.abortActiveDownloads()
        clearPendingDownloadShareSheets()
        failed = true
        retryWhenOnline = retryOnNetwork
        sessionStatus = .error
        resetSettingsDock()
        coverActive = true
        hideHeaderChromeImmediately()
        fallbackPillTask?.cancel()
        fallbackPillButton.isHidden = true
        coverView.layer.removeAllAnimations()
        coverView.alpha = 1
        coverView.isUserInteractionEnabled = true
        coverView.isHidden = false
        coverSpinner.stopAnimating()
        coverTitleLabel.text = title
        coverMessageLabel.text = message
        var primaryConfig = coverPrimaryButton.configuration ?? UIButton.Configuration.filled()
        primaryConfig.title = L10n.Common.retry
        coverPrimaryButton.configuration = primaryConfig
        coverPrimaryButton.isHidden = false
        coverSwitchButton.isHidden = false
    }

    private func showRevoked() {
        voiceRecorder.cancelImmediately()
        revoked = true
        failed = true
        retryWhenOnline = false
        sessionStatus = .error
        coverActive = true
        hideHeaderChromeImmediately()
        teardownWebView()
        fallbackPillTask?.cancel()
        fallbackPillButton.isHidden = true
        coverView.layer.removeAllAnimations()
        coverView.alpha = 1
        coverView.isUserInteractionEnabled = true
        coverView.isHidden = false
        coverSpinner.stopAnimating()
        coverTitleLabel.text = currentHostName.isEmpty ? L10n.Session.revokedTitle : currentHostName
        coverMessageLabel.text = L10n.Session.revokedMessage
        var primaryConfig = coverPrimaryButton.configuration ?? UIButton.Configuration.filled()
        primaryConfig.title = L10n.Session.pairAgain
        coverPrimaryButton.configuration = primaryConfig
        coverPrimaryButton.isHidden = false
        coverSwitchButton.isHidden = false
    }

    private func revealWebView() {
        coverActive = false
        coverSpinner.stopAnimating()
        let hadVisibleCover = !coverView.isHidden && coverView.alpha > 0.01
        webView?.layer.removeAllAnimations()
        webView?.isHidden = false
        webView?.alpha = 1
        coverView.layer.removeAllAnimations()
        coverView.isUserInteractionEnabled = false
        if hadVisibleCover {
            let duration: TimeInterval = UIAccessibility.isReduceMotionEnabled ? 0.08 : 0.20
            UIView.animate(
                withDuration: duration,
                delay: 0,
                options: [.curveEaseOut, .beginFromCurrentState, .allowUserInteraction]
            ) { [weak self] in
                guard let self, !self.coverActive else { return }
                self.coverView.alpha = 0
            } completion: { [weak self] _ in
                guard let self, !self.coverActive else { return }
                self.coverView.isHidden = true
                self.coverView.alpha = 1
                self.coverView.isUserInteractionEnabled = true
            }
        } else {
            coverView.isHidden = true
            coverView.alpha = 1
            coverView.isUserInteractionEnabled = true
        }
        scheduleFallbackPillIfUnmounted()
    }

    private func scheduleFallbackPillIfUnmounted() {
        fallbackPillTask?.cancel()
        guard !bridgeMounted else { return }
        fallbackPillTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(1_800))
            guard let self, !Task.isCancelled, !self.bridgeMounted, !self.coverActive, !self.failed else {
                return
            }
            self.fallbackPillButton.isHidden = false
        }
    }

    private func updatePillStatusDot() {
        switch sessionStatus {
        case .connected:
            pillDotView.backgroundColor = .systemGreen
        case .connecting:
            pillDotView.backgroundColor = .systemOrange
        case .error:
            pillDotView.backgroundColor = .systemRed
        }
    }

    private func applyChromeTheme(_ theme: WebChromeTheme) {
        let color = UIColor(
            red: CGFloat(theme.backgroundColor.red) / 255.0,
            green: CGFloat(theme.backgroundColor.green) / 255.0,
            blue: CGFloat(theme.backgroundColor.blue) / 255.0,
            alpha: 1.0
        )
        switch theme.themeSource {
        case .light:
            overrideUserInterfaceStyle = .light
        case .dark:
            overrideUserInterfaceStyle = .dark
        case .system:
            overrideUserInterfaceStyle = .unspecified
        }
        view.backgroundColor = color
        webView?.backgroundColor = color
        webView?.underPageBackgroundColor = color
        useLightSystemBars = theme.lightSystemBars
        setNeedsStatusBarAppearanceUpdate()
        onThemeChange?(theme)
    }

    /// Coalesces relay events that land in the same main-queue turn into one `evaluateJavaScript`;
    /// streaming replies arrive as many small frames, and each call is a WebContent round trip.
    /// Large frames (snapshots, file reads) still go one per call, so a single evaluation never
    /// has to carry several of them; the caps only bound how much small traffic is merged.
    private static let relayBatchMaxBytes = 256 * 1024
    private static let relayBatchMaxEvents = 64

    private func enqueueRelayEvent(_ payloadJSON: String, for webView: WKWebView) {
        if pendingRelayEventsWebView !== webView {
            clearPendingRelayEvents()
            pendingRelayEventsWebView = webView
        }
        let size = payloadJSON.utf8.count
        if !pendingRelayEvents.isEmpty,
           pendingRelayEventsBytes + size > Self.relayBatchMaxBytes
            || pendingRelayEvents.count >= Self.relayBatchMaxEvents {
            flushRelayEvents()
            pendingRelayEventsWebView = webView
        }
        pendingRelayEvents.append(payloadJSON)
        pendingRelayEventsBytes += size
        guard !relayEventFlushScheduled else { return }
        relayEventFlushScheduled = true
        DispatchQueue.main.async { [weak self] in
            self?.flushRelayEvents()
        }
    }

    private func clearPendingRelayEvents() {
        pendingRelayEvents.removeAll()
        pendingRelayEventsBytes = 0
        pendingRelayEventsWebView = nil
    }

    private func flushRelayEvents(completion: (() -> Void)? = nil) {
        relayEventFlushScheduled = false
        let events = pendingRelayEvents
        let target = pendingRelayEventsWebView
        clearPendingRelayEvents()
        guard !events.isEmpty, let target, webView === target else {
            completion?()
            return
        }
        let script = events.count == 1
            ? NativeBridgeScript.makeRelayEventDispatchScript(payloadJSON: events[0])
            : NativeBridgeScript.makeRelayEventBatchDispatchScript(payloadJSONs: events)
        if let completion {
            target.evaluateJavaScript(script) { _, _ in completion() }
        } else {
            target.evaluateJavaScript(script, completionHandler: nil)
        }
    }

    private func applyHeaderChromeState(_ state: NativeHeaderChromeState) {
        lastHeaderChromeState = state
        headerChromeTransitionRestoreTask?.cancel()
        headerChromeTransitionRestoreTask = nil
        if headerChromeTransitionCount > 0 {
            return
        }
        renderHeaderChromeState(state)
    }

    private func renderHeaderChromeState(_ state: NativeHeaderChromeState) {
        headerChromeOverlayContainer.hitRects = state.hitRects()
        headerChromeOverlayContainer.isHidden = !state.visible
        headerChromeModel.update(state)
    }

    private func hideHeaderChromeImmediately() {
        headerChromeTransitionRestoreTask?.cancel()
        headerChromeTransitionRestoreTask = nil
        headerChromeSafeAreaResyncTask?.cancel()
        headerChromeSafeAreaResyncTask = nil
        lastHeaderChromeState = .hidden
        headerChromeOverlayContainer.hitRects = []
        headerChromeOverlayContainer.isHidden = true
        headerChromeModel.hideImmediately()
    }

    private func beginHeaderChromeTransitionSuspension() {
        headerChromeTransitionRestoreTask?.cancel()
        headerChromeTransitionRestoreTask = nil
        headerChromeSafeAreaResyncTask?.cancel()
        headerChromeSafeAreaResyncTask = nil
        let enteringSuspension = headerChromeTransitionCount == 0
        headerChromeTransitionCount += 1
        headerChromeOverlayContainer.hitRects = []
        headerChromeOverlayContainer.isHidden = true
        headerChromeModel.hideImmediately()
        if enteringSuspension, opened, !failed, !revoked, let webView {
            webView.evaluateJavaScript(
                NativeBridgeScript.makeHeaderChromeTransitionStateScript(suspended: true),
                completionHandler: nil
            )
        }
    }

    private func endHeaderChromeTransitionSuspension() {
        guard headerChromeTransitionCount > 0 else { return }
        headerChromeTransitionCount -= 1
        guard headerChromeTransitionCount == 0 else { return }
        guard !failed, !revoked, !coverActive else {
            hideHeaderChromeImmediately()
            return
        }

        guard opened, let webView else {
            renderHeaderChromeState(lastHeaderChromeState)
            return
        }

        // Release transition suspension and force Web to re-measure and re-emit coordinates
        // unconditionally once bounds and safe areas settle.
        let resumeScript =
            NativeBridgeScript.makeHeaderChromeTransitionStateScript(suspended: false)
            + NativeBridgeScript.makeHeaderChromeResyncScript()
        webView.evaluateJavaScript(resumeScript, completionHandler: nil)

        guard lastHeaderChromeState.visible else {
            renderHeaderChromeState(.hidden)
            return
        }

        // Wait briefly for a post-transition WebKit measurement before restoring
        // unchanged geometry (e.g., 180° flips or older Web builds without forced resync).
        headerChromeTransitionRestoreTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(60))
            guard let self,
                  !Task.isCancelled,
                  self.headerChromeTransitionCount == 0,
                  !self.failed,
                  !self.revoked,
                  !self.coverActive else {
                return
            }
            self.headerChromeTransitionRestoreTask = nil
            self.renderHeaderChromeState(self.lastHeaderChromeState)
        }
    }

    private func scheduleHeaderChromeSafeAreaResync() {
        guard opened,
              !failed,
              !revoked,
              !coverActive,
              headerChromeTransitionCount == 0,
              let webView else {
            return
        }
        headerChromeSafeAreaResyncTask?.cancel()
        headerChromeSafeAreaResyncTask = Task { @MainActor [weak self, weak webView] in
            try? await Task.sleep(for: .milliseconds(32))
            guard let self,
                  let webView,
                  self.webView === webView,
                  !Task.isCancelled,
                  self.opened,
                  !self.failed,
                  !self.revoked,
                  !self.coverActive,
                  self.headerChromeTransitionCount == 0 else {
                return
            }
            self.headerChromeSafeAreaResyncTask = nil
            webView.evaluateJavaScript(
                NativeBridgeScript.makeHeaderChromeResyncScript(),
                completionHandler: nil
            )
        }
    }

    private func handleHeaderChromeAction(_ action: NativeHeaderChromeAction) {
        let generator = UIImpactFeedbackGenerator(style: .light)
        generator.prepare()
        generator.impactOccurred()
        let script = NativeBridgeScript.makeHeaderChromeActionDispatchScript(actionId: action.rawValue)
        webView?.evaluateJavaScript(script, completionHandler: nil)
    }

    private func configureVoiceRecorder() {
        voiceRecorder.onLevel = { [weak self] level in
            self?.dispatchVoiceRecorderEvent([
                "type": "level",
                "level": level,
            ])
        }
        voiceRecorder.onError = { [weak self] code, message in
            var payload: [String: Any] = [
                "type": "error",
                "code": code,
            ]
            if let message, !message.isEmpty {
                payload["message"] = message
            }
            self?.dispatchVoiceRecorderEvent(payload)
        }
    }

    private func dispatchVoiceRecorderEvent(_ payload: [String: Any], to targetWebView: WKWebView? = nil) {
        let resolvedWebView = targetWebView ?? webView
        guard let webView = resolvedWebView,
              self.webView === webView,
              opened,
              !failed,
              !revoked,
              let data = try? JSONSerialization.data(withJSONObject: payload, options: [.withoutEscapingSlashes]),
              let json = String(data: data, encoding: .utf8) else {
            return
        }
        let script = NativeBridgeScript.makeVoiceRecorderEventDispatchScript(payloadJSON: json)
        webView.evaluateJavaScript(script, completionHandler: nil)
    }

    private func handleVoiceRecorderStart(body: [String: Any], webView: WKWebView) {
        guard let requestId = body["requestId"] as? String, !requestId.isEmpty else { return }
        guard opened, !failed, !revoked else {
            dispatchVoiceRecorderEvent([
                "type": "startResult",
                "requestId": requestId,
                "ok": false,
                "code": NativeVoiceRecorder.RecorderError.recordFailed(nil).code,
                "message": "Session is not active",
            ], to: webView)
            return
        }
        let format: NativeVoiceRecorder.AudioFormat = (body["audioFormat"] as? String) == "wav" ? .wav : .native
        Task { @MainActor [weak self, weak webView] in
            guard let self, let webView else { return }
            let result: Result<Void, NativeVoiceRecorder.RecorderError>
            if self.enteredBackground || UIApplication.shared.applicationState == .background {
                result = .failure(.interrupted)
            } else {
                result = await self.voiceRecorder.start(format: format)
            }
            guard self.webView === webView, self.opened, !self.failed, !self.revoked else {
                if case .success = result {
                    self.voiceRecorder.cancelImmediately()
                }
                return
            }
            switch result {
            case .success:
                self.dispatchVoiceRecorderEvent([
                    "type": "startResult",
                    "requestId": requestId,
                    "ok": true,
                ], to: webView)
            case .failure(let error):
                var payload: [String: Any] = [
                    "type": "startResult",
                    "requestId": requestId,
                    "ok": false,
                    "code": error.code,
                ]
                if let message = error.message, !message.isEmpty {
                    payload["message"] = message
                }
                self.dispatchVoiceRecorderEvent(payload, to: webView)
            }
        }
    }

    private func handleVoiceRecorderStop(body: [String: Any], webView: WKWebView) {
        guard let requestId = body["requestId"] as? String, !requestId.isEmpty else { return }
        let result = voiceRecorder.stop()
        switch result {
        case .success(let audio):
            dispatchVoiceRecorderEvent([
                "type": "stopResult",
                "requestId": requestId,
                "ok": true,
                "audioBase64": audio.audioBase64,
                "mimeType": audio.mimeType,
            ], to: webView)
        case .failure(let error):
            var payload: [String: Any] = [
                "type": "stopResult",
                "requestId": requestId,
                "ok": false,
                "code": error.code,
            ]
            if let message = error.message, !message.isEmpty {
                payload["message"] = message
            }
            dispatchVoiceRecorderEvent(payload, to: webView)
        }
    }

    private func handleVoiceRecorderCancel(body: [String: Any], webView: WKWebView) {
        voiceRecorder.cancelImmediately()
        guard let requestId = body["requestId"] as? String, !requestId.isEmpty else { return }
        dispatchVoiceRecorderEvent([
            "type": "cancelResult",
            "requestId": requestId,
            "ok": true,
        ], to: webView)
    }

    private func handleUnauthorizedResponse() {
        guard activeRelayV2 == nil, !revoked, !failed else { return }
        if authRecovery.canRefreshAfterUnauthorized(nowMs: Self.monotonicNowMs()) {
            connect(forceRefresh: true)
        } else {
            showError(title: currentHostName, message: L10n.Session.authRepeated)
        }
    }

    private func handleClearStagedAttempt(attemptId: String) {
        let cleanId = attemptId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty, let staged = stagedPairing, staged.attemptId == cleanId else { return }
        stagedPairing = nil
        onStagedPairingCommitted?(staged.id)
    }

    private func handleNotifyOfficialRelayHint(hostId reportedHostId: String, nextRelayUrl: String) {
        guard !failed, !revoked, let selectedOrigin, let currentV2 = activeRelayV2 else { return }
        let cachedNodes = relayTransport?.currentCachedNodes() ?? []
        guard let validatedUrl = RelayTransportPolicy.validateOfficialRelayHint(
            entryOrigin: selectedOrigin,
            currentRelayV2: currentV2,
            reportedHostId: reportedHostId,
            nextRelayUrl: nextRelayUrl,
            cachedNodes: cachedNodes
        ) else {
            return
        }
        var hasActiveReplacement = false
        if let staged = stagedPairing,
           staged.targetProfileID == hostID,
           case .commitReplacement(_, let token, let explicitCustomName) = staged.mode {
            hasActiveReplacement = true
            if currentV2.relayUrl != validatedUrl {
                let updatedV2 = RelayV2Profile(
                    relayUrl: validatedUrl,
                    hostId: currentV2.hostId,
                    entryPath: currentV2.entryPath,
                    pin: nil
                )
                activeRelayV2 = updatedV2
                activeRelayOrigin = updatedV2.relayOrigin
                stagedPairing = AppState.StagedRelayV2Pairing(
                    id: staged.id,
                    targetProfileID: staged.targetProfileID,
                    relayV2: updatedV2,
                    token: token,
                    explicitCustomName: explicitCustomName
                )
            }
        } else if currentV2.relayUrl != validatedUrl {
            let updatedV2 = RelayV2Profile(
                relayUrl: validatedUrl,
                hostId: currentV2.hostId,
                entryPath: currentV2.entryPath,
                pin: nil
            )
            activeRelayV2 = updatedV2
            activeRelayOrigin = updatedV2.relayOrigin
        }
        if hasActiveReplacement {
            // Defer persisting until E2EE handshake succeeds (notifySessionReady with matching attemptId).
            return
        }
        try? store.updateOfficialRelayHint(id: hostID, hostId: currentV2.hostId, nextRelayUrl: validatedUrl)
    }

    private func handleNotifySessionReady(
        hostId reportedHostId: String,
        relayUrl reportedRelayUrl: String,
        attemptId reportedAttemptId: String
    ) {
        guard !failed, !revoked, let selectedOrigin, let currentV2 = activeRelayV2 else { return }
        let trimmedHostId = reportedHostId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmedHostId == currentV2.hostId else {
            return
        }
        let cleanAttemptId = reportedAttemptId.trimmingCharacters(in: .whitespacesAndNewlines)

        if let staged = stagedPairing {
            let matchesAttempt =
                !cleanAttemptId.isEmpty &&
                cleanAttemptId == staged.attemptId &&
                staged.targetProfileID == hostID &&
                staged.expectedHostId == trimmedHostId
            if !matchesAttempt {
                // Drop stagedPairing if attemptId is missing or mismatched (e.g. user switched back
                // to an existing valid card in WebView) without committing or pruning.
                stagedPairing = nil
                onStagedPairingCommitted?(staged.id)
                return
            }

            let cachedNodes = relayTransport?.currentCachedNodes() ?? []
            let validatedOfficialUrl: String?
            if !reportedRelayUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                validatedOfficialUrl = RelayTransportPolicy.validateOfficialRelayHint(
                    entryOrigin: selectedOrigin,
                    currentRelayV2: currentV2,
                    reportedHostId: trimmedHostId,
                    nextRelayUrl: reportedRelayUrl,
                    cachedNodes: cachedNodes
                )
            } else {
                validatedOfficialUrl = nil
            }
            let committedV2: RelayV2Profile
            if let validatedOfficialUrl {
                committedV2 = RelayV2Profile(
                    relayUrl: validatedOfficialUrl,
                    hostId: currentV2.hostId,
                    entryPath: currentV2.entryPath,
                    pin: nil
                )
            } else {
                committedV2 = currentV2
            }
            if committedV2 != currentV2 {
                activeRelayV2 = committedV2
                activeRelayOrigin = committedV2.relayOrigin
            }

            switch staged.mode {
            case .commitReplacement(_, let token, let explicitCustomName):
                commitVerifiedReplacement(
                    staged: staged,
                    committedV2: committedV2,
                    token: token,
                    explicitCustomName: explicitCustomName
                )
            case .pruneSuperseded(_, let supersededIds):
                stagedPairing = nil
                let keepId = hostID
                let stagedId = staged.id
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    try? await self.store.pruneSupersededProfiles(
                        keepProfileId: keepId,
                        supersededIds: supersededIds
                    )
                    self.onStagedPairingCommitted?(stagedId)
                }
            }
            return
        }

        let cachedNodes = relayTransport?.currentCachedNodes() ?? []
        let validatedOfficialUrl: String?
        if !reportedRelayUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            validatedOfficialUrl = RelayTransportPolicy.validateOfficialRelayHint(
                entryOrigin: selectedOrigin,
                currentRelayV2: currentV2,
                reportedHostId: trimmedHostId,
                nextRelayUrl: reportedRelayUrl,
                cachedNodes: cachedNodes
            )
        } else {
            validatedOfficialUrl = nil
        }
        let committedV2: RelayV2Profile
        if let validatedOfficialUrl {
            committedV2 = RelayV2Profile(
                relayUrl: validatedOfficialUrl,
                hostId: currentV2.hostId,
                entryPath: currentV2.entryPath,
                pin: nil
            )
        } else {
            committedV2 = currentV2
        }
        if committedV2 != currentV2 {
            activeRelayV2 = committedV2
            activeRelayOrigin = committedV2.relayOrigin
        }
        try? store.pruneVerifiedOfficialDuplicates(id: hostID, hostId: committedV2.hostId)
    }

    private func commitVerifiedReplacement(
        staged: AppState.StagedRelayV2Pairing,
        committedV2: RelayV2Profile,
        token: String,
        explicitCustomName: String?
    ) {
        let updatedStaged = AppState.StagedRelayV2Pairing(
            id: staged.id,
            targetProfileID: staged.targetProfileID,
            relayV2: committedV2,
            token: token,
            explicitCustomName: explicitCustomName
        )
        do {
            let updated = try store.commitVerifiedRelayV2Pairing(
                targetProfileId: hostID,
                relayV2: committedV2,
                token: token,
                explicitCustomName: explicitCustomName
            )
            if let updated {
                currentHostName = updated.name
                pillTitleLabel.text = updated.name
            }
            if stagedPairing?.id == updatedStaged.id {
                stagedPairing = nil
            }
            onStagedPairingCommitted?(updatedStaged.id)
        } catch {
            if stagedPairing?.id == updatedStaged.id {
                stagedPairing = updatedStaged
            }
            guard !failed, !revoked, presentedViewController == nil else { return }
            let alert = UIAlertController(
                title: nil,
                message: error.localizedDescription,
                preferredStyle: .alert
            )
            alert.addAction(UIAlertAction(title: L10n.Common.cancel, style: .cancel))
            alert.addAction(UIAlertAction(title: L10n.Common.retry, style: .default) { [weak self] _ in
                guard let self,
                      !self.failed,
                      !self.revoked,
                      self.hostID == updatedStaged.targetProfileID,
                      self.stagedPairing?.id == updatedStaged.id else {
                    return
                }
                self.commitVerifiedReplacement(
                    staged: updatedStaged,
                    committedV2: committedV2,
                    token: token,
                    explicitCustomName: explicitCustomName
                )
            })
            present(alert, animated: true)
        }
    }

    @objc private func handleOpenSwitcherTap() {
        onOpenHostSwitcher?()
    }

    @objc private func handlePrimaryCoverAction() {
        if revoked {
            onPairAgain?(hostID)
        } else {
            autoRecoveredRendererCrash = false
            connect(forceRefresh: false)
        }
    }

    private static func monotonicNowMs() -> Int64 {
        Int64(ProcessInfo.processInfo.systemUptime * 1_000.0)
    }
}

// MARK: - UIScrollViewDelegate

extension SessionWebViewController: UIScrollViewDelegate {
    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        if scrollView === webView?.scrollView && scrollView.contentOffset != .zero {
            scrollView.contentOffset = .zero
        }
    }
}

// MARK: - WKScriptMessageHandler

extension SessionWebViewController: WKScriptMessageHandler {
    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        guard let webView, message.webView === webView,
              message.frameInfo.isMainFrame,
              let selectedOrigin,
              BrowserBoundary.matchesSecurityOrigin(message.frameInfo.securityOrigin, expected: selectedOrigin),
              let body = message.body as? [String: Any],
              let action = body["action"] as? String else {
            return
        }

        if message.name == NativeBridgeScript.notificationsMessageHandlerName {
            handleNotificationsMessage(action: action, body: body)
            return
        }

        guard message.name == NativeBridgeScript.messageHandlerName else {
            return
        }

        switch action {
        case "registerMounted":
            bridgeMounted = true
            fallbackPillTask?.cancel()
            fallbackPillButton.isHidden = true
        case "openHostSwitcher":
            onOpenHostSwitcher?()
        case "hardReload":
            handleHardReload(webView: webView)
        case "updateSystemBarsTheme":
            let rawColor = body["backgroundColor"] as? String
            let isDark = body["isDark"] as? Bool
            let rawThemeSource = body["themeSource"] as? String
            if let theme = WebChromeThemeParser.parse(
                rawColor: rawColor,
                darkHint: isDark,
                themeSource: rawThemeSource
            ) {
                applyChromeTheme(theme)
            }
        case "authUnauthorized":
            handleUnauthorizedResponse()
        case "haptics":
            handleHapticsMessage(body)
        case "updateSelectionMenu":
            (webView as? SelectionMenuWebView)?.selectionMenuItems = NativeSelectionMenuParser.parse(body)
        case "updateHeaderChrome":
            guard !failed, !revoked else {
                hideHeaderChromeImmediately()
                return
            }
            if let state = NativeHeaderChromeParser.parse(body) {
                // While the page renders a settings section, keep the glass header the snapshot
                // behind the sheet shows; the snapshot's removal asks the page for a fresh state.
                if settingsSnapshotView == nil {
                    applyHeaderChromeState(state)
                }
            }
        case "presentSettings":
            guard !failed, !revoked, !coverActive else { return }
            if let request = NativeSettingsIndexParser.parseRequest(body) {
                onPresentSettings?(request)
            }
        case "dismissSettings":
            hideDockedWebViewForDismissal()
            onDismissSettings?()
        case "relayFetchJson":
            guard let id = NativeRelayTransport.SessionID(body), let url = body["url"] as? String else { return }
            let pin = body["pin"] as? String
            let timeoutMs = (body["timeoutMs"] as? NSNumber)?.intValue
            let headers = body["headers"] as? [String: String]
            relayTransport?.handleFetchJson(id: id, url: url, pin: pin, timeoutMs: timeoutMs, headers: headers)
        case "relayWsOpen":
            guard let id = NativeRelayTransport.SessionID(body), let url = body["url"] as? String else { return }
            let pin = body["pin"] as? String
            let protocols = body["protocols"] as? [String]
            relayTransport?.handleWebSocketOpen(id: id, url: url, pin: pin, protocols: protocols)
        case "relayWsSendText":
            guard let id = NativeRelayTransport.SessionID(body), let data = body["data"] as? String else { return }
            relayTransport?.handleWebSocketSendText(id: id, data: data)
        case "relayWsSendBinary":
            guard let id = NativeRelayTransport.SessionID(body), let base64Data = body["base64Data"] as? String else { return }
            relayTransport?.handleWebSocketSendBinary(id: id, base64Data: base64Data)
        case "relayWsClose":
            guard let id = NativeRelayTransport.SessionID(body) else { return }
            let code = (body["code"] as? NSNumber)?.intValue
            let reason = body["reason"] as? String
            relayTransport?.handleWebSocketClose(id: id, code: code, reason: reason)
        case "voiceRecorderStart":
            handleVoiceRecorderStart(body: body, webView: webView)
        case "voiceRecorderStop":
            handleVoiceRecorderStop(body: body, webView: webView)
        case "voiceRecorderCancel":
            handleVoiceRecorderCancel(body: body, webView: webView)
        case "notifyOfficialRelayHint":
            guard let reportedHostId = body["hostId"] as? String,
                  let nextRelayUrl = body["nextRelayUrl"] as? String else { return }
            handleNotifyOfficialRelayHint(hostId: reportedHostId, nextRelayUrl: nextRelayUrl)
        case "clearStagedAttempt":
            guard let attemptId = body["attemptId"] as? String else { return }
            handleClearStagedAttempt(attemptId: attemptId)
        case "notifySessionReady":
            guard let reportedHostId = body["hostId"] as? String else { return }
            let reportedRelayUrl = body["relayUrl"] as? String ?? ""
            let reportedAttemptId = body["attemptId"] as? String ?? ""
            handleNotifySessionReady(
                hostId: reportedHostId,
                relayUrl: reportedRelayUrl,
                attemptId: reportedAttemptId
            )
        default:
            break
        }
    }

    private func handleHardReload(webView: WKWebView) {
        guard hardReloadTask == nil else { return }
        let dataStore = webView.configuration.websiteDataStore
        // Remove HTTP caches only so cookies, LocalStorage, and IndexedDB login state stay intact.
        let cacheTypes: Set<String> = [
            WKWebsiteDataTypeDiskCache,
            WKWebsiteDataTypeMemoryCache,
            WKWebsiteDataTypeFetchCache,
        ]
        hardReloadTask = Task { @MainActor [weak self, weak webView] in
            await dataStore.removeData(ofTypes: cacheTypes, modifiedSince: .distantPast)
            guard let self else { return }
            if !Task.isCancelled {
                self.hardReloadTask = nil
            }
            guard !Task.isCancelled,
                  let webView,
                  self.webView === webView,
                  !self.failed,
                  !self.revoked else {
                return
            }
            if webView.url != nil {
                webView.reloadFromOrigin()
            } else if let fallbackURL = self.lastEntryURL
                ?? self.selectedOrigin.flatMap({ URL(string: "\($0.address)/") }) {
                var request = URLRequest(url: fallbackURL)
                request.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
                webView.load(request)
            }
        }
    }

    private func handleNotificationsMessage(action: String, body: [String: Any]) {
        switch action {
        case "openSettings":
            onOpenNotificationSettings?()
        case "reportTestResult":
            let ok = body["ok"] as? Bool ?? false
            let sent = (body["sent"] as? NSNumber)?.intValue ?? 0
            let reason = body["reason"] as? String
            pushManager.handleTestResult(ok: ok, sent: sent, reason: reason)
        case "reportRegistrationSync":
            let ok = body["ok"] as? Bool ?? false
            let reason = body["reason"] as? String
            let syncAction = (body["syncAction"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let requestId = (body["requestId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            pushManager.handleRegistrationSyncResult(ok: ok, reason: reason)
            if syncAction == "unregister", let requestId, !requestId.isEmpty {
                resolvePendingUnregisterContinuation(requestId: requestId, ok: ok)
            }
            if ok,
               let serverHostId = (body["hostId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
               !serverHostId.isEmpty {
                let updated = try? store.updateServerHostId(id: hostID, serverHostId: serverHostId)
                if updated != nil {
                    onServerHostIdUpdated?(hostID)
                }
            }
        case "notificationClickReceipt":
            guard let click = pendingNotificationClick, click.hostProfileID == hostID,
                  let attempt = notificationClickAttempt,
                  body["deliveryId"] as? String == attempt.uuidString,
                  let result = body["result"] as? String, result == "opened" || result == "cancelled" else { return }
            notificationClickAttempt = nil
            pendingNotificationClick = nil
            onConsumeNotificationClick?(click.id)
        case "updateForegroundState":
            let effectiveHostId = currentNotificationHostId
            pushManager.handleForegroundStateUpdate(
                body,
                hostUUID: hostID,
                hostId: effectiveHostId,
                hostName: currentHostName
            )
        default:
            break
        }
    }

    private func handleHapticsMessage(_ body: [String: Any]) {
        guard let kind = body["kind"] as? String else { return }
        switch kind {
        case "impact":
            let style: UIImpactFeedbackGenerator.FeedbackStyle
            switch body["style"] as? String {
            case "medium": style = .medium
            case "heavy": style = .heavy
            default: style = .light
            }
            let generator = UIImpactFeedbackGenerator(style: style)
            generator.prepare()
            generator.impactOccurred()
        case "selection":
            let generator = UISelectionFeedbackGenerator()
            generator.prepare()
            generator.selectionChanged()
        case "notification":
            let type: UINotificationFeedbackGenerator.FeedbackType
            switch body["type"] as? String {
            case "success": type = .success
            case "warning": type = .warning
            case "error": type = .error
            default: return
            }
            let generator = UINotificationFeedbackGenerator()
            generator.prepare()
            generator.notificationOccurred(type)
        default:
            break
        }
    }
}

// MARK: - WKNavigationDelegate

extension SessionWebViewController: WKNavigationDelegate {
    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard webView === self.webView, !failed, let selectedOrigin else {
            decisionHandler(.cancel)
            return
        }
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }

        let target = url.absoluteString
        let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? true

        if navigationAction.shouldPerformDownload {
            let sourceIsTrustedMainFrame =
                navigationAction.sourceFrame.isMainFrame &&
                BrowserBoundary.matchesSecurityOrigin(navigationAction.sourceFrame.securityOrigin, expected: selectedOrigin)
            let isMainFrameBlob = isMainFrame && target.lowercased().hasPrefix("blob:")
            if selectedOrigin.allowsWebDownload(target: target),
               (!isMainFrameBlob || sourceIsTrustedMainFrame) {
                decisionHandler(.download)
                return
            }
        } else if selectedOrigin.allowsWebNavigation(target: target, isMainFrame: isMainFrame) {
            decisionHandler(.allow)
            return
        }

        if isMainFrame && Origin.parse(target) != nil {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
        }
        decisionHandler(.cancel)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        guard webView === self.webView, !failed, let selectedOrigin else {
            decisionHandler(.cancel)
            return
        }

        if let httpResponse = navigationResponse.response as? HTTPURLResponse,
           let url = httpResponse.url,
           Origin.parse(url.absoluteString) == selectedOrigin,
           navigationResponse.isForMainFrame {
            if activeRelayV2 == nil && httpResponse.statusCode == 401 {
                decisionHandler(.cancel)
                handleUnauthorizedResponse()
                return
            }
            if httpResponse.statusCode == 429 {
                decisionHandler(.cancel)
                showError(title: currentHostName, message: L10n.Session.tooManyRequests)
                return
            }
        }

        let isAttachment = (navigationResponse.response as? HTTPURLResponse)
            .map { HTTPContentDisposition.isAttachment(in: $0) } ?? false

        if !navigationResponse.canShowMIMEType || isAttachment {
            if let url = navigationResponse.response.url,
               url.scheme?.lowercased() != "about",
               selectedOrigin.allowsWebRequest(
                   target: url.absoluteString,
                   isMainFrame: false,
                   extraSubresourceOrigins: activeRelayOrigin.map { [$0] } ?? []
               ) {
                decisionHandler(.download)
                return
            }
            decisionHandler(.cancel)
            return
        }

        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        if self.webView === webView {
            notificationClickAttempt = nil
            clearPendingRelayEvents()
            // A new document starts with no selection; the old page cannot withdraw its items.
            (webView as? SelectionMenuWebView)?.selectionMenuItems = []
        }
        guard webView === self.webView, !failed, let selectedOrigin else { return }
        if let url = webView.url?.absoluteString, Origin.parse(url) != selectedOrigin {
            return
        }
        authRecovery = authRecovery.onPageVisible(nowMs: Self.monotonicNowMs())
        retryWhenOnline = false
        reconnectOnResume = false
        sessionStatus = .connected
        revealWebView()

        let firstOpen = !opened
        if firstOpen {
            opened = true
            let isUncommittedReplacement: Bool
            if let staged = stagedPairing,
               staged.targetProfileID == hostID,
               case .commitReplacement = staged.mode {
                isUncommittedReplacement = true
            } else {
                isUncommittedReplacement = false
            }
            if !isUncommittedReplacement {
                try? store.markOpened(id: hostID)
            }
            pushManager.promptForNotificationsOnFirstSessionOpenIfNeeded()
        } else {
            // A subsequent main-frame commit replaces the JS context, so release any active
            // recording and in-flight mobile downloads from the previous document.
            resetSettingsDock()
            voiceRecorder.cancelImmediately()
            mobileDownloadsBridge.abortActiveDownloads()
        }
        dispatchNotificationRegistration(
            pushManager.registrationPayloadJSON(forHostId: currentNotificationHostId),
            force: true
        )
        deliverPendingNotificationClickIfReady()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard webView === self.webView, !failed, opened else { return }
        deliverPendingNotificationClickIfReady()
        if pageFinishedAtMs == nil {
            pageFinishedAtMs = Self.monotonicNowMs()
        }
        dispatchNotificationRegistration(
            pushManager.registrationPayloadJSON(forHostId: currentNotificationHostId),
            force: true
        )
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        handleNavigationFailure(webView: webView, error: error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        handleNavigationFailure(webView: webView, error: error)
    }

    private func handleNavigationFailure(webView: WKWebView, error: Error) {
        guard webView === self.webView, !failed, !opened else { return }
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled {
            return
        }
        if nsError.domain == "WebKitErrorDomain" && nsError.code == 102 {
            // Frame load interrupted by policy change (e.g., external Safari handoff or download).
            return
        }
        showError(
            title: currentHostName,
            message: isOnline ? L10n.Session.loadFailed : L10n.Session.offlineShort,
            retryOnNetwork: true
        )
    }

    func webView(
        _ webView: WKWebView,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        let (disposition, credential) = BrowserBoundary.evaluateServerTrust(
            challenge: challenge,
            relayOrigin: activeRelayOrigin,
            expectedPin: activeRelayV2?.pin
        )
        completionHandler(disposition, credential)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard webView === self.webView else { return }
        let stableSession = SessionNetworkRecovery.isRendererSessionStable(
            pageFinishedAtMs: pageFinishedAtMs,
            nowMs: Self.monotonicNowMs()
        )
        teardownWebView()
        if stableSession {
            autoRecoveredRendererCrash = false
        }
        let isForeground = UIApplication.shared.applicationState == .active
        switch SessionNetworkRecovery.onWebContentProcessTerminated(
            isForeground: isForeground,
            autoRecoveredCrash: autoRecoveredRendererCrash,
            stableSession: stableSession
        ) {
        case .reconnectOnResume:
            reconnectOnResume = true
            showConnectingCover(title: currentHostName, message: L10n.Session.reconnecting)
        case .reconnectNow:
            autoRecoveredRendererCrash = true
            connect()
        case .showError:
            showError(title: currentHostName, message: L10n.Session.processTerminated)
        }
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }
}

// MARK: - WKUIDelegate

extension SessionWebViewController: WKUIDelegate {
    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        // Only the Host page itself may open windows; subframes never hand URLs to Safari.
        guard webView === self.webView,
              !failed,
              let selectedOrigin,
              navigationAction.sourceFrame.isMainFrame,
              BrowserBoundary.matchesSecurityOrigin(navigationAction.sourceFrame.securityOrigin, expected: selectedOrigin),
              let url = navigationAction.request.url else { return nil }
        let target = url.absoluteString
        if selectedOrigin.allowsWebNavigation(target: target, isMainFrame: true) {
            webView.load(navigationAction.request)
        } else if Origin.parse(target) != nil {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
        }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping (WKPermissionDecision) -> Void
    ) {
        guard webView === self.webView,
              !failed,
              !coverActive,
              !enteredBackground,
              UIApplication.shared.applicationState != .background,
              type == .microphone,
              let selectedOrigin,
              BrowserBoundary.matchesSecurityOrigin(origin, expected: selectedOrigin) else {
            decisionHandler(.deny)
            return
        }
        decisionHandler(.grant)
    }
}

// MARK: - WKScriptMessageHandlerWithReply

extension SessionWebViewController: WKScriptMessageHandlerWithReply {
    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        guard message.name == NativeBridgeScript.downloadsMessageHandlerName,
              let webView,
              message.webView === webView,
              message.frameInfo.isMainFrame,
              let selectedOrigin,
              BrowserBoundary.matchesSecurityOrigin(message.frameInfo.securityOrigin, expected: selectedOrigin),
              !failed,
              !revoked,
              let body = message.body as? [String: Any] else {
            replyHandler(nil, "unauthorized")
            return
        }

        mobileDownloadsBridge.handleMessage(
            body: body,
            isSessionActive: { [weak self, weak webView] in
                guard let self, let webView else { return false }
                return self.webView === webView && !self.failed && !self.revoked
            },
            presentShareSheet: { [weak self] fileURL, enqueueIfBusy in
                guard let self else { return false }
                return self.presentDownloadShareSheet(
                    for: fileURL,
                    cleanupDirectoryOnComplete: false,
                    enqueueIfBusy: enqueueIfBusy
                )
            },
            replyHandler: replyHandler
        )
    }
}

// MARK: - WKDownloadDelegate

extension SessionWebViewController: WKDownloadDelegate {
    private func presentDownloadShareSheet(
        for fileURL: URL,
        cleanupDirectoryOnComplete: Bool,
        enqueueIfBusy: Bool
    ) -> Bool {
        if presentDownloadShareSheetNow(
            for: fileURL,
            cleanupDirectoryOnComplete: cleanupDirectoryOnComplete
        ) {
            return true
        }
        guard enqueueIfBusy, !failed, !revoked else {
            return false
        }
        pendingDownloadShareSheets.append(
            PendingDownloadShareSheet(
                fileURL: fileURL,
                cleanupDirectoryOnComplete: cleanupDirectoryOnComplete
            )
        )
        return true
    }

    private func presentDownloadShareSheetNow(
        for fileURL: URL,
        cleanupDirectoryOnComplete: Bool
    ) -> Bool {
        guard !failed, !revoked, let presenter = topmostPresenter() else {
            return false
        }
        let activity = UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
        let folderURL = fileURL.deletingLastPathComponent()
        activity.completionWithItemsHandler = { [weak self] _, _, _, _ in
            if cleanupDirectoryOnComplete {
                try? FileManager.default.removeItem(at: folderURL)
            }
            DispatchQueue.main.async { [weak self] in
                self?.drainPendingDownloadShareSheets()
            }
        }
        if let popover = activity.popoverPresentationController {
            popover.sourceView = presenter.view
            popover.sourceRect = CGRect(
                x: presenter.view.bounds.midX,
                y: presenter.view.bounds.midY,
                width: 1,
                height: 1
            )
            popover.permittedArrowDirections = []
        }
        presenter.present(activity, animated: true)
        return true
    }

    private func drainPendingDownloadShareSheets() {
        while !pendingDownloadShareSheets.isEmpty {
            guard !failed, !revoked else {
                clearPendingDownloadShareSheets()
                return
            }
            let next = pendingDownloadShareSheets[0]
            guard FileManager.default.fileExists(atPath: next.fileURL.path) else {
                pendingDownloadShareSheets.removeFirst()
                if next.cleanupDirectoryOnComplete {
                    try? FileManager.default.removeItem(at: next.fileURL.deletingLastPathComponent())
                }
                continue
            }
            guard presentDownloadShareSheetNow(
                for: next.fileURL,
                cleanupDirectoryOnComplete: next.cleanupDirectoryOnComplete
            ) else {
                return
            }
            pendingDownloadShareSheets.removeFirst()
            return
        }
    }

    private func clearPendingDownloadShareSheets() {
        let pending = pendingDownloadShareSheets
        pendingDownloadShareSheets.removeAll()
        for item in pending where item.cleanupDirectoryOnComplete {
            try? FileManager.default.removeItem(at: item.fileURL.deletingLastPathComponent())
        }
    }

    private func presentDownloadFailureAlert() {
        guard !failed, !revoked, let presenter = topmostPresenter() else { return }
        let alert = UIAlertController(
            title: L10n.Session.downloadFailedTitle,
            message: L10n.Session.downloadFailedMessage,
            preferredStyle: .alert
        )
        alert.addAction(UIAlertAction(title: L10n.Common.ok, style: .default))
        presenter.present(alert, animated: true)
    }

    private func topmostPresenter() -> UIViewController? {
        guard !isBeingDismissed, view.window != nil else { return nil }
        var top: UIViewController = self
        while let presented = top.presentedViewController {
            if presented.isBeingDismissed
                || presented is UIActivityViewController
                || presented is UIAlertController {
                return nil
            }
            top = presented
        }
        guard top.presentedViewController == nil, top.view.window != nil else {
            return nil
        }
        return top
    }

    func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename: String,
        completionHandler: @escaping (URL?) -> Void
    ) {
        let filename = MobileDownloadStore.sanitizeFileName(suggestedFilename)
        let folder = MobileDownloadStore.defaultBaseDirectory
            .appendingPathComponent("wk-\(UUID().uuidString)", isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let destination = folder.appendingPathComponent(filename, isDirectory: false)
            downloadDestinations[ObjectIdentifier(download)] = destination
            completionHandler(destination)
        } catch {
            completionHandler(nil)
            presentDownloadFailureAlert()
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        let key = ObjectIdentifier(download)
        guard let fileURL = downloadDestinations.removeValue(forKey: key) else { return }
        if !presentDownloadShareSheet(
            for: fileURL,
            cleanupDirectoryOnComplete: true,
            enqueueIfBusy: true
        ) {
            try? FileManager.default.removeItem(at: fileURL.deletingLastPathComponent())
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        let key = ObjectIdentifier(download)
        if let fileURL = downloadDestinations.removeValue(forKey: key) {
            try? FileManager.default.removeItem(at: fileURL.deletingLastPathComponent())
        }
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled {
            return
        }
        presentDownloadFailureAlert()
    }
}
