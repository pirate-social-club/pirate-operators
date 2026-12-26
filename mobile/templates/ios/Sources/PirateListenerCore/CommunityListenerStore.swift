import Foundation

public enum ListenerLoadPhase: Equatable, Sendable {
    case idle
    case loading
    case ready
    case empty
    case failed(String)
}

/// Pure signed-out community songs state machine matching `pirate-operators` 5f686caf7.
/// Does not call `/api/capabilities` and avoids duplicate `/api/feed` reads on first paint
/// whenever `/api/public/community` already carries `posts`.
/// Publishes every transition via `onChange` immediately and runs optional author enrichment
/// asynchronously so slow profile reads never delay first paint.
@MainActor
public final class CommunityListenerModel {
    public let pinned: PinnedCommunityIdentity
    private let transport: PublicHTTPTransport
    public var onSongWithdrawn: ((String) -> Void)?
    public var onChange: (() -> Void)?

    public private(set) var phase: ListenerLoadPhase = .idle
    public private(set) var bootstrap: ClientBootstrap?
    public private(set) var community: CommunitySummary?
    public private(set) var songs: [PublicSong] = []
    public private(set) var authorsById: [String: PublicAuthorProfile] = [:]
    public private(set) var nextOlderCursor: String?
    public private(set) var isLoadingOlder = false
    public private(set) var olderError: String?
    public private(set) var isRefreshing = false

    private var seenCursors: Set<String> = []
    private var requestedAuthorIds: Set<String> = []
    private var generation = 0
    private var linkedGeneration = 0
    private var authorTasks: [Task<Void, Never>] = []

    public init(
        pinned: PinnedCommunityIdentity,
        transport: PublicHTTPTransport,
        onSongWithdrawn: ((String) -> Void)? = nil,
        onChange: (() -> Void)? = nil
    ) {
        self.pinned = pinned
        self.transport = transport
        self.onSongWithdrawn = onSongWithdrawn
        self.onChange = onChange
    }

    public func loadInitial() async {
        generation += 1
        linkedGeneration += 1
        cancelAuthorTasks()
        let gen = generation
        phase = .loading
        olderError = nil
        isLoadingOlder = false
        notifyChange()

        guard let bootUrl = URL(string: "\(pinned.canonicalOrigin)/.well-known/pirate-client.json"),
              let communityUrl = URL(string: "\(pinned.canonicalOrigin)/api/public/community") else {
            phase = .failed("invalid_canonical_origin")
            notifyChange()
            return
        }

        do {
            async let bootResp = transport.get(url: bootUrl, accept: "application/json", range: nil, timeoutSeconds: 10)
            async let communityResp = transport.get(url: communityUrl, accept: "application/json", range: nil, timeoutSeconds: 10)

            let bootData = try ListenerHTTPHelper.requireOK(await bootResp)
            let communityData = try ListenerHTTPHelper.requireOK(await communityResp)
            guard gen == generation else { return }

            let decodedBoot = try ListenerValidation.decodeBootstrap(data: bootData, pinned: pinned)
            let decodedCommunity = try ListenerValidation.decodeCommunity(data: communityData, pinned: pinned)

            var initialSongs = decodedCommunity.songs
            var initialOlder = decodedCommunity.older

            if decodedCommunity.needsFeedFallback {
                let feed = try await fetchFeed()
                guard gen == generation else { return }
                initialSongs = feed.songs
                initialOlder = feed.older
            }

            bootstrap = decodedBoot
            community = decodedCommunity.community
            seenCursors = []
            songs = deduplicated(initialSongs)
            nextOlderCursor = initialOlder
            phase = songs.isEmpty ? .empty : .ready
            notifyChange()

            scheduleMissingAuthors(for: songs, expectedGeneration: gen)
        } catch let error as ListenerWireError {
            guard gen == generation else { return }
            phase = .failed(error.code)
            notifyChange()
        } catch {
            guard gen == generation else { return }
            phase = .failed("network_failure")
            notifyChange()
        }
    }

