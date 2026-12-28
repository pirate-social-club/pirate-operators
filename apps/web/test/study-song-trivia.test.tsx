// Study reads the song's questions beside the lesson. The HTTP is simulated.
import { render } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";
import { LearningPageMount } from "../src/live/learning-pages.tsx";
import { createLearningActionState } from "../src/live/learning-action-owner.ts";

const communityId = "0x" + "2".repeat(64), postId = "0x" + "4".repeat(64);
const song = { chainId: 6343, postsContract: "0x" + "1".repeat(40), communityId, postId, lyricRevision: 1 };
const lesson = {
  schema: "pirate.study.lesson/1", kind: "say-it-back", lessonId: "lesson-a", song, startedAt: 1,
  expiresAt: Number.MAX_SAFE_INTEGER, completedAt: null, status: "active", completionReason: null,
  current: { line: { ...song, lineId: "line-a", lineVersion: 1, text: "I am going home", language: "en",
    manifestDigest: "fixture-digest" }, presentationNumber: 1, takeNumber: 1, attempt: null },
  lastAttempt: null,
  progress: { total: 4, resolved: 0, mastered: 0, presentations: 0, presentationCap: 12, firstPassGraded: 0, firstPassCorrect: 0 },
  qualification: "not_evaluated",
};
const manifest = {
  schema: "pirate.song-trivia/1", communityId, postId, revision: "r1", language: "en", expires: Date.now() + 3_600_000,
  questions: [{ id: "q1", prompt: "What does the narrator keep?", correctOptionId: "b", options: [
    { id: "a", text: "A book" }, { id: "b", text: "A ticket" }, { id: "c", text: "A coat" }, { id: "d", text: "A map" }] }],
  signer: "0x" + "5".repeat(40), signature: "0x00",
};
let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.unstubAllGlobals();
  sessionStorage.clear();
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
});

function open(answer: () => Response | Promise<Response>) {
  const reads: RequestInit[] = [], writes: string[] = [];
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (input, init = {}) => {
    const { pathname } = new URL(String(input), "https://community.invalid");
    if ((init.method ?? "GET") !== "GET") writes.push(pathname);
    if (pathname === `/api/public/posts/${postId}/trivia`) { reads.push(init); return answer(); }
    if (pathname === "/api/session") return Response.json({ mossAddress: "account-a" });
    if (pathname === "/api/study/song") return Response.json(song);
    // The lesson takes a moment, as it does on a real site.
    if (pathname.startsWith("/api/study/lessons/")) {
      await new Promise(resolve => setTimeout(resolve, 20));
      return Response.json(lesson);
    }
    throw Error("Unexpected request " + pathname);
  }));
  const host = document.body.appendChild(document.createElement("div"));
  const { owner } = createLearningActionState();
  dispose = render(() => <LearningPageMount communityId={communityId} account="account-a" csrf="csrf"
    route={{ kind: "study", postId, title: "Harbor", lessonId: "lesson-a" }} actions={owner}
    wallet={{ signConsent: async () => { throw Error("Unexpected signing request"); } }} signInPermission
    onExit={() => {}} onConnect={() => {}} onLessonOpened={() => {}} />, host);
  const press = (label: string) => vi.waitFor(() => {
    const node = [...host.querySelectorAll("button")].find(entry => entry.textContent?.trim() === label);
    expect(node, label).toBeDefined();
    node!.click();
  }, { timeout: 5000 });
  return { host, reads, writes, press };
}

test("a song's question comes in the lesson, is read without the account and sends nothing back", async () => {
  const page = open(() => Response.json(manifest));
  await page.press("A ticket");
  await vi.waitFor(() => expect(page.host.querySelector("[data-study-result]")?.textContent).toBe("Correct"));
  await page.press("Next");
  await vi.waitFor(() => expect(page.host.textContent).toContain("I am going home"));
  expect(page.reads).toHaveLength(1);
  expect(page.reads[0]).toMatchObject({ credentials: "omit" });
  expect(page.writes).toEqual([]);
});

test("the question's own words follow Arabic", async () => {
  history.replaceState(null, "", "/?lang=ar");
  const page = open(() => Response.json(manifest));
  await page.press("A book");
  await vi.waitFor(() => expect(page.host.querySelector("[data-study-result]")?.textContent).toMatch(/[\u0600-\u06ff]/));
});

test.each<[string, () => Response | Promise<Response>]>([
  ["no questions", () => new Response(null, { status: 204 })],
  ["switched off", () => Response.json({}, { status: 404 })],
  ["a broken server", () => new Response("bad", { status: 502 })],
  ["a cut answer", () => new Response("{")],
  ["no answer", () => new Promise(() => {})],
  ["expired", () => Response.json({ ...manifest, expires: Date.now() - 1 })],
  ["another song", () => Response.json({ ...manifest, postId: "0x" + "6".repeat(64) })],
])("the lesson starts as before with %s", async (_, answer) => {
  const page = open(answer);
  await vi.waitFor(() => expect(page.host.textContent).toContain("I am going home"), { timeout: 5000 });
  expect(page.host.textContent).not.toContain("narrator");
});
