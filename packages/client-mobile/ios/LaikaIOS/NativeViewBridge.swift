//
//  NativeViewBridge.swift
//  LaikaIOS
//
//  iOS Native Binding — SwiftUI + UIKit `UITextView` Bridge
//  Styled with the Gruvbox Dark palette and Paper Mono (https://paper.design/mono).
//

import Combine
import CoreText
import Foundation
@preconcurrency import JavaScriptCore
import SwiftUI
#if canImport(UIKit)
import UIKit
public typealias LaikaPlatformColor = UIColor
public typealias LaikaPlatformFont = UIFont
#elseif canImport(AppKit)
import AppKit
public typealias LaikaPlatformColor = NSColor
public typealias LaikaPlatformFont = NSFont
#endif

// MARK: - 0. Gruvbox Dark Palette & Paper Mono Typography
//
// The colours and the Paper Mono face names are generated from
// `packages/client/design/tokens.css` into `Generated/DesignTokens.swift`
// (`npm run gen:swift`). What follows is Swift-only: the UI scale, font
// registration and the weight → face lookup.

extension Gruvbox {
    public static var uiScale: CGFloat = 1.0
    private static var fontsRegistered = false

    public static func registerBundledFontsIfNeeded() {
        guard !fontsRegistered else { return }
        fontsRegistered = true
        for name in bundledFontNames {
            if let url = Bundle.main.url(forResource: name, withExtension: "ttf")
                ?? Bundle.main.url(forResource: name, withExtension: "ttf", subdirectory: "Fonts")
            {
                CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil)
            }
        }
    }

    public static func uiFont(size: CGFloat, weight: LaikaPlatformFont.Weight = .regular) -> LaikaPlatformFont {
        registerBundledFontsIfNeeded()
        let scaledSize = size * uiScale
        let psName: String
        switch weight {
        case .bold, .heavy, .black:
            psName = paperMonoBold
        case .semibold:
            psName = paperMonoSemiBold
        case .medium:
            psName = paperMonoMedium
        default:
            psName = paperMonoRegular
        }
        return LaikaPlatformFont(name: psName, size: scaledSize) ?? .monospacedSystemFont(ofSize: scaledSize, weight: weight)
    }

    public static func font(size: CGFloat, weight: Font.Weight = .regular) -> Font {
        registerBundledFontsIfNeeded()
        let scaledSize = size * uiScale
        let psName: String
        switch weight {
        case .bold, .heavy, .black:
            psName = paperMonoBold
        case .semibold:
            psName = paperMonoSemiBold
        case .medium:
            psName = paperMonoMedium
        default:
            psName = paperMonoRegular
        }
        return Font.custom(psName, fixedSize: scaledSize)
    }
}

// MARK: - 1. Decodable View Tree (`IosNativeNode`)
//
// The types and their decoding are generated from the Effect Schema in
// `packages/client/view/chat.ios-nodes.schema.ts` into
// `Generated/NativeViewNodes.swift` (`npm run gen:swift`). What follows is
// Swift-only: the conveniences SwiftUI and UIKit use.

extension AttributedHighlightSpan {
    public var nsRange: NSRange {
        NSRange(location: location, length: length)
    }
}

extension NativeQuestionOption: Identifiable {
    public var id: Int { onSelectHandlerId }
}

extension NativeIntentChip: Identifiable {}

extension NativeAttachmentChip: Identifiable {
    public var id: String { "\(kind):\(url):\(filename)" }
}

// MARK: - 2. JavaScriptCore Runtime Bridge (`NativeChatRuntime`)

@MainActor
public final class NativeChatRuntime: ObservableObject {
    @Published public private(set) var rootNode: IosNativeNode?
    @Published public var keyboardHeight: CGFloat = 0
    @Published public var isComposerFocused: Bool = false
    @Published public var uiScale: CGFloat = Gruvbox.uiScale
    public weak var composerTextView: LaikaComposerTextView?
    private let jsContext: JSContext
    private let kvStore = UserDefaults(suiteName: "app.laika.kv") ?? .standard
    private var cachedMsgKeys: [String]?
    private var nextTimerId = 1
    private var timers: [Int: DispatchWorkItem] = [:]

    /// The runtime on screen, for link taps that start in static view code.
    public private(set) static weak var current: NativeChatRuntime?

    public init(bundleJS: String, apiBaseUrl: String? = nil) {
        Gruvbox.registerBundledFontsIfNeeded()
        #if os(macOS)
        let savedScale = UserDefaults.standard.double(forKey: "laika.macos.uiScale")
        if savedScale >= 0.75 && savedScale <= 1.6 {
            Gruvbox.uiScale = CGFloat(savedScale)
            self.uiScale = CGFloat(savedScale)
        }
        #endif
        guard let ctx = JSContext() else {
            fatalError("Failed to initialize JavaScriptCore JSContext")
        }
        self.jsContext = ctx

        ctx.exceptionHandler = { _, exc in
            let msg = exc?.toString() ?? "unknown JS exception"
            let stack = exc?.objectForKeyedSubscript("stack")?.toString() ?? ""
            LogStore.shared.log("JS_ERROR", "\(msg) \(stack)")
        }

        // The server to start on, and the ordered list the JS server
        // directory chooses from (a single override is a one-server list).
        if let apiBaseUrl = apiBaseUrl {
            ctx.setObject(apiBaseUrl, forKeyedSubscript: "__LAIKA_API_BASE__" as NSString)
            ctx.setObject([apiBaseUrl], forKeyedSubscript: "__LAIKA_API_BASES__" as NSString)
        } else if let base = LaikaConfig.launchAPIBase ?? LaikaConfig.plistAPIBase {
            // No plist server either: the JS side picks its own default.
            ctx.setObject(base, forKeyedSubscript: "__LAIKA_API_BASE__" as NSString)
            ctx.setObject(LaikaConfig.apiBases, forKeyedSubscript: "__LAIKA_API_BASES__" as NSString)
        }

        // 1. Timers (`setTimeout` / `clearTimeout`) required by Effect's fiber scheduler and telemetry
        let setTimeoutBlock: @convention(block) (JSValue, Double) -> Int = { [weak self] fn, ms in
            guard let self = self else { return 0 }
            let id = self.nextTimerId
            self.nextTimerId += 1
            let delay = max(0, ms) / 1000.0
            let item = DispatchWorkItem { [weak self] in
                self?.timers.removeValue(forKey: id)
                fn.call(withArguments: [])
            }
            self.timers[id] = item
            DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: item)
            return id
        }
        let clearTimeoutBlock: @convention(block) (Int) -> Void = { [weak self] id in
            if let item = self?.timers.removeValue(forKey: id) {
                item.cancel()
            }
        }
        ctx.setObject(setTimeoutBlock, forKeyedSubscript: "setTimeout" as NSString)
        ctx.setObject(clearTimeoutBlock, forKeyedSubscript: "clearTimeout" as NSString)

        // 2. Console logging routed to LogStore
        let jsLog: @convention(block) (String, String) -> Void = { level, msg in
            LogStore.shared.log(level, msg)
        }
        ctx.setObject(jsLog, forKeyedSubscript: "__laikaLog" as NSString)
        ctx.evaluateScript("""
        globalThis.console = {
          log: (...a) => __laikaLog("JS", a.map(String).join(" ")),
          info: (...a) => __laikaLog("JS", a.map(String).join(" ")),
          warn: (...a) => __laikaLog("WARN", a.map(String).join(" ")),
          error: (...a) => __laikaLog("ERROR", a.map(String).join(" ")),
          debug: (...a) => __laikaLog("DEBUG", a.map(String).join(" "))
        };
        """)

        // 3. Install KVStorage backing onto globalThis.__laikaKvGet / GetMany / Set / Remove / Keys
        let kvGet: @convention(block) (String) -> String? = { [weak self] key in
            self?.kvStore.string(forKey: key)
        }
        let kvGetMany: @convention(block) ([String]) -> [Any] = { [weak self] keys in
            guard let self = self else { return [] }
            return keys.map { key in
                if let val = self.kvStore.string(forKey: key) {
                    return val as Any
                }
                return NSNull()
            }
        }
        let kvSet: @convention(block) (String, String) -> Void = { [weak self] key, val in
            guard let self = self else { return }
            self.kvStore.set(val, forKey: key)
            if key.hasPrefix("msg:"), var cached = self.cachedMsgKeys {
                if !cached.contains(key) {
                    cached.append(key)
                    cached.sort()
                    self.cachedMsgKeys = cached
                }
            }
        }
        let kvRemove: @convention(block) (String) -> Void = { [weak self] key in
            guard let self = self else { return }
            self.kvStore.removeObject(forKey: key)
            if key.hasPrefix("msg:") {
                self.cachedMsgKeys?.removeAll { $0 == key }
            }
        }
        let kvKeys: @convention(block) (String) -> [String] = { [weak self] prefix in
            guard let self = self else { return [] }
            if prefix == "msg:", let cached = self.cachedMsgKeys {
                return cached
            }
            let dict = self.kvStore.dictionaryRepresentation()
            let sorted = dict.keys.filter { $0.hasPrefix(prefix) }.sorted()
            if prefix == "msg:" {
                self.cachedMsgKeys = sorted
            }
            return sorted
        }
        ctx.setObject(kvGet, forKeyedSubscript: "__laikaKvGet" as NSString)
        ctx.setObject(kvGetMany, forKeyedSubscript: "__laikaKvGetMany" as NSString)
        ctx.setObject(kvSet, forKeyedSubscript: "__laikaKvSet" as NSString)
        ctx.setObject(kvRemove, forKeyedSubscript: "__laikaKvRemove" as NSString)
        ctx.setObject(kvKeys, forKeyedSubscript: "__laikaKvKeys" as NSString)

        // 4. Native SSE, Push, Device & Signed HTTP Bridge (`SSEManager` + `PushTokenBox` + `Signer`)
        let sseOpen: @convention(block) (String, String) -> Void = { streamId, url in
            SSEManager.shared.open(streamId, url)
        }
        let sseClose: @convention(block) (String) -> Void = { streamId in
            SSEManager.shared.close(streamId)
        }
        let ssePost: @convention(block) (String, String, JSValue) -> Void = { urlString, body, callback in
            LogStore.shared.log("SSE", "post URL: \(urlString)")
            guard let url = URL(string: urlString) else {
                DispatchQueue.main.async { _ = callback.call(withArguments: [NSNull()]) }
                return
            }
            var req = URLRequest(url: url)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            Signer.sign(&req)
            req.httpBody = body.data(using: .utf8)
            URLSession.shared.dataTask(with: req) { data, response, error in
                let code = (response as? HTTPURLResponse)?.statusCode ?? 0
                LogStore.shared.log("SSE", "post status: \(code) error: \(error?.localizedDescription ?? "none")")
                let str = data.flatMap { String(data: $0, encoding: .utf8) }
                DispatchQueue.main.async {
                    if let str = str, (200..<300).contains(code) {
                        _ = callback.call(withArguments: [str])
                    } else {
                        _ = callback.call(withArguments: [NSNull()])
                    }
                }
            }.resume()
        }
        let pushRegister: @convention(block) (JSValue) -> Void = { callback in
            PushTokenBox.registerForPush { result in
                DispatchQueue.main.async {
                    _ = callback.call(withArguments: [result])
                }
            }
        }
        // `body` arrives as a JSValue, not a `String?`: bridged to an optional
        // string, a JS `null` becomes the text "null", and a GET that carries a
        // body fails in URLSession ("resource exceeds maximum size").
        let nativeFetch: @convention(block) (String, String, JSValue, JSValue, JSValue) -> Void = { urlString, method, bodyValue, resolve, reject in
            let body: String? = bodyValue.isString ? bodyValue.toString() : nil
            guard let url = URL(string: urlString) else {
                DispatchQueue.main.async { _ = reject.call(withArguments: ["Invalid URL: \(urlString)"]) }
                return
            }
            var req = URLRequest(url: url)
            req.httpMethod = method
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            Signer.sign(&req)
            if let body = body {
                req.httpBody = body.data(using: .utf8)
            }
            URLSession.shared.dataTask(with: req) { data, response, error in
                if let error = error {
                    DispatchQueue.main.async { _ = reject.call(withArguments: [error.localizedDescription]) }
                    return
                }
                let http = response as? HTTPURLResponse
                let code = http?.statusCode ?? 0
                let text = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                let contentType = http?.value(forHTTPHeaderField: "Content-Type") ?? ""
                DispatchQueue.main.async {
                    _ = resolve.call(withArguments: [code, text, contentType])
                }
            }.resume()
        }
        ctx.setObject(sseOpen, forKeyedSubscript: "__laikaSseOpen" as NSString)
        ctx.setObject(sseClose, forKeyedSubscript: "__laikaSseClose" as NSString)
        ctx.setObject(ssePost, forKeyedSubscript: "__laikaSsePost" as NSString)
        ctx.setObject(pushRegister, forKeyedSubscript: "__laikaPushRegister" as NSString)
        ctx.setObject(nativeFetch, forKeyedSubscript: "__laikaNativeFetch" as NSString)

        // Live voice calls (`CallManager`, CallModule.swift): sockets, microphone
        // and speaker stay in Swift; JS sees text frames (`ios.call-audio.ts`).
        let callOpen: @convention(block) (String, String) -> Void = { id, url in
            CallManager.shared.open(id, url)
        }
        let callSend: @convention(block) (String, String) -> Void = { id, text in
            CallManager.shared.send(id, text)
        }
        let callClose: @convention(block) (String) -> Void = { id in
            CallManager.shared.close(id)
        }
        let callStartAudio: @convention(block) (JSValue) -> Void = { done in
            CallManager.shared.startAudio { problem in
                _ = done.call(withArguments: [problem.map { $0 as Any } ?? NSNull()])
            }
        }
        let callStopAudio: @convention(block) () -> Void = { CallManager.shared.stopAudio() }
        let callSetSending: @convention(block) (Bool) -> Void = { CallManager.shared.setSending($0) }
        let callSetPlaying: @convention(block) (Bool) -> Void = { CallManager.shared.setPlaying($0) }
        let callFlush: @convention(block) () -> Void = { CallManager.shared.flush() }
        let callWhenIdle: @convention(block) (JSValue) -> Void = { then in
            CallManager.shared.whenIdle { _ = then.call(withArguments: []) }
        }
        let callRelease: @convention(block) () -> Void = { CallManager.shared.release() }
        ctx.setObject(callOpen, forKeyedSubscript: "__laikaCallOpen" as NSString)
        ctx.setObject(callSend, forKeyedSubscript: "__laikaCallSend" as NSString)
        ctx.setObject(callClose, forKeyedSubscript: "__laikaCallClose" as NSString)
        ctx.setObject(callStartAudio, forKeyedSubscript: "__laikaCallStartAudio" as NSString)
        ctx.setObject(callStopAudio, forKeyedSubscript: "__laikaCallStopAudio" as NSString)
        ctx.setObject(callSetSending, forKeyedSubscript: "__laikaCallSetSending" as NSString)
        ctx.setObject(callSetPlaying, forKeyedSubscript: "__laikaCallSetPlaying" as NSString)
        ctx.setObject(callFlush, forKeyedSubscript: "__laikaCallFlush" as NSString)
        ctx.setObject(callWhenIdle, forKeyedSubscript: "__laikaCallWhenIdle" as NSString)
        ctx.setObject(callRelease, forKeyedSubscript: "__laikaCallRelease" as NSString)

        // Voice messages (`RecorderManager`, RecorderModule.swift): the
        // microphone, the m4a file and its upload stay in Swift.
        let recorderStart: @convention(block) (String, JSValue) -> Void = { id, done in
            RecorderManager.shared.start(id) { problem in
                _ = done.call(withArguments: [problem.map { $0 as Any } ?? NSNull()])
            }
        }
        let recorderStop: @convention(block) (String, JSValue) -> Void = { id, done in
            RecorderManager.shared.stop(id) { clip in
                _ = done.call(withArguments: [clip.map { $0 as Any } ?? NSNull()])
            }
        }
        let recorderCancel: @convention(block) (String) -> Void = { RecorderManager.shared.cancel($0) }
        let recorderDiscard: @convention(block) (String) -> Void = { RecorderManager.shared.discard($0) }
        let recorderUpload: @convention(block) (String, String, JSValue) -> Void = { id, url, done in
            RecorderManager.shared.upload(id, url) { status, body in
                _ = done.call(withArguments: [status, body])
            }
        }
        ctx.setObject(recorderStart, forKeyedSubscript: "__laikaRecorderStart" as NSString)
        ctx.setObject(recorderStop, forKeyedSubscript: "__laikaRecorderStop" as NSString)
        ctx.setObject(recorderCancel, forKeyedSubscript: "__laikaRecorderCancel" as NSString)
        ctx.setObject(recorderDiscard, forKeyedSubscript: "__laikaRecorderDiscard" as NSString)
        ctx.setObject(recorderUpload, forKeyedSubscript: "__laikaRecorderUpload" as NSString)

        ctx.evaluateScript("""
        (function() {
          const sseListeners = new Set();
          const callListeners = new Set();
          globalThis.__laikaEmitCall = function(id, kind, payload) {
            for (const fn of Array.from(callListeners)) {
              try { fn(id, kind, payload); } catch (e) { console.error(e); }
            }
          };
          globalThis.__laikaEmitSse = function(sid, kind, payload, isB64) {
            for (const fn of Array.from(sseListeners)) {
              try { fn(sid, kind, payload, isB64); } catch (e) { console.error(e); }
            }
          };
          globalThis.NativeModules = {
            SSE: {
              open: function(sid, url) { __laikaSseOpen(sid, url); },
              close: function(sid) { __laikaSseClose(sid); },
              post: function(url, body, cb) { __laikaSsePost(url, body, cb || function(){}); },
              addListener: function(nameOrFn, maybeFn) {
                const fn = typeof maybeFn === 'function' ? maybeFn : nameOrFn;
                if (typeof fn === 'function') sseListeners.add(fn);
              },
              removeListener: function(nameOrFn, maybeFn) {
                const fn = typeof maybeFn === 'function' ? maybeFn : nameOrFn;
                sseListeners.delete(fn);
              }
            },
            Push: {
              registerForPush: function(cb) { __laikaPushRegister(cb || function(){}); }
            },
            Call: {
              open: function(id, url) { __laikaCallOpen(String(id), String(url)); },
              send: function(id, text) { __laikaCallSend(String(id), String(text)); },
              close: function(id) { __laikaCallClose(String(id)); },
              startAudio: function(done) { __laikaCallStartAudio(done); },
              stopAudio: function() { __laikaCallStopAudio(); },
              setSending: function(on) { __laikaCallSetSending(!!on); },
              setPlaying: function(on) { __laikaCallSetPlaying(!!on); },
              flush: function() { __laikaCallFlush(); },
              whenIdle: function(then) { __laikaCallWhenIdle(then); },
              release: function() { __laikaCallRelease(); },
              addListener: function(fn) { if (typeof fn === 'function') callListeners.add(fn); },
              removeListener: function(fn) { callListeners.delete(fn); }
            },
            Recorder: {
              start: function(id, done) { __laikaRecorderStart(String(id), done); },
              stop: function(id, done) { __laikaRecorderStop(String(id), done); },
              cancel: function(id) { __laikaRecorderCancel(String(id)); },
              discard: function(id) { __laikaRecorderDiscard(String(id)); },
              upload: function(id, url, done) { __laikaRecorderUpload(String(id), String(url), done); }
            },
            Device: {
              copyToClipboard: function(_t, cb) { if (cb) cb(); }
            }
          };
          globalThis.fetch = function(url, init) {
            const method = (init && init.method) || "GET";
            const body = (init && typeof init.body === "string") ? init.body : null;
            return new Promise(function(resolve, reject) {
              __laikaNativeFetch(String(url), method, body, function(status, text, contentType) {
                const type = contentType || "";
                resolve({
                  ok: status >= 200 && status < 300,
                  status: status,
                  headers: {
                    get: function(name) {
                      return String(name).toLowerCase() === "content-type" && type ? type : null;
                    }
                  },
                  text: function() { return Promise.resolve(text); },
                  json: function() {
                    try { return Promise.resolve(JSON.parse(text)); }
                    catch (e) { return Promise.reject(e); }
                  }
                });
              }, function(err) {
                reject(new Error(String(err)));
              });
            });
          };
        })();
        """)

