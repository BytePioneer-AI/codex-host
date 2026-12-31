import AVFoundation
import Foundation

@MainActor
final class NativeVoiceRecorder: NSObject, AVAudioRecorderDelegate {
    enum AudioFormat: String, Sendable {
        case native
        case wav

        var fileExtension: String {
            switch self {
            case .native: return "m4a"
            case .wav: return "wav"
            }
        }

        var mimeType: String {
            switch self {
            case .native: return "audio/mp4"
            case .wav: return "audio/wav"
            }
        }
    }

    enum RecorderError: Error, Sendable, Equatable {
        case permissionDenied
        case noMicrophone
        case busy
        case notRecording
        case interrupted
        case audioEmpty
        case tooLarge
        case recordFailed(String?)

        var code: String {
            switch self {
            case .permissionDenied: return "permission_denied"
            case .noMicrophone: return "no_microphone"
            case .busy: return "busy"
            case .notRecording: return "not_recording"
            case .interrupted: return "interrupted"
            case .audioEmpty: return "audio_empty"
            case .tooLarge: return "too_large"
            case .recordFailed: return "record_failed"
            }
        }

        var message: String? {
            switch self {
            case .permissionDenied:
                return "Microphone permission denied"
            case .noMicrophone:
                return "No microphone input available"
            case .busy:
                return "Voice recorder is already active"
            case .notRecording:
                return "Voice recorder is not recording"
            case .interrupted:
                return "Recording was interrupted"
            case .audioEmpty:
                return "Recorded audio is empty"
            case .tooLarge:
                return "Recorded audio exceeds maximum size"
            case .recordFailed(let detail):
                return detail ?? "Failed to record audio"
            }
        }
    }

    private enum State {
        case idle
        case requestingPermission
        case recording
        case finished
    }

    /// Thread-safe box for active recording resources so `deinit` and `cancelImmediatelyFromDeinit`
    /// can release the audio session, timer, observer, and temporary file under Swift 6 concurrency.
    private final class ResourceBox: @unchecked Sendable {
        private let lock = NSLock()
        private var recorder: AVAudioRecorder?
        private var fileURL: URL?
        private var meteringTimer: Timer?
        private var interruptionObserver: NSObjectProtocol?
        private var audioSessionActivated = false

        var activeRecorder: AVAudioRecorder? {
            lock.withLock { recorder }
        }

        func markSessionActivated() {
            lock.withLock {
                audioSessionActivated = true
            }
        }

        func install(
            recorder: AVAudioRecorder,
            fileURL: URL,
            meteringTimer: Timer,
            interruptionObserver: NSObjectProtocol
        ) {
            lock.withLock {
                self.recorder = recorder
                self.fileURL = fileURL
                self.meteringTimer = meteringTimer
                self.interruptionObserver = interruptionObserver
            }
        }

        func setFileURL(_ url: URL) {
            lock.withLock {
                self.fileURL = url
            }
        }

        func stopMeteringTimer() {
            let timer: Timer? = lock.withLock {
                let existing = meteringTimer
                meteringTimer = nil
                return existing
            }
            invalidateTimer(timer)
        }

        @discardableResult
        func stopRecordingAndReturnFileURL(keepFileForLater: Bool = false) -> URL? {
            let snapshot = lock.withLock { () -> (AVAudioRecorder?, URL?, Timer?, NSObjectProtocol?, Bool) in
                let rec = recorder
                let url = fileURL
                let timer = meteringTimer
                let observer = interruptionObserver
                let activated = audioSessionActivated
                recorder = nil
                if !keepFileForLater { fileURL = nil }
                meteringTimer = nil
                interruptionObserver = nil
                audioSessionActivated = false
                return (rec, url, timer, observer, activated)
            }

            invalidateTimer(snapshot.2)
            if let observer = snapshot.3 {
                NotificationCenter.default.removeObserver(observer)
            }
            if let rec = snapshot.0 {
                rec.delegate = nil
                if rec.isRecording {
                    rec.stop()
                }
            }
            if snapshot.4 {
                try? AVAudioSession.sharedInstance().setActive(
                    false,
                    options: [.notifyOthersOnDeactivation]
                )
            }
            return snapshot.1
        }

        func tearDown(deleteFile: Bool) {
            let url = stopRecordingAndReturnFileURL()
            if deleteFile, let url {
                try? FileManager.default.removeItem(at: url)
            }
        }

