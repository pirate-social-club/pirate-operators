/** The one broadcast of this page. While it holds, every way out asks first. */
let ask: (() => void) | null = null;

export const liveHolds = () => ask !== null;

/** Ask the host instead of leaving. False when nothing is held. */
export function askBeforeLeaving(): boolean {
  ask?.();
  return ask !== null;
}

/** Links leave without the app's own navigation, so they are caught here. */
function onLink(event: MouseEvent) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const anchor = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
  if (!anchor || anchor.hasAttribute("download") || (anchor.target && anchor.target !== "_self")) return;
  // A jump inside this page, such as Skip to content.
  if (/^#(?!\/)/.test(anchor.getAttribute("href")!)) return;
  event.preventDefault();
  event.stopPropagation();
  askBeforeLeaving();
}

/** Returns what lets go again. */
export function holdLive(question: () => void): () => void {
  ask = question;
  document.addEventListener("click", onLink, true);
  return () => {
    document.removeEventListener("click", onLink, true);
    if (ask === question) ask = null;
  };
}