        SSEManager.shared.jsEventHandler = { [weak self] sid, kind, payload, isB64 in
            DispatchQueue.main.async {
                _ = self?.jsContext
                    .objectForKeyedSubscript("__laikaEmitSse")?
                    .call(withArguments: [sid, kind, payload, isB64])
            }
        }

        CallManager.shared.jsEventHandler = { [weak self] id, kind, payload in
            _ = self?.jsContext
                .objectForKeyedSubscript("__laikaEmitCall")?
                .call(withArguments: [id, kind, payload])
        }

        // 5. Register `__laikaOnRender(jsonString)` callback invoked by the JS runtime
        let onRender: @convention(block) (String) -> Void = { [weak self] json in
            guard let data = json.data(using: .utf8),
                  let decoded = try? JSONDecoder().decode(IosNativeNode.self, from: data)
            else { return }
            if Thread.isMainThread {
                var tx = Transaction()
                tx.disablesAnimations = true
                withTransaction(tx) {
                    self?.rootNode = decoded
                }
            } else {
                Task { @MainActor in
                    var tx = Transaction()
                    tx.disablesAnimations = true
                    withTransaction(tx) {
                        self?.rootNode = decoded
                    }
                }
            }
        }
        ctx.setObject(onRender, forKeyedSubscript: "__laikaOnRender" as NSString)
        // An invitation's notification button waiting for the app to mount.
        let takeNotificationAction: @convention(block) () -> String = {
            NotificationActionInbox.shared.take()
        }
        ctx.setObject(takeNotificationAction, forKeyedSubscript: "__laikaTakeNotificationAction" as NSString)
        // Answered prompts: their delivered notifications go (PushModule.swift).
        let withdrawNotifications: @convention(block) (String) -> Void = { json in
            DeliveredNotifications.remove(json: json)
        }
        ctx.setObject(withdrawNotifications, forKeyedSubscript: "__laikaWithdrawNotifications" as NSString)
        ctx.evaluateScript(bundleJS)
        NativeChatRuntime.current = self
    }

    /// A button pressed on a prompt's notification, handed to JS
    /// (`ios.notification-actions.ts`). False while the app has not mounted
    /// yet; `done` gets JS's outcome otherwise.
    public func notificationAction(
        userInfoJSON: String,
        actionId: String,
        done: @escaping (String) -> Void
    ) -> Bool {
        guard
            let fn = jsContext.objectForKeyedSubscript("__laikaNotificationAction"),
            !fn.isUndefined
        else { return false }
        let callback: @convention(block) (JSValue) -> Void = { outcome in
            done(outcome.toString() ?? "")
        }
        fn.call(withArguments: [
            userInfoJSON,
            actionId,
            JSValue(object: callback, in: jsContext) as Any,
        ])
        return true
    }

    /// A tapped link, offered to JS first (`openLink` in `chat.ios-runtime.ts`):
    /// true when it opened in the app's sheet, false when it opens outside.
    public func openLink(_ url: String, title: String?) -> Bool {
        guard
            let fn = jsContext.objectForKeyedSubscript("__laikaOpenLink"),
            !fn.isUndefined,
            let result = fn.call(withArguments: [url, title.map { $0 as Any } ?? NSNull()])
        else { return false }
        return result.isBoolean && result.toBool()
    }

    public func dispatchTap(_ handlerId: Int) {
        jsContext
            .objectForKeyedSubscript("__laikaDispatchTap")?
            .call(withArguments: [handlerId])
    }

    public func dispatchInput(_ handlerId: Int, text: String) {
        jsContext
            .objectForKeyedSubscript("__laikaDispatchInput")?
            .call(withArguments: [handlerId, text])
    }

    public func loadOlder() {
        jsContext
            .objectForKeyedSubscript("__laikaLoadOlder")?
            .call(withArguments: [])
    }

    public func appForeground() {
        jsContext
            .objectForKeyedSubscript("__laikaAppForeground")?
            .call(withArguments: [])
    }

    /// Off screen: the chat's stream closes and stays closed until
    /// `appForeground`, so the server sees the device away and pushes to it
    /// (`APP_BACKGROUNDED`). A call's socket is its own and keeps going.
    public func appBackground() {
        jsContext
            .objectForKeyedSubscript("__laikaAppBackground")?
            .call(withArguments: [])
    }

    /// Development control (`__laikaDebug` in `chat.ios-runtime.ts`):
    /// `send`, `tap`, `draft` or `state`. Returns the JS side's JSON string, or nil
    /// when the runtime has not mounted. Call on the main thread, like every
    /// other entry into the JS context.
    public func debugCall(_ command: String, _ argument: String?) -> String? {
        guard
            let debug = jsContext.objectForKeyedSubscript("__laikaDebug"),
            !debug.isUndefined,
            let fn = debug.objectForKeyedSubscript(command),
            !fn.isUndefined
        else { return nil }
        let args: [Any] = argument.map { [$0] } ?? []
        guard let result = fn.call(withArguments: args), result.isString else {
            return nil
        }
        return result.toString()
    }

    public func setUiScale(_ next: CGFloat) {
        let clamped = (min(max(next, 0.75), 1.6) * 100).rounded() / 100
        guard abs(clamped - uiScale) > 0.001 else { return }
        Gruvbox.uiScale = clamped
        uiScale = clamped
        #if os(macOS)
        UserDefaults.standard.set(Double(clamped), forKey: "laika.macos.uiScale")
        composerTextView?.refreshTypography()
        #endif
    }
}

// MARK: - 3. Native UIKit / AppKit Composer with `NSAttributedString` Intention Pills

#if canImport(UIKit)
public final class LaikaComposerTextView: UITextView {
    /// Sticky focus by default (parity with previous `LaikaTextView` in `TextInput.m`):
    /// keeps the virtual keyboard up when tapping Send or interacting with chips, and
    /// only resigns when `dismissKeyboardByGesture()` sets `allowResignFocus = true`.
    public var allowResignFocus: Bool = false
    public var onFocusChange: ((Bool) -> Void)?
    public let placeholderLabel = UILabel()

    override public init(frame: CGRect, textContainer: NSTextContainer?) {
        super.init(frame: frame, textContainer: textContainer)
        placeholderLabel.font = Gruvbox.uiFont(size: 17)
        placeholderLabel.textColor = Gruvbox.uiMuted
        placeholderLabel.isUserInteractionEnabled = false
        // One line, cut short, however narrow the field is at rest.
        placeholderLabel.numberOfLines = 1
        placeholderLabel.lineBreakMode = .byTruncatingTail
        addSubview(placeholderLabel)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override public var canBecomeFirstResponder: Bool {
        true
    }

    override public var canResignFirstResponder: Bool {
        allowResignFocus ? super.canResignFirstResponder : false
    }

    public func updatePlaceholder(_ placeholder: String) {
        if placeholderLabel.text != placeholder {
            placeholderLabel.text = placeholder
        }
        placeholderLabel.isHidden = !text.isEmpty
    }

    public func focusComposer() {
        allowResignFocus = false
        guard window != nil else { return }
        if !isFirstResponder {
            _ = becomeFirstResponder()
        } else {
            reloadInputViews()
        }
        onFocusChange?(isFirstResponder)
    }

    public func dismissKeyboardByGesture() {
        allowResignFocus = true
        if isFirstResponder {
            _ = resignFirstResponder()
        }
        onFocusChange?(false)
    }

    override public func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
        super.touchesEnded(touches, with: event)
        focusComposer()
    }

    override public func layoutSubviews() {
        super.layoutSubviews()
        placeholderLabel.frame = CGRect(
            x: 2,
            y: DockMetrics.textInset,
            width: max(0, bounds.width - 4),
            height: 22
        )
        // Text that fits is never left scrolled (the field grows a moment
        // after the line that made it grow).
        if contentSize.height <= bounds.height + 0.5, contentOffset.y != 0 {
            contentOffset.y = 0
        }
    }

    // It never takes the focus by itself: the chat opens with no keyboard,
    // and the field is focused only by a tap in it.
}

public struct AttributedComposerInputView: UIViewRepresentable {
    public let runtime: NativeChatRuntime
    public let draft: String
    public let placeholder: String
    public let highlightSpans: [AttributedHighlightSpan]
    public let isFocused: Bool
    public let onInput: (String) -> Void
    public let onTapSpan: (Int) -> Void
    public var onSubmit: (() -> Void)? = nil

    public func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }

    public func makeUIView(context: Context) -> LaikaComposerTextView {
        let tv = LaikaComposerTextView()
        tv.delegate = context.coordinator
        // Always on: past its highest size the text scrolls. SwiftUI asks for
        // several widths, so switching it while measuring left it wrong.
        tv.isScrollEnabled = true
        tv.showsVerticalScrollIndicator = false
        tv.backgroundColor = .clear
        tv.font = Gruvbox.uiFont(size: 17)
        tv.textColor = Gruvbox.uiForeground
        tv.tintColor = Gruvbox.uiPrimary
        tv.textContainerInset = UIEdgeInsets(
            top: DockMetrics.textInset, left: 2, bottom: DockMetrics.textInset, right: 2)
        tv.textContainer.lineFragmentPadding = 0
        tv.keyboardAppearance = .dark
        tv.onFocusChange = { [weak runtime] focused in
            if runtime?.isComposerFocused != focused {
                withAnimation(.timingCurve(0.22, 1.0, 0.36, 1.0, duration: 0.22)) {
                    runtime?.isComposerFocused = focused
                }
            }
        }
        tv.updatePlaceholder(placeholder)
        runtime.composerTextView = tv

        let tap = UITapGestureRecognizer(
            target: context.coordinator,
            action: #selector(Coordinator.handleTap(_:))
        )
        tap.cancelsTouchesInView = false
        tap.delegate = context.coordinator
        tv.addGestureRecognizer(tap)
        return tv
    }

    @available(iOS 16.0, *)
    public func sizeThatFits(
        _ proposal: ProposedViewSize,
        uiView: LaikaComposerTextView,
        context: Context
    ) -> CGSize? {
        let width = max(proposal.width ?? 240, 120)
        // One row, focused or not: it grows only with its text.
        let minHeight: CGFloat = DockMetrics.textHeight
        let maxHeight: CGFloat = 116
        let fitting = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        return CGSize(width: width, height: min(max(ceil(fitting.height), minHeight), maxHeight))
    }

    public func updateUIView(_ uiView: LaikaComposerTextView, context: Context) {
        context.coordinator.parent = self
        if runtime.composerTextView !== uiView {
            runtime.composerTextView = uiView
        }
        uiView.updatePlaceholder(placeholder)
        guard uiView.markedTextRange == nil else { return }
        guard context.coordinator.lastDraft != draft
            || context.coordinator.lastSpans != highlightSpans
            || uiView.attributedText.string != draft
        else { return }

        context.coordinator.lastDraft = draft
        context.coordinator.lastSpans = highlightSpans

        let attributed = NSMutableAttributedString(
            string: draft,
            attributes: [
                .font: Gruvbox.uiFont(size: 17),
                .foregroundColor: Gruvbox.uiForeground
            ]
        )

        let utf16Len = (draft as NSString).length
        for span in highlightSpans {
            let range = span.nsRange
            guard range.location >= 0, NSMaxRange(range) <= utf16Len else { continue }
            attributed.addAttributes(
                [
                    .backgroundColor: Gruvbox.uiPrimary.withAlphaComponent(0.22),
                    .foregroundColor: Gruvbox.uiForeground
                ],
                range: range
            )
        }

        let selected = uiView.selectedRange
        // A cursor at the end stays there when the draft grows (a hashtag
        // picked from the suggestions).
        let wasAtEnd = selected.location == (uiView.attributedText.string as NSString).length
        uiView.attributedText = attributed
        uiView.updatePlaceholder(placeholder)
        if !wasAtEnd && NSMaxRange(selected) <= utf16Len {
            uiView.selectedRange = selected
        }
        uiView.scrollRangeToVisible(uiView.selectedRange)
    }

    public final class Coordinator: NSObject, UITextViewDelegate, UIGestureRecognizerDelegate {
        var parent: AttributedComposerInputView
        var lastDraft: String?
        var lastSpans: [AttributedHighlightSpan] = []

        init(_ parent: AttributedComposerInputView) {
            self.parent = parent
        }

        public func gestureRecognizer(
            _ gestureRecognizer: UIGestureRecognizer,
            shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
        ) -> Bool {
            true
        }

        public func textViewDidBeginEditing(_ textView: UITextView) {
            (textView as? LaikaComposerTextView)?.allowResignFocus = false
            if !parent.runtime.isComposerFocused {
                withAnimation(.timingCurve(0.22, 1.0, 0.36, 1.0, duration: 0.22)) {
                    parent.runtime.isComposerFocused = true
                }
            }
        }

        public func textViewDidEndEditing(_ textView: UITextView) {
            if parent.runtime.isComposerFocused {
                withAnimation(.timingCurve(0.22, 1.0, 0.36, 1.0, duration: 0.22)) {
                    parent.runtime.isComposerFocused = false
                }
            }
        }

        public func textViewDidChange(_ textView: UITextView) {
            lastDraft = textView.text ?? ""
            (textView as? LaikaComposerTextView)?.updatePlaceholder(parent.placeholder)
            parent.onInput(textView.text ?? "")
        }

        @objc func handleTap(_ recognizer: UITapGestureRecognizer) {
            guard let tv = recognizer.view as? LaikaComposerTextView else { return }
            tv.focusComposer()
            guard !parent.highlightSpans.isEmpty else { return }
            let location = recognizer.location(in: tv)
            let charIndex = tv.layoutManager.characterIndex(
                for: location,
                in: tv.textContainer,
                fractionOfDistanceBetweenInsertionPoints: nil
            )
            for span in parent.highlightSpans {
                if NSLocationInRange(charIndex, span.nsRange) {
                    parent.onTapSpan(span.onTapHandlerId)
                    return
                }
            }
        }
    }
}

// MARK: - 4. Native iOS Glass

public struct NativeGlassBackground: UIViewRepresentable {
    public let tint: UIColor
    public let useNativeGlass: Bool

    public init(tint: UIColor, useNativeGlass: Bool = true) {
        self.tint = tint
        self.useNativeGlass = useNativeGlass
    }

    public func makeUIView(context: Context) -> UIVisualEffectView {
        let effect: UIVisualEffect
        if useNativeGlass, #available(iOS 26.0, *) {
            let glass = UIGlassEffect(style: .regular)
            glass.tintColor = tint
            effect = glass
        } else {
            effect = UIBlurEffect(style: .systemThinMaterialDark)
        }
        let view = UIVisualEffectView(effect: effect)
        view.overrideUserInterfaceStyle = .dark
        view.isUserInteractionEnabled = false
        return view
    }

    public func updateUIView(_ uiView: UIVisualEffectView, context: Context) {}
}


#elseif canImport(AppKit)

public final class LaikaComposerTextView: NSTextView {
    public var allowResignFocus: Bool = false
    public var onFocusChange: ((Bool) -> Void)?
    public var onSubmitCommand: (() -> Void)?
    public var onTapCharacterIndex: ((Int) -> Bool)?
    public var placeholderText: String = "" {
        didSet {
            if oldValue != placeholderText {
                needsDisplay = true
            }
        }
    }

    public func updatePlaceholder(_ placeholder: String) {
        placeholderText = placeholder
        needsDisplay = true
    }

    public func refreshTypography() {
        let nextFont = Gruvbox.uiFont(size: 17)
        font = nextFont
        if let storage = textStorage, storage.length > 0 {
            storage.addAttribute(
                .font,
                value: nextFont,
                range: NSRange(location: 0, length: storage.length)
            )
        }
        needsLayout = true
        needsDisplay = true
    }

    public func focusComposer() {
        allowResignFocus = false
        guard let window = window else { return }
        if window.firstResponder !== self {
            window.makeFirstResponder(self)
        }
        onFocusChange?(true)
    }

    public func dismissKeyboardByGesture() {
        allowResignFocus = true
        if let window = window, window.firstResponder === self {
            window.makeFirstResponder(nil)
        }
        onFocusChange?(false)
    }

    override public func becomeFirstResponder() -> Bool {
        let ok = super.becomeFirstResponder()
        if ok { onFocusChange?(true) }
        return ok
    }

    override public func resignFirstResponder() -> Bool {
        let ok = super.resignFirstResponder()
        if ok { onFocusChange?(false) }
        return ok
    }

    override public func keyDown(with event: NSEvent) {
        // Return (36) or Keypad Enter (76) without Shift submits; Shift+Return inserts newline.
        if (event.keyCode == 36 || event.keyCode == 76) && !event.modifierFlags.contains(.shift) && !hasMarkedText() {
            onSubmitCommand?()
            return
        }
        super.keyDown(with: event)
    }

    override public func mouseDown(with event: NSEvent) {
        if let layoutManager = layoutManager, let textContainer = textContainer {
            let point = convert(event.locationInWindow, from: nil)
            let containerPoint = NSPoint(
                x: point.x - textContainerInset.width,
                y: point.y - textContainerInset.height
            )
            let charIndex = layoutManager.characterIndex(
                for: containerPoint,
                in: textContainer,
                fractionOfDistanceBetweenInsertionPoints: nil
            )
            if onTapCharacterIndex?(charIndex) == true {
                return
            }
        }
        super.mouseDown(with: event)
        onFocusChange?(true)
    }

    override public func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        if string.isEmpty && !placeholderText.isEmpty {
            let attrs: [NSAttributedString.Key: Any] = [
                .font: Gruvbox.uiFont(size: 17),
                .foregroundColor: Gruvbox.uiMuted,
            ]
            let rect = NSRect(
                x: textContainerInset.width + 2,
                y: textContainerInset.height,
                width: max(0, bounds.width - textContainerInset.width * 2 - 4),
                height: 22
            )
            (placeholderText as NSString).draw(in: rect, withAttributes: attrs)
        }
    }

    // It never takes the focus by itself: only a click in it does.
}

public struct AttributedComposerInputView: NSViewRepresentable {
    public let runtime: NativeChatRuntime
    public let draft: String
    public let placeholder: String
    public let highlightSpans: [AttributedHighlightSpan]
    public let isFocused: Bool
    public let onInput: (String) -> Void
    public let onTapSpan: (Int) -> Void
    public var onSubmit: (() -> Void)? = nil

