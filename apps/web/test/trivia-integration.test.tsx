// One seam from the composer through real durable dispatch to the approved
// song menu and Study. Only the community transport and providers are fake.
import { render, type JSX } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { CommunityPages } from "../src/shell/community-pages.tsx";
import { StudyingRouteView } from "../src/study/studying-route-view.tsx";
import { createStoryLessonClient, createStoryRecorder, storyLessonPayload } from "../src/study/studying-story-fixtures.ts";
import { integrationFixture } from "./trivia-integration-fixture.ts";

type Host = ReturnType<typeof integrationFixture>;
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function setup() {
  const host = integrationFixture();
  cleanup.push(host.close);
  vi.stubGlobal("fetch", vi.fn(async () => { throw Error("Unexpected external request"); }));
  return host;
}

function mount(view: () => JSX.Element) {
  const node = document.createElement("div");
  document.body.append(node);
  const unmount = render(view, node);
  const close = () => {
    if (!node.isConnected) return;
    unmount();
    node.remove();
  };
  cleanup.push(close);
  return { node, close };
}

function key(node: Element, key = "Enter") {
  (node as HTMLElement).focus();
  // Release Enter before Escape so the menu shortcut sees a single key.
  const init = { key, bubbles: true, cancelable: true };
  node.dispatchEvent(new KeyboardEvent("keydown", init));
  (node.isConnected ? node : document).dispatchEvent(new KeyboardEvent("keyup", init));
}
const item = (label: string) => [...document.querySelectorAll('[role="menuitem"]')]
  .find(node => node.textContent?.trim() === label);

async function songPage(host: Host, owner: boolean) {
  const { feed, session, integrations } = host.page(owner);
  const href = vi.fn<(path: string) => void>();
  const lookup = vi.fn(integrations.songTrivia!);
  integrations.songTrivia = lookup;
  const { node, close } = mount(() =>
    <CommunityPages view="song" hash={"#song-" + host.post.postId} name="Community" communityId={feed.communityId}
      feed={feed} settling={false} busy={false} error={false} study publisher={session.publisher} canSignIn
      rewards={false} offers={null} session={session} integrations={integrations}
      context={() => { throw Error("Unexpected feature"); }} onSignIn={vi.fn()} onSignOut={vi.fn()}
      onRefresh={vi.fn()} onNavigate={vi.fn()} onLearningLink={href} />);
  const options = () => node.querySelector('[aria-label="Post options"]');
  await vi.waitFor(() => expect(options()).toBeTruthy());
  const menu = async () => {
    if (!("scrollIntoView" in Element.prototype)) {
      Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: () => {} });
      cleanup.push(() => { Reflect.deleteProperty(Element.prototype, "scrollIntoView"); });
    }
    key(options()!);
    await vi.waitFor(() => expect(item("Publication receipt")).toBeTruthy());
  };
  const pending = async () => {
    await vi.waitFor(() => {
      const message = [...node.querySelectorAll('[role="status"]')].find(el => el.textContent === "Generating trivia");
      expect(message?.parentElement?.querySelector("svg.animate-spin.size-5")).toBeTruthy();
    });
    await menu();
    const action = item("Generating trivia…")!;
    expect(action.matches(":disabled,[aria-disabled=true],[data-disabled]")).toBe(true);
    expect(action.querySelector("svg.animate-spin.size-4")).toBeTruthy();
    const manual = vi.spyOn(host.store, "manual");
    key(action);
    flush();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(manual).not.toHaveBeenCalled();
    manual.mockRestore();
    expect(host.jobCount()).toBe(1);
    expect(host.source.requests).toEqual([]);
    const openMenu = document.querySelector('[role="menu"]');
    if (openMenu) key(openMenu, "Escape");
    await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).toBeNull());
  };
  return { node, close, menu, pending, href, lookup };
}

