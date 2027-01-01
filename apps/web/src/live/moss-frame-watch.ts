import { namedGrant } from "./member-service.ts";

// Watches the installed @megaeth-labs/wallet-sdk iframe visibility while a
// wallet prompt (disconnect, connect, signMessage) is pending. The SDK (1.0.8)
// exposes no show/hide event; its IframeTransport appends a fixed iframe at
// https://account.megaeth.com and toggles inline style.display between "none"
// and "block".
export const MOSS_ORIGIN = "https://account.megaeth.com";
export const MOSS_FRAME_SELECTOR = 'iframe[src^="https://account.megaeth.com"]';

/**
 * On a verified named page, starts the kit with a frame that is told the
 * page's address, which MOSS needs before it answers. The kit sets no referrer
 * policy, so its frame would take the page's own, and a named page tells
 * nobody. `start` makes the frame before it returns, so nothing else on the
 * page is affected. Any other page keeps the policy that its server chose.
 */
export function startMoss<T>(start: () => T): T {
  if (!namedGrant()) return start();
  document.createElement = (...args: Parameters<Document["createElement"]>) => {
    const element = Document.prototype.createElement.apply(document, args);
    if (element instanceof HTMLIFrameElement) element.referrerPolicy = "strict-origin";
    return element;
  };
  try {
    return start();
  } finally {
    Reflect.deleteProperty(document, "createElement");
  }
}

export function findMossFrame(root: ParentNode = document): HTMLIFrameElement | null {
  for (const frame of root.querySelectorAll<HTMLIFrameElement>(MOSS_FRAME_SELECTOR)) {
    try {
      if (new URL(frame.src).origin === MOSS_ORIGIN) return frame;
    } catch { /* ignore malformed src */ }
  }
  return null;
}

export function isMossFrameVisible(frame: HTMLIFrameElement): boolean {
  return frame.isConnected && frame.style.display !== "none";
}

export interface WatchHiddenMossFrameOptions {
  readonly delayMs: number;
  readonly onHiddenTooLong: () => void;
  readonly onVisible: () => void;
  readonly root?: ParentNode;
}

/**
 * Arms a delay timer whenever the MOSS iframe is hidden and clears it (calling
 * onVisible) as soon as the iframe becomes visible. Does nothing when no MOSS
 * iframe is present in the document.
 */
export function watchHiddenMossFrame(options: WatchHiddenMossFrameOptions): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
    return () => {};
  }
  const frame = findMossFrame(options.root ?? document);
  if (!frame) return () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let notified = false;
  let stopped = false;
  const clear = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const sync = () => {
    if (stopped) return;
    if (isMossFrameVisible(frame)) {
      clear();
      notified = false;
      options.onVisible();
    } else if (timer === undefined && !notified) {
      timer = setTimeout(() => {
        timer = undefined;
        if (!stopped && !isMossFrameVisible(frame)) {
          notified = true;
          options.onHiddenTooLong();
        }
      }, options.delayMs);
    }
  };
  const observer = new MutationObserver(sync);
  observer.observe(frame, { attributes: true, attributeFilter: ["style"] });
  if (frame.parentNode) {
    observer.observe(frame.parentNode, { childList: true });
  }
  sync();
  return () => {
    stopped = true;
    clear();
    observer.disconnect();
  };
}
