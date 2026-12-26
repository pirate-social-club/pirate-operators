import AVFoundation
import Foundation
import MediaPlayer
import Observation
import PirateListenerCore
import UniformTypeIdentifiers

/// Bridges AVURLAsset byte-range loads through `PinnedURLSessionTransport` so every
/// audio request enforces the pinned HTTPS origin, refuses redirects, sends zero
/// cookies, avoids HEAD probes, and stops playback on 404/416 loss of access.
private final class PinnedAudioResourceLoader: NSObject, AVAssetResourceLoaderDelegate {
    static let customScheme = "pirate-pinned-audio"

    private let realURL: URL
    private let transport: PinnedURLSessionTransport
    private let onAccessLost: @Sendable (Int) -> Void
    private let queue = DispatchQueue(label: "club.pirate.listener.audio-loader")
    private var activeTasks: [ObjectIdentifier: Task<Void, Never>] = [:]

    init(
        realURL: URL,
        transport: PinnedURLSessionTransport,
        onAccessLost: @escaping @Sendable (Int) -> Void
    ) {
        self.realURL = realURL
        self.transport = transport
        self.onAccessLost = onAccessLost
    }

    static func assetURL(for canonicalAudioURL: URL) -> URL? {
        guard var components = URLComponents(url: canonicalAudioURL, resolvingAgainstBaseURL: false) else {
            return nil
        }
        components.scheme = customScheme
        return components.url
    }

    func cancelAll() {
        queue.async { [weak self] in
            guard let self else { return }
            for task in self.activeTasks.values {
                task.cancel()
            }
            self.activeTasks.removeAll()
        }
    }

    func resourceLoader(
        _ resourceLoader: AVAssetResourceLoader,
        shouldWaitForLoadingOfRequestedResource loadingRequest: AVAssetResourceLoadingRequest
    ) -> Bool {
        guard let dataRequest = loadingRequest.dataRequest else {
            loadingRequest.finishLoading(with: ListenerWireError.invalidAudioUrl)
            return true
        }
        let start = max(Int64(0), dataRequest.currentOffset)
        let requestedLength = Int64(max(0, dataRequest.requestedLength))
        let toEnd = dataRequest.requestsAllDataToEndOfResource
        let key = ObjectIdentifier(loadingRequest)

        let task = Task { [weak self] in
            guard let self else { return }
            defer {
                self.queue.async { self.activeTasks.removeValue(forKey: key) }
            }
            do {
                try await AudioByteRangeReader.readRange(
                    url: self.realURL,
                    startOffset: start,
                    requestedLength: requestedLength,
                    requestsAllDataToEndOfResource: toEnd,
                    transport: self.transport,
                    onContentLength: { totalLength in
                        if let info = loadingRequest.contentInformationRequest {
                            info.contentType = UTType.mp3.identifier
                            info.isByteRangeAccessSupported = true
                            info.contentLength = totalLength
                        }
                    },
                    onChunk: { chunk in
                        dataRequest.respond(with: chunk)
                    }
                )
                guard !Task.isCancelled else { return }
                loadingRequest.finishLoading()
            } catch AudioRangeReadError.accessLost(let status) {
                self.onAccessLost(status)
                loadingRequest.finishLoading(with: ListenerWireError.httpStatus(status, nil))
            } catch AudioRangeReadError.cancelled {
                // Cancelled via didCancel or stop(); do not double-finish.
            } catch {
                if !Task.isCancelled {
                    loadingRequest.finishLoading(with: error)
                }
            }
        }
        queue.async { [weak self] in
            self?.activeTasks[key] = task
        }
        return true
    }

    func resourceLoader(
        _ resourceLoader: AVAssetResourceLoader,
        didCancel loadingRequest: AVAssetResourceLoadingRequest
    ) {
        let key = ObjectIdentifier(loadingRequest)
        queue.async { [weak self] in
            self?.activeTasks.removeValue(forKey: key)?.cancel()
        }
    }
}

/// Single shared player across list, detail, and back navigation.
@MainActor
@Observable
final class AudioPlayerController {
    private let transport: PinnedURLSessionTransport
    private let onSongUnavailable: (String) -> Void
    private let player = AVPlayer()
    private let loaderQueue = DispatchQueue(label: "club.pirate.listener.av-loader")
    private var currentLoader: PinnedAudioResourceLoader?
    private var timeObserver: Any?
    private var itemStatusObserver: NSKeyValueObservation?
    private var itemEndObserver: NSObjectProtocol?

    private(set) var currentSong: PublicSong?
    private(set) var isPlaying = false
    private(set) var isBuffering = false
    private(set) var currentTimeSeconds: Double = 0
    private(set) var durationSeconds: Double = 0
    private(set) var playbackError: String?

    init(
        transport: PinnedURLSessionTransport,
        onSongUnavailable: @escaping (String) -> Void
    ) {
        self.transport = transport
        self.onSongUnavailable = onSongUnavailable
        player.automaticallyWaitsToMinimizeStalling = true
        configureAudioSession()
        configureRemoteCommands()
        observePeriodicTime()
    }

