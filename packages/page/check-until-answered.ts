// A state that is still being checked asks again by itself. The question only
// reads: it never sends, pays or signs. Quick at first, then every ten seconds,
// for as long as there is no answer. A page out of sight does not ask, and asks
// at once when it is shown again.
const EARLY = [2_000, 3_000, 5_000];
const LATER = 10_000;
/** A question that never comes back does not end the asking. */
const LOST = 45_000;

interface Page {
  readonly visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

/**
 * `ask` is true once there is an answer. A failed read is no answer: whoever
 * asks keeps what was last known. The signal ends with the question, so a late
 * answer can be told apart.
 */
export function checkUntilAnswered(ask: (signal: AbortSignal) => Promise<boolean>): () => void {
  const page = (globalThis as unknown as { document: Page }).document;
  const hidden = () => page.visibilityState === "hidden";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let asking: AbortController | undefined;
  let asked = 0;
  let over = false;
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
    let answered = false;
    try {
      answered = await Promise.race([
        ask(question.signal),
        new Promise<false>((resolve) => {
          lost = setTimeout(() => resolve(false), LOST);
        }),
      ]);
    } catch {
      // Not known yet.
    }
    clearTimeout(lost);
    question.abort();
    asking = undefined;
    if (over) return;
    if (answered) return stop();
    timer = setTimeout(() => void look(), EARLY[asked++] ?? LATER);
  };
  const shown = () => {
    if (hidden()) clearTimeout(timer);
    else void look();
  };
  page.addEventListener("visibilitychange", shown);
  void look();
  return stop;
}
