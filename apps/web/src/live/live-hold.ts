/** The one broadcast of this page. While it holds, every way out asks first. */
let held: { readonly ask: () => void; readonly needed: () => boolean } | null = null;

export const liveHolds = () => held?.needed() === true;

/** Ask the host instead of leaving. False when nothing is held. */
export function askBeforeLeaving(): boolean {
  if (!liveHolds()) return false;
  held!.ask();
  return true;
}

/** Links leave without the app's own navigation, so they are caught here. */
function onLink(event: MouseEvent) {
  if (!liveHolds() || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const anchor = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
  if (!anchor || anchor.hasAttribute("download") || (anchor.target && anchor.target !== "_self")) return;
  // A jump inside this page, such as Skip to content.
  if (/^#(?!\/)/.test(anchor.getAttribute("href")!)) return;
  event.preventDefault();
  event.stopPropagation();
  askBeforeLeaving();
}

/** Closing or reloading the tab cannot be stopped, but the browser can ask in
 * its own words. Returns what lets go again. */
export function holdTab(): () => void {
  const ask = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = true;
  };
  window.addEventListener("beforeunload", ask);
  return () => window.removeEventListener("beforeunload", ask);
}

/** Returns what lets go again. `needed` is read at each way out. */
export function holdLive(ask: () => void, needed: () => boolean): () => void {
  const mine = { ask, needed };
  held = mine;
  document.addEventListener("click", onLink, true);
  return () => {
    document.removeEventListener("click", onLink, true);
    if (held === mine) held = null;
  };
}
