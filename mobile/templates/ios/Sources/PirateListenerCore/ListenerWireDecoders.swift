import Foundation

public enum ListenerWireError: Error, Equatable, Sendable {
    case invalidConfig(String)
    case invalidClientBootstrap
    case invalidPublicCommunity
    case invalidPublicFeed
    case invalidPublicSongs
    case invalidPublicSong
    case invalidPublicAuthors
    case invalidAudioUrl
    case redirectRefused
    case wrongOrigin
    case httpStatus(Int, String?)
    case networkFailure(String)

    public var code: String {
        switch self {
        case .invalidConfig(let detail): return detail
        case .invalidClientBootstrap: return "invalid_client_bootstrap"
        case .invalidPublicCommunity: return "invalid_public_community"
        case .invalidPublicFeed: return "invalid_public_feed"
        case .invalidPublicSongs: return "invalid_public_songs"
        case .invalidPublicSong: return "invalid_public_song"
        case .invalidPublicAuthors: return "invalid_public_authors"
        case .invalidAudioUrl: return "invalid_audio_url"
        case .redirectRefused: return "redirect_refused"
        case .wrongOrigin: return "wrong_origin"
        case .httpStatus(let status, _): return "listener_read_failed:\(status)"
        case .networkFailure: return "network_failure"
        }
    }
}

public struct ClientBootstrap: Equatable, Sendable {
    public let communityId: String
    public let canonicalOrigin: String
    public let defaultLanguage: String
    public let supportedLanguages: [String]
    public let mirrors: [String]
    public let publicVideo: Bool
}

public struct SongManifest: Equatable, Sendable {
    public let schema: String
    public let postId: String
    public let authorId: String
    public let title: String
    public let language: String
    public let rating: String
    public let declarationSource: String?
    public let automatedContent: String?
}

public struct PublicSong: Identifiable, Equatable, Sendable {
    public var id: String { manifest.postId }
    public let manifest: SongManifest
    public let audioUrl: URL
    public let artworkUrl: URL?
    public let postUrl: URL
    public let transactionHash: String
    public let lyricsText: String?
}

public struct CommunitySummary: Equatable, Sendable {
    public let communityId: String
    public let name: String
    public let description: String
    public let lang: String
    public let dir: String
    public let avatarUrl: URL?
    public let coverUrl: URL?
    public let reportUrl: URL?
}

public struct DecodedCommunityPayload: Equatable, Sendable {
    public let community: CommunitySummary
    public let rows: [PublicSong?]
    public let songs: [PublicSong]
    public let older: String?
    public let needsFeedFallback: Bool
}

public struct DecodedFeedPayload: Equatable, Sendable {
    public let communityId: String
    public let rows: [PublicSong?]
    public let songs: [PublicSong]
    public let older: String?
}

public struct DecodedSongPage: Equatable, Sendable {
    public let communityId: String
    public let rows: [PublicSong?]
    public let songs: [PublicSong]
    public let next: String?
}

public struct PublicAuthorProfile: Equatable, Sendable {
    public let authorId: String
    public let revision: Int
    public let displayName: String?
    public let bio: String?
    public let avatarRef: String?
    public let coverRef: String?
}

public enum ListenerValidation {
    private static let allowedPostSchemas: Set<String> = [
        "pirate.community-post/1",
        "pirate.community-post/2",
        "pirate.community-post/3",
        "pirate.community-post/4",
    ]
    private static let communityAvatarPath = "/api/public/community/avatar.jpg"
    private static let communityCoverPath = "/api/public/community/cover.jpg"

    public static func isBytes32(_ value: String) -> Bool {
        guard value.count == 66, value.hasPrefix("0x") else { return false }
        for scalar in value.dropFirst(2).unicodeScalars {
            let v = scalar.value
            let isDigit = v >= 48 && v <= 57
            let isLowerHex = v >= 97 && v <= 102
            if !isDigit && !isLowerHex { return false }
        }
        return true
    }

