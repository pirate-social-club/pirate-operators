// One Post uploads and publishes. What must never happen, in each way it can go
// wrong: a second upload of the same song, a second job, a publish after Stop,
// or a publish from a form whose saved copy another tab has finished with.

import { flush } from "solid-js";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { CommunitySongDraft, UploadLeaseWait } from "../src/media/community-song-controller.ts";
import { browser, hostContext, mp3, service, tab, until } from "./support/song-post.tsx";

/** The saved copy is the open form's own, with nothing sent under it. */
const edited = (store: ReturnType<typeof browser>) =>
  (store.saved() as CommunitySongDraft | null)?.editing === true;

const tabs: ReturnType<typeof tab>[] = [];
afterEach(() => {
  tabs.splice(0).forEach((open) => open.close());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const onPhone = () =>
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: true,
    media,
    addEventListener() {},
    removeEventListener() {},
  }));
function setup(options: { uploadWait?: UploadLeaseWait } = {}) {
  const server = service(), store = browser();
  const open = () => {
    const next = tab(server, store, { uploadWait: options.uploadWait });
    tabs.push(next);
    return next;
  };
  const shut = (which: ReturnType<typeof tab>) => {
    tabs.splice(tabs.indexOf(which), 1);
    which.close();
  };
  return { server, store, open, shut };
}

describe("two songs begun before either tab saves", () => {
  for (const difference of ["whole form", "before seal", "job read unavailable", "lyrics", "artist", "cover", "vocals"]) {
    test(`Post keeps this tab's edits and leaves the other song alone: ${difference}`, async () => {
      const { server, store, open } = setup();
      const first = open(), second = open();
      await first.fill();
      await second.fill();
      const whole = difference === "whole form";
      if (whole) {
        second.press("Remove audio");
        second.choose("Upload audio", mp3("alternate"));
        await until(() => second.text().includes("alternate.mp3"), "the other recording");
        second.press("Remove instrumental");
        second.choose("Upload instrumental", mp3("backing"));
        second.type("song-track-title", "Second song");
      }
      if (whole || difference === "vocals") {
        second.press("Remove vocals");
        second.choose("Upload vocals", mp3("voice"));
      }
      if (whole || difference === "cover") {
        drawsPictures();
        second.choose("Upload cover art", picture());
        await until(() => second.button("Replace cover art"), "the chosen cover");
      }
      if (whole || difference === "artist") second.type("song-artist", "Fixture band");
      const lyrics = ["artist", "cover", "vocals"].includes(difference) ? "Fixture lyrics" : "Another verse";
      second.type("song-lyrics", lyrics);

      const unfinished = difference === "before seal";
      if (unfinished) server.fail("vocals", 503);
      if (whole) server.state.phase = "published";
      await first.tap("Post");
      await until(() => unfinished ? first.alert() : whole
        ? first.host.querySelector('a[href^="/#song-"]') : first.posted(), "the first result");
      const saved = store.saved() as CommunitySongDraft;
      expect(saved.jobId).toBe(unfinished ? undefined : server.uploads[0]!.jobId);
      if (difference === "job read unavailable") server.fail("job", 503);
      const requests = server.requests.length;
      await second.tap("Post");
      await until(() => second.alert() || second.posted(), "the second result");

      expect(second.posted()).toBeNull();
      expect(second.title()).toBe(whole ? "Second song" : "Fixture song");
      expect(second.host.querySelector<HTMLTextAreaElement>("#song-lyrics")?.value).toBe(lyrics);
      expect(second.host.querySelector<HTMLInputElement>("#song-artist")?.value)
        .toBe(whole || difference === "artist" ? "Fixture band" : "");
      expect(second.text()).toContain(whole ? "alternate.mp3" : "master.mp3");
      expect(second.text()).toContain(whole ? "backing.mp3" : "instrumental.mp3");
      expect(second.text()).toContain(whole || difference === "vocals" ? "voice.mp3" : "vocals.mp3");
      if (whole || difference === "cover") expect(second.button("Replace cover art")).toBeDefined();
      expect(second.alert()).toMatch(/another tab/i);
      expect(second.alert()).toMatch(/finish.*post/i);
      expect(second.button("Post")?.disabled).toBe(false);
      expect(second.button("Edit song")).toBeUndefined();
      expect(store.saved()).toBe(saved);
      expect(server.requests.slice(requests)).toEqual([]);
      expect(server.jobs()).toBe(unfinished ? 0 : 1);
      expect(server.uploads).toHaveLength(1);

      if (whole) {
        await second.reopen();
        await until(() => second.button("Post")?.disabled === false, "the still editable song");
        expect(second.title()).toBe("Second song");
        await first.reopen();
        await until(() => !store.saved(), "the first tab to leave its posted song");
        // Stop at reservation to inspect what the second form actually submitted.
        server.fail("reserve", 503);
        await second.tap("Post");
        await until(() => second.alert() && store.saved(), "the second song saved for retry");
        const next = store.saved() as CommunitySongDraft;
        expect(next.requestId).not.toBe(saved.requestId);
        expect(next.body).toMatchObject({ title: "Second song", lyrics });
        expect(next.artist?.name).toBe("Fixture band");
        expect(next.cover?.file?.name).toBe("art.jpg");
        expect([next.files.audio.name, next.files.instrumental.name, next.files.vocals.name])
          .toEqual(["alternate.mp3", "backing.mp3", "voice.mp3"]);
      }
    });
  }

  test("an identical open form finishes an interrupted upload on its first Post", async () => {
    const { server, store, open, shut } = setup();
    const first = open(), second = open();
    await first.fill();
    await second.fill();
    server.fail("vocals", 503);
    await first.tap("Post");
    await until(() => first.alert());
    const paused = store.saved() as CommunitySongDraft;
    expect([server.uploads.length, server.publishes(), server.jobs()]).toEqual([1, 0, 0]);
    shut(first);
    await second.tap("Post");
    await until(() => second.posted() || second.alert());
    expect(second.alert()).toBe("");
    expect(second.posted()).toBeTruthy();
    expect(store.saved()).toMatchObject({ requestId: paused.requestId, submissionId: paused.submissionId });
    expect(server.keys).toEqual([paused.requestId]);
    expect([server.sent("audio"), server.sent("instrumental"), server.sent("vocals")]).toEqual([1, 1, 2]);
    expect([server.uploads.length, server.publishes(), server.jobs()]).toEqual([1, 1, 1]);
  });

  test("a restore waiting for the upload lock keeps the new form's files and words", async () => {
    const { server, store, open } = setup();
    const first = open();
    await first.fill("Uploading");
    const release = server.hold("instrumental");
    server.fail("vocals", 503);
    await first.tap("Post");
    await until(() => server.sent("instrumental") === 1);
    const second = open();
    await until(() => second.title() !== undefined);
    second.choose("Upload audio", mp3("new recording"));
    await until(() => second.title() === "new recording");
    second.type("song-track-title", "Still typing");
    second.type("song-lyrics", "Words typed while waiting");
    expect(second.button("Cancel")?.disabled).toBe(true);
    release();
    await until(() => first.alert() && second.button("Cancel")?.disabled === false, "the queued restore");
    expect(second.title()).toBe("Still typing");
    expect(second.host.querySelector<HTMLTextAreaElement>("#song-lyrics")?.value).toBe("Words typed while waiting");
    expect(second.text()).toContain("new recording.mp3");
    expect(second.button("Edit song")).toBeUndefined();
    second.choose("Upload instrumental", mp3("instrumental"));
    second.choose("Upload vocals", mp3("vocals"));
    await until(() => second.button("Post")?.disabled === false);
    expect(store.saved()).toMatchObject({ body: { title: "Uploading" } });
    expect([server.uploads.length, server.publishes(), server.jobs()]).toEqual([1, 0, 0]);
  });

  test("identical independent forms follow one job even when its read fails", async () => {
    const { server, open } = setup();
    const first = open(), second = open();
    await first.fill();
    await second.fill();
    await first.tap("Post");
    await until(() => first.posted(), "the first job");
    server.fail("job", 503);
    await second.tap("Post");
    await until(() => second.text().includes("Posting your song"), "the same job");
    expect(second.alert()).toBe("");
    expect(server.uploads).toHaveLength(1);
    expect(server.publishes()).toBe(1);
    expect(server.jobs()).toBe(1);
  });
});

describe("one Post", () => {
  test("uploads the three files and publishes once", async () => {
    const { server, open } = setup();
    const page = open();
    await page.fill();
    await page.tap("Post");
    await until(() => page.posted(), "the posted song");
    expect(server.publishes()).toBe(1);
    expect(server.uploads).toHaveLength(1);
    expect([server.sent("audio"), server.sent("instrumental"), server.sent("vocals")]).toEqual([1, 1, 1]);
  });

  test("sends nothing when the browser cannot save the song", async () => {
    const { server, store, open } = setup();
    const page = open();
    await page.fill();
    store.faults.refuseWrites = true;
    await page.tap("Post");
    await until(() => page.alert(), "the refusal");
    expect(server.writes()).toBe(0);
    expect(server.publishes()).toBe(0);
  });

  test("gets the same upload back when the reply to the first request is lost", async () => {
    const { server, open } = setup();
    const page = open();
    await page.fill();
    server.fail("reserve", "lose");
    await page.tap("Post");
    await until(() => page.alert(), "the failure");
    expect(server.publishes()).toBe(0);
    await page.tap("Try again");
    await until(() => page.posted(), "the posted song");
    expect(server.uploads).toHaveLength(1);
    expect(server.publishes()).toBe(1);
  });

  test("gets the same upload back when the tab is closed at the first request", async () => {
    const { server, open, shut } = setup();
    const first = open();
    await first.fill("Closed early");
    server.fail("reserve", "lose");
    await first.tap("Post");
    await until(() => first.alert(), "the failure");
    shut(first);
    const second = open();
    await until(() => second.title() === "Closed early", "the saved form");
    await second.tap("Post");
    await until(() => second.posted(), "the posted song");
    expect(server.uploads).toHaveLength(1);
    expect(server.publishes()).toBe(1);
  });

  test("waits out a file claimed by a dropped upload, and does not resend the files already in", async () => {
    const { server, open } = setup();
    const page = open();
    await page.fill();
    server.fail("vocals", "drop");
    await page.tap("Post");
    await until(() => page.alert(), "the failure");
    await page.tap("Try again");
    await until(() => server.sent("vocals") === 2 && page.button("Try again")?.disabled === false, "the refusal");
    expect(server.publishes()).toBe(0);
    server.expireLeases();
    await page.tap("Try again");
    await until(() => page.posted(), "the posted song");
    expect([server.sent("audio"), server.sent("instrumental"), server.sent("vocals")]).toEqual([1, 1, 3]);
    expect(server.publishes()).toBe(1);
  });

  test("publishes without resending when the tab closed after the upload and before publishing", async () => {
    const { server, open, shut } = setup();
    const first = open();
    await first.fill("Uploaded only");
    const release = server.hold("vocals");
    await first.tap("Post");
    await until(() => server.sent("vocals") === 1, "the last file");
    shut(first);
    release();
    const second = open();
    await until(() => second.title() === "Uploaded only", "the saved form");
    expect(server.publishes()).toBe(0);
    await second.tap("Post");
    await until(() => second.posted(), "the posted song");
    expect(server.publishes()).toBe(1);
    expect([server.sent("audio"), server.sent("instrumental"), server.sent("vocals")]).toEqual([1, 1, 1]);
  });

  test("finds the job after a lost publish reply, without publishing again", async () => {
    const { server, open, shut } = setup();
    const first = open();
    await first.fill();
    server.fail("seal", "lose");
    await first.tap("Post");
    await until(() => first.alert(), "the failure");
    shut(first);
    const second = open();
    await until(() => second.posted(), "the job found on reopening");
    expect(server.publishes()).toBe(1);
    expect(server.jobs()).toBe(1);
  });

  test("Try again after a lost reply sends the same song, and cannot post it twice", async () => {
    const { server, open } = setup();
    const page = open();
    await page.fill();
    server.fail("seal", "lose");
    await page.tap("Post");
    await until(() => page.alert(), "the failure");
    // The community's list does not show the job yet.
    server.state.hideJob = true;
    await page.tap("Try again");
    await until(() => page.posted(), "the posted song");
    // The request went out twice: one upload under one key, and one job.
    expect(server.publishes()).toBe(2);
    expect(server.jobs()).toBe(1);
    expect(server.uploads).toHaveLength(1);
    expect(new Set(server.keys).size).toBe(1);
    expect([server.sent("audio"), server.sent("instrumental"), server.sent("vocals")]).toEqual([1, 1, 1]);
  });

  test("leaves a taken job that nothing has started yet alone", async () => {
    const { server, open, shut } = setup();
    const first = open();
    await first.fill();
    await first.tap("Post");
    await until(() => first.posted(), "the posted song");
    shut(first);
    const second = open();
    await until(() => second.posted(), "the job after reopening");
    expect(server.publishes()).toBe(1);
  });

  test("posts once for a double tap, and reports no failure", async () => {
    const { server, open } = setup();
    const page = open();
    await page.fill();
    const release = server.hold("audio");
    await until(() => page.button("Post") && !page.button("Post")!.disabled, "Post");
    const post = page.button("Post")!;
    post.click();
    post.click();
    await until(() => server.sent("audio") === 1, "the file");
    // Stop brings the form back, where a failure from the second tap would show.
    await page.tap("Stop");
    release();
    await until(() => page.button("Post") && !page.button("Post")!.disabled, "the form again");
    expect(page.alert()).toBe("");
    const again = page.button("Post")!;
    again.click();
    again.click();
    await until(() => page.posted(), "the posted song");
    expect(server.publishes()).toBe(1);
    expect(server.uploads).toHaveLength(1);
    expect(server.sent("audio")).toBe(1);
  });

  test("publishes once when two tabs post the same saved song", async () => {
    const { server, open } = setup();
    const first = open();
    await first.fill("Both tabs");
    server.fail("seal", 503);
    await first.tap("Post");
    await until(() => first.alert(), "the refusal");
    const second = open();
    const before = server.publishes();
    await until(() => second.button("Try again") && !second.button("Try again")!.disabled, "the second tab");
    first.press("Try again");
    second.press("Try again");
    await until(() => first.posted() && second.posted(), "both tabs to show the job");
    expect(server.publishes() - before).toBe(1);
    expect(server.jobs()).toBe(1);
    expect(server.uploads).toHaveLength(1);
  });

  test("starts no new upload from a form whose saved copy another tab finished with", async () => {
    const { server, open } = setup();
    const first = open();
    await first.fill("Finished elsewhere");
    server.fail("seal", 503);
    await first.tap("Post");
    await until(() => first.alert(), "the refusal");
    const second = open();
    await until(() => second.button("Try again") && !second.button("Try again")!.disabled, "the second tab");
    server.state.phase = "failed";
    server.state.errorCode = "publication_configuration_outdated";
    await first.tap("Try again");
    await until(() => first.posted(), "the posted song");
    await first.tap("Edit song");
    // This form keeps its words and can post anew. The other tab still shows the song as sent.
    await until(() => first.title() === "Finished elsewhere", "the form again");
    const before = server.publishes(), writes = server.writes();
    second.press("Try again");
    await until(() => second.alert() === "This song was changed in another tab.", "the refusal");
    expect(server.publishes()).toBe(before);
    expect(server.writes()).toBe(writes);
    expect(server.uploads).toHaveLength(1);
    // Both now hold the song open. Posting it from both is still one new song.
    expect(second.title()).toBe("Finished elsewhere");
    server.state.phase = "admission";
    server.state.errorCode = null;
    await second.tap("Post");
    await until(() => second.posted(), "the song posted anew");
    await first.tap("Post");
    await until(() => first.posted(), "the same song in the other tab");
    expect(server.publishes()).toBe(before + 1);
    expect(server.uploads).toHaveLength(2);
  });

  test("publishes nothing after signing out part way, and posts the saved song after signing in", async () => {
    const { server, open } = setup();
    const page = open();
    await page.fill("Signed out mid-way");
    server.fail("vocals", 401);
    await page.tap("Post");
    await until(() => server.sent("vocals") === 1 && !page.button("Stop") && !page.button("Post"), "the composer to close");
    expect(server.publishes()).toBe(0);
    page.signIn("csrf-2");
    await until(() => page.title() === "Signed out mid-way", "the saved form");
    await page.tap("Post");
    await until(() => page.posted(), "the posted song");
    expect(server.publishes()).toBe(1);
    expect(server.uploads).toHaveLength(1);
  });

  for (const file of ["audio", "vocals"] as const)
    test(`publishes nothing when stopped while ${file === "audio" ? "the first file" : "the last file"} is going up`, async () => {
      const { server, open } = setup();
      const page = open();
      await page.fill();
      const release = server.hold(file);
      await page.tap("Post");
      await until(() => server.sent(file) === 1, "the file");
      await page.tap("Stop");
      release();
      await until(() => page.button("Post") && !page.button("Post")!.disabled, "the form again");
      expect(server.publishes()).toBe(0);
      expect(page.alert()).toBe("");
      await page.tap("Post");
      await until(() => page.posted(), "the posted song");
      expect(server.publishes()).toBe(1);
      expect(server.sent(file)).toBe(1);
      expect(server.uploads).toHaveLength(1);
    });

  test("offers no Stop once the publish request has left", async () => {
    const { server, open } = setup();
    const page = open();
    await page.fill();
    const release = server.hold("seal");
    await page.tap("Post");
    await until(() => server.publishes() === 1, "the publish request");
    await until(() => !page.button("Stop"), "Stop to go");
    release();
    await until(() => page.posted(), "the posted song");
    expect(server.publishes()).toBe(1);
  });
});

