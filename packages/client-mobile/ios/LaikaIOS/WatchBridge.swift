import Foundation
import WatchConnectivity

/// The link between the iPhone app and the watch app. Compiled into both
/// targets (see project.yml). It does two things:
///
///  - **Relays the watch's API calls through the iPhone.** The watch asks,
///    the iPhone makes the HTTP request and answers. The iPhone already knows
///    which server is in use, and it can be on a private network (a VPN) the
///    watch has no way to join. A message from the watch wakes the iPhone app
///    in the background, so it need not be open.
///  - **Hands the iPhone's signing key to the watch**, for the times the
///    watch talks to the server itself (the iPhone out of reach): without it
///    the watch mints its own key, which an auth proxy would have to be told
///    about first. The seed travels in the WatchConnectivity application
///    context, which the system delivers between the paired devices only,
///    and which survives either side not running.
final class WatchBridge: NSObject, WCSessionDelegate {
    static let shared = WatchBridge()
    private static let seedKey = "signingSeed"

    /// The calls the watch may relay, and nothing else: the iPhone must not
    /// become a general proxy for whatever its watch app is asked to fetch.
    private static let relayable: [(method: String, prefix: String)] = [
        ("POST", "/events"),
        ("GET", "/events/poll?"),
    ]

    func activate() {
        guard WCSession.isSupported() else { return }
        WCSession.default.delegate = self
        WCSession.default.activate()
    }

    func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {
        guard state == .activated else { return }
        #if os(iOS)
        guard session.isPaired, session.isWatchAppInstalled,
              let seed = Signer.exportSeed() else { return }
        try? session.updateApplicationContext([Self.seedKey: seed.base64EncodedString()])
        #else
        importSeed(from: session.receivedApplicationContext)
        #endif
    }

    #if os(iOS)
    func sessionDidBecomeInactive(_ session: WCSession) {}

    // The user switched to another watch: re-activate so it gets the key too.
    func sessionDidDeactivate(_ session: WCSession) {
        session.activate()
    }

    // Installing the watch app after the phone app is already running.
    func sessionWatchStateDidChange(_ session: WCSession) {
        guard session.activationState == .activated else { return }
        self.session(session, activationDidCompleteWith: .activated, error: nil)
    }

    // One API call from the watch: make it, and answer with the status and
    // the body, or with an `error` when no server could be reached.
    func session(_ session: WCSession, didReceiveMessage message: [String: Any],
                 replyHandler: @escaping ([String: Any]) -> Void) {
        guard let method = message["method"] as? String,
              let path = message["path"] as? String,
              Self.relayable.contains(where: { $0.method == method && path.hasPrefix($0.prefix) })
        else {
            replyHandler(["error": "not relayable"])
            return
        }
        let body = message["body"] as? Data
        Task {
            replyHandler(await Self.perform(method: method, path: path, body: body))
        }
    }

    /// The server in use first, then the others in priority order: the app
    /// may have been woken for this, with its choice of server out of date.
    private static func perform(method: String, path: String, body: Data?) async -> [String: Any] {
        let current = LaikaConfig.apiBase
        let bases = [current] + LaikaConfig.apiBases.filter { $0 != current }
        for base in bases {
            guard let url = URL(string: base + path) else { continue }
            var req = URLRequest(url: url, timeoutInterval: 10)
            req.httpMethod = method
            req.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
            if let body {
                req.httpBody = body
                req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            }
            Signer.sign(&req)
            guard let (data, response) = try? await URLSession.shared.data(for: req),
                  let status = (response as? HTTPURLResponse)?.statusCode,
                  status < 500 else { continue }
            return ["status": status, "body": data]
        }
        return ["error": "no server answered"]
    }
    #else
    /// The iPhone app can be reached right now (it is woken if not running).
    var canRelay: Bool {
        WCSession.isSupported()
            && WCSession.default.activationState == .activated
            && WCSession.default.isReachable
    }

    enum RelayError: Error {
        /// The message never got an answer from the iPhone.
        case notDelivered
        /// The iPhone answered that it could not reach any server.
        case noServer
    }

    /// Have the iPhone make one API call. `path` is relative to the API base.
    func relay(method: String, path: String, body: Data?) async throws -> (status: Int, body: Data) {
        var message: [String: Any] = ["method": method, "path": path]
        if let body { message["body"] = body }
        return try await withCheckedThrowingContinuation { continuation in
            WCSession.default.sendMessage(message, replyHandler: { reply in
                if let status = reply["status"] as? Int {
                    continuation.resume(returning: (status, reply["body"] as? Data ?? Data()))
                } else {
                    continuation.resume(throwing: RelayError.noServer)
                }
            }, errorHandler: { _ in
                continuation.resume(throwing: RelayError.notDelivered)
            })
        }
    }

    func session(_ session: WCSession, didReceiveApplicationContext context: [String: Any]) {
        importSeed(from: context)
    }

    private func importSeed(from context: [String: Any]) {
        guard let b64 = context[Self.seedKey] as? String,
              let seed = Data(base64Encoded: b64),
              seed != Signer.exportSeed() else { return }
        Signer.importSeed(seed)
    }
    #endif
}
