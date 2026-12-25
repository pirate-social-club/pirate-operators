// Stand-in for AbortSignal.any on browsers before Safari 17.4 / Firefox 124 /
// Chrome 116 (iPhone 8 and iPhone X stop at iOS 16). Loaded first by every
// page entry and installed only when the browser lacks AbortSignal.any.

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

export function installAbortSignalAny(
  target: typeof AbortSignal | undefined = globalThis.AbortSignal,
): void {
  if (!target || typeof target.any === "function") return;
  Object.defineProperty(target, "any", {
    configurable: true,
    writable: true,
    value: abortSignalAny,
  });
}

installAbortSignalAny();