/** Would the browser warn before this page is left? */
function warns() {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

describe("a draft", () => {
  test("keeps the cover, title, parts and lyrics when the recording is chosen again", async () => {
    const { server, open } = setup();
    const page = open();
    await page.fill("Kept title");
    page.press("Remove audio");
    page.choose("Upload audio", mp3("second-take"));
    await until(() => page.text().includes("second-take.mp3"), "the second recording");
    expect(page.title()).toBe("Kept title");
    expect(page.text()).toContain("instrumental.mp3");
    expect(page.text()).toContain("vocals.mp3");
    expect(page.host.querySelector<HTMLTextAreaElement>("#song-lyrics")!.value).toBe("Fixture lyrics");
    expect(server.writes()).toBe(0);
  });

  test("comes back on the song form after the composer is closed", async () => {
    onPhone(); // where New post asks for the file
    const server = service(), store = browser();
    const page = tab(server, store, { video: true });
    tabs.push(page);
    const chooser = () => page.host.querySelector<HTMLInputElement>('input[aria-label="Choose a song file"]');
    await until(chooser, "the New post picker");
    const picker = chooser()!;
    Object.defineProperty(picker, "files", { configurable: true, value: [mp3("from-picker")] });
    picker.dispatchEvent(new Event("change", { bubbles: true }));
    await until(() => page.title() === "from-picker", "the song form");
    page.type("song-track-title", "Still here");
    await page.reopen();
    await until(() => page.title() === "Still here", "the same draft");
    expect(page.text()).toContain("from-picker.mp3");
  });

  test("warns before the page is left only while something would be lost", async () => {
    const { server, open } = setup();
    const page = open();
    await until(() => page.button("Post"), "the form");
    expect(warns()).toBe(false);
    await page.fill();
    expect(warns()).toBe(true);
    const release = server.hold("audio");
    await page.tap("Post");
    await until(() => server.sent("audio") === 1, "the file");
    expect(warns()).toBe(true);
    await page.tap("Stop");
    release();
    // Saved in the browser now: leaving loses nothing.
    await until(() => !warns(), "no warning for a saved song");
    await page.tap("Post");
    await until(() => page.posted(), "the posted song");
    expect(warns()).toBe(false);
  });
});

describe("what the form says and offers", () => {
  test("Edit song after a failed upload keeps the words, and the next Post is a new upload", async () => {
    const { server, store, open } = setup();
    const page = open();
    await page.fill("Start over");
    server.fail("vocals", 503);
    await page.tap("Post");
    await until(() => page.alert() === "Couldn’t upload your songNothing you added is lost.", "the failure");
    expect(page.button("Try again")).toBeDefined();
    expect(page.button("Post")).toBeUndefined();
    expect(page.title()).toBeUndefined();
    await page.tap("Edit song");
    await until(() => edited(store) && page.button("Post") && !page.button("Edit song"), "an open form");
    expect(page.title()).toBe("Start over");
    expect(page.alert()).toBe("");
    expect(page.button("Remove vocals")).toBeDefined();
    expect(server.publishes()).toBe(0);
    await page.tap("Post");
    await until(() => page.posted(), "the posted song");
    expect(server.uploads).toHaveLength(2);
    expect(server.publishes()).toBe(1);
  });

  test("a restored unsent song offers Post and Edit song", async () => {
    const { server, open, shut } = setup();
    const first = open();
    await first.fill("Left behind");
    server.fail("vocals", 503);
    await first.tap("Post");
    await until(() => first.alert(), "the failure");
    shut(first);
    const second = open();
    await until(() => second.button("Edit song"), "the saved song");
    expect(second.alert()).toBe("");
    expect(second.button("Post")).toBeDefined();
    expect(second.button("Try again")).toBeUndefined();
  });

  test("offers only Try again while a publish request may have landed", async () => {
    const { server, open, shut } = setup();
    const page = open();
    await page.fill();
    server.fail("seal", 503);
    await page.tap("Post");
    await until(() => page.button("Try again"), "the screen");
    expect(page.alert()).toBe("Couldn’t confirm your songTrying again won’t post it twice.");
    expect(page.title()).toBeUndefined();
    expect(page.button("Edit song")).toBeUndefined();
    shut(page);
    const second = open();
    await until(() => second.button("Try again"), "the check after reopening");
    expect(second.button("Edit song")).toBeUndefined();
    await second.tap("Try again");
    await until(() => second.posted(), "the posted song");
    expect(server.jobs()).toBe(1);
    expect(server.uploads).toHaveLength(1);
  });

  test("a song whose publish request was refused can be edited", async () => {
    const { server, store, open } = setup();
    const page = open();
    await page.fill();
    server.fail("seal", 409);
    await page.tap("Post");
    await until(() => page.alert(), "the refusal");
    expect(page.text()).not.toContain("Couldn’t confirm your song");
    await page.tap("Edit song");
    await until(() => edited(store) && !page.button("Edit song"), "the open form");
    expect(server.jobs()).toBe(0);
  });

  test("leaving a posted song clears it, and the next form is empty", async () => {
    const { server, store, open } = setup();
    const page = open();
    await page.fill("First song");
    server.state.phase = "published";
    await page.tap("Post");
    await until(() => page.host.querySelector('a[href^="/#song-"]'), "the posted song");
    expect(page.button("Post another song")).toBeUndefined();
    await page.reopen();
    await until(() => !store.saved() && page.title() === "", "the empty form");
    expect(page.text()).not.toContain("master.mp3");
    expect(page.alert()).toBe("");
    expect(server.publishes()).toBe(1);
  });

  test("a posted song found after a reload is shown once more and then cleared", async () => {
    const { server, store, open, shut } = setup();
    const first = open();
    await first.fill("Closed too soon");
    await first.tap("Post");
    await until(() => first.posted(), "the sent song");
    shut(first);
    server.state.phase = "published";
    const second = open();
    await until(() => second.host.querySelector('a[href^="/#song-"]'), "the posted song");
    await second.reopen();
    await until(() => !store.saved() && second.title() === "", "the empty form");
    expect(server.publishes()).toBe(1);
  });

  test("an edited song survives a reload with the cover chosen before Edit song", async () => {
    drawsPictures();
    const { server, store, open, shut } = setup();
    const first = open();
    await first.fill("Edited later");
    server.fail("vocals", 503);
    await first.tap("Post");
    await until(() => first.alert(), "the failure");
    const sent = store.saved() as CommunitySongDraft;
    expect(sent.cover).toBeUndefined();
    shut(first);
    // After a reload the saved song is on the form, which still takes a cover.
    const again = open();
    await until(() => again.button("Edit song"), "the saved song");
    again.choose("Upload cover art", picture());
    await until(() => again.button("Replace cover art"), "the new cover");
    await again.tap("Edit song");
    await until(() => edited(store) && !again.button("Edit song"), "the open form");
    expect(again.button("Replace cover art")).toBeDefined();
    shut(again);
    const second = open();
    await until(() => second.title() === "Edited later", "the form after a reload");
    expect(second.host.querySelector<HTMLTextAreaElement>("#song-lyrics")!.value).toBe("Fixture lyrics");
    for (const name of ["Replace cover art", "Remove audio", "Remove instrumental", "Remove vocals"])
      expect(second.button(name), name).toBeDefined();
    expect(second.button("Edit song")).toBeUndefined();
    second.type("song-track-title", "Edited now");
    await second.tap("Post");
    await until(() => second.posted(), "the posted song");
    const posted = store.saved() as CommunitySongDraft;
    expect(posted.body.title).toBe("Edited now");
    expect(posted.requestId).not.toBe(sent.requestId);
    expect(server.requests).toContain(`PUT /api/uploads/${posted.submissionId}/artwork`);
    expect(server.publishes()).toBe(1);
  });

  test("the author's own cover outlives Edit song, a reload and another recording", async () => {
    drawsPictures();
    const { server, store, open, shut } = setup();
    const first = open();
    await first.fill("Own cover");
    first.choose("Upload cover art", picture());
    await until(() => first.button("Replace cover art"), "the cover");
    server.fail("vocals", 503);
    await first.tap("Post");
    await until(() => first.alert(), "the failure");
    await first.tap("Edit song");
    await until(() => edited(store) && !first.button("Edit song"), "the open form");
    const another = async (page: typeof first, name: string) => {
      page.press("Remove audio");
      page.choose("Upload audio", mp3(name));
      await until(() => page.text().includes(name + ".mp3") && !page.button("Post")!.disabled, name);
      expect(page.button("Replace cover art"), name).toBeDefined();
    };
    await another(first, "second-take");
    shut(first);
    const second = open();
    await until(() => second.title() === "Own cover", "the form after a reload");
    await another(second, "third-take");
    await second.tap("Post");
    await until(() => second.posted(), "the posted song");
    const posted = store.saved() as CommunitySongDraft;
    expect(posted.files.audio.name).toBe("third-take.mp3");
    expect(server.requests).toContain(`PUT /api/uploads/${posted.submissionId}/artwork`);
  });

  /** Two tabs show the same song, whose upload failed. */
  async function failedInTwoTabs(title: string) {
    const made = setup();
    const first = made.open();
    await first.fill(title);
    made.server.fail("vocals", 503);
    await first.tap("Post");
    await until(() => first.alert(), "the failure");
    const second = made.open();
    await until(() => second.button("Edit song") && !second.button("Edit song")!.disabled, "the other tab");
    return { ...made, first, second };
  }

  test("Edit song says when another tab posted and left the song, and starts a clean form", async () => {
    const { server, store, first, second } = await failedInTwoTabs("Posted elsewhere");
    server.state.phase = "published";
    await first.tap("Try again");
    await until(() => first.host.querySelector('a[href^="/#song-"]'), "the posted song");
    await first.reopen();
    await until(() => !store.saved(), "the posted song to be cleared");
    await second.tap("Edit song");
    await until(() => second.alert() === "This song was finished in another tab.", "the answer");
    expect(second.title()).toBe("");
    expect(second.text()).not.toContain("master.mp3");
    expect(second.button("Edit song")).toBeUndefined();
    expect(server.jobs()).toBe(1);
    // The clean form is an ordinary one.
    await second.fill("Something new");
    await second.tap("Post");
    await until(() => second.posted(), "the new song");
    expect(server.jobs()).toBe(2);
    expect(server.uploads).toHaveLength(2);
  });

  test("Edit song shows a song that another tab has posted and still shows", async () => {
    const { server, first, second } = await failedInTwoTabs("Still there");
    await first.tap("Try again");
    await until(() => first.posted(), "the posted song");
    await second.tap("Edit song");
    await until(() => second.posted(), "the same song in the other tab");
    expect(second.button("Post")).toBeUndefined();
    expect(server.jobs()).toBe(1);
    expect(server.uploads).toHaveLength(1);
  });

  // A refused picture leaves the upload open. Either tab can still change it.
  async function refusedInTwoTabs() {
    let pixels = "old";
    drawsPictures(() => pixels);
    vi.stubGlobal("URL", class extends URL {
      static createObjectURL(file: Blob | MediaSource) {
        return file instanceof Blob ? `blob:preview-${file.size}` : "blob:media";
      }
      static revokeObjectURL() {}
    });
    const preview = (page: ReturnType<typeof tab>) =>
      page.host.querySelector("[data-cover-preview]")?.getAttribute("src");
    const choose = async (page: ReturnType<typeof tab>, image: string) => {
      pixels = image;
      page.choose("Upload cover art", picture());
      await until(() => preview(page) === `blob:preview-${image.length}`, "the chosen picture");
    };
    const made = setup();
    const first = made.open();
    await first.fill("Interrupted song");
    await choose(first, "old");
    made.server.fail("cover", 415);
    await first.tap("Post");
    await until(() => first.alert().includes("Choose another"), "the refused picture");
    const second = made.open();
    await until(() => preview(second) === preview(first) && second.button("Edit song")?.disabled === false,
      "the same saved song");
    const original = made.store.saved() as CommunitySongDraft;
    return { ...made, first, second, original, choose, preview };
  }

  for (const writer of ["first", "second"]) {
    for (const change of ["replacement", "removal", "replacement then failed job"]) {
      test(`Edit song keeps both covers after a ${change} in the ${writer} tab`, async () => {
        const { first, second, original, choose, preview, server, store } = await refusedInTwoTabs();
        const [other, stale] = writer === "first" ? [first, second] : [second, first];
        const terminal = change === "replacement then failed job";
        // Keep a local choice distinct from both the opened and the saved version.
        if (writer === "second") await choose(stale, "mine");
        const local = preview(stale);
        if (change === "removal") await other.tap("Remove cover art");
        else await choose(other, "other");
        if (terminal) {
          server.state.phase = "failed";
          server.state.errorCode = "recognition_music_match";
        } else server.fail("vocals", 503);
        await other.tap(other.button("Try again") ? "Try again" : "Post");
        await until(() => other.text().includes(terminal ? "It matches an existing recording." : "Couldn’t upload your song"),
          "the interrupted song in the other tab");
        const saved = store.saved() as CommunitySongDraft;
        expect(saved.requestId).toBe(original.requestId);
        expect(saved.cover?.stored).toBe(true);
        expect(saved.cover?.sha256).not.toBe(original.cover?.sha256);
        if (change === "removal") expect(saved.cover?.file).toBeNull();
        else expect(saved.cover?.file?.size).toBe("other".length);
        const writes = server.writes();
        // A refusal must not silently adopt the newer version on a second press.
        for (let press = 0; press < 2; press++) {
          expect(preview(stale)).toBe(local);
          await stale.tap("Edit song");
          await until(() => edited(store) || stale.alert().includes("another tab"), "the edit result");
          expect(store.saved()).toEqual(saved);
          expect(stale.alert()).toMatch(/cover.*another tab/i);
          expect(stale.title()).toBe("Interrupted song");
          expect(stale.host.querySelector<HTMLTextAreaElement>("#song-lyrics")!.value).toBe("Fixture lyrics");
          for (const file of ["master.mp3", "instrumental.mp3", "vocals.mp3"])
            expect(stale.text()).toContain(file);
          expect(preview(stale)).toBe(local);
          expect(server.writes()).toBe(writes);
          expect(server.uploads).toHaveLength(1);
          expect(server.jobs()).toBe(terminal ? 1 : 0);
        }
      });
    }
  }

  test("Edit song keeps a replacement chosen here after a refused cover", async () => {
    const { first, choose, store, server } = await refusedInTwoTabs();
    await choose(first, "mine");
    await first.tap("Edit song");
    await until(() => edited(store), "the open form");
    expect((store.saved() as CommunitySongDraft).cover?.file?.size).toBe("mine".length);
    expect(server.uploads).toHaveLength(1);
    expect(server.jobs()).toBe(0);
  });

  test("two tabs retrying identical covers share one upload and job", async () => {
    const { first, second, server } = await refusedInTwoTabs();
    first.press("Try again");
    second.press("Post");
    await until(() => first.posted() && second.posted(), "both tabs to show the job");
    expect(server.uploads).toHaveLength(1);
    expect(server.sent("audio")).toBe(1);
    expect(server.publishes()).toBe(1);
    expect(server.jobs()).toBe(1);
  });

  test("Edit song leaves the newer song of another tab as it is", async () => {
    const { server, store, first, second } = await failedInTwoTabs("Before");
    await first.tap("Edit song");
    await until(() => edited(store) && !first.button("Edit song"), "the open form");
    first.type("song-track-title", "After");
    server.fail("vocals", 503);
    await first.tap("Post");
    await until(() => first.alert(), "the second failure");
    const newer = store.saved() as CommunitySongDraft;
    await second.tap("Edit song");
    await until(() => second.alert() === "This song was changed in another tab.", "the answer");
    expect(second.title()).toBe("After");
    expect((store.saved() as CommunitySongDraft).requestId).toBe(newer.requestId);
    await first.tap("Try again");
    await until(() => first.posted(), "the newer song");
    expect(server.jobs()).toBe(1);
  });

  test("leaving a posted song in one tab keeps the next song of another tab", async () => {
    const { server, store, open } = setup();
    const first = open();
    await first.fill("Posted in both");
    server.state.phase = "published";
    await first.tap("Post");
    await until(() => first.host.querySelector('a[href^="/#song-"]'), "the posted song");
    const second = open();
    await until(() => second.host.querySelector('a[href^="/#song-"]'), "the same song in the other tab");
    await first.reopen();
    await until(() => !store.saved() && first.title() === "", "the empty form");
    await first.fill("The next one");
    server.state.phase = "failed";
    server.state.errorCode = "publication_configuration_outdated";
    await first.tap("Post");
    await until(() => first.posted(), "the failed song");
    await until(() => (store.saved() as CommunitySongDraft | null)?.job?.phase === "failed", "the saved failure");
    const next = store.saved() as CommunitySongDraft;
    await second.reopen();
    await until(() => second.posted() || second.title() !== undefined, "the other tab again");
    expect((store.saved() as CommunitySongDraft | null)?.requestId).toBe(next.requestId);
  });

  async function editingInTwoTabs() {
    const { server, store, open } = setup();
    const first = open();
    await first.fill("Edited twice");
    server.fail("vocals", 503);
    await first.tap("Post");
    await until(() => first.alert(), "the failure");
    await first.tap("Edit song");
    await until(() => edited(store), "the open form");
    const second = open();
    await until(() => second.title() === "Edited twice" && !second.button("Post")!.disabled, "the form in the other tab");
    return { server, store, first, second };
  }

  for (const revert of [false, true]) {
    test(`after a conflict on an editable copy, Post keeps the changes for review before ${revert ? "reverting" : "posting anew"}`, async () => {
      const { server, store, first, second } = await editingInTwoTabs();
      const lyrics = "A different verse\nWritten in the second tab";
      second.type("song-lyrics", lyrics);
      if (revert) first.type("song-lyrics", "Final verse");
      server.state.phase = "published";
      await first.tap("Post");
      await until(() => first.host.querySelector('a[href^="/#song-"]'), "the posted song");
      const posted = store.saved() as CommunitySongDraft;
      expect(posted.body.lyrics).toBe(revert ? "Final verse" : "Fixture lyrics");
      const requests = server.requests.length;
      await second.tap("Post");
      await until(() => second.alert(), "the conflict");
      expect(second.alert()).toMatch(/another tab.*finish.*close.*post/i);
      expect(store.saved()).toBe(posted);
      expect(second.host.querySelector<HTMLTextAreaElement>("#song-lyrics")?.value).toBe(lyrics);

      await first.reopen();
      await until(() => !store.saved(), "the posted song to be cleared");
      await second.tap("Post");
      await until(() => second.alert() && !second.button("Post")?.disabled, "the retry result");
      expect(second.host.querySelector<HTMLTextAreaElement>("#song-lyrics")?.value).toBe(lyrics);
      expect(second.title()).toBe("Edited twice");
      for (const file of Object.values(posted.files)) expect(second.text()).toContain(file.name);
      expect(second.alert()).toMatch(/only in this tab.*post.*new song/i);
      expect(store.saved()).toBeNull();
      expect(server.requests.slice(requests)).toEqual([`GET /api/jobs/${encodeURIComponent(server.uploads[1]!.jobId!)}`]);
      expect(server.publishes()).toBe(1);
      expect(server.jobs()).toBe(1);

      if (revert) {
        second.type("song-lyrics", posted.body.lyrics);
        await second.tap("Post");
        await until(() => second.alert() || second.posted(), "the unchanged song to be refused");
        expect(store.saved()).toBeNull();
        expect(server.requests.slice(requests)).toEqual([`GET /api/jobs/${encodeURIComponent(server.uploads[1]!.jobId!)}`]);
      } else {
        // Stop before upload to inspect the new request and all three recordings.
        server.fail("reserve", 503);
        await second.tap("Post");
        await until(() => second.alert() && store.saved(), "the new request");
        const next = store.saved() as CommunitySongDraft;
        expect(next.requestId).not.toBe(posted.requestId);
        expect(next.body).toMatchObject({ title: "Edited twice", lyrics });
        expect(next.hashes).toEqual(posted.hashes);
        expect(Object.values(next.files).map((file) => file.name))
          .toEqual(["master.mp3", "instrumental.mp3", "vocals.mp3"]);
      }
      expect(server.uploads).toHaveLength(2); // The failed upload and the posted song.
      expect(server.publishes()).toBe(1);
      expect(server.jobs()).toBe(1);
    });
  }

  for (const action of ["post anew", "revert", "another tab saves"]) {
    test(`first Post after the saved copy is gone keeps edits for review: ${action}`, async () => {
      const { server, store, first, second } = await editingInTwoTabs();
      const lyrics = action === "another tab saves" ? "Fixture lyrics" : "Another verse";
      second.type("song-lyrics", lyrics);
      if (action !== "revert") {
        second.press("Remove vocals");
        second.choose("Upload vocals", mp3("new-voice"));
      }
      server.state.phase = "published";
      await first.tap("Post");
      await until(() => first.host.querySelector('a[href^="/#song-"]'), "the posted song");
      const posted = store.saved() as CommunitySongDraft;
      await first.reopen();
      await until(() => !store.saved() && first.title() === "", "the posted song to be cleared");

      const requests = server.requests.length;
      await second.tap("Post");
      await until(() => second.alert() && !second.button("Post")?.disabled, "the review prompt");
      expect(second.host.querySelector<HTMLTextAreaElement>("#song-lyrics")?.value).toBe(lyrics);
      expect(second.title()).toBe("Edited twice");
      for (const file of ["master.mp3", "instrumental.mp3", action === "revert" ? "vocals.mp3" : "new-voice.mp3"])
        expect(second.text()).toContain(file);
      expect(second.alert()).toMatch(/may already.*post.*new song/i);
      expect(store.saved()).toBeNull();
      expect(server.requests.slice(requests)).toEqual([]);

      if (action === "revert") {
        second.type("song-lyrics", "Fixture lyrics");
        await second.tap("Post");
        await until(() => second.title() === "" && second.alert(), "the unchanged copy to be refused");
        expect(store.saved()).toBeNull();
        expect(server.requests.slice(requests)).toEqual([]);
      } else if (action === "another tab saves") {
        await first.fill("Newer song");
        server.fail("vocals", 503);
        await first.tap("Post");
        await until(() => first.alert(), "the newer song");
        const newer = store.saved() as CommunitySongDraft;
        expect(newer.body.title).toBe("Newer song");
        const before = server.requests.length;
        await second.tap("Post");
        await until(() => second.alert().includes("different song"), "the new conflict");
        expect(second.text()).toContain("new-voice.mp3");
        expect(store.saved()).toBe(newer);
        expect(server.requests.slice(before)).toEqual([]);
      } else {
        server.fail("reserve", 503);
        await second.tap("Post");
        await until(() => second.alert() && store.saved(), "the confirmed new request");
        const next = store.saved() as CommunitySongDraft;
        expect(next.requestId).not.toBe(posted.requestId);
        expect(next.body.lyrics).toBe(lyrics);
        expect(next.hashes.vocals).not.toBe(posted.hashes.vocals);
        expect(next.files.vocals.name).toBe("new-voice.mp3");
      }
      expect(server.publishes()).toBe(1);
      expect(server.jobs()).toBe(1);
    });
  }

  for (const revert of [true, false]) {
    test(`after an intervening published song, confirmation checks the open copy: ${revert ? "reverted" : "changed"}`, async () => {
      const { server, store, first, second } = await editingInTwoTabs();
      const original = store.saved() as CommunitySongDraft;
      second.type("song-lyrics", "Another verse");
      server.state.phase = "published";
      for (const intervening of [false, true]) {
        if (intervening) await first.fill("Unrelated song");
        await first.tap("Post");
        await until(() => first.host.querySelector('a[href^="/#song-"]'), "the published song");
        const posted = store.saved();
        const before = server.requests.length;
        if (intervening) {
          await second.tap("Post");
          await until(() => second.alert().includes("different song"), "the intervening conflict");
          expect(store.saved()).toBe(posted);
        }
        await first.reopen();
        await until(() => !store.saved() && first.title() === "", "the published song to be cleared");
        await second.tap("Post");
        await until(() => second.alert().includes("new song"), "a fresh review prompt");
        expect(second.host.querySelector<HTMLTextAreaElement>("#song-lyrics")?.value).toBe("Another verse");
        expect(store.saved()).toBeNull();
        expect(server.requests.slice(before)).toEqual([`GET /api/jobs/${encodeURIComponent(server.uploads[intervening ? 2 : 1]!.jobId!)}`]);
      }

      second.type("song-lyrics", revert ? original.body.lyrics : "Final edit");
      const before = server.requests.length;
      server.fail("reserve", 503);
      await second.tap("Post");
      await until(() => second.alert(), "the confirmation result");
      if (revert) {
        expect(server.requests.slice(before)).toEqual([]);
        expect(store.saved()).toBeNull();
        expect(second.title()).toBe("");
      } else {
        expect(server.requests.slice(before)).toEqual(["POST /api/uploads"]);
        const next = store.saved() as CommunitySongDraft;
        expect(next.requestId).not.toBe(original.requestId);
        expect(next.body).toMatchObject({ title: "Edited twice", lyrics: "Final edit" });
        expect(next.hashes).toEqual(original.hashes);
      }
      expect(server.publishes()).toBe(2);
      expect(server.jobs()).toBe(2);
    });
  }

  test("a song open for editing in two tabs is posted once", async () => {
    const { server, store, first, second } = await editingInTwoTabs();
    server.state.phase = "published";
    await first.tap("Post");
    await until(() => first.host.querySelector('a[href^="/#song-"]'), "the posted song");
    await first.reopen();
    await until(() => !store.saved(), "the posted song to be cleared");
    await second.tap("Post");
    await until(() => second.alert() === "This song was finished in another tab.", "the other tab's answer");
    expect(second.title()).toBe("");
    expect(server.publishes()).toBe(1);
    expect(server.jobs()).toBe(1);
  });

  test("a song the feed does not show yet is still being posted, and then offers only its link", async () => {
    const { server, open } = setup();
    const page = open();
    await page.fill("Slow to show");
    server.state.phase = "published";
    server.state.inFeed = false;
    await page.tap("Post");
    await until(() => page.posted(), "the posted song");
    expect(page.text()).toContain("Posting your song");
    expect(page.button("Post another song")).toBeUndefined();
    // Coming back online reads again at once; nobody has to wait for the timer.
    server.state.inFeed = true;
    window.dispatchEvent(new Event("online"));
    await until(() => page.host.querySelector('a[href^="/#song-"]'), "the link");
    expect(page.button("Post another song")).toBeUndefined();
    expect(server.publishes()).toBe(1);
  });

  test("a song that could not be processed can be edited", async () => {
    const { server, open } = setup();
    const page = open();
    await page.fill("Would not process");
    server.state.phase = "failed";
    server.state.errorCode = "recognition_original_unresolved";
    await page.tap("Post");
    await until(() => page.text().includes("Couldn’t post this song"), "the failure screen");
    await page.tap("Edit song");
    await until(() => page.title() === "Would not process", "the form again");
  });

  for (const when of ["at once", "after the page is closed and opened again"] as const)
    test(`a song lost to changed settings is posted anew with its three files, edited ${when}`, async () => {
      const { server, store, open, shut } = setup();
      let page = open();
      await page.fill("Lost to a change");
      server.state.phase = "failed";
      server.state.errorCode = "publication_configuration_outdated";
      await page.tap("Post");
      const words = "The community’s settings changed.";
      await until(() => page.text().includes(words), "the failure screen");
      const first = store.saved() as CommunitySongDraft;
      if (when !== "at once") {
        shut(page);
        page = open();
        await until(() => page.text().includes(words), "the failure screen again");
      }
      expect(page.text()).toContain("Couldn’t post this song");
      await page.tap("Edit song");
      await until(() => edited(store) && page.button("Post") && !page.button("Edit song"), "the form again");
      expect(page.title()).toBe("Lost to a change");
      expect(page.host.querySelector<HTMLTextAreaElement>("#song-lyrics")!.value).toBe("Fixture lyrics");
      for (const name of ["Remove audio", "Remove instrumental", "Remove vocals"])
        expect(page.button(name)).toBeDefined();
      server.state.phase = "published";
      server.state.errorCode = null;
      await page.tap("Post");
      await until(() => page.host.querySelector('a[href^="/#song-"]'), "the published song");
      const second = store.saved() as CommunitySongDraft;
      expect(second.requestId).not.toBe(first.requestId);
      expect(server.keys).toEqual([first.requestId, second.requestId]);
      expect(second.submissionId).not.toBe(first.submissionId);
      expect(second.hashes).toEqual(first.hashes);
      expect(Object.values(second.files).map((file) => file.name))
        .toEqual(["master.mp3", "instrumental.mp3", "vocals.mp3"]);
      expect([server.sent("audio"), server.sent("instrumental"), server.sent("vocals")]).toEqual([2, 2, 2]);
      expect(server.publishes()).toBe(2);
      expect(server.jobs()).toBe(2);
    });

  // A listed reason proves the song was not published: it is edited
  // with what was filled in.
  for (const [phase, code, words] of [
    ["held", "owner_budget_limits_changed", "Posting wasn’t available for this song."],
    ["failed", "recognition_music_match", "It matches an existing recording."],
    ["failed", "publication_permission_renewed", "Posting was paused."],
    ["failed", "publication_storage_replaced", "The community’s storage was replaced."],
  ] as const)
    test(`a song ${phase} with ${code} can be edited with what was filled in`, async () => {
      const { server, store, open } = setup();
      const page = open();
      await page.fill("Listed reason");
      server.state.phase = phase;
      server.state.errorCode = code;
      await page.tap("Post");
      await until(() => page.text().includes(words), "the reason");
      expect(page.text()).toContain("Couldn’t post this song");
      expect(page.button("Post another song")).toBeUndefined();
      await page.tap("Edit song");
      await until(() => edited(store) && page.button("Post") && !page.button("Edit song"), "the form again");
      expect(page.title()).toBe("Listed reason");
      expect(page.button("Remove audio")).toBeDefined();
    });

  // Any other reason, or none, proves nothing, so the same song is not offered
  // a second time. The only way on empties the form.
  for (const [phase, code] of [
    ["held", "moderation_held"],
    ["held", "funding_cap_exhausted"],
    ["held", null],
    ["failed", "a_code_nobody_listed"],
    ["failed", null],
  ] as const)
    test(`a song ${phase} with ${code ?? "no code"} is not posted twice`, async () => {
      const { server, store, open, shut } = setup();
      let page = open();
      await page.fill("Only once");
      server.state.phase = phase;
      server.state.errorCode = code;
      await page.tap("Post");
      const heading = phase === "held" ? "This song is on hold" : "Couldn’t confirm your song";
      const quiet = async () => {
        await until(() => page.text().includes(heading) && page.button("Post another song"), "the end");
        expect(page.text()).not.toContain("Couldn’t post");
        expect(page.button("Edit song")).toBeUndefined();
        expect(page.button("Post")).toBeUndefined();
      };
      await quiet();
      expect(page.text()).toContain(code === "funding_cap_exhausted"
        ? "This community has reached its posting limit. The song hasn’t been posted."
        : phase === "held" ? "It hasn’t been posted." : "It may already be posted.");
      await page.reopen();
      await quiet();
      shut(page);
      page = open();
      await quiet();
      expect(server.publishes()).toBe(1);
      const retained = store.saved() as CommunitySongDraft;
      await page.tap("Post another song");
      await until(() => page.title() === "", "the empty form");
      expect(store.saved()).toEqual(retained);
      expect(retained.files.audio.name).toBe("master.mp3");
      expect(page.host.querySelector<HTMLTextAreaElement>("#song-lyrics")!.value).toBe("");
      expect(page.button("Remove audio")).toBeUndefined();
      server.state.phase = "published";
      server.state.errorCode = null;
      await page.fill("A different song", "new recording");
      await page.tap("Post");
      await until(() => page.host.querySelector('a[href^="/#song-"]') && page.text().includes("Posted"), "the next song");
      expect(server.publishes()).toBe(2);
      expect(server.jobs()).toBe(2);
    });

  // catalog_confirm is the usual case: confirmed, its catalogue entry still open.
  for (const phase of ["catalog_confirm", "publication", "uncertain"] as const)
    test(`a song on the chain but not listed yet, in the ${phase} phase, says Posted and gets its link by itself`, async () => {
      const { server, open, shut } = setup();
      let page = open();
      await page.fill("On the chain");
      server.state.phase = phase;
      server.state.errorCode = "publication_outdated_posted";
      await page.tap("Post");
      const line = "It doesn’t show here yet.";
      const says = async () => {
        await until(() => page.text().includes(line) && page.button("Post another song"), "the saved song");
        expect(page.text()).toContain("Posted");
        expect(page.button("Edit song")).toBeUndefined();
        expect(page.button("Try again")).toBeUndefined();
        expect(page.button("Post")).toBeUndefined();
        expect(page.host.querySelector('[role="progressbar"]')).toBeNull();
      };
      await says();
      await page.reopen();
      await says();
      shut(page);
      page = open();
      await says();
      server.state.phase = "published";
      server.state.errorCode = null;
      window.dispatchEvent(new Event("online"));
      await until(() => page.host.querySelector('a[href^="/#song-"]'), "the published song");
      expect(page.text()).toContain("Posted");
      expect(server.publishes()).toBe(1);
    });

  for (const phase of ["catalog_confirm", "uncertain"] as const)
    test(`Post another song after a song posted in the ${phase} phase retains this browser's copy`, async () => {
      const { server, store, open } = setup();
      const page = open();
      await page.fill("Saved on the chain");
      server.state.phase = phase;
      server.state.errorCode = "publication_outdated_posted";
      await page.tap("Post");
      await until(() => page.text().includes("It doesn’t show here yet."), "the posted song");
      const writes = server.writes();
      const retained = store.saved() as CommunitySongDraft;
      await page.tap("Post another song");
      await until(() => page.title() === "", "the empty form");
      expect(store.saved()).toEqual(retained);
      expect(retained.files.audio.name).toBe("master.mp3");
      expect(page.host.querySelector<HTMLTextAreaElement>("#song-lyrics")!.value).toBe("");
      expect(page.button("Remove audio")).toBeUndefined();
      expect(server.writes()).toBe(writes);
      server.state.phase = "published";
      server.state.errorCode = null;
      await page.fill("The next song", "new recording");
      await page.tap("Post");
      await until(() => page.host.querySelector('a[href^="/#song-"]') && page.text().includes("Posted"), "the next song");
      expect(server.publishes()).toBe(2);
      expect(server.jobs()).toBe(2);
    });

  for (const [phase, words] of [
    ["published", "Posted"],
    ["held", "This song is on hold"],
    ["failed", "Couldn’t confirm your song"],
  ] as const)
    test(`a ${phase} song reads as ${phase} even with the saved code`, async () => {
      const { server, open } = setup();
      const page = open();
      await page.fill("Ended");
      server.state.phase = phase;
      server.state.errorCode = "publication_outdated_posted";
      await page.tap("Post");
      await until(() => page.text().includes(words) && (phase === "published" ? page.host.querySelector('a[href^="/#song-"]') : page.button("Post another song")), `the ${phase} song`);
      expect(page.text()).not.toContain("It doesn’t show here yet.");
    });

  // The receipt is confirmed and the community's list does not carry the song
  // yet: it reads posted, and only the link is added later.
  for (const phase of ["catalog_confirm", "uncertain", "published", "failed"] as const)
    test(`a posted song in the ${phase} phase says Posted, with no link until it is listed`, async () => {
      const { server, open, shut } = setup();
      let page = open();
      await page.fill("Posted early");
      server.state.phase = phase;
      server.state.errorCode = phase === "failed" ? "publication_permission_renewed" : null;
      server.state.posted = true;
      server.state.inFeed = false;
      await page.tap("Post");
      const link = () => page.host.querySelector('a[href^="/#song-"]');
      const says = async () => {
        await until(() => page.text().includes("It doesn’t show here yet.") && page.button("Post another song"), "the posted song");
        expect(page.text()).toContain("Posted");
        expect(link()).toBeNull();
        expect(page.text()).not.toContain("Couldn’t");
        for (const name of ["Edit song", "Try again", "Check again", "Post"]) expect(page.button(name)).toBeUndefined();
        expect(page.host.querySelector('[role="progressbar"]')).toBeNull();
        expect(page.host.querySelector('[aria-busy="true"]')).toBeNull();
      };
      await says();
      await page.reopen();
      await says();
      shut(page);
      // A new page whose first read is lost says it from the saved copy.
      server.fail("job", "lose");
      page = open();
      await says();
      server.state.phase = "published";
      server.state.errorCode = null;
      server.state.inFeed = true;
      // The read that is lost may still be out, and coming online then asks nothing.
      await until(() => {
        if (!link()) window.dispatchEvent(new Event("online"));
        return link();
      }, "the link");
      expect(page.text()).toContain("Posted");
      expect(page.text()).not.toContain("It doesn’t show here yet.");
      expect(server.publishes()).toBe(1);
      expect(server.jobs()).toBe(1);
    });

  test("Post another song after a posted song starts a new one and leaves the posted one alone", async () => {
    const { server, store, open } = setup();
    const page = open();
    await page.fill("Posted first");
    server.state.phase = "uncertain";
    server.state.errorCode = null;
    server.state.posted = true;
    await page.tap("Post");
    await until(() => page.text().includes("It doesn’t show here yet."), "the posted song");
    const writes = server.writes();
    const retained = store.saved() as CommunitySongDraft;
    await page.tap("Post another song");
    await until(() => page.title() === "", "the empty form");
    expect(store.saved()).toEqual(retained);
    expect(retained.files.audio.name).toBe("master.mp3");
    expect(server.writes()).toBe(writes);
    server.state.posted = false;
    server.state.phase = "published";
    await page.fill("The next song", "new recording");
    await page.tap("Post");
    await until(() => page.host.querySelector('a[href^="/#song-"]'), "the next song");
    expect(server.publishes()).toBe(2);
    expect(server.jobs()).toBe(2);
  });

  test("Post another song in two tabs leaves the saved recording alone", async () => {
    const { server, store, open } = setup();
    const first = open();
    await first.fill("Cleared once");
    server.state.phase = "uncertain";
    server.state.posted = true;
    await first.tap("Post");
    await until(() => first.button("Post another song"), "the posted song");
    const second = open();
    await until(() => second.button("Post another song"), "the same song in the other tab");
    const retained = store.saved() as CommunitySongDraft;
    await first.tap("Post another song");
    await until(() => first.title() === "", "the empty form");
    expect(store.saved()).toEqual(retained);
    expect(retained.files.audio.name).toBe("master.mp3");
    await second.tap("Post another song");
    await until(() => second.title() === "", "the empty form in the other tab");
    expect(second.alert()).toBe("");
    expect(store.saved()).toEqual(retained);
    expect(server.publishes()).toBe(1);
    expect(second.text()).not.toContain("master.mp3");
    expect(server.jobs()).toBe(1);
  });

  test("a song paused by an ended permission promises nothing and is read until it ends", async () => {
    const { server, store } = setup();
    const page = tab(server, store, { observeIntervalMs: 20 });
    tabs.push(page);
    await page.fill("Waiting");
    server.state.errorCode = "publication_permission_ended";
    await page.tap("Post");
    await until(() => page.text().includes("You may have to post this song again."), "the pause");
    expect(page.text()).toContain("Posting is paused");
    expect(page.text()).not.toContain("You can leave this page.");
    expect(page.host.querySelector('[role="progressbar"]')).toBeNull();
    expect(page.host.querySelector('[aria-busy="true"]')).toBeNull();
    expect(page.button("Edit song")).toBeUndefined();
    expect(page.button("Post another song")).toBeUndefined();
    // After the renewal the server ends the song, and only then it can be posted again.
    server.state.phase = "failed";
    server.state.errorCode = "publication_permission_renewed";
    await until(() => page.button("Edit song"), "the end");
    expect(page.text()).toContain("Posting was paused.");
    expect(server.publishes()).toBe(1);
  });

  test("a song whose upload is still being checked reads as waiting, not as failed", async () => {
    const { server, store } = setup();
    const page = tab(server, store, { observeIntervalMs: 20 });
    tabs.push(page);
    await page.fill("Checking");
    server.state.phase = "uncertain";
    server.state.errorCode = "publication_upload_unclear";
    await page.tap("Post");
    await until(() => page.text().includes("Still checking your song."), "the screen");
    expect(page.text()).toContain("Posting your song");
    expect(page.button("Edit song")).toBeUndefined();
    expect(page.button("Post another song")).toBeUndefined();
    // It is still read, so it goes on by itself once the server does.
    server.state.errorCode = null;
    await until(() => page.text().includes("You can leave this page."), "posting again");
    expect(server.publishes()).toBe(1);
  });

  for (const [code, words] of [
    ["media_capacity_full", "Posting isn’t possible right now. Nothing you added is lost. Try again later."],
    ["unfinished_upload_limit", "Too many unfinished songs. Try again tomorrow."],
    ["upload_in_progress", "Still finishing the last upload. Try again in a few minutes."],
  ] as const)
    test(`names the ${code} refusal in plain words`, async () => {
      const { server, open } = setup(
        code === "upload_in_progress"
          ? { uploadWait: { budgetMs: 30, initialMs: 10, maxStepMs: 15 } }
          : {},
      );
      const page = open();
      await page.fill();
      if (code === "upload_in_progress") {
        for (let i = 0; i < 10; i++) server.fail("audio", { error: code });
      } else {
        server.fail("reserve", { error: code });
      }
      await page.tap("Post");
      await until(() => page.alert() === "Couldn’t upload your song" + words, "the plain words");
      expect(server.publishes()).toBe(0);
    });

  test("a member reads in Arabic that posting is not possible, and is not told to change the server", async () => {
    history.replaceState(null, "", "/?lang=ar");
    try {
      const { server, open } = setup();
      const page = open();
      await page.fill();
      server.fail("reserve", { error: "media_capacity_full" });
      await page.tap("Post");
      await until(() => page.alert() === "تعذّر رفع أغنيتك" + "النشر غير ممكن الآن. لم تفقد شيئًا مما أضفته. حاول لاحقًا.", "the Arabic words");
      expect(page.host.querySelector('[role="alert"] [dir="rtl"], [role="alert"][dir="rtl"]')).toBeTruthy();
    } finally {
      history.replaceState(null, "", "/");
    }
  });
});

test("says once that a publish is unconfirmed, also when the check fails", async () => {
  const server = service(), store = browser();
  const page = tab(server, store);
  tabs.push(page);
  await page.fill();
  server.fail("seal", 503);
  await page.tap("Post");
  await until(() => page.button("Try again") && !page.button("Try again")!.disabled, "Try again");
  server.fail("list", 500);
  await page.tap("Try again");
  await until(() => page.button("Try again") && !page.button("Try again")!.disabled, "the answer");
  expect(page.text().split("Couldn’t confirm your song")).toHaveLength(2);
  expect(server.publishes()).toBe(1);
});

test("reads as publishing through a server pause, with nothing to press", async () => {
  const server = service(), store = browser();
  const page = tab(server, store);
  tabs.push(page);
  await page.fill();
  server.state.phase = "uncertain";
  await page.tap("Post");
  await until(() => page.text().includes("Posting your song"), "the publishing screen");
  expect(page.button("Try again")).toBeUndefined();
  expect(page.text()).not.toContain("Couldn’t confirm");
  expect(server.publishes()).toBe(1);
});

test("keeps reading when the first look at an accepted song is lost", async () => {
  const server = service(), store = browser();
  const page = tab(server, store);
  tabs.push(page);
  await page.fill();
  server.fail("job", 503);
  await page.tap("Post");
  await until(() => page.text().includes("Posting your song"), "the publishing screen");
  expect(page.alert()).toBe("");
  expect(page.button("Post")).toBeUndefined();
  expect(page.button("Try again")).toBeUndefined();
  expect(server.jobs()).toBe(1);
  expect(server.publishes()).toBe(1);
});

test("after Post another song the form stays, and the next visit shows the saved song", async () => {
  onPhone(); // where New post asks for the file
  const server = service(), store = browser();
  const page = tab(server, store, { video: true });
  tabs.push(page);
  const chooser = () => page.host.querySelector<HTMLInputElement>('input[aria-label="Choose a song file"]');
  await until(chooser, "the New post picker");
  Object.defineProperty(chooser()!, "files", { configurable: true, value: [mp3("from-picker")] });
  chooser()!.dispatchEvent(new Event("change", { bubbles: true }));
  await until(() => page.title() === "from-picker", "the song form");
  await until(() => page.button("Add instrumental"), "the form to be ready");
  page.type("song-lyrics", "Fixture lyrics");
  page.choose("Upload instrumental", mp3("instrumental"));
  page.choose("Upload vocals", mp3("vocals"));
  server.state.phase = "uncertain";
  server.state.posted = true;
  await page.tap("Post");
  await page.tap("Post another song");
  await until(() => page.title() === "", "the empty form");
  expect(chooser()).toBeNull();
  await page.reopen();
  await until(() => page.button("Post another song") && page.text().includes("Posted"), "the saved song");
  expect((store.saved() as CommunitySongDraft).files.audio.name).toBe("from-picker.mp3");
  expect([server.publishes(), server.jobs()]).toEqual([1, 1]);
});

/** jsdom cannot decode or draw a picture; the composer only needs a result. */
function drawsPictures(draw = () => "drawn") {
  vi.stubGlobal("createImageBitmap", async () => ({ width: 8, height: 8, close() {} }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
    { fillRect() {}, drawImage() {}, fillStyle: "" } as unknown as CanvasRenderingContext2D,
  );
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) =>
    done(new Blob([draw()], { type: "image/jpeg" })),
  );
}

