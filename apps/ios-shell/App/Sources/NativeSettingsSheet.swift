import CodexHostCore
import SwiftUI
import UIKit

/// State of the native settings sheet for one session. The Web settings shell owns the
/// section list and the section pages; this object only mirrors what the sheet shows.
@MainActor
final class NativeSettingsSession: ObservableObject {
    @Published private(set) var index: NativeSettingsIndex?
    @Published var isPresented = false {
        didSet {
            // Covers Done, swipe-down and page-initiated closes alike.
            guard oldValue, !isPresented else { return }
            closingPresentation = presentation
            if !isSheetOnScreen {
                // Closed before SwiftUI showed the sheet: no `onDismiss` will come.
                DispatchQueue.main.async { [weak self] in
                    guard let self, !self.isPresented, !self.isSheetOnScreen else { return }
                    self.didDismiss()
                }
            }
        }
    }
    @Published var path: [String] = []
    @Published var isShowingNotificationSettings = false

    weak var controller: SessionWebViewController?

    /// Runs after `didDismiss()` passes its `isPresented` guard, including a close that
    /// happens before the sheet appears (SwiftUI does not call `onDismiss` in that case).
    /// Invoked after a queued presentation is applied, so `isPresented` reflects it.
    var onDidDismiss: (() -> Void)?

    /// Web presentation the sheet shows, and the one whose sheet is closing or closed: refreshes
    /// of a closed presentation are dropped rather than reopening the sheet.
    private(set) var presentation: String?
    /// The sheet content has appeared and its `onDismiss` is still to come.
    private var isSheetOnScreen = false
    private var closingPresentation: String?
    /// A new presentation that arrived while the previous sheet was still animating away.
    private var pendingRequest: NativeSettingsRequest?

    /// `presentSettings` from the page: open the sheet, or refresh the open one (badges, locale,
    /// extension sections). A section id opens that page straight away.
    func present(_ request: NativeSettingsRequest) {
        if request.presentation == closingPresentation { return }
        if request.presentation != presentation, isSheetOnScreen, !isPresented {
            // Previous sheet still dismissing: show this one once it is gone. A refresh of the
            // queued presentation keeps the section it asked for first.
            var queued = request
            if queued.sectionID == nil, let pending = pendingRequest, pending.presentation == request.presentation,
               let sectionID = pending.sectionID, request.index.row(id: sectionID) != nil {
                queued = NativeSettingsRequest(index: request.index, sectionID: sectionID, presentation: request.presentation)
            }
            pendingRequest = queued
            return
        }
        let isNewPresentation = request.presentation != presentation
        presentation = request.presentation
        index = request.index
        if let sectionID = request.sectionID {
            path = [sectionID]
        } else if isNewPresentation {
            path = []
        } else if let current = path.last, request.index.row(id: current) == nil {
            path = []
        }
        isPresented = true
    }

    func dismiss() {
        pendingRequest = nil
        isPresented = false
    }

    func sheetDidAppear() {
        isSheetOnScreen = true
    }

    func didDismiss() {
        // A late `onDismiss` after a newer sheet already opened belongs to nothing.
        guard !isPresented else { return }
        isSheetOnScreen = false
        path = []
        isShowingNotificationSettings = false
        if let closed = closingPresentation {
            controller?.sendSettingsEvent(.dismissed(presentation: closed))
        }
        presentation = nil
        if let pending = pendingRequest {
            pendingRequest = nil
            present(pending)
        }
        onDidDismiss?()
    }
}

struct NativeSettingsSheet: View {
    @ObservedObject var session: NativeSettingsSession
    @ObservedObject var appState: AppState
    @State private var query = ""

