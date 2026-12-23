// One Post uploads and publishes. What must never happen, in each way it can go
// wrong: a second upload of the same song, a second job, a publish after Stop,
// or a publish from a form whose saved copy another tab has finished with.

import { afterEach, describe, expect, test, vi } from "vitest";
import type { CommunitySongDraft } from "../src/media/community-song-controller.ts";
import { browser, mp3, service, tab, until } from "./support/song-post.tsx";

const tabs: ReturnType<typeof tab>[] = [];
afterEach(() => {
  tabs.splice(0).forEach((open) => open.close());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function setup() {
  const server = service(), store = browser();
  const open = () => {
    const next = tab(server, store);
    tabs.push(next);
    return next;
  };
  const shut = (which: ReturnType<typeof tab>) => {
    tabs.splice(tabs.indexOf(which), 1);
    which.close();
  };
  return { server, store, open, shut };
}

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

  test("asks again after a lost publish reply and gets the same job", async () => {
    const { server, open } = setup();
    const page = open();
    await page.fill();
    server.fail("seal", "lose");
    await page.tap("Post");
    await until(() => page.alert(), "the failure");
    // The community's list does not show the job yet.
    server.state.hideJob = true;
    await page.tap("Check again");
    await until(() => page.posted(), "the posted song");
    expect(server.publishes()).toBe(2);
    expect(server.jobs()).toBe(1);
    expect(server.uploads).toHaveLength(1);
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
    await until(() => second.title() === "Both tabs", "the saved form");
    const before = server.publishes();
    await until(() => second.button("Check again") && !second.button("Check again")!.disabled, "the second tab");
    first.press("Check again");
    second.press("Check again");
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
    await until(() => second.title() === "Finished elsewhere", "the saved form");
    await until(() => second.button("Check again") && !second.button("Check again")!.disabled, "the second tab");
    server.state.phase = "failed";
    server.state.errorCode = "publication_configuration_outdated";
    await first.tap("Check again");
    await until(() => first.posted(), "the posted song");
    await first.tap("Start again");
    // The other tab's copy is gone; this form keeps its words and can post anew.
    await until(() => first.title() === "Finished elsewhere", "the form again");
    const before = server.publishes(), writes = server.writes();
    second.press("Check again");
    await until(() => second.alert().includes("finished in another tab"), "the refusal");
    expect(server.publishes()).toBe(before);
    expect(server.writes()).toBe(writes);
    expect(server.uploads).toHaveLength(1);
    expect(second.title()).toBe("");
    expect(second.button("Post")!.disabled).toBe(true);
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
  test("Start again after a failed upload keeps the words, and the next Post is a new upload", async () => {
    const { server, store, open } = setup();
    const page = open();
    await page.fill("Start over");
    server.fail("vocals", 503);
    await page.tap("Post");
    await until(() => page.alert() === "Couldn’t upload. Your files are saved.", "the failure");
    expect(page.button("Try again")).toBeDefined();
    await page.tap("Start again");
    await until(() => !store.saved() && page.button("Post") && !page.button("Start again"), "a plain form");
    expect(page.title()).toBe("Start over");
    expect(page.alert()).toBe("");
    expect(page.button("Remove vocals")).toBeDefined();
    expect(server.publishes()).toBe(0);
    await page.tap("Post");
    await until(() => page.posted(), "the posted song");
    expect(server.uploads).toHaveLength(2);
    expect(server.publishes()).toBe(1);
  });

  test("says a restored unsent song is not posted yet", async () => {
    const { server, open, shut } = setup();
    const first = open();
    await first.fill("Left behind");
    server.fail("vocals", 503);
    await first.tap("Post");
    await until(() => first.alert(), "the failure");
    shut(first);
    const second = open();
    await until(() => second.text().includes("Not posted yet."), "the line");
    expect(second.alert()).toBe("");
    expect(second.button("Post")).toBeDefined();
    expect(second.button("Start again")).toBeDefined();
  });

  test("offers only Check again while a publish request may have landed", async () => {
    const { server, open, shut } = setup();
    const page = open();
    await page.fill();
    server.fail("seal", 503);
    await page.tap("Post");
    await until(() => page.button("Check again"), "the check");
    expect(page.alert()).toBe("Couldn’t confirm your song. Your song is saved.");
    expect(page.button("Start again")).toBeUndefined();
    shut(page);
    const second = open();
    await until(() => second.button("Check again"), "the check after reopening");
    expect(second.button("Start again")).toBeUndefined();
    await second.tap("Check again");
    await until(() => second.posted(), "the posted song");
    expect(server.jobs()).toBe(1);
    expect(server.uploads).toHaveLength(1);
  });

  test("lets a refused publish request be started again", async () => {
    const { server, store, open } = setup();
    const page = open();
    await page.fill();
    server.fail("seal", 409);
    await page.tap("Post");
    await until(() => page.alert(), "the refusal");
    expect(page.button("Check again")).toBeUndefined();
    await page.tap("Start again");
    await until(() => !store.saved(), "the saved copy to go");
    expect(server.jobs()).toBe(0);
  });

  test("Post another song empties the form", async () => {
    const { server, store, open } = setup();
    const page = open();
    await page.fill("First song");
    server.state.phase = "published";
    await page.tap("Post");
    await page.tap("Post another song");
    await until(() => !store.saved() && page.title() === "", "the empty form");
    expect(page.text()).not.toContain("master.mp3");
    expect(server.publishes()).toBe(1);
  });

  test("offers another song only once the feed shows this one", async () => {
    const { server, open } = setup();
    const page = open();
    await page.fill("Slow to show");
    server.state.phase = "published";
    server.state.inFeed = false;
    await page.tap("Post");
    await until(() => page.posted(), "the posted song");
    expect(page.text()).toContain("Publishing your song");
    expect(page.button("Post another song")).toBeUndefined();
    // Coming back online reads again at once; nobody has to wait for the timer.
    server.state.inFeed = true;
    window.dispatchEvent(new Event("online"));
    await until(() => page.button("Post another song"), "the offer of another song");
    expect(server.publishes()).toBe(1);
  });

  test("a song that could not be processed can be started again with its words", async () => {
    const { server, open } = setup();
    const page = open();
    await page.fill("Would not process");
    server.state.phase = "failed";
    server.state.errorCode = "recognition_original_unresolved";
    await page.tap("Post");
    await until(() => page.text().includes("Couldn’t publish this song"), "the failure screen");
    await page.tap("Start again");
    await until(() => page.title() === "Would not process", "the form again");
  });

  for (const when of ["at once", "after the page is closed and opened again"] as const)
    test(`a song lost to changed settings is posted anew with its three files, started again ${when}`, async () => {
      const { server, store, open, shut } = setup();
      let page = open();
      await page.fill("Lost to a change");
      server.state.phase = "failed";
      server.state.errorCode = "publication_configuration_outdated";
      await page.tap("Post");
      const words = "The community’s settings changed. Nothing was published.";
      await until(() => page.text().includes(words), "the failure screen");
      const first = store.saved() as CommunitySongDraft;
      if (when !== "at once") {
        shut(page);
        page = open();
        await until(() => page.text().includes(words), "the failure screen again");
      }
      expect(page.text()).toContain("Couldn’t publish this song");
      await page.tap("Start again");
      await until(() => !store.saved() && page.button("Post"), "the form again");
      expect(page.title()).toBe("Lost to a change");
      expect(page.host.querySelector<HTMLTextAreaElement>("#song-lyrics")!.value).toBe("Fixture lyrics");
      for (const name of ["Remove audio", "Remove instrumental", "Remove vocals"])
        expect(page.button(name)).toBeDefined();
      server.state.phase = "published";
      server.state.errorCode = null;
      await page.tap("Post");
      await until(() => page.button("Post another song"), "the published song");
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

  // A listed reason proves the song was not published: it is started again
  // with what was filled in.
  for (const [phase, code, words] of [
    ["held", "owner_budget_limits_changed", "This community can’t publish songs right now. Try again later."],
    ["failed", "recognition_music_match", "The audio matched an existing recording. Nothing was published."],
    ["failed", "publication_permission_renewed", "Posting was paused. Nothing was published."],
  ] as const)
    test(`a song ${phase} with ${code} can be started again with what was filled in`, async () => {
      const { server, store, open } = setup();
      const page = open();
      await page.fill("Listed reason");
      server.state.phase = phase;
      server.state.errorCode = code;
      await page.tap("Post");
      await until(() => page.text().includes(words), "the reason");
      expect(page.text()).toContain("Couldn’t publish this song");
      expect(page.button("Post another song")).toBeUndefined();
      await page.tap("Start again");
      await until(() => !store.saved() && page.button("Post"), "the form again");
      expect(page.title()).toBe("Listed reason");
      expect(page.button("Remove audio")).toBeDefined();
    });

  // Any other reason, or none, proves nothing, so the same song is not offered
  // a second time. The only way on empties the form.
  for (const [phase, code] of [
    ["held", "moderation_held"],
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
      const heading = phase === "held" ? "This song is on hold" : "Couldn’t publish this song";
      const quiet = async () => {
        await until(() => page.text().includes(heading) && page.button("Post another song"), "the end");
        expect(page.text()).not.toContain("Nothing was published");
        expect(page.button("Start again")).toBeUndefined();
        expect(page.button("Post")).toBeUndefined();
      };
      await quiet();
      expect(page.text()).toContain(phase === "held" ? "It hasn’t been published." : "Only once");
      // The form's own footer, once the song's screen is closed.
      await page.reopen();
      await quiet();
      shut(page);
      page = open();
      await quiet();
      expect(server.publishes()).toBe(1);
      await page.tap("Post another song");
      await until(() => !store.saved() && page.title() === "", "the empty form");
      expect(page.host.querySelector<HTMLTextAreaElement>("#song-lyrics")!.value).toBe("");
      expect(page.button("Remove audio")).toBeUndefined();
      server.state.phase = "published";
      server.state.errorCode = null;
      await page.fill("A different song");
      await page.tap("Post");
      await until(() => page.button("Post another song") && page.host.querySelector('a[href^="/#song-"]') && page.text().includes("Posted"), "the next song");
      expect(server.publishes()).toBe(2);
      expect(server.jobs()).toBe(2);
    });

  // catalog_confirm is the usual case: confirmed, its catalogue entry still open.
  for (const phase of ["catalog_confirm", "publication", "uncertain"] as const)
    test(`a song on the chain but not listed yet, in the ${phase} phase, is saved and turns published by itself`, async () => {
      const { server, open, shut } = setup();
      let page = open();
      await page.fill("On the chain");
      server.state.phase = phase;
      server.state.errorCode = "publication_outdated_posted";
      await page.tap("Post");
      const line = "It doesn’t show here yet. You don’t need to post it again.";
      const says = async () => {
        await until(() => page.text().includes(line) && page.button("Post another song"), "the saved song");
        expect(page.text()).toContain("Your song is saved");
        expect(page.button("Start again")).toBeUndefined();
        expect(page.button("Check again")).toBeUndefined();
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
    test(`Post another song after a song saved in the ${phase} phase drops only this browser's copy`, async () => {
      const { server, store, open } = setup();
      const page = open();
      await page.fill("Saved on the chain");
      server.state.phase = phase;
      server.state.errorCode = "publication_outdated_posted";
      await page.tap("Post");
      await until(() => page.text().includes("Your song is saved"), "the saved song");
      const writes = server.writes();
      await page.tap("Post another song");
      await until(() => !store.saved() && page.title() === "", "the empty form");
      expect(page.host.querySelector<HTMLTextAreaElement>("#song-lyrics")!.value).toBe("");
      expect(page.button("Remove audio")).toBeUndefined();
      expect(server.writes()).toBe(writes);
      server.state.phase = "published";
      server.state.errorCode = null;
      await page.fill("The next song");
      await page.tap("Post");
      await until(() => page.button("Post another song") && page.host.querySelector('a[href^="/#song-"]') && page.text().includes("Posted"), "the next song");
      expect(server.publishes()).toBe(2);
      expect(server.jobs()).toBe(2);
    });

  for (const [phase, words] of [
    ["published", "Posted"],
    ["held", "This song is on hold"],
    ["failed", "Couldn’t publish this song"],
  ] as const)
    test(`a ${phase} song reads as ${phase} even with the saved code`, async () => {
      const { server, open } = setup();
      const page = open();
      await page.fill("Ended");
      server.state.phase = phase;
      server.state.errorCode = "publication_outdated_posted";
      await page.tap("Post");
      await until(() => page.text().includes(words) && page.button("Post another song"), `the ${phase} song`);
      expect(page.text()).not.toContain("Your song is saved");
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
        await until(() => page.text().includes("It’ll show here soon.") && page.button("Post another song"), "the posted song");
        expect(page.text()).toContain("Posted");
        expect(link()).toBeNull();
        expect(page.text()).not.toContain("Couldn’t publish");
        for (const name of ["Start again", "Try again", "Check again", "Post"]) expect(page.button(name)).toBeUndefined();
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
      window.dispatchEvent(new Event("online"));
      await until(link, "the link");
      expect(page.text()).toContain("Posted");
      expect(page.text()).not.toContain("It’ll show here soon.");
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
    await until(() => page.text().includes("It’ll show here soon."), "the posted song");
    const writes = server.writes();
    await page.tap("Post another song");
    await until(() => !store.saved() && page.title() === "", "the empty form");
    expect(server.writes()).toBe(writes);
    server.state.posted = false;
    server.state.phase = "published";
    await page.fill("The next song");
    await page.tap("Post");
    await until(() => page.host.querySelector('a[href^="/#song-"]'), "the next song");
    expect(server.publishes()).toBe(2);
    expect(server.jobs()).toBe(2);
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
    expect(page.button("Start again")).toBeUndefined();
    expect(page.button("Post another song")).toBeUndefined();
    // After the renewal the server ends the song, and only then it can be posted again.
    server.state.phase = "failed";
    server.state.errorCode = "publication_permission_renewed";
    await until(() => page.button("Start again"), "the end");
    expect(page.text()).toContain("Posting was paused. Nothing was published.");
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
    await until(() => page.text().includes("Still checking your song."), "the check");
    expect(page.text()).toContain("You can leave this page.");
    expect(page.host.querySelector('[role="progressbar"]')).not.toBeNull();
    expect(page.button("Start again")).toBeUndefined();
    expect(page.button("Post another song")).toBeUndefined();
    // It is still read, so it goes on by itself once the server does.
    server.state.errorCode = null;
    await until(() => page.text().includes("Publishing your song"), "publishing again");
    expect(server.publishes()).toBe(1);
  });

  for (const [code, words] of [
    ["unfinished_upload_limit", "Too many unfinished songs. Try again tomorrow."],
    ["upload_in_progress", "Still finishing the last upload. Try again in a few minutes."],
  ] as const)
    test(`names the ${code} refusal in plain words`, async () => {
      const { server, open } = setup();
      const page = open();
      await page.fill();
      server.fail(code === "upload_in_progress" ? "audio" : "reserve", { error: code });
      await page.tap("Post");
      await until(() => page.alert() === words, "the plain words");
      expect(server.publishes()).toBe(0);
    });
});

test("says once that a publish is unconfirmed, also when the check fails", async () => {
  const server = service(), store = browser();
  const page = tab(server, store);
  tabs.push(page);
  await page.fill();
  server.fail("seal", 503);
  await page.tap("Post");
  await until(() => page.button("Check again") && !page.button("Check again")!.disabled, "Check again");
  server.fail("list", 500);
  await page.tap("Check again");
  await until(() => page.button("Check again") && !page.button("Check again")!.disabled, "the answer");
  expect(page.text().split("Your song is saved.")).toHaveLength(2);
  expect(server.publishes()).toBe(1);
});

test("reads as publishing through a server pause, with nothing to press", async () => {
  const server = service(), store = browser();
  const page = tab(server, store);
  tabs.push(page);
  await page.fill();
  server.state.phase = "uncertain";
  await page.tap("Post");
  await until(() => page.text().includes("Publishing your song"), "the publishing screen");
  expect(page.button("Check again")).toBeUndefined();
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
  await until(() => page.text().includes("Publishing your song"), "the publishing screen");
  expect(page.alert()).toBe("");
  expect(page.button("Post")).toBeUndefined();
  expect(page.button("Check again")).toBeUndefined();
  expect(server.jobs()).toBe(1);
  expect(server.publishes()).toBe(1);
});

test("after Post another song the form stays, and the next visit starts at New post", async () => {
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
  server.state.phase = "published";
  await page.tap("Post");
  await page.tap("Post another song");
  await until(() => page.title() === "", "the empty form");
  expect(chooser()).toBeNull();
  await page.reopen();
  await until(chooser, "the picker again");
});

/** jsdom cannot decode or draw a picture; the composer only needs a result. */
function drawsPictures() {
  vi.stubGlobal("createImageBitmap", async () => ({ width: 8, height: 8, close() {} }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
    { fillRect() {}, drawImage() {}, fillStyle: "" } as unknown as CanvasRenderingContext2D,
  );
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) =>
    done(new Blob(["drawn"], { type: "image/jpeg" })),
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
    await until(() => second.text().includes("Not posted yet."), "the saved song");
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
    await until(() => second.text().includes("Not posted yet."), "the saved song");
    second.choose("Upload cover art", picture());
    await until(() => second.button("Replace cover art"), "the cover");
    server.fail("cover", { error: "artwork_already_final" });
    await second.tap("Post");
    await until(
      () => second.alert() === "Still finishing the last upload. Try again in a few minutes.",
      "the busy sentence",
    );
    expect(server.publishes()).toBe(0);
    expect(second.button("Replace cover art")).toBeDefined();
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

  test("leaves Check again when the publish request made no job, and publishes once", async () => {
    const { server, open } = setup();
    const page = open();
    await page.fill("Never sent");
    server.fail("seal", 503);
    await page.tap("Post");
    await until(() => page.button("Check again") && !page.button("Check again")!.disabled, "Check again");
    server.cleanUp();
    await page.tap("Check again");
    await until(() => page.posted(), "the posted song");
    expect(page.button("Check again")).toBeUndefined();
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

  const BUSY = "Still finishing the last upload. Try again in a few minutes.";

  test("waits out a sweep that has taken an uploaded song, then posts it once", async () => {
    const { server, open } = setup();
    const page = open();
    await page.fill("Swept away");
    // Every file is in; the publish request made no job.
    server.fail("seal", 503);
    await page.tap("Post");
    await until(() => page.button("Check again") && !page.button("Check again")!.disabled, "Check again");
    server.sweep("submission-1");
    await page.tap("Check again");
    await until(() => page.alert() === BUSY, "the wait");
    expect(page.button("Check again")).toBeUndefined();
    expect(page.button("Start again")).toBeDefined();
    expect(page.title()).toBe("Swept away");
    expect(page.text()).toContain("master.mp3");
    expect(page.text()).toContain("vocals.mp3");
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
      const { server, open } = setup();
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
      expect(server.sent("audio")).toBe(step === "audio" ? 2 : 1);
      expect(server.jobs()).toBe(1);
    });
});