    public static func isNonZeroBytes32(_ value: String) -> Bool {
        isBytes32(value) && value != "0x" + String(repeating: "0", count: 64)
    }

    public static func requireHttpsOrigin(_ value: String) throws -> String {
        guard !value.isEmpty,
              !value.contains("\\"),
              value.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
              let components = URLComponents(string: value),
              components.scheme == "https",
              let host = components.host, !host.isEmpty,
              components.user == nil,
              components.password == nil,
              components.path.isEmpty,
              components.query == nil,
              components.fragment == nil else {
            throw ListenerWireError.invalidConfig("invalid_canonical_origin")
        }
        var rebuilt = "https://\(host)"
        if let port = components.port {
            rebuilt += ":\(port)"
        }
        guard rebuilt == value else {
            throw ListenerWireError.invalidConfig("invalid_canonical_origin")
        }
        return rebuilt
    }

    public static func canonicalAudioURL(
        canonicalOrigin: String,
        postId: String,
        rawUrl: String
    ) throws -> URL {
        let origin = try requireHttpsOrigin(canonicalOrigin)
        guard isBytes32(postId) else { throw ListenerWireError.invalidAudioUrl }
        guard !rawUrl.isEmpty,
              !rawUrl.hasPrefix("//"),
              !rawUrl.contains("\\"),
              rawUrl.rangeOfCharacter(from: .whitespacesAndNewlines) == nil else {
            throw ListenerWireError.invalidAudioUrl
        }
        let expectedPath = "/api/public/posts/\(postId)/audio"
        let resolvedString: String
        if rawUrl.hasPrefix("/") {
            resolvedString = origin + rawUrl
        } else {
            resolvedString = rawUrl
        }
        guard let components = URLComponents(string: resolvedString),
              components.scheme == "https",
              let host = components.host, !host.isEmpty,
              components.user == nil,
              components.password == nil,
              components.query == nil,
              components.fragment == nil,
              components.percentEncodedPath == expectedPath else {
            throw ListenerWireError.invalidAudioUrl
        }
        let resolvedOrigin = "https://\(host)" + (components.port.map { ":\($0)" } ?? "")
        guard resolvedOrigin == origin, let url = components.url else {
            throw ListenerWireError.invalidAudioUrl
        }
        return url
    }

    public static func decodeBootstrap(
        data: Data,
        pinned: PinnedCommunityIdentity
    ) throws -> ClientBootstrap {
        guard let obj = try parseJsonObject(data) else {
            throw ListenerWireError.invalidClientBootstrap
        }
        guard (obj["schema"] as? String) == "pirate.community-client-config/1",
              (obj["canonicalOrigin"] as? String) == pinned.canonicalOrigin,
              (obj["apiBase"] as? String) == "/api",
              !isJsonTrue(obj["fixture"]),
              let communityId = obj["communityId"] as? String,
              communityId == pinned.communityId,
              let versions = obj["protocolVersions"] as? [Any],
              versions.contains(where: { isJsonInt($0, equals: 1) }),
              let defaultLanguage = obj["defaultLanguage"] as? String,
              let supportedLanguages = obj["supportedLanguages"] as? [String],
              let mirrors = obj["mirrors"] as? [String] else {
            throw ListenerWireError.invalidClientBootstrap
        }
        let publicVideo = isJsonTrue(obj["publicVideo"])
        return ClientBootstrap(
            communityId: communityId,
            canonicalOrigin: pinned.canonicalOrigin,
            defaultLanguage: defaultLanguage,
            supportedLanguages: supportedLanguages,
            mirrors: mirrors,
            publicVideo: publicVideo
        )
    }