    public func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }

    /// The text view inside a scroll view: past its highest size the text
    /// scrolls instead of drawing outside the field.
    public func makeNSView(context: Context) -> NSScrollView {
        let textStorage = NSTextStorage()
        let layoutManager = NSLayoutManager()
        textStorage.addLayoutManager(layoutManager)
        let textContainer = NSTextContainer(
            containerSize: NSSize(width: 240, height: CGFloat.greatestFiniteMagnitude)
        )
        textContainer.widthTracksTextView = true
        textContainer.lineFragmentPadding = 0
        layoutManager.addTextContainer(textContainer)

        let tv = LaikaComposerTextView(
            frame: NSRect(x: 0, y: 0, width: 240, height: 32),
            textContainer: textContainer
        )
        tv.delegate = context.coordinator
        tv.drawsBackground = false
        tv.backgroundColor = .clear
        tv.isRichText = false
        tv.isAutomaticQuoteSubstitutionEnabled = false
        tv.isAutomaticDashSubstitutionEnabled = false
        tv.font = Gruvbox.uiFont(size: 17)
        tv.textColor = Gruvbox.uiForeground
        tv.insertionPointColor = Gruvbox.uiPrimary
        tv.textContainerInset = NSSize(width: 2, height: DockMetrics.textInset)
        tv.isVerticallyResizable = true
        tv.isHorizontallyResizable = false
        tv.onFocusChange = { [weak runtime] focused in
            if runtime?.isComposerFocused != focused {
                withAnimation(.timingCurve(0.22, 1.0, 0.36, 1.0, duration: 0.22)) {
                    runtime?.isComposerFocused = focused
                }
            }
        }
        tv.onSubmitCommand = { [weak coordinator = context.coordinator] in
            coordinator?.parent.onSubmit?()
        }
        tv.onTapCharacterIndex = { [weak coordinator = context.coordinator] charIndex in
            guard let parent = coordinator?.parent else { return false }
            for span in parent.highlightSpans {
                if NSLocationInRange(charIndex, span.nsRange) {
                    parent.onTapSpan(span.onTapHandlerId)
                    return true
                }
            }
            return false
        }
        tv.updatePlaceholder(placeholder)
        runtime.composerTextView = tv
        tv.minSize = NSSize(width: 0, height: DockMetrics.textHeight)
        tv.maxSize = NSSize(
            width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        tv.autoresizingMask = [.width]

        let scroll = NSScrollView(frame: tv.frame)
        scroll.drawsBackground = false
        scroll.borderType = .noBorder
        scroll.hasVerticalScroller = true
        scroll.hasHorizontalScroller = false
        scroll.autohidesScrollers = true
        scroll.scrollerStyle = .overlay
        scroll.verticalScrollElasticity = .none
        scroll.documentView = tv
        return scroll
    }

    @available(macOS 13.0, *)
    public func sizeThatFits(
        _ proposal: ProposedViewSize,
        nsView scroll: NSScrollView,
        context: Context
    ) -> CGSize? {
        guard let nsView = scroll.documentView as? LaikaComposerTextView else { return nil }
        let width = max(proposal.width ?? 240, 120)
        let minHeight: CGFloat = DockMetrics.textHeight
        let maxHeight: CGFloat = 116
        guard width.isFinite, let text = nsView.textStorage else {
            return CGSize(width: width, height: minHeight)
        }
        let fitting = ceil(
            context.coordinator.textHeight(
                of: text, width: width - nsView.textContainerInset.width * 2)
                + nsView.textContainerInset.height * 2)
        return CGSize(width: width, height: min(max(fitting, minHeight), maxHeight))
    }

    public func updateNSView(_ scroll: NSScrollView, context: Context) {
        guard let nsView = scroll.documentView as? LaikaComposerTextView else { return }
        context.coordinator.parent = self
        if runtime.composerTextView !== nsView {
            runtime.composerTextView = nsView
        }
        nsView.updatePlaceholder(placeholder)
        guard !nsView.hasMarkedText() else { return }
        guard context.coordinator.lastDraft != draft
            || context.coordinator.lastSpans != highlightSpans
            || context.coordinator.lastUiScale != runtime.uiScale
            || nsView.string != draft
        else { return }

        context.coordinator.lastDraft = draft
        context.coordinator.lastSpans = highlightSpans
        context.coordinator.lastUiScale = runtime.uiScale

        let attributed = NSMutableAttributedString(
            string: draft,
            attributes: [
                .font: Gruvbox.uiFont(size: 17),
                .foregroundColor: Gruvbox.uiForeground,
            ]
        )

        let utf16Len = (draft as NSString).length
        for span in highlightSpans {
            let range = span.nsRange
            guard range.location >= 0, NSMaxRange(range) <= utf16Len else { continue }
            attributed.addAttributes(
                [
                    .backgroundColor: Gruvbox.uiPrimary.withAlphaComponent(0.22),
                    .foregroundColor: Gruvbox.uiForeground,
                ],
                range: range
            )
        }

        let selected = nsView.selectedRange()
        let wasAtEnd = selected.location == (nsView.string as NSString).length
        nsView.textStorage?.setAttributedString(attributed)
        nsView.updatePlaceholder(placeholder)
        if wasAtEnd {
            nsView.setSelectedRange(NSRange(location: utf16Len, length: 0))
        } else if NSMaxRange(selected) <= utf16Len {
            nsView.setSelectedRange(selected)
        }
        nsView.scrollRangeToVisible(nsView.selectedRange())
    }

    public final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: AttributedComposerInputView
        var lastDraft: String?
        var lastSpans: [AttributedHighlightSpan] = []
        var lastUiScale: CGFloat = Gruvbox.uiScale

        init(_ parent: AttributedComposerInputView) {
            self.parent = parent
        }

        /// The text's height at a width, in a layout of its own: SwiftUI asks
        /// for several widths, and measuring in the view's own layout would
        /// leave it wrapped at the last one asked.
        func textHeight(of text: NSAttributedString, width: CGFloat) -> CGFloat {
            let storage = NSTextStorage(attributedString: text)
            let layout = NSLayoutManager()
            let container = NSTextContainer(
                containerSize: NSSize(width: width, height: .greatestFiniteMagnitude))
            container.lineFragmentPadding = 0
            layout.addTextContainer(container)
            storage.addLayoutManager(layout)
            layout.ensureLayout(for: container)
            return layout.usedRect(for: container).height
        }

        public func textDidChange(_ notification: Notification) {
            guard let tv = notification.object as? LaikaComposerTextView else { return }
            lastDraft = tv.string
            tv.updatePlaceholder(parent.placeholder)
            parent.onInput(tv.string)
        }
    }
}

public struct NativeGlassBackground: NSViewRepresentable {
    public let tint: NSColor
    public let useNativeGlass: Bool

    public init(tint: NSColor, useNativeGlass: Bool = true) {
        self.tint = tint
        self.useNativeGlass = useNativeGlass
    }

    public func makeNSView(context: Context) -> NSVisualEffectView {
        let view = NSVisualEffectView()
        view.material = .hudWindow
        view.blendingMode = .withinWindow
        view.state = .active
        view.appearance = NSAppearance(named: .darkAqua)
        return view
    }

    public func updateNSView(_ nsView: NSVisualEffectView, context: Context) {}
}


#endif

/// The bottom safe area the footer keeps under itself.
private struct ComposerBottomInsetKey: EnvironmentKey {
    static let defaultValue: CGFloat = 0
}

extension EnvironmentValues {
    fileprivate var composerBottomInset: CGFloat {
        get { self[ComposerBottomInsetKey.self] }
        set { self[ComposerBottomInsetKey.self] = newValue }
    }
}

/// The dock's motion, like the system apps': a spring when the field grows
/// and the buttons around it come and go; a short fade with Reduce Motion.
private struct LaikaDockMotion<Value: Equatable>: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let value: Value

    func body(content: Content) -> some View {
        content.animation(
            reduceMotion
                ? .easeOut(duration: 0.12)
                : .spring(response: 0.34, dampingFraction: 0.8),
            value: value
        )
    }
}

extension View {
    fileprivate func dockMotion<Value: Equatable>(_ value: Value) -> some View {
        modifier(LaikaDockMotion(value: value))
    }
}

/// A round dock button that sinks a little under the finger and springs
/// back, like the system's.
private struct LaikaPressStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.9 : 1)
            .opacity(configuration.isPressed ? 0.85 : 1)
            .animation(
                reduceMotion ? nil : .spring(response: 0.25, dampingFraction: 0.6),
                value: configuration.isPressed
            )
    }
}

/// The dock's margins: at the sides, and under it (the home indicator, or
/// a little over the keyboard).
private struct LaikaDockMarginsModifier: ViewModifier {
    @Environment(\.composerBottomInset) private var bottomInset
    var leading: CGFloat = 10
    var trailing: CGFloat = 10

    func body(content: Content) -> some View {
        content
            .padding(.leading, leading)
            .padding(.trailing, trailing)
            .padding(.bottom, bottomInset + 8)
    }
}

/// The dock's sizes: the field and the Call button are as high as a native
/// text field on each platform (44 pt on the iPhone, 38 pt on the Mac).
enum DockMetrics {
    #if os(macOS)
    /// The text view's inset above and below its text.
    static let textInset: CGFloat = 5
    /// The text view with one line; it grows with its text.
    static let textHeight: CGFloat = 32
    /// Between the field's edge and what is inside it.
    static let fieldPadding: CGFloat = 3
    /// The round buttons inside the field: +, the microphone, Send.
    static let fieldButton: CGFloat = 30
    static let callButton: CGFloat = 38
    static let callIcon: CGFloat = 16
    #else
    static let textInset: CGFloat = 7
    static let textHeight: CGFloat = 36
    static let fieldPadding: CGFloat = 4
    static let fieldButton: CGFloat = 34
    static let callButton: CGFloat = 44
    static let callIcon: CGFloat = 19
    #endif
}

/// The composer's shape, like iOS Messages: a glass rounded rectangle,
/// fully rounded at the ends while it is one line high. The options bar
/// and the call bar take the same shape. With `margins`, it keeps the
/// dock's margins around itself.
private struct LaikaPillModifier: ViewModifier {
    var margins: Bool = true
    var highlighted: Bool = false

    @ViewBuilder
    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: 28, style: .continuous)
        let pill = Group {
            if #available(iOS 26.0, macOS 26.0, *) {
                content
                    .glassEffect(.regular.tint(Gruvbox.composer), in: shape)
                    .environment(\.colorScheme, .dark)
            } else {
                content
                    .background(
                        NativeGlassBackground(tint: Gruvbox.uiComposer, useNativeGlass: true)
                            .background(Gruvbox.composer)
                            .allowsHitTesting(false)
                    )
                    .clipShape(shape)
            }
        }
        .overlay(
            shape
                .stroke(highlighted ? Gruvbox.muted : Gruvbox.line, lineWidth: 1)
                .allowsHitTesting(false)
        )
        if margins {
            pill.modifier(LaikaDockMarginsModifier())
        } else {
            pill
        }
    }
}

// MARK: - 5. SwiftUI Declarative View Renderer (`NativeChatView`)

public struct NativeChatView: View {
    @ObservedObject public var runtime: NativeChatRuntime
    /// The call bar's height, so the newest messages stay above it.
    @State private var callBarHeight: CGFloat = 0
    private static var lastOpenedURLString: String?
    private static var lastOpenedTimestamp: TimeInterval = 0

    public init(runtime: NativeChatRuntime) {
        self.runtime = runtime
    }

    /// The scheme of a thread hashtag's link, handled by its bubble.
    static let threadScheme = "laika-thread"

    public static func resolveURL(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let direct = URL(string: trimmed), direct.scheme != nil {
            return direct
        }
        if let encoded = trimmed.addingPercentEncoding(withAllowedCharacters: .urlFragmentAllowed),
           let url = URL(string: encoded), url.scheme != nil {
            return url
        }
        if trimmed.hasPrefix("/") {
            return URL(string: LaikaConfig.origin + trimmed)
        }
        return nil
    }

    /// Every link tap: a link to the app's own server opens in the app's
    /// sheet, fetched signed (JS decides); anything else opens outside.
    @MainActor
    public static func openLink(_ url: URL, title: String? = nil) {
        if url.scheme == "http" || url.scheme == "https",
           NativeChatRuntime.current?.openLink(url.absoluteString, title: title) == true {
            return
        }
        openExternalURL(url)
    }

    @MainActor
    public static func openExternalURL(_ url: URL) {
        let now = Date().timeIntervalSince1970
        if lastOpenedURLString == url.absoluteString, now - lastOpenedTimestamp < 0.5 {
            return
        }
        lastOpenedURLString = url.absoluteString
        lastOpenedTimestamp = now
        LogStore.shared.log("INFO", "Opening URL: \(url.absoluteString)")
        #if canImport(UIKit)
        UIApplication.shared.open(url, options: [:], completionHandler: nil)
        #elseif canImport(AppKit)
        NSWorkspace.shared.open(url)
        #endif
    }

    private var screenBackground: Color {
        #if os(macOS)
        return Gruvbox.background.opacity(0.74)
        #else
        return Gruvbox.background
        #endif
    }

