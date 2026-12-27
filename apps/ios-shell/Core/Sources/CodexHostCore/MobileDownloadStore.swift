import Foundation

public enum HTTPContentDisposition {
    /// Returns true if a `Content-Disposition` header value has the `attachment` disposition type
    /// (RFC 6266, case-insensitive, ignoring parameters such as `filename=`).
    public static func isAttachment(_ headerValue: String?) -> Bool {
        guard let headerValue else { return false }
        let dispositionType = headerValue
            .split(separator: ";", maxSplits: 1, omittingEmptySubsequences: false)
            .first
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) } ?? ""
        return dispositionType.caseInsensitiveCompare("attachment") == .orderedSame
    }

    public static func isAttachment(in response: HTTPURLResponse) -> Bool {
        isAttachment(response.value(forHTTPHeaderField: "Content-Disposition"))
    }
}

public enum MobileDownloadError: Error, LocalizedError, Equatable, Sendable {
    case invalidId
    case invalidArguments(String)
    case duplicateId
    case tooManyActiveDownloads(limit: Int)
    case notFound
    case invalidBase64
    case chunkTooLarge(maxBytes: Int)
    case fileMissing
    case ioFailed(String)

    public var code: String {
        switch self {
        case .invalidId: return "invalid_id"
        case .invalidArguments: return "invalid_arguments"
        case .duplicateId: return "duplicate_id"
        case .tooManyActiveDownloads: return "too_many_active_downloads"
        case .notFound: return "not_found"
        case .invalidBase64: return "invalid_base64"
        case .chunkTooLarge: return "chunk_too_large"
        case .fileMissing: return "file_missing"
        case .ioFailed: return "io_failed"
        }
    }

    public var errorDescription: String? {
        switch self {
        case .invalidId:
            return "Invalid download id"
        case .invalidArguments(let detail):
            return detail
        case .duplicateId:
            return "Download id is already active"
        case .tooManyActiveDownloads(let limit):
            return "Too many concurrent downloads (limit \(limit))"
        case .notFound:
            return "Download not found"
        case .invalidBase64:
            return "Invalid base64 chunk payload"
        case .chunkTooLarge(let maxBytes):
            return "Download chunk exceeds maximum size of \(maxBytes) bytes"
        case .fileMissing:
            return "Downloaded file is no longer available"
        case .ioFailed(let detail):
            return detail
        }
    }
}

public struct MobileDownloadCompletedEntry: Equatable, Sendable {
    public let id: String
    public let fileName: String
    public let fileURL: URL
    public let bytesWritten: Int64

    public init(id: String, fileName: String, fileURL: URL, bytesWritten: Int64) {
        self.id = id
        self.fileName = fileName
        self.fileURL = fileURL
        self.bytesWritten = bytesWritten
    }
}

