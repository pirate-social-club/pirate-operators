import PirateListenerCore
import SwiftUI

struct SongDetailView: View {
    let song: PublicSong
    let authorName: String
    let player: AudioPlayerController
    let theme: CommunityTheme
    let transport: PinnedURLSessionTransport

    @State private var scrubbing = false
    @State private var scrubTarget: Double = 0

    private var isActiveSong: Bool {
        player.currentSong?.id == song.id
    }

    private var displayedTime: Double {
        if scrubbing { return scrubTarget }
        return isActiveSong ? player.currentTimeSeconds : 0
    }

    private var displayedDuration: Double {
        isActiveSong ? player.durationSeconds : 0
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                PinnedImageView(
                    url: song.artworkUrl,
                    transport: transport,
                    placeholderColor: theme.surface,
                    systemPlaceholder: "music.note"
                )
                .frame(maxWidth: .infinity)
                .aspectRatio(1, contentMode: .fit)
                .clipShape(RoundedRectangle(cornerRadius: 16))

                VStack(alignment: .leading, spacing: 6) {
                    Text(song.manifest.title)
                        .font(.title2.weight(.bold))
                        .foregroundStyle(theme.foreground)
                    Text(authorName)
                        .font(.subheadline)
                        .foregroundStyle(theme.foreground.opacity(0.75))
                    HStack(spacing: 8) {
                        Text(song.manifest.language.uppercased())
                        Text("·")
                        Text(song.manifest.rating == "adult" ? "Adult" : "General")
                    }
                    .font(.caption)
                    .foregroundStyle(theme.foreground.opacity(0.6))
                }

                VStack(spacing: 10) {
                    if displayedDuration > 0 {
                        Slider(
                            value: Binding(
                                get: { displayedTime },
                                set: { scrubTarget = $0 }
                            ),
                            in: 0...displayedDuration,
                            onEditingChanged: { editing in
                                scrubbing = editing
                                if !editing {
                                    player.seek(toSeconds: scrubTarget)
                                }
                            }
                        )
                        .tint(theme.accent)

                        HStack {
                            Text(formatTrackTime(displayedTime))
                            Spacer()
                            Text(formatTrackTime(displayedDuration))
                        }
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(theme.foreground.opacity(0.7))
                    }

                    Button(action: { player.play(song: song) }) {
                        HStack(spacing: 8) {
                            Image(systemName: isActiveSong && player.isPlaying ? "pause.fill" : "play.fill")
                            Text(isActiveSong && player.isPlaying ? "Pause" : "Play song")
                        }
                        .font(.headline)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 14)
                        .background(theme.accent)
                        .foregroundStyle(theme.background)
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                    }

                    if let playbackError = player.playbackError, isActiveSong {
                        Text(playbackError)
                            .font(.footnote)
                            .foregroundStyle(.red)
                    }
                }
                .padding(16)
                .background(theme.surface)
                .clipShape(RoundedRectangle(cornerRadius: 14))

                if let lyrics = song.lyricsText, !lyrics.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Lyrics")
                            .font(.headline)
                            .foregroundStyle(theme.foreground)
                        Text(lyrics)
                            .font(.body)
                            .foregroundStyle(theme.foreground.opacity(0.88))
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .padding(16)
                    .background(theme.surface)
                    .clipShape(RoundedRectangle(cornerRadius: 14))
                }
            }
            .padding(16)
        }
        .background(theme.background.ignoresSafeArea())
        .navigationTitle(song.manifest.title)
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #endif
    }
}
