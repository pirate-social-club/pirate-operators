// The community list in a real browser while its feed changes: focus and
// playback on a card that moves, and a withdrawn song in an older page.
import { expect, test, type Page } from "@playwright/test";
import { catalogAuthorId, communityId, origin, serveCommunity } from "./community-fixture.ts";

const HEAD = 4, PAGE = 3;
const postId = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const title = (n: number) => `Song number ${n}`;
const hash = (n: number) => `#song-${postId(n)}`;

/** Silent 8 kHz mono, long enough to outlast every step below. */
function silence(seconds: number) {
  const size = seconds * 16_000, wav = Buffer.alloc(44 + size);
  wav.write("RIFF", 0); wav.writeUInt32LE(36 + size, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8_000, 24); wav.writeUInt32LE(16_000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write("data", 36); wav.writeUInt32LE(size, 40);
  return wav;
}

/** A community whose songs, newest first, come as a head and older pages. */
async function serveSongs(page: Page, songs: number[]) {
  await page.clock.install();
  await serveCommunity(page, false, false, false, "strict-origin", { songs: true, membership: false });
  const state = {
    songs, revised: new Set<number>(), feeds: 0, audio: 0, pages: [] as string[],
    /** Older pages are read now and delivered once this is kept. */
    held: Promise.resolve(),
  };
  const view = (n: number) => ({
    manifest: {
      schema: "pirate.community-post/3", postId: postId(n), authorId: catalogAuthorId,
      title: title(n), language: "en", rating: "general",
    },
    audioUrl: `/api/public/posts/${postId(n)}/audio`, postUrl: `/${hash(n)}`,
    transactionHash: postId(state.revised.has(n) ? 1000 + n : 500 + n),
  });
  const feed = () => ({
    schema: "pirate.community-feed/1", communityId, name: "Fixture community",
    posts: state.songs.slice(0, HEAD).map(view),
    ...(state.songs.length > HEAD ? { older: postId(state.songs[HEAD - 1]!) } : {}),
  });
  const audio = silence(120);
  await page.route(`${origin}/api/public/community`, route => route.fulfill({ json: feed() }));
  await page.route(`${origin}/api/feed`, route => {
    state.feeds++;
    return route.fulfill({ json: feed() });
  });
  await page.route(`${origin}/api/public/songs?*`, async route => {
    const after = new URL(route.request().url()).searchParams.get("after")!;
    state.pages.push(after);
    const from = state.songs.findIndex(n => postId(n) === after) + 1;
    const found = state.songs.slice(from, from + PAGE);
    const json = {
      schema: "pirate.community-songs/1", communityId, posts: found.map(view),
      next: from + PAGE < state.songs.length ? postId(found.at(-1)!) : null,
    };
    await state.held;
    await route.fulfill({ json });
  });
  await page.route(/\/api\/public\/posts\/0x[0-9a-f]{64}$/, route => {
    const found = state.songs.find(n => route.request().url().endsWith(postId(n)));
    return found === undefined
      ? route.fulfill({ status: 404, json: { error: "public_song_not_found" } })
      : route.fulfill({ json: view(found) });
  });
  // No discussion service here. The open song keeps its player.
  await page.route(/\/api\/public\/posts\/0x[0-9a-f]{64}\/engagement/, route =>
    route.fulfill({ status: 404, json: { error: "not_found" } }));
  await page.route(/\/api\/public\/posts\/0x[0-9a-f]{64}\/audio$/, route => {
    state.audio++;
    return route.fulfill({ contentType: "audio/wav", body: audio });
  });
  return state;
}

const listed = (page: Page) => page.locator("[data-community-post]").evaluateAll(cards =>
  cards.map(card => Number(BigInt(card.getAttribute("data-community-post")!))));
const card = (page: Page, n: number) => page.locator(`[data-community-post="${postId(n)}"]`);
const songLink = (page: Page, n: number) => card(page, n).getByRole("link", { name: title(n), exact: true });
/** The list is read again once it is 15 seconds old. */
async function poll(page: Page, state: { feeds: number }) {
  const before = state.feeds;
  await page.clock.runFor(16_000);
  await expect.poll(() => state.feeds).toBeGreaterThan(before);
}
async function readToEnd(page: Page, songs: number[]) {
  await expect(async () => {
    await page.locator("[data-community-post]").last().scrollIntoViewIfNeeded();
    expect(await listed(page)).toEqual(songs);
  }).toPass();
}

for (const [screen, viewport] of Object.entries({
  phone: { width: 390, height: 844 }, desktop: { width: 1280, height: 900 },
})) {
  test.describe(screen, () => {
    test.use({ viewport });

    test("a song plays on and its title keeps focus while the feed moves it", async ({ page }) => {
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      const state = await serveSongs(page, [10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
      await page.goto(`${origin}/#/community`);
      await readToEnd(page, [10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);

      await card(page, 8).getByRole("button", { name: `Play ${title(8)}`, exact: true }).click();
      const audio = page.getByLabel(`Audio for ${title(8)}`, { exact: true });
      const at = () => audio.evaluate((el: HTMLAudioElement) => el.paused ? -1 : el.currentTime);
      await expect.poll(at).toBeGreaterThan(0.1);
      await songLink(page, 8).focus();
      const link = await songLink(page, 8).elementHandle(), player = await audio.elementHandle();
      const started = await at(), reads = state.audio;
      // Any stop counts, also one that the page repairs by itself.
      await audio.evaluate((el: HTMLAudioElement) => {
        el.addEventListener("pause", () => { el.dataset.stopped = "true"; });
      });

      // 11 is new and a revision brings 7 forward, so 8 leaves the head.
      state.revised.add(7);
      state.songs = [11, 7, 10, 9, 8, 6, 5, 4, 3, 2, 1];
      await poll(page, state);
      await expect.poll(() => listed(page)).toEqual(state.songs);

      await expect(songLink(page, 8)).toBeFocused();
      expect(await songLink(page, 8).evaluate((el, before) => el === before, link)).toBe(true);
      expect(await audio.evaluate((el, before) => el === before, player)).toBe(true);
      await expect.poll(at).toBeGreaterThan(started + 0.2);
      await expect(audio).not.toHaveAttribute("data-stopped");
      await expect(card(page, 8).getByRole("button", { name: `Pause ${title(8)}`, exact: true })).toBeVisible();
      expect(state.audio).toBe(reads);

      // The focused title still works from the keyboard, and the song goes on.
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(`${origin}/${hash(8)}`);
      const opened = await at();
      await expect.poll(at).toBeGreaterThan(opened);
      expect(errors).toEqual([]);
    });

    test("a withdrawn song stays gone when an earlier page still brings it", async ({ page }) => {
      const state = await serveSongs(page, [10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
      let release!: () => void;
      state.held = new Promise(resolve => { release = resolve; });
      await page.goto(`${origin}/#/community`);
      await expect(card(page, 7)).toBeAttached();
      await card(page, 7).scrollIntoViewIfNeeded();
      await expect.poll(() => state.pages).toEqual([postId(7)]);

      // That page was read with 5 in it. Then 5 is withdrawn and its link says so.
      state.songs = state.songs.filter(n => n !== 5);
      await page.evaluate(next => { location.hash = next; }, hash(5));
      const gone = page.getByText("This post is gone", { exact: true });
      await expect(gone).toBeVisible();
      const late = page.waitForResponse(response => response.url().includes("/api/public/songs?"));
      release();
      await (await late).finished();
      await expect(gone).toBeVisible();

      await page.evaluate(() => { location.hash = "#/community"; });
      await expect(card(page, 6)).toBeAttached();
      expect(await listed(page)).not.toContain(5);
      await readToEnd(page, [10, 9, 8, 7, 6, 4, 3, 2, 1]);
      // Later feeds and page refreshes leave it out as well.
      state.songs = [11, ...state.songs];
      await poll(page, state);
      await expect.poll(() => listed(page)).toEqual([11, 10, 9, 8, 7, 6, 4, 3, 2, 1]);
      await poll(page, state);
      expect(await listed(page)).toEqual([11, 10, 9, 8, 7, 6, 4, 3, 2, 1]);
    });
  });
}
