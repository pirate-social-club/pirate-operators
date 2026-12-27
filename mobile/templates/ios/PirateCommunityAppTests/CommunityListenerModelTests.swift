import Foundation
import XCTest
@testable import PirateListenerCore

private final class StubTransport: PublicHTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var handler: (URL, String?) async -> PublicHTTPResponse
    private(set) var requestedPaths: [String] = []
    private(set) var requestedRanges: [String?] = []

    init(handler: @escaping (URL, String?) async -> PublicHTTPResponse) {
        self.handler = handler
    }

    func get(
        url: URL,
        accept: String,
        range: String?,
        timeoutSeconds: TimeInterval
    ) async throws -> PublicHTTPResponse {
        let current: (URL, String?) async -> PublicHTTPResponse
        lock.lock()
        let pathAndQuery = url.path + (url.query.map { "?\($0)" } ?? "")
        requestedPaths.append(pathAndQuery)
        requestedRanges.append(range)
        current = handler
        lock.unlock()
        return await current(url, range)
    }
}

@MainActor
final class CommunityListenerModelTests: XCTestCase {
    private let communityId = "0x1111111111111111111111111111111111111111111111111111111111111111"
    private let origin = "https://alpha.example.club"
    private let songA = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    private let songB = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    private let songC = "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
    private let authorA = "0x0101010101010101010101010101010101010101010101010101010101010101"
    private let txHash = "0x9999999999999999999999999999999999999999999999999999999999999999"

    private func json(_ object: Any, status: Int = 200) -> PublicHTTPResponse {
        let data = try! JSONSerialization.data(withJSONObject: object)
        return PublicHTTPResponse(statusCode: status, body: data)
    }

    private func songJson(postId: String, title: String) -> [String: Any] {
        [
            "manifest": [
                "schema": "pirate.community-post/4",
                "postId": postId,
                "authorId": authorA,
                "title": title,
                "language": "en",
                "rating": "general",
            ],
            "audioUrl": "/api/public/posts/\(postId)/audio",
            "transactionHash": txHash,
        ]
    }

    private func bootstrapJson() -> [String: Any] {
        [
            "schema": "pirate.community-client-config/1",
            "communityId": communityId,
            "canonicalOrigin": origin,
            "apiBase": "/api",
            "protocolVersions": [1],
            "defaultLanguage": "en",
            "supportedLanguages": ["en"],
            "mirrors": [],
        ]
    }

    func testFirstPaintDoesNotWaitForAuthorsAndSkipsCapabilitiesAndDuplicateFeed() async throws {
        let pinned = try PinnedCommunityIdentity(communityId: communityId, canonicalOrigin: origin)
        var observedPhases: [ListenerLoadPhase] = []

        let transport = StubTransport { url, _ in
            switch url.path {
            case "/.well-known/pirate-client.json":
                return self.json(self.bootstrapJson())
            case "/api/public/community":
                return self.json([
                    "communityId": self.communityId,
                    "name": "Alpha",
                    "description": "Songs",
                    "posts": [self.songJson(postId: self.songA, title: "Track A")],
                    "older": self.songA,
                ])
            case "/api/public/authors":
                try? await Task.sleep(nanoseconds: 50_000_000)
                return self.json([
                    "schema": "pirate.community-profile-list/1",
                    "communityId": self.communityId,
                    "profiles": [
                        [
                            "schema": "pirate.community-profile/1",
                            "communityId": self.communityId,
                            "authorId": self.authorA,
                            "revision": 1,
                            "displayName": "Operator Voice",
                            "bio": NSNull(),
                            "avatarRef": NSNull(),
                            "coverRef": NSNull(),
                        ],
                    ],
                ])
            default:
                return self.json(["error": "unexpected"], status: 500)
            }
        }

        let model = CommunityListenerModel(pinned: pinned, transport: transport)
        model.onChange = { observedPhases.append(model.phase) }
        await model.loadInitial()

        // First paint must already be ready before slow authors complete.
        XCTAssertEqual(model.phase, .ready)
        XCTAssertEqual(model.songs.map(\.id), [songA])
        XCTAssertNil(model.authorsById[authorA])
        XCTAssertTrue(observedPhases.contains(.loading))
        XCTAssertTrue(observedPhases.contains(.ready))
        XCTAssertFalse(transport.requestedPaths.contains("/api/capabilities"))
        XCTAssertFalse(transport.requestedPaths.contains("/api/feed"))

        await model.waitForAuthorEnrichment()
        XCTAssertEqual(model.authorsById[authorA]?.displayName, "Operator Voice")
    }

