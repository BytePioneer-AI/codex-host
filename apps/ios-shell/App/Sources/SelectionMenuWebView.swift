import CodexHostCore
import UIKit
import WebKit

/// A web view whose text-selection edit menu also carries the page's selection actions
/// ("Add to chat", "Comment", "Ask in side chat"), the way native chat apps extend it.
///
/// The page publishes the actions that fit the current selection through
/// `window.__codexhostNativeSelectionMenu`; with none published the menu is the stock one.
/// Showing them here, instead of in a web popover, keeps a single menu on screen.
final class SelectionMenuWebView: WKWebView {
    private static let menuIdentifier = UIMenu.Identifier("ai.bytepioneer.codexhost.selection-actions")

    var selectionMenuItems: [NativeSelectionMenuItem] = [] {
        didSet {
            guard oldValue != selectionMenuItems else { return }
            UIMenuSystem.context.setNeedsRebuild()
        }
    }

    var onSelectionMenuAction: ((String) -> Void)?

    override func buildMenu(with builder: UIMenuBuilder) {
        super.buildMenu(with: builder)
        guard builder.system == .context, !selectionMenuItems.isEmpty,
              builder.menu(for: Self.menuIdentifier) == nil else {
            return
        }
        let actions = selectionMenuItems.map { item in
            UIAction(title: item.title) { [weak self] _ in
                self?.onSelectionMenuAction?(item.id)
            }
        }
        let menu = UIMenu(
            title: "",
            identifier: Self.menuIdentifier,
            options: .displayInline,
            children: actions
        )
        // Lead with the page's actions, ahead of Copy and the system items.
        if builder.menu(for: .standardEdit) != nil {
            builder.insertSibling(menu, beforeMenu: .standardEdit)
        } else {
            builder.insertChild(menu, atStartOfMenu: .root)
        }
    }
}
