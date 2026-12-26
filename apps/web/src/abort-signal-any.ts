// Stand-in for AbortSignal.any (before Safari 17.4 / Firefox 124 / Chrome 116)
// and AbortSignal.timeout (before Safari 16 / Firefox 100 / Chrome 103).
// Loaded first by every page entry and installed only where the browser lacks it.

const MAX_TIMEOUT_MS = 0x7fffffff;

function abortSignalAny(signals: Iterable<AbortSignal>): AbortSignal {
  const list = Array.from(signals);
  for (const signal of list) {
    if (!(signal instanceof AbortSignal)) {
      throw new TypeError("AbortSignal.any requires AbortSignal values.");
    }
  }
  for (const signal of list) {
    if (signal.aborted) {
      const controller = new AbortController();
      controller.abort(signal.reason);
      return controller.signal;
    }
  }
  const controller = new AbortController();
  const unique = [...new Set(list)];
  if (unique.length === 0) return controller.signal;
  const cleanup = () => {
    for (const signal of unique) signal.removeEventListener("abort", onAbort);
  };
  const onAbort = (event: Event) => {
    const source = (event.currentTarget as AbortSignal | null) ?? unique.find((s) => s.aborted);
    cleanup();
    controller.abort(source?.reason);
  };
  for (const signal of unique) signal.addEventListener("abort", onAbort, { once: true });
  return controller.signal;
}

function abortSignalTimeout(milliseconds: number): AbortSignal {
  const ms = Math.trunc(Number(milliseconds));
  if (!Number.isFinite(ms) || ms < 0) {
    throw new TypeError("AbortSignal.timeout requires a non-negative finite millisecond count.");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(
      new DOMException("The operation was aborted due to timeout", "TimeoutError"),
    );
  }, Math.min(ms, MAX_TIMEOUT_MS));
  (timer as unknown as { unref?: () => void }).unref?.();
  return controller.signal;
}

function install(
  target: typeof AbortSignal | undefined,
  name: "any" | "timeout",
  value: unknown,
): void {
  if (!target || typeof target[name] === "function") return;
  Object.defineProperty(target, name, {
    configurable: true,
    writable: true,
    value,
  });
}

export function installAbortSignalAny(
  target: typeof AbortSignal | undefined = globalThis.AbortSignal,
): void {
  install(target, "any", abortSignalAny);
}

export function installAbortSignalTimeout(
  target: typeof AbortSignal | undefined = globalThis.AbortSignal,
): void {
  install(target, "timeout", abortSignalTimeout);
}

installAbortSignalAny();
installAbortSignalTimeout();
