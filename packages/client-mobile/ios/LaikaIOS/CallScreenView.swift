import SwiftUI

/// The call screen of the iOS and macOS apps: the `CallScreen` node
/// (`packages/client/view/call.ui.ts`) over the whole chat, and the
/// `CallPill` a minimized call leaves above the footer.
///
/// - Top: the chevron (minimize), the mode's title and details, the time left.
/// - Middle: the dot figure, `CallFigureView`, drawn with `TimelineView` +
///   `Canvas`. Its maths mirror `packages/client/view/call-figure.shapes.ts`
///   number for number; change both together.
/// - Bottom: Laika's lines rising and fading before they reach the figure,
///   then the round controls.
///
/// The voice levels never go through JS: the figure reads them from
/// `CallManager` (`CallModule.swift`) each frame. With Reduce Motion on, the
/// figure is one still shape per state.

// MARK: - Finding the call's nodes

extension Array where Element == IosNativeNode {
    /// The rows `CallBarView` draws: the choice of mode, not the screen or pill.
    var callBarRows: [IosNativeNode] {
        filter {
            switch $0 {
            case .callScreen, .callPill: return false
            default: return true
            }
        }
    }

    var callPill: IosNativeNode? {
        first { if case .callPill = $0 { return true } else { return false } }
    }

    var callScreen: IosNativeNode? {
        first { if case .callScreen = $0 { return true } else { return false } }
    }
}

extension NativeChatRuntime {
    /// The call screen to show now, if any.
    var callScreenNode: IosNativeNode? {
        guard let root = rootNode,
              case let .screen(_, _, _, _, _, _, _, _, callBar, _, _, _) = root
        else { return nil }
        return callBar.callScreen
    }
}

extension View {
    /// The call screen over the whole chat while the tree has one: a
    /// full-screen cover on iOS, an overlay filling the window on macOS.
    func callScreenCover(
        runtime: NativeChatRuntime,
        topInset: CGFloat,
        onShow: @escaping () -> Void
    ) -> some View {
        modifier(CallScreenCoverModifier(runtime: runtime, topInset: topInset, onShow: onShow))
    }
}

private struct CallScreenCoverModifier: ViewModifier {
    @ObservedObject var runtime: NativeChatRuntime
    let topInset: CGFloat
    let onShow: () -> Void

    func body(content: Content) -> some View {
        #if os(iOS)
        content.fullScreenCover(
            isPresented: Binding(
                get: { runtime.callScreenNode != nil },
                // Only the tree closes it (minimize, End, Dismiss).
                set: { _ in }
            )
        ) {
            CallScreenHost(runtime: runtime)
                .onAppear(perform: onShow)
        }
        #else
        content.overlay {
            if runtime.callScreenNode != nil {
                CallScreenHost(runtime: runtime)
                    .padding(.top, topInset)
                    .background(Gruvbox.background)
                    .transition(.opacity)
                    .onAppear(perform: onShow)
            }
        }
        #endif
    }
}

/// Reads the newest `CallScreen` node itself, so the cover always shows the
/// current tree.
private struct CallScreenHost: View {
    @ObservedObject var runtime: NativeChatRuntime

    var body: some View {
        if let node = runtime.callScreenNode,
           case let .callScreen(
               title, time, timeWarning, details, detailsWarning, figure,
               notice, failure, lines, controls, onMinimizeHandlerId
           ) = node
        {
            CallScreenView(
                title: title,
                time: time,
                timeWarning: timeWarning,
                details: details,
                detailsWarning: detailsWarning,
                figure: CallFigureMode(rawValue: figure) ?? .cloud,
                notice: notice,
                failure: failure,
                lines: lines,
                controls: controls,
                onMinimizeHandlerId: onMinimizeHandlerId,
                tap: { runtime.dispatchTap($0) }
            )
        } else {
            Gruvbox.background.ignoresSafeArea()
        }
    }
}

// MARK: - The screen

struct CallScreenView: View {
    let title: String
    let time: String?
    let timeWarning: Bool
    let details: String
    let detailsWarning: Bool
    let figure: CallFigureMode
    let notice: String?
    let failure: String?
    let lines: [NativeCallLine]
    let controls: [NativeCallControl]
    let onMinimizeHandlerId: Int?
    let tap: (Int) -> Void

