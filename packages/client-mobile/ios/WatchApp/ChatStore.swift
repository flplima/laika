import Foundation
import Observation

struct ChatMessage: Codable, Identifiable, Equatable {
    let id: String
    let role: String
    let content: String
    var isUser: Bool { role == "user" }
}

/// The last few messages plus the poll cursor, persisted in UserDefaults so
/// the list is there the instant the app opens, before the first poll lands.
@MainActor
@Observable
final class ChatStore {
    private(set) var messages: [ChatMessage] = []
    private(set) var isSending = false
    private(set) var isWaitingForReply = false
    private(set) var error: String?

    private let client = ChatClient()
    private let defaults = UserDefaults.standard
    // Keyed by the configured servers (the first, which a switch between
    // them leaves alone: every server holds the same log), so a dev build
    // pointed at localhost never feeds its cursor to production (or the reverse).
    private let messagesKey = "watch.messages." + LaikaConfig.apiBases[0]
    private let cursorKey = "watch.cursor." + LaikaConfig.apiBases[0]
    private static let keep = 30
    /// A first launch has no cursor; start from a day ago.
    private static let firstSyncWindow: TimeInterval = 24 * 60 * 60

    private var cursor: String

    init() {
        cursor = defaults.string(forKey: cursorKey)
            ?? UUIDv7.floor(at: Date().addingTimeInterval(-Self.firstSyncWindow))
        if let data = defaults.data(forKey: messagesKey),
           let saved = try? JSONDecoder().decode([ChatMessage].self, from: data) {
            messages = saved
        }
    }

    func send(_ text: String) async {
        let content = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !content.isEmpty, !isSending else { return }
        isSending = true
        defer { isSending = false }
        do {
            let id = try await client.send(content)
            append([ChatMessage(id: id, role: "user", content: content)])
            error = nil
            await waitForReply(after: id)
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// Catch up with everything since the cursor, paging through big gaps.
    func refresh() async {
        do {
            for _ in 0..<10 {
                let page = try await client.poll(since: cursor)
                apply(page.events)
                cursor = page.cursor
                defaults.set(cursor, forKey: cursorKey)
                if page.events.count < ChatClient.pageSize { break }
            }
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// Skills usually answer within a few seconds; poll briskly until an
    /// assistant message newer than ours shows up, then fall back to the
    /// view's slower loop.
    private func waitForReply(after id: String) async {
        isWaitingForReply = true
        defer { isWaitingForReply = false }
        for _ in 0..<30 {
            await refresh()
            if messages.contains(where: { !$0.isUser && $0.id > id }) { return }
            try? await Task.sleep(for: .seconds(1))
        }
    }

    private func apply(_ events: [ChatClient.WireEvent]) {
        var incoming: [ChatMessage] = []
        for event in events {
            switch event.type {
            case "MessageCreatedEvent":
                guard let data = event.data, let content = data.content,
                      let role = data.role, role != "system" else { continue }
                incoming.append(ChatMessage(id: event.id, role: role, content: content))
            case "AppStateResetRequestedEvent":
                messages = []
                incoming = []
            default:
                continue
            }
        }
        append(incoming)
    }

    private func append(_ new: [ChatMessage]) {
        guard !new.isEmpty else {
            persist()
            return
        }
        var byId = Dictionary(messages.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        for message in new { byId[message.id] = message }
        messages = byId.values.sorted { $0.id < $1.id }.suffix(Self.keep)
        persist()
    }

    private func persist() {
        if let data = try? JSONEncoder().encode(messages) {
            defaults.set(data, forKey: messagesKey)
        }
    }
}