/// Manages streaming disk writes and a bounded LRU cache of completed mobile downloads under a
/// dedicated temporary directory. Runs off the main actor so base64 decoding and disk writes do
/// not block WebView UI interaction.
public actor MobileDownloadStore {
    public static let defaultMaxConcurrentActiveDownloads = 8
    public static let defaultMaxChunkDecodedBytes = 2 * 1024 * 1024
    public static let defaultMaxCompletedEntries = 20
    public static let directoryName = "codexhost-downloads"

    public static var defaultBaseDirectory: URL {
        FileManager.default.temporaryDirectory
            .appendingPathComponent(directoryName, isDirectory: true)
    }

    private static let maxIdLength = 128
    private static let maxFileNameUTF8Bytes = 200

    private struct ActiveDownload {
        let id: String
        let fileName: String
        let directoryURL: URL
        let fileURL: URL
        let fileHandle: FileHandle
        var bytesWritten: Int64
    }

    private struct CompletedRecord {
        let entry: MobileDownloadCompletedEntry
        let directoryURL: URL
    }

    private let baseDirectory: URL
    private let maxConcurrentActiveDownloads: Int
    private let maxChunkDecodedBytes: Int
    private let maxBase64EncodedBytes: Int
    private let maxCompletedEntries: Int

    private var activeDownloads: [String: ActiveDownload] = [:]
    private var completedDownloads: [String: CompletedRecord] = [:]
    private var completedLRUOrder: [String] = []

    public init(
        baseDirectory: URL = MobileDownloadStore.defaultBaseDirectory,
        maxConcurrentActiveDownloads: Int = MobileDownloadStore.defaultMaxConcurrentActiveDownloads,
        maxChunkDecodedBytes: Int = MobileDownloadStore.defaultMaxChunkDecodedBytes,
        maxCompletedEntries: Int = MobileDownloadStore.defaultMaxCompletedEntries
    ) {
        self.baseDirectory = baseDirectory
        self.maxConcurrentActiveDownloads = max(1, maxConcurrentActiveDownloads)
        self.maxChunkDecodedBytes = max(1, maxChunkDecodedBytes)
        self.maxBase64EncodedBytes = ((self.maxChunkDecodedBytes + 2) / 3) * 4
        self.maxCompletedEntries = max(1, maxCompletedEntries)
    }

    public var activeCount: Int {
        activeDownloads.count
    }

    public var completedCount: Int {
        completedDownloads.count
    }

    public var completedIdsInLRUOrder: [String] {
        completedLRUOrder
    }

    public static func isValidId(_ id: String) -> Bool {
        guard !id.isEmpty, id.utf8.count <= maxIdLength else { return false }
        guard !id.hasPrefix("."), !id.contains("..") else { return false }
        for scalar in id.unicodeScalars {
            let v = scalar.value
            let isAlphaNum = (v >= 0x30 && v <= 0x39)
                || (v >= 0x41 && v <= 0x5A)
                || (v >= 0x61 && v <= 0x7A)
            let isSafePunct = v == 0x2D || v == 0x2E || v == 0x5F // '-', '.', '_'
            if !isAlphaNum && !isSafePunct {
                return false
            }
        }
        return true
    }

    /// Strips control characters, path separators, and parent-directory traversal segments (`..`)
    /// from a suggested file name, falling back to `"download"` when nothing safe remains.
    public static func sanitizeFileName(_ raw: String, fallback: String = "download") -> String {
        var stripped = ""
        stripped.reserveCapacity(raw.count)
        for scalar in raw.unicodeScalars {
            let v = scalar.value
            if v < 0x20 || v == 0x7F || (v >= 0x80 && v <= 0x9F) || v == 0x2028 || v == 0x2029 {
                continue
            }
            stripped.unicodeScalars.append(scalar)
        }

        let lastSegment = stripped
            .split(whereSeparator: { $0 == "/" || $0 == "\\" })
            .last
            .map(String.init) ?? ""

        // If the input ended with a path separator (e.g. "dir/"), treat the trailing component as empty.
        let endsWithSeparator = stripped.last == "/" || stripped.last == "\\"
        var candidate = endsWithSeparator ? "" : lastSegment
        candidate = candidate.replacingOccurrences(of: ":", with: "_")
        while candidate.contains("..") {
            candidate = candidate.replacingOccurrences(of: "..", with: ".")
        }

        while true {
            let trimmed = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.hasPrefix(".") {
                candidate = String(trimmed.dropFirst())
            } else {
                candidate = trimmed
                break
            }
        }
        while candidate.hasSuffix(".") {
            candidate.removeLast()
            candidate = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
        }

        guard !candidate.isEmpty, candidate != ".", candidate != ".." else {
            return fallback
        }

        let bounded = truncateUTF8PreservingExtension(candidate, maxBytes: maxFileNameUTF8Bytes)
        return bounded.isEmpty ? fallback : bounded
    }

    /// Removes leftover temporary download folders from previous sessions (both the unified
    /// `codexhost-downloads` directory and legacy `codexhost-downloads-*` directories).
    public static func cleanupTemporaryDownloads(
        in temporaryDirectory: URL = FileManager.default.temporaryDirectory
    ) {
        let fm = FileManager.default
        let unifiedDir = temporaryDirectory.appendingPathComponent(directoryName, isDirectory: true)
        try? fm.removeItem(at: unifiedDir)

        guard let entries = try? fm.contentsOfDirectory(
            at: temporaryDirectory,
            includingPropertiesForKeys: nil,
            options: [.skipsSubdirectoryDescendants]
        ) else {
            return
        }
        let legacyPrefix = "\(directoryName)-"
        for entry in entries where entry.lastPathComponent.hasPrefix(legacyPrefix) {
            try? fm.removeItem(at: entry)
        }
    }

    public func begin(
        id: String,
        fileName: String,
        mimeType: String? = nil,
        totalBytes: Int64? = nil
    ) throws {
        _ = mimeType
        guard Self.isValidId(id) else {
            throw MobileDownloadError.invalidId
        }
        if let totalBytes, totalBytes < 0 {
            throw MobileDownloadError.invalidArguments("totalBytes must be non-negative")
        }
        guard activeDownloads[id] == nil else {
            throw MobileDownloadError.duplicateId
        }
        guard activeDownloads.count < maxConcurrentActiveDownloads else {
            throw MobileDownloadError.tooManyActiveDownloads(limit: maxConcurrentActiveDownloads)
        }

        // If an older completed download used the same id, evict it cleanly before reusing its folder.
        if let previousCompleted = completedDownloads.removeValue(forKey: id) {
            completedLRUOrder.removeAll { $0 == id }
            try? FileManager.default.removeItem(at: previousCompleted.directoryURL)
        }

        let sanitizedName = Self.sanitizeFileName(fileName)
        let downloadDir = baseDirectory.appendingPathComponent(id, isDirectory: true)
        let fileURL = downloadDir.appendingPathComponent(sanitizedName, isDirectory: false)
        let fm = FileManager.default

        do {
            if fm.fileExists(atPath: downloadDir.path) {
                try fm.removeItem(at: downloadDir)
            }
            try fm.createDirectory(at: downloadDir, withIntermediateDirectories: true)
            guard fm.createFile(atPath: fileURL.path, contents: nil) else {
                try? fm.removeItem(at: downloadDir)
                throw MobileDownloadError.ioFailed("Could not create temporary download file")
            }
            let handle = try FileHandle(forWritingTo: fileURL)
            activeDownloads[id] = ActiveDownload(
                id: id,
                fileName: sanitizedName,
                directoryURL: downloadDir,
                fileURL: fileURL,
                fileHandle: handle,
                bytesWritten: 0
            )
        } catch let error as MobileDownloadError {
            throw error
        } catch {
            try? fm.removeItem(at: downloadDir)
            throw MobileDownloadError.ioFailed(error.localizedDescription)
        }
    }

    public func writeChunk(id: String, dataBase64: String) throws {
        guard Self.isValidId(id) else {
            throw MobileDownloadError.invalidId
        }
        guard var active = activeDownloads[id] else {
            throw MobileDownloadError.notFound
        }
        guard dataBase64.utf8.count <= maxBase64EncodedBytes else {
            throw MobileDownloadError.chunkTooLarge(maxBytes: maxChunkDecodedBytes)
        }
        guard let chunkData = Data(base64Encoded: dataBase64) else {
            throw MobileDownloadError.invalidBase64
        }
        guard chunkData.count <= maxChunkDecodedBytes else {
            throw MobileDownloadError.chunkTooLarge(maxBytes: maxChunkDecodedBytes)
        }

        if !chunkData.isEmpty {
            do {
                try active.fileHandle.write(contentsOf: chunkData)
                active.bytesWritten += Int64(chunkData.count)
                activeDownloads[id] = active
            } catch {
                throw MobileDownloadError.ioFailed(error.localizedDescription)
            }
        }
    }

    public func finish(id: String) throws -> MobileDownloadCompletedEntry {
        guard Self.isValidId(id) else {
            throw MobileDownloadError.invalidId
        }
        guard let active = activeDownloads.removeValue(forKey: id) else {
            throw MobileDownloadError.notFound
        }
        do {
            try active.fileHandle.close()
        } catch {
            try? FileManager.default.removeItem(at: active.directoryURL)
            throw MobileDownloadError.ioFailed(error.localizedDescription)
        }

        let entry = MobileDownloadCompletedEntry(
            id: active.id,
            fileName: active.fileName,
            fileURL: active.fileURL,
            bytesWritten: active.bytesWritten
        )
        completedDownloads[id] = CompletedRecord(entry: entry, directoryURL: active.directoryURL)
        completedLRUOrder.removeAll { $0 == id }
        completedLRUOrder.append(id)
        evictOverflowCompletedEntries()
        return entry
    }

    public func resolveCompletedFileURL(id: String) throws -> URL {
        guard Self.isValidId(id) else {
            throw MobileDownloadError.invalidId
        }
        guard let record = completedDownloads[id] else {
            throw MobileDownloadError.notFound
        }
        guard FileManager.default.fileExists(atPath: record.entry.fileURL.path) else {
            completedDownloads.removeValue(forKey: id)
            completedLRUOrder.removeAll { $0 == id }
            try? FileManager.default.removeItem(at: record.directoryURL)
            throw MobileDownloadError.fileMissing
        }
        completedLRUOrder.removeAll { $0 == id }
        completedLRUOrder.append(id)
        return record.entry.fileURL
    }

    public func removeCompleted(id: String) {
        guard Self.isValidId(id) else { return }
        guard let record = completedDownloads.removeValue(forKey: id) else { return }
        completedLRUOrder.removeAll { $0 == id }
        try? FileManager.default.removeItem(at: record.directoryURL)
    }

    public func abort(id: String) throws {
        guard Self.isValidId(id) else {
            throw MobileDownloadError.invalidId
        }
        guard let active = activeDownloads.removeValue(forKey: id) else {
            return
        }
        try? active.fileHandle.close()
        try? FileManager.default.removeItem(at: active.directoryURL)
    }

    public func abortAllActive() {
        let active = activeDownloads
        activeDownloads.removeAll()
        for item in active.values {
            try? item.fileHandle.close()
            try? FileManager.default.removeItem(at: item.directoryURL)
        }
    }

    public func cleanupAll() {
        abortAllActive()
        let completed = completedDownloads
        completedDownloads.removeAll()
        completedLRUOrder.removeAll()
        for record in completed.values {
            try? FileManager.default.removeItem(at: record.directoryURL)
        }
    }

    private func evictOverflowCompletedEntries() {
        while completedLRUOrder.count > maxCompletedEntries {
            let evictedId = completedLRUOrder.removeFirst()
            if let record = completedDownloads.removeValue(forKey: evictedId) {
                try? FileManager.default.removeItem(at: record.directoryURL)
            }
        }
    }

    private static func truncateUTF8PreservingExtension(_ name: String, maxBytes: Int) -> String {
        if name.utf8.count <= maxBytes {
            return name
        }
        let dotIndex = name.lastIndex(of: ".")
        let ext: String
        let stem: String
        if let dotIndex, dotIndex > name.startIndex {
            let candidateExt = String(name[dotIndex...])
            if candidateExt.utf8.count <= 32 && candidateExt.utf8.count < maxBytes {
                ext = candidateExt
                stem = String(name[..<dotIndex])
            } else {
                ext = ""
                stem = name
            }
        } else {
            ext = ""
            stem = name
        }

        let stemBudget = maxBytes - ext.utf8.count
        var out = ""
        var used = 0
        for ch in stem {
            let len = String(ch).utf8.count
            if used + len > stemBudget { break }
            out.append(ch)
            used += len
        }
        let trimmedStem = out.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedStem.isEmpty {
            return String(ext.dropFirst())
        }
        return trimmedStem + ext
    }
}
