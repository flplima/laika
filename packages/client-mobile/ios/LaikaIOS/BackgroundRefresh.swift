import BackgroundTasks
import Foundation
import UserNotifications

/// Free-account push fallback — no APNs entitlement required. iOS wakes the
/// app opportunistically via BGAppRefreshTask (15min+ between runs, sometimes
/// much longer, never guaranteed); we poll `GET /api/events/poll` for
/// assistant messages the app hasn't seen and fire *local* notifications.
/// Tapping one opens the app; the SSE catch-up then shows the message.
/// Superseded by real APNs (PushTokenBox) once a paid team signs the app.
enum BackgroundRefresh {
    /// `<bundle id>.refresh`, listed in Info.plist's BGTaskSchedulerPermittedIdentifiers.
    static let taskIdentifier = (Bundle.main.bundleIdentifier ?? "laika") + ".refresh"

    // Same UserDefaults suite as NativeChatRuntime: the JS side persists
    // its SSE high-water mark there, so "what has the app already shown"
    // is readable from native code.
    private static let defaults = UserDefaults(suiteName: "app.laika.kv") ?? .standard
    private static let jsCursorKey = "laika.lastSeenEventId"
    private static let notifiedCursorKey = "app.push.lastNotifiedEventId"
    private static let apnsActiveKey = "app.push.apnsActive"

    /// Set from the AppDelegate's APNs registration callbacks. While APNs is
    /// delivering, this fallback stands down (no polls, no double notifies);
    /// if registration ever starts failing, it re-arms on the next launch.
    static func setApnsActive(_ active: Bool) {
        defaults.set(active, forKey: apnsActiveKey)
    }

    private static let maxIndividualNotifications = 3

    /// The server the app uses now (`LaikaConfig.apiBase`): the JS side's
    /// choice among `LAIKA_API_HOSTS`, or LAIKA_API_BASE in a Debug launch.
    static var apiBase: String {
        LaikaConfig.apiBase
    }

    /// Must run before the app finishes launching (AppDelegate).
    static func register() {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: taskIdentifier, using: nil) { task in
            guard let refresh = task as? BGAppRefreshTask else {
                task.setTaskCompleted(success: false)
                return
            }
            handle(refresh)
        }
    }

    /// Ask for the next wake-up. Call on every background transition and after
    /// each task run — submissions replace, so this is idempotent.
    static func schedule() {
        guard !defaults.bool(forKey: apnsActiveKey) else { return }
        let request = BGAppRefreshTaskRequest(identifier: taskIdentifier)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        try? BGTaskScheduler.shared.submit(request)
    }

    private static func handle(_ task: BGAppRefreshTask) {
        guard !defaults.bool(forKey: apnsActiveKey) else {
            task.setTaskCompleted(success: true)
            return
        }
        schedule() // keep the chain alive regardless of this run's outcome

        let jsCursor = defaults.string(forKey: jsCursorKey)
        let notified = defaults.string(forKey: notifiedCursorKey)
        guard let since = [jsCursor, notified].compactMap({ $0 }).max(),
              let url = URL(string: "\(apiBase)/events/poll?since=\(since)") else {
            task.setTaskCompleted(success: true)
            return
        }

        var req = URLRequest(url: url)
        Signer.sign(&req)
        let call = URLSession.shared.dataTask(with: req) { data, response, error in
            guard error == nil,
                  let data = data,
                  (response as? HTTPURLResponse)?.statusCode == 200 else {
                task.setTaskCompleted(success: false)
                return
            }
            notifyNewAssistantMessages(in: data)
            task.setTaskCompleted(success: true)
        }
        task.expirationHandler = { call.cancel() }
        call.resume()
    }

    private static func notifyNewAssistantMessages(in data: Data) {
        guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let events = root["events"] as? [[String: Any]] else { return }

        let messages: [(id: String, body: String)] = events.compactMap { event in
            guard event["type"] as? String == "MessageCreatedEvent",
                  let id = event["id"] as? String,
                  let eventData = event["data"] as? [String: Any],
                  eventData["role"] as? String == "assistant",
                  let content = eventData["content"] as? String else { return nil }
            return (id, content.count > 100 ? String(content.prefix(100)) + "…" : content)
        }

        if let cursor = root["cursor"] as? String {
            defaults.set(cursor, forKey: notifiedCursorKey)
        }
        guard !messages.isEmpty else { return }

        let center = UNUserNotificationCenter.current()
        if messages.count > maxIndividualNotifications {
            let content = UNMutableNotificationContent()
            content.title = "Laika"
            content.body = "\(messages.count) new messages"
            content.sound = .default
            center.add(UNNotificationRequest(identifier: messages.last!.id, content: content, trigger: nil))
            return
        }
        for message in messages {
            let content = UNMutableNotificationContent()
            content.title = "Laika"
            content.body = message.body
            content.sound = .default
            center.add(UNNotificationRequest(identifier: message.id, content: content, trigger: nil))
        }
    }
}
