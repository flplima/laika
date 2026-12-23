import Foundation
import AVFoundation
#if canImport(UIKit)
import UIKit
#endif

/// The composer's voice messages for the JS runtime (`NativeModules.Recorder`,
/// driven by `src/platform/ios.voice-recorder.ts`). Shared by the iOS and the
/// macOS app.
///
/// `AVAudioRecorder` records the microphone to an m4a (AAC, mono, 22 kHz) in
/// the temporary directory, one file per recording id. The file stays until
/// JS sends it (`upload`, signed like native `fetch`) and then discards it,
/// or drops it (`cancel`). Audio never crosses into JavaScript; the level
/// (`level`) is read by the recording waveform in SwiftUI.
///
/// Every entry point runs on the main thread, as the JS context does.
final class RecorderManager: NSObject {
    static let shared = RecorderManager()

    private var recorder: AVAudioRecorder?
    private var recordingId: String?
    /// The id being started; a stop or cancel before the microphone opens clears it.
    private var startingId: String?
    private var startedAt: Date?
    private var kept: [String: URL] = [:]

    private func fileURL(_ id: String) -> URL {
        let safe = id.filter { $0.isLetter || $0.isNumber || $0 == "-" }
        return FileManager.default.temporaryDirectory
            .appendingPathComponent("laika-voice-\(safe).m4a")
    }

    /// 0..1, how loud the microphone is now (0 when not recording).
    func level() -> Double {
        guard let recorder, recorder.isRecording else { return 0 }
        recorder.updateMeters()
        let db = Double(recorder.averagePower(forChannel: 0))
        // -50 dB and below is silence; speech sits around -30..-10.
        return max(0, min(1, (db + 50) / 40))
    }

    var isRecording: Bool { recorder?.isRecording == true }

    func start(_ id: String, _ done: @escaping (String?) -> Void) {
        let finish: (String?) -> Void = { problem in
            DispatchQueue.main.async { done(problem) }
        }
        startingId = id
        Self.askForMicrophone { [weak self] problem in
            DispatchQueue.main.async {
                guard let self else { return }
                if let problem { self.startingId = nil; return finish(problem) }
                // Let go before the microphone opened: nothing to record.
                guard self.startingId == id else { return finish(nil) }
                self.startingId = nil
                do {
                    try self.begin(id)
                    #if os(iOS)
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    #endif
                    finish(nil)
                } catch {
                    LogStore.shared.log("VOICE", "record failed: \(error.localizedDescription)")
                    self.end()
                    finish(Self.message(for: error))
                }
            }
        }
    }

    private enum RecordProblem: Error { case noMicrophone, refused }

    private static func message(for error: Error) -> String {
        if case RecordProblem.noMicrophone = error { return "No microphone was found." }
        return "The microphone could not be used: \(error.localizedDescription)"
    }

    private static func askForMicrophone(_ then: @escaping (String?) -> Void) {
        #if os(iOS)
        let denied = "Microphone access is off for Laika. Turn it on in Settings › Privacy & Security › Microphone, then hold the microphone again."
        let session = AVAudioSession.sharedInstance()
        switch session.recordPermission {
        case .granted: then(nil)
        case .denied: then(denied)
        default: session.requestRecordPermission { granted in then(granted ? nil : denied) }
        }
        #else
        let denied = "Microphone access is off for Laika. Turn it on in System Settings › Privacy & Security › Microphone, then hold the microphone again."
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: then(nil)
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .audio) { granted in then(granted ? nil : denied) }
        default: then(denied)
        }
        #endif
    }

    private func begin(_ id: String) throws {
        #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetooth])
        try session.setActive(true)
        guard session.isInputAvailable else { throw RecordProblem.noMicrophone }
        #else
        guard AVCaptureDevice.default(for: .audio) != nil else { throw RecordProblem.noMicrophone }
        #endif
        let url = fileURL(id)
        try? FileManager.default.removeItem(at: url)
        let settings: [String: Any] = [
            AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
            AVSampleRateKey: 22050,
            AVNumberOfChannelsKey: 1,
            AVEncoderAudioQualityKey: AVAudioQuality.medium.rawValue,
        ]
        let recorder = try AVAudioRecorder(url: url, settings: settings)
        recorder.isMeteringEnabled = true
        guard recorder.record() else { throw RecordProblem.refused }
        self.recorder = recorder
        recordingId = id
        startedAt = Date()
    }

    /// Stop; `done` gets `{"durationMs":…,"mimeType":"audio/mp4"}`, or nil.
    func stop(_ id: String, _ done: @escaping (String?) -> Void) {
        if startingId == id { startingId = nil }
        guard recordingId == id, let recorder else { return done(nil) }
        let durationMs = Int((Date().timeIntervalSince(startedAt ?? Date())) * 1000)
        recorder.stop()
        kept[id] = recorder.url
        end()
        done("{\"durationMs\":\(durationMs),\"mimeType\":\"audio/mp4\"}")
    }

    func cancel(_ id: String) {
        if startingId == id { startingId = nil }
        if recordingId == id {
            recorder?.stop()
            recorder?.deleteRecording()
            end()
        }
        discard(id)
    }

    func discard(_ id: String) {
        let url = kept.removeValue(forKey: id) ?? fileURL(id)
        try? FileManager.default.removeItem(at: url)
    }

    private func end() {
        recorder = nil
        recordingId = nil
        startedAt = nil
        #if os(iOS)
        // Give the audio back, unless a call holds it.
        if !CallManager.shared.isAudioRunning {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
        #endif
    }

    /// POST the kept file to `url`; `done(status, body)`, status 0 when it never went out.
    func upload(_ id: String, _ urlString: String, _ done: @escaping (Int, String) -> Void) {
        let finish: (Int, String) -> Void = { status, body in
            DispatchQueue.main.async { done(status, body) }
        }
        guard let file = kept[id], let data = try? Data(contentsOf: file) else {
            return finish(0, "the recording is gone")
        }
        guard let url = URL(string: urlString) else { return finish(0, "bad address") }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("audio/mp4", forHTTPHeaderField: "Content-Type")
        req.timeoutInterval = 120
        Signer.sign(&req)
        URLSession.shared.uploadTask(with: req, from: data) { body, response, error in
            if let error { return finish(0, error.localizedDescription) }
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            finish(code, body.flatMap { String(data: $0, encoding: .utf8) } ?? "")
        }.resume()
    }
}
