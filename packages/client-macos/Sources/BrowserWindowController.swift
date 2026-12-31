import AppKit
import SwiftUI

/// Native SwiftUI window controller hosting `NativeChatViewController`
/// (shared with `packages/client-mobile/ios/LaikaIOS`).
@MainActor
final class BrowserWindowController: NSObject, NSWindowDelegate {
    /// Overridable so the app can be pointed at a local stack while developing
    /// (`LAIKA_MACOS_URL=http://localhost:3000 open -a Laika`).
    static let homeURL: URL = {
        let fallback = LaikaConfig.origin
        let raw = ProcessInfo.processInfo.environment["LAIKA_MACOS_URL"] ?? fallback
        return URL(string: raw) ?? URL(string: fallback)!
    }()

    /// Resolved `/api` base URL passed into `NativeChatRuntime`.
    static let apiBaseURL: String? = {
        guard let raw = ProcessInfo.processInfo.environment["LAIKA_MACOS_URL"]?
            .trimmingCharacters(in: .whitespacesAndNewlines),
            !raw.isEmpty
        else {
            return nil
        }
        let trimmed = raw.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        return trimmed.hasSuffix("/api") ? trimmed : "\(trimmed)/api"
    }()

    /// Height of the titlebar strip the traffic lights sit in.
    static let titlebarHeight: CGFloat = {
        let probe = NSRect(x: 0, y: 0, width: 100, height: 100)
        let frame = NSWindow.frameRect(
            forContentRect: probe,
            styleMask: [.titled, .closable, .miniaturizable, .resizable]
        )
        let measured = frame.height - probe.height
        return measured > 0 ? measured : 28
    }()

    private static let pinnedDefaultsKey = "laika.macos.pinned"

    private let window: NSWindow
    private let chatViewController: NativeChatViewController
    private let pinButton = NSButton()

    /// Whether the window floats above other apps' windows. The titlebar
    /// button, the Window menu and `DebugControl` all read this and change it
    /// through `setPinned(_:)`.
    private(set) var isPinned = false

    override init() {
        let bundleJS: String
        if let url = Bundle.main.url(forResource: "laika.ios.bundle", withExtension: "js"),
           let loaded = try? String(contentsOf: url, encoding: .utf8)
        {
            bundleJS = loaded
        } else {
            bundleJS = ""
        }

        chatViewController = NativeChatViewController(
            bundleJS: bundleJS,
            apiBaseUrl: Self.apiBaseURL
        )

        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 820, height: 760),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "Laika"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.isOpaque = false
        window.appearance = NSAppearance(named: .darkAqua)
        // Narrow enough to park in a corner (pinned on top, say) as a thin
        // strip of the conversation. The titlebar's own floor, with the pin
        // button, is ~87 pt wide.
        window.minSize = NSSize(width: 100, height: 300)
        window.backgroundColor = .clear
        window.setFrameAutosaveName("LaikaMainWindow")

        super.init()

        window.delegate = self

        let container = NSVisualEffectView(frame: NSRect(origin: .zero, size: window.frame.size))
        container.material = .hudWindow
        container.blendingMode = .behindWindow
        container.state = .active
        container.appearance = NSAppearance(named: .darkAqua)

        let hostView = chatViewController.view
        hostView.frame = container.bounds
        hostView.autoresizingMask = [.width, .height]
        container.addSubview(hostView)

        let strip = WindowDragStrip(
            frame: NSRect(
                x: 0,
                y: container.bounds.height - Self.titlebarHeight,
                width: container.bounds.width,
                height: Self.titlebarHeight
            )
        )
        strip.autoresizingMask = [.width, .minYMargin]
        container.addSubview(strip)

        window.contentView = container