    func testPaginationDeduplicatesSamePageRetry503AndWithdrawalStopsPlayback() async throws {
        let pinned = try PinnedCommunityIdentity(communityId: communityId, canonicalOrigin: origin)
        var pageCalls = 0
        var withdrawnIds: [String] = []
        var changeCount = 0

        let transport = StubTransport { url, _ in
            switch url.path {
            case "/.well-known/pirate-client.json":
                return self.json(self.bootstrapJson())
            case "/api/public/community":
                return self.json([
                    "communityId": self.communityId,
                    "name": "Alpha",
                    "description": "Songs",
                    "posts": [self.songJson(postId: self.songA, title: "Track A")],
                    "older": self.songA,
                ])
            case "/api/public/songs":
                pageCalls += 1
                if pageCalls == 1 {
                    return self.json(["error": "public_index_catching_up"], status: 503)
                }
                return self.json([
                    "schema": "pirate.community-songs/1",
                    "communityId": self.communityId,
                    "posts": [
                        self.songJson(postId: self.songA, title: "Duplicate A"),
                        self.songJson(postId: self.songB, title: "Track B"),
                        self.songJson(postId: self.songB, title: "Same-page duplicate B"),
                    ],
                    "next": NSNull(),
                ])
            case "/api/public/posts/\(self.songA)":
                return self.json(["error": "public_song_not_found"], status: 404)
            default:
                return self.json(["error": "not_found"], status: 404)
            }
        }

        let model = CommunityListenerModel(
            pinned: pinned,
            transport: transport,
            onSongWithdrawn: { withdrawnIds.append($0) },
            onChange: { changeCount += 1 }
        )
        await model.loadInitial()
        XCTAssertEqual(model.nextOlderCursor, songA)

        await model.loadOlderSongs()
        XCTAssertEqual(model.olderError, "public_index_catching_up")
        XCTAssertEqual(model.nextOlderCursor, songA)

        await model.loadOlderSongs()
        XCTAssertNil(model.olderError)
        XCTAssertNil(model.nextOlderCursor)
        XCTAssertEqual(model.songs.map(\.id), [songA, songB])

        let beforeWithdrawalChanges = changeCount
        let linked = try await model.resolveLinkedSong(postId: songA)
        XCTAssertNil(linked)
        XCTAssertEqual(model.songs.map(\.id), [songB])
        XCTAssertEqual(withdrawnIds, [songA])
        XCTAssertGreaterThan(changeCount, beforeWithdrawalChanges)
    }

    func testRefreshInvalidatesInFlightPagination() async throws {
        let pinned = try PinnedCommunityIdentity(communityId: communityId, canonicalOrigin: origin)
        let transport = StubTransport { url, _ in
            switch url.path {
            case "/.well-known/pirate-client.json":
                return self.json(self.bootstrapJson())
            case "/api/public/community":
                return self.json([
                    "communityId": self.communityId,
                    "name": "Alpha",
                    "description": "Songs",
                    "posts": [self.songJson(postId: self.songA, title: "Track A")],
                    "older": self.songA,
                ])
            case "/api/public/songs":
                try? await Task.sleep(nanoseconds: 80_000_000)
                return self.json([
                    "schema": "pirate.community-songs/1",
                    "communityId": self.communityId,
                    "posts": [self.songJson(postId: self.songB, title: "Stale Page B")],
                    "next": NSNull(),
                ])
            case "/api/feed":
                return self.json([
                    "schema": "pirate.community-feed/1",
                    "communityId": self.communityId,
                    "posts": [self.songJson(postId: self.songC, title: "Fresh C")],
                ])
            default:
                return self.json(["error": "not_found"], status: 404)
            }
        }

        let model = CommunityListenerModel(pinned: pinned, transport: transport)
        await model.loadInitial()

        let olderTask = Task { await model.loadOlderSongs() }
        try? await Task.sleep(nanoseconds: 10_000_000)
        await model.refreshFeed()
        await olderTask.value

        XCTAssertEqual(model.songs.map(\.id), [songC])
        XCTAssertNil(model.nextOlderCursor)
    }

