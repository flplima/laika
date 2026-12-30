import Foundation
#if canImport(UIKit)
import UIKit
#endif
import UserNotifications

/// Hands APNs device tokens from the AppDelegate callbacks to whoever is
/// waiting on them (`ios.push.ts`). Registration is async and the
/// callback lands on the AppDelegate, so this box bridges the two: waiters
/// registered before the token arrives are resolved when it does; the result
/// is cached for later callers (tokens are stable within a launch).
final class PushTokenBox {
    static let shared = PushTokenBox()
    private let queue = DispatchQueue(label: "app.push.token")
    private var result: Result<String, Error>?
    private var waiters: [(Result<String, Error>) -> Void] = []

    func whenResolved(_ callback: @escaping (Result<String, Error>) -> Void) {
        queue.async {
            if let result = self.result {
                callback(result)
            } else {
                self.waiters.append(callback)
            }
        }
    }

    func resolve(_ newResult: Result<String, Error>) {
        queue.async {
            self.result = newResult
            let pending = self.waiters
            self.waiters = []
            pending.forEach { $0(newResult) }
        }
    }

    static func registerForPush(_ callback: @escaping ([String: Any]) -> Void) {
        #if targetEnvironment(simulator) || os(macOS)
        callback(["granted": false, "error": "Unsupported platform"])
        return
        #else
        UNUserNotificationCenter.current().requestAuthorization(
            options: [.alert, .badge, .sound]
        ) { granted, error in
            if let error = error {
                callback(["granted": false, "error": error.localizedDescription])
                return
            }
            guard granted else {
                callback(["granted": false])
                return
            }
            DispatchQueue.main.async {
                UIApplication.shared.registerForRemoteNotifications()
            }
            PushTokenBox.shared.whenResolved { result in
                switch result {
                case .success(let token):
                    callback(["granted": true, "deviceToken": token])
                case .failure(let err):
                    callback(["granted": true, "error": err.localizedDescription])
                }
            }
        }
        #endif
    }
}

/// A button pressed on an invitation's notification that waits for the JS
/// app to mount (Answer on a cold start): `ios.notification-actions.ts` takes
/// it once mounted (`__laikaTakeNotificationAction`). Only the newest waits.
final class NotificationActionInbox {
    static let shared = NotificationActionInbox()
    private let lock = NSLock()
    private var pending: String?

    /// `{"userInfo": "<the notification's userInfo as JSON>", "actionId": "…"}`.
    func put(_ handover: String) {
        lock.lock()
        pending = handover
        lock.unlock()
    }

    /// The waiting action, once; "" when there is none.
    func take() -> String {
        lock.lock()
        defer { lock.unlock() }
        let taken = pending ?? ""
        pending = nil
        return taken
    }
}

/// Takes the notifications of answered prompts off the lock screen. A
/// delivered notification belongs to a message when its identifier is the
/// message id (APNs makes the `apns-collapse-id` the request's identifier)
/// or its `userInfo` names it (`data.messageId`, which every prompt's push
/// and the "Couldn't send your answer" notice carry). Called for a withdraw
/// push (`data.withdraw`, AppDelegate) and by JS for each prompt it sees
/// answered (`__laikaWithdrawNotifications`, `mobile.app.ts`).
enum DeliveredNotifications {
    static func remove(messageIds: [String], completion: (@Sendable () -> Void)? = nil) {
        #if os(iOS)
        let wanted = Set(messageIds)
        guard !wanted.isEmpty else {
            completion?()
            return
        }
        let center = UNUserNotificationCenter.current()
        center.getDeliveredNotifications { delivered in
            let ids = delivered.compactMap { note -> String? in
                let request = note.request
                let data = request.content.userInfo["data"] as? [String: Any]
                let messageId = data?["messageId"] as? String
                if wanted.contains(request.identifier) || messageId.map(wanted.contains) == true {
                    return request.identifier
                }
                return nil
            }
            if !ids.isEmpty {
                center.removeDeliveredNotifications(withIdentifiers: ids)
                LogStore.shared.log("PUSH", "withdrew \(ids.count) notification(s)")
            }
            completion?()
        }
        #else
        completion?()
        #endif
    }

    /// `["<message id>", …]` as JSON, from JS.
    static func remove(json: String) {
        guard
            let data = json.data(using: .utf8),
            let ids = (try? JSONSerialization.jsonObject(with: data)) as? [String]
        else { return }
        remove(messageIds: ids)
    }
}
