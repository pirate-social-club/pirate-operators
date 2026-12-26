import Foundation

public struct PinnedCommunityIdentity: Equatable, Sendable {
    public let communityId: String
    public let canonicalOrigin: String

    public init(communityId: String, canonicalOrigin: String) throws {
        guard ListenerValidation.isNonZeroBytes32(communityId) else {
            throw ListenerWireError.invalidConfig("invalid_community_id")
        }
        let origin = try ListenerValidation.requireHttpsOrigin(canonicalOrigin)
        self.communityId = communityId
        self.canonicalOrigin = origin
    }
}

public struct MobileAppConfig: Codable, Equatable, Sendable {
    public struct Version: Codable, Equatable, Sendable {
        public let name: String
        public let code: Int
    }

    public struct Theme: Codable, Equatable, Sendable {
        public let accentHex: String
        public let backgroundHex: String
        public let surfaceHex: String
        public let foregroundHex: String
    }

    public struct Legal: Codable, Equatable, Sendable {
        public let supportUrl: String
        public let privacyPolicyUrl: String
        public let termsUrl: String?
    }

    public struct Features: Codable, Equatable, Sendable {
        public let songsListener: Bool
    }

    public let schema: String
    public let communityId: String
    public let canonicalOrigin: String
    public let sourceCommit: String
    public let templateDigest: String
    public let displayName: String
    public let shortName: String
    public let platform: String
    public let appIdentifier: String
    public let version: Version
    public let theme: Theme
    public let legal: Legal
    public let features: Features

    public static func decode(from data: Data) throws -> MobileAppConfig {
        let config = try JSONDecoder().decode(MobileAppConfig.self, from: data)
        guard config.schema == "pirate.mobile-app-config/1" else {
            throw ListenerWireError.invalidConfig("invalid_schema")
        }
        guard config.platform == "ios" else {
            throw ListenerWireError.invalidConfig("invalid_platform")
        }
        guard config.features.songsListener else {
            throw ListenerWireError.invalidConfig("unsupported_feature_enabled")
        }
        _ = try PinnedCommunityIdentity(
            communityId: config.communityId,
            canonicalOrigin: config.canonicalOrigin
        )
        return config
    }

    public func pinnedIdentity() throws -> PinnedCommunityIdentity {
        try PinnedCommunityIdentity(
            communityId: communityId,
            canonicalOrigin: canonicalOrigin
        )
    }
}