    public var body: some View {
        GeometryReader { outerGeo in
            #if os(macOS)
            let topInset = max(outerGeo.safeAreaInsets.top, 28)
            #else
            let topInset = max(outerGeo.safeAreaInsets.top, 54)
            #endif
            let bottomInset = outerGeo.safeAreaInsets.bottom
            Group {
                if let root = runtime.rootNode {
                    renderScreen(
                        root,
                        topInset: topInset,
                        bottomInset: bottomInset,
                        viewportHeight: outerGeo.size.height + outerGeo.safeAreaInsets.top + outerGeo.safeAreaInsets.bottom
                    )
                    .id(runtime.uiScale)
                } else {
                    Text("Starting Laika…")
                        .font(Gruvbox.font(size: 14))
                        .foregroundColor(Gruvbox.muted)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(screenBackground)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .ignoresSafeArea()
        }
        .tint(Gruvbox.primary)
        .environment(\.openURL, OpenURLAction { url in
            Self.openLink(url)
            return .handled
        })
        .ignoresSafeArea(.keyboard)
    }

    @ViewBuilder
    private func renderScreen(
        _ node: IosNativeNode,
        topInset: CGFloat,
        bottomInset: CGFloat,
        viewportHeight: CGFloat
    ) -> some View {
        if case let .screen(_, isReplaying, transcript, footer, modalSheet, threadSheet, serverLabel, callButton, callBar, menuButton, sidebar) = node {
            let kbHeight = runtime.keyboardHeight
            let activeIntentSheet: (candidates: [NativeIntentChip], onCloseId: Int)? = {
                if case let .attributedComposer(
                    _, _, _, _, _, _, _, intentRailNode, _, onToggleId, _, _, _, _, _, _, _, _, _, _
                ) = footer,
                   let rail = intentRailNode,
                   case let .intentRail(candidates, onCloseId) = rail
                {
                    return (candidates, onCloseId > 0 ? onCloseId : onToggleId)
                }
                return nil
            }()

            ZStack(alignment: .bottom) {
                screenBackground

                // The call screen covers the chat (CallScreenView.swift); a
                // minimized call's pill sits above the footer.
                let barNodes = callBar.callBarRows
                let callPill = callBar.callPill
                let hasCallChrome = !barNodes.isEmpty || callPill != nil

                renderTranscript(
                    transcript,
                    topInset: topInset,
                    bottomInset: bottomInset + (hasCallChrome ? callBarHeight : 0),
                    viewportHeight: viewportHeight
                )

                if !isReplaying {
                    VStack(spacing: 0) {
                        if hasCallChrome {
                            VStack(spacing: 0) {
                                if let callPill {
                                    CallPillView(node: callPill, tap: { runtime.dispatchTap($0) })
                                }
                                if !barNodes.isEmpty {
                                    CallBarView(nodes: barNodes, tap: { runtime.dispatchTap($0) })
                                }
                            }
                            .background(
                                GeometryReader { geo in
                                    Color.clear.preference(
                                        key: CallBarHeightKey.self, value: geo.size.height)
                                }
                            )
                        }
                        renderDockRow(
                            footer: footer,
                            callButton: callButton,
                            bottomInset: kbHeight > 0 ? 0 : bottomInset
                        )
                    }
                    .offset(y: -kbHeight)
                    .onPreferenceChange(CallBarHeightKey.self) { callBarHeight = $0 }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .callScreenCover(runtime: runtime, topInset: topInset) {
                runtime.composerTextView?.dismissKeyboardByGesture()
            }
            #if os(iOS)
            .overlay(alignment: .leading) {
                // A swipe from the left edge opens the threads drawer.
                if !isReplaying, sidebar == nil, let menuButton,
                   case let .menuButton(_, _, onTapId) = menuButton
                {
                    Color.clear
                        .frame(width: 18)
                        .frame(maxHeight: .infinity)
                        .contentShape(Rectangle())
                        .gesture(
                            DragGesture(minimumDistance: 12)
                                .onEnded { value in
                                    if value.translation.width > 50,
                                       abs(value.translation.height) < value.translation.width {
                                        runtime.composerTextView?.dismissKeyboardByGesture()
                                        runtime.dispatchTap(onTapId)
                                    }
                                }
                        )
                }
            }
            #endif
            .overlay(alignment: .topLeading) {
                // The drawer's button floats at the top left, over the
                // transcript; the server label sits at the top right.
                if !isReplaying, let menuButton,
                   case let .menuButton(label, badge, onTapId) = menuButton
                {
                    MenuButtonView(label: label, badge: badge) {
                        runtime.composerTextView?.dismissKeyboardByGesture()
                        runtime.dispatchTap(onTapId)
                    }
                    .padding(.top, topInset + 4)
                    .padding(.leading, 12)
                }
            }
            .overlay {
                ZStack(alignment: .leading) {
                    if let sidebar, case let .sidebar(sections, onCloseId) = sidebar {
                        SidebarView(
                            sections: sections,
                            topInset: topInset,
                            bottomInset: bottomInset,
                            tap: { runtime.dispatchTap($0) },
                            onClose: { runtime.dispatchTap(onCloseId) }
                        )
                    }
                }
                .animation(.easeOut(duration: 0.2), value: sidebar != nil)
            }
            .overlay(alignment: .topTrailing) {
                // The server in use, only with two or more servers.
                if let serverLabel {
                    Text(serverLabel)
                        .font(Gruvbox.font(size: 11))
                        .foregroundColor(Gruvbox.muted)
                        .padding(.top, topInset + 4)
                        .padding(.trailing, 12)
                        .allowsHitTesting(false)
                        .accessibilityLabel("Server \(serverLabel)")
                }
            }
            .overlay(alignment: .bottom) {
                if let intentSheet = activeIntentSheet {
                    IntentPickerSheetView(
                        candidates: intentSheet.candidates,
                        bottomInset: bottomInset,
                        viewportHeight: viewportHeight,
                        onSelect: { handlerId in
                            runtime.dispatchTap(handlerId)
                        },
                        onClose: {
                            runtime.dispatchTap(intentSheet.onCloseId)
                        }
                    )
                } else if let sheet = threadSheet,
                   case let .threadSheet(
                       _, name, title, description, meta, isFull, followups, followupsEnded, items, runningIndicator,
                       draft, placeholder, canSubmit, onInputId, onSubmitId, onCancelId, onCloseId, onExpandId, onCollapseId,
                       icon, hasComposer
                   ) = sheet
                {
                    ThreadSheetView(
                        icon: icon,
                        hasComposer: hasComposer,
                        name: name,
                        title: title,
                        description: description,
                        meta: meta,
                        isFull: isFull,
                        followups: followups,
                        followupsEnded: followupsEnded,
                        items: items,
                        runningIndicator: runningIndicator,
                        draft: draft,
                        placeholder: placeholder,
                        canSubmit: canSubmit,
                        hasStop: onCancelId != nil,
                        topInset: topInset,
                        bottomInset: bottomInset,
                        keyboardHeight: kbHeight,
                        viewportHeight: viewportHeight,
                        tap: { runtime.dispatchTap($0) },
                        onInput: { runtime.dispatchInput(onInputId, text: $0) },
                        onSubmit: { runtime.dispatchTap(onSubmitId) },
                        onStop: { if let id = onCancelId { runtime.dispatchTap(id) } },
                        onClose: { runtime.dispatchTap(onCloseId) },
                        onExpand: { runtime.dispatchTap(onExpandId) },
                        onCollapse: { runtime.dispatchTap(onCollapseId) }
                    )
                } else if let sheet = modalSheet,
                   case let .modalSheet(title, status, _, displayText, markdownBlocks, error, onCloseId) = sheet
                {
                    ModalSheetView(
                        title: title,
                        status: status,
                        displayText: displayText,
                        markdownBlocks: markdownBlocks,
                        error: error,
                        bottomInset: bottomInset,
                        viewportHeight: viewportHeight,
                        onClose: {
                            runtime.dispatchTap(onCloseId)
                        }
                    )
                }
            }
        } else {
            renderNode(node)
        }
    }

    /// The one card (`UiBuilder.card`): a header, body parts, a status line,
    /// buttons and an optional field. A new kind of card is new props from
    /// the bundle, not new Swift; a part of a kind this app does not know
    /// decodes as `.unknown` and draws nothing. The field keeps its own text
    /// until the submit, which sends it through an input handler.
    private struct CardView: View {
        let tone: String
        let icon: String?
        let title: String
        let subtitle: String?
        let status: String?
        let parts: [NativeCardBodyPart]
        let buttons: [NativeCardButton]
        let input: NativeCardInput?
        let busy: Bool
        let tap: (Int) -> Void
        let submit: (Int, String) -> Void

        @State private var text: String = ""

        private var toneColor: Color {
            switch tone {
            case "info": return Gruvbox.info
            case "success": return Gruvbox.positive
            case "warning": return Gruvbox.warning
            case "danger": return Gruvbox.negative
            default: return Gruvbox.line
            }
        }

        var body: some View {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    if let icon = icon {
                        Text(icon)
                            .font(Gruvbox.font(size: 14))
                            .foregroundColor(toneColor)
                            .accessibilityHidden(true)
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        Text(title)
                            .font(Gruvbox.font(size: 13, weight: .semibold))
                            .foregroundColor(Gruvbox.foreground)
                        if let subtitle = subtitle {
                            Text(subtitle)
                                .font(Gruvbox.font(size: 11))
                                .foregroundColor(Gruvbox.muted)
                        }
                    }
                    Spacer(minLength: 0)
                    if busy {
                        ProgressView()
                            .controlSize(.small)
                            .accessibilityLabel("Working")
                    }
                }
                ForEach(Array(parts.enumerated()), id: \.offset) { _, part in
                    partView(part)
                }
                if let status = status {
                    Text(status)
                        .font(Gruvbox.font(size: 11).italic())
                        .foregroundColor(Gruvbox.muted)
                }
                if !buttons.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(buttons, id: \.id) { button in
                                buttonView(button)
                            }
                        }
                    }
                }
                if let input = input {
                    inputRow(input)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .frame(maxWidth: 340, alignment: .leading)
            .background(Gruvbox.bubbleDim)
            .overlay(alignment: .leading) {
                Rectangle().fill(toneColor).frame(width: 3)
            }
            .clipShape(RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).stroke(Gruvbox.line, lineWidth: 1))
            .accessibilityElement(children: .contain)
            .accessibilityLabel(title)
        }

        @ViewBuilder
        private func partView(_ part: NativeCardBodyPart) -> some View {
            switch part {
            case let .text(markdownBlocks, displayText):
                if !markdownBlocks.isEmpty {
                    NativeMarkdownBlocksView(blocks: markdownBlocks)
                } else if !displayText.isEmpty {
                    Text(displayText)
                        .font(Gruvbox.font(size: 14))
                        .foregroundColor(Gruvbox.foreground)
                        .textSelection(.enabled)
                }
            case let .code(text, _, maxLines):
                codeBlock(Text(text).foregroundColor(Gruvbox.foreground), lineLimit: maxLines)
            case let .diff(text):
                codeBlock(diffText(text), lineLimit: nil)
            case let .keyValue(rows):
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(row.key)
                                .font(Gruvbox.font(size: 12))
                                .foregroundColor(Gruvbox.muted)
                            Text(row.value)
                                .font(Gruvbox.font(size: 12))
                                .foregroundColor(Gruvbox.foreground)
                                .textSelection(.enabled)
                        }
                    }
                }
            case .unknown:
                EmptyView()
            }
        }

        /// Paper Mono is already monospaced: a code part only gets its own
        /// background, and scrolls sideways instead of wrapping.
        private func codeBlock(_ text: Text, lineLimit: Int?) -> some View {
            ScrollView(.horizontal, showsIndicators: false) {
                text
                    .font(Gruvbox.font(size: 12))
                    .lineLimit(lineLimit)
                    .fixedSize(horizontal: true, vertical: false)
                    .textSelection(.enabled)
                    .padding(8)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Gruvbox.background)
            .clipShape(RoundedRectangle(cornerRadius: 8))
        }

        /// A unified diff: `+` lines green, `-` lines red, headers muted.
        private func diffText(_ text: String) -> Text {
            let lines = text.split(separator: "\n", omittingEmptySubsequences: false)
            var result = Text("")
            for (i, sub) in lines.enumerated() {
                let line = String(sub)
                let color: Color =
                    line.hasPrefix("+++") || line.hasPrefix("---") || line.hasPrefix("@@")
                        ? Gruvbox.muted
                        : line.hasPrefix("+") ? Gruvbox.positive
                        : line.hasPrefix("-") ? Gruvbox.negative
                        : Gruvbox.foreground
                if i > 0 { result = result + Text("\n") }
                result = result + Text(line).foregroundColor(color)
            }
            return result
        }

        private func buttonView(_ button: NativeCardButton) -> some View {
            let color: Color =
                button.style == "destructive" ? Gruvbox.negative
                    : button.style == "primary" ? Gruvbox.primary
                    : Gruvbox.foreground
            let off = busy || button.disabled
            return Button {
                tap(button.onPressHandlerId)
            } label: {
                Text(button.label)
                    .font(Gruvbox.font(size: 13, weight: .medium))
                    .foregroundColor(color)
                    .padding(.horizontal, 14)
                    .frame(minHeight: 36)
                    .background(button.style == "secondary" ? Color.clear : color.opacity(0.16))
                    .clipShape(Capsule())
                    .overlay(Capsule().stroke(button.style == "secondary" ? Gruvbox.line : color, lineWidth: 1))
            }
            .buttonStyle(.plain)
            .disabled(off)
            .opacity(off ? 0.5 : 1)
        }

        private func inputRow(_ input: NativeCardInput) -> some View {
            let empty = text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            // Offline: the field and its submit wait for the connection.
            let off = busy || input.disabled
            return HStack(spacing: 8) {
                TextField(input.placeholder, text: $text)
                    .font(Gruvbox.font(size: 13))
                    .foregroundColor(Gruvbox.foreground)
                    .textFieldStyle(.plain)
                    .padding(.horizontal, 12)
                    .frame(minHeight: 36)
                    .background(Gruvbox.background)
                    .clipShape(Capsule())
                    .disabled(off)
                    .opacity(input.disabled ? 0.5 : 1)
                    .onSubmit { send(input) }
                Button {
                    send(input)
                } label: {
                    Text(input.submitLabel)
                        .font(Gruvbox.font(size: 13, weight: .medium))
                        .foregroundColor(Gruvbox.primary)
                        .padding(.horizontal, 14)
                        .frame(minHeight: 36)
                        .background(Gruvbox.primary.opacity(0.16))
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)
                .disabled(off || empty)
                .opacity(off || empty ? 0.5 : 1)
            }
        }

        private func send(_ input: NativeCardInput) {
            let value = text
            guard !busy, !input.disabled, !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
            submit(input.onSubmitHandlerId, value)
            text = ""
        }
    }

    /// How visible each word of a revealed bubble is right now, in reading
    /// order. A word past the end is fully visible.
    struct RevealFrame: Equatable {
        let alphas: [Double]

        func alpha(_ index: Int) -> Double {
            index >= 0 && index < alphas.count ? alphas[index] : 1
        }
    }

    /// When each word of a revealed bubble starts to show. Words that arrive
    /// later (an answer still being written) queue after the ones before.
    /// The numbers are `client-core/reveal.ts`'s.
    final class RevealClock {
        static let fade: TimeInterval = 0.38
        static let step: TimeInterval = 0.028
        static let spread: TimeInterval = 0.9

        private var births: [TimeInterval] = []
        /// When the last word is fully visible.
        private(set) var end: TimeInterval = 0

        func sync(total: Int, from: Int, now: TimeInterval) {
            if total < births.count {
                births.removeLast(births.count - total)
                return
            }
            guard total > births.count else { return }
            if births.isEmpty {
                // What was on screen before this bubble was drawn.
                births = Array(repeating: -.infinity, count: min(max(from, 0), total))
            }
            let appearing = total - births.count
            guard appearing > 0 else { return }
            let gap = min(Self.step, Self.spread / Double(appearing))
            var at = now
            if let last = births.last, last.isFinite { at = max(now, last + gap) }
            for _ in 0..<appearing {
                births.append(at)
                at += gap
            }
            end = (births.last ?? now) + Self.fade
        }

        func frame(at now: TimeInterval) -> RevealFrame {
            RevealFrame(alphas: births.map { birth in
                let t = min(max((now - birth) / Self.fade, 0), 1)
                return 1 - (1 - t) * (1 - t)
            })
        }
    }

    /// A bubble's markdown, its words fading in while `reveal` is set. Once
    /// the last word is in, it is the plain view again: nothing redraws.
    private struct RevealingMarkdownView: View {
        let blocks: [NativeMarkdownBlock]
        let reveal: NativeBubbleReveal?
        @State private var clock = RevealClock()
        @State private var settledAt: TimeInterval = 0

        var body: some View {
            if let reveal {
                let now = Date.timeIntervalSinceReferenceDate
                let _ = clock.sync(
                    total: NativeMarkdownBlocksView.wordCount(blocks),
                    from: reveal.from,
                    now: now
                )
                let end = clock.end
                if end > now, end > settledAt {
                    TimelineView(.animation) { timeline in
                        NativeMarkdownBlocksView(
                            blocks: blocks,
                            reveal: clock.frame(at: timeline.date.timeIntervalSinceReferenceDate)
                        )
                    }
                    .task(id: end) {
                        let wait = end - Date.timeIntervalSinceReferenceDate
                        if wait > 0 {
                            try? await Task.sleep(nanoseconds: UInt64(wait * 1_000_000_000))
                        }
                        if !Task.isCancelled { settledAt = end }
                    }
                } else {
                    NativeMarkdownBlocksView(blocks: blocks)
                }
            } else {
                NativeMarkdownBlocksView(blocks: blocks)
            }
        }
    }

    private struct NativeMarkdownBlocksView: View, Equatable {
        let blocks: [NativeMarkdownBlock]
        let isMuted: Bool
        /// Set while the words fade in; `wordOffset` is this view's first word.
        let reveal: RevealFrame?
        let wordOffset: Int

        init(
            blocks: [NativeMarkdownBlock],
            isMuted: Bool = false,
            reveal: RevealFrame? = nil,
            wordOffset: Int = 0
        ) {
            self.blocks = blocks
            self.isMuted = isMuted
            self.reveal = reveal
            self.wordOffset = wordOffset
        }

        // ── Words, as the reveal counts them ──────────────────────────────

        private static func words(in text: String) -> Int {
            text.split(whereSeparator: { $0.isWhitespace }).count
        }

        private static func wordCount(_ nodes: [NativeMarkdownInline]) -> Int {
            nodes.reduce(0) { sum, node in
                switch node {
                case let .text(val):
                    return sum + words(in: val)
                case let .strong(children), let .emphasis(children), let .delete(children):
                    return sum + wordCount(children)
                case let .link(_, children):
                    return sum + wordCount(children)
                case let .inlineCode(val):
                    return sum + max(words(in: val), 1)
                case .thread:
                    return sum + 1
                case .lineBreak:
                    return sum
                }
            }
        }

        private static func wordCount(_ block: NativeMarkdownBlock) -> Int {
            switch block {
            case let .paragraph(children):
                return wordCount(children)
            case let .heading(_, children):
                return wordCount(children)
            case let .code(value, _):
                return max(words(in: value), 1)
            case let .blockquote(children):
                return wordCount(children)
            case let .list(_, _, items):
                return items.reduce(0) { $0 + wordCount($1) }
            case .thematicBreak:
                return 0
            }
        }

        static func wordCount(_ blocks: [NativeMarkdownBlock]) -> Int {
            blocks.reduce(0) { $0 + wordCount($1) }
        }

        /// The first word of each element, given the first word of the first.
        private static func offsets(_ counts: [Int], from start: Int) -> [Int] {
            var at = start
            return counts.map { count in
                defer { at += count }
                return at
            }
        }

        /// A text leaf as runs of spaces and words, in order.
        private static func pieces(_ text: String) -> [(text: String, isWord: Bool)] {
            var out: [(text: String, isWord: Bool)] = []
            var current = ""
            var currentIsWord = false
            for ch in text {
                let isWord = !ch.isWhitespace
                if !current.isEmpty, isWord != currentIsWord {
                    out.append((current, currentIsWord))
                    current = ""
                }
                currentIsWord = isWord
                current.append(ch)
            }
            if !current.isEmpty { out.append((current, currentIsWord)) }
            return out
        }

        private static func buildInlineAttributed(
            _ nodes: [NativeMarkdownInline],
            baseSize: CGFloat,
            baseWeight: Font.Weight,
            isItalic: Bool = false,
            isStrikethrough: Bool = false,
            textColor: Color,
            reveal: RevealFrame? = nil,
            word: inout Int
        ) -> AttributedString {
            var result = AttributedString()
            for node in nodes {
                switch node {
                case let .text(val):
                    var font = Gruvbox.font(size: baseSize, weight: baseWeight)
                    if isItalic { font = font.italic() }
                    guard let reveal else {
                        var attr = AttributedString(val)
                        attr.font = font
                        attr.foregroundColor = textColor
                        if isStrikethrough { attr.strikethroughStyle = .single }
                        result.append(attr)
                        continue
                    }
                    for piece in pieces(val) {
                        var attr = AttributedString(piece.text)
                        attr.font = font
                        if piece.isWord {
                            attr.foregroundColor = textColor.opacity(reveal.alpha(word))
                            word += 1
                        } else {
                            attr.foregroundColor = textColor
                        }
                        if isStrikethrough { attr.strikethroughStyle = .single }
                        result.append(attr)
                    }

                case let .strong(children):
                    result.append(
                        buildInlineAttributed(
                            children,
                            baseSize: baseSize,
                            baseWeight: .bold,
                            isItalic: isItalic,
                            isStrikethrough: isStrikethrough,
                            textColor: textColor,
                            reveal: reveal,
                            word: &word
                        )
                    )

                case let .emphasis(children):
                    result.append(
                        buildInlineAttributed(
                            children,
                            baseSize: baseSize,
                            baseWeight: baseWeight,
                            isItalic: true,
                            isStrikethrough: isStrikethrough,
                            textColor: textColor,
                            reveal: reveal,
                            word: &word
                        )
                    )

                case let .delete(children):
                    result.append(
                        buildInlineAttributed(
                            children,
                            baseSize: baseSize,
                            baseWeight: baseWeight,
                            isItalic: isItalic,
                            isStrikethrough: true,
                            textColor: textColor,
                            reveal: reveal,
                            word: &word
                        )
                    )

                case let .inlineCode(val):
                    var attr = AttributedString(" \(val) ")
                    let alpha = reveal?.alpha(word) ?? 1
                    word += max(words(in: val), 1)
                    attr.font = Gruvbox.font(size: max(baseSize - 1, 12), weight: baseWeight)
                    attr.foregroundColor = Gruvbox.positive.opacity(alpha)
                    attr.backgroundColor = Gruvbox.bubbleDim.opacity(alpha)
                    result.append(attr)

                case let .link(url, children):
                    var sub = buildInlineAttributed(
                        children,
                        baseSize: baseSize,
                        baseWeight: baseWeight,
                        isItalic: isItalic,
                        isStrikethrough: isStrikethrough,
                        textColor: Gruvbox.primary,
                        reveal: reveal,
                        word: &word
                    )
                    sub.underlineStyle = .single
                    if let linkURL = NativeChatView.resolveURL(url) {
                        sub.link = linkURL
                    }
                    result.append(sub)

                case let .thread(name, value):
                    var attr = AttributedString(value)
                    let alpha = reveal?.alpha(word) ?? 1
                    word += 1
                    attr.font = Gruvbox.font(size: baseSize, weight: .bold)
                    attr.foregroundColor = Gruvbox.primary.opacity(alpha)
                    attr.backgroundColor = Gruvbox.primary.opacity(0.18 * alpha)
                    attr.link = URL(string: "\(NativeChatView.threadScheme):\(name)")
                    result.append(attr)

                case .lineBreak:
                    var br = AttributedString("\n")
                    br.font = Gruvbox.font(size: baseSize, weight: baseWeight)
                    result.append(br)
                }
            }
            return result
        }

        private static func collectLinkURLs(_ nodes: [NativeMarkdownInline]) -> [URL] {
            var urls: [URL] = []
            for node in nodes {
                switch node {
                case let .link(raw, _):
                    if let url = NativeChatView.resolveURL(raw) {
                        urls.append(url)
                    }
                case let .strong(children), let .emphasis(children), let .delete(children):
                    urls.append(contentsOf: collectLinkURLs(children))
                case .text, .inlineCode, .thread, .lineBreak:
                    break
                }
            }
            return urls
        }

        private static func hasThreadLink(_ nodes: [NativeMarkdownInline]) -> Bool {
            nodes.contains { node in
                switch node {
                case .thread:
                    return true
                case let .strong(children), let .emphasis(children), let .delete(children):
                    return hasThreadLink(children)
                case .text, .inlineCode, .link, .lineBreak:
                    return false
                }
            }
        }

        private static func splitIntoLines(_ nodes: [NativeMarkdownInline]) -> [[NativeMarkdownInline]] {
            var lines: [[NativeMarkdownInline]] = []
            var current: [NativeMarkdownInline] = []
            for node in nodes {
                if case .lineBreak = node {
                    lines.append(current)
                    current = []
                } else {
                    current.append(node)
                }
            }
            if !current.isEmpty || lines.isEmpty {
                lines.append(current)
            }
            return lines
        }

        /// One line's text; with a reveal, its words start at `start`.
        private static func lineAttributed(
            _ nodes: [NativeMarkdownInline],
            baseSize: CGFloat,
            baseWeight: Font.Weight,
            textColor: Color,
            reveal: RevealFrame?,
            start: Int
        ) -> AttributedString {
            var word = start
            return buildInlineAttributed(
                nodes,
                baseSize: baseSize,
                baseWeight: baseWeight,
                textColor: textColor,
                reveal: reveal,
                word: &word
            )
        }

        @ViewBuilder
        private func renderInlineNodes(
            _ children: [NativeMarkdownInline],
            baseSize: CGFloat,
            baseWeight: Font.Weight,
            textColor: Color,
            start: Int
        ) -> some View {
            let lines = Self.splitIntoLines(children)
            let starts = Self.offsets(lines.map { Self.wordCount($0) }, from: start)
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(lines.enumerated()), id: \.offset) { lineIdx, lineNodes in
                    let links = Self.collectLinkURLs(lineNodes)
                    let textView = Text(
                        Self.lineAttributed(
                            lineNodes,
                            baseSize: baseSize,
                            baseWeight: baseWeight,
                            textColor: textColor,
                            reveal: reveal,
                            start: starts[lineIdx]
                        )
                    )
                    .lineSpacing(4)
                    .fixedSize(horizontal: false, vertical: true)

                    // One link: the whole line is its target, easier to hit.
                    // Several links, or a hashtag: each run opens its own
                    // (`.link`, through the `openURL` environment).
                    if links.count == 1, let onlyURL = links.first, !Self.hasThreadLink(lineNodes) {
                        textView
                            .contentShape(Rectangle())
                            .onTapGesture {
                                NativeChatView.openLink(onlyURL)
                            }
                            #if canImport(AppKit)
                            .onHover { inside in
                                if inside {
                                    NSCursor.pointingHand.push()
                                } else {
                                    NSCursor.pop()
                                }
                            }
                            #endif
                    } else {
                        textView
                    }
                }
            }
        }

        private func headingSize(for depth: Int) -> CGFloat {
            switch depth {
            case 1: return 20
            case 2: return 17
            default: return 16
            }
        }

        var body: some View {
            let starts = Self.offsets(blocks.map { Self.wordCount($0) }, from: wordOffset)
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(blocks.enumerated()), id: \.offset) { idx, block in
                    // What is not text comes in with the word it stands before.
                    let alpha = reveal?.alpha(starts[idx]) ?? 1
                    switch block {
                    case let .paragraph(children):
                        renderInlineNodes(
                            children,
                            baseSize: 14,
                            baseWeight: .regular,
                            textColor: isMuted ? Gruvbox.muted : Gruvbox.foreground,
                            start: starts[idx]
                        )

                    case let .heading(depth, children):
                        renderInlineNodes(
                            children,
                            baseSize: headingSize(for: depth),
                            baseWeight: .bold,
                            textColor: Gruvbox.foreground,
                            start: starts[idx]
                        )
                        .padding(.top, 6)
                        .padding(.bottom, 2)

                    case let .code(value, _):
                        ScrollView(.horizontal, showsIndicators: false) {
                            Text(value)
                                .font(Gruvbox.font(size: 13))
                                .lineSpacing(3)
                                .foregroundColor(Gruvbox.positive)
                                .fixedSize(horizontal: true, vertical: true)
                        }
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Gruvbox.bubbleDim)
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .padding(.vertical, 2)
                        .opacity(alpha)

                    case let .blockquote(children):
                        HStack(alignment: .top, spacing: 12) {
                            Rectangle()
                                .fill(Gruvbox.line)
                                .frame(width: 3)
                            NativeMarkdownBlocksView(
                                blocks: children,
                                isMuted: true,
                                reveal: reveal,
                                wordOffset: starts[idx]
                            )
                        }
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.vertical, 2)

                    case let .list(ordered, start, items):
                        let itemStarts = Self.offsets(items.map { Self.wordCount($0) }, from: starts[idx])
                        VStack(alignment: .leading, spacing: 4) {
                            ForEach(Array(items.enumerated()), id: \.offset) { itemIdx, itemBlocks in
                                HStack(alignment: .top, spacing: 8) {
                                    Text(ordered ? "\(start + itemIdx)." : "•")
                                        .font(Gruvbox.font(size: 14))
                                        .foregroundColor(Gruvbox.muted)
                                        .opacity(reveal?.alpha(itemStarts[itemIdx]) ?? 1)
                                    NativeMarkdownBlocksView(
                                        blocks: itemBlocks,
                                        isMuted: isMuted,
                                        reveal: reveal,
                                        wordOffset: itemStarts[itemIdx]
                                    )
                                }
                            }
                        }

                    case .thematicBreak:
                        Rectangle()
                            .fill(Gruvbox.line)
                            .frame(height: 1)
                            .padding(.vertical, 6)
                            .opacity(alpha)
                    }
                }
            }
            // Messages are text you can select and copy: on macOS by
            // dragging, on iOS by a long press (the whole text).
            .textSelection(.enabled)
        }
    }

    private struct TopRoundedSheetShape: Shape {
        var radius: CGFloat = 16

        func path(in rect: CGRect) -> Path {
            #if canImport(UIKit)
            let bezier = UIBezierPath(
                roundedRect: rect,
                byRoundingCorners: [.topLeft, .topRight],
                cornerRadii: CGSize(width: radius, height: radius)
            )
            return Path(bezier.cgPath)
            #else
            var p = Path()
            let r = min(radius, min(rect.width, rect.height) / 2)
            p.move(to: CGPoint(x: rect.minX, y: rect.maxY))
            p.addLine(to: CGPoint(x: rect.minX, y: rect.minY + r))
            p.addQuadCurve(to: CGPoint(x: rect.minX + r, y: rect.minY), control: CGPoint(x: rect.minX, y: rect.minY))
            p.addLine(to: CGPoint(x: rect.maxX - r, y: rect.minY))
            p.addQuadCurve(to: CGPoint(x: rect.maxX, y: rect.minY + r), control: CGPoint(x: rect.maxX, y: rect.minY))
            p.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY))
            p.closeSubpath()
            return p
            #endif
        }
    }

    private struct CallBarHeightKey: PreferenceKey {
        static var defaultValue: CGFloat = 0
        static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
            value = nextValue()
        }
    }

    /// The voice call's bar, above the footer: the headline (mode, time left,
    /// phase), a warning, the last turn, a running tool, and the buttons.
    /// The buttons are large: on the phone they are hit with a thumb.
    private struct CallBarView: View {
        let nodes: [IosNativeNode]
        let tap: (Int) -> Void

        var body: some View {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(nodes.enumerated()), id: \.offset) { _, node in
                    row(node)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .modifier(LaikaPillModifier())
            .padding(.top, 4)
            .accessibilityElement(children: .contain)
            .accessibilityLabel("Voice call")
        }

        @ViewBuilder
        private func row(_ node: IosNativeNode) -> some View {
            switch node {
            case let .threadNote(text, role, tone):
                Text(text)
                    .font(Gruvbox.font(size: role == "system" ? 13 : 12, weight: role == "system" ? .medium : .regular))
                    .foregroundColor(
                        tone == "warning" ? Gruvbox.primary
                            : role == "system" ? Gruvbox.foreground : Gruvbox.muted
                    )
                    .lineLimit(role == "system" ? 2 : 3)
                    .frame(maxWidth: .infinity, alignment: .leading)
            case let .thinkingIndicator(text):
                Text(text)
                    .font(Gruvbox.font(size: 11).italic())
                    .foregroundColor(Gruvbox.muted)
            case let .questionOptionsBar(_, _, options, dismissText, onDismissId):
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(options) { opt in
                            button(opt.label, color: Gruvbox.primary) { tap(opt.onSelectHandlerId) }
                        }
                        button(dismissText ?? "×", color: Gruvbox.negative) { tap(onDismissId) }
                    }
                }
            default:
                EmptyView()
            }
        }

        private func button(_ label: String, color: Color, action: @escaping () -> Void) -> some View {
            Button(action: action) {
                Text(label)
                    .font(Gruvbox.font(size: 14, weight: .medium))
                    .foregroundColor(color)
                    .padding(.horizontal, 18)
                    .frame(minWidth: 64, minHeight: 44)
                    .background(color.opacity(0.16))
                    .clipShape(Capsule())
                    .overlay(Capsule().stroke(color, lineWidth: 1))
                    .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(label)
        }
    }

    /// The round Call button, at the right of the composer in the dock row.
    private struct FabView: View {
        let label: String
        let systemImage: String
        let isExpanded: Bool
        let action: () -> Void

        var body: some View {
            Button(action: action) {
                Image(systemName: systemImage)
                    .font(.system(size: DockMetrics.callIcon, weight: .semibold))
                    .foregroundColor(Gruvbox.background)
                    .frame(width: DockMetrics.callButton, height: DockMetrics.callButton)
                    .background(Circle().fill(Gruvbox.primary))
                    .overlay(
                        Circle()
                            .stroke(Gruvbox.foreground, lineWidth: isExpanded ? 2 : 0)
                            .padding(-3)
                    )
                    .contentShape(Circle())
            }
            .buttonStyle(LaikaPressStyle())
            .accessibilityLabel(label)
            .accessibilityHint(isExpanded ? "Hide the calls" : "Start a voice call")
        }
    }

    /// The + inside the composer's field, at its start. Nothing yet; later
    /// it attaches files to a message.
    private struct AddButtonView: View {
        let label: String
        let action: () -> Void

        var body: some View {
            Button(action: action) {
                Image(systemName: "plus")
                    .font(.system(size: 19, weight: .regular))
                    .foregroundColor(Gruvbox.muted)
                    .frame(width: DockMetrics.fieldButton, height: DockMetrics.fieldButton)
                    .contentShape(Circle().inset(by: -6))
            }
            .buttonStyle(LaikaPressStyle())
            .accessibilityLabel(label)
        }
    }

    /// The round menu button at the top left, over the transcript; a dot
    /// while a thread is active.
    private struct MenuButtonView: View {
        let label: String
        let badge: Bool
        let action: () -> Void

        var body: some View {
            Button(action: action) {
                ZStack(alignment: .topTrailing) {
                    Image(systemName: "line.3.horizontal")
                        .font(.system(size: 21, weight: .medium))
                        .foregroundColor(Gruvbox.foreground)
                        .frame(width: 44, height: 44)
                        .background(Circle().fill(Gruvbox.surface))
                        .overlay(Circle().stroke(Gruvbox.line, lineWidth: 1))
                    if badge {
                        Circle()
                            .fill(Gruvbox.primary)
                            .frame(width: 9, height: 9)
                            .overlay(Circle().stroke(Gruvbox.surface, lineWidth: 2))
                            .offset(x: -7, y: 7)
                    }
                }
                .contentShape(Circle())
            }
            .buttonStyle(LaikaPressStyle())
            .accessibilityLabel(label)
            .accessibilityValue(badge ? "A thread is active" : "")
        }
    }

    /// The threads drawer: from the left over the chat, with a scrim. A tap
    /// on the scrim, a swipe back or Escape closes it.
    private struct SidebarView: View {
        let sections: [NativeSidebarSection]
        let topInset: CGFloat
        let bottomInset: CGFloat
        let tap: (Int) -> Void
        let onClose: () -> Void
        @State private var dragX: CGFloat = 0

        var body: some View {
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Gruvbox.background.opacity(0.7)
                        .contentShape(Rectangle())
                        .onTapGesture(perform: onClose)
                        .accessibilityLabel("Close threads")
                        .accessibilityAddTraits(.isButton)
                        .transition(.opacity)

                    panel
                        .frame(width: min(320, geo.size.width * 0.82))
                        .frame(maxHeight: .infinity, alignment: .top)
                        .background(Gruvbox.bubbleDim)
                        .overlay(alignment: .trailing) {
                            Rectangle().fill(Gruvbox.surface).frame(width: 1)
                        }
                        .offset(x: min(0, dragX))
                        .gesture(
                            DragGesture(minimumDistance: 12)
                                .onChanged { dragX = $0.translation.width }
                                .onEnded { value in
                                    if value.translation.width < -60
                                        || value.predictedEndTranslation.width < -160 {
                                        onClose()
                                    }
                                    withAnimation(.easeOut(duration: 0.2)) { dragX = 0 }
                                }
                        )
                        .transition(.move(edge: .leading))
                }
            }
            .ignoresSafeArea()
            #if os(macOS)
            .onExitCommand(perform: onClose)
            #endif
        }

        private var panel: some View {
            ScrollView(showsIndicators: false) {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(Array(sections.enumerated()), id: \.offset) { _, section in
                        if let title = section.title {
                            Text(title.uppercased())
                                .font(Gruvbox.font(size: 10))
                                .kerning(0.8)
                                .foregroundColor(Gruvbox.muted)
                                .padding(.horizontal, 8)
                                .padding(.top, 12)
                                .padding(.bottom, 2)
                                .accessibilityAddTraits(.isHeader)
                        }
                        ForEach(section.rows, id: \.id) { row in
                            if let handlerId = row.onSelectHandlerId {
                                Button {
                                    tap(handlerId)
                                } label: {
                                    rowLabel(row)
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("\(row.title), \(row.detail)")
                            } else {
                                // Only read: a plugin panel's row with nothing to send.
                                rowLabel(row)
                                    .accessibilityElement(children: .ignore)
                                    .accessibilityLabel("\(row.title), \(row.detail)")
                            }
                        }
                    }
                }
                .padding(.horizontal, 10)
                .padding(.top, topInset + 4)
                .padding(.bottom, bottomInset + 12)
            }
        }

        private func rowLabel(_ row: NativeSidebarRow) -> some View {
            HStack(spacing: 10) {
                Circle()
                    .fill(dotColor(row.dot))
                    .frame(width: 8, height: 8)
                VStack(alignment: .leading, spacing: 1) {
                    Text(row.title)
                        .font(Gruvbox.font(size: 14))
                        .foregroundColor(Gruvbox.foreground)
                        .lineLimit(1)
                    Text(row.detail)
                        .font(Gruvbox.font(size: 11))
                        .foregroundColor(Gruvbox.muted)
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(row.selected ? Gruvbox.surface : Color.clear)
            )
            .contentShape(Rectangle())
        }

        private func dotColor(_ dot: String) -> Color {
            switch dot {
            case "running": return Gruvbox.positive
            case "call": return Gruvbox.primary
            case "failed": return Gruvbox.negative
            default: return Gruvbox.line
            }
        }
    }

    private struct ModalSheetView: View {
        let title: String
        let status: String
        let displayText: String
        let markdownBlocks: [NativeMarkdownBlock]
        let error: String?
        let bottomInset: CGFloat
        let viewportHeight: CGFloat
        let onClose: () -> Void

        @State private var dragOffset: CGFloat = 0

        @ViewBuilder
        private var sheetBodyContent: some View {
            VStack(alignment: .leading, spacing: 0) {
                if status == "loading" {
                    Text("Loading…")
                        .font(Gruvbox.font(size: 14))
                        .foregroundColor(Gruvbox.muted)
                } else if status == "error" {
                    Text("Couldn't load it: \(error ?? "Unknown error")")
                        .font(Gruvbox.font(size: 14))
                        .foregroundColor(Gruvbox.negative)
                } else if !markdownBlocks.isEmpty {
                    NativeMarkdownBlocksView(blocks: markdownBlocks)
                } else {
                    Text(displayText)
                        .font(Gruvbox.font(size: 14))
                        .lineSpacing(4)
                        .foregroundColor(Gruvbox.foreground)
                        .textSelection(.enabled)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }

        var body: some View {
            ZStack(alignment: .bottom) {
                Gruvbox.background.opacity(0.72)
                    .ignoresSafeArea()
                    .contentShape(Rectangle())
                    .onTapGesture {
                        onClose()
                    }

                VStack(alignment: .leading, spacing: 0) {
                    VStack(alignment: .leading, spacing: 0) {
                        HStack {
                            Spacer()
                            Capsule()
                                .fill(Gruvbox.line)
                                .frame(width: 40, height: 4)
                            Spacer()
                        }
                        .padding(.bottom, 8)
                        .contentShape(Rectangle())
                        .onTapGesture {
                            onClose()
                        }

                        Text(title)
                            .font(Gruvbox.font(size: 18, weight: .bold))
                            .foregroundColor(Gruvbox.foreground)
                            .padding(.bottom, 8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .contentShape(Rectangle())
                    .gesture(
                        DragGesture()
                            .onChanged { value in
                                dragOffset = max(0, value.translation.height)
                            }
                            .onEnded { value in
                                if value.translation.height > 90 {
                                    dragOffset = 0
                                    onClose()
                                } else {
                                    withAnimation(.easeOut(duration: 0.18)) {
                                        dragOffset = 0
                                    }
                                }
                            }
                    )

                    if #available(iOS 16.0, *) {
                        ViewThatFits(in: .vertical) {
                            sheetBodyContent
                                .fixedSize(horizontal: false, vertical: true)
                            ScrollView(showsIndicators: false) {
                                sheetBodyContent
                            }
                        }
                    } else {
                        ScrollView(showsIndicators: false) {
                            sheetBodyContent
                        }
                    }
                }
                .padding(.top, 12)
                .padding(.horizontal, 16)
                .padding(.bottom, max(24, bottomInset + 12))
                .frame(maxWidth: .infinity, alignment: .topLeading)
                .background(Gruvbox.surface)
                .clipShape(TopRoundedSheetShape(radius: 16))
                .overlay(alignment: .top) {
                    TopRoundedSheetShape(radius: 16)
                        .stroke(Color.white.opacity(0.12), lineWidth: 1)
                        .allowsHitTesting(false)
                }
                .frame(maxHeight: viewportHeight * 0.82, alignment: .bottom)
                .offset(y: dragOffset)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
            .ignoresSafeArea()
        }
    }

    /// A thread's conversation: half height when it opens; dragged up, full
    /// screen; dragged down, back to half or closed. One overlay for iOS and
    /// macOS (macOS has no sheet detents); the height lives in the JS model
    /// (`isFull`), the drag only moves the panel while the finger is down.
    private struct ThreadSheetView: View {
        let icon: String
        /// False: the Approvals sheet, which has no composer.
        let hasComposer: Bool
        let name: String?
        let title: String
        let description: String?
        let meta: String
        let isFull: Bool
        let followups: [NativeThreadFollowup]
        let followupsEnded: String?
        let items: [IosNativeNode]
        let runningIndicator: IosNativeNode?
        let draft: String
        let placeholder: String
        let canSubmit: Bool
        let hasStop: Bool
        let topInset: CGFloat
        let bottomInset: CGFloat
        let keyboardHeight: CGFloat
        let viewportHeight: CGFloat
        let tap: (Int) -> Void
        let onInput: (String) -> Void
        let onSubmit: () -> Void
        let onStop: () -> Void
        let onClose: () -> Void
        let onExpand: () -> Void
        let onCollapse: () -> Void

        @State private var dragOffset: CGFloat = 0
        @State private var text: String = ""

        private static let dragThreshold: CGFloat = 60

        private var panelHeight: CGFloat {
            isFull ? viewportHeight : max(320, viewportHeight * 0.5)
        }

        private func send() {
            guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
            // The JS side applies an input at once, so the submit sends it.
            if text != draft { onInput(text) }
            onSubmit()
        }

        @ViewBuilder
        private func renderItem(_ node: IosNativeNode) -> some View {
            switch node {
            case let .bubble(id, role, _, displayText, markdownBlocks, isPending, _, _, _, _, _, _, _):
                BubbleRowView(
                    id: id,
                    role: role,
                    displayText: displayText,
                    markdownBlocks: markdownBlocks,
                    isPending: isPending,
                    groupedWithPrev: false,
                    groupedWithNext: false,
                    attachments: [],
                    threadLinks: [],
                    retry: nil,
                    onTapAttachment: tap
                )
            case let .threadStep(_, markdownBlocks, displayText, toolCalls):
                VStack(alignment: .leading, spacing: 6) {
                    if !markdownBlocks.isEmpty {
                        NativeMarkdownBlocksView(blocks: markdownBlocks)
                    } else if !displayText.isEmpty {
                        Text(displayText)
                            .font(Gruvbox.font(size: 14))
                            .foregroundColor(Gruvbox.foreground)
                            .textSelection(.enabled)
                    }
                    ForEach(toolCalls, id: \.key) { call in
                        VStack(alignment: .leading, spacing: 4) {
                            Button {
                                tap(call.onToggleHandlerId)
                            } label: {
                                Text(call.label)
                                    .font(Gruvbox.font(size: 11))
                                    .foregroundColor(call.failed ? Gruvbox.negative : Gruvbox.muted)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 3)
                                    .background(Gruvbox.bubbleDim)
                                    .clipShape(Capsule())
                                    .overlay(Capsule().stroke(Gruvbox.line, lineWidth: 1))
                            }
                            .buttonStyle(.plain)
                            .accessibilityHint(call.isOpen ? "Hide details" : "Show details")
                            if let detail = call.detail {
                                Text(detail)
                                    .font(Gruvbox.font(size: 11))
                                    .foregroundColor(Gruvbox.muted)
                                    .textSelection(.enabled)
                                    .padding(8)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .background(Gruvbox.bubbleDim)
                                    .clipShape(RoundedRectangle(cornerRadius: 8))
                            }
                        }
                    }
                }
                .padding(.top, 12)
                .frame(maxWidth: .infinity, alignment: .leading)
            case let .threadNote(text, role, _):
                Text(text)
                    .font(Gruvbox.font(size: 11).italic())
                    .foregroundColor(Gruvbox.muted)
                    .textSelection(.enabled)
                    .padding(.top, 4)
                    .frame(
                        maxWidth: .infinity,
                        alignment: role == "user" ? .trailing : role == "system" ? .center : .leading
                    )
            case let .thinkingIndicator(text):
                Text(text)
                    .font(Gruvbox.font(size: 11).italic())
                    .foregroundColor(Gruvbox.muted)
                    .padding(.top, 12)
                    .frame(maxWidth: .infinity, alignment: .leading)
            case let .card(id, tone, icon, title, subtitle, status, parts, buttons, input, busy):
                // The Approvals sheet's rules and history.
                CardView(
                    tone: tone,
                    icon: icon,
                    title: title,
                    subtitle: subtitle,
                    status: status,
                    parts: parts,
                    buttons: buttons,
                    input: input,
                    busy: busy,
                    tap: tap,
                    submit: { _, _ in }
                )
                .id("sheet-card-\(id)")
                .padding(.top, 8)
            default:
                EmptyView()
            }
        }

        private var header: some View {
            VStack(alignment: .leading, spacing: 0) {
                HStack {
                    Spacer()
                    Capsule()
                        .fill(Gruvbox.line)
                        .frame(width: 40, height: 4)
                    Spacer()
                }
                .padding(.bottom, 8)
                HStack(alignment: .top, spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("\(icon) \(name.map { "#\($0)" } ?? title)")
                            .font(Gruvbox.font(size: 16, weight: .bold))
                            .foregroundColor(Gruvbox.foreground)
                            .lineLimit(1)
                        if name != nil {
                            Text(title)
                                .font(Gruvbox.font(size: 13))
                                .foregroundColor(Gruvbox.foreground)
                                .lineLimit(1)
                        }
                        if let description {
                            Text(description)
                                .font(Gruvbox.font(size: 12))
                                .foregroundColor(Gruvbox.muted)
                                .lineLimit(2)
                        }
                        Text(meta)
                            .font(Gruvbox.font(size: 11))
                            .foregroundColor(Gruvbox.muted)
                            .lineLimit(1)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    if hasStop {
                        Button(action: onStop) {
                            Text("✕ stop")
                                .font(Gruvbox.font(size: 12))
                                .foregroundColor(Gruvbox.muted)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Stop \(title)")
                    }
                    Button(action: onClose) {
                        Text("Close")
                            .font(Gruvbox.font(size: 12))
                            .foregroundColor(Gruvbox.muted)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Close thread")
                }
                .padding(.bottom, 8)
                Rectangle().fill(Gruvbox.line).frame(height: 1)
            }
            .padding(.top, isFull ? topInset : 12)
            .contentShape(Rectangle())
            .gesture(
                DragGesture()
                    .onChanged { value in
                        let dy = value.translation.height
                        // Down moves the panel; up only hints that it grows.
                        dragOffset = dy > 0 ? dy : max(dy, -24)
                    }
                    .onEnded { value in
                        let dy = value.translation.height
                        withAnimation(.easeOut(duration: 0.2)) { dragOffset = 0 }
                        if dy <= -Self.dragThreshold && !isFull {
                            onExpand()
                        } else if dy >= Self.dragThreshold {
                            if isFull { onCollapse() } else { onClose() }
                        }
                    }
            )
        }

        /// The thread's follow-ups, between the header and the conversation.
        @ViewBuilder
        private var followupRows: some View {
            if !followups.isEmpty || followupsEnded != nil {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(followups, id: \.id) { followup in
                        HStack(spacing: 8) {
                            Text(followup.label)
                                .font(Gruvbox.font(size: 12))
                                .foregroundColor(Gruvbox.foreground)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            if let cancelId = followup.onCancelHandlerId {
                                Button {
                                    tap(cancelId)
                                } label: {
                                    Text("✕")
                                        .font(Gruvbox.font(size: 12))
                                        .foregroundColor(Gruvbox.muted)
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 4)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel(followup.cancelLabel)
                            }
                        }
                    }
                    if let followupsEnded {
                        Text(followupsEnded)
                            .font(Gruvbox.font(size: 12))
                            .foregroundColor(Gruvbox.muted)
                    }
                }
                .padding(.vertical, 8)
                Rectangle().fill(Gruvbox.line).frame(height: 1)
            }
        }

        private var composer: some View {
            HStack(alignment: .bottom, spacing: 8) {
                Group {
                    if #available(iOS 16.0, macOS 13.0, *) {
                        TextField(placeholder, text: $text, axis: .vertical)
                            .lineLimit(1...5)
                    } else {
                        TextField(placeholder, text: $text)
                    }
                }
                .textFieldStyle(.plain)
                .font(Gruvbox.font(size: 14))
                .foregroundColor(Gruvbox.foreground)
                .onSubmit(send)
                .accessibilityLabel("Message to the thread")
                Button(action: send) {
                    Text("➤")
                        .font(Gruvbox.font(size: 16))
                        .foregroundColor(Gruvbox.primary)
                }
                .buttonStyle(.plain)
                .disabled(!canSubmit && text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .opacity(canSubmit ? 1 : 0.3)
                .accessibilityLabel("Send to the thread")
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(Gruvbox.bubbleDim)
            .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .stroke(Gruvbox.line, lineWidth: 1)
            )
            .padding(.top, 8)
            .padding(.bottom, keyboardHeight > 0 ? keyboardHeight + 8 : max(16, bottomInset + 8))
        }

        var body: some View {
            ZStack(alignment: .bottom) {
                Gruvbox.background.opacity(0.72)
                    .ignoresSafeArea()
                    .contentShape(Rectangle())
                    .onTapGesture(perform: onClose)

                VStack(alignment: .leading, spacing: 0) {
                    header
                    followupRows
                    ScrollViewReader { proxy in
                        ScrollView(showsIndicators: false) {
                            VStack(alignment: .leading, spacing: 0) {
                                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                                    renderItem(item)
                                }
                                if let running = runningIndicator {
                                    renderItem(running)
                                }
                                Color.clear.frame(height: 1).id("thread-sheet-end")
                            }
                            .padding(.bottom, 8)
                        }
                        // A thread reads from its end; the Approvals sheet from its top.
                        .onAppear { if hasComposer { proxy.scrollTo("thread-sheet-end", anchor: .bottom) } }
                        .onChange(of: items.count) { _ in
                            if hasComposer {
                                withAnimation { proxy.scrollTo("thread-sheet-end", anchor: .bottom) }
                            }
                        }
                    }
                    if hasComposer {
                        composer
                    } else {
                        Color.clear.frame(height: max(16, bottomInset + 8))
                    }
                }
                .padding(.horizontal, 16)
                .frame(maxWidth: .infinity, alignment: .topLeading)
                .frame(height: panelHeight, alignment: .top)
                .background(Gruvbox.surface)
                .clipShape(TopRoundedSheetShape(radius: isFull ? 0 : 16))
                .overlay(alignment: .top) {
                    TopRoundedSheetShape(radius: isFull ? 0 : 16)
                        .stroke(Color.white.opacity(0.12), lineWidth: 1)
                        .allowsHitTesting(false)
                }
                .offset(y: dragOffset)
                .animation(.easeOut(duration: 0.22), value: isFull)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
            .ignoresSafeArea()
            .onAppear { text = draft }
            .onChange(of: text) { value in
                if value != draft { onInput(value) }
            }
            .onChange(of: draft) { value in
                if value != text { text = value }
            }
            #if os(macOS)
            .onExitCommand(perform: onClose)
            #endif
        }
    }

    private struct IntentPickerSheetView: View {
        let candidates: [NativeIntentChip]
        let bottomInset: CGFloat
        let viewportHeight: CGFloat
        let onSelect: (Int) -> Void
        let onClose: () -> Void

        @State private var dragOffset: CGFloat = 0

        @ViewBuilder
        private var sheetBodyContent: some View {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(candidates) { chip in
                    let isActive = chip.isPicked || chip.isAuto
                    Button {
                        onSelect(chip.onSelectHandlerId)
                    } label: {
                        HStack(spacing: 12) {
                            Text(chip.label)
                                .font(Gruvbox.font(size: 14, weight: isActive ? .semibold : .regular))
                                .foregroundColor(isActive ? Gruvbox.primary : Gruvbox.foreground)
                                .lineLimit(1)
                            Spacer(minLength: 8)
                            Text("\(chip.scorePercent)%")
                                .font(Gruvbox.font(size: 13, weight: .medium))
                                .foregroundColor(isActive ? Gruvbox.primary : Gruvbox.muted)
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 11)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .fill(chip.isPicked ? Gruvbox.primary.opacity(0.18) : Gruvbox.bubbleDim)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .stroke(
                                    chip.isPicked
                                        ? Gruvbox.primary
                                        : chip.isAuto
                                        ? Gruvbox.primary.opacity(0.45)
                                        : Gruvbox.line.opacity(0.6),
                                    lineWidth: 1
                                )
                        )
                    }
                    .buttonStyle(.plain)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }

        var body: some View {
            ZStack(alignment: .bottom) {
                Gruvbox.background.opacity(0.72)
                    .ignoresSafeArea()
                    .contentShape(Rectangle())
                    .onTapGesture {
                        onClose()
                    }

                VStack(alignment: .leading, spacing: 0) {
                    VStack(alignment: .leading, spacing: 0) {
                        HStack {
                            Spacer()
                            Capsule()
                                .fill(Gruvbox.line)
                                .frame(width: 40, height: 4)
                            Spacer()
                        }
                        .padding(.bottom, 8)
                        .contentShape(Rectangle())
                        .onTapGesture {
                            onClose()
                        }

                        Text("Predicted intent")
                            .font(Gruvbox.font(size: 18, weight: .bold))
                            .foregroundColor(Gruvbox.foreground)
                            .padding(.bottom, 10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .contentShape(Rectangle())
                    .gesture(
                        DragGesture()
                            .onChanged { value in
                                dragOffset = max(0, value.translation.height)
                            }
                            .onEnded { value in
                                if value.translation.height > 90 {
                                    dragOffset = 0
                                    onClose()
                                } else {
                                    withAnimation(.easeOut(duration: 0.18)) {
                                        dragOffset = 0
                                    }
                                }
                            }
                    )

                    if #available(iOS 16.0, *) {
                        ViewThatFits(in: .vertical) {
                            sheetBodyContent
                                .fixedSize(horizontal: false, vertical: true)
                            ScrollView(showsIndicators: false) {
                                sheetBodyContent
                            }
                        }
                    } else {
                        ScrollView(showsIndicators: false) {
                            sheetBodyContent
                        }
                    }
                }
                .padding(.top, 12)
                .padding(.horizontal, 16)
                .padding(.bottom, max(24, bottomInset + 12))
                .frame(maxWidth: .infinity, alignment: .topLeading)
                .background(Gruvbox.surface)
                .clipShape(TopRoundedSheetShape(radius: 16))
                .overlay(alignment: .top) {
                    TopRoundedSheetShape(radius: 16)
                        .stroke(Color.white.opacity(0.12), lineWidth: 1)
                        .allowsHitTesting(false)
                }
                .frame(maxHeight: viewportHeight * 0.82, alignment: .bottom)
                .offset(y: dragOffset)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
            .ignoresSafeArea()
        }
    }

    private struct PredictedIntentBadgeView: View {
        let skill: String
        let isPicked: Bool
        let onTrigger: () -> Void

        @State private var isPressing = false

        var body: some View {
            Text(skill)
                .font(Gruvbox.font(size: 12, weight: isPicked ? .semibold : .regular))
                .foregroundColor(Gruvbox.primary)
                .lineLimit(1)
                .padding(.horizontal, 10)
                .frame(height: 30)
                .background(
                    Capsule()
                        .fill(isPicked ? Gruvbox.primary.opacity(0.20) : Gruvbox.surface.opacity(0.75))
                )
                .overlay(
                    Capsule()
                        .stroke(
                            isPicked ? Gruvbox.primary : Gruvbox.primary.opacity(0.45),
                            lineWidth: 1
                        )
                )
                .scaleEffect(isPressing ? 0.95 : 1.0)
                .contentShape(Capsule())
                .onTapGesture {
                    onTrigger()
                }
                .onLongPressGesture(
                    minimumDuration: 0.32,
                    maximumDistance: 24,
                    pressing: { pressing in
                        withAnimation(.easeOut(duration: 0.12)) {
                            isPressing = pressing
                        }
                    },
                    perform: {
                        onTrigger()
                    }
                )
                #if canImport(AppKit)
                .help("Press and hold to change predicted intent")
                .onHover { inside in
                    if inside {
                        NSCursor.pointingHand.push()
                    } else {
                        NSCursor.pop()
                    }
                }
                #endif
        }
    }

    private struct BubbleCornerShape: Shape {
        let role: String
        let groupedWithPrev: Bool
        let groupedWithNext: Bool
        var radius: CGFloat = 16

        func path(in rect: CGRect) -> Path {
            let tl: CGFloat = (role == "user" || !groupedWithPrev) ? radius : 0
            let tr: CGFloat = (role == "assistant" || !groupedWithPrev) ? radius : 0
            let br: CGFloat = (role == "assistant") ? radius : 0
            let bl: CGFloat = (role == "user") ? radius : 0

            #if canImport(UIKit)
            let bezier = UIBezierPath()
            bezier.move(to: CGPoint(x: rect.minX + tl, y: rect.minY))

            // Top-right corner
            bezier.addLine(to: CGPoint(x: rect.maxX - tr, y: rect.minY))
            if tr > 0 {
                bezier.addArc(
                    withCenter: CGPoint(x: rect.maxX - tr, y: rect.minY + tr),
                    radius: tr,
                    startAngle: -.pi / 2,
                    endAngle: 0,
                    clockwise: true
                )
            }

            // Bottom-right corner (or user tail)
            if role == "user" && !groupedWithNext {
                bezier.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY - 10))
                bezier.addQuadCurve(
                    to: CGPoint(x: rect.maxX + 6, y: rect.maxY),
                    controlPoint: CGPoint(x: rect.maxX, y: rect.maxY - 2)
                )
                bezier.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY))
            } else {
                bezier.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY - br))
                if br > 0 {
                    bezier.addArc(
                        withCenter: CGPoint(x: rect.maxX - br, y: rect.maxY - br),
                        radius: br,
                        startAngle: 0,
                        endAngle: .pi / 2,
                        clockwise: true
                    )
                }
            }

            // Bottom-left corner (or assistant tail)
            if role != "user" && !groupedWithNext {
                bezier.addLine(to: CGPoint(x: rect.minX - 6, y: rect.maxY))
                bezier.addQuadCurve(
                    to: CGPoint(x: rect.minX, y: rect.maxY - 10),
                    controlPoint: CGPoint(x: rect.minX, y: rect.maxY - 2)
                )
            } else {
                bezier.addLine(to: CGPoint(x: rect.minX + bl, y: rect.maxY))
                if bl > 0 {
                    bezier.addArc(
                        withCenter: CGPoint(x: rect.minX + bl, y: rect.maxY - bl),
                        radius: bl,
                        startAngle: .pi / 2,
                        endAngle: .pi,
                        clockwise: true
                    )
                }
            }

            // Top-left corner
            bezier.addLine(to: CGPoint(x: rect.minX, y: rect.minY + tl))
            if tl > 0 {
                bezier.addArc(
                    withCenter: CGPoint(x: rect.minX + tl, y: rect.minY + tl),
                    radius: tl,
                    startAngle: .pi,
                    endAngle: -.pi / 2,
                    clockwise: true
                )
            }

            bezier.close()
            return Path(bezier.cgPath)
            #else
            var p = Path()
            p.move(to: CGPoint(x: rect.minX + tl, y: rect.minY))
            p.addLine(to: CGPoint(x: rect.maxX - tr, y: rect.minY))
            if tr > 0 {
                p.addQuadCurve(
                    to: CGPoint(x: rect.maxX, y: rect.minY + tr),
                    control: CGPoint(x: rect.maxX, y: rect.minY)
                )
            }
            if role == "user" && !groupedWithNext {
                p.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY - 10))
                p.addQuadCurve(
                    to: CGPoint(x: rect.maxX + 6, y: rect.maxY),
                    control: CGPoint(x: rect.maxX, y: rect.maxY - 2)
                )
                p.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY))
            } else {
                p.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY - br))
                if br > 0 {
                    p.addQuadCurve(
                        to: CGPoint(x: rect.maxX - br, y: rect.maxY),
                        control: CGPoint(x: rect.maxX, y: rect.maxY)
                    )
                }
            }
            if role != "user" && !groupedWithNext {
                p.addLine(to: CGPoint(x: rect.minX - 6, y: rect.maxY))
                p.addQuadCurve(
                    to: CGPoint(x: rect.minX, y: rect.maxY - 10),
                    control: CGPoint(x: rect.minX, y: rect.maxY - 2)
                )
            } else {
                p.addLine(to: CGPoint(x: rect.minX + bl, y: rect.maxY))
                if bl > 0 {
                    p.addQuadCurve(
                        to: CGPoint(x: rect.minX, y: rect.maxY - bl),
                        control: CGPoint(x: rect.minX, y: rect.maxY)
                    )
                }
            }
            p.addLine(to: CGPoint(x: rect.minX, y: rect.minY + tl))
            if tl > 0 {
                p.addQuadCurve(
                    to: CGPoint(x: rect.minX + tl, y: rect.minY),
                    control: CGPoint(x: rect.minX, y: rect.minY)
                )
            }
            p.closeSubpath()
            return p
            #endif
        }
    }

    /// The microphone in the empty composer: press and hold records, letting
    /// go sends, sliding left past `cancelSlide` drops it (iPhone: the finger;
    /// Mac: the mouse). While it records it grows, accent-filled, under the
    /// finger; its layout size stays, so the row does not jump.
    private struct VoiceMicButton: View {
        let voice: NativeComposerVoice
        let runtime: NativeChatRuntime
        @State private var pressed = false
        @State private var slidAway = false

        var body: some View {
            let recording = voice.recording != nil
            ZStack {
                Circle()
                    .fill(recording ? Gruvbox.primary : Color.clear)
                    .frame(
                        width: recording ? 58 : DockMetrics.fieldButton,
                        height: recording ? 58 : DockMetrics.fieldButton
                    )
                    .shadow(color: recording ? Gruvbox.primary.opacity(0.35) : .clear, radius: 6)
                Image(systemName: "mic")
                    .font(.system(size: recording ? 22 : 18, weight: recording ? .semibold : .regular))
                    .foregroundColor(recording ? Gruvbox.background : Gruvbox.muted)
            }
            .frame(width: DockMetrics.fieldButton, height: DockMetrics.fieldButton)
            .contentShape(Circle().inset(by: -8))
            .gesture(
                DragGesture(minimumDistance: 0, coordinateSpace: .global)
                    .onChanged { value in
                        if !pressed {
                            pressed = true
                            slidAway = false
                            runtime.dispatchTap(voice.onPressHandlerId)
                            return
                        }
                        if !slidAway, value.translation.width < -CGFloat(voice.cancelSlide) {
                            slidAway = true
                            runtime.dispatchTap(voice.onCancelHandlerId)
                        }
                    }
                    .onEnded { _ in
                        if pressed && !slidAway { runtime.dispatchTap(voice.onReleaseHandlerId) }
                        pressed = false
                        slidAway = false
                    }
            )
            .accessibilityElement()
            .accessibilityLabel(recording ? "Send the voice message" : voice.label)
            .accessibilityAddTraits(.isButton)
            .accessibilityAction {
                runtime.dispatchTap(recording ? voice.onReleaseHandlerId : voice.onPressHandlerId)
            }
            .animation(.easeOut(duration: 0.15), value: recording)
        }
    }

    /// What the field shows while a voice message records: a red dot, the
    /// time, the live level and `‹ cancel`.
    private struct VoiceRecordingRow: View {
        let recording: NativeComposerRecording

        var body: some View {
            HStack(spacing: 10) {
                Circle()
                    .fill(Gruvbox.negative)
                    .frame(width: 8, height: 8)
                    .opacity(recording.starting ? 0.4 : 1)
                Text(recording.elapsed)
                    .font(Gruvbox.font(size: 14))
                    .monospacedDigit()
                    .foregroundColor(Gruvbox.foreground)
                VoiceLevelWaveform()
                    .frame(height: 20)
                    .frame(maxWidth: .infinity)
                Text(recording.cancelHint)
                    .font(Gruvbox.font(size: 13))
                    .foregroundColor(Gruvbox.muted)
                    .lineLimit(1)
                    .padding(.trailing, 22)
            }
            .frame(minHeight: 32)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Recording \(recording.elapsed). Slide left to cancel.")
        }
    }

    /// The microphone's level as bars, newest at the right, read from the
    /// recorder each tick: it never goes through JS.
    private struct VoiceLevelWaveform: View {
        @StateObject private var samples = VoiceLevelSamples()

        var body: some View {
            TimelineView(.periodic(from: .now, by: 0.07)) { context in
                Canvas { gc, size in
                    let bars = samples.sample(at: context.date)
                    let step = size.width / CGFloat(bars.count)
                    let width = max(1.5, step * 0.5)
                    for (i, value) in bars.enumerated() {
                        let h = max(2, CGFloat(value) * size.height)
                        let rect = CGRect(x: CGFloat(i) * step + (step - width) / 2,
                                          y: (size.height - h) / 2, width: width, height: h)
                        gc.fill(Path(roundedRect: rect, cornerRadius: width / 2), with: .color(Gruvbox.muted))
                    }
                }
            }
        }
    }

    private final class VoiceLevelSamples: ObservableObject {
        private var bars = [Double](repeating: 0, count: 24)
        private var last = Date.distantPast

        func sample(at date: Date) -> [Double] {
            if date.timeIntervalSince(last) >= 0.06 {
                last = date
                bars.removeFirst()
                bars.append(RecorderManager.shared.level())
            }
            return bars
        }
    }

    private struct BubbleRowView: View, Equatable {
        let id: String
        let role: String
        let displayText: String
        let markdownBlocks: [NativeMarkdownBlock]
        let isPending: Bool
        let groupedWithPrev: Bool
        let groupedWithNext: Bool
        let attachments: [NativeAttachmentChip]
        /// The threads a `#name` in the text opens.
        let threadLinks: [NativeThreadLink]
        /// A voice message that failed to send: its Retry.
        let retry: NativeBubbleRetry?
        /// The words are fading in; nil draws the text at once.
        var reveal: NativeBubbleReveal? = nil
        /// Taps an attachment's, a thread link's or Retry's handler.
        let onTapAttachment: (Int) -> Void

        static func == (lhs: BubbleRowView, rhs: BubbleRowView) -> Bool {
            lhs.id == rhs.id &&
            lhs.role == rhs.role &&
            lhs.displayText == rhs.displayText &&
            lhs.markdownBlocks == rhs.markdownBlocks &&
            lhs.isPending == rhs.isPending &&
            lhs.groupedWithPrev == rhs.groupedWithPrev &&
            lhs.groupedWithNext == rhs.groupedWithNext &&
            lhs.attachments == rhs.attachments &&
            lhs.threadLinks == rhs.threadLinks &&
            lhs.retry == rhs.retry &&
            lhs.reveal == rhs.reveal
        }

        /// Only the user's messages sit in a bubble. The assistant's are plain
        /// markdown on the background, the full width of the transcript, the
        /// way other AI chat apps show a reply.
        private var mine: Bool { role == "user" }

        var body: some View {
            HStack(spacing: 0) {
                if mine { Spacer(minLength: 64) }
                VStack(alignment: .leading, spacing: 0) {
                    if !markdownBlocks.isEmpty {
                        RevealingMarkdownView(blocks: markdownBlocks, reveal: reveal)
                            .environment(\.openURL, OpenURLAction { url in
                                guard url.scheme == NativeChatView.threadScheme else {
                                    NativeChatView.openLink(url)
                                    return .handled
                                }
                                let name = String(url.absoluteString.dropFirst(NativeChatView.threadScheme.count + 1))
                                if let link = threadLinks.first(where: { $0.name == name }) {
                                    onTapAttachment(link.onOpenHandlerId)
                                }
                                return .handled
                            })
                    } else if !displayText.isEmpty {
                        Text(displayText)
                            .font(Gruvbox.font(size: 14))
                            .lineSpacing(4)
                            .foregroundColor(Gruvbox.foreground)
                            .textSelection(.enabled)
                    }

                    if !attachments.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(attachments) { att in
                                if att.kind == "image", let imageURL = NativeChatView.resolveURL(att.url) {
                                    RemoteImageView(
                                        url: imageURL,
                                        pixelSize: att.width.flatMap { w in
                                            att.height.map { h in CGSize(width: w, height: h) }
                                        },
                                        label: att.filename
                                    ) {
                                        NativeChatView.openExternalURL(imageURL)
                                    }
                                } else {
                                Button {
                                    if let handlerId = att.onOpenHandlerId {
                                        onTapAttachment(handlerId)
                                    } else if let url = NativeChatView.resolveURL(att.url) {
                                        NativeChatView.openLink(url, title: att.filename)
                                    }
                                } label: {
                                    HStack(spacing: 6) {
                                        Text(att.label)
                                            .font(Gruvbox.font(size: 12))
                                            .foregroundColor(Gruvbox.foreground)
                                            .lineLimit(1)
                                        Spacer(minLength: 8)
                                        Text("▸")
                                            .font(Gruvbox.font(size: 12))
                                            .foregroundColor(Gruvbox.muted)
                                    }
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 6)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .background(Gruvbox.surface)
                                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                                            .stroke(Gruvbox.line, lineWidth: 1)
                                    )
                                }
                                .buttonStyle(.plain)
                                }
                            }
                        }
                        .padding(.top, displayText.isEmpty && markdownBlocks.isEmpty ? 0 : 8)
                    }

                    if let retry {
                        Button {
                            onTapAttachment(retry.onRetryHandlerId)
                        } label: {
                            Text(retry.label)
                                .font(Gruvbox.font(size: 12))
                                .foregroundColor(Gruvbox.primary)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 3)
                                .overlay(Capsule().stroke(Gruvbox.line, lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                        .padding(.top, 6)
                    }
                }
                .padding(.horizontal, mine ? 17 : 0)
                .padding(.vertical, mine ? 11 : 4)
                .frame(maxWidth: mine ? nil : .infinity, alignment: .leading)
                .background {
                    if mine {
                        BubbleCornerShape(
                            role: role,
                            groupedWithPrev: groupedWithPrev,
                            groupedWithNext: groupedWithNext
                        )
                        .fill(Gruvbox.bubble)
                    }
                }
                .opacity(isPending ? 0.5 : 1.0)
            }
            // Back-to-back bubbles nearly touch; back-to-back assistant
            // messages, with no bubble to tell them apart, get a paragraph's gap.
            .padding(.top, groupedWithPrev ? (mine ? 2 : 10) : 12)
        }
    }

    private struct IndexedItem: Identifiable {
        let id: String
        let index: Int
        let node: IosNativeNode
    }

    private func itemIdentity(_ node: IosNativeNode, fallbackIndex: Int) -> String {
        switch node {
        case let .bubble(id, _, _, _, _, _, _, _, _, _, _, _, _):
            return id
        case let .threadCard(id, _, _, _, _, _, _, _):
            return "thread-\(id)"
        case let .card(id, _, _, _, _, _, _, _, _, _):
            return "card-\(id)"
        case let .dateSeparator(id, _):
            return id
        default:
            return "idx-\(fallbackIndex)"
        }
    }

    @ViewBuilder
    private func renderTranscript(
        _ node: IosNativeNode,
        topInset: CGFloat,
        bottomInset: CGFloat,
        viewportHeight: CGFloat
    ) -> some View {
        if case let .transcript(replayNotice, emptyNotice, items, thinkingIndicator) = node {
            let indexedItems = items.enumerated().reversed().map { idx, item in
                IndexedItem(
                    id: itemIdentity(item, fallbackIndex: idx),
                    index: idx,
                    node: item
                )
            }
            ScrollView(showsIndicators: false) {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if let thinking = thinkingIndicator {
                        renderNode(thinking)
                            .padding(.top, 12)
                            .scaleEffect(x: 1, y: -1)
                    }
                    ForEach(indexedItems) { item in
                        Group {
                            if case let .bubble(id, role, _, displayText, markdownBlocks, isPending, _, groupedWithPrev, groupedWithNext, attachments, threadLinks, retry, reveal) = item.node {
                                BubbleRowView(
                                    id: id,
                                    role: role,
                                    displayText: displayText,
                                    markdownBlocks: markdownBlocks,
                                    isPending: isPending,
                                    groupedWithPrev: groupedWithPrev,
                                    groupedWithNext: groupedWithNext,
                                    attachments: attachments,
                                    threadLinks: threadLinks,
                                    retry: retry,
                                    reveal: reveal,
                                    onTapAttachment: { handlerId in
                                        runtime.composerTextView?.dismissKeyboardByGesture()
                                        runtime.dispatchTap(handlerId)
                                    }
                                )
                                .equatable()
                            } else if case .card = item.node {
                                renderNode(item.node)
                                    .padding(.top, 12)
                            } else if case .threadCard = item.node {
                                renderNode(item.node)
                                    .padding(.top, 12)
                            } else {
                                renderNode(item.node)
                            }
                        }
                        .scaleEffect(x: 1, y: -1)
                        .onAppear {
                            if item.index <= 8 && items.count >= 25 {
                                runtime.loadOlder()
                            }
                        }
                    }
                    if let empty = emptyNotice {
                        renderNode(empty)
                            .scaleEffect(x: 1, y: -1)
                    }
                    if let replay = replayNotice {
                        renderNode(replay)
                            .scaleEffect(x: 1, y: -1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16)
                .padding(.top, runtime.keyboardHeight > 0
                    ? runtime.keyboardHeight + (runtime.isComposerFocused ? 120 : 102)
                    : bottomInset + (runtime.isComposerFocused ? 120 : 102))
                .padding(.bottom, topInset + 20)
            }
            .scaleEffect(x: 1, y: -1)
            .mask(transcriptEdgeFade(topInset: topInset))
        } else {
            renderNode(node)
        }
    }

    @ViewBuilder
    private func renderFooter(_ node: IosNativeNode, bottomInset: CGFloat) -> some View {
        renderNode(node)
            .environment(\.composerBottomInset, max(bottomInset - 10, 0))
            .frame(maxWidth: .infinity)
    }

    /// The dock's last row: the composer (or a question's options), then the
    /// Call button, bottoms aligned and the same height.
    @ViewBuilder
    private func renderDockRow(
        footer: IosNativeNode,
        callButton: IosNativeNode?,
        bottomInset: CGFloat
    ) -> some View {
        HStack(alignment: .bottom, spacing: 0) {
            renderNode(footer)
                .frame(maxWidth: .infinity)
            if let callButton,
               case let .fab(_, _, label, isExpanded, onTapId) = callButton
            {
                FabView(label: label, systemImage: "phone.fill", isExpanded: isExpanded) {
                    runtime.composerTextView?.dismissKeyboardByGesture()
                    runtime.dispatchTap(onTapId)
                }
                .modifier(LaikaDockMarginsModifier(leading: 0, trailing: 10))
                .transition(
                    .move(edge: .trailing)
                        .combined(with: .scale(scale: 0.5))
                        .combined(with: .opacity)
                )
            }
        }
        .environment(\.composerBottomInset, max(bottomInset - 10, 0))
        .dockMotion(callButton == nil)
        .dockMotion(runtime.isComposerFocused)
    }

    /// The transcript's own edges fade out (like CSS `mask-image`) instead
    /// of a colored overlay: messages thin into the screen background under
    /// the status bar (or title bar) and as they reach the bottom.
    ///
    /// The two fades mirror each other: the same height (the top inset plus
    /// 20 pt) measured from the top edge and from the bottom of what is
    /// visible (the screen's bottom edge, or the top of the keyboard), with
    /// opacity 0% at the edge, 20% halfway and 100% at the inner end. The top
    /// one ends where the oldest message sits when scrolled all the way up.
    private func transcriptEdgeFade(topInset: CGFloat) -> some View {
        GeometryReader { geo in
            let h = max(geo.size.height, 1)
            let fadeHeight = topInset + 20
            let midOpacity = 0.2
            let visibleBottom = h - runtime.keyboardHeight
            let fraction = { (y: CGFloat) in min(max(y / h, 0), 1) }
            let topMid = fraction(fadeHeight / 2)
            let topSolid = fraction(fadeHeight)
            let bottomSolid = max(fraction(visibleBottom - fadeHeight), topSolid)
            let bottomMid = max(fraction(visibleBottom - fadeHeight / 2), bottomSolid)
            let bottomEdge = max(fraction(visibleBottom), bottomMid)
            LinearGradient(
                stops: [
                    .init(color: .clear, location: 0),
                    .init(color: .black.opacity(midOpacity), location: topMid),
                    .init(color: .black, location: topSolid),
                    .init(color: .black, location: bottomSolid),
                    .init(color: .black.opacity(midOpacity), location: bottomMid),
                    .init(color: .clear, location: bottomEdge),
                    .init(color: .clear, location: 1),
                ],
                startPoint: .top,
                endPoint: .bottom
            )
        }
    }

    private func renderNode(_ node: IosNativeNode) -> AnyView {
        AnyView(renderNodeContent(node))
    }

    @ViewBuilder
    private func renderNodeContent(_ node: IosNativeNode) -> some View {
        switch node {
        case let .screen(_, isReplaying, transcript, footer, _, _, _, _, _, _, _):
            VStack(spacing: 0) {
                renderNode(transcript)
                if !isReplaying {
                    renderNode(footer)
                }
            }
            .background(Gruvbox.background.ignoresSafeArea())

        case let .transcript(replayNotice, emptyNotice, items, thinkingIndicator):
            ScrollView(showsIndicators: false) {
                VStack(alignment: .leading, spacing: 12) {
                    if let replay = replayNotice { renderNode(replay) }
                    if let empty = emptyNotice { renderNode(empty) }
                    ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                        renderNode(item)
                    }
                    if let thinking = thinkingIndicator { renderNode(thinking) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16)
                .padding(.top, 20)
                .padding(.bottom, 96)
                .scaleEffect(x: 1, y: -1)
            }
            .scaleEffect(x: 1, y: -1)

        case let .replayNotice(loaded, total, _, _, _):
            Text("catching up — \(loaded)/\(total)")
                .font(Gruvbox.font(size: 11))
                .foregroundColor(Gruvbox.muted)
                .frame(maxWidth: .infinity, alignment: .center)

        case let .emptyNotice(text):
            Text(text)
                .font(Gruvbox.font(size: 14))
                .foregroundColor(Gruvbox.muted)
                .frame(maxWidth: .infinity, alignment: .center)
                .padding(.vertical, 64)

        case let .dateSeparator(_, label):
            // The line that starts a day: a rule, the day and time, a rule.
            HStack(spacing: 12) {
                Rectangle().fill(Gruvbox.line).frame(height: 1)
                Text(label)
                    .font(Gruvbox.font(size: 11))
                    .foregroundColor(Gruvbox.muted)
                    .fixedSize()
                Rectangle().fill(Gruvbox.line).frame(height: 1)
            }
            .frame(maxWidth: .infinity)
            .padding(.top, 20)
            .padding(.bottom, 4)
            .accessibilityElement(children: .combine)

        case let .bubble(id, role, _, displayText, markdownBlocks, isPending, _, groupedWithPrev, groupedWithNext, attachments, threadLinks, retry, reveal):
            BubbleRowView(
                id: id,
                role: role,
                displayText: displayText,
                markdownBlocks: markdownBlocks,
                isPending: isPending,
                groupedWithPrev: groupedWithPrev,
                groupedWithNext: groupedWithNext,
                attachments: attachments,
                threadLinks: threadLinks,
                retry: retry,
                reveal: reveal,
                onTapAttachment: { handlerId in
                    runtime.composerTextView?.dismissKeyboardByGesture()
                    runtime.dispatchTap(handlerId)
                }
            )

        case let .modalSheet(title, status, _, displayText, markdownBlocks, error, onCloseId):
            ModalSheetView(
                title: title,
                status: status,
                displayText: displayText,
                markdownBlocks: markdownBlocks,
                error: error,
                bottomInset: 0,
                viewportHeight: 720,
                onClose: {
                    runtime.dispatchTap(onCloseId)
                }
            )

        case let .thinkingIndicator(text):
            Text(text)
                .font(Gruvbox.font(size: 11).italic())
                .foregroundColor(Gruvbox.muted)

        case let .threadCard(_, name, title, meta, isStopping, status, onCancelId, onOpenId):
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    // The text opens the thread's conversation in a sheet.
                    Button {
                        runtime.composerTextView?.dismissKeyboardByGesture()
                        runtime.dispatchTap(onOpenId)
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text("🧵 \(name.map { "#\($0)" } ?? title)")
                                    .font(Gruvbox.font(size: 13))
                                    .foregroundColor(Gruvbox.foreground)
                                    .lineLimit(1)
                                    .layoutPriority(1)
                                if name != nil {
                                    Text(title)
                                        .font(Gruvbox.font(size: 13))
                                        .foregroundColor(Gruvbox.muted)
                                        .lineLimit(1)
                                }
                            }
                            Text(meta)
                                .font(Gruvbox.font(size: 11))
                                .foregroundColor(
                                    status == "failed" ? Gruvbox.negative
                                        : status == "needs_input" ? Gruvbox.warning
                                        : Gruvbox.muted
                                )
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("Opens the thread")
                    if let cancelId = onCancelId {
                        Button {
                            runtime.dispatchTap(cancelId)
                        } label: {
                            Text("✕")
                                .font(Gruvbox.font(size: 14))
                                .foregroundColor(Gruvbox.muted)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 4)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Stop \(title)")
                    }
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(Gruvbox.bubbleDim)
            .clipShape(RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).stroke(Gruvbox.line, lineWidth: 1))
            .opacity(isStopping ? 0.6 : 1)
            .frame(maxWidth: 320, alignment: .leading)

        case .threadSheet, .threadStep, .threadNote:
            // Drawn by ThreadSheetView, over the screen.
            EmptyView()

        case let .card(id, tone, icon, title, subtitle, status, parts, buttons, input, busy):
            CardView(
                tone: tone,
                icon: icon,
                title: title,
                subtitle: subtitle,
                status: status,
                parts: parts,
                buttons: buttons,
                input: input,
                busy: busy,
                tap: { handlerId in
                    runtime.composerTextView?.dismissKeyboardByGesture()
                    runtime.dispatchTap(handlerId)
                },
                submit: { handlerId, text in
                    runtime.dispatchInput(handlerId, text: text)
                }
            )
            // Its own identity, so its field keeps its text as messages arrive.
            .id("card-\(id)")

        case .unknown:
            // A node this app does not know (a newer bundle): nothing.
            EmptyView()

        case .callScreen, .callPill:
            // Drawn from the screen's call nodes (CallScreenView.swift).
            EmptyView()

        case .menuButton, .addButton, .sidebar, .fab:
            // Drawn by the screen: the top-left button, the dock row and the
            // drawer overlay.
            EmptyView()

        case let .questionOptionsBar(_, _, options, dismissText, onDismissId):
            HStack(spacing: 8) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(options) { opt in
                            Button {
                                runtime.dispatchTap(opt.onSelectHandlerId)
                            } label: {
                                Text(opt.label)
                                    .font(Gruvbox.font(size: 11))
                                    .foregroundColor(Gruvbox.primary)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 2)
                                    .background(Gruvbox.primary.opacity(0.18))
                                    .clipShape(Capsule())
                                    .overlay(
                                        Capsule().stroke(Gruvbox.primary, lineWidth: 1)
                                    )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                Button {
                    runtime.dispatchTap(onDismissId)
                } label: {
                    Text(dismissText ?? "×")
                        .font(Gruvbox.font(size: dismissText == nil ? 16 : 12))
                        .foregroundColor(Gruvbox.muted)
                        .padding(.horizontal, 4)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(dismissText ?? "Dismiss question")
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity)
            .modifier(LaikaPillModifier())
            .padding(.top, 4)

        case let .intentRail(candidates, onCloseId):
            IntentPickerSheetView(
                candidates: candidates,
                bottomInset: 0,
                viewportHeight: 720,
                onSelect: { handlerId in
                    runtime.dispatchTap(handlerId)
                },
                onClose: {
                    runtime.dispatchTap(onCloseId)
                }
            )

        case let .attributedComposer(
            draft,
            placeholder,
            spans,
            predictedIntentSkill,
            _,
            _,
            predictedIntentIsPicked,
            _,
            showRailToggle,
            onToggleId,
            onInputId,
            onSubmitId,
            canSubmit,
            threadSuggestions,
            showSend,
            focused,
            onFocusId,
            onBlurId,
            voice,
            addButton
        ):
            VStack(alignment: .leading, spacing: 0) {
                if !threadSuggestions.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(threadSuggestions, id: \.name) { item in
                                Button {
                                    runtime.dispatchTap(item.onSelectHandlerId)
                                } label: {
                                    Text("#\(item.name)")
                                        .font(Gruvbox.font(size: 12))
                                        .foregroundColor(Gruvbox.primary)
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 3)
                                        .background(Gruvbox.primary.opacity(0.18))
                                        .clipShape(Capsule())
                                }
                                .buttonStyle(.plain)
                                .accessibilityHint(item.title)
                            }
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.bottom, 6)
                }
                HStack(alignment: .bottom, spacing: 8) {
                    HStack(alignment: .bottom, spacing: 4) {
                        if let addButton, case let .addButton(label, onTapId) = addButton {
                            AddButtonView(label: label) {
                                runtime.dispatchTap(onTapId)
                            }
                            .transition(.scale(scale: 0.4).combined(with: .opacity))
                        }
                        // While a voice message records, the field shows it; the
                        // text view stays (hidden), so its focus is not lost.
                        ZStack(alignment: .leading) {
                            AttributedComposerInputView(
                                runtime: runtime,
                                draft: draft,
                                placeholder: placeholder,
                                highlightSpans: spans,
                                isFocused: runtime.isComposerFocused,
                                onInput: { runtime.dispatchInput(onInputId, text: $0) },
                                onTapSpan: { runtime.dispatchTap($0) },
                                onSubmit: { if canSubmit { runtime.dispatchTap(onSubmitId) } }
                            )
                            .opacity(voice?.recording == nil ? 1 : 0)
                            .allowsHitTesting(voice?.recording == nil)
                            if let recording = voice?.recording {
                                VoiceRecordingRow(recording: recording)
                            }
                        }
                        .frame(maxWidth: .infinity)

                        if let skill = predictedIntentSkill, !skill.isEmpty {
                            PredictedIntentBadgeView(
                                skill: skill,
                                isPicked: predictedIntentIsPicked,
                                onTrigger: {
                                    runtime.composerTextView?.dismissKeyboardByGesture()
                                    runtime.dispatchTap(onToggleId)
                                }
                            )
                            .padding(.bottom, 1)
                        } else if showRailToggle {
                            PredictedIntentBadgeView(
                                skill: "⋯",
                                isPicked: false,
                                onTrigger: {
                                    runtime.composerTextView?.dismissKeyboardByGesture()
                                    runtime.dispatchTap(onToggleId)
                                }
                            )
                            .padding(.bottom, 1)
                        }

                        if showSend {
                            Button {
                                runtime.dispatchTap(onSubmitId)
                            } label: {
                                ZStack {
                                    Circle()
                                        .fill(Gruvbox.primary)
                                        .frame(width: DockMetrics.fieldButton, height: DockMetrics.fieldButton)
                                    Image(systemName: "arrow.up")
                                        .font(.system(size: 15, weight: .bold))
                                        .foregroundColor(Gruvbox.background)
                                }
                            }
                            .buttonStyle(LaikaPressStyle())
                            .disabled(!canSubmit)
                            .opacity(canSubmit ? 1.0 : 0.3)
                            .accessibilityLabel("Send")
                            .transition(.scale(scale: 0.4).combined(with: .opacity))
                        } else if let voice {
                            VoiceMicButton(voice: voice, runtime: runtime)
                                .transition(.scale(scale: 0.4).combined(with: .opacity))
                        }
                    }
                    // The + takes the start; without it the text keeps a margin.
                    .padding(.leading, addButton == nil ? 16 : DockMetrics.fieldPadding)
                    .padding(.trailing, DockMetrics.fieldPadding)
                    .padding(.vertical, DockMetrics.fieldPadding)
                    .background(
                        Color.clear
                            .contentShape(Rectangle())
                            .onTapGesture {
                                runtime.composerTextView?.focusComposer()
                            }
                    )
                    .modifier(LaikaPillModifier(margins: false, highlighted: focused))
                    .dockMotion(showSend)
                    .dockMotion(focused)
                    .dockMotion(addButton == nil)
                }
                .modifier(LaikaDockMarginsModifier())
            }
            .frame(maxWidth: .infinity)
            .padding(.top, 4)
            // The field's focus is the platform's; the model hears of every
            // change, and hides or shows the buttons around the field.
            .onAppear {
                let id = runtime.isComposerFocused ? onFocusId : onBlurId
                if focused != runtime.isComposerFocused, id > 0 { runtime.dispatchTap(id) }
            }
            .onChange(of: runtime.isComposerFocused) { now in
                let id = now ? onFocusId : onBlurId
                if id > 0 { runtime.dispatchTap(id) }
            }
        }
    }
}

