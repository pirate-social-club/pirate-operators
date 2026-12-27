import { flush } from "solid-js";
import { expect, vi } from "vitest";
import { CommunityPages } from "../src/shell/community-pages.tsx";
import { StudyingRouteView } from "../src/study/studying-route-view.tsx";
import { createStoryLessonClient, createStoryRecorder, storyLessonPayload } from "../src/study/studying-story-fixtures.ts";
import { mountFixture as mount, cleanup } from "./trivia-screen-actions.ts";
import type { integrationFixture } from "./trivia-integration-fixture.ts";

type Host = ReturnType<typeof integrationFixture>;
export function key(node: Element, key = "Enter") {
  (node as HTMLElement).focus();
  // Release Enter before Escape so the menu shortcut sees a single key.
  const init = { key, bubbles: true, cancelable: true };
  node.dispatchEvent(new KeyboardEvent("keydown", init));
  (node.isConnected ? node : document).dispatchEvent(new KeyboardEvent("keyup", init));
}
export const item = (label: string) => [...document.querySelectorAll('[role="menuitem"]')]
  .find(node => node.textContent?.trim() === label);

export async function songPage(host: Host, owner: boolean) {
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

export async function lesson(host: Host, postId: string, action: "skip" | "wrong" | "correct" | "none", index = 0) {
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