async function lesson(host: Host, postId: string, action: "skip" | "wrong" | "correct" | "none", index = 0) {
  const firstLine = postId === host.post.postId
    ? String(JSON.parse(host.reservationBody).lyrics).split("\n")[0] : "Unrelated exercise";
  const payload = { ...storyLessonPayload, post_id: postId, exercises: [
    { ...storyLessonPayload.exercises[0], prompt_text: firstLine, reference_text: firstLine },
  ] };
  const before = structuredClone(payload);
  const submitAttempt = vi.fn(async (): Promise<never> => { throw Error("Unexpected graded submission"); });
  const start = vi.fn(async () => {});
  const client = createStoryLessonClient({ loadLesson: async id => {
    if (id !== postId) throw Error("Unexpected lesson");
    return payload;
  }, submitAttempt });
  const { node, close } = mount(() =>
    <StudyingRouteView postId={postId} client={client} trivia={host.study}
      recorder={{ ...createStoryRecorder(), start }} feedback={{ unlock: vi.fn(), play: vi.fn(), dispose: vi.fn() }} />);
  const button = (label: string) => [...node.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
  if (action !== "none") {
    const question = host.study(postId)!.questions[index];
    await vi.waitFor(() => expect(node.textContent).toContain(question.prompt));
    expect(node.textContent).not.toMatch(/genius\.com|private-field-marker/i);
    if (action === "skip") button("Skip")!.click();
    else {
      const choice = action === "correct" ? question.answer : (question.answer + 1) % 4;
      button(question.choices[choice])!.click();
      await vi.waitFor(() => expect(node.textContent).toContain(action === "correct" ? "Correct" : "Incorrect"));
      expect(node.textContent).not.toContain(question.explanation);
      expect(node.textContent).not.toMatch(/genius\.com|private-field-marker/i);
      expect(node.querySelector('a[href*="genius.com"]')).toBeNull();
      button("Next")!.click();
    }
    expect(sessionStorage.getItem("study-trivia/" + postId)).toBe(String((index + 1) % 2));
  }
  await vi.waitFor(() => expect(node.textContent).toContain(payload.exercises[0].prompt_text));
  expect(button("Skip")).toBeUndefined();
  expect(submitAttempt).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  expect(payload).toEqual(before);
  close();
}

test("one explicit post survives a lost enqueue acknowledgement and restart, then reaches private Study", async () => {
  const host = setup();
  expect(() => host.deliver({ communityId: "unknown", postId: "unknown", postRevision: "unknown",
    submissionId: "unknown", url: host.source.link })).toThrow();
  const refused: string[] = [];
  host.beforeDelivery(event => {
    for (const field of ["postId", "submissionId", "communityId", "postRevision"] as const) {
      expect(() => host.deliver({ ...event, [field]: "other" })).toThrow("Unbound publication");
      expect(() => host.store.published({ ...host.post, [field]: "other" }, event.url))
        .toThrow(field === "communityId" ? "trivia_invalid" : "trivia_denied");
      refused.push(field);
    }
    expect(host.store.queued()).toEqual([]);
    expect(host.jobCount()).toBe(0);
  });
  const posted = await host.postSong();
  expect(posted.view.status).toBe("published");
  await vi.waitFor(() => expect(host.receipts).toHaveLength(1));
  const [id] = host.receipts;
  const event = host.events[0];
  expect(host.reservationBody).not.toContain(event.url);
  expect(JSON.stringify(host.composer.record()!.body)).not.toContain(event.url);
  expect(host.post.artist).toBe(host.source.host.post.artist);
  expect(event.postRevision).toBe(host.post.postRevision);
  expect(host.events).toHaveLength(1);
  expect(refused).toEqual(["postId", "submissionId", "communityId", "postRevision"]);
  expect(() => host.deliver({ ...event, url: "https://genius.com/songs/99" })).toThrow();
  expect(host.store.queued()).toEqual([id]);
  host.restart();
  expect(host.deliver(event)).toBe(id);
  const { publisherId, communityId, title, artist, transactionHash } = host.post;
  const claimedOwner = { publisherId, communityId, title, artist, transactionHash,
    postId: event.postId, operator: true, actorId: host.page(true).session.authorId };
  expect(host.page(false).integrations.songTrivia!(claimedOwner)).toBeUndefined();
  expect(host.page(true).integrations.songTrivia!({ ...claimedOwner, transactionHash: "other" })).toBeUndefined();
  const publisher = await songPage(host, false);
  await publisher.menu();
  expect(publisher.lookup).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toMatch(/Generating trivia|Add trivia|Refresh trivia/);
  publisher.close();
  const owner = await songPage(host, true);
  await owner.pending();
  owner.node.querySelector<HTMLButtonElement>('[aria-label="Dismiss trivia message"]')!.click();
  await vi.waitFor(() => expect(owner.node.textContent).not.toContain("Generating trivia"));
  owner.close();
  // Drop a committed read claim without a live worker. Recovery must
  // rediscover it from the file, not from this test's delivery list.
  expect(host.store.claim(id)).toBeDefined();
  expect(host.store.phase(id)).toBe("reading");
  host.restart();
  const returning = await songPage(host, true);
  await returning.pending();
  expect(host.source.requests).toEqual([]);
  expect(host.jobCount()).toBe(1);
  expect(host.store.reserved()).toBe(0);
  expect(host.store.queued()).toEqual([id]);
  await host.run(host.store.queued()[0]);
  await vi.waitFor(() => expect(returning.node.textContent).toContain("2 questions added"));
  expect(host.store.reserved()).toBe(34);
  expect(host.source.stages).toEqual(["write", "verify", "verify"]);
  returning.close();
  const reads = host.source.requests.length;
  host.restart();
  expect(host.deliver(event)).toBe(id);
  await host.run(id);
  expect(host.jobCount()).toBe(1);
  expect(host.savedResults()).not.toContain(host.source.link);
  expect(host.savedResults()).not.toContain(host.source.notes[0].annotations[0].body.plain);
  expect(host.store.reserved()).toBe(34);
  expect(host.source.stages).toHaveLength(3);
  expect(host.source.requests).toHaveLength(reads);
  const complete = await songPage(host, true);
  await complete.menu();
  expect(item("Refresh trivia")).toBeTruthy();
  expect(complete.node.textContent).not.toContain("2 questions added");
  expect(complete.node.textContent).not.toContain(host.study(event.postId)!.questions[0].prompt);
  key(document.querySelector('[role="menu"]')!, "Escape");
  await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).toBeNull());
  const study = [...complete.node.querySelectorAll("a")].find(link => link.textContent?.trim() === "Study")!;
  study.click();
  expect(complete.href).toHaveBeenCalledWith(new URL("/?study=" + event.postId, location.href).href);
  const postId = new URL(complete.href.mock.calls[0][0], location.href).searchParams.get("study")!;
  complete.close();
  await lesson(host, postId, "wrong");
  await lesson(host, postId, "skip", 1);
  await lesson(host, postId, "correct");
  await lesson(host, "other-post", "none");
  expect(host.server.publishes()).toBe(1);
  expect(host.events).toHaveLength(1);
  expect(fetch).not.toHaveBeenCalled();
});

