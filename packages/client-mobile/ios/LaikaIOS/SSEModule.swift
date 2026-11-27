import Foundation
#if canImport(UIKit)
import UIKit
#endif

/// Native SSE & POST transport for the iOS JavaScriptCore runtime.
///
/// Owns the URLSession + live tasks. A singleton so streams outlive per-call
/// bridges and the delegate is never deallocated mid-stream.
final class SSEManager: NSObject, URLSessionDataDelegate {
    static let shared = SSEManager()

    private var session: URLSession!
    private let lock = NSLock()
    private var streamIds: [Int: String] = [:] // task.taskIdentifier -> streamId
    var jsEventHandler: ((String, String, String, String) -> Void)?

    override init() {
        super.init()
        let cfg = URLSessionConfiguration.default
        // Never serve a cached SSE response; keep the long-lived stream open.
        cfg.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        cfg.timeoutIntervalForRequest = 3600
        cfg.timeoutIntervalForResource = 86400
        session = URLSession(configuration: cfg, delegate: self, delegateQueue: nil)

        #if canImport(UIKit)
        // Close every stream when the app leaves the screen (lock, home,
        // switcher) so presence tracking stands down and APNs delivers.
        NotificationCenter.default.addObserver(
            self, selector: #selector(appDidEnterBackground),
            name: UIApplication.didEnterBackgroundNotification, object: nil)
        #endif
    }

    @objc private func appDidEnterBackground() {
        session.getAllTasks { tasks in
            if !tasks.isEmpty {
                LogStore.shared.log("SSE", "background: closing \(tasks.count) stream(s)")
            }
            for t in tasks { t.cancel() }
        }
    }

    func open(_ streamId: String, _ urlString: String) {
        LogStore.shared.log("SSE", "open streamId: \(streamId) URL: \(urlString)")
        guard let url = URL(string: urlString) else {
            emit(streamId, "error", "bad url: \(urlString)")
            return
        }
        var req = URLRequest(url: url)
        req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        // Sign the stream for the auth proxy, when one is configured (see Signer).
        Signer.sign(&req)
        req.timeoutInterval = 3600
        let task = session.dataTask(with: req)
        lock.lock(); streamIds[task.taskIdentifier] = streamId; lock.unlock()
        task.resume()
    }

    func close(_ streamId: String) {
        LogStore.shared.log("SSE", "close streamId: \(streamId)")
        session.getAllTasks { tasks in
            for t in tasks where self.streamId(for: t) == streamId { t.cancel() }
        }
    }

    private func streamId(for task: URLSessionTask) -> String? {
        lock.lock(); defer { lock.unlock() }
        return streamIds[task.taskIdentifier]
    }

    private func emit(_ streamId: String, _ kind: String, _ payload: String) {
        let safePayload = kind == "data" ? Data(payload.utf8).base64EncodedString() : payload
        let isB64 = kind == "data" ? "true" : "false"
        jsEventHandler?(streamId, kind, safePayload, isB64)
    }

    // MARK: URLSessionDataDelegate

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        if let sid = streamId(for: dataTask) {
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            LogStore.shared.log("SSE", "streamId: \(sid) status: \(code)")
            if code == 200 { emit(sid, "open", "") } else { emit(sid, "error", "status \(code)") }
        }
        completionHandler(.allow)
    }

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive data: Data
    ) {
        guard let sid = streamId(for: dataTask),
              let chunk = String(data: data, encoding: .utf8) else { return }
        emit(sid, "data", chunk)
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didCompleteWithError error: Error?
    ) {
        if let sid = streamId(for: task) {
            if let err = error {
                LogStore.shared.log("SSE", "streamId: \(sid) error: \(err.localizedDescription)")
            } else {
                LogStore.shared.log("SSE", "streamId: \(sid) ended normally")
            }
            emit(sid, error != nil ? "error" : "end", error?.localizedDescription ?? "")
        }
        lock.lock(); streamIds[task.taskIdentifier] = nil; lock.unlock()
    }
}