    public func refreshFeed() async {
        guard bootstrap != nil else {
            await loadInitial()
            return
        }
        // Advance generation so any in-flight pagination or author task from before
        // this refresh cannot mutate state after refresh commits.
        generation += 1
        linkedGeneration += 1
        cancelAuthorTasks()
        let gen = generation
        isRefreshing = true
        isLoadingOlder = false
        olderError = nil
        notifyChange()
        defer {
            if gen == generation {
                isRefreshing = false
                notifyChange()
            }
        }

        do {
            let feed = try await fetchFeed()
            guard gen == generation else { return }
            let previousIds = Set(songs.map(\.id))
            let nextList = deduplicated(feed.songs)
            let nextIds = Set(nextList.map(\.id))
            seenCursors = []
            songs = nextList
            nextOlderCursor = feed.older
            phase = songs.isEmpty ? .empty : .ready
            notifyChange()
            for removedId in previousIds.subtracting(nextIds) {
                onSongWithdrawn?(removedId)
            }
            scheduleMissingAuthors(for: songs, expectedGeneration: gen)
        } catch let error as ListenerWireError {
            guard gen == generation else { return }
            if songs.isEmpty {
                phase = .failed(error.code)
            } else {
                olderError = error.code
            }
            notifyChange()
        } catch {
            guard gen == generation else { return }
            if songs.isEmpty {
                phase = .failed("network_failure")
            } else {
                olderError = "network_failure"
            }
            notifyChange()
        }
    }

    public func loadOlderSongs() async {
        guard !isLoadingOlder, !isRefreshing, let cursor = nextOlderCursor else { return }
        guard let url = URL(string: "\(pinned.canonicalOrigin)/api/public/songs?after=\(cursor)") else {
            olderError = "invalid_public_songs"
            notifyChange()
            return
        }
        let gen = generation
        isLoadingOlder = true
        olderError = nil
        notifyChange()
        defer {
            if gen == generation {
                isLoadingOlder = false
                notifyChange()
            }
        }

        do {
            let response = try await transport.get(url: url, accept: "application/json", range: nil, timeoutSeconds: 20)
            guard gen == generation else { return }
            if response.statusCode == 503 {
                // Retryable index catch-up: keep nextOlderCursor intact and allow retry.
                let code = ListenerHTTPHelper.extractServerErrorCode(response.body) ?? "public_index_catching_up"
                olderError = code
                notifyChange()
                return
            }
            let data = try ListenerHTTPHelper.requireOK(response)
            var cursorsWithCurrent = seenCursors
            cursorsWithCurrent.insert(cursor)
            let page = try ListenerValidation.decodeSongPage(
                data: data,
                pinned: pinned,
                after: cursor,
                seenCursors: cursorsWithCurrent
            )
            seenCursors = cursorsWithCurrent
            let existing = Set(songs.map(\.id))
            let combined = deduplicated(songs + page.songs)
            let newlyAdded = combined.filter { !existing.contains($0.id) }
            songs = combined
            nextOlderCursor = page.next
            if !songs.isEmpty {
                phase = .ready
            }
            notifyChange()
            scheduleMissingAuthors(for: newlyAdded, expectedGeneration: gen)
        } catch let error as ListenerWireError {
            guard gen == generation else { return }
            olderError = error.code
            notifyChange()
        } catch {
            guard gen == generation else { return }
            olderError = "network_failure"
            notifyChange()
        }
    }

