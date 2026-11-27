import Foundation
import CryptoKit
import Security

/// SSH-key request signing, for an auth proxy that accepts it in place of an
/// interactive login. Off unless `LaikaAuthDomain` is set (see LaikaConfig);
/// then every request to that domain, or a subdomain of it, carries:
///   X-Signature-Timestamp: <unix seconds>
///   X-Signature:           base64( armored SSHSIG over the message "<host> <ts>" )
/// the same signature `ssh-keygen -Y sign -n <LaikaAuthDomain>` makes. The
/// proxy decides which public keys it accepts.
enum Signer {
    /// The SSHSIG namespace: the auth domain.
    static var namespace: String { LaikaConfig.authDomain ?? "" }

    private static let keychainService = "app.laika.auth"
    private static let keychainAccount = "signing-key-seed" // 32-byte Ed25519 seed

    // MARK: Public API

    /// Returns the two header values for a request to `host`, signing "<host> <ts>".
    /// `timestamp` defaults to now. Returns nil only if the Keychain is unavailable.
    static func signatureHeaders(host: String, timestamp: Int? = nil) -> (timestamp: String, signature: String)? {
        let ts = timestamp ?? Int(Date().timeIntervalSince1970)
        guard let key = loadOrCreateKey() else { return nil }
        let message = Data("\(host) \(ts)".utf8)
        let armored = armoredSSHSIG(message: message, key: key)
        let headerValue = Data(armored.utf8).base64EncodedString()
        return (String(ts), headerValue)
    }

    /// Adds the signature headers when `request` goes to the auth domain. A
    /// no-op for any other host, and when no auth domain is configured.
    static func sign(_ request: inout URLRequest) {
        guard let host = request.url?.host, LaikaConfig.isAuthHost(host),
              let sig = signatureHeaders(host: host) else { return }
        request.setValue(sig.timestamp, forHTTPHeaderField: "X-Signature-Timestamp")
        request.setValue(sig.signature, forHTTPHeaderField: "X-Signature")
    }

    /// The OpenSSH public-key line ("ssh-ed25519 AAAA... laika-ios"). Register
    /// it with your auth proxy once so this device's key is accepted. Logged
    /// at boot for easy copy-paste.
    static func publicKeyOpenSSH() -> String? {
        guard let key = loadOrCreateKey() else { return nil }
        let blob = ed25519PublicKeyBlob(key.publicKey)
        return "ssh-ed25519 \(blob.base64EncodedString()) laika-ios"
    }

    /// Import an existing OpenSSH Ed25519 private-key seed (32 bytes) — use to
    /// reuse a key already published on GitHub instead of registering a new one.
    @discardableResult
    static func importSeed(_ seed: Data) -> Bool {
        guard seed.count == 32 else { return false }
        return storeSeed(seed)
    }

    /// The raw 32-byte seed, so the iPhone can hand its already-registered key
    /// to the paired watch (WatchBridge) instead of the watch minting its own.
    static func exportSeed() -> Data? {
        loadOrCreateKey()?.rawRepresentation
    }

    // MARK: SSHSIG construction (matches PROTOCOL.sshsig)

    private static func sshString(_ bytes: Data) -> Data {
        var out = Data(count: 4)
        let n = UInt32(bytes.count).bigEndian
        withUnsafeBytes(of: n) { out.replaceSubrange(0..<4, with: $0) }
        out.append(bytes)
        return out
    }

    private static func sshString(_ s: String) -> Data { sshString(Data(s.utf8)) }

    private static func ed25519PublicKeyBlob(_ pub: Curve25519.Signing.PublicKey) -> Data {
        sshString("ssh-ed25519") + sshString(pub.rawRepresentation)
    }

    private static func armoredSSHSIG(message: Data, key: Curve25519.Signing.PrivateKey) -> String {
        let hash = Data(SHA512.hash(data: message))
        var toSign = Data("SSHSIG".utf8)
        toSign += sshString(namespace)
        toSign += sshString(Data())
        toSign += sshString("sha512")
        toSign += sshString(hash)

        let rawSig = try! key.signature(for: toSign)
        let sigBlob = sshString("ssh-ed25519") + sshString(rawSig)

        var outer = Data("SSHSIG".utf8)
        var version = UInt32(1).bigEndian
        outer.append(Data(bytes: &version, count: 4))
        outer += sshString(ed25519PublicKeyBlob(key.publicKey))
        outer += sshString(namespace)
        outer += sshString(Data())
        outer += sshString("sha512")
        outer += sshString(sigBlob)

        let b64 = outer.base64EncodedString()
        let wrapped = stride(from: 0, to: b64.count, by: 70).map { i -> String in
            let start = b64.index(b64.startIndex, offsetBy: i)
            let end = b64.index(start, offsetBy: min(70, b64.count - i))
            return String(b64[start..<end])
        }.joined(separator: "\n")
        return "-----BEGIN SSH SIGNATURE-----\n\(wrapped)\n-----END SSH SIGNATURE-----\n"
    }

