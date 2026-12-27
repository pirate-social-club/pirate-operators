import Foundation
import Observation
import PirateListenerCore

@MainActor
@Observable
final class AppViewModel {
    let config: MobileAppConfig
    let theme: CommunityTheme
    let transport: PinnedURLSessionTransport
    private(set) var player: AudioPlayerController!
    private var model: CommunityListenerModel!

    private(set) var phase: ListenerLoadPhase = .idle
    private(set) var community: CommunitySummary?
    private(set) var songs: [PublicSong] = []
    private(set) var authorsById: [String: PublicAuthorProfile] = [:]
    private(set) var nextOlderCursor: String?
    private(set) var isLoadingOlder = false
    private(set) var olderError: String?
    private(set) var isRefreshing = false
    var selectedSongId: String?

    init(config: MobileAppConfig, pinned: PinnedCommunityIdentity) {
        self.config = config
        self.theme = CommunityTheme(config: config.theme)
        let transport = PinnedURLSessionTransport(pinned: pinned)
        self.transport = transport

        let player = AudioPlayerController(
            transport: transport,
            onSongUnavailable: { [weak self] postId in
                self?.model.removeWithdrawnSong(postId: postId)
            }
        )
        self.player = player

        let model = CommunityListenerModel(
            pinned: pinned,
            transport: transport,
            onSongWithdrawn: { [weak self] postId in
                self?.player.stopIfPlaying(postId: postId)
            },
            onChange: { [weak self] in
                self?.syncFromModel()
            }
        )
        self.model = model
        syncFromModel()
    }

    func start() async {
        await model.loadInitial()
    }

    func refresh() async {
        await model.refreshFeed()
    }

    func loadOlder() async {
        await model.loadOlderSongs()
    }

    func authorDisplayName(for song: PublicSong) -> String {
        if let name = authorsById[song.manifest.authorId]?.displayName, !name.isEmpty {
            return name
        }
        let shortId = String(song.manifest.authorId.prefix(10))
        return "\(shortId)..."
    }

    func handleIncomingURL(_ url: URL) async {
        guard PinnedURLSessionTransport.originString(of: url) == config.canonicalOrigin,
              let fragment = url.fragment,
              fragment.hasPrefix("song-") else {
            return
        }
        let postId = String(fragment.dropFirst(5))
        guard ListenerValidation.isBytes32(postId) else { return }
        if let resolved = try? await model.resolveLinkedSong(postId: postId) {
            selectedSongId = resolved.id
        }
    }

    private func syncFromModel() {
        phase = model.phase
        community = model.community
        songs = model.songs
        authorsById = model.authorsById
        nextOlderCursor = model.nextOlderCursor
        isLoadingOlder = model.isLoadingOlder
        olderError = model.olderError
        isRefreshing = model.isRefreshing
        if let selected = selectedSongId, !songs.contains(where: { $0.id == selected }) {
            selectedSongId = nil
        }
    }
}
