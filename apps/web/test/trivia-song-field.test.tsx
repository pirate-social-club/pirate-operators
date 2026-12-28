import { render } from "@solidjs/web";
import { createRoot, flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { CommunityComposerHost } from "../src/media/community-host.tsx";
import { createCommunityComposerScope } from "../src/media/community-composer-scope.ts";
import { createCommunityComposerRuntime } from "../src/media/community-composer-runtime.ts";
import type { CommunitySongDraft } from "../src/media/community-song-controller.ts";
import { browser, hostContext, mp3, service, until } from "./support/song-post.tsx";

const first = "https://genius.com/Harbor-lights-lyrics";
const second = "https://genius.com/songs/123";
const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.splice(0).forEach(dispose => dispose());
  vi.restoreAllMocks();
  localStorage.clear();
  document.body.replaceChildren();
});

function fixture() {
  const server = service(), store = browser(), context = hostContext();
  const wire: string[] = [];
  const options = {
    current: () => context, refreshFeed: async () => {}, platform: store.platform,
    trivia: { ready: () => true },
    transport: (async (input, init) => {
      wire.push(JSON.stringify([String(input), [...new Headers(init?.headers)], init?.body]));
      return server.transport(input, init);
    }) satisfies typeof fetch,
  };
  const open = async () => {
    const runtime = createRoot(() => createCommunityComposerRuntime(options));
    cleanup.push(runtime.dispose);
    await runtime.reconcile();
    flush();
    return runtime;
  };
  const song = {
    title: "Harbor", artist: "Fixture band", lyrics: "Fixture lyrics", language: "en",
    file: mp3("master"), instrumental: mp3("instrumental"), vocals: mp3("vocals"),
    allowsDerivatives: true,
  };
  return { server, store, wire, options, open, song };
}

