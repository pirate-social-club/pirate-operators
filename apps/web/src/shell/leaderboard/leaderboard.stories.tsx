import { createSignal, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, within } from "storybook/test";
import { CommunityAppShell } from "../../live/app-shell.tsx";
import { CommunityPageShell } from "../reference/community-page-shell.tsx";
import { LeaderboardLink } from "./leaderboard-link.tsx";
import { LeaderboardPage } from "./leaderboard.tsx";
import type { Leaderboard } from "./projection.ts";

const community = { id: "harbor", name: "Harbor Collective", posts: [] };
// Presentation fixture only. The two 33-day streaks have different bests.
const ready = {
  kind: "ready",
  rows: [
    { rank: 1, handle: "deckhand.pirate", current: 41 },
    { rank: 2, handle: "tidewater-and-the-night-shift-singers.pirate", current: 33 },
    { rank: 3, handle: "lowtide.pirate", current: 33 },
    { rank: 4, handle: "saltline.pirate", current: 29 },
    { rank: 5, handle: "gull.pirate", current: 24 },
    { rank: 6, handle: "wavemaker-late-night-harbor-sessions.pirate", current: 20 },
    { rank: 7, handle: "paper.boats", current: 17 },
    { rank: 8, handle: "north.pier", current: 15 },
  ],
  viewer: {
    rank: 18, handle: "harbor.pirate", current: 8, best: 21, days: 34,
    week: [true, true, true, true, true, false, false],
  },
} satisfies Leaderboard;

const meta = {
  title: "Shell/Screens/Leaderboard",
  component: LeaderboardPage,
  tags: ["screen", "planned"],
  parameters: { layout: "fullscreen" },
  args: { title: community.name, board: ready, onBack: fn(), onRetry: fn(), onSignIn: fn() },
  decorators: [
    (Story, context) => (
      <CommunityAppShell
        name={community.name} communityId={community.id} view="song"
        walletPage={false} practiceOpen={false} ready busy={false} canSignIn
        signedIn={context.args.board?.kind !== "signed-out"}
        accountHandle="harbor.8s28" onSignIn={fn()}
      >
        <Story />
      </CommunityAppShell>
    ),
  ],
} satisfies Meta<typeof LeaderboardPage>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Ready: Story = {
  play: async ({ canvasElement }) => {
    const board = await within(canvasElement).findByRole("list", { name: "Leaderboard" });
    await document.fonts.ready;
    const rows = [...board.querySelectorAll("bdi"), within(canvasElement).getByText("You")];
    await expect(rows).toHaveLength(9);
    const columns = rows.map((row) => {
      const { left, right } = row.getBoundingClientRect();
      return [left, right];
    });
    for (const column of columns) await expect(column).toEqual(columns[0]);
    await expect(board.scrollWidth).toBeLessThanOrEqual(board.clientWidth);
  },
};

export const Song: Story = { args: { title: "Harbor Lights" } };
export const Loading: Story = { args: { board: { kind: "loading" } } };
export const Empty: Story = { args: { board: { kind: "ready", rows: [] } } };
export const SignedOut: Story = { args: { board: { kind: "signed-out" } } };
export const Unavailable: Story = { args: { board: { kind: "unavailable" } } };

export const FromAbout: Story = {
  render: () => {
    const [open, setOpen] = createSignal(false);
    return (
      <Show when={open()} fallback={
        <CommunityPageShell
          community={community}
          feed={() => ({ kind: "ready", posts: [] })}
          aboutLeaderboard={() => <LeaderboardLink onOpen={() => setOpen(true)} />}
        />
      }>
        <LeaderboardPage title={community.name} board={ready} onBack={() => setOpen(false)} />
      </Show>
    );
  },
};