// MARK: - 5. Platform Hosting View Controller (`NativeChatViewController`)

#if canImport(UIKit)
@MainActor
public final class NativeChatViewController: UIHostingController<NativeChatView> {
    private let chatRuntime: NativeChatRuntime
    private var foregroundObserver: NSObjectProtocol?
    private var backgroundObserver: NSObjectProtocol?
    private var keyboardChangeObserver: NSObjectProtocol?
    private var keyboardHideObserver: NSObjectProtocol?
    private var hookedPans = Set<ObjectIdentifier>()
    private weak var transcriptScrollView: UIScrollView?
    private var dismissedThisDrag = false

    public init(bundleJS: String, apiBaseUrl: String? = nil) {
        let runtime = NativeChatRuntime(bundleJS: bundleJS, apiBaseUrl: apiBaseUrl)
        self.chatRuntime = runtime
        super.init(rootView: NativeChatView(runtime: runtime))
    }

    @available(*, unavailable)
    required dynamic init?(coder aDecoder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override public func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Gruvbox.uiBackground
        let nc = NotificationCenter.default

        foregroundObserver = nc.addObserver(
            forName: UIApplication.didBecomeActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                self?.chatRuntime.appForeground()
                // Back with the keyboard only if it was up when the app left.
                if self?.chatRuntime.isComposerFocused == true {
                    self?.chatRuntime.composerTextView?.focusComposer()
                }
            }
        }