    public static func decodeCommunity(
        data: Data,
        pinned: PinnedCommunityIdentity
    ) throws -> DecodedCommunityPayload {
        guard let obj = try parseJsonObject(data),
              (obj["communityId"] as? String) == pinned.communityId,
              let name = obj["name"] as? String,
              let description = obj["description"] as? String else {
            throw ListenerWireError.invalidPublicCommunity
        }
        if let originValue = obj["canonicalOrigin"] {
            guard (originValue as? String) == pinned.canonicalOrigin else {
                throw ListenerWireError.invalidPublicCommunity
            }
        }
        let lang = (obj["lang"] as? String) ?? "en"
        let dir = ((obj["dir"] as? String) == "rtl") ? "rtl" : "ltr"
        let avatarUrl: URL? = ((obj["avatarUrl"] as? String) == communityAvatarPath)
            ? URL(string: pinned.canonicalOrigin + communityAvatarPath)
            : nil
        let coverUrl: URL? = ((obj["coverUrl"] as? String) == communityCoverPath)
            ? URL(string: pinned.canonicalOrigin + communityCoverPath)
            : nil
        let reportUrl: URL? = (obj["reportUrl"] as? String).flatMap { raw in
            guard let url = URL(string: raw), url.scheme == "https" else { return nil }
            return url
        }

        let summary = CommunitySummary(
            communityId: pinned.communityId,
            name: name,
            description: description,
            lang: lang,
            dir: dir,
            avatarUrl: avatarUrl,
            coverUrl: coverUrl,
            reportUrl: reportUrl
        )

        guard let rawPosts = obj["posts"] else {
            return DecodedCommunityPayload(
                community: summary,
                rows: [],
                songs: [],
                older: nil,
                needsFeedFallback: true
            )
        }
        guard let postArray = rawPosts as? [Any] else {
            throw ListenerWireError.invalidPublicCommunity
        }
        let (rows, songs) = try parseSongRows(postArray, pinned: pinned)
        let older = (obj["older"] as? String).flatMap { isBytes32($0) ? $0 : nil }
        return DecodedCommunityPayload(
            community: summary,
            rows: rows,
            songs: songs,
            older: older,
            needsFeedFallback: false
        )
    }

    public static func decodeFeed(
        data: Data,
        pinned: PinnedCommunityIdentity
    ) throws -> DecodedFeedPayload {
        guard let obj = try parseJsonObject(data),
              (obj["schema"] as? String) == "pirate.community-feed/1",
              (obj["communityId"] as? String) == pinned.communityId,
              let postArray = obj["posts"] as? [Any] else {
            throw ListenerWireError.invalidPublicFeed
        }
        if let originValue = obj["canonicalOrigin"] {
            guard (originValue as? String) == pinned.canonicalOrigin else {
                throw ListenerWireError.invalidPublicFeed
            }
        }
        let (rows, songs) = try parseSongRows(postArray, pinned: pinned)
        let older = (obj["older"] as? String).flatMap { isBytes32($0) ? $0 : nil }
        return DecodedFeedPayload(
            communityId: pinned.communityId,
            rows: rows,
            songs: songs,
            older: older
        )
    }

    public static func decodeSongPage(
        data: Data,
        pinned: PinnedCommunityIdentity,
        after: String,
        seenCursors: Set<String>
    ) throws -> DecodedSongPage {
        guard let obj = try parseJsonObject(data),
              (obj["schema"] as? String) == "pirate.community-songs/1",
              (obj["communityId"] as? String) == pinned.communityId,
              let postArray = obj["posts"] as? [Any] else {
            throw ListenerWireError.invalidPublicSongs
        }
        let nextCursor: String?
        if obj["next"] is NSNull {
            nextCursor = nil
        } else if let nextStr = obj["next"] as? String,
                  isBytes32(nextStr),
                  nextStr != after,
                  !seenCursors.contains(nextStr) {
            nextCursor = nextStr
        } else {
            throw ListenerWireError.invalidPublicSongs
        }
        let (rows, songs) = try parseSongRows(postArray, pinned: pinned)
        return DecodedSongPage(
            communityId: pinned.communityId,
            rows: rows,
            songs: songs,
            next: nextCursor
        )
    }