    /// Resolve a specific song by ID. Returns nil when withdrawn (HTTP 404) or
    /// superseded by a newer link/refresh.
    public func resolveLinkedSong(postId: String) async throws -> PublicSong? {
        guard ListenerValidation.isBytes32(postId),
              let url = URL(string: "\(pinned.canonicalOrigin)/api/public/posts/\(postId)") else {
            throw ListenerWireError.invalidPublicSong
        }
        linkedGeneration += 1
        let expectedLinkGen = linkedGeneration
        let expectedFeedGen = generation
        let response = try await transport.get(url: url, accept: "application/json", range: nil, timeoutSeconds: 10)
        guard expectedLinkGen == linkedGeneration, expectedFeedGen == generation else {
            return nil
        }
        if response.statusCode == 404 {
            removeWithdrawnSong(postId: postId)
            return nil
        }
        let data = try ListenerHTTPHelper.requireOK(response)
        guard let song = try ListenerValidation.decodeLinkedSong(
            data: data,
            pinned: pinned,
            requestedPostId: postId
        ) else {
            return nil
        }
        if !songs.contains(where: { $0.id == song.id }) {
            songs.insert(song, at: 0)
            phase = .ready
            notifyChange()
        }
        scheduleMissingAuthors(for: [song], expectedGeneration: expectedFeedGen)
        return song
    }

    public func removeWithdrawnSong(postId: String) {
        let before = songs.count
        songs.removeAll { $0.id == postId }
        if songs.isEmpty, phase == .ready {
            phase = .empty
        }
        if songs.count != before || phase == .empty {
            notifyChange()
        }
        onSongWithdrawn?(postId)
    }

    /// Wait for any in-flight optional author enrichment tasks (used by deterministic tests).
    public func waitForAuthorEnrichment() async {
        let current = authorTasks
        for task in current {
            await task.value
        }
    }

    private func notifyChange() {
        onChange?()
    }

    private func cancelAuthorTasks() {
        for task in authorTasks {
            task.cancel()
        }
        authorTasks.removeAll()
    }

    private func fetchFeed() async throws -> DecodedFeedPayload {
        guard let feedUrl = URL(string: "\(pinned.canonicalOrigin)/api/feed") else {
            throw ListenerWireError.invalidPublicFeed
        }
        let response = try await transport.get(url: feedUrl, accept: "application/json", range: nil, timeoutSeconds: 10)
        let data = try ListenerHTTPHelper.requireOK(response)
        return try ListenerValidation.decodeFeed(data: data, pinned: pinned)
    }

    private func scheduleMissingAuthors(for list: [PublicSong], expectedGeneration: Int) {
        var missing: [String] = []
        var localSeen: Set<String> = []
        for song in list {
            let authorId = song.manifest.authorId
            if !requestedAuthorIds.contains(authorId) && localSeen.insert(authorId).inserted {
                missing.append(authorId)
            }
        }
        guard !missing.isEmpty else { return }
        let task = Task { [weak self] in
            guard let self else { return }
            await self.loadMissingAuthors(missing, expectedGeneration: expectedGeneration)
        }
        authorTasks.append(task)
    }

    private func loadMissingAuthors(_ missing: [String], expectedGeneration: Int) async {
        var index = 0
        while index < missing.count {
            if Task.isCancelled || expectedGeneration != generation { return }
            let end = min(index + 32, missing.count)
            let batch = Array(missing[index..<end])
            index = end
            guard let url = URL(string: "\(pinned.canonicalOrigin)/api/public/authors?ids=\(batch.joined(separator: ","))") else {
                continue
            }
            do {
                let response = try await transport.get(url: url, accept: "application/json", range: nil, timeoutSeconds: 10)
                guard !Task.isCancelled, expectedGeneration == generation else { return }
                let data = try ListenerHTTPHelper.requireOK(response)
                let decoded = try ListenerValidation.decodeAuthors(
                    data: data,
                    pinned: pinned,
                    requestedIds: batch
                )
                for authorId in batch {
                    requestedAuthorIds.insert(authorId)
                }
                for profile in decoded {
                    authorsById[profile.authorId] = profile
                }
                notifyChange()
            } catch {
                // Fail open: keep songs visible and playable if author metadata fails.
                return
            }
        }
    }

    private func deduplicated(_ list: [PublicSong]) -> [PublicSong] {
        var seen: Set<String> = []
        var result: [PublicSong] = []
        result.reserveCapacity(list.count)
        for song in list where seen.insert(song.id).inserted {
            result.append(song)
        }
        return result
    }
}
