import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { CommunityAppShell } from "../live/app-shell.tsx";
import { storyArtworkSrc } from "../karaoke/story-fixtures.ts";
import { SongPlaybackProvider } from "./player/playback-context.tsx";
import type { CommunityPost } from "./reference/community-model.ts";
import {
  SongDetailScreen,
  type PostComment,
  type PostCommentComposer,
  type SongDetailScreenProps,
  type SongEarnActivity,
} from "./song-detail-screen.tsx";

// Tiny valid 1-second silent PCM WAV so clicking Play in Storybook works offline.
const STORY_SILENT_WAV_URL =
  "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAIlYAAESsAAACABAAZGF0YQAAAAA=";

const readStoryPlayback = async () => ({
  playback_url: STORY_SILENT_WAV_URL,
  expires_at: Date.now() + 60_000,
  renew_after: Date.now() + 30_000,
});

// Paper Parts/Rewards/SongEarnSheet (node DG9-0) fixtures.
const EARN_ACTIVITIES: readonly SongEarnActivity[] = [
  {
    kind: "study",
    label: "Study",
    href: "/study/harbor-lights",
    rewards: [
      { label: "$1M lottery", kind: "lottery" },
      { label: "10 $COOL", kind: "token" },
    ],
    onClick: fn(),
  },
  {
    kind: "karaoke",
    label: "Karaoke",
    href: "/karaoke/harbor-lights",
    rewards: [
      { label: "$1M lottery", kind: "lottery" },
      { label: "5 USDC", kind: "usdc" },
      { label: "10 $COOL", kind: "token" },
    ],
    onClick: fn(),
  },
  {
    kind: "dance",
    label: "Dance",
    href: "/dance/harbor/songs/harbor-lights",
    rewards: [{ label: "10 $COOL", kind: "token" }],
    onClick: fn(),
  },
];

// Paper Screens/Posts/Post (node BWD-0) song post fixture with populated metadata.
const SONG_POST: CommunityPost = {
  id: "harbor-lights-post",
  kind: "song",
  authorHandle: "wavemaker",
  authorPersonaId: "wavemaker",
  title: "Harbor Lights",
  mediaTitle: "Harbor Lights",
  mediaArtist: "The Tidewater",
  mediaSrc: storyArtworkSrc,
  durationMs: 212_000,
  body: "Late-night loop, take two.",
  readPlayback: readStoryPlayback,
};

const LONG_TITLE_ANONYMOUS_SONG_POST: CommunityPost = {
  id: "anonymous-song-only-post",
  kind: "song",
  title:
    "Harbor Lights Over the North Breakwater at Midnight (Extended Acoustic First-Listen Take)",
  mediaTitle:
    "Harbor Lights Over the North Breakwater at Midnight (Extended Acoustic First-Listen Take)",
  body: "",
  readPlayback: readStoryPlayback,
};

const MEMBER_COMMENTS: readonly PostComment[] = [
  {
    id: "comment-wavemaker",
    authorHandle: "wavemaker",
    authorPersonaId: "wavemaker",
    ageLabel: "1h",
    body: "Harbor Lights, every morning this week.",
    voteCount: 6,
  },
];

const THREAD_COMMENTS: readonly PostComment[] = [
  {
    id: "comment-nightowl",
    authorHandle: "nightowl.8s28",
    authorPersonaId: "nightowl.8s28",
    ageLabel: "12m",
    body: "Low Tide on the night bus.",
    voteCount: 1,
  },
  {
    id: "comment-wavemaker",
    authorHandle: "wavemaker",
    authorPersonaId: "wavemaker",
    ageLabel: "1h",
    body: "Harbor Lights, every morning this week.",
    voteCount: 6,
    replies: [
      {
        id: "reply-harbor",
        authorHandle: "harbor.8s28",
        authorPersonaId: "harbor.8s28",
        ageLabel: "40m",
        body: "Same. The second verse.",
        voteCount: 2,
      },
    ],
  },
];

const MEMBER_COMPOSER: PostCommentComposer = {
  mode: "member",
  avatarFallback: "H",
  placeholder: "Add a comment",
  onSubmit: fn(),
  onSwitchProfile: fn(),
};

