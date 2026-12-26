import { createEffect, createSignal, For, Show } from "solid-js";
import { validTrivia, type SongTrivia } from "../../../../packages/community/song-trivia.ts";
import { Button, cn } from "../design-system.ts";
import { memberFetch } from "../live/member-service.ts";

/** Mounted for one post. Choices and score live only for this visit. */
export function SongTriviaPanel(props: { postId: string }) {
  const [quiz, setQuiz] = createSignal<SongTrivia>();
  createEffect(() => props.postId, postId => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const path = `/api/public/posts/${postId}/trivia`;
    async function load(retries: number) {
      try {
        const response = await memberFetch(path, { signal: abort.signal });
        if (abort.signal.aborted) return;
        if (response.status === 202 && retries > 0) {
          timer = setTimeout(() => void load(retries - 1), 30_000);
        } else if (response.status === 200) {
          const result: unknown = await response.json();
          if (!abort.signal.aborted && validTrivia(result)) setQuiz(result);
        }
      } catch {
        // A quiz is optional. The song and its player stay available.
      }
    }
    void load(4);
    return () => { abort.abort(); clearTimeout(timer); };
  });
  return <Show when={quiz()} keyed>{data => <Quiz data={data} />}</Show>;
}

function Quiz(props: { data: SongTrivia }) {
  const { songId, questions } = props.data;
  const [at, setAt] = createSignal(0);
  const [answers, setAnswers] = createSignal<number[]>([]);
  const current = () => questions[at()]!;
  const answered = () => answers().length > at();
  const correct = () => answers()[at()] === current().answer;
  const score = () => answers().filter((answer, i) => answer === questions[i]!.answer).length;
  const last = () => at() === questions.length - 1;
  const source = () => current().referentId
    ? `https://genius.com/${current().referentId}`
    : `https://genius.com/songs/${songId}`;
  function next() {
    if (last()) {
      setAnswers([]);
      setAt(0);
    } else setAt(at() + 1);
  }
  return (
    <section aria-label="Song trivia" class="mt-3 flex flex-col gap-3 border-t border-border-soft pt-5" lang="en" dir="ltr">
      <div class="flex items-center justify-between">
        <h2 class="text-base font-semibold">Song trivia</h2>
        <span class="text-sm tabular-nums text-muted-foreground">{at() + 1} of {questions.length}</span>
      </div>
      <p aria-live="polite">{current().prompt}</p>
      <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <For each={current().choices}>
          {(choice, index) => (
            <button
              type="button"
              class={cn(
                "min-h-12 rounded-xl border px-4 py-3 text-start text-sm font-medium focus-visible:outline-2 focus-visible:outline-ring",
                answered() && index() === current().answer
                  ? "border-success bg-success/14 text-success"
                  : answered() && index() === answers()[at()]
                    ? "border-destructive bg-destructive/15 text-destructive-text"
                    : "border-border-soft enabled:hover:bg-muted",
              )}
              disabled={answered()}
              onClick={() => {
                const selected = index();
                setAnswers(previous => previous.length > at() ? previous : [...previous, selected]);
              }}
            >
              {choice}
            </button>
          )}
        </For>
      </div>
      <div aria-live="polite">
        <Show when={answered()}>
          <p class="text-sm">{correct() ? "Correct!" : "Correct answer: " + current().choices[current().answer]}</p>
          <Show when={last()}><p class="pt-1 font-semibold">{score()} of {questions.length} correct</p></Show>
        </Show>
      </div>
      <div class="flex flex-wrap items-center justify-between gap-3">
        <a class="text-sm text-muted-foreground underline underline-offset-4" href={source()} target="_blank" rel="noopener noreferrer">
          Source on Genius
        </a>
        <Show when={answered()}>
          <Button type="button" onClick={next}>{last() ? "Play again" : "Next question"}</Button>
        </Show>
      </div>
    </section>
  );
}
