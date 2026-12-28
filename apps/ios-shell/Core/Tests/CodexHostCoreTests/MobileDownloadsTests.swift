import Foundation
import JavaScriptCore
import Testing
@testable import CodexHostCore

@Suite("Mobile Downloads Bridge & Policy")
struct MobileDownloadsTests {
    @Test func originSeparatesWebDownloadFromMainFrameBlobNavigation() {
        let selected = Origin.parse("https://desktop.example:4400")!
        let localBlob = "blob:\(selected.address)/550e8400-e29b-41d4-a716-446655440000"

        // Non-download main-frame blob navigation remains blocked while downloads allow local blob.
        #expect(!selected.allowsWebNavigation(target: localBlob, isMainFrame: true))
        #expect(selected.allowsWebDownload(target: localBlob))
        #expect(selected.allowsWebDownload(target: "\(selected.address)/api/download?file=a.bin"))

        // Foreign, null, or nested blob URLs remain blocked even for downloads.
        for blocked in [
            "blob:null/550e8400-e29b-41d4-a716-446655440000",
            "blob:https://other.example:4400/550e8400-e29b-41d4-a716-446655440000",
            "blob:http://desktop.example:4400/550e8400-e29b-41d4-a716-446655440000",
            "blob:blob:https://desktop.example:4400/id",
            "data:application/octet-stream;base64,QUJD",
            "file:///tmp/secret.txt",
        ] {
            #expect(!selected.allowsWebDownload(target: blocked), "\(blocked)")
        }
    }