        private struct TimerRef: @unchecked Sendable {
            let timer: Timer
        }

        private func invalidateTimer(_ timer: Timer?) {
            guard let timer else { return }
            if Thread.isMainThread {
                timer.invalidate()
            } else {
                let ref = TimerRef(timer: timer)
                DispatchQueue.main.async {
                    ref.timer.invalidate()
                }
            }
        }
    }

    private static let maxDurationSeconds: TimeInterval = 305
    private static let maxAudioBytes: Int = 20 * 1024 * 1024
    private static let meteringIntervalSeconds: TimeInterval = 0.06

    var onLevel: ((Double) -> Void)?
    var onError: ((String, String?) -> Void)?

    private var state: State = .idle
    private var generation: UInt64 = 0
    private var currentFormat: AudioFormat = .native
    private let resources = ResourceBox()

    deinit {
        resources.tearDown(deleteFile: true)
    }

    func start(format: AudioFormat) async -> Result<Void, RecorderError> {
        guard state == .idle else {
            return .failure(.busy)
        }

        let startGeneration = generation
        switch AVAudioApplication.shared.recordPermission {
        case .denied:
            return .failure(.permissionDenied)
        case .undetermined:
            state = .requestingPermission
            let granted = await AVAudioApplication.requestRecordPermission()
            guard generation == startGeneration, state == .requestingPermission else {
                return .failure(.interrupted)
            }
            guard granted else {
                state = .idle
                return .failure(.permissionDenied)
            }
        case .granted:
            break
        @unknown default:
            return .failure(.permissionDenied)
        }

        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(
                .playAndRecord,
                mode: .default,
                options: Self.audioSessionCategoryOptions()
            )
            try session.setActive(true)
            resources.markSessionActivated()
        } catch {
            state = .idle
            resources.tearDown(deleteFile: true)
            return .failure(.recordFailed(error.localizedDescription))
        }

        #if !targetEnvironment(simulator)
        if session.availableInputs?.isEmpty == true || !session.isInputAvailable {
            state = .idle
            resources.tearDown(deleteFile: true)
            return .failure(.noMicrophone)
        }
        #endif

        let fileURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("codexhost-voice-\(UUID().uuidString).\(format.fileExtension)")
        resources.setFileURL(fileURL)

        let settings = Self.recordingSettings(for: format)
        let recorder: AVAudioRecorder
        do {
            recorder = try AVAudioRecorder(url: fileURL, settings: settings)
        } catch {
            state = .idle
            resources.tearDown(deleteFile: true)
            if !session.isInputAvailable || session.availableInputs?.isEmpty == true {
                return .failure(.noMicrophone)
            }
            return .failure(.recordFailed(error.localizedDescription))
        }

        recorder.isMeteringEnabled = true
        recorder.delegate = self

        guard recorder.prepareToRecord(), recorder.record(forDuration: Self.maxDurationSeconds) else {
            recorder.delegate = nil
            state = .idle
            resources.tearDown(deleteFile: true)
            if !session.isInputAvailable || session.availableInputs?.isEmpty == true {
                return .failure(.noMicrophone)
            }
            return .failure(.recordFailed("Failed to start audio recording"))
        }

