import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { ShellCompositionPreview } from "../../test/shell-composition-inputs.tsx";
import { CommunityAppShell } from "../live/app-shell.tsx";
import { publicPlaybackAccess } from "./playback-access.ts";
import { SongPlaybackProvider } from "./player/playback-context.tsx";
import type { CommunityPost } from "./reference/community-model.ts";
import {
  SongDetailScreen,
  type PostComment,
  type PostCommentComposer,
  type SongDetailScreenProps,
  type SongEarnActivity,
} from "./song-detail-screen.tsx";

const readStoryPlayback = async () => publicPlaybackAccess("/storybook/silence.wav");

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

// Paper Screens/Posts/Post (node BWD-0) song post fixture.
const SONG_POST: CommunityPost = {
  id: "harbor-lights-post",
  kind: "song",
  authorHandle: "wavemaker",
  authorPersonaId: "wavemaker",
  title: "Harbor Lights",
  mediaTitle: "Harbor Lights",
  mediaArtist: "The Tidewater",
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

const MEMBER_COMPOSER = {
  mode: "member",
  avatarFallback: "H",
  placeholder: "Add a comment",
  onSubmit: fn(),
  onSwitchProfile: fn(),
} satisfies PostCommentComposer;

const VISITOR_COMPOSER = {
  mode: "visitor",
  label: "Join to comment",
  onJoin: fn(),
} satisfies PostCommentComposer;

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
    voteCount: 18,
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
          "The app route uses CommunityPages. Planned engagement examples supply optional inputs to SongDetailScreen for Paper’s Screens/Posts/Post and Parts/Rewards/SongEarnSheet. The planned examples use this screen’s local controls. See Patterns/Engagement for the kit pills.",
      },
    },
  },
} satisfies Meta<typeof SongPostStoryFrame>;

export default meta;
type Story = StoryObj<typeof meta>;

export const AppRoute: Story = {
  name: "App route with activities",
  parameters: { controls: { disable: true } },
  render: () => <ShellCompositionPreview scenario="song-detail" />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    const activities = within(await page.findByRole("navigation", { name: "Song activities" }));
    await expect(activities.getByRole("link", { name: "Study" })).toHaveAttribute("href", "/?study=a");
    await expect(activities.getByRole("link", { name: "Karaoke" })).toHaveAttribute("href", "/?sing=a");
    await expect(page.queryByRole("group", { name: "Post actions" })).toBeNull();
    await expect(page.queryByRole("form", { name: "Comment on this song" })).toBeNull();
    const options = page.getByRole("button", { name: "Post options" });
    await userEvent.click(options);
    const menu = within(canvasElement.ownerDocument.body);
    await expect(await menu.findByText("Publication receipt")).toBeVisible();
    await userEvent.keyboard("{Escape}");
  },
};

export const SignedIn: Story = {
  name: "Member engagement (planned)",
  play: async ({ canvasElement }) => {
    const main = within(canvasElement).getByRole("main");
    const form = within(main).getByRole("form", { name: "Comment on this song" });
    const field = within(form).getByRole("textbox", { name: "Add a comment" });
    const send = within(form).getByRole("button", { name: "Send comment" });
    await expect(field).toBeVisible();
    await expect(send).toBeDisabled();
    await userEvent.type(field, "  Play it again  ");
    await userEvent.click(send);
    await expect(MEMBER_COMPOSER.onSubmit).toHaveBeenCalledWith("Play it again");
    await expect(field).toHaveValue("");
    await expect(send).toBeDisabled();
  },
};

export const Visitor: Story = {
  name: "Visitor thread (planned)",
  args: {
    signedIn: false,
    comments: THREAD_COMMENTS,
    commentComposer: VISITOR_COMPOSER,
  },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(page.getByText("Same. The second verse.")).toBeVisible();
    await expect(page.queryByRole("textbox", { name: "Add a comment" })).toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Join to comment" }));
    await expect(VISITOR_COMPOSER.onJoin).toHaveBeenCalledOnce();
  },
};

export const EarnSheet: Story = {
  name: "Activity rewards (planned)",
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

export const AnonymousSongOnlyLongTitle: Story = {
  args: {
    signedIn: false,
    post: LONG_TITLE_ANONYMOUS_SONG_POST,
    ageLabel: undefined,
    voteCount: undefined,
    commentCount: undefined,
    giftCount: undefined,
    earnActivities: undefined,
    comments: undefined,
    commentComposer: undefined,
    activities: undefined,
  },
};

export const Loading: Story = {
  play: async ({ canvasElement }) => {
    const status = within(canvasElement).getByRole("status");
    await expect(within(status).getByRole("heading", { level: 1, name: "Loading song…" })).toBeVisible();
  },
  args: {
    loading: true,
    post: undefined,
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
    voteCount: undefined,
    commentCount: undefined,
    giftCount: undefined,
    comments: undefined,
    commentComposer: undefined,
  },
};
