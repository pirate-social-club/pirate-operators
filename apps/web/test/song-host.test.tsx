// On a phone a live host always starts at New post, so Live is one tap away. A song they
// had begun or sent is behind Song, wherever it had got to, and nothing that
// loads late may move them off New post. A computer has the kinds in a row above
// the form instead, and keeps them there over a sent song.

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { browser, mp3, service, tab, until } from "./support/song-post.tsx";

const width = (phone: boolean) =>
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: phone,
    media,
    addEventListener() {},
    removeEventListener() {},
  }));
const tabs: ReturnType<typeof tab>[] = [];
beforeEach(() => width(true));
afterEach(() => {
  vi.unstubAllGlobals();
  tabs.splice(0).forEach((open) => open.close());
  document.body.replaceChildren();
});
function setup() {
  const server = service(), store = browser();
  const open = () => {
    const next = tab(server, store, { liveHost: true });
    tabs.push(next);
    return next;
  };
  const shut = (which: ReturnType<typeof tab>) => {
    tabs.splice(tabs.indexOf(which), 1);
    which.close();
  };
  return { server, store, open, shut };
}
type Page = ReturnType<typeof tab>;

/** From New post, through the file Song asks for, to a filled form. */
async function begin(page: Page, title: string) {
  await until(() => page.picksFile(), "New post");
  page.choose("Choose a song file", mp3("master"));
  await until(() => page.title(), "the song form");
  page.type("song-track-title", title);
  page.type("song-lyrics", "Fixture lyrics");
}
async function attachStems(page: Page) {
  // The form is held while the saved copy is being looked for.
  await until(() => {
    for (const [label, name] of [["Upload instrumental", "instrumental"], ["Upload vocals", "vocals"]] as const)
      if (!page.text().includes(`${name}.mp3`) && page.host.querySelector(`input[aria-label="${label}"]`))
        page.choose(label, mp3(name));
    return page.text().includes("instrumental.mp3") && page.text().includes("vocals.mp3");
  }, "both stems");
}
/** New post, and the draft found: Song no longer asks for a file. */
async function newPostWithDraft(page: Page) {
  await until(() => page.button("Post a song") && !page.picksFile(), "New post with a draft");
  expect(page.newPost()).toBe(true);
  expect(page.title()).toBeUndefined();
}

describe("a live host with a draft", () => {
  test("not saved yet: New post, and Song goes straight back to it", async () => {
    const { open } = setup();
    const page = open();
    await begin(page, "Not saved yet");
    await page.reopen();
    await newPostWithDraft(page);
    expect(page.button("Live")).toBeDefined();

    page.press("Post a song");
    await until(() => page.title() === "Not saved yet", "the draft");
    expect(page.host.querySelector<HTMLTextAreaElement>("#song-lyrics")!.value).toBe("Fixture lyrics");
  });

  test("saved and not posted: New post after a reload, and Song opens it", async () => {
    const { server, open, shut } = setup();
    server.fail("vocals", 503);
    const first = open();
    await begin(first, "Saved only");
    await attachStems(first);
    await first.tap("Post");
    await until(() => first.alert().includes("Couldn’t upload your song."), "the failed upload");
    shut(first);

    const second = open();
    // The saved copy is read after New post is up, and leaves it there.
    await newPostWithDraft(second);
    second.press("Post a song");
    await until(() => second.title() === "Saved only", "the saved form");
    expect(second.button("Edit song")).toBeDefined();
  });

  test("unconfirmed: New post, and Song lands on Try again", async () => {
    const { server, open, shut } = setup();
    server.fail("seal", 503);
    const first = open();
    await begin(first, "Unconfirmed");
    await attachStems(first);
    await first.tap("Post");
    await until(() => first.button("Try again"), "the unconfirmed publish");
    await first.reopen();
    await newPostWithDraft(first);
    first.press("Post a song");
    await until(() => first.button("Try again"), "Try again");
    shut(first);

    const second = open();
    await newPostWithDraft(second);
    second.press("Post a song");
    await until(() => second.button("Try again"), "Try again after a reload");
  });

  test("sent: the status that arrives late stays behind Song", async () => {
    const { server, open, shut } = setup();
    const first = open();
    await begin(first, "Sent");
    await attachStems(first);
    await first.tap("Post");
    await until(() => first.posted(), "the posted song");
    shut(first);

    const release = server.hold("job");
    const second = open();
    await newPostWithDraft(second);
    const reads = server.requests.length;
    release();
    await until(() => server.requests.length >= reads && !second.posted(), "the status");
    await new Promise((resolve) => setTimeout(resolve, 100));
    await newPostWithDraft(second);
    expect(second.posted()).toBeNull();

    second.press("Post a song");
    await until(() => second.posted(), "the posted song");
    expect(server.publishes()).toBe(1);
  });

  test("a song's Status button opens that song, and the next visit starts at New post", async () => {
    const { server, open } = setup();
    const page = open();
    await begin(page, "Asked for");
    await attachStems(page);
    await page.tap("Post");
    await until(() => page.posted(), "the posted song");
    const id = server.uploads[0]!.submissionId;

    await page.status(id);
    await until(() => page.posted(), "the song asked for");
    expect(page.newPost()).toBe(false);

    await page.reopen();
    await newPostWithDraft(page);
    expect(page.posted()).toBeNull();
  });
});

test("on a computer a live host keeps Live over the form and over a sent song", async () => {
  width(false);
  const { server, open } = setup();
  const page = open();
  await until(() => page.button("Live"), "the kinds over the form");
  await page.fill("Sent from a computer");
  await page.tap("Post");
  await until(() => page.posted(), "the posted song");
  expect(page.button("Live")).toBeDefined();

  await page.reopen();
  await until(() => page.posted() && page.button("Live"), "the sent song under the kinds");
  expect(server.publishes()).toBe(1);
});