const picture = () =>
  new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])], "art.jpg", {
    type: "image/jpeg",
  });

describe("an upload the community has since deleted", () => {
  const reserved = (server: ReturnType<typeof service>) =>
    server.requests.filter((request) => request === "POST /api/uploads").length;

  /** A saved song whose upload stopped part way, never sent for publishing. */
  async function partWay(title: string) {
    const made = setup();
    const page = made.open();
    await page.fill(title);
    made.server.fail("vocals", 500);
    await page.tap("Post");
    await until(() => page.alert(), "the failure");
    return { ...made, page };
  }

  test("reads as not posted, keeps the song, and Post uploads it anew with its cover", async () => {
    drawsPictures();
    const { server, open, shut } = setup();
    const first = open();
    await first.fill("Old draft");
    first.choose("Upload cover art", picture());
    await until(() => first.button("Replace cover art"), "the cover");
    server.fail("vocals", 500);
    await first.tap("Post");
    await until(() => first.alert(), "the failure");
    shut(first);
    server.cleanUp();
    const second = open();
    await until(() => second.button("Edit song"), "the saved song");
    expect(second.title()).toBe("Old draft");
    expect(second.host.querySelector<HTMLTextAreaElement>("#song-lyrics")!.value).toBe("Fixture lyrics");
    expect(second.button("Replace cover art")).toBeDefined();
    expect(reserved(server)).toBe(1);
    await second.tap("Post");
    await until(() => second.posted(), "the posted song");
    expect(reserved(server)).toBe(2);
    expect(new Set(server.keys).size).toBe(1);
    expect(server.publishes()).toBe(1);
    expect(server.requests).toContain("PUT /api/uploads/submission-2/artwork");
    expect(server.requests).toContain("PUT /api/uploads/submission-2/audio");
  });

  test("says the last upload is still finishing when a new cover comes too late", async () => {
    drawsPictures();
    const { server, open, shut } = setup();
    const first = open();
    await first.fill("Late cover");
    server.fail("vocals", 503);
    await first.tap("Post");
    await until(() => first.alert(), "the failure");
    shut(first);
    const second = open();
    await until(() => second.button("Edit song"), "the saved song");
    second.choose("Upload cover art", picture());
    await until(() => second.button("Replace cover art"), "the cover");
    server.fail("cover", { error: "artwork_already_final" });
    await second.tap("Post");
    await until(
      () => second.alert() === "Couldn’t upload your songStill finishing the last upload. Try again in a few minutes.",
      "the busy sentence",
    );
    expect(server.publishes()).toBe(0);
    await second.tap("Edit song");
    await until(() => second.button("Replace cover art"), "the form with the new cover");
  });

  test("goes straight on with a new upload in the same press", async () => {
    const { server, page } = await partWay("Deleted while open");
    server.cleanUp();
    await page.tap("Try again");
    await until(() => page.posted(), "the posted song");
    expect(reserved(server)).toBe(2);
    expect(server.publishes()).toBe(1);
    expect(server.jobs()).toBe(1);
  });

  test("leaves Try again when the publish request made no job, and publishes once", async () => {
    const { server, open } = setup();
    const page = open();
    await page.fill("Never sent");
    server.fail("seal", 503);
    await page.tap("Post");
    await until(() => page.button("Try again") && !page.button("Try again")!.disabled, "Try again");
    server.cleanUp();
    await page.tap("Try again");
    await until(() => page.posted(), "the posted song");
    expect(page.button("Try again")).toBeUndefined();
    expect(server.jobs()).toBe(1);
    expect(reserved(server)).toBe(2);
    expect(server.requests.filter((request) => request === "POST /api/uploads/submission-2/seal")).toHaveLength(1);
  });

  test("resumes an older upload that is no longer listed, without starting another", async () => {
    const { server, page } = await partWay("Older than the list");
    server.newerSongs(20);
    await page.tap("Try again");
    await until(() => page.posted(), "the posted song");
    expect(server.requests).toContain("GET /api/uploads/submission-1");
    expect(reserved(server)).toBe(1);
    expect([server.sent("audio"), server.sent("instrumental")]).toEqual([1, 1]);
    expect(server.publishes()).toBe(1);
  });

  test("forgets nothing when the read of the upload fails", async () => {
    const { server, page } = await partWay("Kept through failures");
    server.cleanUp();
    // A server fault, a lost connection and a different 404: none says "deleted".
    server.fail("item", 503, "lose", 404);
    for (let attempt = 1; attempt <= 3; attempt++) {
      await page.tap("Try again");
      await until(
        () => server.requests.filter((request) => request === "GET /api/uploads/submission-1").length === attempt &&
          page.button("Try again")?.disabled === false,
        `failed read ${attempt}`,
      );
      expect(reserved(server)).toBe(1);
      expect(server.publishes()).toBe(0);
    }
    await page.tap("Try again");
    await until(() => page.posted(), "the posted song");
    expect(reserved(server)).toBe(2);
    expect(server.publishes()).toBe(1);
  });

  for (const status of [401, 403])
    test(`forgets nothing when the read is refused with ${status}`, async () => {
      const { server, page } = await partWay("Kept while signed out");
      server.cleanUp();
      server.fail("item", status);
      await page.tap("Try again");
      await until(() => !page.button("Try again") && !page.button("Stop"), "the composer to close");
      expect(reserved(server)).toBe(1);
      page.signIn("csrf-2");
      // Signed in again, the next read is answered and the song goes up anew.
      await until(() => page.title() === "Kept while signed out", "the saved form");
      await page.tap("Post");
      await until(() => page.posted(), "the posted song");
      expect(reserved(server)).toBe(2);
    });

  test("makes one new upload for two tabs", async () => {
    const { server, open, page: first } = await partWay("Two tabs, one upload");
    const second = open();
    await until(() => second.title() === "Two tabs, one upload", "the saved form");
    server.cleanUp();
    await until(() => first.button("Try again") && second.button("Post") && !second.button("Post")!.disabled, "both tabs");
    first.press("Try again");
    second.press("Post");
    await until(() => first.posted() && second.posted(), "both tabs to show the job");
    expect(reserved(server)).toBe(2);
    expect(new Set(server.keys).size).toBe(1);
    expect(server.publishes()).toBe(1);
    expect(server.jobs()).toBe(1);
  });

  test("sends the same key again when the new upload's reply is lost, and gets the same upload", async () => {
    const { server, page } = await partWay("Lost reply after deletion");
    server.cleanUp();
    server.fail("reserve", "lose");
    await page.tap("Try again");
    await until(() => page.alert() && !page.button("Stop"), "the lost reply");
    await page.tap("Try again");
    await until(() => page.posted(), "the posted song");
    expect(reserved(server)).toBe(3);
    expect(new Set(server.keys).size).toBe(1);
    expect(server.uploads).toHaveLength(2);
    expect(server.publishes()).toBe(1);
  });

  test("never forgets a song that has a job", async () => {
    const { server, open, shut } = setup();
    const first = open();
    await first.fill("Already sent");
    await first.tap("Post");
    await until(() => first.posted(), "the posted song");
    shut(first);
    server.remove("submission-1");
    const second = open();
    await until(() => second.posted() || second.alert(), "the sent song");
    expect(second.button("Post")).toBeUndefined();
    expect(reserved(server)).toBe(1);
    expect(server.publishes()).toBe(1);
  });

  const BUSY = "Couldn’t upload your songStill finishing the last upload. Try again in a few minutes.";

  test("waits out a sweep that has taken an uploaded song, then posts it once", async () => {
    const { server, store, open } = setup({
      uploadWait: { budgetMs: 30, initialMs: 10, maxStepMs: 15 },
    });
    const page = open();
    await page.fill("Swept away");
    // Every file is in; the publish request made no job.
    server.fail("seal", 503);
    await page.tap("Post");
    await until(() => page.button("Try again") && !page.button("Try again")!.disabled, "Try again");
    server.sweep("submission-1");
    await page.tap("Try again");
    await until(() => page.alert() === BUSY, "the wait");
    expect(page.button("Edit song")).toBeDefined();
    const kept = store.saved() as CommunitySongDraft;
    expect(kept.body.title).toBe("Swept away");
    expect(kept.files.audio.name).toBe("master.mp3");
    expect(kept.files.vocals.name).toBe("vocals.mp3");
    expect(server.publishes()).toBe(1);
    server.cleanUp();
    await page.tap("Try again");
    await until(() => page.posted(), "the posted song");
    expect(reserved(server)).toBe(2);
    expect(new Set(server.keys).size).toBe(1);
    expect(server.jobs()).toBe(1);
    expect(server.requests.filter((request) => request === "POST /api/uploads/submission-2/seal")).toHaveLength(1);
  });

  for (const [step, code] of [
    ["audio", "upload_in_progress"],
    ["stem", "master_upload_required"],
    ["seal", "upload_not_complete"],
  ] as const)
    test(`says the last upload is still finishing, never ${code}`, async () => {
      const { server, open } = setup(
        code === "upload_in_progress"
          ? { uploadWait: { budgetMs: 30, initialMs: 10, maxStepMs: 15 } }
          : {},
      );
      if (code === "upload_in_progress") {
        let held = true;
        const base = server.transport;
        server.transport = async (input, init) => {
          if (held && init?.method === "PUT" && String(input).endsWith("/audio")) {
            server.requests.push(`PUT ${input}`);
            return Response.json({ error: code }, { status: 409 });
          }
          return base(input, init);
        };
        const page = open();
        await page.fill();
        await page.tap("Post");
        await until(() => page.alert(), "the refusal");
        expect(page.alert()).toBe(BUSY);
        expect(page.text()).not.toContain(code);
        held = false;
        const beforeRetry = server.sent("audio");
        await page.tap("Try again");
        await until(() => page.posted(), "the posted song");
        expect(server.publishes()).toBe(1);
        expect(server.sent("audio")).toBe(beforeRetry + 1);
        expect(server.jobs()).toBe(1);
        return;
      }
      const page = open();
      await page.fill();
      server.fail(step, { error: code });
      await page.tap("Post");
      await until(() => page.alert(), "the refusal");
      expect(page.alert()).toBe(BUSY);
      expect(page.text()).not.toContain(code);
      await page.tap("Try again");
      await until(() => page.posted(), "the posted song");
      expect(server.publishes()).toBe(step === "seal" ? 2 : 1);
      // A recording the server has is not sent again.
      expect(server.sent("audio")).toBe(1);
      expect(server.jobs()).toBe(1);
    });
});

