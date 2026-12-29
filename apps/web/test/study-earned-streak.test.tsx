// The streak screen after Study, from the count behind the song's leaderboard.
//
// Ways this can fail:
// - the lesson page never asks, so nobody sees a streak;
// - a second lesson of the day, another lesson or a malformed answer shows one;
// - a failed or late answer holds the score back;
// - an answer for an account that has left is shown.
import { render } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";
import { StudyCompletionFlow } from "../src/study/completion-flow.tsx";
import { studyStreak } from "../src/study/earned-streak.ts";

const target = { account: "0x" + "6".repeat(40), communityId: "0x" + "1".repeat(64),
  postId: "0x" + "2".repeat(64), lessonId: "lesson_0123456789abcdef" };
const earned = { kind: "earned", lessonId: target.lessonId, postId: target.postId, current: 3, today: 2,
  week: [true, true, true, false, false, false, false] };
let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function finish(answer: () => Response | Promise<Response>, current = () => true) {
  const fetcher = vi.fn<typeof fetch>(async () => answer());
  vi.stubGlobal("fetch", fetcher);
  const host = document.body.appendChild(document.createElement("div")), exit = vi.fn();
  dispose = render(() => (
    <StudyCompletionFlow target={target} onExit={exit}
      result={{ kind: "complete", correctCount: 3, totalCount: 4, scorePercent: 75 }}
      capability={studyStreak({ account: target.account, csrf: "csrf" }, current)} />
  ), host);
  const next = () => [...host.querySelectorAll("button")].find(button => button.textContent?.trim() === "Continue")!.click();
  return { host, exit, fetcher, next };
}
const settled = () => new Promise(resolve => setTimeout(resolve, 20));

test("the lesson that earned the day shows its streak once after the score", async () => {
  const page = finish(() => Response.json(earned));
  await vi.waitFor(() => expect(page.fetcher).toHaveBeenCalledOnce());
  await settled();
  const [url, init] = page.fetcher.mock.calls[0];
  expect(url).toBe("/api/study/lessons/" + target.lessonId + "/streak");
  expect(new Headers(init!.headers).get("x-study-account")).toBe(target.account);
  expect(page.host.textContent).toContain("3/4");
  expect(page.host.textContent).not.toContain("day streak");
  page.next();
  await vi.waitFor(() => expect(page.host.textContent).toContain("day streak"));
  expect(page.host.querySelector("h2")?.textContent).toBe("3");
  page.next();
  expect(page.exit).toHaveBeenCalledOnce();
  expect(page.fetcher).toHaveBeenCalledOnce();
});

test.each([
  ["the day was already earned", () => Response.json({ kind: "none" })],
  ["the answer is for another lesson", () => Response.json({ ...earned, lessonId: "lesson_another_0123456789" })],
  ["the answer is for another song", () => Response.json({ ...earned, postId: "0x" + "3".repeat(64) })],
  ["today is not earned in the week", () => Response.json({ ...earned, today: 5 })],
  ["the count cannot be read", () => Response.json({ error: "study_unavailable" }, { status: 503 })],
])("the score leads straight out when %s", async (_, answer) => {
  const page = finish(answer);
  await vi.waitFor(() => expect(page.fetcher).toHaveBeenCalledOnce());
  await settled();
  page.next();
  expect(page.exit).toHaveBeenCalledOnce();
  expect(page.host.textContent).not.toContain("day streak");
});

test("an answer for an account that has left is never shown", async () => {
  let here = true;
  const page = finish(() => { here = false; return Response.json(earned); }, () => here);
  await vi.waitFor(() => expect(page.fetcher).toHaveBeenCalledOnce());
  await settled();
  page.next();
  expect(page.exit).toHaveBeenCalledOnce();
  expect(page.host.textContent).not.toContain("day streak");
});
