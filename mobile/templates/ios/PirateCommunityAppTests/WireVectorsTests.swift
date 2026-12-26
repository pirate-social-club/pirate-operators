import Foundation
import XCTest
@testable import PirateListenerCore

final class WireVectorsTests: XCTestCase {
    private func loadVectors() throws -> [String: Any] {
        guard let url = Bundle.module.url(
            forResource: "wire-vectors",
            withExtension: "json",
            subdirectory: "Fixtures"
        ) else {
            XCTFail("Missing Fixtures/wire-vectors.json in test bundle")
            throw ListenerWireError.invalidConfig("missing_wire_vectors")
        }
        let data = try Data(contentsOf: url)
        guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            XCTFail("wire-vectors.json must decode to JSON object")
            throw ListenerWireError.invalidConfig("invalid_wire_vectors")
        }
        return root
    }

    private func pinnedIdentity(from root: [String: Any]) throws -> PinnedCommunityIdentity {
        let pinned = try XCTUnwrap(root["pinned"] as? [String: Any])
        return try PinnedCommunityIdentity(
            communityId: try XCTUnwrap(pinned["communityId"] as? String),
            canonicalOrigin: try XCTUnwrap(pinned["canonicalOrigin"] as? String)
        )
    }

    private func serialize(_ object: Any) throws -> Data {
        try JSONSerialization.data(withJSONObject: object, options: [])
    }

    func testBootstrapCases() throws {
        let root = try loadVectors()
        let pinned = try pinnedIdentity(from: root)
        let cases = try XCTUnwrap(root["bootstrapCases"] as? [[String: Any]])
        XCTAssertFalse(cases.isEmpty)

        for item in cases {
            let id = try XCTUnwrap(item["id"] as? String)
            let expect = try XCTUnwrap(item["expect"] as? String)
            let data = try serialize(try XCTUnwrap(item["body"]))
            if expect == "accept" {
                let boot = try ListenerValidation.decodeBootstrap(data: data, pinned: pinned)
                XCTAssertEqual(boot.communityId, item["expectedCommunityId"] as? String, id)
                XCTAssertEqual(boot.canonicalOrigin, item["expectedCanonicalOrigin"] as? String, id)
                XCTAssertEqual(boot.publicVideo, item["expectedPublicVideo"] as? Bool, id)
            } else {
                let expectedCode = try XCTUnwrap(item["errorCode"] as? String)
                XCTAssertThrowsError(
                    try ListenerValidation.decodeBootstrap(data: data, pinned: pinned),
                    id
                ) { error in
                    XCTAssertEqual((error as? ListenerWireError)?.code, expectedCode, id)
                }
            }
        }
    }

    func testCommunityCases() throws {
        let root = try loadVectors()
        let pinned = try pinnedIdentity(from: root)
        let cases = try XCTUnwrap(root["communityCases"] as? [[String: Any]])
        XCTAssertFalse(cases.isEmpty)

        for item in cases {
            let id = try XCTUnwrap(item["id"] as? String)
            let expect = try XCTUnwrap(item["expect"] as? String)
            let data = try serialize(try XCTUnwrap(item["body"]))
            if expect == "accept" {
                let payload = try ListenerValidation.decodeCommunity(data: data, pinned: pinned)
                XCTAssertEqual(payload.songs.map(\.id), item["expectedSongIds"] as? [String], id)
                XCTAssertEqual(payload.rows.count, item["expectedRowCount"] as? Int, id)
                XCTAssertEqual(payload.older, item["expectedOlder"] as? String, id)
                XCTAssertEqual(payload.community.avatarUrl?.absoluteString, item["expectedAvatarUrl"] as? String, id)
                XCTAssertEqual(payload.community.coverUrl?.absoluteString, item["expectedCoverUrl"] as? String, id)
                XCTAssertEqual(payload.needsFeedFallback, item["expectedNeedsFeedFallback"] as? Bool, id)
            } else {
                let expectedCode = try XCTUnwrap(item["errorCode"] as? String)
                XCTAssertThrowsError(
                    try ListenerValidation.decodeCommunity(data: data, pinned: pinned),
                    id
                ) { error in
                    XCTAssertEqual((error as? ListenerWireError)?.code, expectedCode, id)
                }
            }
        }
    }

    func testFeedCases() throws {
        let root = try loadVectors()
        let pinned = try pinnedIdentity(from: root)
        let cases = try XCTUnwrap(root["feedCases"] as? [[String: Any]])
        XCTAssertFalse(cases.isEmpty)

        for item in cases {
            let id = try XCTUnwrap(item["id"] as? String)
            let expect = try XCTUnwrap(item["expect"] as? String)
            let data = try serialize(try XCTUnwrap(item["body"]))
            if expect == "accept" {
                let feed = try ListenerValidation.decodeFeed(data: data, pinned: pinned)
                XCTAssertEqual(feed.songs.map(\.id), item["expectedSongIds"] as? [String], id)
                XCTAssertEqual(feed.rows.count, item["expectedRowCount"] as? Int, id)
                XCTAssertEqual(feed.older, item["expectedOlder"] as? String, id)
                if let expectedArt = item["expectedArtworkByPostId"] as? [String: String] {
                    let actualArt = Dictionary(uniqueKeysWithValues: feed.songs.compactMap { song -> (String, String)? in
                        guard let art = song.artworkUrl?.absoluteString else { return nil }
                        return (song.id, art)
                    })
                    XCTAssertEqual(actualArt, expectedArt, id)
                }
            } else {
                let expectedCode = try XCTUnwrap(item["errorCode"] as? String)
                XCTAssertThrowsError(
                    try ListenerValidation.decodeFeed(data: data, pinned: pinned),
                    id
                ) { error in
                    XCTAssertEqual((error as? ListenerWireError)?.code, expectedCode, id)
                }
            }
        }
    }

    func testSongPageCases() throws {
        let root = try loadVectors()
        let pinned = try pinnedIdentity(from: root)
        let cases = try XCTUnwrap(root["songPageCases"] as? [[String: Any]])
        XCTAssertFalse(cases.isEmpty)

        for item in cases {
            let id = try XCTUnwrap(item["id"] as? String)
            let expect = try XCTUnwrap(item["expect"] as? String)
            let after = try XCTUnwrap(item["after"] as? String)
            let seen = Set(try XCTUnwrap(item["seenCursors"] as? [String]))
            let data = try serialize(try XCTUnwrap(item["body"]))
            if expect == "accept" {
                let page = try ListenerValidation.decodeSongPage(
                    data: data,
                    pinned: pinned,
                    after: after,
                    seenCursors: seen
                )
                XCTAssertEqual(page.songs.map(\.id), item["expectedSongIds"] as? [String], id)
                XCTAssertEqual(page.next, item["expectedNext"] as? String, id)
            } else {
                let expectedCode = try XCTUnwrap(item["errorCode"] as? String)
                XCTAssertThrowsError(
                    try ListenerValidation.decodeSongPage(
                        data: data,
                        pinned: pinned,
                        after: after,
                        seenCursors: seen
                    ),
                    id
                ) { error in
                    XCTAssertEqual((error as? ListenerWireError)?.code, expectedCode, id)
                }
            }
        }
    }

    func testLinkedSongCases() throws {
        let root = try loadVectors()
        let pinned = try pinnedIdentity(from: root)
        let cases = try XCTUnwrap(root["linkedSongCases"] as? [[String: Any]])
        XCTAssertFalse(cases.isEmpty)

        for item in cases {
            let id = try XCTUnwrap(item["id"] as? String)
            let expect = try XCTUnwrap(item["expect"] as? String)
            let requestedPostId = try XCTUnwrap(item["requestedPostId"] as? String)
            let data = try serialize(try XCTUnwrap(item["body"]))
            if expect == "accept" {
                let song = try ListenerValidation.decodeLinkedSong(
                    data: data,
                    pinned: pinned,
                    requestedPostId: requestedPostId
                )
                XCTAssertEqual(song?.id, item["expectedPostId"] as? String, id)
            } else {
                let expectedCode = try XCTUnwrap(item["errorCode"] as? String)
                XCTAssertThrowsError(
                    try ListenerValidation.decodeLinkedSong(
                        data: data,
                        pinned: pinned,
                        requestedPostId: requestedPostId
                    ),
                    id
                ) { error in
                    XCTAssertEqual((error as? ListenerWireError)?.code, expectedCode, id)
                }
            }
        }
    }

    func testAuthorsCases() throws {
        let root = try loadVectors()
        let pinned = try pinnedIdentity(from: root)
        let cases = try XCTUnwrap(root["authorsCases"] as? [[String: Any]])
        XCTAssertFalse(cases.isEmpty)

        for item in cases {
            let id = try XCTUnwrap(item["id"] as? String)
            let expect = try XCTUnwrap(item["expect"] as? String)
            let requestedIds = try XCTUnwrap(item["requestedIds"] as? [String])
            let data = try serialize(try XCTUnwrap(item["body"]))
            if expect == "accept" {
                let profiles = try ListenerValidation.decodeAuthors(
                    data: data,
                    pinned: pinned,
                    requestedIds: requestedIds
                )
                let expectedNames = try XCTUnwrap(item["expectedDisplayNamesByAuthorId"] as? [String: Any])
                XCTAssertEqual(profiles.count, expectedNames.count, id)
                for profile in profiles {
                    let expected = expectedNames[profile.authorId] as? String
                    XCTAssertEqual(profile.displayName, expected, id)
                }
            } else {
                let expectedCode = try XCTUnwrap(item["errorCode"] as? String)
                XCTAssertThrowsError(
                    try ListenerValidation.decodeAuthors(
                        data: data,
                        pinned: pinned,
                        requestedIds: requestedIds
                    ),
                    id
                ) { error in
                    XCTAssertEqual((error as? ListenerWireError)?.code, expectedCode, id)
                }
            }
        }
    }

    func testAudioUrlCases() throws {
        let root = try loadVectors()
        let pinned = try pinnedIdentity(from: root)
        let cases = try XCTUnwrap(root["audioUrlCases"] as? [[String: Any]])
        XCTAssertFalse(cases.isEmpty)

        for item in cases {
            let id = try XCTUnwrap(item["id"] as? String)
            let expect = try XCTUnwrap(item["expect"] as? String)
            let postId = try XCTUnwrap(item["postId"] as? String)
            let rawUrl = try XCTUnwrap(item["rawUrl"] as? String)
            if expect == "accept" {
                let resolved = try ListenerValidation.canonicalAudioURL(
                    canonicalOrigin: pinned.canonicalOrigin,
                    postId: postId,
                    rawUrl: rawUrl
                )
                XCTAssertEqual(resolved.absoluteString, item["expectedUrl"] as? String, id)
            } else {
                let expectedCode = try XCTUnwrap(item["errorCode"] as? String)
                XCTAssertThrowsError(
                    try ListenerValidation.canonicalAudioURL(
                        canonicalOrigin: pinned.canonicalOrigin,
                        postId: postId,
                        rawUrl: rawUrl
                    ),
                    id
                ) { error in
                    XCTAssertEqual((error as? ListenerWireError)?.code, expectedCode, id)
                }
            }
        }
    }
}
