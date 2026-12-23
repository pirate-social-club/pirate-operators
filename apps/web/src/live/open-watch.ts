// While a community is not open yet, ask again without anyone having to: often
// at first, then less, and not at all while the page is out of sight.
const FAST = 15_000;
const SLOW = 30_000;
const FAST_FOR = 2 * 60_000;
/** Past this the wait is well beyond normal, and the page says so. */
const SLOW_AFTER = 15 * 60_000;
const SINCE = "pirate.not-open-since/1";

/** When this visitor first saw it, so a reload does not start the wait again. */
function since(now: number): number {
  try {
    const stored = Number(localStorage.getItem(SINCE));
    if (stored > 0 && stored <= now) return stored;
    localStorage.setItem(SINCE, String(now));
  } catch { /* Without storage the wait restarts on reload. */ }
  return now;
}

export function forgetNotOpen(): void {
  try {
    localStorage.removeItem(SINCE);
  } catch { /* Nothing was stored. */ }
}

export function watchForOpening(options: {
  /** One light read: true once the community answers. */
  isOpen(): Promise<boolean>;
  /** Load the page that was asked for. */
  opened(): Promise<void>;
  slow(): void;
}): () => void {
  const first = since(Date.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  let checking = false;
  let stopped = false;
  const hidden = () => document.visibilityState === "hidden";
  const next = () => {
    clearTimeout(timer);
    if (stopped || hidden()) return;
    timer = setTimeout(() => void check(), Date.now() - first < FAST_FOR ? FAST : SLOW);
  };
  const check = async () => {
    if (checking || stopped) return;
    checking = true;
    clearTimeout(timer);
    try {
      if ((await options.isOpen()) && !stopped) await options.opened();
    } finally {
      checking = false;
      next();
    }
  };
  const visibility = () => {
    if (hidden()) clearTimeout(timer);
    else void check();
  };
  document.addEventListener("visibilitychange", visibility);
  const late = setTimeout(() => options.slow(), Math.max(0, first + SLOW_AFTER - Date.now()));
  next();
  return () => {
    stopped = true;
    clearTimeout(timer);
    clearTimeout(late);
    document.removeEventListener("visibilitychange", visibility);
  };
}
