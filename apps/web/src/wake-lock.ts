export interface WakeLockSentinelLike {
  readonly released?: boolean;
  release(): Promise<void>;
  addEventListener?: (type: "release", listener: () => void) => void;
  removeEventListener?: (type: "release", listener: () => void) => void;
}

export interface WakeLockNavigatorLike {
  readonly wakeLock?: {
    request(type: "screen"): Promise<WakeLockSentinelLike>;
  };
}

export interface ScreenWakeLockOptions {
  readonly navigator?: WakeLockNavigatorLike;
  readonly document?: Document;
}

export interface ScreenWakeLockHandle {
  release(): void;
}

const noopWakeLock: ScreenWakeLockHandle = { release() {} };

/**
 * Holds a screen wake lock while an activity runs, reacquires it when the page
 * returns to view, and releases it on every end or failure. Does nothing when
 * navigator.wakeLock is unavailable or refused.
 */
export function acquireScreenWakeLock(
  options?: ScreenWakeLockOptions,
): ScreenWakeLockHandle {
  const nav =
    options?.navigator ??
    (typeof navigator !== "undefined"
      ? (navigator as unknown as WakeLockNavigatorLike)
      : undefined);
  const wakeLock = nav?.wakeLock;
  if (!wakeLock || typeof wakeLock.request !== "function") {
    return noopWakeLock;
  }
  const doc =
    options?.document ??
    (typeof document !== "undefined" ? document : undefined);

  let active = true;
  let inFlight = false;
  let pendingReacquire = false;
  let sentinel: WakeLockSentinelLike | null = null;

  const onSentinelRelease = () => {
    sentinel = null;
  };

  const request = () => {
    if (!active || inFlight) return;
    if (sentinel && !sentinel.released) return;
    if (doc && doc.visibilityState === "hidden") return;
    inFlight = true;
    let pending: Promise<WakeLockSentinelLike>;
    try {
      pending = wakeLock.request("screen");
    } catch {
      inFlight = false;
      return;
    }
    void pending.then(
      (next) => {
        inFlight = false;
        if (!active) {
          void next.release().catch(() => undefined);
          return;
        }
        sentinel = next;
        next.addEventListener?.("release", onSentinelRelease);
        if (pendingReacquire) {
          pendingReacquire = false;
          if (!sentinel || sentinel.released) request();
        }
      },
      () => {
        inFlight = false;
        if (pendingReacquire) {
          pendingReacquire = false;
        }
      },
    );
  };

  const onVisibilityChange = () => {
    if (!active || doc?.visibilityState !== "visible") return;
    if (inFlight) {
      pendingReacquire = true;
      return;
    }
    if (!sentinel || sentinel.released) request();
  };

  doc?.addEventListener("visibilitychange", onVisibilityChange);
  request();

  return {
    release() {
      if (!active) return;
      active = false;
      pendingReacquire = false;
      doc?.removeEventListener("visibilitychange", onVisibilityChange);
      if (!sentinel) return;
      const current = sentinel;
      sentinel = null;
      current.removeEventListener?.("release", onSentinelRelease);
      void current.release().catch(() => undefined);
    },
  };
}