    func testRedirectRefusedFailsClosed() async throws {
        let pinned = try PinnedCommunityIdentity(communityId: communityId, canonicalOrigin: origin)
        let transport = StubTransport { _, _ in
            PublicHTTPResponse(statusCode: 302, headers: ["Location": "https://other.example"], body: Data())
        }
        let model = CommunityListenerModel(pinned: pinned, transport: transport)
        await model.loadInitial()
        XCTAssertEqual(model.phase, .failed("redirect_refused"))
    }

    func testAudioByteRangeReaderStreamsBeyond512KiBAndHandlesSeekNearEnd() async throws {
        // 1.2 MiB synthetic audio buffer (> 2 chunks at 512 KiB).
        let totalLength = 1_250_000
        var source = Data(count: totalLength)
        for i in 0..<totalLength {
            source[i] = UInt8(i & 0xff)
        }
        let audioUrl = URL(string: "\(origin)/api/public/posts/\(songA)/audio")!

        let transport = StubTransport { _, rangeHeader in
            guard let rangeHeader, rangeHeader.hasPrefix("bytes=") else {
                return PublicHTTPResponse(statusCode: 416, body: Data())
            }
            let parts = rangeHeader.dropFirst(6).split(separator: "-")
            let start = Int(parts[0])!
            let requestedEnd = Int(parts[1])!
            if start >= totalLength {
                return PublicHTTPResponse(statusCode: 416, body: Data())
            }
            let end = min(requestedEnd, totalLength - 1)
            let slice = source[start...end]
            return PublicHTTPResponse(
                statusCode: 206,
                headers: [
                    "Content-Range": "bytes \(start)-\(end)/\(totalLength)",
                    "Content-Length": "\(slice.count)",
                ],
                body: Data(slice)
            )
        }

        // Full read to EOF (requestsAllDataToEndOfResource = true).
        var collected = Data()
        var reportedLength: Int64 = 0
        try await AudioByteRangeReader.readRange(
            url: audioUrl,
            startOffset: 0,
            requestedLength: 0,
            requestsAllDataToEndOfResource: true,
            transport: transport,
            onContentLength: { reportedLength = $0 },
            onChunk: { collected.append($0) }
        )
        XCTAssertEqual(reportedLength, Int64(totalLength))
        XCTAssertEqual(collected, source)
        XCTAssertEqual(transport.requestedRanges.count, 3)

        // Seek near end plays cleanly through EOF.
        let tailOffset = totalLength - 4096
        var tail = Data()
        try await AudioByteRangeReader.readRange(
            url: audioUrl,
            startOffset: Int64(tailOffset),
            requestedLength: 0,
            requestsAllDataToEndOfResource: true,
            transport: transport,
            onContentLength: { _ in },
            onChunk: { tail.append($0) }
        )
        XCTAssertEqual(tail, source[tailOffset..<totalLength])
    }

    func testAudioByteRangeReaderRefusesIgnoredRangeAndLostAccess() async throws {
        let audioUrl = URL(string: "\(origin)/api/public/posts/\(songA)/audio")!

        let ignoredRangeTransport = StubTransport { _, _ in
            PublicHTTPResponse(statusCode: 200, body: Data([1, 2, 3, 4]))
        }
        do {
            try await AudioByteRangeReader.readRange(
                url: audioUrl,
                startOffset: 1024,
                requestedLength: 512,
                requestsAllDataToEndOfResource: false,
                transport: ignoredRangeTransport,
                onContentLength: { _ in },
                onChunk: { _ in }
            )
            XCTFail("Expected ignoredRangeForNonZeroOffset")
        } catch let error as AudioRangeReadError {
            XCTAssertEqual(error, .ignoredRangeForNonZeroOffset)
        }

        let goneTransport = StubTransport { _, _ in
            PublicHTTPResponse(statusCode: 404, body: Data())
        }
        do {
            try await AudioByteRangeReader.readRange(
                url: audioUrl,
                startOffset: 0,
                requestedLength: 512,
                requestsAllDataToEndOfResource: false,
                transport: goneTransport,
                onContentLength: { _ in },
                onChunk: { _ in }
            )
            XCTFail("Expected accessLost(404)")
        } catch let error as AudioRangeReadError {
            XCTAssertEqual(error, .accessLost(404))
        }
    }
}