describe("an accepted song after the community was restored", () => {
  // The job can disappear before its first read, between polls, or on reload.
  // Neither a missing upload nor an unproved feed entry rules out a charge.
  function restored() {
    const made = setup(), { server } = made;
    const transport = server.transport;
    const state = { missing: false, wrongProof: false, unreadableProof: false, offline: false, missingJob: "" };
    server.transport = async (url, init) => {
      if (state.offline && String(url).startsWith("/api/jobs/")) {
        server.requests.push(`GET ${url}`);
        return new Response(null, { status: 503 });
      }
      if ((state.missing || String(url) === `/api/jobs/${encodeURIComponent(state.missingJob)}`) && String(url).startsWith("/api/jobs/") && !init?.method) {
        server.requests.push(`GET ${url}`);
        return Response.json({ error: "publication_job_not_found" }, { status: 404 });
      }
      const reply = await transport(url, init);
      if (state.unreadableProof && String(url).endsWith("/proof")) return new Response("{");
      if (state.wrongProof && String(url).endsWith("/proof"))
        return Response.json({ ...await reply.json(), transactionHash: "0x" + "77".repeat(32) });
      return reply;
    };
    return { ...made, state };
  }

  for (const lost of [true, false]) {
    test("copy before reservation, " + (lost ? "lost seal reply" : "received job ID") + ", two tabs and retry", async () => {
      const { server, state, store, open, shut } = restored();
      const first = open();
      expect(server.uploads).toHaveLength(0);
      if (lost) server.fail("seal", "lose");
      await first.fill();
      await first.tap("Post");
      await until(() => lost ? first.button("Try again") : first.posted());
      const saved = store.saved() as CommunitySongDraft, row = server.uploads[0]!;
      expect(row.jobId).toBeTruthy();
      expect(saved).toMatchObject({ communityId: hostContext().owner.communityId, authorId: hostContext().owner.authorId,
        requestId: server.keys[0], submissionId: row.submissionId, postId: row.postId });
      if (lost) expect(saved.pending).toBe("seal");
      else expect(saved.jobId).toBe(row.jobId);
      shut(first);
      // Keep the sent requests and public result as an independent history.
      const writes = server.writes();
      server.remove(row.submissionId);
      state.missing = true;
      const page = open(), other = open();
      for (const current of [page, other]) {
        await until(() => current.button("Post another song"));
        expect(current.button("Post")).toBeUndefined();
        expect(current.button("Edit song")).toBeUndefined();
        if (lost) {
          const before = server.requests.length;
          await current.tap("Try again");
          await until(() => server.requests.length > before && current.button("Try again")?.disabled === false);
          expect(server.requests.slice(before)).toContain("GET /api/uploads/" + row.submissionId);
        } else {
          expect(current.button("Try again")).toBeUndefined();
          await current.reopen();
          await until(() => current.alert().includes("may already be posted"));
        }
        expect(current.host.querySelector('a[href^="/#song-"]')).toBeNull();
        expect(store.saved()).toEqual(saved);
      }
      if (!lost) {
        server.state.phase = "published";
        state.unreadableProof = true;
        await page.reopen();
        await until(() => page.alert().includes("may already be posted"));
        expect(page.host.querySelector("a")).toBeNull();
        state.unreadableProof = false;
        state.wrongProof = true;
        await page.reopen();
        await until(() => page.alert().includes("may already be posted"));
        expect(page.host.querySelector("a")).toBeNull();
        state.wrongProof = false;
        window.dispatchEvent(new Event("online"));
        await until(() => page.host.querySelector(`a[href="/#song-${row.postId}"]`));
      }
      await page.tap("Post another song");
      await until(() => page.title() === "");
      expect(store.saved()).toEqual(saved);
      expect(Object.values(saved.files).map(file => file.name)).toEqual(["master.mp3", "instrumental.mp3", "vocals.mp3"]);
      expect([server.writes(), server.keys.length, server.publishes(), server.jobs()]).toEqual([writes, 1, 1, 1]);
    });
  }

  const answers = ["same", "further", "ended", "missing", "no answer"] as const;
  const states = ["never sent", "sent without answer", "running", "held", "refused", "published", "missing"] as const;
  function scenario(saved: typeof states[number]) {
    const made = restored(), { server, state, store } = made;
    const sent = saved !== "never sent";
    function answer(now: typeof answers[number]) {
      const status = now === "same" ? saved : now;
      state.missing = status === "missing";
      state.offline = status === "no answer";
      server.state.phase = status === "published" || status === "held" ? status :
        status === "refused" || status === "ended" ? "failed" : "admission";
      server.state.errorCode = server.state.phase === "failed" ? "recognition_music_match" :
        status === "further" ? "publication_permission_ended" : null;
    }
    answer("same");
    if (!sent) server.fail("vocals", 503);
    if (saved === "sent without answer") server.fail("seal", "lose");
    const kept = () => {
      expect([server.publishes(), server.jobs()]).toEqual(sent ? [1, 1] : [0, 0]);
      const draft = store.saved() as CommunitySongDraft;
      expect(Object.values(draft.files).map(file => file.name)).toEqual(["master.mp3", "instrumental.mp3", "vocals.mp3"]);
      expect(draft.body.title).toBe("First song");
      return draft;
    };
    return { ...made, sent, answer, kept };
  }

  for (const saved of states) for (const now of answers) {
    test(`saved ${saved}, site says ${now}: reload, reopen and act on the shown song`, async () => {
      const { open, shut, server, sent, kept, answer } = scenario(saved);
      const first = open();
      await first.fill("First song");
      await first.tap("Post");
      await until(() => first.posted() || first.alert());
      const original = kept();
      shut(first);
      answer(now);
      const status = !sent ? "never sent" : now === "same" ? saved : now;
      const refused = status === "refused" || status === "ended";
      const words = refused ? "It matches an existing recording." :
        status === "missing" ? "It may already be posted." : status === "held" ? "This song is on hold" :
        status === "published" ? "Posted" : status === "further" ? "Posting is paused" : "Posting your song";
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const page = open();
        const shown = async () => {
          await until(() => sent ? page.posted() && page.text().includes(words) : page.button("Edit song"));
          expect(kept()).toMatchObject({ requestId: original.requestId, hashes: original.hashes });
          expect(!!page.button("Edit song")).toBe(!sent || refused);
          if (sent) {
            expect(page.button("Post")).toBeUndefined();
            expect(page.button("Try again")).toBeUndefined();
          } else expect(page.title()).toBe("First song");
        };
        await shown();
        if (status === "published") {
          expect(page.host.querySelector('a[href^="/#song-"]')).toBeTruthy();
          await page.reopen();
          await until(() => page.title() === "");
          expect([server.publishes(), server.jobs()]).toEqual([1, 1]);
          return;
        }
        await vi.advanceTimersByTimeAsync(40_000);
        await page.reopen();
        await shown();
        if (!sent) {
          await page.tap("Edit song");
          await until(() => page.button("Post") && !page.button("Edit song"));
          expect(kept().editing).toBe(true);
          return;
        }
        await vi.advanceTimersByTimeAsync(20_000);
        await until(() => page.button("Post another song"), "one minute from first sight");
        await page.tap("Post another song");
        await until(() => page.title() === "");
        expect(kept().jobId).toBe(server.uploads[0]!.jobId);
        await page.reopen();
        await shown();
        await page.tap("Post another song");
        await page.fill("Same recording");
        await page.tap("Post");
        await until(() => page.alert() || page.posted());
        expect(page.alert()).toContain("may already be posted");
        expect(page.title()).toBe("Same recording");
        expect(kept().hashes).toEqual(original.hashes);
      } finally {
        vi.useRealTimers();
      }
    });
  }

  for (const saved of ["published", "refused"] as const) for (const now of answers) {
    test(`the site changes from ${saved} to ${now} at the press of ${saved === "published" ? "close" : "edit"}`, async () => {
      const { open, server, store, kept, answer } = scenario(saved);
      const page = open();
      await page.fill("First song");
      await page.tap("Post");
      const edit = saved === "refused";
      await until(() => edit ? page.button("Edit song") : page.host.querySelector("a"));
      const original = kept(), before = server.requests.length;
      answer(now);
      if (edit) await page.tap("Edit song");
      else await page.reopen();
      await until(() => server.requests.length > before || !store.saved() || edited(store));
      expect(server.requests[before]).toBe(`GET /api/jobs/${encodeURIComponent(original.jobId!)}`);
      if (now === "same" || now === "ended") {
        await until(() => (edit ? edited(store) : !store.saved()) && page.title() !== undefined);
        expect(page.title()).toBe(edit ? "First song" : "");
        if (edit) expect(kept().jobId).toBeUndefined();
      } else {
        await until(() => page.text().includes("Couldn’t check your song"));
        expect(kept().jobId).toBe(original.jobId);
        expect(page.button("Edit song")).toBeUndefined();
        expect(page.button("Post")).toBeUndefined();
      }
      expect([server.publishes(), server.jobs()]).toEqual([1, 1]);
    });
  }

  for (const beforeClose of [true, false]) {
    test("two ordinary empty forms, second Post " + (beforeClose ? "before close" : "after close"), async () => {
      const { open, server, store } = setup();
      const first = open(), second = open();
      await first.fill();
      await second.fill(beforeClose ? "Another title" : "Fixture song");
      server.state.phase = "published";
      await first.tap("Post");
      await until(() => first.host.querySelector("a"));
      const posted = store.saved();
      if (!beforeClose) {
        await first.reopen();
        await until(() => !store.saved());
      }
      const writes = server.writes();
      await second.tap("Post");
      await until(() => second.alert() || second.posted());
      expect(second.alert()).toContain("another tab");
      expect(second.title()).toBe(beforeClose ? "Another title" : "Fixture song");
      expect(second.text()).toContain("master.mp3");
      expect(store.saved()).toEqual(beforeClose ? posted : null);
      expect([server.writes(), server.publishes(), server.jobs()]).toEqual([writes, 1, 1]);
      if (!beforeClose) {
        await second.tap("Post");
        await until(() => second.posted() || (second.alert() && second.button("Post")?.disabled === false));
        expect([server.uploads.length, server.publishes(), server.jobs()]).toEqual([1, 1, 1]);
        expect(server.writes()).toBe(writes);
        expect(second.alert()).toMatch(/already.*posted/i);
        expect(second.title()).toBe("Fixture song");
        expect(store.saved()).toBeNull();
      }
      second.press("Remove audio");
      second.choose("Upload audio", mp3("another recording"));
      await until(() => second.text().includes("another recording.mp3"));
      second.type("song-track-title", "New recording");
      await second.tap("Post");
      await until(() => second.posted() || second.alert());
      expect(second.alert()).toBe("");
      expect((store.saved() as CommunitySongDraft).files.audio.name).toBe("another recording.mp3");
      expect([server.publishes(), server.jobs()]).toEqual([2, 2]);
    });
  }

  for (const same of [true, false]) {
    test("after reload and close, the second form holds " + (same ? "the same recording" : "a different recording"), async () => {
      const { open, shut, server, store } = setup();
      const first = open(), second = open();
      await first.fill();
      await second.fill("Independent title", same ? "master" : "independent");
      server.state.phase = "published";
      await first.tap("Post");
      await until(() => first.host.querySelector('a[href^="/#song-"]'));
      shut(first);
      const reload = open();
      await until(() => reload.host.querySelector('a[href^="/#song-"]'));
      reload.press("Close song status");
      await until(() => !store.saved());
      shut(reload);
      const writes = server.writes();
      await second.tap("Post");
      await until(() => second.alert() || second.posted());
      expect(second.alert()).toContain("another tab");
      expect(second.title()).toBe("Independent title");
      expect(server.writes()).toBe(writes);
      await second.tap("Post");
      await until(() => second.posted() || (second.alert() && second.button("Post")?.disabled === false));
      const count = same ? 1 : 2;
      expect([server.uploads.length, server.publishes(), server.jobs()]).toEqual([count, count, count]);
      if (same) {
        expect(second.alert()).toMatch(/already.*posted/i);
        expect(server.writes()).toBe(writes);
        expect(store.saved()).toBeNull();
      } else {
        expect(second.alert()).toBe("");
        expect(store.saved()).toMatchObject({ body: { title: "Independent title" } });
      }
    });
  }

  test("a warning and a later close cannot hide an earlier post from a stale form", async () => {
    const { open, server, store } = setup();
    const first = open(), stale = open();
    await stale.fill();
    server.state.phase = "published";
    for (const recording of ["master", "other recording"]) {
      await first.fill("First tab", recording);
      await first.tap("Post");
      await until(() => first.host.querySelector('a[href^="/#song-"]'));
      await first.reopen();
      await until(() => !store.saved() && first.title() === "");
      await stale.tap("Post");
      await until(() => stale.alert() || stale.posted());
      expect(stale.alert()).toContain("another tab");
    }
    const writes = server.writes();
    await stale.tap("Post");
    await until(() => stale.alert() || stale.posted());
    expect(stale.alert()).toMatch(/already.*posted/i);
    expect(server.writes()).toBe(writes);
    expect([server.uploads.length, server.publishes(), server.jobs()]).toEqual([2, 2, 2]);
    // A form opened after both closes can deliberately reuse the recording.
    const fresh = open();
    await fresh.fill("Fresh post");
    await fresh.tap("Post");
    await until(() => fresh.posted() || fresh.alert());
    expect(fresh.alert()).toBe("");
    expect([server.uploads.length, server.publishes(), server.jobs()]).toEqual([3, 3, 3]);
  });

  function chain(store: ReturnType<typeof browser>) {
    const saved: CommunitySongDraft[] = [];
    for (let song = store.saved() as CommunitySongDraft | null; song; song = song.previous ?? null)
      saved.push(song);
    return saved;
  }

  async function savedEdit(bury = false) {
    const made = restored(), { state, store, server, open } = made;
    const first = open();
    state.missing = true;
    await first.fill("Earlier", "earlier");
    await first.tap("Post");
    const other = bury ? open() : null;
    if (other) await until(() => other.button("Post another song"));
    await first.tap("Post another song");
    const earlier = chain(store)[0]!;
    await first.fill("Editing", "replacement");
    server.fail("vocals", 503);
    await first.tap("Post");
    await first.tap("Edit song");
    await until(() => edited(store) && first.button("Post")?.disabled === false);
    const second = open();
    await until(() => second.title() === "Editing" && second.button("Post")?.disabled === false);
    expect(chain(store).map(song => song.body.title)).toEqual(["Editing", "Earlier"]);
    return { ...made, earlier, first, second, other };
  }

  test("a surviving edit cannot repost a replacement closed above it in another tab", async () => {
    const { open, server, store } = setup();
    const editor = open(), other = open();
    await other.fill("Replacement", "replacement");
    await editor.fill("Original", "original");
    server.fail("vocals", 503);
    await editor.tap("Post");
    await editor.tap("Edit song");
    await until(() => edited(store) && editor.button("Post")?.disabled === false);
    const original = chain(store)[0]!;
    editor.press("Remove audio");
    editor.choose("Upload audio", mp3("replacement"));
    await until(() => editor.text().includes("replacement.mp3"));
    editor.type("song-track-title", "Replacement");

    server.state.phase = "published";
    await other.tap("Post");
    await until(() => other.alert());
    expect(other.alert()).toContain("another tab");
    await other.tap("Post");
    await until(() => other.host.querySelector('a[href^="/#song-"]'));
    const replacement = chain(store)[0]!;
    expect(replacement.previous).toEqual(original);
    expect(replacement.hashes.audio).not.toBe(original.hashes.audio);
    await other.tap("Close song status");
    await until(() => chain(store)[0]?.requestId === original.requestId);

    const writes = server.writes();
    for (let attempt = 0; attempt < 2; attempt++) {
      await editor.tap("Post");
      await until(() => editor.posted() || (editor.alert() && editor.button("Post")?.disabled === false));
      expect([server.uploads.length, server.sent("audio"), server.publishes(), server.jobs()]).toEqual([2, 2, 1, 1]);
      expect(server.writes()).toBe(writes);
      expect(chain(store)).toEqual([original]);
      expect(editor.alert()).toMatch(/already.*posted/i);
      expect(editor.title()).toBe("Replacement");
      for (const file of Object.values(replacement.files)) expect(editor.text()).toContain(file.name);
    }
    editor.type("song-lyrics", "A different verse");
    await editor.tap("Post");
    await until(() => editor.posted() || editor.alert());
    expect(editor.alert()).toBe("");
    expect(chain(store)[0]).toMatchObject({ body: { lyrics: "A different verse" }, hashes: replacement.hashes });
    expect([server.uploads.length, server.publishes(), server.jobs()]).toEqual([3, 2, 2]);
  });

  test("refusing a pending recording does not let a surviving edit repost a closed version", async () => {
    const { open, server, store, state } = restored();
    const editor = open();
    state.missing = true;
    await editor.fill("Earlier", "earlier");
    await editor.tap("Post");
    await until(() => editor.button("Post another song"));
    const earlier = chain(store)[0]!;
    const other = open();
    await other.tap("Post another song");
    await editor.tap("Post another song");
    await other.fill("Replacement", "replacement");
    await editor.fill("Original", "original");
    server.fail("vocals", 503);
    await editor.tap("Post");
    await editor.tap("Edit song");
    await until(() => edited(store) && editor.button("Post")?.disabled === false);
    const original = chain(store)[0]!;
    expect(original.previous).toEqual(earlier);

    drawsPictures();
    for (const page of [editor, other]) {
      page.type("song-artist", "Fixture band");
      page.choose("Upload cover art", picture());
      await until(() => page.button("Replace cover art"));
    }
    state.missing = false;
    state.missingJob = earlier.jobId!;
    server.state.phase = "published";
    await other.tap("Post");
    await until(() => other.alert());
    expect(other.alert()).toContain("another tab");
    await other.tap("Post");
    await until(() => other.host.querySelector('a[href^="/#song-"]'));
    const closed = chain(store)[0]!;
    expect(closed.previous).toEqual(original);
    await other.tap("Close song status");
    await until(() => chain(store)[0]?.requestId === original.requestId);

    server.state.phase = "admission";
    const writes = server.writes();
    for (const recording of ["earlier", "replacement"]) {
      editor.press("Remove audio");
      editor.choose("Upload audio", mp3(recording));
      await until(() => editor.text().includes(recording + ".mp3"));
      editor.type("song-track-title", "Replacement");
      await editor.tap("Post");
      await until(() => editor.posted() || (editor.alert() && editor.button("Post")?.disabled === false));
      expect([server.keys.length, server.sent("audio"), server.publishes(), server.jobs()], recording)
        .toEqual([3, 3, 2, 2]);
      expect(server.writes()).toBe(writes);
      expect(chain(store)).toEqual([original, earlier]);
      expect(editor.alert()).toMatch(/already.*posted/i);
      expect(editor.title()).toBe("Replacement");
      expect(editor.host.querySelector<HTMLInputElement>("#song-artist")?.value).toBe("Fixture band");
      expect(editor.host.querySelector<HTMLTextAreaElement>("#song-lyrics")?.value).toBe(closed.body.lyrics);
      expect(editor.button("Replace cover art")).toBeDefined();
      expect(editor.text()).toContain(recording + ".mp3");
      expect(editor.text()).toContain(closed.files.instrumental.name);
      expect(editor.text()).toContain(closed.files.vocals.name);
    }

    editor.type("song-lyrics", "A different verse");
    server.fail("vocals", 503);
    await editor.tap("Post");
    await until(() => editor.button("Try again")?.disabled === false);
    const paused = chain(store)[0]!;
    expect(paused.requestId).not.toBe(original.requestId);
    expect(server.keys[3]).toBe(paused.requestId);
    expect(paused.submissionId).toBeTruthy();
    expect(paused).toMatchObject({
      body: { lyrics: "A different verse" }, hashes: closed.hashes, cover: { sha256: closed.cover!.sha256 },
      previous: earlier,
    });
    await editor.tap("Try again");
    await until(() => editor.posted()?.getAttribute("data-posted-song") === paused.submissionId);
    expect(chain(store)[0]).toMatchObject({ requestId: paused.requestId, submissionId: paused.submissionId });
    expect([server.keys.length, server.sent("audio"), server.publishes(), server.jobs()]).toEqual([4, 4, 3, 3]);

    const after = server.writes();
    await editor.tap("Open saved song Earlier");
    await until(() => editor.posted()?.getAttribute("data-posted-song") === earlier.submissionId);
    await editor.tap("Post another song");
    await until(() => editor.title() === "");
    expect(chain(store)[1]).toEqual(earlier);
    expect(server.writes()).toBe(after);
  });

  test("selecting a song closed in another tab keeps the running song and its first minute", async () => {
    const { open, server, store, state } = restored();
    const page = open();
    state.missing = true;
    await page.fill("Earlier", "earlier");
    await page.tap("Post");
    await page.tap("Post another song");
    state.missing = false;
    await page.fill("Running", "running song");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await page.tap("Post");
      await until(() => page.posted() && page.button("Open saved song Earlier"));
      const running = chain(store)[0]!;
      await vi.advanceTimersByTimeAsync(30_000);
      const other = open();
      await until(() => other.posted()?.getAttribute("data-posted-song") === running.submissionId);
      server.state.phase = "published";
      await other.tap("Open saved song Earlier");
      await until(() => other.host.querySelector('a[href^="/#song-"]'));
      await other.tap("Close song status");
      await until(() => chain(store).length === 1);
      server.state.phase = "admission";
      const writes = server.writes();
      await page.tap("Open saved song Earlier");
      await until(() => !page.button("Open saved song Earlier"), "the closed song to leave the list");
      await vi.advanceTimersByTimeAsync(29_000);
      expect(page.posted()?.getAttribute("data-posted-song")).toBe(running.submissionId);
      expect(page.button("Post another song")).toBeUndefined();
      expect(page.button("Edit song")).toBeUndefined();
      expect(page.button("Post")).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_000);
      await page.tap("Post another song");
      await until(() => page.title() === "");
      expect(chain(store)).toEqual([{ ...running, previous: undefined }]);
      expect(server.writes()).toBe(writes);
      expect([server.uploads.length, server.publishes(), server.jobs()]).toEqual([2, 2, 2]);
    } finally {
      vi.useRealTimers();
    }
  });

  for (const closeBoth of [false, true])
    for (const version of ["unchanged", "reverted", "identical edit", "changed"]) {
      test(`stale editor after closing ${closeBoth ? "both songs" : "the replacement"}: ${version}`, async () => {
        const { state, store, server, first, second, earlier } = await savedEdit();
        state.missing = false;
        if (!closeBoth) state.missingJob = earlier.jobId!;
        server.state.phase = "published";
        if (version !== "unchanged") {
          first.type("song-lyrics", "Shared revision");
          second.type("song-lyrics", version === "identical edit" ? "Shared revision" : "New verse");
        }
        await first.tap("Post");
        await until(() => first.host.querySelector('a[href^="/#song-"]'));
        const posted = chain(store)[0]!;
        await first.reopen();
        await until(() => chain(store)[0]?.requestId === earlier.requestId);
        if (closeBoth) {
          await until(() => first.host.querySelector('a[href^="/#song-"]'));
          await first.tap("Close song status");
          await until(() => !store.saved());
        }
        const kept = closeBoth ? [] : [earlier.requestId];
        const writes = server.writes();
        await second.tap("Post");
        await until(() => second.alert() || second.posted());
        expect(server.writes()).toBe(writes);
        expect(chain(store).map(song => song.requestId)).toEqual(kept);
        if (closeBoth && version === "unchanged") {
          expect(second.alert()).toContain("finished in another tab");
          expect(second.title()).toBe("");
        } else {
          expect(second.title()).toBe("Editing");
          for (const file of Object.values(posted.files)) expect(second.text()).toContain(file.name);
          if (version === "reverted") second.type("song-lyrics", posted.body.lyrics);
          await second.tap("Post");
          await until(() => second.posted() || (second.alert() && second.button("Post")?.disabled === false));
        }
        const current = chain(store);
        if (version === "changed") {
          expect(second.posted()).toBeTruthy();
          expect(current[0]!.body.lyrics).toBe("New verse");
          expect(current[0]!.requestId).not.toBe(posted.requestId);
          expect(current[0]!.hashes).toEqual(posted.hashes);
          expect(current.slice(1).map(song => song.requestId)).toEqual(kept);
          expect([server.uploads.length, server.publishes(), server.jobs()]).toEqual([4, 3, 3]);
        } else {
          expect([server.uploads.length, server.publishes(), server.jobs()]).toEqual([3, 2, 2]);
          expect(server.writes()).toBe(writes);
          expect(current.map(song => song.requestId)).toEqual(kept);
          expect(second.alert()).toBeTruthy();
        }
      });
    }

  for (const from of ["original tab", "other editor", "buried edit", "buried upload"]) {
    test("finish a replacement from the " + from, async () => {
      const { first, second, earlier, server, store, open, shut, other } = await savedEdit(from.startsWith("buried"));
      const edit = chain(store)[0]!;
      let page = first;
      if (from !== "buried edit") {
        server.fail("vocals", 503);
        await first.tap("Post");
        await until(() => first.button("Try again"));
      }
      const paused = chain(store)[0]!;
      let rest = [earlier.requestId];
      if (from.startsWith("buried")) {
        // An unrelated form must remain available alongside both saved copies.
        const writes = server.writes();
        await other!.tap("Post another song");
        await other!.fill("Separate", "separate");
        await other!.tap("Post");
        await until(() => other!.alert());
        expect(server.writes()).toBe(writes);
        await other!.tap("Post");
        await until(() => other!.button("Post another song"));
        shut(other!);
        rest = [chain(store)[0]!.requestId, ...rest];
        expect(chain(store).map(song => song.requestId)).toEqual([rest[0], paused.requestId, rest[1]]);
        shut(second);
        if (from === "buried edit") {
          shut(first);
          page = open();
          const before = server.writes();
          await page.tap("Post another song");
          await until(() => page.title() !== undefined);
          if (!page.title()) await page.tap("Open saved song Editing");
          await until(() => page.title() === "Editing");
          expect(page.text()).toContain("replacement.mp3");
          expect(server.writes()).toBe(before);
          page.type("song-track-title", "Revised");
        }
      } else if (from === "other editor") page = second;
      const writes = server.writes();
      await page.tap(page === first ? "Try again" : "Post");
      await until(() => page.posted() || page.alert());
      const saved = chain(store);
      expect(saved.slice(1).map(song => song.requestId)).toEqual(rest);
      expect(saved[0]!.hashes).toEqual(edit.hashes);
      expect(saved[0]!.jobId).toBeTruthy();
      if (from === "buried edit") {
        expect(saved[0]!.body.title).toBe("Revised");
        expect(saved[0]!.requestId).not.toBe(edit.requestId);
      } else {
        expect(saved[0]!.requestId).toBe(paused.requestId);
        expect(saved[0]!.submissionId).toBe(paused.submissionId);
        expect(server.writes() - writes).toBe(3);
      }
      const total = rest.length + 2;
      expect([server.uploads.length, server.sent("audio"), server.publishes(), server.jobs()])
        .toEqual([total, total, total - 1, total - 1]);
    });
  }

  test("Status beneath a saved edit preserves order and returns to the edit without sending", async () => {
    const { server, store, open, earlier } = await savedEdit();
    const saved = chain(store);
    const writes = server.writes();
    const page = open();
    await until(() => page.title() === "Editing" && page.button("Post")?.disabled === false);
    await page.status(earlier.submissionId!);
    await until(() => page.posted()?.getAttribute("data-posted-song") === earlier.submissionId);
    expect(page.button("Post another song")).toBeDefined();
    await page.tap("Open saved song Editing");
    await until(() => page.title() === "Editing");
    expect(page.text()).toContain("replacement.mp3");
    expect(chain(store)).toEqual(saved);
    page.type("song-lyrics", "Still typing");
    await page.status(earlier.submissionId!);
    expect(page.host.querySelector<HTMLTextAreaElement>("#song-lyrics")?.value).toBe("Still typing");
    expect(server.writes()).toBe(writes);
    expect([server.uploads.length, server.publishes(), server.jobs()]).toEqual([2, 1, 1]);
  });

  for (const answer of ["found", "missing", "rolled back", "intact"]) {
    test("select a buried seal after reload when the submission is " + answer, async () => {
      const { open, server, state, shut, store } = restored();
      const first = open();
      for (const title of ["Oldest", "Waiting"]) {
        await first.fill(title, title);
        server.fail("seal", "lose");
        await first.tap("Post");
        await first.tap("Post another song");
      }
      state.missing = true;
      await first.fill("Latest", "latest recording");
      await first.tap("Post");
      await until(() => first.button("Post another song"));
      const before = chain(store);
      expect(before.map(song => song.body.title)).toEqual(["Latest", "Waiting", "Oldest"]);
      const [latest, waiting, oldest] = before;
      expect([waiting!.pending, oldest!.pending]).toEqual(["seal", "seal"]);
      shut(first);
      const row = server.uploads[0]!;
      server.uploads[1]!.jobId = null;
      if (answer !== "found") row.jobId = null;
      if (answer === "missing") server.remove(row.submissionId);
      if (answer === "rolled back") delete row.stems.vocals;
      const writes = server.writes();
      const page = open();
      await until(() => page.button("Post another song"));
      if (answer === "found") {
        await until(() => chain(store)[2]?.jobId === row.jobId, "the buried job on reload");
        await page.status(oldest!.submissionId!);
        await until(() => page.button("Post another song") && page.posted()?.getAttribute("data-posted-song") === oldest!.submissionId);
        expect(page.button("Try again")).toBeUndefined();
        expect(page.alert()).toContain("may already be posted");
      } else {
        await page.tap("Open saved song Oldest");
        await until(() => page.button("Try again")?.disabled === false);
        expect(page.button("Edit song")).toBeUndefined();
        expect(server.writes()).toBe(writes);
        await page.tap("Try again");
        await until(() => page.posted() || page.button("Try again")?.disabled === false);
      }
      const retry = answer === "intact" ? 1 : 0;
      expect(server.writes()).toBe(writes + retry);
      expect([server.uploads.length, server.publishes(), server.jobs()])
        .toEqual([3, 3 + retry, row.jobId ? 2 : 1]);
      if (retry) expect(row.jobId).toBeTruthy();
      const original = chain(store).find(song => song.requestId === oldest!.requestId)!;
      expect(original.submissionId).toBe(row.submissionId);
      expect(original.postId).toBe(row.postId);
      expect(original.hashes).toEqual(oldest!.hashes);
      if (!row.jobId) expect(original.pending).toBe("seal");
      await page.tap("Open saved song Waiting");
      await until(() => page.button("Try again")?.disabled === false);
      await page.tap("Open saved song Latest");
      await until(() => page.button("Post another song") && page.posted()?.getAttribute("data-posted-song") === latest!.submissionId);
      expect(server.writes()).toBe(writes + retry);
      await page.tap("Post another song");
      await page.fill("Unrelated", "unrelated");
      await page.tap("Post");
      await until(() => page.posted() || page.alert());
      expect(chain(store).map(song => song.requestId)).toEqual([
        server.uploads[3]!.key, latest!.requestId, waiting!.requestId, oldest!.requestId,
      ]);
      expect(chain(store)[2]!.pending).toBe("seal");
      expect([server.uploads.length, server.publishes(), server.jobs()])
        .toEqual([4, 4 + retry, row.jobId ? 3 : 2]);
    });
  }

  test("an interrupted upload stays reachable while a different recording waits for its job", async () => {
    const { server, state, store, open, shut } = restored();
    state.missing = true;
    const first = open();
    await first.fill("Earlier");
    await first.tap("Post");
    await until(() => first.alert());
    const earlier = store.saved() as CommunitySongDraft;
    const second = open();
    await until(() => second.button("Post another song")?.disabled === false);
    await first.tap("Post another song");
    await first.fill("Interrupted", "interrupted");
    server.fail("vocals", 503);
    await first.tap("Post");
    await until(() => first.alert());
    const paused = store.saved() as CommunitySongDraft;
    expect(paused.previous?.requestId).toBe(earlier.requestId);
    expect([server.uploads.length, server.publishes(), server.jobs()]).toEqual([2, 1, 1]);
    shut(first);
    await second.tap("Post another song");
    await second.fill("New", "separate");
    const writes = server.writes();
    await second.tap("Post");
    await until(() => second.alert() || second.posted());
    expect(second.alert()).toContain("another tab");
    expect(second.title()).toBe("New");
    expect(server.writes()).toBe(writes);
    await second.tap("Post");
    await until(() => second.button("Post another song") || second.alert());
    expect([server.uploads.length, server.publishes(), server.jobs()]).toEqual([3, 2, 2]);
    const newest = store.saved() as CommunitySongDraft;
    expect(newest.body.title).toBe("New");
    shut(second);
    const reload = open();
    await reload.tap("Post another song");
    await until(() => reload.title() !== undefined);
    if (!reload.title()) await reload.fill("Interrupted", "interrupted");
    expect(reload.title()).toBe("Interrupted");
    await reload.tap("Post");
    await until(() => reload.posted() || reload.alert());
    expect([server.uploads.length, server.publishes(), server.jobs()]).toEqual([3, 3, 3]);
    expect(server.sent("audio")).toBe(3);
    expect(server.uploads[1]!.jobId).toBeTruthy();
    expect(store.saved()).toMatchObject({
      requestId: paused.requestId, submissionId: paused.submissionId,
      previous: { requestId: newest.requestId, previous: { requestId: earlier.requestId } },
    });
  });

  for (const otherTab of [true, false]) {
    test("a saved step in " + (otherTab ? "another" : "this") + " tab leaves the next form usable", async () => {
      const { open, server, state, store } = restored();
      const page = open();
      state.missing = true;
      await page.fill();
      await page.tap("Post");
      await page.tap("Post another song");
      await page.fill("Next", "second recording");
      const original = store.saved() as CommunitySongDraft;
      state.missing = false;
      server.state.phase = "uncertain";
      if (otherTab) open();
      else window.dispatchEvent(new Event("online"));
      await until(() => (store.saved() as CommunitySongDraft).job?.phase === "uncertain");
      await page.tap("Post");
      await until(() => page.posted() || page.alert());
      expect(page.alert()).toBe("");
      expect(store.saved()).toMatchObject({ body: { title: "Next" }, previous: { hashes: original.hashes } });
      expect([server.publishes(), server.jobs()]).toEqual([2, 2]);
    });
  }

  test("a status request and a late feed failure cannot replace the next form", async () => {
    const { server, store, state } = restored();
    let reject!: () => void;
    const page = tab(server, store, { refreshFeed: () => new Promise<void>((_, fail) => { reject = () => fail(new Error()); }) });
    tabs.push(page);
    state.missing = true;
    await page.fill();
    await page.tap("Post");
    await page.tap("Post another song");
    await page.fill("Next", "another recording");
    state.missing = false;
    server.state.phase = "published";
    window.dispatchEvent(new Event("online"));
    await until(() => reject);
    reject();
    await until(() => page.alert() || page.title() === "Next");
    expect(page.alert()).toBe("");
    await page.status(server.uploads[0]!.submissionId);
    expect(page.title()).toBe("Next");
    expect(page.text()).toContain("another recording.mp3");
    expect(page.alert()).toBe("");
    expect([server.publishes(), server.jobs()]).toEqual([1, 1]);
  });


  test("closing this tab’s later song brings back the first without a conflict", async () => {
    const { open, server, store, state } = restored();
    const page = open();
    state.missing = true;
    await page.fill();
    await page.tap("Post");
    await page.tap("Post another song");
    const first = store.saved() as CommunitySongDraft;
    state.missing = false;
    server.state.phase = "published";
    await page.fill("Second", "second recording");
    await page.tap("Post");
    await until(() => page.host.querySelector('a[href^="/#song-"]'));
    server.state.inFeed = false;
    state.missingJob = first.jobId!;
    await page.reopen();
    await until(() => (store.saved() as CommunitySongDraft)?.requestId === first.requestId);
    await until(() => page.button("Post another song"), "the older song");
    expect(page.alert()).toContain("may already be posted");
    await page.tap("Post another song");
    await page.fill("Third", "third recording");
    state.missing = false;
    await page.tap("Post");
    await until(() => page.posted() || page.alert());
    expect(page.alert()).toBe("");
    expect(store.saved()).toMatchObject({ body: { title: "Third" }, previous: { hashes: first.hashes } });
    expect([server.publishes(), server.jobs()]).toEqual([3, 3]);
  });

  for (const when of ["first read", "poll", "reload"]) {
    test(`missing accepted job on ${when} keeps the files and only rechecks the same job`, async () => {
      const { server, state, store, open, shut } = restored();
      let page = open();
      await page.fill();
      state.missing = when === "first read";
      await page.tap("Post");
      await until(() => page.posted(), "the accepted song");
      const draft = store.saved() as CommunitySongDraft;
      const writes = server.writes();
      server.remove(draft.submissionId!);
      state.missing = true;
      if (when === "reload") {
        shut(page);
        page = open();
        await until(() => page.posted(), "the restored status");
      } else if (when === "poll") {
        const reads = server.requests.length;
        window.dispatchEvent(new Event("online"));
        await until(() => server.requests.length > reads && page.alert(), "the missing job");
      }
      expect(page.alert()).toContain("It may already be posted");
      expect(page.text()).not.toContain("Posting your song");
      for (const action of ["Post", "Try again", "Edit song"])
        expect(page.button(action)).toBeUndefined();
      expect(page.button("Post another song")).toBeDefined();
      expect(store.saved()).toEqual(draft);
      const other = open();
      await until(() => other.alert(), "the same warning in a second tab");
      expect(other.button("Post")).toBeUndefined();
      expect(store.saved()).toEqual(draft);
      expect(Object.values(draft.files).map(file => file.name)).toEqual(["master.mp3", "instrumental.mp3", "vocals.mp3"]);
      state.missing = false;
      server.state.phase = "published";
      window.dispatchEvent(new Event("online"));
      await until(() => page.host.querySelector('a[href^="/#song-"]'), "the original receipt");
      expect(server.writes()).toBe(writes);
      expect(server.jobs()).toBe(1);
    });
  }

  test("a missing job still needs a matching feed and proof before showing a link", async () => {
    const { server, state, store, open } = restored();
    state.missing = state.wrongProof = true;
    server.state.phase = "published";
    const page = open();
    await page.fill();
    await page.tap("Post");
    await until(() => page.posted());
    const draft = store.saved() as CommunitySongDraft;
    expect(page.alert()).toContain("It may already be posted");
    expect(page.host.querySelector("a")).toBeNull();
    state.wrongProof = false;
    window.dispatchEvent(new Event("online"));
    await until(() => page.host.querySelector(`a[href="/#song-${draft.postId}"]`), "the proved song");
    expect(store.saved()).toEqual(draft);
    expect(server.publishes()).toBe(1);
  });

  for (const fault of ["lose", 404, 503] as const)
    test(`an inconclusive job read (${fault}) still follows the accepted song`, async () => {
      const { server, open } = setup();
      const page = open();
      await page.fill();
      await page.tap("Post");
      await until(() => page.posted());
      server.fail("job", fault);
      await page.reopen();
      await until(() => page.text().includes("Posting your song"));
      expect(page.alert()).toBe("");
      server.state.phase = "published";
      await until(() => {
        if (page.host.querySelector('a[href^="/#song-"]')) return true;
        window.dispatchEvent(new Event("online"));
        return false;
      }, "the accepted job to finish");
      expect(server.publishes()).toBe(1);
    });

  for (const beforeClose of [true, false]) {
    test("two forms opened from the same missing job, second Post " +
      (beforeClose ? "before and after close" : "only after close"), async () => {
      const { server, state, store, open, shut } = restored();
      state.missing = true;
      const original = open();
      await original.fill("Unresolved");
      await original.tap("Post");
      await until(() => original.alert());
      const saved = store.saved() as CommunitySongDraft;
      shut(original);
      const first = open(), second = open();
      for (const page of [first, second]) {
        await page.tap("Post another song");
        await page.fill();
        page.press("Remove audio");
        page.choose("Upload audio", mp3("different master"));
        await until(() => page.text().includes("different master.mp3"));
        page.type("song-track-title", "Second recording");
      }
      state.missing = false;
      server.state.phase = "published";
      await first.tap("Post");
      await until(() => first.host.querySelector('a[href^="/#song-"]'));
      const writes = server.writes();
      const stale = async () => {
        await second.tap("Post");
        await until(() => second.posted() || (second.alert() && second.button("Post")?.disabled === false));
        expect(second.alert()).toContain("This song changed in another tab. Check it and press Post again.");
        expect(second.title()).toBe("Second recording");
        expect(server.writes()).toBe(writes);
        expect(server.jobs()).toBe(2);
      };
      if (beforeClose) await stale();
      first.press("Close song status");
      await until(() => (store.saved() as CommunitySongDraft)?.requestId === saved.requestId);
      await stale();
      expect(store.saved()).toEqual(saved);
      await second.tap("Post");
      await until(() => second.posted() || (second.alert() && second.button("Post")?.disabled === false));
      expect([server.uploads.length, server.publishes(), server.jobs()]).toEqual([2, 2, 2]);
      expect(server.writes()).toBe(writes);
      expect(second.alert()).toMatch(/already.*posted/i);
      expect(second.title()).toBe("Second recording");
      expect(store.saved()).toEqual(saved);
    });
  }

  for (const scenario of ["failed", "held", "unknown", "uncertain", "restored catalog"] as const) {
    test("after reload, a minute without progress keeps the first song and allows another: " + scenario, async () => {
      const { server, state, store, open, shut } = restored();
      const transport = server.transport;
      // Shared recognition survives a community rollback. Its reservation
      // keeps the whole first intent, including the time the seal was accepted.
      const reservations = new Map<string, number>();
      const conflicts: string[] = [];
      function reserve(jobId: string, acceptedAt: number) {
        const first = reservations.get(jobId);
        if (first !== undefined && first !== acceptedAt) {
          conflicts.push(jobId);
          throw new Error("recognition_reservation_conflict");
        }
        reservations.set(jobId, acceptedAt);
      }
      if (scenario === "restored catalog") {
        server.transport = async (url, init) => {
          const reply = await transport(url, init);
          if (String(url).endsWith("/seal") && reply.ok) {
            const { jobId } = await reply.clone().json() as { jobId: string };
            try {
              reserve(jobId, Date.now());
            } catch (error) {
              if (!(error instanceof Error && error.message === "recognition_reservation_conflict")) throw error;
              server.state.phase = "uncertain";
              server.state.errorCode = "catalog_pending";
              return reply;
            }
            throw new TypeError("Lost seal reply");
          }
          return reply;
        };
      } else if (scenario === "unknown") server.fail("job", 503, 503, 503, 503);
      else {
        server.state.phase = scenario;
        server.state.errorCode = scenario === "failed" ? "publication_nonce_taken" : null;
      }
      const first = open();
      await first.fill("Unfinished");
      await first.tap("Post");
      if (scenario === "restored catalog") {
        await until(() => first.button("Try again")?.disabled === false);
        const row = server.uploads[0]!;
        const job = row.jobId!;
        row.jobId = null; // Restore just the community to immediately before seal.
        await first.tap("Try again");
        await until(() => first.posted());
        expect(conflicts).toEqual([job]);
        expect(reservations.size).toBe(1);
        expect(row.jobId).toBe(job);
      }
      await until(() => first.posted());
      const saved = store.saved() as CommunitySongDraft;
      const writes = server.writes();
      shut(first);
      state.missing = scenario === "failed" || scenario === "held";
      const reads = () => server.requests.filter(r => r.startsWith("GET /api/jobs/")).length;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const page = open();
        await until(() => page.posted(), "the reloaded job");
        await vi.advanceTimersByTimeAsync(30_000);
        const prior = reads();
        window.dispatchEvent(new Event("online"));
        await until(() => reads() > prior, "another check of the same job");
        await vi.advanceTimersByTimeAsync(29_000);
        if (state.missing) expect(page.button("Post another song")).toBeDefined();
        else expect(page.button("Post another song")).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1_000);
        await until(() => page.button("Post another song"), "the way out");
        expect(page.text()).not.toContain("It doesn’t show here yet.");
        expect(page.button("Edit song")).toBeUndefined();
        await page.tap("Post another song");
        await page.fill("Retitled");
        await page.tap("Post");
        await until(() => page.alert() || page.posted());
        expect(page.alert()).toContain("may already be posted");
        const before = reads();
        window.dispatchEvent(new Event("online"));
        await until(() => reads() > before, "continued observation of the saved song");
        expect(server.writes()).toBe(writes);
        expect(server.jobs()).toBe(1);
        expect(store.saved()).toMatchObject({ requestId: saved.requestId, jobId: saved.jobId, hashes: saved.hashes });
      } finally {
        vi.useRealTimers();
      }
    });
  }

  test("the first minute includes phase changes and repeated checks", async () => {
    const { server, store, open } = setup();
    const page = open();
    await page.fill();
    server.state.phase = "uncertain";
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await page.tap("Post");
      await until(() => page.posted());
      await vi.advanceTimersByTimeAsync(40_000);
      for (const phase of ["catalog_reserve", "uncertain"]) {
        server.state.phase = phase;
        window.dispatchEvent(new Event("online"));
        await until(() => (store.saved() as CommunitySongDraft).job?.phase === phase);
      }
      await vi.advanceTimersByTimeAsync(19_000);
      expect(page.button("Post another song")).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_000);
      await until(() => page.button("Post another song"));
      expect(server.publishes()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a late receipt follows only the first song while another tab posts a different recording", async () => {
    const { server, state, store, open, shut } = restored();
    state.missing = true;
    const first = open();
    await first.fill("First song");
    await first.tap("Post");
    await until(() => first.alert());
    const draft = store.saved() as CommunitySongDraft;
    const second = open();
    await second.tap("Post another song");
    await second.fill("Other song");
    await second.tap("Post");
    await until(() => second.alert());
    expect(server.jobs()).toBe(1); // Retitling the same master cannot bypass recovery.
    second.press("Remove audio");
    second.choose("Upload audio", mp3("different master"));
    await until(() => second.text().includes("different master.mp3"));
    second.type("song-track-title", "Other song");
    state.missing = false;
    const release = server.hold("job");
    const reads = () => server.requests.filter(request => request.startsWith("GET /api/jobs/")).length;
    const before = reads();
    window.dispatchEvent(new Event("online"));
    await until(() => reads() > before, "the original job read");
    await second.tap("Post");
    release();
    await until(() => second.posted() && first.text().includes("Posting your song"));
    expect(server.jobs()).toBe(2);
    expect((store.saved() as CommunitySongDraft).body.title).toBe("Other song");
    shut(first);
    shut(second);
    server.state.phase = "published";
    const reload = open();
    await until(() => reload.host.querySelector('a[href="/#song-' + server.uploads[1]!.postId + '"]'));
    await reload.reopen();
    await until(() => (store.saved() as CommunitySongDraft | null)?.requestId === draft.requestId);
    shut(reload);
    const original = open();
    await until(() => original.host.querySelector('a[href="/#song-' + draft.postId + '"]'));
    expect((store.saved() as CommunitySongDraft).files.audio.name).toBe("master.mp3");
    expect(server.publishes()).toBe(2);
  });
});

