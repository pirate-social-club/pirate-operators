import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, within } from "storybook/test";
import { inArabic } from "../../test/story-language.ts";
import { ShellCompositionPreview } from "../../test/shell-composition-inputs.tsx";

// Reuses the original community song feed story structure and
// extends it with loading, error, and long-title first-listen states over the
// real CommunityAppShell and CommunityPages components.
const meta = {
  id: "community-screens-home-feed",
  title: "Community/Screens/Community song feed",
  tags: ["screen"],
  component: ShellCompositionPreview,
  args: { scenario: "community-song" },
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "The community home route: the production shell around CommunityPages and the feed it renders from the community's posts.",
      },
    },
  },
} satisfies Meta<typeof ShellCompositionPreview>;

export default meta;
type Story = StoryObj<typeof meta>;

export const WithSongs: Story = {
  play: async ({ canvasElement }) => {
    const feed = within(canvasElement);
    const first = within((await feed.findAllByRole("article"))[0]!);
    await expect(first.getByRole("link", { name: "Fixture song a" })).toHaveAttribute("href", "/#song-a");
    await expect(first.getByText(/^User [A-Z0-9]{6}$/)).toBeVisible();
    await expect(first.queryByRole("group", { name: "Post actions" })).toBeNull();
  },
};
export const WithVideos: Story = {
  args: { scenario: "community-videos" },
  play: async ({ canvasElement }) => {
    const posts = await within(canvasElement).findAllByRole("article");
    await expect(posts.map((post) => post.getAttribute("data-community-post"))).toEqual(["video-1", "a", "video-5", "b", "c"]);
    await expect(within(posts[0]!).getByRole("button", { name: "Play Fixture song a" })).toBeVisible();
    await expect(within(posts[0]!).getByText(/^User [A-Z0-9]{6}$/)).toBeVisible();
  },
};
export const LongTitle: Story = { args: { scenario: "community-long-title" } };
export const Loading: Story = { args: { scenario: "community-loading" } };
export const InitialLoadUnavailable: Story = {
  args: { scenario: "community-initial-error" },
};
export const FeedUnavailable: Story = {
  args: { scenario: "community-error" },
};
/** No songs, and the videos are still being read. */
export const VideosWaiting: Story = {
  args: { scenario: "community-videos-waiting" },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(await page.findByText("Loading community posts…")).toBeInTheDocument();
    await expect(page.queryByText("No songs yet")).toBeNull();
  },
};
export const NoSongsYet: Story = { args: { scenario: "community-empty" } };
export const SignedInPublisher: Story = {
  args: { scenario: "community-publisher" },
};
/** The site's address under the name, and Share and Report on a song. A phone also has the way back. */
export const Visitor: Story = {
  args: { scenario: "community-visitor" },
  play: async ({ canvasElement, userEvent }) => {
    const page = within(canvasElement);
    const [song] = await page.findAllByRole("article");
    await expect(page.getByText("harbor.example")).toBeVisible();
    await expect(within(song!).getByText("The Fixtures")).toBeVisible();
    await expect(within(song!).getByText("2h")).toBeVisible();
    const back = page.queryByRole("button", { name: "Go back" });
    await expect(!!back).toBe(!matchMedia("(min-width: 48rem)").matches);
    await userEvent.click(within(song!).getByRole("button", { name: "Post options" }));
    const menu = within(await within(canvasElement.ownerDocument.body).findByRole("menu"));
    await expect(menu.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Share", "Report"]);
    await userEvent.keyboard("{Escape}");
  },
};
export const VisitorArabic: Story = {
  args: { scenario: "community-visitor" },
  beforeEach: inArabic,
  play: async ({ canvasElement, userEvent }) => {
    const [song] = await within(canvasElement).findAllByRole("article");
    await userEvent.click(within(song!).getByRole("button", { name: "Post options" }));
    const menu = within(await within(canvasElement.ownerDocument.body).findByRole("menu"));
    await expect(menu.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["مشاركة", "إبلاغ"]);
    await userEvent.keyboard("{Escape}");
  },
};
/** The link is there only while a bot is connected. Phones keep it under About. */
export const TelegramConnected: Story = {
  args: { scenario: "community-telegram" },
  play: async ({ canvasElement, userEvent }) => {
    const page = within(canvasElement);
    await page.findAllByRole("article");
    const about = page.queryByRole("tab", { name: "About" }) ?? page.queryByRole("button", { name: "About" });
    if (about) await userEvent.click(about);
    await expect(await page.findByRole("link", { name: "Open Practice on Telegram" })).toHaveAttribute(
      "href",
      "https://t.me/harborlightsbot",
    );
  },
};
/** The host's broadcast is still on: one way back to its controls. */
export const YourLivestream: Story = {
  args: { scenario: "community-live" },
};