    public static func decodeLinkedSong(
        data: Data,
        pinned: PinnedCommunityIdentity,
        requestedPostId: String
    ) throws -> PublicSong? {
        guard let obj = try parseJsonObject(data) else {
            throw ListenerWireError.invalidPublicSong
        }
        let (_, songs) = try parseSongRows([obj], pinned: pinned)
        guard let song = songs.first else {
            return nil
        }
        guard song.manifest.postId == requestedPostId else {
            throw ListenerWireError.invalidPublicSong
        }
        return song
    }

    public static func decodeAuthors(
        data: Data,
        pinned: PinnedCommunityIdentity,
        requestedIds: [String]
    ) throws -> [PublicAuthorProfile] {
        guard let obj = try parseJsonObject(data),
              (obj["schema"] as? String) == "pirate.community-profile-list/1",
              (obj["communityId"] as? String) == pinned.communityId,
              let profilesRaw = obj["profiles"] as? [Any],
              profilesRaw.count <= requestedIds.count else {
            throw ListenerWireError.invalidPublicAuthors
        }
        var pending = Set(requestedIds)
        var decoded: [PublicAuthorProfile] = []
        for entry in profilesRaw {
            guard let row = entry as? [String: Any],
                  (row["schema"] as? String) == "pirate.community-profile/1",
                  (row["communityId"] as? String) == pinned.communityId,
                  let authorId = row["authorId"] as? String,
                  isBytes32(authorId),
                  let revision = asNonNegativeInt(row["revision"]),
                  pending.remove(authorId) != nil else {
                throw ListenerWireError.invalidPublicAuthors
            }
            let displayName = try decodeNullableString(row["displayName"], max: 160)
            let bio = try decodeNullableString(row["bio"], max: 4000)
            let avatarRef = try decodeProfileMediaRef(row["avatarRef"])
            let coverRef = try decodeProfileMediaRef(row["coverRef"])
            decoded.append(
                PublicAuthorProfile(
                    authorId: authorId,
                    revision: revision,
                    displayName: displayName,
                    bio: bio,
                    avatarRef: avatarRef,
                    coverRef: coverRef
                )
            )
        }
        return decoded
    }

    private static func parseSongRows(
        _ rawRows: [Any],
        pinned: PinnedCommunityIdentity
    ) throws -> ([PublicSong?], [PublicSong]) {
        var rows: [PublicSong?] = []
        var valid: [PublicSong] = []
        rows.reserveCapacity(rawRows.count)

        for raw in rawRows {
            if let dict = raw as? [String: Any] {
                try assertNoMixedIdentity(dict, pinned: pinned)
                if let manifest = dict["manifest"] as? [String: Any] {
                    try assertNoMixedIdentity(manifest, pinned: pinned)
                }
                let parsed = parseSingleSong(dict, pinned: pinned)
                rows.append(parsed)
                if let parsed { valid.append(parsed) }
            } else {
                rows.append(nil)
            }
        }
        return (rows, valid)
    }

    private static func assertNoMixedIdentity(
        _ part: [String: Any],
        pinned: PinnedCommunityIdentity
    ) throws {
        if let cid = part["communityId"] {
            guard (cid as? String) == pinned.communityId else {
                throw ListenerWireError.invalidPublicFeed
            }
        }
        if let origin = part["canonicalOrigin"] {
            guard (origin as? String) == pinned.canonicalOrigin else {
                throw ListenerWireError.invalidPublicFeed
            }
        }
    }