describe("saved song choices and seal delivery", () => {
  async function interrupted(
    step: "audio" | "vocals" | "seal",
    failure: "lose" | "drop" | 503,
    uploadWait?: UploadLeaseWait,
  ) {
    const made = setup(uploadWait ? { uploadWait } : {}), { server, open, store } = made;
    const page = open();
    await page.fill();
    page.type("song-artist", "Fixture band");
    drawsPictures();
    page.choose("Upload cover art", picture());
    await until(() => page.button("Replace cover art"));
    server.fail(step, failure);
    await page.tap("Post");
    await until(() => page.button("Try again")?.disabled === false);
    const saved = store.saved() as CommunitySongDraft;
    const remote = server.uploads[0]!.choices;
    expect(remote.artist).toBe("Fixture band");
    expect(remote.artwork).toBe(saved.cover!.sha256);
    return { ...made, page, remote, saved };
  }

  for (const missing of ["artist", "artwork", "both", "neither"]) {
    test("one Post restores only absent choices after reload, missing " + missing, async () => {
      const { server, open, shut, page, remote, saved } = await interrupted("vocals", 503);
      shut(page);
      const artist = missing === "both" || missing === "artist";
      const artwork = missing === "both" || missing === "artwork";
      if (artist) remote.artist = null;
      if (artwork) remote.artwork = null;
      const next = open();
      await until(() => next.button("Edit song"));
      await next.tap("Post");
      await until(() => next.posted());
      expect(remote.artist).toBe("Fixture band");
      expect(remote.artwork).toBe(saved.cover!.sha256);
      expect(server.requests.filter(request => request.endsWith("/artist"))).toHaveLength(artist ? 2 : 1);
      expect(server.requests.filter(request => request.endsWith("/artwork"))).toHaveLength(artwork ? 2 : 1);
      expect(server.publishes()).toBe(1);
    });
  }

  for (const changed of ["artist", "artwork", "both", "removed", "incomplete read"]) {
    test("keeps both versions and never seals after a remote change to " + changed, async () => {
      const { server, open, shut, page, store, remote, saved } = await interrupted("vocals", 503);
      shut(page);
      if (changed === "artist" || changed === "both") remote.artist = "Other band";
      if (changed === "artwork" || changed === "both") remote.artwork = "0x" + "55".repeat(32);
      if (changed === "removed") Object.assign(remote, { artwork: null, artworkRemoved: true });
      if (changed === "incomplete read") Reflect.deleteProperty(remote, "artist");
      remote.revision = "newer";
      const before = { ...remote }, writes = server.writes();
      const next = open();
      await next.tap("Post");
      await until(() => next.alert() || next.posted());
      expect(server.writes()).toBe(writes);
      expect(remote).toEqual(before);
      expect((store.saved() as CommunitySongDraft).cover).toEqual(saved.cover);
      expect((store.saved() as CommunitySongDraft).artist).toEqual(saved.artist);
      await next.tap("Edit song");
      await until(() => edited(store));
      expect(next.button("Replace cover art")).toBeDefined();
      expect(next.host.querySelector<HTMLInputElement>("#song-artist")?.value).toBe("Fixture band");
    });
  }

  test("a removal applies to the same restored cover and survives a reload", async () => {
    const { server, open, shut, page, remote } = await interrupted("vocals", 503);
    shut(page);
    const before = { ...remote };
    const editor = open();
    await editor.tap("Remove cover art");
    server.fail("vocals", 503);
    await editor.tap("Post");
    await until(() => editor.alert());
    expect(remote.artwork).toBeNull();
    shut(editor);
    Object.assign(remote, before);
    const next = open();
    await next.tap("Post");
    await until(() => next.posted());
    expect(remote.artwork).toBeNull();
    expect(server.publishes()).toBe(1);
  });

  test("a failed comparison or repair cannot seal and two tabs share the retry", async () => {
    const { server, open, page, remote, saved } = await interrupted("vocals", 503);
    remote.artwork = null;
    const other = open();
    await until(() => other.button("Post")?.disabled === false && other.button("Edit song"));
    const writes = server.writes();
    server.fail("item", 503);
    await page.tap("Try again");
    await until(() => page.button("Try again")?.disabled === false || page.posted());
    expect(server.writes()).toBe(writes);
    server.fail("cover", 503);
    await page.tap("Try again");
    await until(() => page.button("Try again")?.disabled === false || page.posted());
    expect(server.publishes()).toBe(0);
    expect(remote.artwork).toBeNull();
    page.press("Try again");
    other.press("Post");
    await until(() => page.posted() && other.posted());
    expect(remote.artwork).toBe(saved.cover!.sha256);
    expect(server.jobs()).toBe(1);
    expect(server.publishes()).toBe(1);
  });

  test("Try again recovers a claimed master after lease expiry without another choice", async () => {
    const { server, page } = await interrupted("audio", "drop", {
      budgetMs: 30,
      initialMs: 10,
      maxStepMs: 15,
    });
    await page.tap("Try again");
    await until(() => page.alert().includes("Still finishing"));
    const beforeRetry = server.sent("audio");
    server.expireLeases();
    await page.tap("Try again");
    await until(() => page.posted());
    expect(server.sent("audio")).toBe(beforeRetry + 1);
    expect(server.publishes()).toBe(1);
    expect(server.uploads).toHaveLength(1);
  });

  for (const failure of ["drop", 503, "lose"] as const)
    test("same submission after seal " + failure + " outside the last twenty", async () => {
      const { server, page, open, shut, saved, store } = await interrupted("seal", failure);
      shut(page);
      server.newerSongs(20);
      const next = open();
      await next.tap("Try again");
      await until(() => next.posted());
      expect(server.jobs()).toBe(1);
      expect(server.keys).toHaveLength(1);
      expect((store.saved() as CommunitySongDraft).submissionId).toBe(saved.submissionId);
      expect(server.sent("audio")).toBe(1);
      expect(server.requests.filter(request => request.endsWith("/artwork"))).toHaveLength(1);
    });

  for (const rollback of ["missing", "reserved", "uploading", "missing stem", "changed choice"]) {
    test("a lost seal and rollback to " + rollback + " cannot create or edit another submission", async () => {
      const { server, page, open, shut, store, saved, remote } = await interrupted("seal", "lose");
      shut(page);
      const row = server.uploads[0]!;
      if (rollback === "missing") server.remove(row.submissionId);
      row.jobId = null;
      if (rollback === "reserved" || rollback === "uploading") row.audio = false;
      if (rollback === "uploading") row.leased.add("audio");
      if (rollback === "missing stem") delete row.stems.vocals;
      if (rollback === "changed choice") remote.artist = "Other band";
      const writes = server.writes(), next = open();
      await until(() => next.button("Try again")?.disabled === false || next.button("Edit song"));
      expect(next.button("Edit song")).toBeUndefined();
      await next.tap("Try again");
      await until(() => next.button("Try again")?.disabled === false || next.posted());
      expect(server.writes()).toBe(writes);
      expect(store.saved()).toMatchObject({ requestId: saved.requestId, submissionId: saved.submissionId, pending: "seal" });
      expect(next.button("Post another song")).toBeDefined();
    });
  }
});

