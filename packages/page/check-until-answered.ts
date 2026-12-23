// A state that is still being checked asks again by itself. The question only
// reads: it never sends, pays or signs. Quick at first, then every ten seconds.
// When there is no answer after a while, or the reads keep failing, `onQuiet`
// says so and the asking goes on every minute until there is one. A page out of
// sight does not ask, and asks at once when it is shown again.
const EARLY = [2_000, 3_000, 5_000];
const LATER = 10_000;
const QUIET = 60_000;
const FAILURES = 5;
/** A question that never comes back counts as a failed read. */
const LOST = 45_000;

interface Page {
  readonly visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

export interface Checking {
  stop(): void;
  /** Asks at once and quickly again, as when it began. */
  again(): void;
}

export function checkUntilAnswered(options: {
  /**
   * True once there is an answer, "quiet" when only a person can help. A failed
   * read is no answer: whoever asks keeps what was last known. The signal ends
   * with the question, so a late answer can be told apart.
   */
  ask(signal: AbortSignal): Promise<boolean | "quiet">;
  /** An answer has just come, so the first look waits a moment. */
  justAsked?: boolean;
  /** How long an answer may normally take. */
  patienceMs: number;
  onQuiet(quiet: boolean): void;
}): Checking {
  const page = (globalThis as unknown as { document: Page }).document;
  const hidden = () => page.visibilityState === "hidden";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let asking: AbortController | undefined;
  let began = Date.now();
  let asked = 0;
  let failed = 0;
  let quiet = false;
  let over = false;
  const setQuiet = (next: boolean) => {
    if (quiet === next) return;
    quiet = next;
    options.onQuiet(next);
  };
  const stop = () => {
    over = true;
    clearTimeout(timer);
    asking?.abort();
    page.removeEventListener("visibilitychange", shown);
  };
  const look = async () => {
    if (over || asking || hidden()) return;
    clearTimeout(timer);
    const question = (asking = new AbortController());
    let lost: ReturnType<typeof setTimeout> | undefined;
    let answer: boolean | "quiet" = false;
    try {
      answer = await Promise.race([
        options.ask(question.signal),
        new Promise<never>((_resolve, reject) => {
          lost = setTimeout(() => reject(new Error("no reply")), LOST);
        }),
      ]);
      failed = 0;
    } catch {
      failed += 1;
    }
    clearTimeout(lost);
    question.abort();
    asking = undefined;
    if (over) return;
    if (answer === true) return stop();
    if (answer === "quiet" || failed >= FAILURES || Date.now() - began >= options.patienceMs)
      setQuiet(true);
    if (hidden()) return;
    timer = setTimeout(() => void look(), quiet ? QUIET : (EARLY[asked++] ?? LATER));
  };
  const shown = () => {
    if (hidden()) clearTimeout(timer);
    else void look();
  };
  page.addEventListener("visibilitychange", shown);
  // Not in the caller's own turn, which may still be setting things up.
  if (options.justAsked) timer = setTimeout(() => void look(), EARLY[asked++]);
  else queueMicrotask(() => void look());
  return {
    stop,
    again() {
      if (over) return;
      began = Date.now();
      asked = failed = 0;
      setQuiet(false);
      void look();
    },
  };
}
