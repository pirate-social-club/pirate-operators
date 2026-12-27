import { render } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";
import type { CommunitySessionView, PublicSongView } from "../src/api-contract.ts";
import { CommunityPages } from "../src/shell/community-pages.tsx";

const postId = "0x" + "a".repeat(64);
const author = "0x" + "b".repeat(64);
const dispose: Array<() => void> = [];
afterEach(() => {
  dispose.splice(0).forEach((stop) => stop());
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
});

const song = {
  manifest: {
    schema: "pirate.community-post/4",
    postId,
    authorId: author,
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

async function songPage(without: string[] | undefined, viewer: string | null, post = song, trivia = false) {
  const root = document.createElement("div");
  document.body.append(root);
  dispose.push(
    render(
      () => (
        <CommunityPages
          view="song" hash={"#song-" + postId} name="Community" communityId="community"
          feed={{ posts: [post] } as never} settling={false} busy={false} error={false}
          study karaoke trivia={trivia} songsWithoutKaraoke={without} publisher={false} canSignIn rewards={false}
          offers={null}
          session={viewer ? ({ authorId: viewer } as CommunitySessionView) : null}
          context={() => { throw new Error("unexpected feature"); }}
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
  return {
    root,
    links: () => [...root.querySelectorAll("a")].map((a) => a.textContent?.trim()),
  };
}
const notice = "Karaoke isn’t available for this song.";

test("a song that can be sung offers Karaoke and says nothing", async () => {
  const page = await songPage(undefined, author);
  expect(page.links()).toContain("Karaoke");
  expect(page.root.textContent).not.toContain(notice);
});

test("a song without Karaoke offers only Study, and only its author reads why", async () => {
  for (const viewer of [null, "0x" + "d".repeat(64), author]) {
    const page = await songPage([postId], viewer);
    expect(page.links()).toContain("Study");
    expect(page.links()).not.toContain("Karaoke");
    expect(page.root.textContent?.includes(notice)).toBe(viewer === author);
  }
});

test("the author reads it in Arabic, from right to left", async () => {
  history.replaceState(null, "", "/?lang=ar");
  const page = await songPage([postId], author);
  const words = page.root.querySelector('p[lang="ar"]');
  expect(words?.getAttribute("dir")).toBe("rtl");
  expect(words?.textContent).toContain("الكاريوكي غير متاح لهذه الأغنية.");
});

test("a song with an artist does not look for an unconfigured quiz", async () => {
  const read = vi.fn();
  vi.stubGlobal("fetch", read);
  try {
    await songPage(undefined, null, { ...song, artist: "Harbor Ensemble" });
    expect(read).not.toHaveBeenCalledWith(`/api/public/posts/${postId}/trivia`);
    expect(read.mock.calls.some(([url]) => String(url).endsWith("/trivia"))).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("even a configured song keeps questions and source links inside the private Study flow", async () => {
  const read = vi.fn();
  vi.stubGlobal("fetch", read);
  try {
    const { root } = await songPage(undefined, null, { ...song, artist: "Harbor Ensemble" }, true);
    expect(root.textContent).not.toMatch(/Next question|Play again|Correct answer|Trivia:/);
    expect(root.querySelector('a[href^="https://genius.com/"]')).toBeNull();
    expect(read.mock.calls.some(([url]) => String(url).endsWith("/trivia"))).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});
