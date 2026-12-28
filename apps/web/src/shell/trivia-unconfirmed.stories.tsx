import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within, waitFor } from "storybook/test";
import { CommunityAppShell } from "../live/app-shell.tsx";
import { publicPlaybackAccess } from "./playback-access.ts";
import { SongPlaybackProvider } from "./player/playback-context.tsx";
import type { CommunityPost } from "./reference/community-model.ts";
import { songEarnActivities } from "../../test/shell-composition-inputs.tsx";
import { createDiscussion, PlannedSong, type PostComment } from "../../test/song-engagement.tsx";
import { harborArt, triviaStandIn, TriviaSong } from "../../test/trivia-unconfirmed.tsx";
import type { SongTriviaPort } from "./trivia-action.tsx";

const meta = {
  title: "Community/Flows/Check trivia", tags: ["flow"], parameters: { layout: "fullscreen" },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

// The owner's windows use the same illustrative backdrop as the drawings.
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

const later = () => new Promise(resolve => window.setTimeout(resolve, 1100));

function Example(props: { kind: "request" | "result" }) {
  const server = triviaStandIn(props.kind === "result" ? { state: "uncertain", linked: true } : { linked: true });
  // The first reply is lost. In the first story no later read gets through either.
  let sent = props.kind === "result", first = true;
  const port: SongTriviaPort = {
    async read(postId, request) {
      if (first) { first = false; return server.port.read(postId, request); }
      await later();
      if (props.kind === "request" && sent) throw Error("Offline");
      server.finish("lost");
      return server.port.read(postId, request);
    },
    async generate() { sent = true; throw Error("Offline"); },
  };
  const target = { port, postId: post.id };
  const thread = createDiscussion(comments);
  const activities = songEarnActivities("harbor-lights").map(item => ({ ...item, onClick: run }));
  return <SongPlaybackProvider scopeKey="story:check-trivia">
    <CommunityAppShell name="Harbor Collective" communityId="harbor-collective" view="song" walletPage={false}
      practiceOpen={false} signedIn ready busy={false} canSignIn accountHandle="harbor.8s28" onSignIn={run}>
      <TriviaSong target={target} page={menu =>
        <PlannedSong thread={thread} communityName="Harbor Collective" post={post} ageLabel="2h" earnActivities={activities}
          menuActions={menu()} onBack={run} onOpenCommunity={run} />} />
    </CommunityAppShell>
  </SongPlaybackProvider>;
}

async function exercise(canvasElement: HTMLElement, title: string, explanation: string, result = false) {
  const page = within(canvasElement.ownerDocument.body);
  const choose = async (name: string) => {
    await userEvent.click(await page.findByRole("button", { name: "Post options" }));
    await userEvent.click(await page.findByRole("menuitem", { name }));
  };
  await expect(page.queryByRole("dialog")).toBeNull();
  if (!result) {
    await choose("Refresh trivia");
    const dismiss = await page.findByRole("button", { name: "Dismiss trivia message" });
    await expect(page.getByText(title)).toBeVisible();
    if (window.matchMedia("(max-width: 767px)").matches) {
      const field = page.getByRole("textbox", { name: "Add a comment" });
      await expect(dismiss.parentElement!.getBoundingClientRect().bottom).toBeLessThan(field.getBoundingClientRect().top);
    }
    await userEvent.click(dismiss);
    await expect(page.queryByText(title)).toBeNull();
  }
  const open = async () => {
    await choose("Check trivia");
    const panel = await page.findByRole("dialog");
    const dialog = within(panel);
    await expect(dialog.getByText(title)).toBeVisible();
    await expect(dialog.getByText(explanation)).toBeVisible();
    await expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
    await expect(panel.getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth);
    await expect(panel.getBoundingClientRect().left).toBeGreaterThanOrEqual(0);
    return dialog;
  };
  const dialog = await open();
  const button = dialog.getByRole("button", { name: "Check status" });
  await userEvent.click(button);
  await expect(button).toBeDisabled();
  await expect(button.querySelector("svg.animate-spin")).toBeTruthy();
  if (result) {
    const link = await page.findByRole("link", { name: "See usage on OpenRouter" }, { timeout: 5000 });
    await expect(link).toHaveAttribute("href", "https://openrouter.ai/activity");
    await expect(page.getByText("No new questions added")).toBeVisible();
    await expect(page.getByText("No answer from OpenRouter was saved. Credit may have been used.")).toBeVisible();
    await expect(page.queryByRole("button", { name: "Check status" })).toBeNull();
  } else {
    await waitFor(() => expect(button).toBeEnabled(), { timeout: 5000 });
    await expect(dialog.queryByRole("link")).toBeNull();
    await userEvent.click(dialog.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(page.queryByRole("dialog")).toBeNull());
    await open();
  }
  await waitFor(() => expect(page.getByRole("dialog").contains(canvasElement.ownerDocument.activeElement)).toBe(true));
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(page.queryByRole("dialog")).toBeNull());
}

export const Request: Story = {
  render: () => <Example kind="request" />,
  play: ({ canvasElement }) => exercise(canvasElement, "Trivia may not have started", "No confirmation yet. Checking won’t send it again."),
};
export const Result: Story = {
  render: () => <Example kind="result" />,
  play: ({ canvasElement }) => exercise(canvasElement, "Trivia may not have finished", "The result wasn’t confirmed. Credit may have been used.", true),
};
