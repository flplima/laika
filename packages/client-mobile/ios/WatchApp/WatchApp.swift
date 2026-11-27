import SwiftUI

@main
struct WatchApp: App {
    @State private var store = ChatStore()

    init() {
        // The link to the iPhone: it relays our API calls and shares its
        // signing key (see WatchBridge).
        WatchBridge.shared.activate()
    }

    var body: some Scene {
        WindowGroup {
            ChatView().environment(store)
                .task {
                    #if DEBUG
                    // Simulator smoke test: the watch's input sheet can't be
                    // driven from the host, so `WATCH_AUTOSEND=<text>` sends
                    // through the same path as the Talk field.
                    if let text = ProcessInfo.processInfo.environment["WATCH_AUTOSEND"] {
                        await store.send(text)
                    }
                    #endif
                }
        }
    }
}
