import { onCleanup, onSettled } from "solid-js";

const RETRY_MS = 15_000;
/** Stands at the end of a list, unseen. While the end is near, it asks for more,
 * one page after the other. `load` says whether there is more to ask for at once.
 * While this still stands here after a no, the page failed, and is tried again. */
export function LoadAtEnd(props: { load: () => Promise<boolean> }) {
  let mark: HTMLDivElement | undefined,
    observer: IntersectionObserver | undefined,
    near = false,
    loading = false,
    gone = false,
    retry: ReturnType<typeof setTimeout> | undefined;
  async function fill() {
    if (loading) return;
    clearTimeout(retry);
    loading = true;
    try {
      while (near && !gone && (await props.load()))
        // The new rows push the end away, and the observer says so by then.
        await new Promise((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done))),
        );
    } finally {
      loading = false;
    }
    if (near && !gone) retry = setTimeout(() => void fill(), RETRY_MS);
  }
  onSettled(() => {
    if (!mark || typeof IntersectionObserver === "undefined") return;
    observer = new IntersectionObserver(
      (entries) => {
        near = entries.at(-1)!.isIntersecting;
        if (near) void fill();
      },
      { rootMargin: "0px 0px 600px" },
    );
    observer.observe(mark);
  });
  onCleanup(() => {
    gone = true;
    clearTimeout(retry);
    observer?.disconnect();
  });
  return <div ref={(node) => (mark = node)} aria-hidden="true" data-list-end class="h-px" />;
}
