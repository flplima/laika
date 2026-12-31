import AppKit

/// Development control from outside the app: `bin/macos-ctl` posts a
/// distributed notification, the app runs the command (in the JS runtime, or
/// natively for the window's `pin`) and writes the answer to a file the script
/// waits for.
///
/// Off unless the app was launched with `LAIKA_DEBUG_CONTROL=1`, because any
/// local process can post a distributed notification. Control is on for
/// `npm run macos` / `bin/macos-app --run` and `bin/macos-ctl start`, and off
/// when the app is opened any other way (Finder, Dock, `open`).
///
/// Notification `app.laika.debug.command`, userInfo:
/// - `command`: `send` | `tap` | `state` | `ping` | `pin` | `window`
/// - `argument`: the text to send, the label to tap, or for `pin`
///   `on` | `off` | `toggle` (the default) | `status`
/// - `id`: letters, digits and `-`; the reply goes to
///   `~/Library/Caches/laika/debug/<id>.json`
@MainActor
final class DebugControl: NSObject {
    static let notificationName = Notification.Name("app.laika.debug.command")

    static var isEnabled: Bool {
        ProcessInfo.processInfo.environment["LAIKA_DEBUG_CONTROL"] == "1"
    }

    static var replyDirectory: URL {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("laika/debug", isDirectory: true)
    }

    private let browser: BrowserWindowController

    init(browser: BrowserWindowController) {
        self.browser = browser
        super.init()
    }

    func start() {
        try? FileManager.default.createDirectory(
            at: Self.replyDirectory,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        // `.deliverImmediately`: the app is usually in the background while a
        // script drives it, and AppKit holds distributed notifications for
        // inactive apps otherwise.
        DistributedNotificationCenter.default().addObserver(
            self,
            selector: #selector(handle(_:)),
            name: Self.notificationName,
            object: nil,
            suspensionBehavior: .deliverImmediately
        )
        LogStore.shared.log("DEBUG", "Debug control on (LAIKA_DEBUG_CONTROL=1)")
    }

    @objc private func handle(_ note: Notification) {
        let info = note.userInfo ?? [:]
        guard
            let id = info["id"] as? String,
            id.range(of: "^[A-Za-z0-9-]{1,64}$", options: .regularExpression) != nil,
            let command = info["command"] as? String
        else { return }
        let argument = info["argument"] as? String

        let reply: String
        switch command {
        case "ping":
            reply = #"{"ok":true}"#
        case "send", "tap", "state", "draft":
            reply = browser.debugCall(command, argument)
                ?? #"{"ok":false,"error":"runtime not ready"}"#
        case "window":
            reply = browser.windowReport()
        case "composer":
            reply = browser.composerReport()
        case "pin":
            reply = pin(argument ?? "")
        default:
            reply = #"{"ok":false,"error":"unknown command"}"#
        }
        if command != "state" {
            LogStore.shared.log("DEBUG", "\(command) → \(reply)")
        }

        let url = Self.replyDirectory.appendingPathComponent("\(id).json")
        let tmp = Self.replyDirectory.appendingPathComponent("\(id).json.tmp")
        do {
            try Data(reply.utf8).write(to: tmp)
            _ = try FileManager.default.replaceItemAt(url, withItemAt: tmp)
        } catch {
            try? FileManager.default.moveItem(at: tmp, to: url)
        }
    }

    /// The window level is AppKit's, so the JS runtime has no part in it.
    private func pin(_ argument: String) -> String {
        switch argument {
        case "on": browser.setPinned(true)
        case "off": browser.setPinned(false)
        case "", "toggle": browser.togglePinned()
        case "status": break
        default: return #"{"ok":false,"error":"expected on, off, toggle or status"}"#
        }
        return #"{"ok":true,"pinned":\#(browser.isPinned)}"#
    }
}
