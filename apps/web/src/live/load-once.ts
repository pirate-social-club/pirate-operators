/** One load of a page's code for whoever asks, early or on opening. A second
 * import after a failed one finds the stylesheet link already in the document
 * and would show the page without its styles. */
export function loadOnce<T>(load: () => Promise<T>) {
  let loading: Promise<T> | undefined;
  return () => (loading ??= load());
}
