import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { createSignal } from "solid-js";
import { expect, fn, userEvent, within } from "storybook/test";
import { inArabic } from "../../test/story-language.ts";
import { CommunityAppShell } from "../live/app-shell.tsx";
import { LiveTitle, liveTitleCatalog } from "./live-title.tsx";
import { PostKindsContext, type PostKind } from "./post-page.tsx";
import { createPhoneLayout } from "./reference/src/features/shell/composing-surface.tsx";

const choose = fn();

function TitlePage(props: { kinds?: readonly PostKind[]; next?: "toCamera" | "toPayment" }) {
  const phone = createPhoneLayout();
  const [title, setTitle] = createSignal("");
  return (
    <CommunityAppShell
      name="Harbor Collective" communityId="harbor" view="publish" walletPage={false} practiceOpen={false}
      signedIn ready busy={false} canSignIn accountHandle="harbor.8s28" composing onSignIn={fn()}
    >
      <PostKindsContext value={{ available: () => props.kinds ?? [], choose, overStatus: () => false }}>
        <main aria-label="Create a post" class="mx-auto max-w-[1032px] md:p-8">
          <LiveTitle
            next={props.next ?? "toPayment"} onClose={fn()} onContinue={fn()} onTitle={setTitle}
            phone={phone()} title={title()}
          />
        </main>
      </PostKindsContext>
    </CommunityAppShell>
  );
}

const meta = {
  title: "Live/Screens/Live title",
  tags: ["screen"],
  component: TitlePage,
  args: { kinds: ["text", "song", "video", "live"] },
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "The first page of going live, matching Paper Flows/Posts/PostPage: on a computer the New post page with Live chosen in the row of kinds, on a phone a screen of its own. The row lists only what this host can post.",
      },
    },
  },
} satisfies Meta<typeof TitlePage>;

export default meta;
type Story = StoryObj<typeof meta>;

export const EveryKind: Story = {
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    const field = await page.findByLabelText("Live title");
    if (matchMedia("(min-width: 48rem)").matches) {
      await expect(page.getByRole("heading", { level: 1, name: "New post" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Live" })).toHaveAttribute("aria-pressed", "true");
      await userEvent.click(page.getByRole("button", { name: "Post a song" }));
      await expect(choose).toHaveBeenLastCalledWith("song");
    } else await expect(page.queryByRole("group", { name: "Kind of post" })).toBeNull();
    await expect(page.getByRole("button", { name: "Continue to payment" })).toBeDisabled();
    await userEvent.type(field, "Saturday studio session");
    await expect(page.getByRole("button", { name: "Continue to payment" })).toBeEnabled();
  },
};

/** A community that takes no text posts, and a live that costs nothing. */
export const SongVideoAndLive: Story = { args: { kinds: ["song", "video", "live"], next: "toCamera" } };

/** This host can post nothing else, so there is no row. */
export const LiveOnly: Story = {
  args: { kinds: [] },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await page.findByLabelText("Live title");
    await expect(page.queryByRole("group", { name: "Kind of post" })).toBeNull();
  },
};

export const Arabic: Story = {
  beforeEach: inArabic,
  play: async ({ canvasElement }) => {
    const words = liveTitleCatalog("ar"), page = within(canvasElement);
    await userEvent.type(await page.findByLabelText(words.label), "ليلة الموسيقى");
    await expect(page.getByRole("button", { name: words.toPayment })).toBeEnabled();
    if (matchMedia("(min-width: 48rem)").matches)
      await expect(page.getByRole("button", { name: "نشر أغنية" })).toBeVisible();
  },
};
