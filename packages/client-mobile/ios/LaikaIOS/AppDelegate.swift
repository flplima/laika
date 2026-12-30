import UIKit
import UserNotifications

@main
class AppDelegate: UIResponder, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    var window: UIWindow?

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
    ) -> Bool {
        // Start a new device log session (laika_app_logs.txt).
        LogStore.shared.startNewRun()

        // Provision the signing key from a bundled seed if present: base64 of the
        // 32-byte Ed25519 seed of a key your auth proxy accepts.
        // The file is gitignored and only embedded in local dev builds. Absent it,
        // Signer generates a fresh key and logs its public half to register instead.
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
        // Share that key with the paired Apple Watch app.
        WatchBridge.shared.activate()

        UNUserNotificationCenter.current().delegate = self
        // The buttons of a prompt's notification (Generated/NotificationCategories.swift).
        NotificationActions.registerCategories()

        // Local-notification fallback: background refresh polls for assistant
        // messages when APNs isn't available (free-account builds).
        BackgroundRefresh.register()

        if let shortcutItem = launchOptions?[.shortcutItem] as? UIApplicationShortcutItem {
            _ = Self.handleShortcutItem(shortcutItem)
        }

        return true
    }

    static func makeRootViewController() -> UIViewController {
        let bundleJS: String
        if let jsBundleURL = Bundle.main.url(
            forResource: "laika.ios.bundle",
            withExtension: "js"
        ),
            let loaded = try? String(contentsOf: jsBundleURL, encoding: .utf8)
        {
            bundleJS = loaded
        } else {
            bundleJS = ""
        }
        return NativeChatViewController(bundleJS: bundleJS)
    }

    // MARK: UISceneSession Lifecycle (required by iOS 27 SDK)

    func application(
        _ application: UIApplication,
        configurationForConnecting connectingSceneSession: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        let config = UISceneConfiguration(
            name: "Default Configuration",
            sessionRole: connectingSceneSession.role
        )
        config.delegateClass = SceneDelegate.self
        return config
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        BackgroundRefresh.schedule()
    }

    // MARK: APNs registration callbacks → PushTokenBox

    func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        let token = deviceToken.map { String(format: "%02x", $0) }.joined()
        PushTokenBox.shared.resolve(.success(token))
        BackgroundRefresh.setApnsActive(true)
    }

    func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: Error
    ) {
        PushTokenBox.shared.resolve(.failure(error))
        BackgroundRefresh.setApnsActive(false)
    }

    // MARK: UNUserNotificationCenterDelegate

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound])
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        // The notification's body opens the app on the chat, as always; a
        // button on a prompt's is handled by NotificationActions.
        let actionId = response.actionIdentifier
        guard NotificationActions.isPromptAction(actionId) else {
            completionHandler()
            return
        }
        let content = response.notification.request.content
        let userInfo = content.userInfo
        let question = content.body
        Task { @MainActor in
            NotificationActions.handle(
                userInfo: userInfo,
                actionId: actionId,
                question: question,
                completion: completionHandler
            )
        }
    }

    // MARK: Background pushes

    /// A background push (`content-available`). `data.withdraw: <message id>`:
    /// that prompt was answered elsewhere, so its notification goes.
    func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any],
        fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
    ) {
        guard let withdraw = (userInfo["data"] as? [String: Any])?["withdraw"] as? String else {
            completionHandler(.noData)
            return
        }
        LogStore.shared.log("PUSH", "withdraw \(withdraw)")
        DeliveredNotifications.remove(messageIds: [withdraw]) {
            completionHandler(.newData)
        }
    }

    // MARK: Home Screen Quick Actions (Long Press Menu)

    func application(
        _ application: UIApplication,
        performActionFor shortcutItem: UIApplicationShortcutItem,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let handled = Self.handleShortcutItem(shortcutItem)
        completionHandler(handled)
    }

    static func handleShortcutItem(_ shortcutItem: UIApplicationShortcutItem) -> Bool {
        let feedback = UINotificationFeedbackGenerator()
        feedback.prepare()

        if shortcutItem.type.hasSuffix(".copylastrunlogs") {
            let logs = LogStore.shared.readLastRunLogs()
            UIPasteboard.general.string = logs
            feedback.notificationOccurred(.success)
            LogStore.shared.log("INFO", "Copied last run logs to clipboard via Quick Action (\(logs.components(separatedBy: "\n").count) lines)")
            return true
        }

        if shortcutItem.type.hasSuffix(".copyalllogs") {
            let logs = LogStore.shared.readAllLogs()
            UIPasteboard.general.string = logs
            feedback.notificationOccurred(.success)
            LogStore.shared.log("INFO", "Copied all logs to clipboard via Quick Action (\(logs.components(separatedBy: "\n").count) lines)")
            return true
        }

        return false
    }
}

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(
        _ scene: UIScene,
        willConnectTo session: UISceneSession,
        options connectionOptions: UIScene.ConnectionOptions
    ) {
        guard let windowScene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: windowScene)
        window.rootViewController = AppDelegate.makeRootViewController()
        window.makeKeyAndVisible()
        self.window = window

        if let shortcutItem = connectionOptions.shortcutItem {
            _ = AppDelegate.handleShortcutItem(shortcutItem)
        }
    }

    func sceneDidEnterBackground(_ scene: UIScene) {
        BackgroundRefresh.schedule()
    }

    func windowScene(
        _ windowScene: UIWindowScene,
        performActionFor shortcutItem: UIApplicationShortcutItem,
        completionHandler: @escaping (Bool) -> Void
    ) {
        completionHandler(AppDelegate.handleShortcutItem(shortcutItem))
    }
}
