import Foundation
import AVFoundation
import Network
#if canImport(UIKit)
import UIKit
#endif

/// Live voice calls for the JS runtime (`NativeModules.Call`, driven by
/// `src/platform/ios.call-audio.ts`). Shared by the iOS and the macOS app.
///
/// It owns the call's WebSockets, the microphone and the speaker, as
/// `packages/shared/call.ts` describes them: PCM16 mono, 16 kHz up and
/// 24 kHz down, as binary frames. Audio never crosses into JavaScript. JS gets
/// the text frames and socket events, and says what to do: open, send text,
/// close, start or stop the microphone, send audio or not, play or not, flush.
///
/// - The newest socket is the call's: microphone audio goes up it while
///   sending is on, and only its audio plays.
/// - `AVAudioEngine` with voice processing on, so the model does not hear
///   itself through the speaker. Sample rates are converted both ways: an
///   `AVAudioConverter` up, the engine's mixer down.
/// - The sockets live on their own `URLSession`, so `SSEModule` closing its
///   streams when the app goes to the background never touches a call; the
///   `audio` background mode keeps the call going with the screen locked.
///
/// Every entry point runs on the main thread, as the JS context does; the
/// microphone tap runs on the audio thread and reads only what `lock` guards.
final class CallManager: NSObject, URLSessionWebSocketDelegate {
    static let shared = CallManager()

    /// `(socketId, kind, payload)` to JS: `open`, `text`, `close` per socket;
    /// `audio-failed`, `network-back` and `playback` (`on` when Laika's audio
    /// starts, `off` when nothing is left to play) with an empty socket id.
    var jsEventHandler: ((String, String, String) -> Void)?

    private var urlSession: URLSession!
    private var sockets: [String: URLSessionWebSocketTask] = [:]
    private var socketIds: [Int: String] = [:]
    private var closed = Set<String>()
    private var playing = true

    // Read by the microphone tap, on the audio thread.
    private let lock = NSLock()
    private var newest: (id: String, task: URLSessionWebSocketTask, open: Bool)?
    private var sending = false
    private var converter: AVAudioConverter?
    private var converterRate: Double = 0
    /// The last microphone buffer's level, and when it came (uptime, seconds).
    private var micLevel: Double = 0
    private var micLevelAt: TimeInterval = 0

    private var engine: AVAudioEngine?
    /// A call has the audio engine running (the recorder leaves the session alone then).
    var isAudioRunning: Bool { engine?.isRunning == true }
    private var player: AVAudioPlayerNode?
    private var microphoneOn = false
    private let playFormat = AVAudioFormat(
        commonFormat: .pcmFormatFloat32, sampleRate: 24_000, channels: 1, interleaved: false)!
    private let sendFormat = AVAudioFormat(
        commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true)!
    /// Buffers scheduled and not played yet; `generation` drops the ones a
    /// flush threw away.
    private var queued = 0
    private var generation = 0
    private var idleWaiters: [() -> Void] = []
    /// The level of each buffer scheduled and not played yet, oldest first:
    /// the first is what plays now. Main thread.
    private var queuedLevels: [Double] = []

    private var observers: [NSObjectProtocol] = []
    private var engineObserver: NSObjectProtocol?
    private var pathMonitor: NWPathMonitor?
    private var networkWasUp = true

    override init() {
        super.init()
        let cfg = URLSessionConfiguration.default
        cfg.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        urlSession = URLSession(configuration: cfg, delegate: self, delegateQueue: .main)
    }

    private func emit(_ socketId: String, _ kind: String, _ payload: String = "") {
        if Thread.isMainThread {
            jsEventHandler?(socketId, kind, payload)
        } else {
            DispatchQueue.main.async { self.jsEventHandler?(socketId, kind, payload) }
        }
    }

    // MARK: Sockets

    func open(_ socketId: String, _ urlString: String) {
        guard let url = URL(string: urlString) else {
            emit(socketId, "close")
            return
        }
        LogStore.shared.log("CALL", "open \(socketId)")
        var req = URLRequest(url: url)
        // Signed for the auth proxy the way native `fetch` is (see Signer).
        Signer.sign(&req)
        let task = urlSession.webSocketTask(with: req)
        sockets[socketId] = task
        socketIds[task.taskIdentifier] = socketId
        lock.lock(); newest = (socketId, task, false); lock.unlock()
        startWatchingNetwork()
        task.resume()
        receive(socketId, task)
    }

    func send(_ socketId: String, _ text: String) {
        sockets[socketId]?.send(.string(text)) { _ in }
    }