        backgroundObserver = nc.addObserver(
            forName: UIApplication.didEnterBackgroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                self?.chatRuntime.appBackground()
            }
        }

        keyboardChangeObserver = nc.addObserver(
            forName: UIResponder.keyboardWillChangeFrameNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            let endScreen = (note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue
            let duration = (note.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double) ?? 0.25
            let curveRaw = (note.userInfo?[UIResponder.keyboardAnimationCurveUserInfoKey] as? UInt) ?? 7
            MainActor.assumeIsolated {
                guard let self = self, let endScreen = endScreen else { return }
                let end = self.view.window.map {
                    self.view.convert(endScreen, from: $0.screen.coordinateSpace)
                } ?? endScreen
                let overlap = max(0, self.view.bounds.intersection(end).height)
                self.updateKeyboardOverlap(overlap, duration: duration, curveRaw: curveRaw)
            }
        }

        keyboardHideObserver = nc.addObserver(
            forName: UIResponder.keyboardWillHideNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            let duration = (note.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double) ?? 0.25
            let curveRaw = (note.userInfo?[UIResponder.keyboardAnimationCurveUserInfoKey] as? UInt) ?? 7
            MainActor.assumeIsolated {
                self?.updateKeyboardOverlap(0, duration: duration, curveRaw: curveRaw)
            }
        }
    }

    override public func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        configureScrollViews(in: view)
        installTapOutside()
    }

    private var tapOutsideInstalled = false

    /// A tap anywhere outside the field lets go of it: the keyboard goes
    /// down and the buttons around the field come back. The tap still
    /// reaches what it landed on.
    private func installTapOutside() {
        guard !tapOutsideInstalled else { return }
        tapOutsideInstalled = true
        let tap = UITapGestureRecognizer(target: self, action: #selector(tappedOutside(_:)))
        tap.cancelsTouchesInView = false
        view.addGestureRecognizer(tap)
    }

    @objc private func tappedOutside(_ tap: UITapGestureRecognizer) {
        guard let tv = chatRuntime.composerTextView, tv.isFirstResponder else { return }
        if !composerField(of: tv).contains(tap.location(in: view)) {
            tv.dismissKeyboardByGesture()
        }
    }

    override public func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        configureScrollViews(in: view)
    }

    private func updateKeyboardOverlap(_ target: CGFloat, duration: Double, curveRaw: UInt = 7) {
        let old = chatRuntime.keyboardHeight
        guard abs(old - target) > 0.5 else { return }
        let safeBottom = view.safeAreaInsets.bottom
        let oldTopPadding = old > 0 ? old + 108 : safeBottom + 90
        let newTopPadding = target > 0 ? target + 108 : safeBottom + 90
        let paddingDelta = newTopPadding - oldTopPadding

        // Native iOS keyboard curve (UIViewAnimationCurve 7 = cubic-bezier(0.22, 1.0, 0.36, 1.0)):
        // high initial velocity that snaps immediately with the keyboard instead of lagging behind.
        withAnimation(.timingCurve(0.22, 1.0, 0.36, 1.0, duration: min(duration, 0.22))) {
            chatRuntime.keyboardHeight = target
            // The main composer's keyboard, not the thread sheet's.
            chatRuntime.isComposerFocused =
                target > 0 && chatRuntime.composerTextView?.isFirstResponder == true
        }

        guard let sv = transcriptScrollView else { return }
        let options = UIView.AnimationOptions(rawValue: curveRaw << 16)
            .union([.allowUserInteraction, .beginFromCurrentState])

        // In the flipped ScrollView (`scaleEffect(x: 1, y: -1)`), `LazyVStack`'s `.padding(.top)`
        // sits at the visual bottom (between the newest message and the screen bottom).
        // - When `contentOffset.y == 0` (at the bottom of the messages container) and the
        //   keyboard opens (`target > old`), `.padding(.top)` grows by `paddingDelta`, which
        //   automatically lifts all messages above the keyboard + composer while keeping
        //   `contentOffset.y == 0`.
        // - If the user is actively dragging/decelerating or scrolled up into history when
        //   the keyboard slides down (`target < old`), shifting `contentOffset.y` by
        //   `paddingDelta` cancels out the `.padding(.top)` change so the messages under
        //   the finger never jump or lag.
        if sv.isTracking || sv.isDecelerating || sv.contentOffset.y > 40 {
            UIView.animate(withDuration: min(duration, 0.22), delay: 0, options: options) {
                let nextY = max(0, sv.contentOffset.y + paddingDelta)
                sv.contentOffset = CGPoint(x: sv.contentOffset.x, y: nextY)
            }
        } else if target > old && sv.contentOffset.y > 0 {
            UIView.animate(withDuration: min(duration, 0.22), delay: 0, options: options) {
                sv.contentOffset = CGPoint(x: sv.contentOffset.x, y: 0)
            }
        }
    }

    /// Configures all transcript scroll views with `.keyboardDismissMode = .none`
    /// and attaches `listPanned(_:)` so short slides never drop the keyboard,
    /// while a big slide down (or dragging down into the composer) dismisses it.
    private func configureScrollViews(in root: UIView) {
        if let sv = root as? UIScrollView {
            sv.keyboardDismissMode = .none
            if !(sv is UITextView) && sv.bounds.height > 120 {
                if transcriptScrollView !== sv {
                    transcriptScrollView = sv
                }
                if hookedPans.insert(ObjectIdentifier(sv)).inserted {
                    sv.panGestureRecognizer.addTarget(self, action: #selector(listPanned(_:)))
                }
            }
        }
        for sub in root.subviews {
            configureScrollViews(in: sub)
        }
    }

    @objc private func listPanned(_ pan: UIPanGestureRecognizer) {
        guard chatRuntime.keyboardHeight > 0 else { return }
        switch pan.state {
        case .began:
            dismissedThisDrag = false
        case .changed:
            let finger = pan.location(in: view).y
            if pan.translation(in: view).y > 0, finger >= composerTop() {
                dismissKeyboardByGesture()
            }
        case .ended:
            let travel = pan.translation(in: view).y
            let speed = pan.velocity(in: view).y
            let visible = view.bounds.height - chatRuntime.keyboardHeight
            if travel > visible * 0.4 || (travel > 60 && speed > 1800) {
                dismissKeyboardByGesture()
            }
        default:
            break
        }
    }

    private func dismissKeyboardByGesture() {
        guard !dismissedThisDrag else { return }
        dismissedThisDrag = true
        chatRuntime.composerTextView?.dismissKeyboardByGesture()
    }

    /// The field as the finger sees it: the text, its padding, and the send
    /// button and microphone inside the pill at its right.
    private func composerField(of tv: UIView) -> CGRect {
        let text = tv.convert(tv.bounds, to: view)
        let left = text.minX - 22
        return CGRect(
            x: left,
            y: text.minY - 12,
            width: max(view.bounds.width - 6 - left, text.width),
            height: text.height + 24
        )
    }

    private func composerTop() -> CGFloat {
        if let tv = chatRuntime.composerTextView, tv.window != nil {
            return tv.convert(tv.bounds, to: view).minY - 16
        }
        return view.bounds.height - chatRuntime.keyboardHeight - 80
    }

    deinit {
        if let obs = foregroundObserver {
            NotificationCenter.default.removeObserver(obs)
        }
        if let obs = backgroundObserver {
            NotificationCenter.default.removeObserver(obs)
        }
        if let obs = keyboardChangeObserver {
            NotificationCenter.default.removeObserver(obs)
        }
        if let obs = keyboardHideObserver {
            NotificationCenter.default.removeObserver(obs)
        }
    }
}
#elseif canImport(AppKit)
@MainActor
public final class NativeChatViewController: NSHostingController<NativeChatView> {
    public let chatRuntime: NativeChatRuntime
    private var foregroundObserver: NSObjectProtocol?
    private var clickOutsideMonitor: Any?