    // MARK: Keychain-backed key

    private static func loadOrCreateKey() -> Curve25519.Signing.PrivateKey? {
        #if os(macOS)
        if let sshSeed = loadMacOpenSSHSeed(),
           let key = try? Curve25519.Signing.PrivateKey(rawRepresentation: sshSeed) {
            _ = storeSeed(sshSeed)
            return key
        }
        #endif
        if let seed = loadSeed(), let key = try? Curve25519.Signing.PrivateKey(rawRepresentation: seed) {
            return key
        }
        let key = Curve25519.Signing.PrivateKey()
        guard storeSeed(key.rawRepresentation) else { return nil }
        return key
    }

    #if os(macOS)
    /// Reads the user's unencrypted OpenSSH Ed25519 private key from `~/.ssh/`
    /// (honoring `IdentityFile` in `~/.ssh/config`, `~/.ssh/id_ed25519`, or any
    /// `*.pub` companion in `~/.ssh/`) so the native Mac app authenticates with
    /// the developer's published SSH key.
    private static func loadMacOpenSSHSeed() -> Data? {
        let fm = FileManager.default
        let home = fm.homeDirectoryForCurrentUser
        let sshDir = home.appendingPathComponent(".ssh")
        var candidates: [URL] = []

        let configURL = sshDir.appendingPathComponent("config")
        if let configText = try? String(contentsOf: configURL, encoding: .utf8) {
            for line in configText.components(separatedBy: .newlines) {
                let trimmed = line.trimmingCharacters(in: .whitespaces)
                if trimmed.lowercased().hasPrefix("identityfile ") {
                    let rawPath = trimmed.dropFirst("identityfile ".count)
                        .trimmingCharacters(in: .whitespaces)
                        .trimmingCharacters(in: CharacterSet(charactersIn: "\"'"))
                    let expanded = (rawPath as NSString).expandingTildeInPath
                    candidates.append(URL(fileURLWithPath: expanded))
                }
            }
        }

        candidates.append(sshDir.appendingPathComponent("id_ed25519"))

        if let items = try? fm.contentsOfDirectory(at: sshDir, includingPropertiesForKeys: nil) {
            for item in items where item.pathExtension == "pub" {
                candidates.append(item.deletingPathExtension())
            }
        }

        for keyURL in candidates {
            if let seed = parseOpenSSHEd25519Seed(at: keyURL) {
                return seed
            }
        }
        return nil
    }

    private static func parseOpenSSHEd25519Seed(at keyURL: URL) -> Data? {
        guard let pem = try? String(contentsOf: keyURL, encoding: .utf8),
              pem.contains("BEGIN OPENSSH PRIVATE KEY")
        else { return nil }
        let b64 = pem
            .components(separatedBy: .newlines)
            .filter { !$0.hasPrefix("-----") && !$0.isEmpty }
            .joined()
        guard let raw = Data(base64Encoded: b64) else { return nil }
        let marker = Data([0x00, 0x00, 0x00, 0x40])
        var searchRange = raw.startIndex..<raw.endIndex
        while let found = raw.range(of: marker, options: [], in: searchRange) {
            let seedStart = found.upperBound
            let pairEnd = raw.index(seedStart, offsetBy: 64, limitedBy: raw.endIndex)
            if let pairEnd = pairEnd {
                let seed = raw.subdata(in: seedStart..<(seedStart + 32))
                let pub = raw.subdata(in: (seedStart + 32)..<pairEnd)
                if let priv = try? Curve25519.Signing.PrivateKey(rawRepresentation: seed),
                   priv.publicKey.rawRepresentation == pub {
                    return seed
                }
            }
            searchRange = found.upperBound..<raw.endIndex
        }
        return nil
    }
    #endif

    private static func loadSeed() -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrAccount as String: keychainAccount,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        if SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
           let data = item as? Data, data.count == 32 {
            return data
        }
        if let fallback = UserDefaults.standard.data(forKey: "\(keychainService).\(keychainAccount)"),
           fallback.count == 32 {
            return fallback
        }
        return nil
    }

    private static func storeSeed(_ seed: Data) -> Bool {
        let deleteQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrAccount as String: keychainAccount,
        ]
        SecItemDelete(deleteQuery as CFDictionary)
        let attrs: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: keychainAccount,
            kSecValueData as String: seed,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        if SecItemAdd(attrs as CFDictionary, nil) == errSecSuccess {
            return true
        }
        UserDefaults.standard.set(seed, forKey: "\(keychainService).\(keychainAccount)")
        return true
    }
}