const VISITOR_COMPOSER: PostCommentComposer = {
  mode: "visitor",
  label: "Join to comment",
  onJoin: fn(),
};

interface SongPostStoryProps extends SongDetailScreenProps {
  readonly signedIn?: boolean;
}

function SongPostStoryFrame(props: SongPostStoryProps) {
  return (
    <SongPlaybackProvider scopeKey="story:harbor-collective">
      <CommunityAppShell
        name={props.communityName}
        communityId="harbor-collective"
        view="song"
        walletPage={false}
        rewards
        practiceOpen={false}
        signedIn={props.signedIn ?? true}
        ready
        busy={false}
        canSignIn
        accountHandle={(props.signedIn ?? true) ? "harbor.8s28" : undefined}
        onSignIn={fn()}
      >
        <SongDetailScreen {...props} />
      </CommunityAppShell>
    </SongPlaybackProvider>
  );
}

const meta = {
  title: "Community/Screens/Song detail",
  tags: ["screen"],
  component: SongPostStoryFrame,
  args: {
    communityName: "Harbor Collective",
    post: SONG_POST,
    ageLabel: "2h",
    likeCount: 18,
    onLike: fn(),
    commentCount: 24,
    giftCount: 3,
    earnActivities: EARN_ACTIVITIES,
    comments: MEMBER_COMMENTS,
    commentComposer: MEMBER_COMPOSER,
    menuActions: [{ label: "Publication receipt", run: fn() }],
    signedIn: true,
    onBack: fn(),
    onOpenCommunity: fn(),
    onRetry: fn(),
  },
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "The song post route (`src/shell/song-detail-screen.tsx` mounted by `src/shell/community-pages.tsx`), matching Paper `Screens/Posts/Post` (`BWD-0`, `BYM-0`, `C3G-0`) and `Parts/Rewards/SongEarnSheet` (`DG9-0`).",
      },
    },
  },
} satisfies Meta<typeof SongPostStoryFrame>;

export default meta;
type Story = StoryObj<typeof meta>;

export const SignedIn: Story = {};

export const Visitor: Story = {
  args: {
    signedIn: false,
    comments: THREAD_COMMENTS,
    commentComposer: VISITOR_COMPOSER,
  },
};

export const EarnSheet: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "3 rewards" }));
    const dialog = await within(document.body).findByRole("dialog");
    await expect(within(dialog).getByText("Rewards")).toBeVisible();
    await expect(within(dialog).getByText("Study")).toBeVisible();
    await expect(within(dialog).getByText("Karaoke")).toBeVisible();
    await expect(within(dialog).getByText("Dance")).toBeVisible();
  },
};

export const ZeroEngagementPopulatedMetadata: Story = {
  args: {
    signedIn: true,
    post: SONG_POST,
    ageLabel: "Just now",
    likeCount: 0,
    onLike: fn(),
    commentCount: 0,
    giftCount: undefined,
    earnActivities: undefined,
    comments: [],
    commentComposer: MEMBER_COMPOSER,
  },
};

export const AnonymousSongOnlyLongTitle: Story = {
  args: {
    signedIn: false,
    post: LONG_TITLE_ANONYMOUS_SONG_POST,
    ageLabel: undefined,
    likeCount: undefined,
    voteCount: undefined,
    commentCount: undefined,
    giftCount: undefined,
    earnActivities: undefined,
    onShare: fn(),
    comments: undefined,
    commentComposer: undefined,
    activities: undefined,
  },
};

export const Loading: Story = {
  args: {
    loading: true,
    post: undefined,
    likeCount: undefined,
    voteCount: undefined,
    commentCount: undefined,
    giftCount: undefined,
    comments: undefined,
    commentComposer: undefined,
  },
};

export const Unavailable: Story = {
  args: {
    post: undefined,
    likeCount: undefined,
    voteCount: undefined,
    commentCount: undefined,
    giftCount: undefined,
    comments: undefined,
    commentComposer: undefined,
  },
};