test("the optional URL precedes Lyrics, validates on blur and protects a link-only draft", async () => {
  const { options, wire } = fixture();
  const host = document.body.appendChild(document.createElement("div"));
  let scope!: ReturnType<typeof createCommunityComposerScope>;
  cleanup.push(render(() => {
    scope = createCommunityComposerScope(options);
    return <CommunityComposerHost open scope={scope} onOpenChange={() => {}} />;
  }, host));
  const field = () => host.querySelector<HTMLInputElement>("#song-genius");
  await until(() => field() && !field()!.disabled);
  const link = field()!;
  expect(link.labels?.[0]?.textContent).toContain("Genius.com URL");
  expect(link.compareDocumentPosition(host.querySelector("#song-lyrics")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  for (const value of ["https://genius.com/artists/fixture", "123", second, ""]) {
    link.focus();
    link.value = value;
    link.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    expect(link.hasAttribute("aria-invalid")).toBe(false);
    link.blur();
    flush();
    const invalid = !!value && value !== second;
    expect(link.hasAttribute("aria-invalid")).toBe(invalid);
    expect(host.textContent?.includes("Use the URL of one song on Genius.com.")).toBe(invalid);
    expect(scope.runtime()!.unsaved()).toBe(!!value);
  }
  expect(wire).toEqual([]);
});

test("interruption, refusal and editing keep only the chosen URL across reloads", async () => {
  const { open, server, song, store, wire } = fixture();
  const page = await open();
  page.setGeniusLink(first);
  flush();
  server.fail("vocals", 503);
  await expect(page.post(song)).rejects.toThrow();
  page.dispose();
  const resumed = await open();
  expect(resumed.geniusLink()).toBe(first);
  expect(server.publishes()).toBe(0);
  server.state.phase = "failed";
  server.state.errorCode = "recognition_original_unresolved";
  await resumed.post(song);
  flush();
  const refused = resumed.record()!;
  expect(refused.choiceRevision).toBe(server.uploads[0]!.choices.revision);
  await resumed.edit();
  flush();
  expect(resumed.selected()?.requestId).not.toBe(refused.requestId);
  expect(resumed.geniusLink()).toBe(first);
  resumed.dispose();
  const edit = await open();
  expect(edit.geniusLink()).toBe(first);
  expect(edit.unsaved()).toBe(false);
  edit.setSong({ ...edit.song(), primaryAudioUpload: mp3("a different master") });
  flush();
  expect(edit.geniusLink()).toBe("");
  edit.setSong({ ...edit.song(), primaryAudioUpload: song.file });
  flush();
  expect(edit.unsaved()).toBe(true);
  edit.setGeniusLink(first);
  flush();
  expect(edit.unsaved()).toBe(false);
  edit.setGeniusLink(second);
  flush();
  expect(edit.unsaved()).toBe(true);
  server.fail("reserve", 503);
  await expect(edit.post({ ...song, title: "New title" })).rejects.toThrow();
  expect((await open()).geniusLink()).toBe(second);
  expect(server.publishes()).toBe(1);
  expect(JSON.stringify([store.saved(), wire])).not.toContain("genius.com");
});

async function failedVocals() {
  const setup = fixture();
  const { open, server, song } = setup;
  const page = await open();
  page.setGeniusLink(first);
  flush();
  server.fail("vocals", 503);
  await expect(page.post(song)).rejects.toThrow();
  flush();
  const failed = page.record()!;
  expect(failed.pending).toBe("vocals-upload");
  expect(failed.choiceRevision).toBe(server.uploads[0]!.choices.revision);
  expect(failed.artist?.stored).toBe(true);
  expect(page.geniusLink()).toBe(first);
  return { ...setup, page, failed };
}

test("reopening and editing after upload cleanup retains the URL", async () => {
  const { page, failed, open, server } = await failedVocals();
  server.cleanUp();
  page.dispose();
  const resumed = await open();
  expect(resumed.record()?.requestId).toBe(failed.requestId);
  expect(resumed.record()?.submissionId).toBeUndefined();
  expect(resumed.record()?.choiceRevision).toBeUndefined();
  expect(resumed.geniusLink()).toBe(first);
  await resumed.edit();
  flush();
  expect(resumed.geniusLink()).toBe(first);
  expect((await open()).geniusLink()).toBe(first);
  expect(server.keys).toEqual([failed.requestId]);
});

test("retry after cleanup retains the URL through a lost replacement reply", async () => {
  const { page, failed, open, server, song } = await failedVocals();
  server.cleanUp();
  server.fail("reserve", "lose");
  await expect(page.post(song)).rejects.toThrow();
  flush();
  expect(page.record()?.pending).toBe("reserve");
  expect(page.geniusLink()).toBe(first);
  await page.post(song);
  flush();
  expect(server.keys).toEqual(Array(3).fill(failed.requestId));
  expect(server.uploads).toHaveLength(2);
  expect(server.publishes()).toBe(1);
  expect((await open()).geniusLink()).toBe(first);
});

test("a different choice revision on the existing upload does not inherit the URL", async () => {
  const { page, open, server, song } = await failedVocals();
  server.uploads[0]!.choices.revision = crypto.randomUUID();
  await page.prepare(song);
  flush();
  expect(page.geniusLink()).toBe("");
  expect((await open()).geniusLink()).toBe("");
});

test("the optional field leaves the song body, digest and upload choices unchanged", async () => {
  const linked = fixture(), plain = fixture();
  const page = await linked.open(), control = await plain.open();
  page.setGeniusLink(first);
  flush();
  const a = await page.prepare(linked.song), b = await control.prepare(plain.song);
  expect(a.body).toEqual(b.body);
  expect(a.bodyDigest).toBe(b.bodyDigest);
  expect(a.artist).toEqual(b.artist);
  expect(a.hashes).toEqual(b.hashes);
  expect(linked.server.requests).toEqual(plain.server.requests);
  expect(linked.wire.join("")).not.toContain("genius.com");
  expect((await linked.open()).geniusLink()).toBe(first);
  expect((await plain.open()).geniusLink()).toBe("");
});

test("a lost seal and a second song retain independent links through passive selection and close", async () => {
  const { open, song, server } = fixture();
  const page = await open();
  page.setGeniusLink(first);
  flush();
  server.fail("seal", "lose");
  const post = page.post(song);
  expect(page.post(song)).toBe(post);
  await expect(post).rejects.toThrow();
  flush();
  const earlier = page.record()!;
  page.another();
  flush();
  expect(page.geniusLink()).toBe("");
  page.setGeniusLink(second);
  flush();
  server.fail("audio", 503);
  await expect(page.post({ ...song, file: mp3("other recording"), title: "Other" })).rejects.toThrow();
  page.dispose();
  const writes = server.writes();
  server.state.phase = "published";
  const restored = await open();
  expect(restored.geniusLink()).toBe(second);
  await restored.reconcile(earlier.requestId);
  flush();
  expect(restored.geniusLink()).toBe(first);
  expect(restored.items().some(item => item.view.status === "published")).toBe(true);
  restored.viewClosed();
  await until(() => !restored.selected(), "the published copy to retire");
  expect((await open()).geniusLink()).toBe(second);
  expect([server.writes(), server.jobs(), server.publishes()]).toEqual([writes, 1, 1]);
  expect(Object.values(localStorage).join("")).not.toContain(first);
});

test("another tab cannot replace an interrupted request's URL or revive a stale revision", async () => {
  const { open, song, server, store } = fixture();
  const one = await open(), two = await open();
  one.setGeniusLink(first);
  two.setGeniusLink(second);
  flush();
  server.fail("vocals", 503, 503);
  await expect(one.post(song)).rejects.toThrow();
  await expect(two.post(song)).rejects.toThrow();
  expect(server.keys).toHaveLength(1);
  expect((await open()).geniusLink()).toBe(first);
  (store.saved() as CommunitySongDraft).choiceRevision = "different";
  expect((await open()).geniusLink()).toBe("");
});

test("an accepted song's URL is handed over once, after the post and again only if it failed", async () => {
  const { options, open, server, song } = fixture();
  const kept: string[][] = [];
  let offline = true;
  const keep = vi.fn(async (submission: string, url: string) => {
    if (offline) throw Error("Offline");
    kept.push([submission, url]);
  });
  Object.assign(options.trivia, { keep });
  const page = await open();
  page.setGeniusLink(first);
  flush();
  expect(keep).not.toHaveBeenCalled();
  server.state.phase = "published";
  // The post neither waits for this nor fails with it.
  expect((await page.post(song)).view.status).toBe("published");
  await until(() => keep.mock.calls.length > 0, "the first attempt");
  const submission = page.record()?.submissionId ?? keep.mock.calls[0]![0];
  page.dispose();
  offline = false;
  await open();
  await until(() => kept.length > 0, "the second attempt");
  await open();
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(kept).toEqual([[submission, first]]);
  expect(server.publishes()).toBe(1);
});

test("the URL field and its error follow Arabic, with the address itself left to right", async () => {
  history.replaceState(null, "", "/?lang=ar");
  cleanup.push(() => history.replaceState(null, "", "/"));
  const { options } = fixture();
  const host = document.body.appendChild(document.createElement("div"));
  cleanup.push(render(() => <CommunityComposerHost open scope={createCommunityComposerScope(options)} onOpenChange={() => {}} />, host));
  const field = () => host.querySelector<HTMLInputElement>("#song-genius");
  await until(() => field() && !field()!.disabled);
  field()!.value = "123";
  field()!.dispatchEvent(new Event("input", { bubbles: true }));
  field()!.focus();
  field()!.blur();
  flush();
  const section = field()!.closest("section")!;
  expect(field()!.dir).toBe("ltr");
  expect(section.dir).toBe("rtl");
  expect(section.textContent).toMatch(/[\u0600-\u06ff]/);
  expect(section.textContent).not.toContain("Use the URL");
});

for (const mode of ["empty", "invalid", "unavailable", "corrupt", "blocked"]) {
  test(`a single verified post survives an optional field that is ${mode}`, async () => {
    const { options, open, server, wire, song, store } = fixture();
    if (mode === "unavailable") options.trivia.ready = () => { throw Error("Unavailable"); };
    if (mode === "blocked") vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw Error("Full"); });
    const page = await open();
    page.setGeniusLink(mode === "empty" ? "" : mode === "invalid" ? "123" : first);
    flush();
    server.state.phase = "published";
    const result = page.post(song);
    expect(page.post(song)).toBe(result);
    expect((await result).view.status).toBe("published");
    expect([server.keys.length, server.jobs(), server.publishes()]).toEqual([1, 1, 1]);
    expect(JSON.stringify([store.saved(), wire])).not.toContain("genius.com");
    if (mode === "corrupt") {
      expect(localStorage.length).toBe(1);
      localStorage.setItem(localStorage.key(0)!, "{");
    }
    expect((await open()).geniusLink()).toBe("");
    expect(server.publishes()).toBe(1);
  });
}