    var body: some View {
        VStack(spacing: 0) {
            header
            GeometryReader { geo in
                let side = min(geo.size.width * 0.72, geo.size.height * 0.62, 340)
                ZStack(alignment: .top) {
                    CallFigureView(mode: figure)
                        .frame(width: side, height: side)
                        .position(x: geo.size.width / 2, y: geo.size.height * 0.34)
                        .accessibilityHidden(true)
                    risingLines
                        .frame(height: geo.size.height * 0.58)
                        .frame(maxHeight: .infinity, alignment: .bottom)
                }
            }
            if let message = failure ?? notice {
                Text(message)
                    .font(Gruvbox.font(size: failure != nil ? 15 : 13))
                    .foregroundColor(failure != nil ? Gruvbox.negative : Gruvbox.primary)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 24)
                    .padding(.bottom, 8)
            }
            HStack(spacing: 28) {
                ForEach(controls, id: \.kind) { control in
                    controlButton(control)
                }
            }
            .padding(.top, 12)
            .padding(.bottom, 20)
        }
        .frame(maxWidth: 600)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Gruvbox.background.ignoresSafeArea())
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Voice call")
    }

    private var header: some View {
        HStack(alignment: .center, spacing: 8) {
            if let id = onMinimizeHandlerId {
                Button { tap(id) } label: {
                    Image(systemName: "chevron.down")
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundColor(Gruvbox.foreground)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Minimize")
            } else {
                Color.clear.frame(width: 44, height: 44)
            }
            VStack(spacing: 2) {
                Text(title)
                    .font(Gruvbox.font(size: 15, weight: .medium))
                    .foregroundColor(Gruvbox.foreground)
                    .lineLimit(1)
                if !details.isEmpty {
                    Text(details)
                        .font(Gruvbox.font(size: 12))
                        .foregroundColor(detailsWarning ? Gruvbox.primary : Gruvbox.muted)
                        .lineLimit(1)
                }
            }
            .frame(maxWidth: .infinity)
            Text(time ?? "")
                .font(Gruvbox.font(size: 14))
                .monospacedDigit()
                .foregroundColor(timeWarning ? Gruvbox.primary : Gruvbox.muted)
                .frame(width: 64, alignment: .trailing)
                .accessibilityLabel(time.map { "\($0) left" } ?? "")
        }
        .padding(.horizontal, 12)
        .padding(.top, 8)
    }

    /// Newest at the bottom; older lines rise and fade out before the figure.
    private var risingLines: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(lines, id: \.key) { line in
                Text(line.text)
                    .font(Gruvbox.font(size: line.kind == "tool" ? 12 : 15))
                    .foregroundColor(line.kind == "tool" ? Gruvbox.muted : Gruvbox.foreground)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .padding(.horizontal, 24)
        .padding(.bottom, 12)
        .frame(maxHeight: .infinity, alignment: .bottom)
        .clipped()
        .mask(
            LinearGradient(
                stops: [
                    .init(color: .clear, location: 0.08),
                    .init(color: .black, location: 0.6),
                    .init(color: .black, location: 1),
                ],
                startPoint: .top,
                endPoint: .bottom
            )
        )
        .animation(.easeOut(duration: 0.4), value: lines.map(\.key))
    }

    private func controlButton(_ control: NativeCallControl) -> some View {
        let (symbol, fill, ink): (String, Color, Color) = {
            switch control.kind {
            case "mute": return ("mic.fill", Gruvbox.surface, Gruvbox.foreground)
            case "unmute": return ("mic.slash.fill", Gruvbox.foreground, Gruvbox.background)
            case "extend": return ("clock", Gruvbox.surface, Gruvbox.foreground)
            case "end": return ("phone.down.fill", Gruvbox.negative, Gruvbox.background)
            default: return ("xmark", Gruvbox.surface, Gruvbox.foreground)
            }
        }()
        return Button { tap(control.onSelectHandlerId) } label: {
            VStack(spacing: 6) {
                Image(systemName: symbol)
                    .font(.system(size: 20, weight: .medium))
                    .foregroundColor(ink)
                    .frame(width: 58, height: 58)
                    .background(Circle().fill(fill))
                Text(control.label)
                    .font(Gruvbox.font(size: 11))
                    .foregroundColor(Gruvbox.muted)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(control.label)
    }
}

/// A minimized call above the footer: `📞 Weekly review · 4:12`; tap to open.
struct CallPillView: View {
    let node: IosNativeNode
    let tap: (Int) -> Void

    var body: some View {
        if case let .callPill(text, warning, onOpenHandlerId) = node {
            Button { tap(onOpenHandlerId) } label: {
                Text(text)
                    .font(Gruvbox.font(size: 13, weight: .medium))
                    .monospacedDigit()
                    .foregroundColor(warning ? Gruvbox.primary : Gruvbox.foreground)
                    .padding(.horizontal, 16)
                    .frame(minHeight: 36)
                    .background(Gruvbox.surface)
                    .clipShape(Capsule())
                    .overlay(Capsule().stroke(Gruvbox.primary, lineWidth: 1))
                    .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .padding(.bottom, 8)
            .accessibilityLabel(text)
            .accessibilityHint("Open the call")
        }
    }
}

// MARK: - The figure (mirrors call-figure.shapes.ts)

enum CallFigureMode: String {
    case listen, speak, think, cloud
}

enum CallFigureShape {
    case ring, wide, small, triangle, square, spiral, cloud, two
}

enum CallFigureMath {
    static let dotCount = 54
    static let tau = Double.pi * 2

    /// Gruvbox, from `design/tokens.css`: orange, yellow, aqua, blue, purple, fg.
    static let colors: [Color] = [
        Color(red: 254 / 255, green: 128 / 255, blue: 25 / 255),
        Color(red: 250 / 255, green: 189 / 255, blue: 47 / 255),
        Color(red: 142 / 255, green: 192 / 255, blue: 124 / 255),
        Color(red: 131 / 255, green: 165 / 255, blue: 152 / 255),
        Color(red: 211 / 255, green: 134 / 255, blue: 155 / 255),
        Color(red: 235 / 255, green: 219 / 255, blue: 178 / 255),
    ]

    struct Motion {
        let sequence: [CallFigureShape]
        let holdMs: Double
        let ease: Double
        let spin: Double
        let dim: Double
        let scale: Double
        let levelGain: Double
    }

    static func motion(_ mode: CallFigureMode) -> Motion {
        switch mode {
        case .listen:
            return Motion(sequence: [.wide, .ring], holdMs: 2600, ease: 0.025, spin: 0.0001, dim: 1, scale: 0.92, levelGain: 0.28)
        case .speak:
            return Motion(sequence: [.ring, .triangle, .small, .square, .two], holdMs: 620, ease: 0.11, spin: 0.0003, dim: 1, scale: 0.9, levelGain: 0.32)
        case .think:
            return Motion(sequence: [.spiral], holdMs: 9999, ease: 0.06, spin: 0.0022, dim: 1, scale: 1, levelGain: 0)
        case .cloud:
            return Motion(sequence: [.cloud], holdMs: 9999, ease: 0.02, spin: 0.00006, dim: 0.45, scale: 1, levelGain: 0)
        }
    }

    static func stillShape(_ mode: CallFigureMode) -> CallFigureShape {
        switch mode {
        case .listen: return .ring
        case .speak: return .triangle
        case .think: return .spiral
        case .cloud: return .cloud
        }
    }

    static func noise(_ i: Int, _ k: Int) -> Double {
        let x = sin(Double(i) * 127.1 + Double(k) * 311.7) * 43758.5453
        return x - floor(x)
    }

    private static func onCircle(_ i: Int, _ r: Double) -> CGPoint {
        let a = Double(i) / Double(dotCount) * tau
        return CGPoint(x: cos(a) * r, y: sin(a) * r)
    }

    private static func onPolygon(_ i: Int, _ sides: Int, _ turn: Double) -> CGPoint {
        let t = Double(i) / Double(dotCount) * Double(sides)
        let k = floor(t)
        let f = t - k
        func a(_ j: Double) -> Double { turn + j / Double(sides) * tau }
        return CGPoint(
            x: (cos(a(k)) * (1 - f) + cos(a(k + 1)) * f) * 0.82,
            y: (sin(a(k)) * (1 - f) + sin(a(k + 1)) * f) * 0.82
        )
    }

    static func target(_ shape: CallFigureShape, _ i: Int) -> CGPoint {
        switch shape {
        case .ring: return onCircle(i, 0.78)
        case .wide: return onCircle(i, 0.62 + noise(i, 1) * 0.34)
        case .small: return onCircle(i, 0.42)
        case .triangle: return onPolygon(i, 3, -Double.pi / 2)
        case .square: return onPolygon(i, 4, Double.pi / 4)
        case .spiral:
            let r = 0.08 + 0.36 * (Double(i) / Double(dotCount))
            let a = Double(i) * 0.55
            return CGPoint(x: cos(a) * r, y: sin(a) * r)
        case .two: return onCircle(i, i % 2 == 1 ? 0.8 : 0.4)
        case .cloud:
            let r = 0.25 + noise(i, 2) * 0.7
            let a = noise(i, 3) * tau
            return CGPoint(x: cos(a) * r, y: sin(a) * r)
        }
    }

    static func shapeAt(_ mode: CallFigureMode, _ nowMs: Double) -> CallFigureShape {
        let m = motion(mode)
        let index = Int(floor(max(0, nowMs) / m.holdMs)) % m.sequence.count
        return m.sequence[index]
    }

    static func easeFor(_ ease: Double, _ dtMs: Double) -> Double {
        1 - pow(1 - ease, max(0, dtMs) / (1000 / 60))
    }

    static func smoothLevel(_ previous: Double, _ next: Double, _ dtMs: Double) -> Double {
        let target = min(1, max(0, next))
        if target >= previous { return previous + (target - previous) * easeFor(0.5, dtMs) }
        return previous + (target - previous) * easeFor(0.08, dtMs)
    }

    static func scale(_ mode: CallFigureMode, _ level: Double) -> Double {
        let m = motion(mode)
        return m.scale + m.levelGain * min(1, max(0, level))
    }
}

/// The dots and how they last moved: kept across frames, mutated while drawing.
private final class CallFigureState {
    struct Dot {
        var x: Double
        var y: Double
        let size: Double
        let alpha: Double
        let color: Color
        let phase: Double
    }

    var dots: [Dot]
    var start: Date?
    var last: Date?
    var level = 0.0
    var turn = 0.0

    init() {
        dots = (0..<CallFigureMath.dotCount).map { i in
            let p = CallFigureMath.target(.cloud, i)
            return Dot(
                x: p.x, y: p.y,
                size: 0.012 + CallFigureMath.noise(i, 4) * 0.03,
                alpha: 0.25 + CallFigureMath.noise(i, 5) * 0.7,
                color: CallFigureMath.colors[i % CallFigureMath.colors.count],
                phase: CallFigureMath.noise(i, 6) * CallFigureMath.tau
            )
        }
    }

    /// Ease the dots toward this frame's shape and draw them.
    func draw(_ gc: GraphicsContext, size: CGSize, now: Date, mode: CallFigureMode, still: Bool) {
        let started = start ?? now
        start = started
        let dt = min(100, max(0, now.timeIntervalSince(last ?? now) * 1000))
        last = now
        let t = now.timeIntervalSince(started) * 1000
        let motion = CallFigureMath.motion(mode)
        let shape = still ? CallFigureMath.stillShape(mode) : CallFigureMath.shapeAt(mode, t)
        let k = still ? 1 : CallFigureMath.easeFor(motion.ease, dt)
        for i in dots.indices {
            let target = CallFigureMath.target(shape, i)
            dots[i].x += (target.x - dots[i].x) * k
            dots[i].y += (target.y - dots[i].y) * k
        }
        if !still {
            let levels = CallManager.shared.levels()
            let heard = mode == .listen ? levels.mic : mode == .speak ? levels.laika : 0
            level = CallFigureMath.smoothLevel(level, heard, dt)
            turn += dt * motion.spin
        }

        let half = min(size.width, size.height) / 2 * 0.74
        let scale = CallFigureMath.scale(mode, still ? 0 : level)
        let c = cos(turn)
        let s = sin(turn)
        for dot in dots {
            let jx = still ? 0 : cos(t * 0.0011 + dot.phase) * 0.03
            let jy = still ? 0 : sin(t * 0.0013 + dot.phase) * 0.03
            let x = (dot.x + jx) * scale
            let y = (dot.y + jy) * scale
            let px = size.width / 2 + (x * c - y * s) * half
            let py = size.height / 2 + (x * s + y * c) * half
            let r = max(1, dot.size * half * 2)
            gc.fill(
                Path(ellipseIn: CGRect(x: px - r, y: py - r, width: r * 2, height: r * 2)),
                with: .color(dot.color.opacity(dot.alpha * motion.dim))
            )
        }
    }
}

/// ~54 flat dots that gather into the state's shapes, turning slowly.
struct CallFigureView: View {
    let mode: CallFigureMode
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var state = CallFigureState()

    var body: some View {
        TimelineView(.animation(minimumInterval: nil, paused: reduceMotion)) { context in
            Canvas { gc, size in
                state.draw(gc, size: size, now: context.date, mode: mode, still: reduceMotion)
            }
        }
    }
}