    /// Closed from JS: it has already let go, so no `close` goes back.
    func close(_ socketId: String) {
        guard let task = sockets[socketId] else { return }
        closed.insert(socketId)
        forget(socketId, task)
        task.cancel(with: .normalClosure, reason: nil)
    }

    private func forget(_ socketId: String, _ task: URLSessionWebSocketTask) {
        sockets[socketId] = nil
        socketIds[task.taskIdentifier] = nil
        lock.lock()
        if newest?.id == socketId { newest = nil }
        lock.unlock()
    }

    private func finish(_ socketId: String) {
        guard !closed.contains(socketId) else { return }
        closed.insert(socketId)
        if let task = sockets[socketId] { forget(socketId, task) }
        LogStore.shared.log("CALL", "closed \(socketId)")
        emit(socketId, "close")
    }

    private func receive(_ socketId: String, _ task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            DispatchQueue.main.async {
                guard let self, !self.closed.contains(socketId) else { return }
                switch result {
                case .failure:
                    self.finish(socketId)
                case .success(.string(let text)):
                    self.emit(socketId, "text", text)
                    self.receive(socketId, task)
                case .success(.data(let data)):
                    self.play(data, from: socketId)
                    self.receive(socketId, task)
                case .success:
                    self.receive(socketId, task)
                }
            }
        }
    }

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didOpenWithProtocol protocol: String?
    ) {
        guard let socketId = socketIds[webSocketTask.taskIdentifier] else { return }
        lock.lock()
        if newest?.id == socketId { newest?.open = true }
        lock.unlock()
        emit(socketId, "open")
    }

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
        reason: Data?
    ) {
        if let socketId = socketIds[webSocketTask.taskIdentifier] { finish(socketId) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let socketId = socketIds[task.taskIdentifier] { finish(socketId) }
    }

    /// The network came back after being gone: a dropped call can try again now.
    private func startWatchingNetwork() {
        guard pathMonitor == nil else { return }
        let monitor = NWPathMonitor()
        networkWasUp = true
        monitor.pathUpdateHandler = { [weak self] path in
            DispatchQueue.main.async {
                guard let self else { return }
                let up = path.status == .satisfied
                if up && !self.networkWasUp { self.emit("", "network-back") }
                self.networkWasUp = up
            }
        }
        monitor.start(queue: .main)
        pathMonitor = monitor
    }

    // MARK: Audio

    func startAudio(_ done: @escaping (String?) -> Void) {
        let finish: (String?) -> Void = { problem in
            DispatchQueue.main.async { done(problem) }
        }
        Self.askForMicrophone { [weak self] problem in
            DispatchQueue.main.async {
                guard let self else { return }
                if let problem { return finish(problem) }
                do {
                    try self.startEngine()
                    finish(nil)
                } catch {
                    LogStore.shared.log("CALL", "audio failed: \(error.localizedDescription)")
                    self.stopEngine()
                    finish(Self.message(for: error))
                }
            }
        }
    }

    private enum AudioProblem: Error {
        case noMicrophone
    }

    private static func message(for error: Error) -> String {
        if case AudioProblem.noMicrophone = error { return "No microphone was found." }
        return "The microphone could not be used: \(error.localizedDescription)"
    }

    /// `nil` once the microphone may be used; otherwise what to tell the user.
    private static func askForMicrophone(_ then: @escaping (String?) -> Void) {
        #if os(iOS)
        let denied = "Microphone access is off for Laika. Turn it on in Settings › Privacy & Security › Microphone, then try again."
        let session = AVAudioSession.sharedInstance()
        switch session.recordPermission {
        case .granted: then(nil)
        case .denied: then(denied)
        default: session.requestRecordPermission { granted in then(granted ? nil : denied) }
        }
        #else
        let denied = "Microphone access is off for Laika. Turn it on in System Settings › Privacy & Security › Microphone, then try again."
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: then(nil)
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .audio) { granted in then(granted ? nil : denied) }
        default: then(denied)
        }
        #endif
    }

    private func startEngine() throws {
        #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(
            .playAndRecord, mode: .voiceChat,
            options: [.defaultToSpeaker, .allowBluetooth])
        try session.setActive(true)
        guard session.isInputAvailable else { throw AudioProblem.noMicrophone }
        Task { @MainActor in UIApplication.shared.isIdleTimerDisabled = true }
        observe(AVAudioSession.interruptionNotification) { [weak self] note in
            self?.onInterruption(note)
        }
        observe(AVAudioSession.routeChangeNotification) { note in
            let reason = (note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt) ?? 0
            LogStore.shared.log("CALL", "audio route changed (\(reason))")
        }
        #endif

        do {
            try buildEngine(voiceProcessing: true)
        } catch {
            // Better a call that may echo than no call.
            LogStore.shared.log("CALL", "voice processing failed (\(error.localizedDescription)): without it")
            teardownEngine()
            try buildEngine(voiceProcessing: false)
        }
    }

    private func buildEngine(voiceProcessing: Bool) throws {
        let engine = AVAudioEngine()
        let player = AVAudioPlayerNode()
        engine.attach(player)
        // The mixer must reach the output before voice processing is turned
        // on, or the output unit fails to initialize (-10875 on macOS).
        engine.connect(player, to: engine.mainMixerNode, format: playFormat)
        self.engine = engine
        self.player = player
        if voiceProcessing {
            // Echo cancellation: the model must not hear itself.
            try engine.inputNode.setVoiceProcessingEnabled(true)
        }
        try wireAndStart()
        engineObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main
        ) { [weak self] _ in
            self?.restartEngine()
        }
    }

    private func teardownEngine() {
        if let engineObserver { NotificationCenter.default.removeObserver(engineObserver) }
        engineObserver = nil
        engine?.inputNode.removeTap(onBus: 0)
        player?.stop()
        engine?.stop()
        engine = nil
        player = nil
        microphoneOn = false
    }

    /// Connects the player, taps the microphone and starts. Again after the
    /// hardware changed (a headset, a route, an interruption).
    private func wireAndStart() throws {
        guard let engine, let player else { return }
        engine.connect(player, to: engine.mainMixerNode, format: playFormat)
        let input = engine.inputNode
        input.removeTap(onBus: 0)
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw AudioProblem.noMicrophone
        }
        lock.lock(); converter = nil; lock.unlock()
        input.installTap(onBus: 0, bufferSize: 2048, format: format) { [weak self] buffer, _ in
            self?.captured(buffer)
        }
        microphoneOn = true
        engine.prepare()
        try engine.start()
        player.play()
    }

    private func restartEngine() {
        guard engine != nil else { return }
        LogStore.shared.log("CALL", "audio hardware changed: restarting")
        let wasOn = microphoneOn
        do {
            try wireAndStart()
            if !wasOn { stopAudio() }
        } catch {
            emit("", "audio-failed", "The call lost its audio: \(error.localizedDescription)")
        }
    }

    #if os(iOS)
    private func onInterruption(_ note: Notification) {
        guard
            let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
            let type = AVAudioSession.InterruptionType(rawValue: raw)
        else { return }
        LogStore.shared.log("CALL", "audio interruption \(type == .began ? "began" : "ended")")
        // The system paused the engine (a phone call, Siri). When that is
        // over, take the audio back; the call itself never stopped.
        guard type == .ended, engine != nil else { return }
        do {
            try AVAudioSession.sharedInstance().setActive(true)
            restartEngine()
        } catch {
            emit("", "audio-failed", "The call lost its audio: \(error.localizedDescription)")
        }
    }
    #endif

    private func observe(
        _ name: Notification.Name, object: Any? = nil, _ handler: @escaping (Notification) -> Void
    ) {
        observers.append(
            NotificationCenter.default.addObserver(
                forName: name, object: object, queue: .main, using: handler))
    }

    // MARK: Levels

    /// How loud the microphone (while it is sent) and Laika's audio are now,
    /// 0..1, for the call screen's figure. Main thread.
    func levels() -> (mic: Double, laika: Double) {
        lock.lock()
        let fresh = ProcessInfo.processInfo.systemUptime - micLevelAt < 0.25
        let mic = fresh ? micLevel : 0
        lock.unlock()
        return (mic, queuedLevels.first ?? 0)
    }

    /// RMS of float samples, stretched so speech fills 0..1.
    private static func level(_ samples: UnsafePointer<Float>, _ count: Int) -> Double {
        guard count > 0 else { return 0 }
        var sum: Float = 0
        for i in 0..<count { sum += samples[i] * samples[i] }
        return min(1, Double((sum / Float(count)).squareRoot()) * 4)
    }

    /// Microphone audio → PCM16 mono 16 kHz → the newest socket. Audio thread.
    private func captured(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        let target = sending && newest?.open == true ? newest?.task : nil
        let isSending = sending
        lock.unlock()
        if let channels = buffer.floatChannelData {
            // Muted is silent on screen too.
            let level = isSending ? Self.level(channels[0], Int(buffer.frameLength)) : 0
            lock.lock()
            micLevel = level
            micLevelAt = ProcessInfo.processInfo.systemUptime
            lock.unlock()
        }
        guard let task = target, let channels = buffer.floatChannelData else { return }
        let frames = Int(buffer.frameLength)
        let rate = buffer.format.sampleRate
        guard frames > 0, rate > 0,
              let monoFormat = AVAudioFormat(
                commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: 1, interleaved: false),
              let mono = AVAudioPCMBuffer(pcmFormat: monoFormat, frameCapacity: AVAudioFrameCount(frames))
        else { return }
        // Voice processing can hand over several channels: the first is the voice.
        mono.frameLength = AVAudioFrameCount(frames)
        mono.floatChannelData![0].update(from: channels[0], count: frames)

        lock.lock()
        if converter == nil || converterRate != rate {
            converter = AVAudioConverter(from: monoFormat, to: sendFormat)
            converterRate = rate
        }
        let converter = self.converter
        lock.unlock()
        guard let converter else { return }

        let capacity = AVAudioFrameCount(Double(frames) * sendFormat.sampleRate / rate) + 64
        guard let out = AVAudioPCMBuffer(pcmFormat: sendFormat, frameCapacity: capacity) else { return }
        var fed = false
        var error: NSError?
        converter.convert(to: out, error: &error) { _, status in
            if fed {
                // Not the end of the stream: the converter keeps its state.
                status.pointee = .noDataNow
                return nil
            }
            fed = true
            status.pointee = .haveData
            return mono
        }
        guard error == nil, out.frameLength > 0, let samples = out.int16ChannelData else { return }
        let data = Data(bytes: samples[0], count: Int(out.frameLength) * 2)
        task.send(.data(data)) { _ in }
    }

    /// PCM16 mono 24 kHz from the server, onto the playback queue.
    private func play(_ data: Data, from socketId: String) {
        lock.lock(); let current = newest?.id; lock.unlock()
        guard playing, current == socketId, let player, engine?.isRunning == true else { return }
        let count = data.count / 2
        guard count > 0,
              let buffer = AVAudioPCMBuffer(pcmFormat: playFormat, frameCapacity: AVAudioFrameCount(count))
        else { return }
        buffer.frameLength = AVAudioFrameCount(count)
        let out = buffer.floatChannelData![0]
        data.withUnsafeBytes { raw in
            for i in 0..<count {
                let sample = Int16(littleEndian: raw.loadUnaligned(fromByteOffset: i * 2, as: Int16.self))
                out[i] = Float(sample) / 32768
            }
        }
        if queued == 0 { emit("", "playback", "on") }
        queued += 1
        queuedLevels.append(Self.level(out, count))
        let gen = generation
        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            DispatchQueue.main.async { self?.played(gen) }
        }
    }

    private func played(_ gen: Int) {
        guard gen == generation, queued > 0 else { return }
        queued -= 1
        if !queuedLevels.isEmpty { queuedLevels.removeFirst() }
        if queued == 0 {
            emit("", "playback", "off")
            fireIdle()
        }
    }

    private func fireIdle() {
        let waiting = idleWaiters
        idleWaiters = []
        for then in waiting { then() }
    }

    /// Microphone off; what is queued still plays (the last words drain).
    func stopAudio() {
        setSending(false)
        guard microphoneOn else { return }
        microphoneOn = false
        engine?.inputNode.removeTap(onBus: 0)
    }

    func setSending(_ on: Bool) {
        lock.lock(); sending = on; lock.unlock()
    }

    func setPlaying(_ on: Bool) {
        playing = on
    }

    /// Drop every sound not played yet.
    func flush() {
        generation += 1
        if queued > 0 { emit("", "playback", "off") }
        queued = 0
        queuedLevels = []
        if let player {
            player.stop()
            if engine?.isRunning == true { player.play() }
        }
        fireIdle()
    }

    func whenIdle(_ then: @escaping () -> Void) {
        if queued == 0 { then() } else { idleWaiters.append(then) }
    }

    private func stopEngine() {
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
        observers = []
        teardownEngine()
        #if os(iOS)
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        Task { @MainActor in UIApplication.shared.isIdleTimerDisabled = false }
        #endif
    }

    /// The call is over: every socket, the engine and the audio session go.
    func release() {
        LogStore.shared.log("CALL", "release")
        for (socketId, task) in sockets {
            closed.insert(socketId)
            task.cancel(with: .normalClosure, reason: nil)
        }
        sockets = [:]
        socketIds = [:]
        lock.lock(); newest = nil; sending = false; converter = nil; micLevel = 0; lock.unlock()
        playing = true
        generation += 1
        queued = 0
        queuedLevels = []
        idleWaiters = []
        stopEngine()
        pathMonitor?.cancel()
        pathMonitor = nil
    }
}