        let observer = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: session,
            queue: .main
        ) { [weak self] notification in
            let rawType = (notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? NSNumber)?.uintValue
            guard rawType == AVAudioSession.InterruptionType.began.rawValue else { return }
            Task { @MainActor [weak self] in
                self?.handleAudioSessionInterrupted()
            }
        }

        let timer = Timer(timeInterval: Self.meteringIntervalSeconds, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.sampleMeteringLevel()
            }
        }
        RunLoop.main.add(timer, forMode: .common)

        resources.install(
            recorder: recorder,
            fileURL: fileURL,
            meteringTimer: timer,
            interruptionObserver: observer
        )
        currentFormat = format
        state = .recording
        return .success(())
    }

    /// Background audio belongs to WebKit's live call. Keep an unfinished dictation
    /// available for the existing stop/cancel actions without recording off screen.
    func finishForBackground() -> Int? {
        switch state {
        case .idle, .finished:
            return nil
        case .requestingPermission:
            cancelImmediately()
            return nil
        case .recording:
            let seconds = Int(resources.activeRecorder?.currentTime ?? 0)
            state = .finished
            resources.stopRecordingAndReturnFileURL(keepFileForLater: true)
            return seconds
        }
    }

    func stop() -> Result<(audioBase64: String, mimeType: String), RecorderError> {
        guard state == .recording || state == .finished else {
            return .failure(.notRecording)
        }

        let format = currentFormat
        generation &+= 1
        state = .idle

        guard let fileURL = resources.stopRecordingAndReturnFileURL() else {
            return .failure(.notRecording)
        }
        defer {
            try? FileManager.default.removeItem(at: fileURL)
        }

        if let attributes = try? FileManager.default.attributesOfItem(atPath: fileURL.path),
           let fileSize = (attributes[.size] as? NSNumber)?.intValue,
           fileSize > Self.maxAudioBytes {
            return .failure(.tooLarge)
        }

        do {
            let data = try Data(contentsOf: fileURL)
            if data.isEmpty {
                return .failure(.audioEmpty)
            }
            if data.count > Self.maxAudioBytes {
                return .failure(.tooLarge)
            }
            return .success((audioBase64: data.base64EncodedString(), mimeType: format.mimeType))
        } catch {
            return .failure(.recordFailed(error.localizedDescription))
        }
    }

    func cancelImmediately() {
        generation &+= 1
        state = .idle
        resources.tearDown(deleteFile: true)
    }

    nonisolated func cancelImmediatelyFromDeinit() {
        resources.tearDown(deleteFile: true)
    }

    // MARK: - AVAudioRecorderDelegate

    nonisolated func audioRecorderEncodeErrorDidOccur(_ recorder: AVAudioRecorder, error: (any Error)?) {
        let message = error?.localizedDescription
        Task { @MainActor [weak self] in
            self?.handleEncodeError(message: message)
        }
    }

    nonisolated func audioRecorderDidFinishRecording(_ recorder: AVAudioRecorder, successfully flag: Bool) {
        Task { @MainActor [weak self] in
            self?.handleDidFinishRecording(successfully: flag)
        }
    }

    // MARK: - Private Helpers

    private func sampleMeteringLevel() {
        guard state == .recording, let recorder = resources.activeRecorder, recorder.isRecording else {
            return
        }
        recorder.updateMeters()
        let db = recorder.averagePower(forChannel: 0)
        let normalized = db.isFinite ? max(0.0, min(1.0, Double((db + 55.0) / 50.0))) : 0.0
        onLevel?(normalized)
    }

    private func handleAudioSessionInterrupted() {
        guard state == .recording else { return }
        generation &+= 1
        state = .idle
        resources.tearDown(deleteFile: true)
        onError?(RecorderError.interrupted.code, RecorderError.interrupted.message)
    }

    private func handleEncodeError(message: String?) {
        guard state == .recording else { return }
        generation &+= 1
        state = .idle
        resources.tearDown(deleteFile: true)
        let error = RecorderError.recordFailed(message)
        onError?(error.code, error.message)
    }

    private func handleDidFinishRecording(successfully flag: Bool) {
        guard state == .recording else { return }
        if flag {
            resources.stopMeteringTimer()
            onLevel?(0.0)
            return
        }
        generation &+= 1
        state = .idle
        resources.tearDown(deleteFile: true)
        let error = RecorderError.recordFailed("Recording ended unexpectedly")
        onError?(error.code, error.message)
    }

    private static func audioSessionCategoryOptions() -> AVAudioSession.CategoryOptions {
        #if compiler(>=6.2)
        return [.defaultToSpeaker, .allowBluetoothHFP]
        #else
        return [.defaultToSpeaker, .allowBluetooth]
        #endif
    }

    private static func recordingSettings(for format: AudioFormat) -> [String: Any] {
        switch format {
        case .native:
            return [
                AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
                AVSampleRateKey: 16_000,
                AVNumberOfChannelsKey: 1,
                AVEncoderBitRateKey: 32_000,
                AVEncoderAudioQualityKey: AVAudioQuality.medium.rawValue,
            ]
        case .wav:
            return [
                AVFormatIDKey: Int(kAudioFormatLinearPCM),
                AVSampleRateKey: 16_000,
                AVNumberOfChannelsKey: 1,
                AVLinearPCMBitDepthKey: 16,
                AVLinearPCMIsBigEndianKey: false,
                AVLinearPCMIsFloatKey: false,
            ]
        }
    }
}
