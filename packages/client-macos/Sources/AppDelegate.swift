import AppKit
import UserNotifications

/// Lifecycle, the menu bar, and the one behaviour that makes this more than a
/// browser tab: **closing the window does not quit the app.**
///
/// The window hosts the native SwiftUI + JS runtime and a live SSE stream
/// on `/api/events`. Hiding the window on close keeps that stream alive, and
/// the app stays reachable from the Dock.
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuItemValidation,
    UNUserNotificationCenterDelegate
{
    private var browser: BrowserWindowController!
    private var debugControl: DebugControl?

    func applicationDidFinishLaunching(_ notification: Notification) {
        LogStore.shared.startNewRun()

        // Provision the signing key from a bundled seed if present, or fall back
        // to the user's ~/.ssh/id_ed25519 key (via Signer) or a generated keypair.
        if let url = Bundle.main.url(forResource: "laika-signing-seed", withExtension: "txt") ??
                     Bundle.main.url(forResource: "signing-seed", withExtension: "txt") ??
                     Bundle.main.url(forResource: "laika-signing-seed.txt", withExtension: nil),
           let b64 = try? String(contentsOf: url).trimmingCharacters(in: .whitespacesAndNewlines),
           let seed = Data(base64Encoded: b64) {
            Signer.importSeed(seed)
        }
        if let pub = Signer.publicKeyOpenSSH() {
            LogStore.shared.log("AUTH", "Active signing key: \(pub)")
        }

        UNUserNotificationCenter.current().delegate = self

        installMainMenu()
        browser = BrowserWindowController()
        browser.reveal()

        if DebugControl.isEnabled {
            let control = DebugControl(browser: browser)
            control.start()
            debugControl = control
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    /// Clicking the Dock icon while the window is hidden brings it back.
    func applicationShouldHandleReopen(
        _ sender: NSApplication,
        hasVisibleWindows flag: Bool
    ) -> Bool {
        browser.reveal()
        return true
    }

    // MARK: - UNUserNotificationCenterDelegate

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound])
    }

    // MARK: - Actions

    @objc private func openWindow() { browser.reveal() }
    @objc private func togglePinned() { browser.togglePinned() }
    @objc private func reload() { browser.reload() }
    @objc private func zoomIn() { browser.zoomIn() }
    @objc private func zoomOut() { browser.zoomOut() }
    @objc private func resetZoom() { browser.resetZoom() }
    @objc private func openInBrowser() { browser.openInDefaultBrowser() }
    @objc private func copyLastRunLogs() { browser.copyLastRunLogs() }
    @objc private func copyAllLogs() { browser.copyAllLogs() }

    // MARK: - NSMenuItemValidation

    /// AppKit asks before showing a menu, so the checkmark follows the window
    /// however it was pinned.
    func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        if menuItem.action == #selector(togglePinned) {
            menuItem.state = browser.isPinned ? .on : .off
        }
        return true
    }

    // MARK: - Main menu

    private func installMainMenu() {
        let mainMenu = NSMenu()

        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(
            withTitle: "About Laika",
            action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)),
            keyEquivalent: ""
        )
        appMenu.addItem(.separator())
        appMenu.addItem(
            withTitle: "Hide Laika", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h"
        )
        appMenu.addItem(.separator())
        appMenu.addItem(
            withTitle: "Quit Laika", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"
        )
        appItem.submenu = appMenu
        mainMenu.addItem(appItem)

        let editItem = NSMenuItem()
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(
            withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a"
        )
        editItem.submenu = editMenu
        mainMenu.addItem(editItem)

        let viewItem = NSMenuItem()
        let viewMenu = NSMenu(title: "View")
        viewMenu.addItem(withTitle: "Reconnect", action: #selector(reload), keyEquivalent: "r")
            .target = self
        viewMenu.addItem(.separator())
        viewMenu.addItem(
            withTitle: "Actual Size",
            action: #selector(resetZoom),
            keyEquivalent: "0"
        ).target = self
        let zoomInEquals = viewMenu.addItem(
            withTitle: "Zoom In",
            action: #selector(zoomIn),
            keyEquivalent: "="
        )
        zoomInEquals.target = self
        let zoomInPlus = NSMenuItem(
            title: "Zoom In",
            action: #selector(zoomIn),
            keyEquivalent: "+"
        )
        zoomInPlus.keyEquivalentModifierMask = [.command]
        zoomInPlus.isAlternate = true
        zoomInPlus.target = self
        viewMenu.addItem(zoomInPlus)
        viewMenu.addItem(
            withTitle: "Zoom Out",
            action: #selector(zoomOut),
            keyEquivalent: "-"
        ).target = self
        viewMenu.addItem(.separator())
        viewMenu.addItem(
            withTitle: "Copy Last Run Logs",
            action: #selector(copyLastRunLogs),
            keyEquivalent: "L"
        ).target = self
        viewMenu.addItem(
            withTitle: "Copy All Logs",
            action: #selector(copyAllLogs),
            keyEquivalent: ""
        ).target = self
        viewMenu.addItem(.separator())
        viewMenu.addItem(
            withTitle: "Open Web Visualizer in Browser",
            action: #selector(openInBrowser),
            keyEquivalent: "B"
        ).target = self
        viewItem.submenu = viewMenu
        mainMenu.addItem(viewItem)

        let windowItem = NSMenuItem()
        let windowMenu = NSMenu(title: "Window")
        windowMenu.addItem(
            withTitle: "Laika", action: #selector(openWindow), keyEquivalent: ""
        ).target = self
        let pinItem = windowMenu.addItem(
            withTitle: "Keep on Top", action: #selector(togglePinned), keyEquivalent: "t"
        )
        pinItem.keyEquivalentModifierMask = [.command, .option]
        pinItem.target = self
        windowMenu.addItem(.separator())
        windowMenu.addItem(
            withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w"
        )
        windowMenu.addItem(
            withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)),
            keyEquivalent: "m"
        )
        windowItem.submenu = windowMenu
        mainMenu.addItem(windowItem)
        NSApp.windowsMenu = windowMenu

        NSApp.mainMenu = mainMenu
    }
}
