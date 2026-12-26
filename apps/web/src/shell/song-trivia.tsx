import { createEffect, createSignal, For, Show } from "solid-js";
import { validTrivia, type SongTrivia, type TriviaQuestion } from "../../../../packages/community/song-trivia.ts";
import { dollars } from "../../../../packages/community/trivia-settings.ts";
import { Button, cn, IconCheck, IconX } from "../design-system.ts";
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
  return <Show when={quiz()} keyed>{data => <SongTriviaQuiz data={data} />}</Show>;
}

export function SongTriviaQuiz(props: {
  data: { songId: number; questions: (TriviaQuestion & { explanation?: string })[] };
  onSource?: (index: number) => void;
}) {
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
    <section aria-label="Song trivia" class="mt-3 flex flex-col gap-4 border-t border-border-soft pt-5" lang="en" dir="ltr">
      <div class="flex items-center justify-between">
        <h2 class="text-lg font-semibold">Song trivia</h2>
        <span class="text-sm tabular-nums text-muted-foreground">{at() + 1} of {questions.length}</span>
      </div>
      <p class="text-lg font-medium" aria-live="polite">{current().prompt}</p>
      <div class="flex flex-col gap-2.5">
        <For each={current().choices}>
          {(choice, index) => (
            <button
              type="button"
              class={cn(
                "flex min-h-12 items-center justify-between gap-2 rounded-xl border px-4 py-3 text-start font-medium focus-visible:outline-2 focus-visible:outline-ring",
                answered() && index() === current().answer
                  ? "border-success text-foreground"
                  : answered() && index() === answers()[at()]
                    ? "border-destructive text-destructive-text"
                    : "border-border-soft enabled:hover:bg-muted disabled:text-muted-foreground",
              )}
              disabled={answered()}
              onClick={() => {
                const selected = index();
                setAnswers(previous => previous.length > at() ? previous : [...previous, selected]);
              }}
            >
              <span>{choice}</span>
              <Show when={answered() && index() === current().answer}>
                <IconCheck aria-hidden="true" class="size-5 shrink-0 text-success" />
              </Show>
              <Show when={answered() && !correct() && index() === answers()[at()]}>
                <IconX aria-hidden="true" class="size-5 shrink-0" />
              </Show>
            </button>
          )}
        </For>
      </div>
      <div aria-live="polite" class="empty:hidden">
        <Show when={answered()}>
          <p class="font-semibold">{correct() ? "Correct!" : "Correct answer: " + current().choices[current().answer]}</p>
          <Show when={last()}><p class="pt-1 font-semibold">{score()} of {questions.length} correct</p></Show>
          <Show when={current().explanation}>{text => <p class="pt-1">{text()}</p>}</Show>
        </Show>
      </div>
      <Show when={answered()}>
        <div class="flex flex-wrap items-center justify-between gap-3">
          <Show when={props.onSource} fallback={
            <a class="text-sm text-primary-text underline underline-offset-4" href={source()} target="_blank" rel="noopener noreferrer">
              {current().referentId ? "From a Genius annotation" : "Source on Genius"}
            </a>
          }>
            {open => (
              <button type="button" class="text-sm text-primary-text" onClick={() => open()(at())}>
                From a Genius annotation
              </button>
            )}
          </Show>
          <Button type="button" onClick={next}>{last() ? "Play again" : "Next question"}</Button>
        </div>
      </Show>
    </section>
  );
}

export type AnnotationCheck = "no-source" | "unchanged" | { maxCents: number };

/** Shown only from the owner's song menu. Looking for new sources is separate
 * from authorizing a paid update, and visibility changes are independent. */
export function SongTriviaControls(props: {
  initial?: AnnotationCheck;
  hasQuiz: boolean;
  hidden: boolean;
  onCheck: () => Promise<AnnotationCheck>;
  onHide: (hidden: boolean) => Promise<void>;
  onAdd: () => Promise<void>;
  onDone: () => void;
}) {
  const [result, setResult] = createSignal<AnnotationCheck | "added" | undefined>(props.initial);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const offer = () => {
    const value = result();
    return typeof value === "object" ? value : null;
  };
  const message = () => {
    if (result() === "added") return "Questions added.";
    if (result() === "no-source") return "No annotations on Genius yet.";
    if (result() === "unchanged") return "No new annotations found.";
    if (offer()) return "New annotations found. Adding questions costs up to " + dollars(offer()!.maxCents) + ".";
    return "Check Genius for changes without using credits.";
  };
  let pending = false;
  async function act(action: "hide" | "check" | "add") {
    if (pending) return;
    pending = true;
    setBusy(true);
    setError("");
    try {
      if (action === "hide") await props.onHide(!props.hidden);
      else if (action === "check") setResult(await props.onCheck());
      else if (offer()) {
        setResult(undefined);
        await props.onAdd();
        setResult("added");
      }
    } catch {
      setError(action === "add" ? "Couldn’t confirm the update. Check for updates again." : "Couldn’t finish. Try again.");
    } finally {
      pending = false;
      setBusy(false);
    }
  }
  return (
    <section aria-label="Manage trivia" class="mt-3 flex flex-col gap-4 border-t border-border-soft pt-4">
      <div class="flex items-center justify-between gap-3">
        <h2 class="text-lg font-semibold">Manage trivia</h2>
        <Button variant="ghost" size="sm" onClick={props.onDone} disabled={busy()}>Done</Button>
      </div>
      <div role="status" class="text-muted-foreground">
        <Show when={props.hidden}><p>Trivia is hidden from listeners.</p></Show>
        <p>{message()}</p>
      </div>
      <Show when={error()}><p role="alert" class="text-destructive-text">{error()}</p></Show>
      <div class="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={busy()} onClick={() => void act(offer() ? "add" : "check")}>
          {offer() ? "Add questions" : "Check for updates"}
        </Button>
        <Show when={props.hasQuiz}>
          <Button variant="ghost" size="sm" disabled={busy()} onClick={() => void act("hide")}>
            {props.hidden ? "Show trivia" : "Hide trivia"}
          </Button>
        </Show>
      </div>
    </section>
  );
}
