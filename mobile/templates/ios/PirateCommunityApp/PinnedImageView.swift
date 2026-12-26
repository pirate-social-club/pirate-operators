import PirateListenerCore
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// Fetches optional community/song artwork through the pinned ephemeral transport
/// (zero cookies, zero redirects, pinned origin only) without writing to disk.
struct PinnedImageView: View {
    let url: URL?
    let transport: PinnedURLSessionTransport
    let placeholderColor: Color
    let systemPlaceholder: String

    @State private var loadedData: Data?

    var body: some View {
        ZStack {
            placeholderColor
            #if canImport(UIKit)
            if let loadedData, let uiImage = UIImage(data: loadedData) {
                Image(uiImage: uiImage)
                    .resizable()
                    .scaledToFill()
            } else {
                Image(systemName: systemPlaceholder)
                    .foregroundStyle(.secondary)
            }
            #else
            Image(systemName: systemPlaceholder)
                .foregroundStyle(.secondary)
            #endif
        }
        .clipped()
        .task(id: url) {
            loadedData = nil
            guard let url else { return }
            do {
                let resp = try await transport.get(
                    url: url,
                    accept: "image/*",
                    range: nil,
                    timeoutSeconds: 10
                )
                guard resp.statusCode == 200 else { return }
                loadedData = resp.body
            } catch {
                // Missing or rejected artwork leaves the placeholder visible.
            }
        }
    }
}