test("a lost completion reply keeps the full allowance reserved across recovery and replay", async () => {
  const host = setup();
  const complete = host.source.host.complete;
  host.source.host.complete = async request => {
    await complete(request);
    throw Error("Lost completion reply");
  };
  expect((await host.postSong()).view.status).toBe("published");
  await vi.waitFor(() => expect(host.receipts).toHaveLength(1));
  const [id] = host.receipts;
  await expect(host.run(id)).rejects.toThrow();
  const reads = host.source.requests.length;
  host.restart();
  expect(host.deliver(host.events[0])).toBe(id);
  await host.run(id);
  expect(host.store.queued()).toEqual([]);
  expect(host.store.phase(id)).toBe("uncertain");
  expect(host.store.reserved()).toBe(34);
  expect(host.source.stages).toEqual(["write"]);
  expect(host.source.requests).toHaveLength(reads);
  const owner = await songPage(host, true);
  await owner.menu();
  expect(item("Add trivia")).toBeTruthy();
  expect(item("Generating trivia…")).toBeUndefined();
  expect(item("Refresh trivia")).toBeUndefined();
  expect(owner.node.textContent).not.toContain("Couldn’t generate trivia");
  // The same Enter event selects an enabled item. Opening the form alone
  // must not request another generation after an uncertain result.
  key(item("Add trivia")!);
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Genius.com URL"));
  expect(host.jobCount()).toBe(1);
  expect(host.source.requests).toHaveLength(reads);
  expect(host.source.stages).toEqual(["write"]);
  owner.close();
  await lesson(host, host.post.postId, "none");
});

test.each(["lost seal", "refusal", "blank", "invalid"])("no paid path for %s or passive restore", async kind => {
  const host = setup();
  if (kind === "lost seal" || kind === "refusal") {
    host.server.fail("seal", kind === "lost seal" ? "lose" : 409);
    await expect(host.postSong()).rejects.toThrow();
    if (kind === "lost seal") {
      await host.composer.reconcile();
      flush();
      host.reopenComposer();
      await host.composer.reconcile();
      flush();
      await vi.waitFor(() => {
        expect(host.post.postId).toBeTruthy();
        expect(host.composer.items().find(item => item.submissionId === host.post.submissionId)?.view)
          .toMatchObject({ status: "published", postId: host.post.postId });
      });
      expect(host.composer.geniusLink()).toBe(host.source.link);
      expect(host.server.publishes()).toBe(1);
    }
  } else expect((await host.postSong(kind === "blank" ? "" : "https://other.invalid/lyrics")).view.status).toBe("published");
  await Promise.resolve();
  expect(host.events).toEqual([]);
  expect(host.jobCount()).toBe(0);
  expect(host.store.reserved()).toBe(0);
  expect(host.source.requests).toEqual([]);
  expect(host.source.stages).toEqual([]);
});
