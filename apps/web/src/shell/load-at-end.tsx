import { onCleanup, onSettled } from "solid-js";

/** Stands at the end of a list, unseen. While the end is near, it asks for more,
 * one page after the other. `load` says whether it is worth asking again. */
export function LoadAtEnd(props: { load: () => Promise<boolean> }) {
  let mark: HTMLDivElement | undefined,
    observer: IntersectionObserver | undefined,
    near = false,
    loading = false,
    gone = false;
  async function fill() {
    if (loading) return;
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
    observer?.disconnect();
  });
  return <div ref={(node) => (mark = node)} aria-hidden="true" data-list-end class="h-px" />;
}
