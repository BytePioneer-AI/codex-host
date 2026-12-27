import CodexHostCore
import Foundation

@MainActor
final class NativeMobileDownloadsBridge {
    private final class ReplyBox: @unchecked Sendable {
        private let lock = NSLock()
        private var handler: ((Any?, String?) -> Void)?

        init(_ handler: @escaping (Any?, String?) -> Void) {
            self.handler = handler
        }

        @MainActor
        func reply(result: Any? = nil, error: String? = nil) {
            let pending: ((Any?, String?) -> Void)? = lock.withLock {
                let current = handler
                handler = nil
                return current
            }
            pending?(result, error)
        }
    }

    private let store: MobileDownloadStore
    private var documentGeneration: UInt64 = 0

    init(store: MobileDownloadStore = MobileDownloadStore()) {
        self.store = store
    }

    func handleMessage(
        body: [String: Any],
        isSessionActive: @escaping @MainActor () -> Bool,
        presentShareSheet: @escaping @MainActor (URL, Bool) -> Bool,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        let replyBox = ReplyBox(replyHandler)
        guard let action = body["action"] as? String,
              let id = body["id"] as? String,
              !id.isEmpty else {
            replyBox.reply(error: "Invalid download request")
            return
        }

        let generation = documentGeneration
        let store = self.store

        switch action {
        case "begin":
            guard let fileName = body["fileName"] as? String else {
                replyBox.reply(error: "Missing download fileName")
                return
            }
            let mimeType = body["mimeType"] as? String
            let totalBytes = (body["totalBytes"] as? NSNumber)?.int64Value
            Task { @MainActor [weak self] in
                do {
                    try await store.begin(
                        id: id,
                        fileName: fileName,
                        mimeType: mimeType,
                        totalBytes: totalBytes
                    )
                    guard let self, self.documentGeneration == generation, isSessionActive() else {
                        try? await store.abort(id: id)
                        replyBox.reply(error: "Download cancelled")
                        return
                    }
                    replyBox.reply()
                } catch {
                    replyBox.reply(error: error.localizedDescription)
                }
            }

        case "writeChunk":
            guard let dataBase64 = body["dataBase64"] as? String else {
                replyBox.reply(error: "Missing download chunk payload")
                return
            }
            Task { @MainActor [weak self] in
                do {
                    try await store.writeChunk(id: id, dataBase64: dataBase64)
                    guard let self, self.documentGeneration == generation, isSessionActive() else {
                        replyBox.reply(error: "Download cancelled")
                        return
                    }
                    replyBox.reply()
                } catch {
                    replyBox.reply(error: error.localizedDescription)
                }
            }

        case "finish":
            Task { @MainActor [weak self] in
                do {
                    let completed = try await store.finish(id: id)
                    guard let self, self.documentGeneration == generation, isSessionActive() else {
                        await store.removeCompleted(id: id)
                        replyBox.reply(error: "Download cancelled")
                        return
                    }
                    _ = presentShareSheet(completed.fileURL, true)
                    replyBox.reply(result: [
                        "destination": "share_sheet",
                        "canOpen": true,
                    ])
                } catch {
                    replyBox.reply(error: error.localizedDescription)
                }
            }

        case "open":
            Task { @MainActor [weak self] in
                do {
                    let fileURL = try await store.resolveCompletedFileURL(id: id)
                    guard let self, self.documentGeneration == generation, isSessionActive() else {
                        replyBox.reply(error: "Download cancelled")
                        return
                    }
                    guard presentShareSheet(fileURL, false) else {
                        replyBox.reply(error: "Unable to present share sheet")
                        return
                    }
                    replyBox.reply()
                } catch {
                    replyBox.reply(error: error.localizedDescription)
                }
            }

        case "abort":
            Task { @MainActor in
                do {
                    try await store.abort(id: id)
                    replyBox.reply()
                } catch {
                    replyBox.reply(error: error.localizedDescription)
                }
            }

        default:
            replyBox.reply(error: "Unsupported download action")
        }
    }

    func abortActiveDownloads() {
        documentGeneration &+= 1
        let store = self.store
        Task {
            await store.abortAllActive()
        }
    }

    func cleanupAll() {
        documentGeneration &+= 1
        let store = self.store
        Task {
            await store.cleanupAll()
        }
    }

    nonisolated func cleanupAllFromDeinit() {
        let store = self.store
        Task {
            await store.cleanupAll()
        }
    }
}
