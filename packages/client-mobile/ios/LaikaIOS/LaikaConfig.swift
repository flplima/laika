import Foundation

/// The app's servers, read from Info.plist. Their values come from the build
/// settings in `ios/Laika.xcconfig` (and the gitignored `Laika.local.xcconfig`
/// that overrides it); `bin/macos-app` stamps the same values into the macOS
/// app's Info.plist.
///
/// `LAIKA_API_HOSTS` is an ordered list (priority first) of `host[:port]`,
/// comma-separated: an xcconfig cannot hold `//`, so the scheme and path are
/// added here. The app uses the highest-priority one that answers: the JS
/// side decides on the iPhone and the Mac and shares its choice through the
/// KV store; the Watch decides itself (`ServerPicker`).
enum LaikaConfig {
    /// At most this many servers are used; the rest of the list is ignored.
    static let maxServers = 3

    /// Used when the Info.plist has no server: the public default, a local stack.
    static let fallbackAPIBase = "http://localhost:3000/api"

    /// `host[:port]` as an API base: `http` for localhost and 127.0.0.1,
    /// `https` otherwise, path `/api`. Nil for an empty or malformed host.
    static func apiBase(forHost raw: String) -> String? {
        let host = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !host.isEmpty, !host.contains("/") else { return nil }
        let name = (host.split(separator: ":").first.map(String.init) ?? host).lowercased()
        let scheme = (name == "localhost" || name == "127.0.0.1") ? "http" : "https"
        let base = "\(scheme)://\(host)/api"
        guard let url = URL(string: base), let h = url.host, !h.isEmpty else { return nil }
        return base
    }

    private static func plistString(_ key: String) -> String? {
        let raw = (Bundle.main.object(forInfoDictionaryKey: key) as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return raw.isEmpty ? nil : raw
    }

    /// The Info.plist's servers, in priority order. `LaikaAPIHost` (the old
    /// single `LAIKA_API_HOST`, only ever set by an old Laika.local.xcconfig)
    /// still wins as a one-server list; delete it to use `LAIKA_API_HOSTS`.
    static var plistAPIBases: [String] {
        if let legacy = plistString("LaikaAPIHost"), let base = apiBase(forHost: legacy) {
            return [base]
        }
        let hosts = (plistString("LaikaAPIHosts") ?? "").split(separator: ",")
        return Array(hosts.compactMap { apiBase(forHost: String($0)) }.prefix(maxServers))
    }

    /// The first server in the Info.plist, if any.
    static var plistAPIBase: String? { plistAPIBases.first }

    /// Debug builds: `LAIKA_API_BASE` from the launch environment, e.g.
    /// `SIMCTL_CHILD_LAIKA_API_BASE=http://localhost:3000/api xcrun simctl launch …`
    /// to point the Simulator at a local stack. Nil in release builds.
    static var launchAPIBase: String? {
        #if DEBUG
        if let env = ProcessInfo.processInfo.environment["LAIKA_API_BASE"]?
            .trimmingCharacters(in: .whitespacesAndNewlines), !env.isEmpty {
            return env
        }
        #endif
        return nil
    }

    /// Every server, in priority order: `launchAPIBase` alone when set, then
    /// the Info.plist's list, then the local default.
    static var apiBases: [String] {
        if let launch = launchAPIBase { return [launch] }
        let plist = plistAPIBases
        return plist.isEmpty ? [fallbackAPIBase] : plist
    }

    /// Where the current choice is kept: the KV store the JS side writes
    /// (`laika.currentApiBase`, see `state/mobile-chat.platform.ts`).
    private static let sharedDefaults = UserDefaults(suiteName: "app.laika.kv") ?? .standard
    private static let currentAPIBaseKey = "laika.currentApiBase"

    /// The servers the JS directory knows now (`laika.knownApiBases`, JSON):
    /// the build-time list plus what `GET /api/servers` added.
    private static let knownAPIBasesKey = "laika.knownApiBases"
    static var knownAPIBases: [String] {
        guard
            let raw = sharedDefaults.string(forKey: knownAPIBasesKey),
            let data = raw.data(using: .utf8),
            let list = try? JSONSerialization.jsonObject(with: data) as? [String]
        else { return [] }
        return list
    }

    /// Each node's server as the JS side has seen it (`laika.serverNodes`):
    /// where to answer an invitation from its notification.
    static var serverNodes: [String: String] {
        guard
            let raw = sharedDefaults.string(forKey: "laika.serverNodes"),
            let data = raw.data(using: .utf8),
            let map = try? JSONSerialization.jsonObject(with: data) as? [String: String]
        else { return [:] }
        return map
    }

    /// The server in use now: the remembered choice while it is one the app
    /// knows (the build-time list or a discovered one), else the first.
    static var apiBase: String {
        let bases = apiBases
        if let chosen = sharedDefaults.string(forKey: currentAPIBaseKey),
           bases.contains(chosen) || knownAPIBases.contains(chosen) {
            return chosen
        }
        return bases[0]
    }

    /// `apiBase` without its `/api`: where a server-relative link points.
    static var origin: String {
        var base = apiBase
        while base.hasSuffix("/") { base.removeLast() }
        if base.hasSuffix("/api") { base.removeLast(4) }
        return base
    }

    /// `LaikaAuthDomain`: requests to this domain or any subdomain of it are
    /// signed with the device's SSH key (see Signer), for an auth proxy that
    /// accepts SSH signatures in that namespace. Empty: nothing is signed.
    static var authDomain: String? {
        let raw = (Bundle.main.object(forInfoDictionaryKey: "LaikaAuthDomain") as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return raw.isEmpty ? nil : raw.lowercased()
    }

    static func isAuthHost(_ host: String) -> Bool {
        guard let domain = authDomain else { return false }
        let h = host.lowercased()
        return h == domain || h.hasSuffix("." + domain)
    }
}
