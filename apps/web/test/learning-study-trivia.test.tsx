import { render } from "@solidjs/web";
import { createSignal } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { StudyingRouteView, type StudyTrivia } from "../src/study/studying-route-view.tsx";
import type { StudyingClient } from "../src/study/studying-route-model.ts";
import {
  createStoryLessonClient, createStoryRecorder, storyLessonPayload, storyPostId,
  storySecondSayItBackServerExercise,
} from "../src/study/studying-story-fixtures.ts";

const question = {
  id: "ticket", prompt: "What does the narrator keep?",
  options: [
    { id: "a", text: "A book" }, { id: "b", text: "A ticket" },
    { id: "c", text: "A coat" }, { id: "d", text: "A map" },
  ],
  correctOptionId: "b",
  explanation: "Private detail",
};
const quiz = {
  postId: storyPostId, lessonId: "ses_story1", rotationKey: "scope-one",
  questions: [question, { ...question, id: "return", prompt: "What buys a way back?" }],
};

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  sessionStorage.clear();
});

function mount(trivia: StudyTrivia | undefined, lessonId = "ses_story1") {
  const host = document.createElement("div");
  document.body.append(host);
  const [current, replace] = createSignal(trivia);
  const start = vi.fn(async () => {});
  const submitAttempt = vi.fn<StudyingClient["submitAttempt"]>();
  const client = createStoryLessonClient({
    loadLesson: async () => ({ ...storyLessonPayload, session_id: lessonId, served_count: 2 }),
    submitAttempt,
  });
  const feedback = { unlock: vi.fn(), play: vi.fn(), dispose: vi.fn() };
  dispose = render(() => (
    <StudyingRouteView postId={storyPostId} client={client} trivia={current()}
      recorder={{ ...createStoryRecorder(), start }} feedback={feedback} />
  ), host);
  const button = (label: string) => vi.waitFor(() => {
    const node = [...host.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
    expect(node).toBeDefined();
    return node!;
  });
  return { host, button, replace, start, submitAttempt, feedback, close: () => { dispose?.(); dispose = undefined; host.remove(); } };
}

test.each([["A book", "Incorrect"], ["A ticket", "Correct"]])(
  "%s gives only %s until Next, without grading, recording or saving an answer",
  async (choice, result) => {
    const { host, button, start, submitAttempt, feedback } = mount(quiz);
    await button("Skip");
    (await button(choice)).click();
    await vi.waitFor(() => expect(host.querySelector("[data-study-result]")?.textContent).toBe(result));
    expect((await button("A map")).disabled).toBe(true);
    expect(host.textContent).not.toContain("Private detail");
    expect(host.querySelector("a")).toBeNull();
    expect(sessionStorage.length).toBe(0);
    const next = await button("Next");
    next.click();
    await button("Record");
    expect(host.textContent).toContain("Yo no sé por qué te fuiste tan temprano");
    expect(next.isConnected).toBe(false);
    expect(start).not.toHaveBeenCalled();
    expect(submitAttempt).not.toHaveBeenCalled();
    expect(feedback.unlock).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(1);
    expect(sessionStorage.getItem(sessionStorage.key(0)!)).toBe("1");
  },
);

test("Skip rotates across lessons in this scope only, even beyond a lesson's length", async () => {
  const questions = [question, quiz.questions[1], { ...question, id: "third", prompt: "What was saved?" }];
  for (const [index, prompt] of [question.prompt, "What buys a way back?", question.prompt, "What was saved?"].entries()) {
    const lessonId = "lesson-" + index;
    const view = mount({ ...quiz, lessonId, questions, rotationKey: index === 2 ? "scope-two" : quiz.rotationKey }, lessonId);
    const skip = await view.button("Skip");
    expect(view.host.textContent).toContain(prompt);
    skip.click();
    await view.button("Record");
    expect(view.start).not.toHaveBeenCalled();
    expect(view.submitAttempt).not.toHaveBeenCalled();
    view.close();
  }
});

test("a recording retry stays on its line and only spoken attempts count towards completion without storage", async () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw Error("Unavailable"); });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw Error("Unavailable"); });
  const { host, button, submitAttempt } = mount(quiz);
  submitAttempt.mockRejectedValueOnce(new TypeError("Offline"))
    .mockResolvedValueOnce({
      outcome: "incorrect", next_lesson: { resolved_count: 1, exercises: [storySecondSayItBackServerExercise] },
    })
    .mockResolvedValueOnce({
      outcome: "incorrect", session: { first_pass_correct_count: 0 },
      next_lesson: { resolved_count: 2, exercises: [] },
    });
  const record = async () => {
    (await button("Record")).click();
    (await button("Stop")).click();
  };
  (await button("Skip")).click();
  await record();
  await record();
  (await button("Continue")).click();
  await button("Skip");
  expect(host.textContent).toContain("What buys a way back?");
  (await button("A ticket")).click();
  (await button("Next")).click();
  await record();
  (await button("Continue")).click();
  await vi.waitFor(() => expect(host.textContent).toContain("0/2"));
  expect(submitAttempt.mock.calls.map(([input]) =>
    [input.type, input.session_id, input.exercise_id, input.attempt_number])).toEqual([
    ["say_it_back", "ses_story1", "ex-say-1", 1],
    ["say_it_back", "ses_story1", "ex-say-1", 1],
    ["say_it_back", "ses_story1", "ex-say-2", 1],
  ]);
});

test.each([
  { ...quiz, postId: "other-post" },
  { ...quiz, lessonId: "other-session" },
  { ...quiz, questions: [{ ...question, correctOptionId: "missing" }] },
])("an unrelated or unusable quiz leaves the spoken lesson available ($postId, $lessonId)", async input => {
  const view = mount(input);
  await view.button("Record");
  expect(view.host.textContent).not.toContain(question.prompt);
});

test("withdrawal detaches Skip, and a late replacement cannot take over Record", async () => {
  const view = mount(quiz);
  const skip = await view.button("Skip");
  view.replace(undefined);
  await view.button("Record");
  expect(skip.isConnected).toBe(false);
  skip.click();
  view.replace({ ...quiz });
  await view.button("Record");
  expect(view.host.textContent).not.toContain(question.prompt);
  expect(view.start).not.toHaveBeenCalled();
  expect(view.submitAttempt).not.toHaveBeenCalled();
});
