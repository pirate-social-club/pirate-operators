import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within, waitFor } from "storybook/test";
import { CommunityAppShell } from "../live/app-shell.tsx";
import { publicPlaybackAccess } from "./playback-access.ts";
import { SongPlaybackProvider } from "./player/playback-context.tsx";
import type { CommunityPost } from "./reference/community-model.ts";
import { songEarnActivities } from "../../test/shell-composition-inputs.tsx";
import { createDiscussion, PlannedSong, type PostComment } from "../../test/song-engagement.tsx";
import { harborArt, UnconfirmedSong, type PendingCheck } from "../../test/trivia-unconfirmed.tsx";

const meta = {
  title: "Community/Flows/Check trivia", tags: ["flow"], parameters: { layout: "fullscreen" },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

// The proposed owner windows use the same illustrative backdrop as the drawings.
const post: CommunityPost = {
  id: "harbor-lights-post", kind: "song", authorHandle: "wavemaker", authorPersonaId: "wavemaker",
  title: "Harbor Lights", mediaTitle: "Harbor Lights", mediaArtist: "The Tidewater", mediaSrc: harborArt,
  body: "Late-night loop, take two.", readPlayback: async () => publicPlaybackAccess("/storybook/silence.wav"),
};
const comments: readonly PostComment[] = [
  { id: "c1", authorHandle: "nightowl.8s28", authorPersonaId: "nightowl.8s28", ageLabel: "12m", body: "Low Tide on the night bus.", voteCount: 1 },
  { id: "c2", authorHandle: "wavemaker", authorPersonaId: "wavemaker", ageLabel: "1h", body: "Harbor Lights, every morning this week.", voteCount: 6,
    replies: [{ id: "r1", authorHandle: "harbor.8s28", authorPersonaId: "harbor.8s28", ageLabel: "40m", body: "Same. The second verse.", voteCount: 2 }] },
];
const run = () => {};

function Example(props: { kind: PendingCheck["kind"] }) {
  const owner: PendingCheck = {
    post: post.id, viewer: "controller", revision: "1".repeat(64), request: "2".repeat(32),
    kind: props.kind, notify: true, uncertain: props.kind === "result",
    async read(_, command) {
      await new Promise(resolve => window.setTimeout(resolve, 1100));
      return { status: 200, ...command, state: props.kind === "result" ? "uncertain" : "prepared" };
    },
  };
  const thread = createDiscussion(comments);
  const activities = songEarnActivities("harbor-lights").map(item => ({ ...item, onClick: run }));
  return <SongPlaybackProvider scopeKey="story:check-trivia">
    <CommunityAppShell name="Harbor Collective" communityId="harbor-collective" view="song" walletPage={false}
      practiceOpen={false} signedIn ready busy={false} canSignIn accountHandle="harbor.8s28" onSignIn={run}>
      <UnconfirmedSong owner={owner} page={menu =>
        <PlannedSong thread={thread} communityName="Harbor Collective" post={post} ageLabel="2h" earnActivities={activities}
          menuActions={menu()} onBack={run} onOpenCommunity={run} />} />
    </CommunityAppShell>
  </SongPlaybackProvider>;
}

async function exercise(canvasElement: HTMLElement, title: string, explanation: string) {
    const page = within(canvasElement.ownerDocument.body);
    await expect(page.queryByRole("dialog")).toBeNull();
    const dismiss = await page.findByRole("button", { name: "Dismiss trivia message" });
    await expect(page.getByText(title)).toBeVisible();
    if (window.matchMedia("(max-width: 767px)").matches) {
      const field = page.getByRole("textbox", { name: "Add a comment" });
      await expect(dismiss.parentElement!.getBoundingClientRect().bottom).toBeLessThan(field.getBoundingClientRect().top);
    }
    await userEvent.click(dismiss);
    await expect(page.queryByText(title)).toBeNull();
    const open = async () => {
      await userEvent.click(await page.findByRole("button", { name: "Post options" }));
      await expect(page.queryByRole("menuitem", { name: /Add trivia|Refresh trivia|Generating trivia/ })).toBeNull();
      await userEvent.click(await page.findByRole("menuitem", { name: "Check trivia" }));
      const dialog = within(await page.findByRole("dialog"));
      await expect(dialog.getByText(title)).toBeVisible();
      await expect(dialog.getByText(explanation)).toBeVisible();
      return dialog;
    };
    const dialog = await open();
    const button = dialog.getByRole("button", { name: "Check again" });
    await userEvent.click(button);
    await expect(button).toBeDisabled();
    await expect(button.querySelector("svg.animate-spin")).toBeTruthy();
    await waitFor(() => expect(button).toBeEnabled(), { timeout: 5000 });
    await userEvent.click(dialog.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(page.queryByRole("dialog")).toBeNull());
    await open();
    await waitFor(() => expect(page.getByRole("dialog").contains(canvasElement.ownerDocument.activeElement)).toBe(true));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(page.queryByRole("dialog")).toBeNull());
}

export const Request: Story = {
  render: () => <Example kind="request" />,
  play: ({ canvasElement }) => exercise(canvasElement, "Request not confirmed", "We don’t know yet if it went through."),
};
export const Result: Story = {
  render: () => <Example kind="result" />,
  play: ({ canvasElement }) => exercise(canvasElement, "Result not confirmed", "This may have used OpenRouter credit."),
};
