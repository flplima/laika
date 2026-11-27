import Foundation

/// The watch's whole wire protocol: `POST /api/events` to send, and
/// `GET /api/events/poll` to catch up. No SSE — watchOS suspends the app
/// seconds after the wrist drops, so a long-lived stream would only ever be
/// half-open.
///
/// Each call goes **through the iPhone** when it is in reach (WatchBridge):
/// the iPhone knows which server is in use and can sit on a private network
/// the watch cannot join. With the iPhone out of reach the watch asks the
/// servers itself, in priority order, signing like the iPhone does (Signer).
struct ChatClient {
    struct WireEvent: Decodable {
        let id: String
        let type: String
        let timestamp: Double?
        let data: WireData?
    }

    struct WireData: Decodable {
        let content: String?
        let role: String?
    }

    struct PollResponse: Decodable {
        let events: [WireEvent]
        let cursor: String
    }

    enum ClientError: LocalizedError {
        case badURL
        case status(Int)
        case unreachable

        var errorDescription: String? {
            switch self {
            case .badURL: return "Bad API URL"
            case .status(401), .status(403): return "Key not accepted — open Laika on the iPhone to share its key"
            // An auth proxy redirects unsigned requests to its login page.
            case .status(300..<400): return "Not signed — the Keychain has no key"
            case .status(let code): return "Server answered \(code)"
            case .unreachable: return "No server answered — is the iPhone nearby?"
            }
        }
    }

    /// The first configured server, for display. Debug builds can override
    /// it with LAIKA_API_BASE from the launch environment.
    static var apiBase: String {
        LaikaConfig.apiBases[0]
    }

    /// Events per poll. Small on purpose: a relayed answer has to fit in one
    /// WatchConnectivity message, and the store pages through bigger gaps.
    static let pageSize = 40

    private let session: URLSession = {
        let cfg = URLSessionConfiguration.default
        cfg.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        cfg.timeoutIntervalForRequest = 8
        return URLSession(configuration: cfg, delegate: NoRedirects(), delegateQueue: nil)
    }()

    /// Sends a user message; the returned id is the message id (a UUIDv7).
    @discardableResult
    func send(_ content: String) async throws -> String {
        let id = UUIDv7.make()
        let event: [String: Any] = [
            "id": id,
            "type": "MessageCreatedEvent",
            "causationId": NSNull(),
            // Int64, not Int: Watch SE and Series ≤ 8 are arm64_32, where Int is
            // 32 bits and epoch milliseconds overflow it — a trap, not a wrap.
            "timestamp": Int64(Date().timeIntervalSince1970 * 1000),
            "source": "client",
            "data": ["content": content, "role": "user", "type": "text"],
        ]
        // Same id on every attempt: the server keeps one copy.
        let body = try JSONSerialization.data(withJSONObject: event)
        _ = try await call("POST", "/events", body: body)
        return id
    }

    /// Events after `since` (exclusive), oldest first, at most `limit`.
    func poll(since: String, limit: Int = ChatClient.pageSize) async throws -> PollResponse {
        let data = try await call("GET", "/events/poll?since=\(since)&limit=\(limit)", body: nil)
        return try JSONDecoder().decode(PollResponse.self, from: data)
    }

    /// Through the iPhone when it is in reach; otherwise, or when the message
    /// to it is not delivered, straight to the servers.
    private func call(_ method: String, _ path: String, body: Data?) async throws -> Data {
        if WatchBridge.shared.canRelay {
            do {
                let answer = try await WatchBridge.shared.relay(method: method, path: path, body: body)
                try check(answer.status)
                return answer.body
            } catch let error as ClientError {
                throw error
            } catch {
                // Not delivered, or the iPhone reached no server: try ourselves.
            }
        }
        return try await direct(method, path, body: body)
    }

    /// Each server in priority order, until one answers (anything but a 5xx).
    private func direct(_ method: String, _ path: String, body: Data?) async throws -> Data {
        var failure: Error = ClientError.unreachable
        for base in LaikaConfig.apiBases {
            guard let url = URL(string: base + path) else { throw ClientError.badURL }
            var req = URLRequest(url: url)
            req.httpMethod = method
            if let body {
                req.httpBody = body
                req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            }
            Signer.sign(&req)
            guard let (data, response) = try? await session.data(for: req) else { continue }
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            if status >= 500 {
                failure = ClientError.status(status)
                continue
            }
            try check(status)
            return data
        }
        throw failure
    }

    private func check(_ status: Int) throws {
        guard (200..<300).contains(status) else { throw ClientError.status(status) }
    }
}

/// A redirect from the API only ever means "go log in"; following it would
/// hand the decoder an HTML login page instead of an auth error.
private final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest) async -> URLRequest? {
        nil
    }
}

/// RFC 9562 UUIDv7, matching `@laika/shared/uuid-v7`: the id doubles as the
/// sync cursor, so it must sort by time.
enum UUIDv7 {
    static func make(at date: Date = Date()) -> String {
        var bytes = [UInt8](repeating: 0, count: 16)
        for i in 6..<16 { bytes[i] = UInt8.random(in: 0...255) }
        return format(ms: UInt64(date.timeIntervalSince1970 * 1000), bytes: &bytes)
    }

    /// The smallest v7 id at `date` — a cursor meaning "everything since then".
    static func floor(at date: Date) -> String {
        var bytes = [UInt8](repeating: 0, count: 16)
        return format(ms: UInt64(date.timeIntervalSince1970 * 1000), bytes: &bytes)
    }

    private static func format(ms: UInt64, bytes: inout [UInt8]) -> String {
        for i in 0..<6 { bytes[i] = UInt8((ms >> (8 * (5 - UInt64(i)))) & 0xff) }
        bytes[6] = (bytes[6] & 0x0f) | 0x70
        bytes[8] = (bytes[8] & 0x3f) | 0x80
        let hex = bytes.map { String(format: "%02x", $0) }.joined()
        let parts = [0..<8, 8..<12, 12..<16, 16..<20, 20..<32].map { r in
            String(hex[hex.index(hex.startIndex, offsetBy: r.lowerBound)..<hex.index(hex.startIndex, offsetBy: r.upperBound)])
        }
        return parts.joined(separator: "-")
    }
}
