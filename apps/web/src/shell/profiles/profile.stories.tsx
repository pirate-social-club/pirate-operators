import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, within } from "storybook/test";
import { CommunityAppShell } from "../../live/app-shell.tsx";
import { storyArtworkSrc } from "../../karaoke/story-fixtures.ts";
import { danceHomeFixtureItems } from "../../media/media-feed-story-fixtures.ts";
import { ProfileLayout } from "../reference/profile-layout.tsx";
import {
  ProfileActivity,
  type ProfileActivityDependencies,
  type ProfileActivityItem,
} from "../reference/profile-activity.tsx";
import { ProfileCompositionInput } from "../../../test/profile-composition-inputs.tsx";

const STORY_SILENT_WAV_URL =
  "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAIlYAAESsAAACABAAZGF0YQAAAAA=";

const readStoryPlayback = async () => ({
  playback_url: STORY_SILENT_WAV_URL,
  expires_at: Date.now() + 60_000,
  renew_after: Date.now() + 30_000,
});

function ProfileWithPostsFixture() {
  const clipUrl = danceHomeFixtureItems[0]!.playbackUrl;
  const items: ProfileActivityItem[] = [
    {
      kind: "post",
      activity_id: "profile-song-populated",
      community_id: "harbor-collective",
      href: "/#song-populated",
      post: {
        id: "profile-song-populated",
        kind: "song",
        title: "Harbor Lights",
        mediaTitle: "Harbor Lights",
        mediaArtist: "The Tidewater",
        mediaSrc: storyArtworkSrc,
        durationMs: 212_000,
        body: "Late-night loop, take two.",
        authorHandle: "wavemaker",
        authorPersonaId: "wavemaker",
        likeCount: 18,
        commentCount: 4,
        onLike: fn(),
        onComment: fn(),
        readPlayback: readStoryPlayback,
      },
    },
    {
      kind: "post",
      activity_id: "profile-dance-video",
      community_id: "harbor-collective",
      href: "/#/",
      post: {
        id: "profile-dance-video",
        kind: "video",
        title: "Chorus footwork take",
        body: "Chorus footwork rehearsal in one take.",
        authorHandle: "wavemaker",
        authorPersonaId: "wavemaker",
        likeCount: 0,
        commentCount: 0,
        onLike: fn(),
        onComment: fn(),
        readPlayback: readStoryPlayback,
        video: (
          <video
            aria-label="Chorus footwork take"
            class="size-full object-cover"
            controls
            muted
            playsinline
            preload="metadata"
            src={clipUrl}
          />
        ),
      },
    },
    {
      kind: "post",
      activity_id: "profile-song-missing-metadata",
      community_id: "harbor-collective",
      href: "/#song-missing-metadata",
      post: {
        id: "profile-song-missing-metadata",
        kind: "song",
        title: "Low Tide (Raw Studio Demo)",
        mediaTitle: "Low Tide (Raw Studio Demo)",
        body: "",
        readPlayback: readStoryPlayback,
      },
    },
  ];
  const dependencies: ProfileActivityDependencies = {
    loadPage: async () => ({
      next_cursor: null,
      items,
    }),
  };
  return (
    <CommunityAppShell
      name="Harbor Collective"
      communityId="harbor-collective"
      view="account"
      walletPage={false}
      rewards={true}
      practiceOpen={false}
      signedIn={true}
      ready={true}
      busy={false}
      canSignIn={true}
      accountHandle="wavemaker"
      onSignIn={fn()}
    >
      <main
        class="mx-auto w-full max-w-[65.5rem] pb-24 md:pb-12"
        data-persona-profile-state="success"
      >
        <ProfileLayout
          name="wavemaker"
          handle="wavemaker"
          bio="Songs, study sets, and rehearsal clips from Harbor Collective."
          moreActions={[
            { id: "share", label: "Share", run: fn() },
            { id: "settings", label: "Settings", run: fn() },
          ]}
        >
          <ProfileActivity profileId="wavemaker" dependencies={dependencies} />
        </ProfileLayout>
      </main>
    </CommunityAppShell>
  );
}

// Reused from origin/main (`f4605c0`): real CommunityProfilePage over a
// scripted ProfileClient boundary.
const meta = {
  title: "Shell/Screens/Profile",
  tags: ["screen"],
  component: ProfileCompositionInput,
  args: { scenario: "populated" },
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "The account and public profile route (`src/shell/profiles/mounted-routes.tsx`) renders CommunityProfilePage. Covers service states plus populated Song + 9:16 Dance video + missing-metadata fallback posts matching Paper Screens/Profiles/Profile (BCR-0, BOB-0).",
      },
    },
  },
} satisfies Meta<typeof ProfileCompositionInput>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Populated: Story = {};
export const WithPostsAndDance: Story = {
  render: () => <ProfileWithPostsFixture />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText("Harbor Lights")).toBeVisible();
    await expect(canvas.getByText("The Tidewater · 3:32")).toBeVisible();
    await expect(
      canvas.getByText("Chorus footwork rehearsal in one take."),
    ).toBeVisible();
    await expect(
      canvas.getByText("Low Tide (Raw Studio Demo)"),
    ).toBeVisible();
    await expect(canvas.queryByText(/Unknown author/i)).toBeNull();
    const videoBox = canvasElement.querySelector("[data-community-video]");
    await expect(videoBox).not.toBeNull();
    await expect(
      canvas.getByRole("button", { name: "Likes, 0" }),
    ).toBeVisible();
    await expect(
      canvas.getByRole("button", { name: "Comments, 0" }),
    ).toBeVisible();
  },
};
export const NoNameYet: Story = { args: { scenario: "empty" } };
export const Loading: Story = { args: { scenario: "loading" } };
export const SignedOut: Story = { args: { scenario: "signed-out" } };
export const ProfileUnavailableOnce: Story = {
  args: { scenario: "read-error" },
};
export const ActivityUnavailableOnce: Story = {
  args: { scenario: "activity-error" },
};