    @Test func contentDispositionAttachmentDetection() {
        for attachmentHeader in [
            "attachment",
            "Attachment",
            "ATTACHMENT; filename=\"report.pdf\"",
            "  attachment ; filename*=UTF-8''hello%20world.txt",
            "attachment;filename=archive.tar.gz",
        ] {
            #expect(HTTPContentDisposition.isAttachment(attachmentHeader), "\(attachmentHeader)")
        }

        for nonAttachmentHeader in [
            nil,
            "",
            "   ",
            "inline",
            "inline; filename=\"attachment.txt\"",
            "form-data; name=\"attachment\"",
            "attachment-custom; filename=\"a.bin\"",
        ] {
            #expect(!HTTPContentDisposition.isAttachment(nonAttachmentHeader), "\(String(describing: nonAttachmentHeader))")
        }

        let url = URL(string: "https://desktop.example/api/file")!
        let attachmentResponse = HTTPURLResponse(
            url: url,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["content-disposition": "ATTACHMENT; filename=\"notes.txt\""]
        )!
        #expect(HTTPContentDisposition.isAttachment(in: attachmentResponse))

        let inlineResponse = HTTPURLResponse(
            url: url,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Disposition": "inline; filename=\"attachment.pdf\""]
        )!
        #expect(!HTTPContentDisposition.isAttachment(in: inlineResponse))
    }

    @Test func fileNameSanitizationAndIdValidation() {
        #expect(MobileDownloadStore.sanitizeFileName("report.pdf") == "report.pdf")
        #expect(MobileDownloadStore.sanitizeFileName("中文报告 (最终版).docx") == "中文报告 (最终版).docx")
        #expect(MobileDownloadStore.sanitizeFileName("../../etc/passwd") == "passwd")
        #expect(MobileDownloadStore.sanitizeFileName("..\\..\\Windows\\system.ini") == "system.ini")
        #expect(MobileDownloadStore.sanitizeFileName("dir/sub/file.txt") == "file.txt")
        #expect(MobileDownloadStore.sanitizeFileName("a:b.txt") == "a_b.txt")
        #expect(MobileDownloadStore.sanitizeFileName("hello\0world\n\r\t\u{001F}\u{007F}\u{2028}.txt") == "helloworld.txt")
        #expect(MobileDownloadStore.sanitizeFileName("..hidden..file.txt") == "hidden.file.txt")

        for fallbackCase in ["", "   ", ".", "..", "...", "/", "\\", "../..", "dir/sub/", "dir/..", "\0\n\t"] {
            #expect(MobileDownloadStore.sanitizeFileName(fallbackCase) == "download", "\(fallbackCase)")
        }

        let longName = String(repeating: "a", count: 260) + ".tar.gz"
        let truncated = MobileDownloadStore.sanitizeFileName(longName)
        #expect(truncated.utf8.count <= 200)
        #expect(truncated.hasSuffix(".gz"))

        #expect(MobileDownloadStore.isValidId("550e8400-e29b-41d4-a716-446655440000"))
        #expect(MobileDownloadStore.isValidId("dl_1.2-3"))
        for invalidId in ["", ".", "..", ".hidden", "a..b", "a/b", "a\\b", "a b", "dl\n1", String(repeating: "x", count: 129)] {
            #expect(!MobileDownloadStore.isValidId(invalidId), "\(invalidId)")
        }
    }

    @Test func streamingWriteFinishOpenAbortLimitsAndLRU() async throws {
        let tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("codexhost-mobile-downloads-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempRoot) }

        let store = MobileDownloadStore(
            baseDirectory: tempRoot,
            maxConcurrentActiveDownloads: 2,
            maxChunkDecodedBytes: 16,
            maxCompletedEntries: 3
        )

        // Multi-chunk streaming write and finish.
        try await store.begin(id: "dl-1", fileName: "../../nested/hello.txt", mimeType: "text/plain", totalBytes: 12)
        try await store.writeChunk(id: "dl-1", dataBase64: Data("Hello, ".utf8).base64EncodedString())
        try await store.writeChunk(id: "dl-1", dataBase64: Data("iOS!".utf8).base64EncodedString())
        try await store.writeChunk(id: "dl-1", dataBase64: "")
        let completed1 = try await store.finish(id: "dl-1")

        #expect(completed1.fileName == "hello.txt")
        #expect(completed1.bytesWritten == 11)
        #expect(completed1.fileURL.path == tempRoot.appendingPathComponent("dl-1/hello.txt").path)
        #expect(try Data(contentsOf: completed1.fileURL) == Data("Hello, iOS!".utf8))
        #expect(await store.activeCount == 0)
        #expect(await store.completedCount == 1)

        // Re-opening resolves the completed file URL.
        let opened1 = try await store.resolveCompletedFileURL(id: "dl-1")
        #expect(opened1 == completed1.fileURL)

        // Chunk size limit & invalid base64 checks.
        try await store.begin(id: "dl-limit", fileName: "bin.dat")
        try await store.writeChunk(id: "dl-limit", dataBase64: Data(repeating: 0x41, count: 16).base64EncodedString())
        await #expect(throws: MobileDownloadError.chunkTooLarge(maxBytes: 16)) {
            try await store.writeChunk(id: "dl-limit", dataBase64: Data(repeating: 0x42, count: 17).base64EncodedString())
        }
        await #expect(throws: MobileDownloadError.invalidBase64) {
            try await store.writeChunk(id: "dl-limit", dataBase64: "not valid base64!!!")
        }

        // Concurrent active downloads cap (limit = 2).
        try await store.begin(id: "dl-limit-2", fileName: "b.dat")
        await #expect(throws: MobileDownloadError.tooManyActiveDownloads(limit: 2)) {
            try await store.begin(id: "dl-limit-3", fileName: "c.dat")
        }

        // Abort closes handle, deletes disk dir, frees active slot, and is idempotent.
        try await store.abort(id: "dl-limit")
        try await store.abort(id: "dl-limit")
        #expect(!FileManager.default.fileExists(atPath: tempRoot.appendingPathComponent("dl-limit").path))
        await #expect(throws: MobileDownloadError.notFound) {
            try await store.writeChunk(id: "dl-limit", dataBase64: Data("x".utf8).base64EncodedString())
        }
        try await store.abort(id: "dl-limit-2")
        #expect(await store.activeCount == 0)

        // LRU eviction (maxCompletedEntries = 3): dl-1 already completed.
        try await store.begin(id: "dl-2", fileName: "2.txt")
        let completed2 = try await store.finish(id: "dl-2")
        try await store.begin(id: "dl-3", fileName: "3.txt")
        let completed3 = try await store.finish(id: "dl-3")
        // Touch dl-1 so dl-2 becomes the least-recently-used entry.
        _ = try await store.resolveCompletedFileURL(id: "dl-1")
        #expect(await store.completedIdsInLRUOrder == ["dl-2", "dl-3", "dl-1"])

        try await store.begin(id: "dl-4", fileName: "4.txt")
        let completed4 = try await store.finish(id: "dl-4")
        #expect(await store.completedIdsInLRUOrder == ["dl-3", "dl-1", "dl-4"])
        #expect(!FileManager.default.fileExists(atPath: completed2.fileURL.deletingLastPathComponent().path))
        #expect(FileManager.default.fileExists(atPath: completed1.fileURL.path))
        #expect(FileManager.default.fileExists(atPath: completed3.fileURL.path))
        #expect(FileManager.default.fileExists(atPath: completed4.fileURL.path))

        // External temp file removal surfaces `.fileMissing` and prunes stale cache entry.
        try FileManager.default.removeItem(at: completed3.fileURL)
        await #expect(throws: MobileDownloadError.fileMissing) {
            _ = try await store.resolveCompletedFileURL(id: "dl-3")
        }
        #expect(await store.completedCount == 2)
    }

    @Test func removeCompletedDropsRecordAndDeletesDirectoryWithoutTouchingOthers() async throws {
        let tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("codexhost-remove-completed-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempRoot) }

        let store = MobileDownloadStore(baseDirectory: tempRoot)
        try await store.begin(id: "dl-keep", fileName: "keep.txt")
        let kept = try await store.finish(id: "dl-keep")
        try await store.begin(id: "dl-cancelled", fileName: "orphan.txt")
        let cancelled = try await store.finish(id: "dl-cancelled")
        try await store.begin(id: "dl-active", fileName: "active.txt")

        await store.removeCompleted(id: "dl-cancelled")
        // Idempotent on already-removed, invalid, and active ids.
        await store.removeCompleted(id: "dl-cancelled")
        await store.removeCompleted(id: "../bad")
        await store.removeCompleted(id: "dl-active")

        #expect(await store.completedCount == 1)
        #expect(await store.completedIdsInLRUOrder == ["dl-keep"])
        #expect(await store.activeCount == 1)
        #expect(!FileManager.default.fileExists(atPath: cancelled.fileURL.deletingLastPathComponent().path))
        #expect(FileManager.default.fileExists(atPath: kept.fileURL.path))
        await #expect(throws: MobileDownloadError.notFound) {
            _ = try await store.resolveCompletedFileURL(id: "dl-cancelled")
        }

        try await store.abort(id: "dl-active")
    }

    @Test func startupCleanupRemovesUnifiedAndLegacyDirectoriesOnly() throws {
        let fakeTmp = FileManager.default.temporaryDirectory
            .appendingPathComponent("codexhost-cleanup-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: fakeTmp) }

        let fm = FileManager.default
        let unified = fakeTmp.appendingPathComponent(MobileDownloadStore.directoryName, isDirectory: true)
        let legacy = fakeTmp.appendingPathComponent("codexhost-downloads-old-uuid", isDirectory: true)
        let unrelated = fakeTmp.appendingPathComponent("other-app-file.txt", isDirectory: false)

        try fm.createDirectory(at: unified, withIntermediateDirectories: true)
        try fm.createDirectory(at: legacy, withIntermediateDirectories: true)
        try Data("keep".utf8).write(to: unrelated)

        MobileDownloadStore.cleanupTemporaryDownloads(in: fakeTmp)

        #expect(!fm.fileExists(atPath: unified.path))
        #expect(!fm.fileExists(atPath: legacy.path))
        #expect(fm.fileExists(atPath: unrelated.path))
    }

    @Test func documentStartScriptInjectsFrozenMobileDownloadsBridgeContract() {
        let origin = Origin.parse("https://desktop.example:4400")!
        let script = NativeBridgeScript.makeDocumentStartScript(
            initialHostName: "Work Mac",
            allowedOrigins: [origin]
        )

        #expect(script.contains("__codexhostMobileDownloads"))
        #expect(script.contains(NativeBridgeScript.downloadsMessageHandlerName))

        // Main frame exposes frozen read-only bridge matching the v1 contract.
        let context = JSContext()!
        context.evaluateScript("""
        var window = this;
        window.top = window;
        window.location = { href: "https://desktop.example:4400/" };
        window.setTimeout = function () { return 0; };
        window.clearTimeout = function () {};
        var document = { readyState: "complete", documentElement: null, body: null, head: null };
        var postedPayloads = [];
        window.webkit = {
          messageHandlers: {
            codexhostHostSwitcher: { postMessage: function () {} },
            codexhostNotifications: { postMessage: function () {} },
            codexhostDownloads: {
              postMessage: function (payload) {
                postedPayloads.push(JSON.parse(JSON.stringify(payload)));
                if (payload.action === "finish") {
                  return Promise.resolve({ destination: "share_sheet", canOpen: true });
                }
                if (payload.action === "open" && payload.id === "missing") {
                  return Promise.reject(new Error("Downloaded file is no longer available"));
                }
                return Promise.resolve(undefined);
              }
            }
          }
        };
        """)
        context.evaluateScript(script)
        #expect(context.exception == nil)

        let descriptor = context.evaluateScript("""
        (function () {
          var desc = Object.getOwnPropertyDescriptor(window, "__codexhostMobileDownloads");
          var b = window.__codexhostMobileDownloads;
          return {
            exists: !!b,
            version: b && b.version,
            platform: b && b.platform,
            frozen: Object.isFrozen(b),
            writable: desc && desc.writable,
            configurable: desc && desc.configurable,
            enumerable: desc && desc.enumerable
          };
        })()
        """)?.toDictionary()

        #expect(descriptor?["exists"] as? Bool == true)
        #expect(descriptor?["version"] as? Int == 1)
        #expect(descriptor?["platform"] as? String == "ios")
        #expect(descriptor?["frozen"] as? Bool == true)
        #expect(descriptor?["writable"] as? Bool == false)
        #expect(descriptor?["configurable"] as? Bool == false)
        #expect(descriptor?["enumerable"] as? Bool == true)

        context.evaluateScript("""
        var state = {
          beginDone: false,
          chunkDone: false,
          finishRes: null,
          openDone: false,
          openErr: "",
          abortDone: false,
          invalidTypeErr: false
        };
        window.__codexhostMobileDownloads.begin({
          id: "dl-1",
          fileName: "archive.zip",
          mimeType: "application/zip",
          totalBytes: 1024
        }).then(function (v) { state.beginDone = (v === undefined); });
        window.__codexhostMobileDownloads.writeChunk({
          id: "dl-1",
          dataBase64: "QUJD"
        }).then(function (v) { state.chunkDone = (v === undefined); });
        window.__codexhostMobileDownloads.finish({ id: "dl-1" }).then(function (res) {
          state.finishRes = res;
        });
        window.__codexhostMobileDownloads.open({ id: "dl-1" }).then(function (v) {
          state.openDone = (v === undefined);
        });
        window.__codexhostMobileDownloads.open({ id: "missing" }).catch(function (err) {
          state.openErr = err && err.message;
        });
        window.__codexhostMobileDownloads.abort({ id: "dl-2" }).then(function (v) {
          state.abortDone = (v === undefined);
        });
        window.__codexhostMobileDownloads.begin({ id: "", fileName: "bad.txt" }).catch(function (err) {
          state.invalidTypeErr = err instanceof TypeError;
        });
        """)
        #expect(context.exception == nil)

        let payloads = context.evaluateScript("postedPayloads")?.toArray() as? [[String: Any]] ?? []
        #expect(payloads.count == 6)
        #expect(payloads[0]["action"] as? String == "begin")
        #expect(payloads[0]["id"] as? String == "dl-1")
        #expect(payloads[0]["fileName"] as? String == "archive.zip")
        #expect(payloads[0]["mimeType"] as? String == "application/zip")
        #expect(payloads[0]["totalBytes"] as? Int == 1024)
        #expect(payloads[1]["action"] as? String == "writeChunk")
        #expect(payloads[1]["dataBase64"] as? String == "QUJD")
        #expect(payloads[2]["action"] as? String == "finish")
        #expect(payloads[3]["action"] as? String == "open")
        #expect(payloads[4]["action"] as? String == "open")
        #expect(payloads[5]["action"] as? String == "abort")

        let state = context.evaluateScript("state")?.toDictionary()
        #expect(state?["beginDone"] as? Bool == true)
        #expect(state?["chunkDone"] as? Bool == true)
        let finishRes = state?["finishRes"] as? [String: Any]
        #expect(finishRes?["destination"] as? String == "share_sheet")
        #expect(finishRes?["canOpen"] as? Bool == true)
        #expect(state?["openDone"] as? Bool == true)
        #expect(state?["openErr"] as? String == "Downloaded file is no longer available")
        #expect(state?["abortDone"] as? Bool == true)
        #expect(state?["invalidTypeErr"] as? Bool == true)

        // Subframe must NOT receive the bridge.
        let subframeContext = JSContext()!
        subframeContext.evaluateScript("""
        var window = this;
        window.top = {};
        window.location = { href: "https://desktop.example:4400/embed" };
        var document = { readyState: "complete" };
        """)
        subframeContext.evaluateScript(script)
        #expect(subframeContext.exception == nil)
        #expect(subframeContext.evaluateScript("typeof window.__codexhostMobileDownloads")?.toString() == "undefined")
    }
}
