import SwiftUI

struct ChatView: View {
    @Environment(ChatStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    @State private var draft = ""
    private static let composerId = "composer"

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                List {
                    ForEach(store.messages) { message in
                        MessageRow(message: message).id(message.id)
                    }
                    if store.isWaitingForReply {
                        ProgressView().frame(maxWidth: .infinity)
                    }
                    if let error = store.error {
                        Text(error).font(.footnote).foregroundStyle(.red)
                    }
                    // Tapping opens the system input sheet: dictation first,
                    // then Scribble and the keyboard. There is no on-device
                    // speech API on watchOS, so this is the voice path.
                    TextField("Talk", text: $draft)
                        .onSubmit(sendDraft)
                        .disabled(store.isSending)
                        .id(Self.composerId)
                }
                .onChange(of: [store.messages.last?.id, store.error]) {
                    withAnimation { proxy.scrollTo(Self.composerId, anchor: .bottom) }
                }
                .onAppear { proxy.scrollTo(Self.composerId, anchor: .bottom) }
            }
            .navigationTitle("Laika")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    NavigationLink { KeyView() } label: { Image(systemName: "key") }
                }
            }
        }
        // Poll while the app is on screen; watchOS suspends it otherwise.
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            while !Task.isCancelled {
                await store.refresh()
                try? await Task.sleep(for: .seconds(5))
            }
        }
    }

    private func sendDraft() {
        let text = draft
        draft = ""
        Task { await store.send(text) }
    }
}

private struct MessageRow: View {
    let message: ChatMessage

    var body: some View {
        Text(message.content)
            .font(.footnote)
            .frame(maxWidth: .infinity, alignment: message.isUser ? .trailing : .leading)
            .multilineTextAlignment(message.isUser ? .trailing : .leading)
            .foregroundStyle(message.isUser ? .secondary : .primary)
            .listRowBackground(Color.clear)
    }
}

/// With an auth domain configured (LaikaAuthDomain), the auth proxy only
/// accepts requests signed by a key it knows. The paired iPhone normally hands its key over
/// (WatchBridge); until it has, the watch signs with its own key, and this
/// screen shows the public half to compare or register.
private struct KeyView: View {
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                Text("Signing key").font(.headline)
                Text(Signer.publicKeyOpenSSH() ?? "Keychain unavailable")
                    .font(.system(size: 10, design: .monospaced))
                Text(ChatClient.apiBase).font(.footnote).foregroundStyle(.secondary)
            }
        }
    }
}