    func play(song: PublicSong) {
        if currentSong?.id == song.id {
            togglePlayPause()
            return
        }
        stop(clearError: true)
        guard let verifiedUrl = try? ListenerValidation.canonicalAudioURL(
            canonicalOrigin: transport.pinned.canonicalOrigin,
            postId: song.manifest.postId,
            rawUrl: song.audioUrl.absoluteString
        ), let customUrl = PinnedAudioResourceLoader.assetURL(for: verifiedUrl) else {
            playbackError = "invalid_audio_url"
            return
        }

        let songId = song.id
        let loader = PinnedAudioResourceLoader(
            realURL: verifiedUrl,
            transport: transport,
            onAccessLost: { [weak self] status in
                Task { @MainActor [weak self] in
                    guard let self, self.currentSong?.id == songId else { return }
                    self.stop(clearError: false)
                    self.playbackError = status == 404
                        ? "This song is no longer available."
                        : "Playback stopped (HTTP \(status))."
                    if status == 404 {
                        self.onSongUnavailable(songId)
                    }
                }
            }
        )
        let asset = AVURLAsset(url: customUrl)
        asset.resourceLoader.setDelegate(loader, queue: loaderQueue)
        let item = AVPlayerItem(asset: asset)

        currentLoader = loader
        currentSong = song
        isBuffering = true
        playbackError = nil
        observePlayerItem(item, song: song)

        player.replaceCurrentItem(with: item)
        player.play()
        isPlaying = true
        updateNowPlayingInfo()
    }

    func togglePlayPause() {
        guard currentSong != nil else { return }
        if isPlaying {
            player.pause()
            isPlaying = false
        } else {
            player.play()
            isPlaying = true
        }
        updateNowPlayingInfo()
    }

    func seek(toSeconds seconds: Double) {
        guard currentSong != nil, durationSeconds > 0 else { return }
        let clamped = max(0, min(seconds, durationSeconds))
        let target = CMTime(seconds: clamped, preferredTimescale: 600)
        currentTimeSeconds = clamped
        player.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.updateNowPlayingInfo()
            }
        }
    }

    func stopIfPlaying(postId: String) {
        if currentSong?.id == postId {
            stop(clearError: false)
            playbackError = "This song is no longer available."
        }
    }

    func stop(clearError: Bool = true) {
        player.pause()
        player.replaceCurrentItem(with: nil)
        currentLoader?.cancelAll()
        currentLoader = nil
        itemStatusObserver = nil
        if let endObs = itemEndObserver {
            NotificationCenter.default.removeObserver(endObs)
            itemEndObserver = nil
        }
        currentSong = nil
        isPlaying = false
        isBuffering = false
        currentTimeSeconds = 0
        durationSeconds = 0
        if clearError { playbackError = nil }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
    }

    private func configureAudioSession() {
        #if os(iOS)
        do {
            try AVAudioSession.sharedInstance().setCategory(.playback, mode: .default)
            try AVAudioSession.sharedInstance().setActive(true)
        } catch {
            // Leave playback operational in simulator or restricted audio sessions.
        }
        #endif
    }

    private func configureRemoteCommands() {
        let center = MPRemoteCommandCenter.shared()
        center.playCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.currentSong != nil else { return }
                if !self.isPlaying { self.togglePlayPause() }
            }
            return .success
        }
        center.pauseCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.isPlaying else { return }
                self.togglePlayPause()
            }
            return .success
        }
        center.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let posEvent = event as? MPChangePlaybackPositionCommandEvent else {
                return .commandFailed
            }
            Task { @MainActor [weak self] in
                self?.seek(toSeconds: posEvent.positionTime)
            }
            return .success
        }
    }

    private func observePeriodicTime() {
        let interval = CMTime(seconds: 0.25, preferredTimescale: 600)
        timeObserver = player.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] time in
            Task { @MainActor [weak self] in
                guard let self else { return }
                let secs = time.seconds
                if secs.isFinite && secs >= 0 {
                    self.currentTimeSeconds = secs
                }
                if let duration = self.player.currentItem?.duration.seconds,
                   duration.isFinite && duration > 0 {
                    self.durationSeconds = duration
                }
                self.isPlaying = self.player.timeControlStatus == .playing
                self.isBuffering = self.player.timeControlStatus == .waitingToPlayAtSpecifiedRate
            }
        }
    }

    private func observePlayerItem(_ item: AVPlayerItem, song: PublicSong) {
        itemStatusObserver = item.observe(\.status, options: [.new]) { [weak self] observed, _ in
            Task { @MainActor [weak self] in
                guard let self, self.currentSong?.id == song.id else { return }
                switch observed.status {
                case .readyToPlay:
                    self.isBuffering = false
                    let dur = observed.duration.seconds
                    if dur.isFinite && dur > 0 {
                        self.durationSeconds = dur
                    }
                    self.updateNowPlayingInfo()
                case .failed:
                    self.isPlaying = false
                    self.isBuffering = false
                    if self.playbackError == nil {
                        self.playbackError = "Couldn't play this song."
                    }
                default:
                    break
                }
            }
        }
        itemEndObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.currentSong?.id == song.id else { return }
                self.isPlaying = false
                self.currentTimeSeconds = self.durationSeconds
                self.updateNowPlayingInfo()
            }
        }
    }

    private func updateNowPlayingInfo() {
        guard let song = currentSong else { return }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: song.manifest.title,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: currentTimeSeconds,
            MPNowPlayingInfoPropertyPlaybackRate: isPlaying ? 1.0 : 0.0,
        ]
        if durationSeconds > 0 {
            info[MPMediaItemPropertyPlaybackDuration] = durationSeconds
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }
}
