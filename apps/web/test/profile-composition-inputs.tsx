// Explicit offline source-composition inputs, never default product metadata.
import { createSignal } from "solid-js";
import { createCommunityProfileIntegration } from "../src/shell/profiles/integration.ts";
import {
  CommunityAccountSettings,
  CommunityProfilePage,
} from "../src/shell/profiles/pages.tsx";
import {
  ProfileRequestError,
  type ProfileClient,
} from "../src/shell/profiles/client.ts";
import type { OwnerProfile } from "../../../packages/community-profile/contracts.ts";
const fixtureVideoUrl = new URL(
  "./dance-fixtures/paper-neutral-avc-aac.mp4",
  import.meta.url,
).href;
export function ProfileCompositionInput(props: {
  scenario:
    | "empty"
    | "populated"
    | "with-posts"
    | "read-error"
    | "logout-error"
    | "activity-error"
    | "signed-out"
    | "loading"
    | "settings"
    | "settings-unavailable"
    | "full"
    | "edit"
    | "person"
    | "person-gone";
  canGetHandle?: boolean;
}) {
  const [action, setAction] = createSignal("");
  const communityId = "0x" + "1".repeat(64),
    authorId = "0x" + "2".repeat(64);
  // With a picture, a cover and words about them.
  const full = {
    displayName: "harbor.pirate",
    bio: "Songs from the north pier, mostly at night.",
    avatarRef: "/storybook/karaoke-artwork.svg",
    coverRef: "/storybook/karaoke-artwork.svg",
  };
  const another = ["person", "person-gone"].includes(props.scenario) ? "0x" + "3".repeat(64) : undefined;
  const owner: OwnerProfile = {
    schema: "pirate.community-profile-owner/1",
    communityId,
    accountId: "private-fixture-account",
    profile: {
      schema: "pirate.community-profile/1",
      communityId,
      authorId,
      revision: 0,
      displayName: ["populated", "with-posts"].includes(props.scenario) ? "Fixture profile" : null,
      bio: null,
      avatarRef: null,
      coverRef: null,
      ...(["full", "edit"].includes(props.scenario) ? full : {}),
    },
    capabilities: { metadata: true, publicMedia: props.scenario === "edit", handles: false },
  };
  const shown = another ? { ...owner.profile, ...full, authorId: another } : owner.profile;
  let reads = 0,
    activityReads = 0;
  const hoursAgo = (hours: number) => Date.now() - hours * 3_600_000;
  const song = (hours: number) => ({
    manifest: {
      schema: "pirate.community-post/4" as const,
      postId: `song-${hours}`,
      authorId: shown.authorId,
      title: "Harbor lights",
      language: "en",
      rating: "general" as const,
      publishedAt: Math.floor(hoursAgo(hours) / 1000),
    },
    audioUrl: "/storybook/silence.wav",
    postUrl: `/#song-song-${hours}`,
    transactionHash: "offline-fixture-receipt",
  });
  const client: ProfileClient = {
    owner: async (signal) => {
      if (props.scenario === "loading")
        return new Promise<OwnerProfile>((_resolve, reject) =>
          signal.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          ),
        );
      if (props.scenario === "signed-out")
        throw new ProfileRequestError(401, "session_required");
      if (props.scenario === "settings-unavailable")
        throw new ProfileRequestError(503, "fixture unavailable");
      if (props.scenario === "read-error" && reads++ === 0)
        throw new ProfileRequestError(503, "fixture unavailable");
      return owner;
    },
    public: async () => {
      if (props.scenario === "person-gone") throw new ProfileRequestError(404, "profile_not_found");
      return shown;
    },
    authors: async () => [owner.profile],
    activity: async () => {
      if (props.scenario === "activity-error" && activityReads++ === 0)
        throw new ProfileRequestError(503, "fixture activity unavailable");
      return {
        schema: "pirate.community-profile-activity/1",
        communityId,
        authorId: shown.authorId,
        profile: shown,
        items: ["with-posts", "person"].includes(props.scenario) ? [song(2), song(26)] : [],
        nextCursor: null,
        window: "current-public-catalogue",
      };
    },
    videos: async () => ({
      items: [1, 5].map((hours) => ({
        id: `video-${hours}`,
        title: "Harbor lights",
        readyAt: hoursAgo(hours),
        playbackUrl: fixtureVideoUrl,
      })),
      nextCursor: null,
    }),
    receipt: async () => null,
    save: async () => {
      throw new Error("no fixture content write");
    },
  };
  const integration = createCommunityProfileIntegration({
    communityId: () => communityId,
    identity: () => ({
      authorId,
      csrf: "fixture",
      scopeKey: "fixture-session",
    }),
    ready: () => true,
    client: () => client,
  });
  const shared = {
    integration,
    navigate: setAction,
    signIn: async () => {
      setAction("sign-in");
    },
    logout: async () => {
      if (props.scenario === "logout-error") throw new Error("fixture failure");
      setAction("logout");
    },
    canSignIn: true,
    publicVideo: props.scenario === "with-posts",
    canSignOut: props.scenario !== "signed-out",
    canGetHandle: props.canGetHandle,
    communityName: ["full", "person"].includes(props.scenario) ? "Harbor Collective" : undefined,
  };
  return (
    <div data-profile-fixture={props.scenario} data-last-action={action()}>
      {props.scenario === "logout-error" ||
      props.scenario === "settings" ||
      props.scenario === "edit" ||
      props.scenario === "settings-unavailable" ? (
        <CommunityAccountSettings {...shared} />
      ) : (
        <CommunityProfilePage
          {...shared}
          authorId={another}
          communityId={communityId}
          authorityKey="fixture-session"
        />
      )}
    </div>
  );
}
