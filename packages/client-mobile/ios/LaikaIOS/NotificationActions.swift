import Foundation
import JavaScriptCore
import UserNotifications

/// The buttons on an invitation's notification: Answer, Later, Not now.
///
/// The server sends an invitation's push with one of two categories (with
/// and without Later) and, in `data`, the message id, its labels and its node
/// (`pushPayloadFor`, server `plugins/push-subscriber.ts`). Categories are
/// static, so the titles here are fixed English; what is posted is the label
/// the invitation has. Every decision is made in JS
/// (`src/platform/ios.notification-actions.ts`); this file only hands over:
///
/// - **Answer** (`.foreground`) opens the app and goes to the running JS app,
///   or waits in `NotificationActionInbox` until it has mounted.
/// - **Later** / **Not now** (background) go to the running JS app, which
///   posts the answer. With no app running, this bundle is evaluated headless
///   and asked for the request (`__laikaNotificationRequest`), which is sent
///   here, signed. A failed post loses nothing: the invitation is still open.
enum NotificationActions {
    static let inviteCategory = "LAIKA_CALL_INVITE"
    static let inviteNoSnoozeCategory = "LAIKA_CALL_INVITE_NO_SNOOZE"
    static let answer = "LAIKA_INVITE_ANSWER"
    static let snooze = "LAIKA_INVITE_SNOOZE"
    static let decline = "LAIKA_INVITE_DECLINE"

    /// Registered at every launch, before any notification can arrive.
    static func registerCategories() {
        let answerAction = UNNotificationAction(identifier: answer, title: "Answer", options: [.foreground])
        let snoozeAction = UNNotificationAction(identifier: snooze, title: "Later", options: [])
        let declineAction = UNNotificationAction(identifier: decline, title: "Not now", options: [])
        let withSnooze = UNNotificationCategory(
            identifier: inviteCategory,
            actions: [answerAction, snoozeAction, declineAction],
            intentIdentifiers: [],
            options: []
        )
        let withoutSnooze = UNNotificationCategory(
            identifier: inviteNoSnoozeCategory,
            actions: [answerAction, declineAction],
            intentIdentifiers: [],
            options: []
        )
        UNUserNotificationCenter.current().setNotificationCategories([withSnooze, withoutSnooze])
    }

    static func isInviteAction(_ id: String) -> Bool {
        id == answer || id == snooze || id == decline
    }

    /// The notification's `userInfo` as JSON, for JS.
    static func json(_ userInfo: [AnyHashable: Any]) -> String {
        let plain = Dictionary(uniqueKeysWithValues: userInfo.compactMap { key, value in
            (key as? String).map { ($0, value) }
        })
        guard
            JSONSerialization.isValidJSONObject(plain),
            let data = try? JSONSerialization.data(withJSONObject: plain),
            let text = String(data: data, encoding: .utf8)
        else { return "{}" }
        return text
    }

    /// Handles a pressed button; `completion` once nothing more needs the app.
    @MainActor
    static func handle(userInfo: [AnyHashable: Any], actionId: String, completion: @escaping () -> Void) {
        let info = json(userInfo)
        LogStore.shared.log("PUSH", "notification action \(actionId)")
        if actionId == answer {
            // The app is opening: the running JS app answers it, or takes it
            // once it has mounted.
            let handled = NativeChatRuntime.current?.notificationAction(
                userInfoJSON: info, actionId: actionId, done: { _ in }
            ) ?? false
            if !handled {
                let handover = (try? JSONSerialization.data(withJSONObject: ["userInfo": info, "actionId": actionId]))
                    .flatMap { String(data: $0, encoding: .utf8) }
                if let handover { NotificationActionInbox.shared.put(handover) }
            }
            completion()
            return
        }

        let once = Once(completion)
        let finish: @Sendable () -> Void = { once.fire() }
        // iOS gives a background action about 30 seconds.
        DispatchQueue.main.asyncAfter(deadline: .now() + 25) { finish() }
        if let runtime = NativeChatRuntime.current,
           runtime.notificationAction(userInfoJSON: info, actionId: actionId, done: { outcome in
               LogStore.shared.log("PUSH", "notification action \(actionId): \(outcome)")
               finish()
           }) {
            return
        }
        postHeadless(userInfoJSON: info, actionId: actionId, completion: finish)
    }

