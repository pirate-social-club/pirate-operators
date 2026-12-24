// Dependency-free client wire types. Runtime manifest validation stays here in
// post-manifest.ts; the web package can build and typecheck independently.
export type {
  CommunityClientConfig,
  CreatorConnectionView,
  CommunitySessionView,
  CommunityDanceMediaCapability,
  CommunityDanceCapabilityV1,
  CommunityDanceCapabilityV2,
  CommunityDanceCapability,
  CommunityCapabilities,
  PublicSongView,
  CommunityFeed,
  CommunitySongPage,
  CommunityUploadView,
  CommunityJobView,
} from "../../apps/web/src/api-contract.ts";
