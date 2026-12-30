import Foundation
import JavaScriptCore
import UserNotifications

/// The buttons on a prompt's notification: an invitation's Answer, Later and
/// Not now, an approval's Approve and Deny, and whatever else the table has.
///
/// The categories and their buttons are generated from the table the server
/// uses (`PUSH_CATEGORIES`, `@laika/shared/push.categories`) into
/// `Generated/NotificationCategories.swift` (`npm run gen:swift`); nothing
/// about a category is written by hand here. The server sends a prompt's
/// push with one of them and, in `data`, the message id, its node and its
/// buttons (`pushPayloadFor`, server `plugins/push-subscriber.ts`). What is
/// posted is the prompt's own button, never the title shown here. Every
/// decision is made in JS (`src/platform/ios.notification-actions.ts`); this
/// file only hands over:
///
/// - A `foreground` action (Answer) opens the app and goes to the running JS
///   app, or waits in `NotificationActionInbox` until it has mounted.
/// - Any other action (Later, Not now, Approve, Deny) goes to the running JS
///   app, which posts the answer. With no app running, this bundle is
///   evaluated headless and asked for the request
///   (`__laikaNotificationRequest`), which is sent here, signed. A post that
///   fails (no network, not 2xx) shows a local notification saying so, with
///   the question, which opens the app at the chat: the prompt is still open
///   there. No action asks for the device to be unlocked (an approval
///   included: the owner's call).
enum NotificationActions {
    /// Registered at every launch, before any notification can arrive.
    static func registerCategories() {
        let categories = NotificationCategories.all.map { category in
            UNNotificationCategory(
                identifier: category.id,
                actions: category.actions.map { action in
                    var options: UNNotificationActionOptions = []
                    if action.foreground { options.insert(.foreground) }
                    if action.destructive { options.insert(.destructive) }
                    return UNNotificationAction(identifier: action.id, title: action.title, options: options)
                },
                intentIdentifiers: [],
                options: []
            )
        }
        UNUserNotificationCenter.current().setNotificationCategories(Set(categories))
    }

    /// A button of a category in the table (not the notification's body).
    static func isPromptAction(_ id: String) -> Bool {
        NotificationCategories.action(id) != nil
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
    /// `question`: the notification's text, for the notice when the answer
    /// could not be sent.
    @MainActor
    static func handle(
        userInfo: [AnyHashable: Any],
        actionId: String,
        question: String,
        completion: @escaping () -> Void
    ) {
        let info = json(userInfo)
        let messageId = messageId(of: userInfo)
        LogStore.shared.log("PUSH", "notification action \(actionId)")
        if NotificationCategories.action(actionId)?.foreground == true {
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
               if outcome == "post-failed" {
                   notifyAnswerFailed(messageId: messageId, question: question, then: finish)
               } else {
                   finish()
               }
           }) {
            return
        }
        postHeadless(userInfoJSON: info, actionId: actionId) { sent in
            if sent {
                finish()
            } else {
                notifyAnswerFailed(messageId: messageId, question: question, then: finish)
            }
        }
    }

    /// The prompt's message id in a notification's `userInfo` (`data.messageId`).
    static func messageId(of userInfo: [AnyHashable: Any]) -> String? {
        (userInfo["data"] as? [String: Any])?["messageId"] as? String
    }

    /// "Couldn't send your answer", with the question. Its body opens the app
    /// on the chat, where the prompt is still open. It carries the message id,
    /// so it goes once the prompt is answered (`DeliveredNotifications`).
    static func notifyAnswerFailed(messageId: String?, question: String, then: @escaping () -> Void) {
        let content = UNMutableNotificationContent()
        content.title = "Couldn't send your answer"
        content.body = question.isEmpty ? "Open Laika to answer." : question
        content.sound = .default
        if let messageId { content.userInfo = ["data": ["messageId": messageId]] }
        let request = UNNotificationRequest(
            identifier: "laika.answer-failed.\(messageId ?? UUID().uuidString)",
            content: content,
            trigger: nil
        )
        UNUserNotificationCenter.current().add(request) { error in
            if let error { LogStore.shared.log("PUSH", "answer-failed notice: \(error.localizedDescription)") }
            then()
        }
    }

    /// The app is not running: ask the bundle for the request, send it signed.
    /// `completion(false)` when it was not sent or not taken (no network, not
    /// 2xx); true when it was, or when there was nothing to send.
    @MainActor
    private static func postHeadless(
        userInfoJSON: String,
        actionId: String,
        completion: @escaping @Sendable (Bool) -> Void
    ) {
        guard let request = headlessRequest(userInfoJSON: userInfoJSON, actionId: actionId),
              let url = URL(string: request.url)
        else {
            LogStore.shared.log("PUSH", "notification action \(actionId): nothing to send")
            completion(true)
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
            completion(error == nil && (200..<300).contains(code))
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
