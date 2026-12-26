import PirateListenerCore
import SwiftUI

struct CommunityHomeView: View {
    @Bindable var viewModel: AppViewModel
    @State private var showAboutSheet = false
    @State private var path: [String] = []

    var body: some View {
        NavigationStack(path: $path) {
            ZStack {
                viewModel.theme.background.ignoresSafeArea()
                content
            }
            .navigationTitle(viewModel.community?.name ?? viewModel.config.displayName)
            .toolbar {
                ToolbarItem(placement: .automatic) {
                    Button(action: { showAboutSheet = true }) {
                        Image(systemName: "info.circle")
                            .foregroundStyle(viewModel.theme.foreground)
                    }
                    .accessibilityLabel("About community")
                }
            }
            .navigationDestination(for: String.self) { songId in
                if let song = viewModel.songs.first(where: { $0.id == songId }) {
                    SongDetailView(
                        song: song,
                        authorName: viewModel.authorDisplayName(for: song),
                        player: viewModel.player,
                        theme: viewModel.theme,
                        transport: viewModel.transport
                    )
                } else {
                    VStack(spacing: 12) {
                        Text("This song is no longer available.")
                            .foregroundStyle(viewModel.theme.foreground)
                        Button("Back to songs") { path.removeAll() }
                            .tint(viewModel.theme.accent)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(viewModel.theme.background)
                }
            }
        }
        .safeAreaInset(edge: .bottom) {
            if let activeSong = viewModel.player.currentSong {
                MiniPlayerBar(
                    song: activeSong,
                    authorName: viewModel.authorDisplayName(for: activeSong),
                    player: viewModel.player,
                    theme: viewModel.theme,
                    transport: viewModel.transport,
                    onOpenDetail: {
                        if path.last != activeSong.id {
                            path = [activeSong.id]
                        }
                    }
                )
            }
        }
        .sheet(isPresented: $showAboutSheet) {
            AboutCommunitySheet(config: viewModel.config, community: viewModel.community, theme: viewModel.theme)
        }
        .onChange(of: viewModel.selectedSongId) { _, nextId in
            if let nextId {
                path = [nextId]
                viewModel.selectedSongId = nil
            }
        }
        .task {
            if viewModel.phase == .idle {
                await viewModel.start()
            }
        }
    }

    @ViewBuilder
    private var content: some View {
        switch viewModel.phase {
        case .idle, .loading:
            VStack(spacing: 12) {
                ProgressView().tint(viewModel.theme.accent)
                Text("Loading songs…")
                    .font(.subheadline)
                    .foregroundStyle(viewModel.theme.foreground.opacity(0.7))
            }
        case .failed(let code):
            VStack(spacing: 14) {
                Image(systemName: "exclamationmark.triangle")
                    .font(.largeTitle)
                    .foregroundStyle(viewModel.theme.accent)
                Text("Couldn't load this community")
                    .font(.headline)
                    .foregroundStyle(viewModel.theme.foreground)
                Text(code)
                    .font(.caption.monospaced())
                    .foregroundStyle(viewModel.theme.foreground.opacity(0.65))
                Button("Retry") {
                    Task { await viewModel.start() }
                }
                .buttonStyle(.borderedProminent)
                .tint(viewModel.theme.accent)
            }
            .padding(24)
        case .empty:
            VStack(spacing: 12) {
                Image(systemName: "music.note.list")
                    .font(.largeTitle)
                    .foregroundStyle(viewModel.theme.foreground.opacity(0.5))
                Text("No songs published yet")
                    .font(.headline)
                    .foregroundStyle(viewModel.theme.foreground)
                Button("Refresh") {
                    Task { await viewModel.refresh() }
                }
                .tint(viewModel.theme.accent)
            }
            .padding(24)
        case .ready:
            List {
                if let summary = viewModel.community {
                    Section {
                        HStack(spacing: 12) {
                            PinnedImageView(
                                url: summary.avatarUrl,
                                transport: viewModel.transport,
                                placeholderColor: viewModel.theme.surface,
                                systemPlaceholder: "waveform"
                            )
                            .frame(width: 52, height: 52)
                            .clipShape(RoundedRectangle(cornerRadius: 12))

                            VStack(alignment: .leading, spacing: 4) {
                                Text(summary.name)
                                    .font(.headline)
                                    .foregroundStyle(viewModel.theme.foreground)
                                Text(summary.description)
                                    .font(.subheadline)
                                    .foregroundStyle(viewModel.theme.foreground.opacity(0.7))
                                    .lineLimit(2)
                            }
                        }
                        .listRowBackground(viewModel.theme.surface)
                    }
                }

                Section("Songs") {
                    ForEach(viewModel.songs) { song in
                        SongListRow(
                            song: song,
                            authorName: viewModel.authorDisplayName(for: song),
                            isPlaying: viewModel.player.currentSong?.id == song.id && viewModel.player.isPlaying,
                            isCurrent: viewModel.player.currentSong?.id == song.id,
                            theme: viewModel.theme,
                            transport: viewModel.transport,
                            onPlayTap: { viewModel.player.play(song: song) },
                            onOpenDetail: { path.append(song.id) }
                        )
                        .listRowBackground(viewModel.theme.surface)
                    }
                }

                if let olderError = viewModel.olderError {
                    Section {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("Couldn't load older songs (\(olderError)).")
                                .font(.footnote)
                                .foregroundStyle(viewModel.theme.foreground.opacity(0.8))
                            Button("Retry older songs") {
                                Task { await viewModel.loadOlder() }
                            }
                            .tint(viewModel.theme.accent)
                        }
                        .listRowBackground(viewModel.theme.surface)
                    }
                }

                if viewModel.nextOlderCursor != nil {
                    Section {
                        Button(action: { Task { await viewModel.loadOlder() } }) {
                            HStack {
                                Spacer()
                                if viewModel.isLoadingOlder {
                                    ProgressView().tint(viewModel.theme.accent)
                                } else {
                                    Text("Load older songs")
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(viewModel.theme.accent)
                                }
                                Spacer()
                            }
                        }
                        .disabled(viewModel.isLoadingOlder)
                        .listRowBackground(viewModel.theme.surface)
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .refreshable {
                await viewModel.refresh()
            }
        }
    }
}

private struct SongListRow: View {
    let song: PublicSong
    let authorName: String
    let isPlaying: Bool
    let isCurrent: Bool
    let theme: CommunityTheme
    let transport: PinnedURLSessionTransport
    let onPlayTap: () -> Void
    let onOpenDetail: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            Button(action: onOpenDetail) {
                HStack(spacing: 12) {
                    PinnedImageView(
                        url: song.artworkUrl,
                        transport: transport,
                        placeholderColor: theme.background,
                        systemPlaceholder: "music.note"
                    )
                    .frame(width: 48, height: 48)
                    .clipShape(RoundedRectangle(cornerRadius: 8))

                    VStack(alignment: .leading, spacing: 3) {
                        Text(song.manifest.title)
                            .font(.body.weight(isCurrent ? .semibold : .regular))
                            .foregroundStyle(isCurrent ? theme.accent : theme.foreground)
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

            Button(action: onPlayTap) {
                Image(systemName: isPlaying ? "pause.circle.fill" : "play.circle.fill")
                    .font(.title2)
                    .foregroundStyle(theme.accent)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(isPlaying ? "Pause \(song.manifest.title)" : "Play \(song.manifest.title)")
        }
        .padding(.vertical, 4)
    }
}

private struct AboutCommunitySheet: View {
    let config: MobileAppConfig
    let community: CommunitySummary?
    let theme: CommunityTheme
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section("Community") {
                    LabeledContent("Name", value: community?.name ?? config.displayName)
                    LabeledContent("Origin", value: config.canonicalOrigin)
                    LabeledContent("Mode", value: "Signed-out songs listener")
                }
                Section("Links") {
                    if let support = URL(string: config.legal.supportUrl) {
                        Link("Support", destination: support)
                    }
                    if let privacy = URL(string: config.legal.privacyPolicyUrl) {
                        Link("Privacy Policy", destination: privacy)
                    }
                    if let termsStr = config.legal.termsUrl, let terms = URL(string: termsStr) {
                        Link("Terms", destination: terms)
                    }
                    if let reportUrl = community?.reportUrl {
                        Link("Report issue", destination: reportUrl)
                    }
                }
            }
            .navigationTitle("About")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }
}
