import Foundation

/// Settings index the Web UI hands to the iOS shell through `presentSettings`, rendered as a
/// native grouped list. Rows, labels and keywords come from the Web settings ledger, so
/// extension-contributed sections appear without a native change.
public struct NativeSettingsIndex: Equatable, Sendable {
    public struct Row: Equatable, Sendable, Identifiable {
        public let id: String
        public let label: String
        public let icon: String?
        public let badge: Bool
        public let keywords: [String]

        public init(id: String, label: String, icon: String?, badge: Bool, keywords: [String]) {
            self.id = id
            self.label = label
            self.icon = icon
            self.badge = badge
            self.keywords = keywords
        }
    }

    public struct Group: Equatable, Sendable, Identifiable {
        public let key: String
        public let label: String?
        public let rows: [Row]

        public var id: String { key }

        public init(key: String, label: String?, rows: [Row]) {
            self.key = key
            self.label = label
            self.rows = rows
        }
    }

    public let title: String
    public let searchPlaceholder: String
    public let searchEmpty: String
    /// Accessibility value for a row's badge dot ("Update available").
    public let badgeLabel: String
    public let groups: [Group]

    public init(title: String, searchPlaceholder: String, searchEmpty: String, badgeLabel: String = "", groups: [Group]) {
        self.title = title
        self.searchPlaceholder = searchPlaceholder
        self.searchEmpty = searchEmpty
        self.badgeLabel = badgeLabel
        self.groups = groups
    }

    public func row(id: String) -> Row? {
        for group in groups {
            if let row = group.rows.first(where: { $0.id == id }) {
                return row
            }
        }
        return nil
    }

    /// Same matching as the Web nav search (`matchesSettingsSection`): every whitespace token must
    /// be a case-insensitive substring of the group label, row label, row id or a keyword.
    public func filtered(by query: String) -> [Group] {
        let tokens = query
            .lowercased()
            .split(whereSeparator: { $0.isWhitespace })
            .map(String.init)
        guard !tokens.isEmpty else { return groups }
        return groups.compactMap { group in
            let rows = group.rows.filter { row in
                var fields = [row.label.lowercased(), row.id.lowercased()]
                if let label = group.label { fields.append(label.lowercased()) }
                fields.append(contentsOf: row.keywords.map { $0.lowercased() })
                return tokens.allSatisfy { token in fields.contains { $0.contains(token) } }
            }
            return rows.isEmpty ? nil : Group(key: group.key, label: group.label, rows: rows)
        }
    }
}

/// One `presentSettings` message: the index, the section to open straight away (deep links such
/// as `#updates`), and the Web presentation it belongs to. A refresh carries the same
/// presentation id as the open that started it, so a refresh racing the sheet's dismissal can
/// be told apart from a new open.
public struct NativeSettingsRequest: Equatable, Sendable {
    public let index: NativeSettingsIndex
    public let sectionID: String?
    public let presentation: String

    public init(index: NativeSettingsIndex, sectionID: String?, presentation: String) {
        self.index = index
        self.sectionID = sectionID
        self.presentation = presentation
    }
}

public enum NativeSettingsIndexParser {
    public static func parseRequest(_ body: [String: Any]) -> NativeSettingsRequest? {
        guard let index = parse(body), let presentation = nonEmptyString(body["presentation"]) else {
            return nil
        }
        return NativeSettingsRequest(
            index: index,
            sectionID: initialSectionID(body, in: index),
            presentation: presentation
        )
    }

    /// Parses the `presentSettings` message body. Rows without an id or label are dropped and
    /// empty groups are skipped; a payload without a title or any row is rejected.
    public static func parse(_ body: [String: Any]) -> NativeSettingsIndex? {
        guard let index = body["index"] as? [String: Any],
              let title = nonEmptyString(index["title"]),
              let rawGroups = index["groups"] as? [[String: Any]] else {
            return nil
        }
        var seenRowIDs = Set<String>()
        var seenGroupKeys = Set<String>()
        let groups: [NativeSettingsIndex.Group] = rawGroups.enumerated().compactMap { offset, rawGroup in
            var key = nonEmptyString(rawGroup["key"]) ?? "group-\(offset)"
            if !seenGroupKeys.insert(key).inserted {
                key = "\(key)-\(offset)"
                seenGroupKeys.insert(key)
            }
            let rows: [NativeSettingsIndex.Row] = (rawGroup["rows"] as? [[String: Any]] ?? []).compactMap { rawRow in
                guard let id = nonEmptyString(rawRow["id"]),
                      let label = nonEmptyString(rawRow["label"]),
                      seenRowIDs.insert(id).inserted else {
                    return nil
                }
                let keywords = (rawRow["keywords"] as? [Any] ?? []).compactMap { nonEmptyString($0) }
                return NativeSettingsIndex.Row(
                    id: id,
                    label: label,
                    icon: nonEmptyString(rawRow["icon"]),
                    badge: (rawRow["badge"] as? Bool) ?? false,
                    keywords: keywords
                )
            }
            guard !rows.isEmpty else { return nil }
            return NativeSettingsIndex.Group(key: key, label: nonEmptyString(rawGroup["label"]), rows: rows)
        }
        guard !groups.isEmpty else { return nil }
        return NativeSettingsIndex(
            title: title,
            searchPlaceholder: nonEmptyString(index["searchPlaceholder"]) ?? "",
            searchEmpty: nonEmptyString(index["searchEmpty"]) ?? "",
            badgeLabel: nonEmptyString(index["badgeLabel"]) ?? "",
            groups: groups
        )
    }

    /// The section to open straight away (deep links such as `#updates`), if it is in the index.
    public static func initialSectionID(_ body: [String: Any], in index: NativeSettingsIndex) -> String? {
        guard let id = nonEmptyString(body["sectionId"]), index.row(id: id) != nil else { return nil }
        return id
    }

    private static func nonEmptyString(_ value: Any?) -> String? {
        guard let string = value as? String else { return nil }
        let trimmed = string.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}
