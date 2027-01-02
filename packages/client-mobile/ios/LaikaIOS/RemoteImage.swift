import SwiftUI
#if canImport(UIKit)
import UIKit
typealias PlatformImage = UIImage
#elseif canImport(AppKit)
import AppKit
typealias PlatformImage = NSImage
#endif

/// Loads the images a message carries, from the app's own server, signed the
/// way native `fetch` is (see Signer). Decoded images are kept in memory, so
/// a bubble scrolled away and back does not fetch again.
@MainActor
final class RemoteImageLoader: ObservableObject {
    enum Phase { case loading, loaded(PlatformImage), failed }

    @Published private(set) var phase: Phase = .loading
    private static let cache = NSCache<NSURL, PlatformImage>()
    private var loadedURL: URL?

    func load(_ url: URL) {
        guard loadedURL != url else { return }
        loadedURL = url
        if let hit = Self.cache.object(forKey: url as NSURL) {
            phase = .loaded(hit)
            return
        }
        phase = .loading
        var request = URLRequest(url: url)
        Signer.sign(&request)
        Task { [weak self] in
            let image: PlatformImage? = await {
                guard
                    let (data, response) = try? await URLSession.shared.data(for: request),
                    (response as? HTTPURLResponse).map({ (200..<300).contains($0.statusCode) }) ?? false
                else { return nil }
                return PlatformImage(data: data)
            }()
            guard let self, self.loadedURL == url else { return }
            if let image {
                Self.cache.setObject(image, forKey: url as NSURL)
                self.phase = .loaded(image)
            } else {
                self.phase = .failed
            }
        }
    }
}

/// An image in a message: as wide as the bubble up to its own size, in its
/// own shape from the first frame when the server said its size, so the
/// transcript does not jump when it arrives. A tap opens it.
struct RemoteImageView: View {
    let url: URL
    /// The image's size in pixels, when known.
    let pixelSize: CGSize?
    let label: String
    let onTap: () -> Void

    @StateObject private var loader = RemoteImageLoader()

    /// Images are drawn at twice the size they are shown (a sharp screenshot),
    /// so one wider than this many points is scaled down to fit.
    private static let maxWidth: CGFloat = 520

    private var aspect: CGFloat? {
        if case let .loaded(image) = loader.phase, image.size.height > 0 {
            return image.size.width / image.size.height
        }
        guard let pixelSize, pixelSize.height > 0 else { return nil }
        return pixelSize.width / pixelSize.height
    }

    private var width: CGFloat {
        guard let pixelSize else { return Self.maxWidth }
        return min(Self.maxWidth, pixelSize.width / 2)
    }

    var body: some View {
        Button(action: onTap) {
            content
                .frame(maxWidth: width, alignment: .leading)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(label))
        .onAppear { loader.load(url) }
        .onChange(of: url) { loader.load($0) }
    }

    @ViewBuilder private var content: some View {
        switch loader.phase {
        case let .loaded(image):
            platformImage(image)
                .resizable()
                .aspectRatio(aspect, contentMode: .fit)
        case .loading:
            placeholder(nil)
        case .failed:
            placeholder(label)
        }
    }

    private func placeholder(_ text: String?) -> some View {
        RoundedRectangle(cornerRadius: 10, style: .continuous)
            .fill(Gruvbox.surface)
            .aspectRatio(aspect ?? 1.6, contentMode: .fit)
            .overlay(
                Text(text ?? "")
                    .font(Gruvbox.font(size: 12))
                    .foregroundColor(Gruvbox.muted)
                    .lineLimit(1)
                    .padding(8)
            )
    }

    private func platformImage(_ image: PlatformImage) -> Image {
        #if canImport(UIKit)
        return Image(uiImage: image)
        #else
        return Image(nsImage: image)
        #endif
    }
}
