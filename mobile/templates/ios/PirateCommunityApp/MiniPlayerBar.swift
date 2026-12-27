import PirateListenerCore
import SwiftUI

struct MiniPlayerBar: View {
    let song: PublicSong
    let authorName: String
    let player: AudioPlayerController
    let theme: CommunityTheme
    let transport: PinnedURLSessionTransport
    let onOpenDetail: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            if player.durationSeconds > 0 {
                GeometryReader { proxy in
                    let fraction = min(1, max(0, player.currentTimeSeconds / player.durationSeconds))
                    ZStack(alignment: .leading) {
                        theme.foreground.opacity(0.15)
                        theme.accent.frame(width: proxy.size.width * fraction)
                    }
                }
                .frame(height: 2)
            }
            HStack(spacing: 12) {
                Button(action: onOpenDetail) {
                    HStack(spacing: 10) {
                        PinnedImageView(
                            url: song.artworkUrl,
                            transport: transport,
                            placeholderColor: theme.background,
                            systemPlaceholder: "music.note"
                        )
                        .frame(width: 40, height: 40)
                        .clipShape(RoundedRectangle(cornerRadius: 8))

                        VStack(alignment: .leading, spacing: 2) {
                            Text(song.manifest.title)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(theme.foreground)
                                .lineLimit(1)
                            Text(authorName)
                                .font(.caption)
                                .foregroundStyle(theme.foreground.opacity(0.7))
                                .lineLimit(1)
                        }
                        Spacer(minLength: 0)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if player.isBuffering {
                    ProgressView()
                        .tint(theme.accent)
                        .frame(width: 36, height: 36)
                } else {
                    Button(action: { player.togglePlayPause() }) {
                        Image(systemName: player.isPlaying ? "pause.fill" : "play.fill")
                            .font(.title3)
                            .foregroundStyle(theme.accent)
                            .frame(width: 36, height: 36)
                    }
                    .accessibilityLabel(player.isPlaying ? "Pause" : "Play")
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(theme.surface)
        }
        .overlay(alignment: .top) {
            Divider().overlay(theme.foreground.opacity(0.12))
        }
    }
}