    private static func parseSingleSong(
        _ raw: [String: Any],
        pinned: PinnedCommunityIdentity
    ) -> PublicSong? {
        guard let manifest = raw["manifest"] as? [String: Any],
              let schema = manifest["schema"] as? String,
              allowedPostSchemas.contains(schema),
              let postId = manifest["postId"] as? String, isBytes32(postId),
              let authorId = manifest["authorId"] as? String, isBytes32(authorId),
              let title = manifest["title"] as? String,
              !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let language = manifest["language"] as? String,
              !language.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let rating = manifest["rating"] as? String,
              (rating == "general" || rating == "adult"),
              let rawAudioUrl = raw["audioUrl"] as? String,
              let txHash = raw["transactionHash"] as? String, isBytes32(txHash) else {
            return nil
        }
        guard let audioUrl = try? canonicalAudioURL(
            canonicalOrigin: pinned.canonicalOrigin,
            postId: postId,
            rawUrl: rawAudioUrl
        ) else {
            return nil
        }
        let ownArtworkPath = "/api/public/posts/\(postId)/artwork"
        let artworkUrl: URL? = ((raw["artworkUrl"] as? String) == ownArtworkPath)
            ? URL(string: pinned.canonicalOrigin + ownArtworkPath)
            : nil
        guard let postUrl = URL(string: "\(pinned.canonicalOrigin)/#song-\(postId)") else {
            return nil
        }
        let declarationSource = (manifest["declarationSource"] as? String) == "operator_declared"
            ? "operator_declared"
            : nil
        let automatedContent = (manifest["automatedContent"] as? String) == "deferred"
            ? "deferred"
            : nil
        let lyricsText = raw["lyricsText"] as? String

        return PublicSong(
            manifest: SongManifest(
                schema: schema,
                postId: postId,
                authorId: authorId,
                title: title,
                language: language,
                rating: rating,
                declarationSource: declarationSource,
                automatedContent: automatedContent
            ),
            audioUrl: audioUrl,
            artworkUrl: artworkUrl,
            postUrl: postUrl,
            transactionHash: txHash,
            lyricsText: lyricsText
        )
    }

    private static func parseJsonObject(_ data: Data) throws -> [String: Any]? {
        guard let obj = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
            return nil
        }
        return obj
    }

    private static func isJsonTrue(_ value: Any?) -> Bool {
        #if canImport(CoreFoundation)
        guard let num = value as? NSNumber else { return false }
        return CFGetTypeID(num) == CFBooleanGetTypeID() && num.boolValue
        #else
        return (value as? Bool) == true
        #endif
    }

    private static func isJsonInt(_ value: Any?, equals target: Int) -> Bool {
        #if canImport(CoreFoundation)
        guard let num = value as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() else {
            return false
        }
        return num.intValue == target && num.doubleValue == Double(target)
        #else
        if value is Bool { return false }
        if let intVal = value as? Int { return intVal == target }
        if let num = value as? NSNumber {
            return num.intValue == target && num.doubleValue == Double(target)
        }
        return false
        #endif
    }

    private static func asNonNegativeInt(_ value: Any?) -> Int? {
        #if canImport(CoreFoundation)
        guard let num = value as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() else {
            return nil
        }
        let i = num.intValue
        guard i >= 0, Double(i) == num.doubleValue else { return nil }
        return i
        #else
        if value is Bool { return nil }
        if let intVal = value as? Int, intVal >= 0 { return intVal }
        if let num = value as? NSNumber {
            let i = num.intValue
            return (i >= 0 && Double(i) == num.doubleValue) ? i : nil
        }
        return nil
        #endif
    }

    private static func decodeNullableString(_ value: Any?, max: Int) throws -> String? {
        if value == nil || value is NSNull { return nil }
        guard let str = value as? String, str.count <= max else {
            throw ListenerWireError.invalidPublicAuthors
        }
        return str
    }

    private static func decodeProfileMediaRef(_ value: Any?) throws -> String? {
        guard let path = try decodeNullableString(value, max: 512) else { return nil }
        let lowered = path.lowercased()
        guard path.hasPrefix("/api/public/"),
              !path.contains("\\"),
              !path.contains("?"),
              !path.contains("#"),
              !lowered.contains("%2f"),
              !lowered.contains("%5c"),
              !path.split(separator: "/").contains(".."),
              !path.split(separator: "/").contains(".") else {
            throw ListenerWireError.invalidPublicAuthors
        }
        return path
    }
}
