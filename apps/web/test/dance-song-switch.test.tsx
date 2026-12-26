import { render } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";
import type { PublicSongView } from "../src/api-contract.ts";
import { CommunityPages } from "../src/shell/community-pages.tsx";
import type { ShellDanceSongSwitch } from "../src/shell/interfaces.ts";

const postId = "0x" + "a".repeat(64);
const dispose: Array<() => void> = [];
afterEach(() => {
  dispose.splice(0).forEach((stop) => stop());
  document.body.replaceChildren();
});

const song = {
  manifest: {
    schema: "pirate.community-post/4",
    postId,
    authorId: "0x" + "b".repeat(64),
    title: "Harbor Lights",
    language: "en",
    rating: "general",
    publishedAt: 1_700_000_000_000,
    media: [],
  },
  audioUrl: `/api/public/posts/${postId}/audio`,
  postUrl: "/#song-" + postId,
  transactionHash: "0x" + "c".repeat(64),
} as unknown as PublicSongView;

async function songPage(
  state: ReturnType<ShellDanceSongSwitch["state"]>,
  controller: boolean,
) {
  const set = vi.fn(),
    root = document.createElement("div");
  document.body.append(root);
  dispose.push(
    render(
      () => (
        <CommunityPages
          view="song" hash={"#song-" + postId} name="Community" communityId="community"
          feed={{ posts: [song] } as never} settling={false} busy={false} error={false}
          study={false} karaoke={false} publisher={false} canSignIn rewards={false}
          offers={null} session={null}
          context={() => { throw new Error("unexpected feature"); }}
          integrations={{
            version: 1,
            danceNavigation: {
              available: () => state === "on",
              postHref: (id) => "/dance/" + id,
              open: vi.fn(),
            },
            danceSongSwitch: controller
              ? { state: () => state, pending: () => false, busy: () => false, status: () => null, set }
              : undefined,
          }}
          onSignIn={vi.fn()} onSignOut={vi.fn()} onRefresh={vi.fn()}
          onNavigate={vi.fn()} onLearningLink={vi.fn()}
        />
      ),
      root,
    ),
  );
  await vi.waitFor(() =>
    expect(root.querySelector('[data-public-post-state="content"]')).not.toBeNull(),
  );
  const named = (selector: string, name: RegExp) =>
    [...root.querySelectorAll<HTMLElement>(selector)].filter((node) =>
      name.test(node.textContent?.trim() ?? ""),
    );
  return {
    root,
    set,
    offersDance: () => named("a", /^Dance$/).length > 0,
    switches: () => named("button", /Dance (on|off)$/),
  };
}

test("a song offers Dance with no setup step, and visitors see no switch", async () => {
  const page = await songPage("on", false);
  expect(page.offersDance()).toBe(true);
  expect(page.switches()).toHaveLength(0);
});

test("the controller's switch asks for the opposite of what is shown", async () => {
  for (const [state, label, enabled] of [
    ["on", "Turn Dance off", false],
    ["off", "Turn Dance on", true],
  ] as const) {
    const page = await songPage(state, true);
    expect(page.offersDance()).toBe(state === "on");
    expect(page.switches().map((node) => node.textContent)).toEqual([label]);
    page.switches()[0]!.click();
    expect(page.set).toHaveBeenCalledExactlyOnceWith(postId, enabled);
  }
});

test("a song with unusable audio says so and offers no switch", async () => {
  const page = await songPage("unsupported", true);
  expect(page.offersDance()).toBe(false);
  expect(page.switches()).toHaveLength(0);
  expect(page.root.textContent).toContain("Dance can’t use this song’s audio.");
});