    /// The app is not running: ask the bundle for the request, send it signed.
    @MainActor
    private static func postHeadless(userInfoJSON: String, actionId: String, completion: @escaping () -> Void) {
        guard let request = headlessRequest(userInfoJSON: userInfoJSON, actionId: actionId),
              let url = URL(string: request.url)
        else {
            LogStore.shared.log("PUSH", "notification action \(actionId): nothing to send")
            completion()
            return
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = request.body.data(using: .utf8)
        Signer.sign(&req)
        URLSession.shared.dataTask(with: req) { _, response, error in
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            LogStore.shared.log(
                "PUSH",
                "notification action \(actionId): POST \(code) \(error?.localizedDescription ?? "")"
            )
            completion()
        }.resume()
    }

    /// Evaluates the bundle without mounting the app (`__LAIKA_HEADLESS__`).
    @MainActor
    private static func headlessRequest(userInfoJSON: String, actionId: String) -> (url: String, body: String)? {
        guard
            let bundleURL = Bundle.main.url(forResource: "laika.ios.bundle", withExtension: "js"),
            let bundleJS = try? String(contentsOf: bundleURL, encoding: .utf8),
            let ctx = JSContext()
        else { return nil }
        ctx.exceptionHandler = { _, exc in
            LogStore.shared.log("JS_ERROR", "headless: \(exc?.toString() ?? "unknown")")
        }
        ctx.setObject(true, forKeyedSubscript: "__LAIKA_HEADLESS__" as NSString)
        // Timers that never fire: nothing here waits on one.
        let setTimeoutBlock: @convention(block) (JSValue, Double) -> Int = { _, _ in 0 }
        let clearTimeoutBlock: @convention(block) (Int) -> Void = { _ in }
        ctx.setObject(setTimeoutBlock, forKeyedSubscript: "setTimeout" as NSString)
        ctx.setObject(clearTimeoutBlock, forKeyedSubscript: "clearTimeout" as NSString)
        let log: @convention(block) (String) -> Void = { LogStore.shared.log("JS", $0) }
        ctx.setObject(log, forKeyedSubscript: "__laikaLog" as NSString)
        ctx.evaluateScript("""
        globalThis.console = {
          log: (...a) => __laikaLog(a.map(String).join(" ")),
          info: (...a) => __laikaLog(a.map(String).join(" ")),
          warn: (...a) => __laikaLog(a.map(String).join(" ")),
          error: (...a) => __laikaLog(a.map(String).join(" ")),
          debug: () => {},
        };
        """)
        ctx.evaluateScript(bundleJS)

        let servers: [String: Any] = [
            "current": LaikaConfig.apiBase,
            "servers": LaikaConfig.apiBases + LaikaConfig.knownAPIBases,
            "nodeBases": LaikaConfig.serverNodes,
        ]
        guard
            let serversData = try? JSONSerialization.data(withJSONObject: servers),
            let serversJSON = String(data: serversData, encoding: .utf8),
            let fn = ctx.objectForKeyedSubscript("__laikaNotificationRequest"),
            !fn.isUndefined,
            let result = fn.call(withArguments: [userInfoJSON, actionId, serversJSON]),
            result.isString,
            let data = result.toString().data(using: .utf8),
            let request = try? JSONSerialization.jsonObject(with: data) as? [String: String],
            let url = request["url"],
            let body = request["body"]
        else { return nil }
        return (url, body)
    }
}

/// Calls its action once, on the main queue, however many times it is fired.
private final class Once: @unchecked Sendable {
    private var done = false
    private let action: () -> Void

    init(_ action: @escaping () -> Void) {
        self.action = action
    }

    func fire() {
        DispatchQueue.main.async {
            guard !self.done else { return }
            self.done = true
            self.action()
        }
    }
}