describe("waiting out an interrupted upload lease", () => {
  function virtualClock(onSleep?: () => void) {
    let clock = 0;
    const sleeps: number[] = [];
    const sleep = (ms: number, signal: AbortSignal) => {
      sleeps.push(ms);
      onSleep?.();
      if (signal.aborted) return Promise.reject(signal.reason);
      return new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          clearTimeout(timer);
          reject(signal.reason);
        };
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          clock += ms;
          resolve();
        }, 5);
        signal.addEventListener("abort", onAbort, { once: true });
      });
    };
    return { now: () => clock, sleep, sleeps };
  }

  for (const [label, withHint] of [
    ["with server retryAfterMs", true],
    ["without retryAfterMs from an older server", false],
  ] as const) {
    test(`master upload waits on 409 upload_in_progress ${label} and continues on its own`, async () => {
      let page!: ReturnType<typeof tab>;
      let sawWaiting = false;
      const clock = virtualClock(() => {
        flush();
        if (page?.text().includes("Waiting to upload…")) sawWaiting = true;
      });
      const { server, open } = setup({
        uploadWait: { now: clock.now, sleep: clock.sleep },
      });
      const base = server.transport;
      let activePuts = 0;
      let maxConcurrentPuts = 0;
      let remaining = 2;
      server.transport = async (input, init) => {
        const url = String(input);
        if (init?.method === "PUT" && url.endsWith("/audio")) {
          activePuts++;
          maxConcurrentPuts = Math.max(maxConcurrentPuts, activePuts);
          try {
            if (remaining > 0) {
              remaining--;
              server.requests.push(`PUT ${url}`);
              const body = withHint
                ? { error: "upload_in_progress", retryAfterMs: remaining === 1 ? 60_000 : 4_000 }
                : { error: "upload_in_progress" };
              return Response.json(body, { status: 409 });
            }
            return await base(input, init);
          } finally {
            activePuts--;
          }
        }
        return base(input, init);
      };
      page = open();
      await page.fill();
      await page.tap("Post");
      await until(() => page.posted(), "the song to post after waiting");
      expect(sawWaiting).toBe(true);
      expect(maxConcurrentPuts).toBe(1);
      expect(server.sent("audio")).toBe(3);
      expect(server.publishes()).toBe(1);
      expect(server.jobs()).toBe(1);
      if (withHint) {
        expect(clock.sleeps).toEqual([61_000, 5_000]);
      } else {
        expect(clock.sleeps).toEqual([2_000, 4_000]);
      }
    });
  }

  test("stem upload waits on 409 stem_upload_in_progress and continues without re-uploading master", async () => {
    let page!: ReturnType<typeof tab>;
    let sawWaiting = false;
    const clock = virtualClock(() => {
      flush();
      if (page?.text().includes("Waiting to upload…")) sawWaiting = true;
    });
    const { server, open } = setup({
      uploadWait: { now: clock.now, sleep: clock.sleep },
    });
    const base = server.transport;
    let remaining = 2;
    server.transport = async (input, init) => {
      const url = String(input);
      if (init?.method === "PUT" && url.endsWith("/stems/vocals") && remaining > 0) {
        remaining--;
        server.requests.push(`PUT ${url}`);
        return Response.json(
          { error: "stem_upload_in_progress", retryAfterMs: 3_500 },
          { status: 409 },
        );
      }
      return base(input, init);
    };
    page = open();
    await page.fill();
    await page.tap("Post");
    await until(() => page.posted(), "the song to post after stem lease wait");
    expect(sawWaiting).toBe(true);
    expect(clock.sleeps).toEqual([4_500, 4_500]);
    expect(server.sent("audio")).toBe(1);
    expect(server.publishes()).toBe(1);
    expect(server.jobs()).toBe(1);
  });

  test("Stop ends a lease wait immediately and leaves the song unpublished until Post is pressed again", async () => {
    let releaseSleep!: () => void;
    let sleepStarted = false;
    let aborted = false;
    const { server, open } = setup({
      uploadWait: {
        sleep: (_ms, signal) =>
          new Promise<void>((resolve, reject) => {
            sleepStarted = true;
            releaseSleep = resolve;
            signal.addEventListener("abort", () => {
              aborted = true;
              reject(signal.reason);
            }, { once: true });
          }),
      },
    });
    const base = server.transport;
    let holdLease = true;
    server.transport = async (input, init) => {
      const url = String(input);
      if (holdLease && init?.method === "PUT" && url.endsWith("/audio")) {
        server.requests.push(`PUT ${url}`);
        return Response.json({ error: "upload_in_progress", retryAfterMs: 90_000 }, { status: 409 });
      }
      return base(input, init);
    };
    const page = open();
    await page.fill();
    await page.tap("Post");
    await until(() => sleepStarted && page.text().includes("Waiting to upload…") && page.button("Stop"), "waiting screen with Stop");
    await page.tap("Stop");
    await until(() => aborted && page.button("Post"), "return to form after Stop");
    expect(server.sent("audio")).toBe(1);
    expect(server.publishes()).toBe(0);
    holdLease = false;
    await page.tap("Post");
    await until(() => page.posted(), "posting after Stop");
    expect(server.publishes()).toBe(1);
    expect(server.jobs()).toBe(1);
    void releaseSleep;
  });

  for (const [step, pathSuffix, code] of [
    ["audio", "/audio", "upload_lease_lost"],
    ["vocals", "/stems/vocals", "stem_digest_mismatch"],
  ] as const) {
    test(`does not wait on non-in-progress 409 ${code}`, async () => {
      const clock = virtualClock();
      const { server, open } = setup({
        uploadWait: { now: clock.now, sleep: clock.sleep },
      });
      const base = server.transport;
      let calls = 0;
      server.transport = async (input, init) => {
        const url = String(input);
        if (init?.method === "PUT" && url.endsWith(pathSuffix)) {
          calls++;
          server.requests.push(`PUT ${url}`);
          return Response.json({ error: code }, { status: 409 });
        }
        return base(input, init);
      };
      const page = open();
      await page.fill();
      await page.tap("Post");
      await until(() => page.alert(), `immediate refusal for ${step} ${code}`);
      expect(calls).toBe(1);
      expect(clock.sleeps).toEqual([]);
      expect(server.publishes()).toBe(0);
    });
  }
});
