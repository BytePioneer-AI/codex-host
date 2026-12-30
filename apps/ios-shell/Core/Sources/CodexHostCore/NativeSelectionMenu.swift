import Foundation

/// One web selection action shown as an item of the system edit menu.
public struct NativeSelectionMenuItem: Equatable, Sendable {
    public let id: String
    public let title: String

    public init(id: String, title: String) {
        self.id = id
        self.title = title
    }
}

/// Parses `updateSelectionMenu` messages from `window.__codexhostNativeSelectionMenu`.
///
/// The page decides which actions fit the current selection (an answer it owns, a settled
/// reply…); the shell only renders them. Anything malformed yields no items, so a bad
/// message can never leave stale actions in the menu.
public enum NativeSelectionMenuParser {
    static let maxItems = 6
    static let maxIdLength = 64
    static let maxTitleLength = 40

    public static func parse(_ body: [String: Any]) -> [NativeSelectionMenuItem] {
        guard let rawItems = body["items"] as? [Any] else { return [] }
        var items: [NativeSelectionMenuItem] = []
        var seen = Set<String>()
        for raw in rawItems.prefix(maxItems) {
            guard let item = raw as? [String: Any],
                  let id = item["id"] as? String,
                  let label = item["label"] as? String else {
                continue
            }
            let title = label.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !id.isEmpty, id.count <= maxIdLength, !title.isEmpty,
                  seen.insert(id).inserted else {
                continue
            }
            items.append(NativeSelectionMenuItem(id: id, title: String(title.prefix(maxTitleLength))))
        }
        return items
    }
}