    public init(bundleJS: String, apiBaseUrl: String? = nil) {
        let runtime = NativeChatRuntime(bundleJS: bundleJS, apiBaseUrl: apiBaseUrl)
        self.chatRuntime = runtime
        super.init(rootView: NativeChatView(runtime: runtime))
    }

    @available(*, unavailable)
    required dynamic init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override public func viewDidLoad() {
        super.viewDidLoad()
        view.wantsLayer = true
        view.layer?.backgroundColor = NSColor.clear.cgColor
        foregroundObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didBecomeActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                self?.chatRuntime.appForeground()
                // Back with the keyboard only if it was up when the app left.
                if self?.chatRuntime.isComposerFocused == true {
                    self?.chatRuntime.composerTextView?.focusComposer()
                }
            }
        }
        // A click anywhere outside the field lets go of it, and the buttons
        // around the field come back. The click still reaches its target.
        clickOutsideMonitor = NSEvent.addLocalMonitorForEvents(matching: .leftMouseDown) {
            [weak self] event in
            MainActor.assumeIsolated { self?.clickedSomewhere(event) }
            return event
        }
    }

    private func clickedSomewhere(_ event: NSEvent) {
        guard let tv = chatRuntime.composerTextView,
              let window = tv.window, event.window === window,
              window.firstResponder === tv
        else { return }
        let field = tv.enclosingScrollView ?? tv
        let text = field.convert(field.bounds, to: nil)
        // The text, its padding, and the send button and microphone at its right.
        let pill = CGRect(
            x: text.minX - 22,
            y: text.minY - 12,
            width: text.width + 22 + 60,
            height: text.height + 24
        )
        if !pill.contains(event.locationInWindow) {
            tv.dismissKeyboardByGesture()
        }
    }

    public func reload() {
        chatRuntime.appForeground()
    }

    public func zoomIn() {
        chatRuntime.setUiScale(chatRuntime.uiScale + 0.1)
    }

    public func zoomOut() {
        chatRuntime.setUiScale(chatRuntime.uiScale - 0.1)
    }

    public func resetZoom() {
        chatRuntime.setUiScale(1.0)
    }

    deinit {
        if let obs = foregroundObserver {
            NotificationCenter.default.removeObserver(obs)
        }
        if let monitor = clickOutsideMonitor {
            NSEvent.removeMonitor(monitor)
        }
    }
}
#endif