    var body: some View {
        NavigationStack(path: $session.path) {
            Group {
                if let index = session.index {
                    indexList(index)
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { doneButton }
            .navigationDestination(for: String.self) { sectionID in
                NativeSettingsSectionPage(session: session, sectionID: sectionID)
                    .navigationTitle(session.index?.row(id: sectionID)?.label ?? "")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar { doneButton }
            }
        }
        .sheet(isPresented: $session.isShowingNotificationSettings) {
            NotificationSettingsView(appState: appState, pushManager: appState.pushManager)
        }
        .onAppear { session.sheetDidAppear() }
    }

    @ToolbarContentBuilder
    private var doneButton: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            Button(L10n.Common.done) {
                session.dismiss()
            }
            .fontWeight(.semibold)
        }
    }

    private func indexList(_ index: NativeSettingsIndex) -> some View {
        let groups = index.filtered(by: query)
        return List {
            ForEach(groups) { group in
                Section {
                    ForEach(group.rows) { row in
                        NavigationLink(value: row.id) {
                            NativeSettingsRowLabel(row: row)
                        }
                        .accessibilityValue(row.badge ? index.badgeLabel : "")
                    }
                } header: {
                    if let label = group.label {
                        Text(label)
                    }
                }
            }
        }
        .overlay {
            if groups.isEmpty {
                ContentUnavailableView(
                    index.searchEmpty.isEmpty ? query : index.searchEmpty,
                    systemImage: "magnifyingglass"
                )
            }
        }
        .searchable(
            text: $query,
            placement: .navigationBarDrawer(displayMode: .automatic),
            prompt: index.searchPlaceholder
        )
        .navigationTitle(index.title)
    }
}

private struct NativeSettingsRowLabel: View {
    let row: NativeSettingsIndex.Row

    var body: some View {
        HStack {
            Label {
                Text(row.label)
            } icon: {
                Image(systemName: Self.symbol(for: row.icon))
                    .foregroundStyle(OnboardingStyle.accent)
            }
            if row.badge {
                Spacer()
                Circle()
                    .fill(.red)
                    .frame(width: 8, height: 8)
                    .accessibilityHidden(true)
            }
        }
    }

    /// Icon keys from `settings.section` registrations (Web `renderNavIcon`).
    static func symbol(for icon: String?) -> String {
        switch icon {
        case "appearance": return "circle.lefthalf.filled"
        case "agents": return "powerplug"
        case "delegation": return "point.3.connected.trianglepath.dotted"
        case "accounts": return "person.crop.circle"
        case "usage": return "chart.bar"
        case "resources": return "slider.horizontal.3"
        case "remote": return "globe"
        case "updates": return "arrow.down.circle"
        case "about": return "info.circle"
        case "extensions": return "puzzlepiece.extension"
        default: return "gearshape"
        }
    }
}

/// A settings section page: the session web view is moved in here while the page is on screen.
private struct NativeSettingsSectionPage: View {
    @ObservedObject var session: NativeSettingsSession
    let sectionID: String

    var body: some View {
        SettingsWebViewDock(session: session, sectionID: sectionID)
            .ignoresSafeArea(.container, edges: .bottom)
    }
}

private struct SettingsWebViewDock: UIViewRepresentable {
    let session: NativeSettingsSession
    let sectionID: String

    final class DockView: UIView {
        weak var session: NativeSettingsSession?
        var sectionID = ""
        /// The presentation this page was pushed for; its events carry it.
        var presentation: String?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            guard let controller = session?.controller else { return }
            if window != nil {
                controller.dockWebViewForSettings(into: self, sectionID: sectionID, presentation: presentation)
            } else {
                controller.undockWebViewFromSettings(self)
            }
        }
    }

    func makeUIView(context: Context) -> DockView {
        let view = DockView()
        view.session = session
        view.sectionID = sectionID
        view.presentation = session.presentation
        return view
    }

    func updateUIView(_ uiView: DockView, context: Context) {
        uiView.session = session
        guard uiView.sectionID != sectionID else { return }
        uiView.sectionID = sectionID
        // The stack can swap the section of an on-screen page in place (Web `openSection`).
        if uiView.window != nil {
            session.controller?.dockWebViewForSettings(into: uiView, sectionID: sectionID, presentation: uiView.presentation)
        }
    }
}