        installPinButton()
        setPinned(UserDefaults.standard.bool(forKey: Self.pinnedDefaultsKey))
    }

    // MARK: - Pin

    func setPinned(_ pinned: Bool) {
        isPinned = pinned
        window.level = pinned ? .floating : .normal
        UserDefaults.standard.set(pinned, forKey: Self.pinnedDefaultsKey)
        updatePinButton()
    }

    @objc func togglePinned() {
        setPinned(!isPinned)
    }

    /// A titlebar accessory rather than a content subview: AppKit places it at
    /// the trailing edge, above both the chat and the drag strip.
    private func installPinButton() {
        let frame = NSRect(x: 0, y: 0, width: 36, height: Self.titlebarHeight)
        let holder = NSView(frame: frame)

        pinButton.frame = NSRect(x: 4, y: (frame.height - 24) / 2, width: 24, height: 24)
        pinButton.autoresizingMask = [.minYMargin, .maxYMargin]
        pinButton.isBordered = false
        pinButton.imagePosition = .imageOnly
        pinButton.target = self
        pinButton.action = #selector(togglePinned)
        holder.addSubview(pinButton)

        let accessory = NSTitlebarAccessoryViewController()
        accessory.view = holder
        accessory.layoutAttribute = .trailing
        window.addTitlebarAccessoryViewController(accessory)
    }

    private func updatePinButton() {
        let label = isPinned ? "Stop Keeping on Top" : "Keep on Top"
        pinButton.image = NSImage(
            systemSymbolName: isPinned ? "pin.fill" : "pin",
            accessibilityDescription: label
        )
        // Dim until pinned, so it stays out of the way of the chat.
        pinButton.contentTintColor = isPinned ? .labelColor : .secondaryLabelColor
        pinButton.toolTip = label
        pinButton.setAccessibilityLabel(label)
    }

    // MARK: - Window

    /// Show and bring forward (the composer keeps its own focus), whether the window was hidden, minimised, or never open.
    func reveal() {
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    /// Hide instead of close so the JS runtime and its `/api/events` SSE
    /// stream stay alive in the background.
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        sender.orderOut(nil)
        return false
    }

    /// Run a `DebugControl` command in the JS runtime.
    /// The window's frame, its `minSize`, and the smallest content size the
    /// view's own layout constraints allow (`fittingSize`): when a drag stops
    /// short of `minSize`, the last one says why.
    func windowReport() -> String {
        let f = window.frame
        let fit = window.contentView?.fittingSize ?? .zero
        let host = chatViewController.view.fittingSize
        let cmin = window.contentMinSize
        // Every width constraint above 100 pt anywhere in the window (the
        // titlebar's views included): one of them is the floor a drag hits.
        var wide: [String] = []
        func walk(_ view: NSView) {
            for c in view.constraints {
                for (attr, item) in [(c.firstAttribute, c.firstItem), (c.secondAttribute, c.secondItem)]
                where attr == .width && c.constant > 100 && c.relation != .lessThanOrEqual {
                    let name = item.map { String(describing: type(of: $0)) } ?? "nil"
                    wide.append("\(name) \(c.relation == .equal ? "=" : ">=") \(Int(c.constant)) p\(Int(c.priority.rawValue))")
                }
            }
            view.subviews.forEach(walk)
        }
        if let root = window.contentView?.superview ?? window.contentView { walk(root) }
        let wideJSON = wide.map { "\"\($0)\"" }.joined(separator: ",")
        return #"{"ok":true,"wideConstraints":[\#(wideJSON)],"frame":[\#(Int(f.width)),\#(Int(f.height))],"minSize":[\#(Int(window.minSize.width)),\#(Int(window.minSize.height))],"contentMinSize":[\#(Int(cmin.width)),\#(Int(cmin.height))],"contentFitting":[\#(Int(fit.width)),\#(Int(fit.height))],"chatFitting":[\#(Int(host.width)),\#(Int(host.height))],"pinned":\#(isPinned)}"#
    }

    /// The message field's size on screen, and the height its text needs.
    func composerReport() -> String {
        guard let tv = chatViewController.chatRuntime.composerTextView else {
            return #"{"ok":false,"error":"no composer"}"#
        }
        var text = 0
        if let tc = tv.textContainer, let lm = tv.layoutManager {
            lm.ensureLayout(for: tc)
            text = Int(ceil(lm.usedRect(for: tc).height))
        }
        let lines = tv.string.components(separatedBy: "\n").count
        // Past its highest size the field scrolls: what shows is the scroll view.
        let visible = tv.enclosingScrollView?.frame.height ?? tv.frame.height
        let top = tv.enclosingScrollView?.contentView.bounds.origin.y ?? 0
        return #"{"ok":true,"frame":[\#(Int(tv.frame.width)),\#(Int(tv.frame.height))],"visibleHeight":\#(Int(visible)),"scrollTop":\#(Int(top)),"textHeight":\#(text),"lines":\#(lines),"characters":\#(tv.string.count)}"#
    }

    func debugCall(_ command: String, _ argument: String?) -> String? {
        chatViewController.chatRuntime.debugCall(command, argument)
    }

    func reload() {
        chatViewController.reload()
    }

    func zoomIn() {
        chatViewController.zoomIn()
    }

    func zoomOut() {
        chatViewController.zoomOut()
    }

    func resetZoom() {
        chatViewController.resetZoom()
    }

    func openInDefaultBrowser() {
        NSWorkspace.shared.open(Self.homeURL)
    }

    func copyLastRunLogs() {
        let logs = LogStore.shared.readLastRunLogs()
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(logs, forType: .string)
        LogStore.shared.log(
            "INFO",
            "Copied last run logs to clipboard (\(logs.components(separatedBy: "\n").count) lines)"
        )
    }

    func copyAllLogs() {
        let logs = LogStore.shared.readAllLogs()
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(logs, forType: .string)
        LogStore.shared.log(
            "INFO",
            "Copied all logs to clipboard (\(logs.components(separatedBy: "\n").count) lines)"
        )
    }
}

/// A transparent strip across the top of the content view whose only job is to
/// let a drag anywhere in the titlebar area move the window.
private final class WindowDragStrip: NSView {
    override var mouseDownCanMoveWindow: Bool { true }
}
