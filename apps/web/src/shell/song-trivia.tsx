import type { AnnotationCheck, Confirmation, ManualTrivia, TriviaQuote } from "../../../../packages/community/manual-trivia.ts";
import { songReference } from "../../../../packages/community/genius-reference.ts";
import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { validTrivia, type SongTrivia, type VersionedTrivia } from "../../../../packages/community/song-trivia.ts";
import { dollars } from "../../../../packages/community/trivia-settings.ts";
import { Button, cn, IconCheck, IconX } from "../design-system.ts";
import { directionOf } from "../locale.ts";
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

interface QuizProps {
  data: SongTrivia | VersionedTrivia;
  onSource?: (index: number | undefined) => void;
}

export function SongTriviaQuiz(props: QuizProps) {
  return (
    <Show when={props.data} keyed>
      {data => <QuizRound data={data} onSource={props.onSource} />}
    </Show>
  );
}

function QuizRound(props: QuizProps) {
  const { songId, questions } = props.data;
  const language = "language" in props.data && typeof props.data.language === "string" ? props.data.language : "en";
  let prompt: HTMLParagraphElement | undefined;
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
    props.onSource?.(undefined);
    queueMicrotask(() => prompt?.focus());
    if (last()) {
      setAnswers([]);
      setAt(0);
    } else setAt(at() + 1);
  }
  return (
    <section aria-label="Song trivia" class="mt-3 flex flex-col gap-4 border-t border-border-soft pt-5" lang="en" dir={directionOf(language)}>
      <div lang="en" dir="ltr" class="flex items-center justify-between">
        <h2 class="text-lg font-semibold">Song trivia</h2>
        <span class="text-sm tabular-nums text-muted-foreground">{at() + 1} of {questions.length}</span>
      </div>
      <p lang={language} ref={el => { prompt = el; }} tabindex={-1} class="text-lg font-medium" aria-live="polite" dir="auto">{current().prompt}</p>
      <div lang={language} class="flex flex-col gap-2.5">
        <For each={current().choices}>
          {(choice, index) => (
            <button
              type="button"
              class={cn(
                "flex min-h-12 items-center justify-between gap-2 rounded-xl border px-4 py-3 text-start font-medium focus-visible:outline-2 focus-visible:outline-ring",
                answered() && index() === current().answer
                  ? "border-success text-success"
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
              <span dir="auto">{choice}</span>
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
      <div lang="en" dir="ltr" aria-live="polite" class="empty:hidden">
        <Show when={answered()}>
          <Show when={!last() || !correct()}>
            <p class="font-semibold">{correct() ? "Correct" :
              language === "en" ? "Correct answer: " + current().choices[current().answer] :
              <>Correct answer <bdi lang={language}>{current().choices[current().answer]}</bdi></>}</p>
          </Show>
          <Show when={last()}><p class="pt-1 font-semibold">{score()} of {questions.length} correct</p></Show>
          <Show when={current().explanation}>{text => <p lang={language} dir="auto" class="pt-1">{text()}</p>}</Show>
        </Show>
      </div>
      <Show when={answered()}>
        <div lang="en" dir="ltr" class="flex flex-wrap items-center justify-between gap-3">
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

export type { AnnotationCheck } from "../../../../packages/community/manual-trivia.ts";

/** The host supplies this binding only for an authorized post revision.
 * Reads never check a source. Discard outstanding offers when leaving. */
export function ManagedSongTrivia(props: {
  actions: ManualTrivia;
  managing: boolean;
  onDone: () => void;
}) {
  const actions = props.actions;
  const [view, setView] = createSignal(actions.view());
  const [notice, setNotice] = createSignal("");
  createEffect(() => props.managing, open => {
    if (open) {
      setView(actions.view());
      setNotice("");
    }
  });
  async function refresh<T>(work: () => Promise<T>) {
    const before = view();
    setNotice("");
    let outcome: T, after: ReturnType<ManualTrivia["view"]>;
    try {
      outcome = await work();
    } finally {
      after = actions.view();
      setView(after);
    }
    if (after.allowed && !before.hidden && !after.hidden && before.linked && outcome !== "applied" &&
        outcome !== "suppressed" && outcome !== "restored" && outcome !== "mismatch" &&
        before.quiz?.revision !== after.quiz?.revision) {
      const lost = before.quiz?.questions.some(q => !after.quiz?.questions.some(next => next.id === q.id));
      const back = after.quiz?.questions.some(q => !before.quiz?.questions.some(old => old.id === q.id));
      setNotice(lost && back ? "Some questions were hidden and others are supported again." :
        lost ? "Some questions are no longer supported and have been hidden." :
          "Previously hidden questions are supported again.");
    }
    return outcome;
  }
  return (
    <Show when={props.managing} fallback={
      <Show when={view().quiz} keyed>{quiz => <SongTriviaQuiz data={quiz} />}</Show>
    }>
      <SongTriviaControls
        allowed={view().allowed}
        notice={notice()}
        hasQuiz={view().linked}
        hidden={view().hidden}
        onCheck={reference => refresh(() => actions.check(reference))}
        onHide={hidden => refresh(() => actions.hide(hidden))}
        onAdd={view().owner ? quote => refresh(() => actions.confirm(quote.quoteId)) : undefined}
        onCancel={actions.cancel}
        onDone={() => { actions.cancel(); setView(actions.view()); setNotice(""); props.onDone(); }}
      />
    </Show>
  );
}

/** Only an explicit source check reads Genius.
 * Create quiz and Add questions confirm one specific quote. */
export function SongTriviaControls(props: {
  allowed?: boolean;
  notice?: string;
  initial?: AnnotationCheck;
  initialSource?: string;
  hasQuiz: boolean;
  hidden: boolean;
  onCheck: (reference?: string) => Promise<AnnotationCheck>;
  onHide: (hidden: boolean) => Promise<void>;
  onCancel?: () => void;
  onAdd?: (quote: TriviaQuote) => Promise<void | Confirmation | { noQuestions: true; spentCents: number }>;
  onDone: () => void;
}) {
  onCleanup(() => props.onCancel?.());
  const [source, setSource] = createSignal(props.initialSource ?? "");
  const [emptyCost, setEmptyCost] = createSignal<number>();
  const [result, setResult] = createSignal<AnnotationCheck | "empty" | "created" | "added" | undefined>(props.initial);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const offer = () => {
    const value = result();
    return typeof value === "object" ? value : null;
  };
  const [checking, setChecking] = createSignal(false);
  const [adding, setAdding] = createSignal(false);
  const message = () => {
    if (checking()) return props.hasQuiz ? "Checking for updates…" : "Checking source…";
    if (adding()) return "Preparing questions…";
    if (props.allowed === false || result() === "no-access") return "You no longer have permission to manage this song.";
    if (result() === "incomplete") return "Couldn’t finish checking Genius. Try again.";
    if (result() === "needs-id") return "Couldn’t verify that link. Enter the numeric Genius song ID.";
    if (result() === "mismatch") return props.hasQuiz
      ? "The recording no longer matches. Trivia is hidden until it matches again."
      : "Couldn’t verify this recording. Check the Genius song ID.";
    if (result() === "suppressed") return "Some questions are no longer supported and have been hidden.";
    if (result() === "restored") return "Previously hidden questions are supported again.";
    if (result() === "stale") return "This offer is no longer current. Check Genius again.";
    if (result() === "empty") return "Not enough questions passed the check.";
    if (result() === "genius-unavailable") return "Genius is disconnected. The community owner can reconnect it in Community setup.";
    if (result() === "eligible" || (offer() && !props.onAdd)) return props.hasQuiz
      ? "Only the community owner can add questions." : "Only the community owner can create this quiz.";
    if (result() === "daily-limit") return "The daily limit has been reached.";
    if (result() === "depleted") return "Out of credit. Open Song trivia in Management.";
    if (result() === "declined") return "OpenRouter declined the key. Check Community setup.";
    if (result() === "full") return "This quiz is already full.";
    const spent = emptyCost();
    if (spent !== undefined) return "Not enough questions passed the check. This used " + dollars(spent) + ".";
    if (result() === "added") return "Questions added.";
    if (result() === "created") return "Quiz created.";
    if (result() === "no-source") return "No annotations on Genius yet.";
    if (result() === "unsuitable") return "No suitable annotations for a quiz.";
    if (result() === "unresolved") return "Couldn’t verify this recording. Check the Genius song ID.";
    if (result() === "unchanged") return "No new annotations found.";
    const quote = offer();
    if (quote) return (props.hasQuiz ? "New annotations found. Adding questions" : "Creating the quiz")
      + " costs up to " + dollars(quote.maxCents) + ". Credits may be used even if no question passes.";
    return props.hasQuiz
      ? "Check Genius for changes without using credits."
      : "Only existing annotations are used. Checking is free and changes nothing on Genius.";
  };
  let pending = false;
  async function act(action: "hide" | "check" | "add") {
    if (pending || props.allowed === false || (props.hidden && action !== "hide")) return;
    const existing = props.hasQuiz;
    const quote = offer();
    if ((action === "check" && quote) || (action !== "check" && !props.onAdd)) return;
    const reference = existing ? undefined : songReference(source());
    if (action === "check" && !existing && !reference) {
      setError("Enter a Genius song URL or numeric song ID.");
      return;
    }
    pending = true;
    setEmptyCost(undefined);
    setBusy(true);
    setError("");
    try {
      if (action === "hide") {
        await props.onHide(!props.hidden);
        setResult(undefined);
      } else if (action === "check") {
        setChecking(true);
        setResult(undefined);
        setResult(await props.onCheck(reference));
      } else if (quote && props.onAdd) {
        setAdding(true);
        const outcome = await props.onAdd(quote);
        if (typeof outcome === "string" && outcome !== "applied") {
          setResult(outcome);
          return;
        }
        if (typeof outcome === "object" && outcome?.noQuestions) {
          setResult(undefined);
          setEmptyCost(outcome.spentCents);
          return;
        }
        setResult(existing ? "added" : "created");
      }
    } catch {
      if (action === "add") setResult(undefined);
      setError(action !== "add" ? "Couldn’t finish. Try again."
        : existing ? "Couldn’t confirm the update. It may have cost credits. Use Check for updates to review it."
        : "Couldn’t confirm the quiz. It may have cost credits. Check the source before trying again.");
    } finally {
      setChecking(false);
      setAdding(false);
      pending = false;
      setBusy(false);
    }
  }
  return (
    <section aria-label="Manage trivia" class="mt-3 flex flex-col gap-4 border-t border-border-soft pt-4">
      <div class="flex items-center justify-between gap-3">
        <h2 class="text-lg font-semibold">Manage trivia</h2>
        <Button type="button" variant="ghost" size="sm" onClick={props.onDone} disabled={busy()}>Done</Button>
      </div>
      <Show when={props.allowed !== false && !props.hasQuiz && !props.hidden}>
        <label class="flex min-w-0 flex-col gap-2 text-sm font-medium">
          Genius song URL or ID
          <input class="min-h-11 w-full rounded-xl border border-border bg-background px-3 text-base"
            dir="ltr" autocomplete="off" placeholder="https://genius.com/… or 123456" maxlength={1024}
            readonly={busy()} value={source()}
            onInput={event => {
              props.onCancel?.();
              setResult(undefined);
              setError("");
              setEmptyCost(undefined);
              setSource(event.currentTarget.value);
            }}
            onKeyDown={event => {
              if (event.key !== "Enter" || event.isComposing) return;
              event.preventDefault();
              if (!event.repeat && source().trim()) void act("check");
            }} />
        </label>
      </Show>
      <div role="status" class="text-muted-foreground">
        <Show when={props.allowed !== false && props.hidden} fallback={
          <>
            <Show when={props.allowed !== false && offer()} keyed>
              {quote => (
                <div class="mb-2 rounded-xl bg-card p-3 text-sm">
                  <p dir="auto" class="break-words font-semibold text-foreground">{quote.title} · {quote.artist} · ID {quote.songId}</p>
                  <p>{quote.passages} usable {quote.passages === 1 ? "annotation" : "annotations"}. Up to {quote.maxQuestions} {quote.maxQuestions === 1 ? "question" : "questions"}.</p>
                </div>
              )}
            </Show>
            <Show when={props.notice}><p>{props.notice}</p></Show>
            <p>{message()}</p>
          </>
        }><p>Trivia is hidden from listeners.</p></Show>
      </div>
      <Show when={props.allowed !== false && error()}><p role="alert" class="text-destructive-text">{error()}</p></Show>
      <div class="flex flex-wrap gap-2">
        <Show when={props.allowed !== false && !props.hidden && result() !== "full"}>
          <Show when={offer()} fallback={
            <Button type="button" size="sm" variant="outline" loading={checking()} disabled={busy() || (!props.hasQuiz && !source().trim())}
              onClick={() => void act("check")}>
              {props.hasQuiz ? "Check for updates" : "Check source"}
            </Button>
          }>
            <div class="flex w-full flex-wrap justify-between gap-3">
              <Button type="button" variant="outline" disabled={busy()} onClick={() => { props.onCancel?.(); setResult(undefined); }}>Cancel</Button>
              <Show when={props.onAdd}>
                <Button type="button" class="ms-auto" loading={adding()} disabled={busy()} onClick={() => void act("add")}>
                  {props.hasQuiz ? "Add questions" : "Create quiz"}
                </Button>
              </Show>
            </div>
          </Show>
        </Show>
        <Show when={props.onAdd && (props.hasQuiz || props.hidden)}>
          <Button type="button" variant="ghost" size="sm" disabled={busy()} onClick={() => void act("hide")}>
            {props.hidden ? "Show trivia" : "Hide trivia"}
          </Button>
        </Show>
      </div>
    </section>
  );
}
